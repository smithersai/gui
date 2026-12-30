/**
 * Durable evidence for one workspace that belongs to one person.
 *
 * The studio journal holds what a task decided. This store holds what those decisions point at.
 * It links an approved attempt to its checkout and its sealed Git candidate, keeps diffs, file
 * summaries and logs by digest, and remembers the commit that an approved Apply will publish.
 * Records are only ever added.
 *
 *   const evidence = new EvidenceStore(store.db)
 *   const sealed = evidence.seal(attempt, work, await git.seal(work))
 *   const found = evidence.find(task, repo, base, sealed.digest, revision)
 *   const log = evidence.log(output)
 *   // After the person's press.
 *   const commit = evidence.planned(apply) ?? (await git.commit(found.work, apply.candidate, details))
 *   evidence.plan(apply, commit)
 *   const outcome = await git.apply(found.work, { digest: apply.candidate, commit, task, revision, branch })
 *
 * What the caller must do
 * - Pass the database of an open StateStore. Write outside any transaction, because a write that
 *   joined one could still vanish after it was reported.
 * - Pass launches exactly as the outbox delivered them. An exact repeat is accepted and any
 *   difference is refused as "conflict".
 * - Resolve the repository id to `work.project` and check consent. This store only keeps that
 *   pairing constant within a task.
 * - Stop the worker before sealing. Ignored files refuse a seal, so build output has to leave
 *   the checkout first.
 * - Give every seal its own run id. One run holds one candidate for good.
 * - Remove secrets from a log and shorten it before calling `log`.
 * - Authorize every lookup against a task the person may see. A digest is not a permission, and
 *   `find` also returns the private project path.
 * - Call `plan` only for a press that the task accepted, after checking policy and the project.
 * - Treat a planned commit as an intention. `git.apply` checks the candidate, the commit and HEAD
 *   again right before it creates the ref. Report `applied` only from its outcome.
 *
 * Limits
 * - The candidate digest is stored as GitWorkspaces computed it. `git.commit` and `git.apply`
 *   compute it again from the checkout.
 * - Each text is at most 16 MiB. It is held in memory and hashed on the calling thread.
 * - Nothing is deleted, so the database grows with every distinct text. When it reaches a few
 *   gigabytes, or larger texts are needed, move the bodies of `evidence_blob` to files named by
 *   digest. The other tables hold digests only and can stay as they are.
 */
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { ownsBranch } from "./branch.ts"
import { type Candidate, isLaunch, type Launch } from "./domain.ts"
import {
  type Candidate as Snapshot,
  type ChangedFile,
  type Entry,
  LIMITS as GIT_LIMITS,
  type Work
} from "./git.ts"

export const LIMITS = {
  /** Applies to each diff, file summary and log. */
  blobBytes: 16 * 1024 * 1024,
  changedFiles: GIT_LIMITS.changedFiles,
  pathBytes: 4_096,
  workIdBytes: 200
} as const

export type Attempt = Extract<Launch, { flow: "attempt" }>
export type Apply = Extract<Launch, { flow: "apply" }>

export interface SealedEvidence {
  /** The revision that sealed this candidate, which can be older than the one asked for. */
  readonly revision: number
  readonly work: Work
  readonly candidate: Candidate
  /** What happened to each changed path, sorted by path. */
  readonly files: ReadonlyArray<{ readonly change: string; readonly path: string }>
}

/** How many files a sealed change touches, each counted once against the base. It names none of them. */
export interface FileCounts {
  readonly added: number
  readonly modified: number
  readonly deleted: number
}

/** Null when a file changed in any other way. No seal holds such a file today, and leaving it out would be a wrong total. */
export function countFiles(files: SealedEvidence["files"]): FileCounts | null {
  const counts = { added: 0, modified: 0, deleted: 0 }
  for (const { change } of files) {
    if (change !== "added" && change !== "modified" && change !== "deleted") return null
    counts[change] += 1
  }
  return counts
}

export type EvidenceErrorCode =
  | "invalid_input"
  | "nested_transaction"
  | "schema_unsupported"
  | "base_mismatch"
  | "head_moved"
  | "staged_changes"
  | "ignored_changes"
  | "not_reviewable"
  | "too_large"
  | "conflict"
  | "not_sealed"
  | "wrong_branch"
  | "corrupt"
  | "store_failed"

/** The message holds the code and at most SQLite's own error name. It never repeats a value. */
export class EvidenceError extends Error {
  override readonly name = "EvidenceError"
  readonly code: EvidenceErrorCode

  constructor(code: EvidenceErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code} (${detail})`)
    this.code = code
  }
}

const SCHEMA = [
  `CREATE TABLE evidence_blob (
    digest TEXT PRIMARY KEY, body BLOB NOT NULL CHECK (length(body) <= ${LIMITS.blobBytes})) STRICT`,
  // `launch` is the digest of the whole approved launch, including its text and route.
  `CREATE TABLE evidence_seal (
    seq INTEGER PRIMARY KEY, run TEXT NOT NULL UNIQUE, task TEXT NOT NULL, revision INTEGER NOT NULL,
    repo TEXT NOT NULL, base TEXT NOT NULL, project TEXT NOT NULL, work TEXT NOT NULL,
    launch TEXT NOT NULL, digest TEXT NOT NULL, tree TEXT NOT NULL, diff TEXT NOT NULL,
    files TEXT NOT NULL, checksum TEXT NOT NULL) STRICT`,
  "CREATE INDEX evidence_seal_digest ON evidence_seal (task, digest, revision)",
  "CREATE INDEX evidence_seal_work ON evidence_seal (project, work)",
  // `launch` is the canonical JSON of the approved launch.
  `CREATE TABLE evidence_plan (
    run TEXT PRIMARY KEY, decision TEXT NOT NULL UNIQUE, launch TEXT NOT NULL,
    target TEXT NOT NULL, checksum TEXT NOT NULL) STRICT`
]

const SELECT_SEAL = `SELECT run, task, revision, repo, base, project, work, launch, digest, tree, diff, files,
  checksum FROM evidence_seal`
const SELECT_PLAN = "SELECT run, decision, launch, target, checksum FROM evidence_plan"

const DIGEST = /^[0-9a-f]{64}$/
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SQLITE_CODE = /^SQLITE_[A-Z0-9_]+$/
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}]/u
const DIFF_HEADER = "diff --git "
const REGULAR_MODES: ReadonlySet<string> = new Set(["100644", "100755"])
const CHANGES: readonly unknown[] = ["added", "deleted", "modified", "retyped"]
const NO_FILE = "none"
const SUMMARY_LINE = /^(added|deleted|modified) (?:none|\d{6}) (?:none|\d{6}) \+\d+ -\d+ (.+)$/
/** Printable ASCII without the space, the double quote and the backslash. */
const PLAIN_PATH = /^[!#-[\]-~]+$/
/** Characters that a reader cannot see, such as controls and direction overrides. */
const HIDDEN = /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu

type Binding = string | number
type Flat = Readonly<Record<string, string | number | null>>
type Checked = { readonly checksum: string }

type SealRow = {
  readonly run: string
  readonly task: string
  readonly revision: number
  readonly repo: string
  readonly base: string
  readonly project: string
  readonly work: string
  readonly launch: string
  readonly digest: string
  readonly tree: string
  readonly diff: string
  readonly files: string
}

type PlanRow = {
  readonly run: string
  readonly decision: string
  readonly launch: string
  readonly target: string
}

export class EvidenceStore {
  readonly #db: Database

  /** Installs its own tables when they are missing. Other tables and pragmas are left alone. */
  constructor(db: Database) {
    this.#db = db
    this.#write(() => {
      const held = db
        .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_schema WHERE name GLOB 'evidence_*'")
        .all()
        .map(({ sql }) => sql ?? "")
      if (held.length === 0) {
        for (const statement of SCHEMA) db.run(statement)
      } else if (held.sort().join("\n") !== [...SCHEMA].sort().join("\n")) {
        throw new EvidenceError("schema_unsupported")
      }
    })
  }

  /**
   * Records the result of an attempt and returns the candidate to report. A snapshot that a
   * person could not review completely is refused and leaves nothing behind.
   */
  seal(attempt: Attempt, work: Work, candidate: Snapshot): Candidate {
    if (!isLaunch(attempt) || attempt.flow !== "attempt" || !isWork(work) || !isSnapshot(candidate)) {
      throw new EvidenceError("invalid_input")
    }
    if (candidate.base !== attempt.base) throw new EvidenceError("base_mismatch")
    if (candidate.headMoved) throw new EvidenceError("head_moved")
    if (candidate.staged > 0) throw new EvidenceError("staged_changes")
    if (candidate.ignored.count > 0) throw new EvidenceError("ignored_changes")
    if (candidate.blockers.length > 0 || candidate.files.length === 0) throw new EvidenceError("not_reviewable")
    if (candidate.files.length > LIMITS.changedFiles) throw new EvidenceError("too_large")
    const summary = new TextEncoder().encode(summarize(candidate.files))
    requireReadable(candidate.patch, candidate.files.length)

    return this.#write(() => {
      const row: SealRow = {
        run: attempt.run,
        task: attempt.task,
        revision: attempt.revision,
        repo: attempt.repo,
        base: attempt.base,
        project: work.project,
        work: work.workId,
        launch: sha256(canonical(attempt)),
        digest: candidate.digest,
        tree: candidate.tree,
        diff: this.#put(candidate.patch),
        files: this.#put(summary)
      }
      this.#requireOwner(row)
      this.#append("evidence_seal", row, this.#row<SealRow>(`${SELECT_SEAL} WHERE run = ?`, row.run))
      return candidateOf(row)
    })
  }

  /**
   * Finds the newest seal of this candidate in the task, up to and including `revision`. The
   * diff is not loaded. Use `read` for it.
   */
  find(task: string, repo: string, base: string, digest: string, revision: number): SealedEvidence | null {
    if (!isLookup(task, repo, base, digest, revision)) throw new EvidenceError("invalid_input")
    return sanitized(() => {
      const row = this.#sealed(task, repo, base, digest, revision)
      if (row === null) return null
      const files = this.read(row.files)
      if (files === null || !this.#exists("SELECT 1 FROM evidence_blob WHERE digest = ?", row.diff)) {
        throw new EvidenceError("corrupt")
      }
      return {
        revision: row.revision,
        work: { project: row.project, workId: row.work },
        candidate: candidateOf(row),
        files: readFiles(files)
      }
    })
  }

  /** Returns a new copy of a stored text after checking its digest. It checks no permission. */
  read(digest: string): Uint8Array | null {
    if (!isDigest(digest)) throw new EvidenceError("invalid_input")
    return sanitized(() => {
      const found = this.#db
        .query<{ body: Uint8Array }, Binding[]>("SELECT body FROM evidence_blob WHERE digest = ?")
        .get(digest)
      if (found === null) return null
      if (sha256(found.body) !== digest) throw new EvidenceError("corrupt")
      return found.body
    })
  }

  /** Keeps the output of a check or review and returns its digest. Empty output is valid. */
  log(text: string): string {
    if (typeof text !== "string") throw new EvidenceError("invalid_input")
    // A string never has more UTF-16 units than UTF-8 bytes, so this avoids encoding a huge one.
    if (text.length > LIMITS.blobBytes) throw new EvidenceError("too_large")
    if (!text.isWellFormed()) throw new EvidenceError("invalid_input")
    return this.#write(() => this.#put(new TextEncoder().encode(text)))
  }

  /**
   * Records the commit that this approved launch is about to publish. The first commit is final
   * for the launch and for its decision.
   */
  plan(launch: Apply, commit: string): void {
    if (!isLaunch(launch) || launch.flow !== "apply" || !isObjectId(commit)) {
      throw new EvidenceError("invalid_input")
    }
    const { base, candidate, decision, repo, revision, run, task, tree } = launch
    if (commit.length !== base.length || commit === base || commit === tree) throw new EvidenceError("invalid_input")
    if (!ownsBranch(launch.branch, task, revision)) throw new EvidenceError("wrong_branch")
    this.#write(() => {
      const sealed = this.#sealed(task, repo, base, candidate, revision)
      if (sealed?.revision !== revision || sealed.tree !== tree) throw new EvidenceError("not_sealed")
      const row: PlanRow = { run, decision, launch: canonical(launch), target: commit }
      const held = this.#row<PlanRow>(`${SELECT_PLAN} WHERE run = ? OR decision = ?`, run, decision)
      this.#append("evidence_plan", row, held)
    })
  }

  /** The commit planned for exactly this launch, or null. It does not say that a branch exists. */
  planned(launch: Apply): string | null {
    if (!isLaunch(launch) || launch.flow !== "apply") throw new EvidenceError("invalid_input")
    return sanitized(() => {
      const held = this.#row<PlanRow>(`${SELECT_PLAN} WHERE run = ?`, launch.run)
      return held !== null && held.launch === canonical(launch) ? held.target : null
    })
  }

  #write<T>(change: () => T): T {
    return sanitized(() => {
      if (this.#db.inTransaction) throw new EvidenceError("nested_transaction")
      return this.#db.transaction(change).immediate()
    })
  }

  /** Stores a text once. A damaged copy is reported and never silently reused. */
  #put(bytes: Uint8Array): string {
    if (bytes.length > LIMITS.blobBytes) throw new EvidenceError("too_large")
    const digest = sha256(bytes)
    if (this.read(digest) === null) {
      // An empty array can reach SQLite as NULL. A one-time statement also keeps no copy of the text.
      this.#db.run("INSERT INTO evidence_blob (digest, body) VALUES (?, coalesce(?, x''))", [digest, bytes])
    }
    return digest
  }

  /** Adds a row, or accepts the held one when it is exactly the same. */
  #append(table: "evidence_seal" | "evidence_plan", row: Flat, held: Checked | null): void {
    const checksum = sha256(canonical(row))
    if (held !== null) {
      if (held.checksum !== checksum) throw new EvidenceError("conflict")
      return
    }
    const fields = { ...row, checksum }
    const names = Object.keys(fields)
    this.#db.run(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      Object.values(fields)
    )
  }

  /** A task keeps one repository, base and project. A checkout never changes its task. */
  #requireOwner({ base, project, repo, task, work }: SealRow): void {
    const foreign = this.#exists(
      `SELECT 1 FROM evidence_seal
       WHERE (task = ? AND NOT (repo = ? AND base = ? AND project = ?))
          OR (project = ? AND work = ? AND task <> ?)
       LIMIT 1`,
      task,
      repo,
      base,
      project,
      project,
      work,
      task
    )
    if (foreign) throw new EvidenceError("conflict")
  }

  #sealed(task: string, repo: string, base: string, digest: string, revision: number): SealRow | null {
    return this.#row<SealRow>(
      `${SELECT_SEAL} WHERE task = ? AND digest = ? AND revision <= ? AND repo = ? AND base = ?
       ORDER BY revision DESC, seq DESC LIMIT 1`,
      task,
      digest,
      revision,
      repo,
      base
    )
  }

  /** Reads one row and checks it against its own checksum. */
  #row<Row extends Flat>(sql: string, ...values: Binding[]): (Row & Checked) | null {
    const found = this.#db.query<Row & Checked, Binding[]>(sql).get(...values)
    if (found === null) return null
    const { checksum, ...fields }: Flat = found
    if (checksum !== sha256(canonical(fields))) throw new EvidenceError("corrupt")
    return found
  }

  #exists(sql: string, ...values: Binding[]): boolean {
    return this.#db.query<unknown, Binding[]>(sql).all(...values).length > 0
  }
}

const candidateOf = ({ diff, digest, files, tree }: SealRow): Candidate => ({ digest, tree, diff, files })

/** JSON with sorted keys, so equal records always give equal text. */
const canonical = (record: Flat): string =>
  JSON.stringify(Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1))))

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

/** SQLite and Git messages can hold values, so only this module's own errors pass unchanged. */
function sanitized<T>(work: () => T): T {
  try {
    return work()
  } catch (error) {
    if (error instanceof EvidenceError) throw error
    const code = error instanceof Error && "code" in error ? error.code : undefined
    throw new EvidenceError("store_failed", typeof code === "string" && SQLITE_CODE.test(code) ? code : undefined)
  }
}

function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const isDigest = (value: unknown): value is string => typeof value === "string" && DIGEST.test(value)
const isObjectId = (value: unknown): value is string => typeof value === "string" && OBJECT_ID.test(value)
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const isText = (value: unknown, maxBytes: number): value is string =>
  typeof value === "string" && value.trim() !== "" && Buffer.byteLength(value) <= maxBytes && !UNSAFE_TEXT.test(value)

/** Borrows the identifier rules of the domain by placing the values in a launch. */
function isLookup(task: string, repo: string, base: string, digest: string, revision: number): boolean {
  return isDigest(digest) &&
    isLaunch({ flow: "attempt", run: task, task, revision, repo, base, route: repo, text: "-", seed: digest })
}

/** Extra fields are allowed, because a prepared Workspace is also a Work. */
function isWork(value: unknown): value is Work {
  if (!isObject(value)) return false
  const { project, workId } = value
  return isText(project, LIMITS.pathBytes) && resolve(project) === project && isText(workId, LIMITS.workIdBytes)
}

/** Checks everything except the single files, which `summarize` checks one by one. */
function isSnapshot(value: unknown): value is Snapshot {
  if (!isObject(value)) return false
  const { base, blockers, digest, files, headMoved, ignored, patch, staged, tree } = value
  return isDigest(digest) && isObjectId(base) && isObjectId(tree) && tree.length === base.length &&
    Array.isArray(files) && Array.isArray(blockers) && patch instanceof Uint8Array &&
    isCount(staged) && typeof headMoved === "boolean" && isObject(ignored) && isCount(ignored.count)
}

const isSide = (value: unknown): value is Entry | null =>
  value === null || (isObject(value) && typeof value.mode === "string" && isObjectId(value.blob))

function isChangedFile(value: unknown): value is ChangedFile {
  if (!isObject(value)) return false
  const { after, before, change, lines, path } = value
  return typeof path === "string" && path !== "" && path.isWellFormed() && !path.includes("\0") &&
    Buffer.byteLength(path) <= LIMITS.pathBytes &&
    CHANGES.includes(change) && isSide(before) && isSide(after) &&
    (change === "added") === (before === null) && (change === "deleted") === (after === null) &&
    (lines === null || (isObject(lines) && isCount(lines.added) && isCount(lines.deleted)))
}

/** The diff must be text and must show every changed file exactly once. */
function requireReadable(patch: Uint8Array, files: number): void {
  if (patch.length > LIMITS.blobBytes) throw new EvidenceError("too_large")
  const text = decode(patch)
  if (text === null || text.includes("\0")) throw new EvidenceError("not_reviewable")
  // Git prefixes every content line, so only a real header can start a line with this text.
  const sections = `\n${text}`.split(`\n${DIFF_HEADER}`)
  if (sections[0] !== "" || sections.length - 1 !== files) throw new EvidenceError("not_reviewable")
}

/**
 * One line per file, sorted by path, with the change, both modes, the line counts and the path.
 *
 *   modified 100644 100755 +2 -1 src/run.ts
 *   added none 100644 +3 -0 "release notes.md"
 */
function summarize(files: readonly ChangedFile[]): string {
  const summary = new Map<string, string>()
  for (const file of files) {
    if (!isChangedFile(file) || summary.has(file.path)) throw new EvidenceError("invalid_input")
    const { after, before, change, lines, path } = file
    const regular = [before, after].every((side) => side === null || REGULAR_MODES.has(side.mode))
    if (change === "retyped" || lines === null || !regular) throw new EvidenceError("not_reviewable")
    const modes = `${before?.mode ?? NO_FILE} ${after?.mode ?? NO_FILE}`
    summary.set(path, `${change} ${modes} +${lines.added} -${lines.deleted} ${quotePath(path)}\n`)
  }
  return [...summary].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, line]) => line).join("")
}

/** Unusual paths become JSON strings in which every hidden character is escaped. */
function quotePath(path: string): string {
  if (PLAIN_PATH.test(path)) return path
  return JSON.stringify(path).replace(HIDDEN, (found) =>
    found.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")
  )
}

/** Recovers the exact paths from a stored summary, so no second copy can disagree with it. */
function readFiles(summary: Uint8Array): Array<{ change: string; path: string }> {
  const text = decode(summary)
  if (text === null) throw new EvidenceError("corrupt")
  return text.slice(0, -1).split("\n").map((line) => {
    const [, change = "", name = ""] = SUMMARY_LINE.exec(line) ?? []
    const path: unknown = name.startsWith('"') ? JSON.parse(name) : name
    if (typeof path !== "string" || path === "") throw new EvidenceError("corrupt")
    return { change, path }
  })
}
