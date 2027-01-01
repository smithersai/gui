/**
 * Isolated local Git work for one trusted repository.
 *
 * The person's files, index, branch and config are read and never written. Each work item gets
 * a detached linked worktree under the private state directory. The repository gains objects,
 * one locked worktree registration and, after Apply, one new branch. Nothing here fetches,
 * pushes, merges or deletes a checkout.
 *
 *   const git = await GitWorkspaces.open({ git: "/usr/bin/git", stateDir })
 *   const source = await git.inspect(project)       // show explainBase(source.head, source.excluded)
 *   const work = { project, workId: attemptId }
 *   const { checkout } = await git.prepare(work, source.head)
 *   // The worker edits files in checkout and stops.
 *   const candidate = await git.seal(work)          // show files, patch, blockers and disclosures
 *   const commit = await git.commit(work, candidate.digest, { message, name, email, at })
 *   // Journal the commit id, then wait for the person's press.
 *   const outcome = await git.apply(work, { digest: candidate.digest, commit, task, revision, branch })
 *
 * Rules for the host
 * - A checkout belongs to its base commit for good. The person may commit, switch or rewrite their own branch
 *   while the work goes on, and none of that changes the checkout, the candidate or the parent of its commit.
 *   Only new work and Apply look at HEAD. See protocol/BASE.md.
 * - Stop the worker before seal. Two full scans must agree, which catches most live writers.
 * - After a crash, call apply again with the journaled values. It reports what it finds.
 * - An interrupted prepare is never resumed or removed. Inspect it and use a new work id.
 * - Empty, binary and symbolic link changes can be inspected and cannot be committed here.
 * - Oversize changes are refused before any object is written. The files stay in place.
 * - Global and system Git config, ignore rules and attributes are not read.
 * - Git may prune an unapplied commit after its grace period. Commit again with the same
 *   details to get the same id.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm } from "node:fs/promises"
import { dirname, isAbsolute, join, sep } from "node:path"
import { ownsBranch } from "./branch.ts"

export const LIMITS = {
  changedFiles: 2_000,
  changedBytes: 20 * 1024 * 1024,
  patchBytes: 20 * 1024 * 1024,
  listingBytes: 64 * 1024 * 1024,
  commandMs: 120_000
} as const

export type Limits = { readonly [K in keyof typeof LIMITS]: number }

const TEXT_BYTES = 200
const MESSAGE_BYTES = 64 * 1024
const IGNORED_SHOWN = 200
const RECORD_VERSION = 1
/** The first release that honors GIT_CONFIG_GLOBAL, encoded as major * 1000 + minor. */
const MINIMUM_GIT = 2_032

const LOCAL_KINDS = ["staged", "unstaged", "untracked", "ignored", "conflicted"] as const

/** Local work in the person's checkout that the base commit does not contain. */
export type Excluded = Readonly<Record<(typeof LOCAL_KINDS)[number], number>>

export interface Work {
  /** Canonical absolute path of a main checkout. */
  readonly project: string
  /** Names one checkout forever. */
  readonly workId: string
}

export interface Project {
  readonly path: string
  readonly head: string
  /** Null when HEAD is detached. */
  readonly branch: string | null
  readonly excluded: Excluded
}

export interface Workspace extends Work {
  readonly base: string
  readonly checkout: string
  readonly gitDir: string
  readonly adminDir: string
  /** Counted when the checkout was prepared. */
  readonly excluded: Excluded
}

export interface Entry {
  readonly mode: string
  readonly blob: string
}

export interface ChangedFile {
  /** The exact path. The patch quotes unusual characters and this field does not. */
  readonly path: string
  readonly change: "added" | "deleted" | "modified" | "retyped"
  readonly before: Entry | null
  readonly after: Entry | null
  /** Null for binary content, which the patch names without showing. */
  readonly lines: { readonly added: number; readonly deleted: number } | null
}

export type Blocker = "empty" | "binary" | "symlink"

export interface Candidate {
  /** Covers the base, the tree and every changed path, mode and blob. */
  readonly digest: string
  readonly base: string
  readonly tree: string
  readonly files: readonly ChangedFile[]
  readonly patch: Uint8Array
  /** Any entry prevents commit and apply. */
  readonly blockers: readonly Blocker[]
  /** Paths staged in the checkout. The snapshot takes file content and never staged content. */
  readonly staged: number
  /** The worker committed or switched. Its commits are not applied, only the final files. */
  readonly headMoved: boolean
  /** Left out of the snapshot. Whole directories count once and `paths` can be shorter. */
  readonly ignored: { readonly count: number; readonly paths: readonly string[] }
}

export interface CommitDetails {
  readonly message: string
  readonly name: string
  readonly email: string
  /** Unix seconds. Record it once so a repeat yields the same commit. */
  readonly at: number
}

export interface Target {
  readonly digest: string
  readonly commit: string
  readonly task: string
  readonly revision: number
  /** The short name. It must belong to this task and revision. */
  readonly branch: string
  /**
   * The commit at HEAD that the person was told about, when it is not the base. Apply goes on only while HEAD is at
   * the base or at exactly this commit, and only when this commit contains the base.
   */
  readonly head?: string
}

/** Where the person's HEAD is, compared with the commit that some work started from. */
export interface Position {
  /** Null on a branch without commits. */
  readonly head: string | null
  /** True when HEAD is at the base or its history contains it. */
  readonly contains: boolean
}

/** `found` is the branch's commit, or null when there is no such branch. */
export interface BranchState {
  readonly found: string | null
  readonly holds: boolean
}

export type ApplyOutcome =
  | { readonly kind: "applied" | "already_applied"; readonly ref: string; readonly commit: string }
  /** A null `found` means that another ref or a lock blocks this name. */
  | { readonly kind: "ref_conflict"; readonly ref: string; readonly found: string | null }
  /** HEAD is at `found`, which is neither the base nor the commit that the person was told about. */
  | { readonly kind: "head_moved"; readonly ref: string; readonly found: string | null }
  /** HEAD is where the person was told, and its history does not contain the base. */
  | { readonly kind: "base_diverged"; readonly ref: string; readonly found: string }

export type GitErrorCode =
  | "invalid_input"
  | "unsafe_path"
  | "unsupported"
  | "head_moved"
  | "identity_conflict"
  | "not_found"
  | "setup_incomplete"
  | "workspace_damaged"
  | "candidate_moving"
  | "candidate_changed"
  | "not_reviewable"
  | "commit_mismatch"
  | "too_large"
  | "timed_out"
  | "git_failed"
  | "git_unavailable"
  | "state_unavailable"

/** The message holds fixed text only. It never repeats a path, a value or Git's own output. */
export class GitError extends Error {
  override readonly name = "GitError"
  readonly code: GitErrorCode
  /** Names the cause in fixed words, for example the Git feature that is not supported. */
  readonly detail: string | null

  constructor(code: GitErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code} (${detail})`)
    this.code = code
    this.detail = detail ?? null
  }
}

const ENVIRONMENT = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_ALLOW_PROTOCOL: "none",
  // Reflog entries need a name. Commits always override it.
  GIT_COMMITTER_NAME: "Smithers",
  GIT_COMMITTER_EMAIL: "smithers@localhost"
} as const

const OVERRIDES = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null",
  "core.autocrlf=false",
  "core.safecrlf=false",
  "core.fileMode=true",
  "core.symlinks=true",
  "core.untrackedCache=false",
  "core.splitIndex=false",
  "core.protectHFS=true",
  "core.quotePath=false",
  "core.fsync=objects,reference",
  "add.ignoreErrors=false",
  "credential.helper=",
  "gc.auto=0",
  "maintenance.auto=false",
  "i18n.commitEncoding=UTF-8",
  "submodule.recurse=false",
  "worktree.useRelativePaths=false"
].flatMap((setting) => ["-c", setting])

const REFUSED_CONFIG: ReadonlyArray<readonly [RegExp, string]> = [
  [/^filter\./, "content filters"],
  [/^core\.worktree$/, "redirected worktree"],
  [/^extensions\.partialclone$|^remote\..*\.(?:promisor|partialclonefilter)$/, "partial clone"]
]

/** Refused unless the value is exactly "false". */
const REFUSED_SWITCHES = new Map([
  ["core.bare", "bare repository"],
  ["core.sparsecheckout", "sparse checkout"],
  ["index.sparse", "sparse checkout"],
  ["extensions.worktreeconfig", "per-worktree config"]
])

/** Attributes that make stored bytes differ from the files a person reviews. */
const REFUSED_ATTRIBUTES = ["filter", "ident", "working-tree-encoding"] as const

const PINNED_ENTRIES = ["HEAD", "config", "index", "info", "objects", "packed-refs", "refs", "worktrees"]

const DIFF = [
  "diff-tree", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color",
  "--full-index", "--src-prefix=a/", "--dst-prefix=b/"
] as const

const CHANGES: Readonly<Record<string, ChangedFile["change"] | undefined>> = {
  A: "added",
  D: "deleted",
  M: "modified",
  T: "retyped"
}

const SYMLINK = "120000"
const GITLINK = "160000"
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}]/u

interface Place {
  readonly gitDir: string
  readonly adminDir: string
  readonly checkout: string
  readonly record: string
}

interface Saved extends Work {
  readonly version: number
  readonly base: string
  readonly excluded: Excluded
  /** Inodes of the pinned directories. Null until setup has been verified. */
  readonly identity: string | null
}

interface Call {
  readonly gitDir: string
  /** Defaults to an empty private directory, so no checkout can influence the command. */
  readonly workTree?: string
  readonly index?: string
  readonly stdin?: string
  readonly env?: Readonly<Record<string, string>>
  readonly maxBytes?: number
  readonly allow?: readonly number[]
}

export class GitWorkspaces {
  readonly #binary: string
  readonly #state: string
  readonly #empty: string
  readonly #limits: Limits

  private constructor(binary: string, state: string, limits: Limits) {
    this.#binary = binary
    this.#state = state
    this.#empty = join(state, "empty")
    this.#limits = limits
  }

  /** `stateDir` must exist, be canonical, private to this user and outside every repository. */
  static async open(options: {
    readonly git: string
    readonly stateDir: string
    readonly limits?: Partial<Limits>
  }): Promise<GitWorkspaces> {
    const { git, stateDir } = options
    if (!isAbsolute(git)) throw new GitError("invalid_input", "git")
    const { mode } = await requireDirectory("state directory", stateDir)
    if ((mode & 0o077) !== 0) throw new GitError("unsafe_path", "state directory is not private")
    for (let at = stateDir; ; at = dirname(at)) {
      if ((await stats(join(at, ".git"))) !== null) {
        throw new GitError("unsafe_path", "state directory is inside a repository")
      }
      if (dirname(at) === at) break
    }
    for (const name of ["checkouts", "records", "scratch", "empty"]) {
      await disk(mkdir(join(stateDir, name), { recursive: true, mode: 0o700 }))
      await requireDirectory("state directory", join(stateDir, name))
    }
    const self = new GitWorkspaces(git, stateDir, { ...LIMITS, ...options.limits })
    const { code, out } = await run(git, {
      args: ["version"],
      step: "version",
      cwd: self.#empty,
      env: { ...ENVIRONMENT, HOME: self.#empty },
      stdin: "",
      maxBytes: self.#limits.listingBytes,
      timeoutMs: self.#limits.commandMs
    })
    const [, major, minor] = /^git version (\d+)\.(\d+)/.exec(out.toString("latin1")) ?? []
    const version = Number(major) * 1_000 + Number(minor)
    if (code !== 0 || !(version >= MINIMUM_GIT)) throw new GitError("git_unavailable", "version")
    return self
  }

  /** Reads the repository and refuses anything that later steps cannot handle faithfully. */
  async inspect(project: string): Promise<Project> {
    const gitDir = await this.#repository(project)
    const head = await this.#resolve(gitDir, "HEAD^{commit}")
    if (head === null) throw new GitError("unsupported", "repository without commits")
    await this.#requireSupportedTree(gitDir, head)
    const branch = await this.#exec(["symbolic-ref", "--quiet", "--short", "HEAD"], { gitDir, allow: [0, 1] })
    return {
      path: project,
      head,
      branch: branch.code === 0 ? decode(branch.out).trimEnd() : null,
      excluded: await this.#localWork(gitDir, project)
    }
  }

  /**
   * Tells where HEAD is now and whether its history contains `base`. It reads commits and no files, so it also
   * answers when the commit at HEAD uses a feature that `inspect` refuses. A base that Git no longer has is not
   * contained.
   */
  async compare(project: string, base: string): Promise<Position> {
    requireObjectId("base", base)
    const gitDir = await this.#repository(project)
    const head = await this.#resolve(gitDir, "HEAD^{commit}")
    return { head, contains: head !== null && (await this.#isIn(gitDir, base, head)) }
  }

  /** Lists every regular file of a commit. Reads objects only, so local edits have no effect. */
  async tracked(project: string, commit: string): Promise<string[]> {
    requireObjectId("commit", commit)
    const gitDir = await this.#repository(project)
    const entries = await this.#list(["ls-tree", "-r", "-z", "--full-tree", commit], { gitDir })
    return entries.filter((entry) => entry.startsWith("100")).map((entry) => entry.slice(entry.indexOf("\t") + 1))
  }

  /**
   * Writes the files of a stored tree or commit into an existing empty folder, then reads them back. It
   * rejects unless the folder holds exactly that tree. Nothing links the folder to the repository.
   */
  async export(project: string, tree: string, folder: string): Promise<void> {
    requireObjectId("tree", tree)
    await requireDirectory("folder", folder)
    const gitDir = await this.#repository(project)
    const wanted = await this.#resolve(gitDir, `${tree}^{tree}`)
    if (wanted === null) throw new GitError("not_found")
    await this.#withIndex(async (index) => {
      await this.#exec(["read-tree", wanted], { gitDir, index })
      await this.#exec(["checkout-index", "--all", `--prefix=${folder}/`], { gitDir, index })
    })
    const written = await this.#withIndex((index) => this.#snapshot({ gitDir, checkout: folder }, wanted, index))
    if (written !== wanted) throw new GitError("unsupported", "files that do not check out unchanged")
  }

  /**
   * Observes the branch of one revision. `holds` tells whether it is at `commit` or grew from it, so a
   * person who already continued on the branch does not make a finished Apply look lost.
   */
  async branch(project: string, target: Omit<Target, "digest" | "head">): Promise<BranchState> {
    const { commit } = target
    requireObjectId("commit", commit)
    const gitDir = await this.#repository(project)
    const found = await this.#resolve(gitDir, branchRef(target))
    if (found === null) return { found, holds: false }
    return { found, holds: found === commit || (await this.#isIn(gitDir, commit, found)) }
  }

  /**
   * Creates the checkout, or returns the existing one for the same work and commit. HEAD has to be at that commit
   * when the checkout is made, and never again after that. An existing checkout is checked against the config and
   * the attributes of this moment, so a repository that stopped being supported is refused here too.
   *
   * `pinned` is for later work on a task that already started from this commit. The checkout then starts there
   * wherever HEAD is. Nothing else is different, and no other commit is ever taken instead.
   */
  async prepare(
    work: Work, expectedCommit: string, { pinned = false }: { readonly pinned?: boolean } = {}
  ): Promise<Workspace> {
    requireObjectId("expected commit", expectedCommit)
    const place = this.#place(work)
    if ((await stats(place.record)) !== null) {
      const known = await this.resume(work)
      if (known.base !== expectedCommit) throw new GitError("identity_conflict")
      await this.#requireSupportedTree(known.gitDir, known.base)
      return known
    }
    const source = pinned ? await this.#inspectBase(work.project, expectedCommit) : await this.inspect(work.project)
    if (source.head !== expectedCommit) throw new GitError("head_moved")
    if ((await stats(place.checkout)) !== null || (await stats(place.adminDir)) !== null) {
      throw new GitError("workspace_damaged", "unrecorded workspace")
    }
    const saved: Saved = {
      version: RECORD_VERSION,
      project: work.project,
      workId: work.workId,
      base: expectedCommit,
      excluded: source.excluded,
      identity: null
    }
    await save(place.record, saved, "claim")
    // The lock keeps Git's own pruning away if a worker removes the checkout's .git link.
    await this.#exec(
      ["worktree", "add", "--quiet", "--detach", "--lock", place.checkout, expectedCommit],
      { gitDir: place.gitDir }
    )
    // Case collisions and forced line endings would otherwise appear as the worker's edits.
    const tree = await this.#withIndex((index) => this.#snapshot(place, expectedCommit, index))
    if (tree !== (await this.#resolve(place.gitDir, `${expectedCommit}^{tree}`))) {
      throw new GitError("unsupported", "files that do not check out unchanged")
    }
    await save(place.record, { ...saved, identity: await identify(place) }, "replace")
    return this.resume(work)
  }

  /** Validates a recorded checkout. Reads only, so it is safe at every boot. */
  async resume(work: Work): Promise<Workspace> {
    const place = this.#place(work)
    if ((await stats(place.record)) === null) throw new GitError("not_found")
    let saved: unknown
    try {
      saved = JSON.parse(await readFile(place.record, "utf8"))
    } catch {
      saved = null
    }
    if (!isSaved(saved) || saved.project !== work.project || saved.workId !== work.workId) {
      throw new GitError("workspace_damaged", "record")
    }
    if (saved.identity === null) throw new GitError("setup_incomplete")
    await this.#repository(work.project)
    if ((await identify(place)) !== saved.identity) throw new GitError("workspace_damaged", "directory replaced")
    const link = await readFile(join(place.adminDir, "gitdir"), "utf8").catch(() => "")
    const common = await readFile(join(place.adminDir, "commondir"), "utf8").catch(() => "")
    if (link.trimEnd() !== join(place.checkout, ".git") || common.trimEnd() !== "../..") {
      throw new GitError("workspace_damaged", "registration")
    }
    return {
      project: saved.project,
      workId: saved.workId,
      base: saved.base,
      checkout: place.checkout,
      gitDir: place.gitDir,
      adminDir: place.adminDir,
      excluded: saved.excluded
    }
  }

  /** Snapshots the files as a Git tree. The checkout and its own index are not changed. */
  async seal(work: Work): Promise<Candidate> {
    const { base, checkout, gitDir, adminDir } = await this.resume(work)
    const place = this.#place(work)
    const first = await this.#withIndex((index) => this.#snapshot(place, base, index))
    return this.#withIndex(async (index) => {
      const tree = await this.#snapshot(place, base, index)
      if (tree !== first) throw new GitError("candidate_moving")

      // Without a checkout or an index, a worker's .gitattributes cannot hide text from review.
      const plain = { gitDir, index: join(this.#empty, "no-index") }
      const counts = new Map<string, ChangedFile["lines"]>()
      for (const line of await this.#list([...DIFF, "--numstat", "-z", base, tree], plain)) {
        const [added = "", deleted = ""] = line.split("\t", 2)
        const path = line.slice(added.length + deleted.length + 2)
        counts.set(path, added === "-" ? null : { added: Number(added), deleted: Number(deleted) })
      }
      const raw = await this.#list([...DIFF, "--raw", "-z", base, tree], plain)
      const files: ChangedFile[] = []
      for (let at = 0; at < raw.length; at += 2) files.push(changedFile(raw[at], raw[at + 1], counts))
      await this.#refuseConversions(gitDir, index, files.map((file) => file.path))

      const patch = await this.#exec([...DIFF, "--patch", base, tree], {
        ...plain,
        maxBytes: this.#limits.patchBytes
      })
      const ignored = await this.#list(
        ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
        { gitDir, workTree: checkout, index }
      )
      const own = { gitDir: adminDir, workTree: checkout }
      const staged = await this.#list(["diff-index", "--cached", "--name-only", "-z", base], own)

      const blockers: Blocker[] = []
      if (files.length === 0) blockers.push("empty")
      if (files.some((file) => file.lines === null)) blockers.push("binary")
      if (files.some((file) => file.after?.mode === SYMLINK)) blockers.push("symlink")
      const facts = files.map(({ path, before, after }) => [path, before, after])
      return {
        digest: sha256(JSON.stringify(["smithers-candidate-1", base, tree, facts])),
        base,
        tree,
        files,
        patch: patch.out,
        blockers,
        staged: staged.length,
        headMoved: (await this.#resolve(adminDir, "HEAD")) !== base,
        ignored: { count: ignored.length, paths: ignored.slice(0, IGNORED_SHOWN) }
      }
    })
  }

  /** Writes a commit object for exactly the reviewed snapshot. No ref points to it yet. */
  async commit(work: Work, digest: string, details: CommitDetails): Promise<string> {
    const { message, name, email, at } = details
    if (message.trim() === "" || message.includes("\0") || Buffer.byteLength(message) > MESSAGE_BYTES) {
      throw new GitError("invalid_input", "message")
    }
    for (const value of [name, email]) {
      requireText("author", value)
      if (/[<>]/.test(value)) throw new GitError("invalid_input", "author")
    }
    if (!Number.isSafeInteger(at) || at < 0) throw new GitError("invalid_input", "at")
    const { base, tree } = await this.#reviewed(work, digest)
    const date = `@${at} +0000`
    const { out } = await this.#exec(["commit-tree", "-p", base, "-F", "-", tree], {
      gitDir: this.#place(work).gitDir,
      stdin: message,
      env: {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
        GIT_COMMITTER_DATE: date
      }
    })
    return decode(out).trimEnd()
  }

  /**
   * Creates the task branch if it is absent. The caller owns the human press and the journal.
   * The branch is checked first, so a lost reply is answered even if the checkout has changed.
   * The new commit always has the base as its parent, wherever HEAD is. HEAD may still move right after its
   * check, which only leaves the new branch behind it.
   */
  async apply(work: Work, target: Target): Promise<ApplyOutcome> {
    const { digest, commit } = target
    requireObjectId("commit", commit)
    if (target.head !== undefined) requireObjectId("head", target.head)
    const ref = branchRef(target)
    const gitDir = await this.#repository(work.project)
    const present = await this.#resolve(gitDir, ref)
    if (present === commit) return { kind: "already_applied", ref, commit }
    if (present !== null) return { kind: "ref_conflict", ref, found: present }

    const { base } = await this.resume(work)
    const head = await this.#resolve(gitDir, "HEAD^{commit}")
    if (head === null || (head !== base && head !== target.head)) return { kind: "head_moved", ref, found: head }
    if (!(await this.#isIn(gitDir, base, head))) return { kind: "base_diverged", ref, found: head }
    const { tree } = await this.#reviewed(work, digest)
    const object = await this.#exec(["cat-file", "commit", commit], { gitDir, allow: [0, 128] })
    if (!object.out.toString("latin1").startsWith(`tree ${tree}\nparent ${base}\nauthor `)) {
      throw new GitError("commit_mismatch")
    }
    // An all-zero old value means that the ref must not exist.
    const { code } = await this.#exec(
      ["update-ref", "--no-deref", "-m", "smithers: apply", ref, commit, "0".repeat(commit.length)],
      { gitDir, allow: [0, 1, 128] }
    )
    const found = await this.#resolve(gitDir, ref)
    if (found !== commit) return { kind: "ref_conflict", ref, found }
    return { kind: code === 0 ? "applied" : "already_applied", ref, commit }
  }

  async #reviewed(work: Work, digest: string): Promise<Candidate> {
    const current = await this.seal(work)
    if (current.digest !== digest) throw new GitError("candidate_changed")
    if (current.blockers.length > 0) throw new GitError("not_reviewable", current.blockers.join(", "))
    return current
  }

  #place({ project, workId }: Work): Place {
    requireText("work id", workId)
    const name = `smithers-${sha256(JSON.stringify([project, workId])).slice(0, 24)}`
    const gitDir = join(project, ".git")
    return {
      gitDir,
      adminDir: join(gitDir, "worktrees", name),
      checkout: join(this.#state, "checkouts", name),
      record: join(this.#state, "records", `${name}.json`)
    }
  }

  /** Runs before every operation, because config can change between them. */
  async #repository(project: string): Promise<string> {
    await requireDirectory("project", project)
    if (contains(project, this.#state) || contains(this.#state, project)) {
      throw new GitError("unsafe_path", "project overlaps the state directory")
    }
    const gitDir = join(project, ".git")
    const info = await stats(gitDir)
    if (info === null) throw new GitError("unsupported", "no repository at this path")
    if (!info.isDirectory() || (await stats(join(gitDir, "commondir"))) !== null) {
      throw new GitError("unsupported", "linked worktree")
    }
    for (const name of PINNED_ENTRIES) {
      if ((await stats(join(gitDir, name)))?.isSymbolicLink()) {
        throw new GitError("unsafe_path", "symbolic link in the repository directory")
      }
    }
    for (const entry of await this.#list(["config", "--null", "--list"], { gitDir })) {
      const [key = ""] = entry.split("\n", 1)
      const feature = REFUSED_CONFIG.find(([pattern]) => pattern.test(key))?.[1] ??
        (entry === `${key}\nfalse` ? undefined : REFUSED_SWITCHES.get(key))
      if (feature !== undefined) throw new GitError("unsupported", feature)
    }
    return gitDir
  }

  /** What `inspect` tells and refuses, for a commit that HEAD may have left. The local work is still that of HEAD. */
  async #inspectBase(project: string, commit: string): Promise<Pick<Project, "head" | "excluded">> {
    const gitDir = await this.#repository(project)
    const head = await this.#resolve(gitDir, `${commit}^{commit}`)
    if (head === null) throw new GitError("not_found")
    await this.#requireSupportedTree(gitDir, head)
    return { head, excluded: await this.#localWork(gitDir, project) }
  }

  /** True when `commit` is `tip` or in its history. A commit that Git no longer has is in no history. */
  async #isIn(gitDir: string, commit: string, tip: string): Promise<boolean> {
    if (commit === tip) return true
    const { code } = await this.#exec(["merge-base", "--is-ancestor", commit, tip], { gitDir, allow: [0, 1, 128] })
    return code === 0
  }

  async #requireSupportedTree(gitDir: string, commit: string): Promise<void> {
    await this.#withIndex(async (index) => {
      await this.#exec(["read-tree", commit], { gitDir, index })
      const paths: string[] = []
      for (const entry of await this.#list(["ls-files", "--stage", "-z"], { gitDir, index })) {
        const path = entry.slice(entry.indexOf("\t") + 1)
        if (entry.startsWith(GITLINK) || path === ".gitmodules") throw new GitError("unsupported", "submodules")
        if (entry.startsWith(SYMLINK)) throw new GitError("unsupported", "tracked symbolic links")
        paths.push(path)
      }
      await this.#refuseConversions(gitDir, index, paths)
    })
  }

  async #refuseConversions(gitDir: string, index: string, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return
    const found = await this.#list(["check-attr", "--cached", "--stdin", "-z", ...REFUSED_ATTRIBUTES], {
      gitDir,
      index,
      stdin: `${paths.join("\0")}\0`
    })
    for (let at = 2; at < found.length; at += 3) {
      if (found[at] !== "unspecified" && found[at] !== "unset") throw new GitError("unsupported", "content filters")
    }
  }

  async #localWork(gitDir: string, project: string): Promise<Excluded> {
    const count = { staged: 0, unstaged: 0, untracked: 0, ignored: 0, conflicted: 0 }
    const entries = await this.#list(
      ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching",
        "--no-renames", "--ignore-submodules=all"],
      { gitDir, workTree: project }
    )
    for (const entry of entries) {
      if (entry.startsWith("?")) count.untracked += 1
      else if (entry.startsWith("!")) count.ignored += 1
      else if (entry.startsWith("u")) count.conflicted += 1
      else if (entry.startsWith("1")) {
        if (entry[2] !== ".") count.staged += 1
        if (entry[3] !== ".") count.unstaged += 1
      }
    }
    return count
  }

  /** Starts from an index without file times, so every file is compared by content. */
  async #snapshot({ gitDir, checkout }: Pick<Place, "checkout" | "gitDir">, base: string, index: string): Promise<string> {
    const files = { gitDir, workTree: checkout, index }
    await this.#exec(["read-tree", base], { gitDir, index })
    await this.#exec(["update-index", "-q", "--refresh"], { ...files, allow: [0, 1] })
    const changed = await this.#list(["ls-files", "-z", "--modified", "--others", "--exclude-standard"], files)
    if (changed.length > this.#limits.changedFiles) throw new GitError("too_large", "changed files")
    let bytes = 0
    for (const path of changed) {
      if (path.endsWith("/")) throw new GitError("unsupported", "nested repository")
      bytes += (await stats(join(checkout, path)))?.size ?? 0
    }
    if (bytes > this.#limits.changedBytes) throw new GitError("too_large", "changed bytes")
    await this.#exec(["add", "--all"], files)
    return decode((await this.#exec(["write-tree"], { gitDir, index })).out).trimEnd()
  }

  async #withIndex<T>(use: (index: string) => Promise<T>): Promise<T> {
    const directory = await disk(mkdtemp(join(this.#state, "scratch", "index-")))
    try {
      return await use(join(directory, "index"))
    } finally {
      await disk(rm(directory, { recursive: true, force: true }))
    }
  }

  async #resolve(gitDir: string, name: string): Promise<string | null> {
    const { code, out } = await this.#exec(["rev-parse", "--verify", "--quiet", name], { gitDir, allow: [0, 1] })
    return code === 0 ? decode(out).trimEnd() : null
  }

  async #list(args: readonly string[], call: Call): Promise<string[]> {
    return decode((await this.#exec(args, call)).out).split("\0").slice(0, -1)
  }

  async #exec(args: readonly string[], call: Call): Promise<Result> {
    const step = args[0] ?? "git"
    const workTree = call.workTree ?? this.#empty
    const result = await run(this.#binary, {
      args: ["--no-pager", ...OVERRIDES, `--git-dir=${call.gitDir}`, `--work-tree=${workTree}`, ...args],
      step,
      cwd: workTree,
      env: {
        ...ENVIRONMENT,
        HOME: this.#empty,
        ...(call.index === undefined ? {} : { GIT_INDEX_FILE: call.index }),
        ...call.env
      },
      stdin: call.stdin ?? "",
      maxBytes: call.maxBytes ?? this.#limits.listingBytes,
      timeoutMs: this.#limits.commandMs
    })
    if (!(call.allow ?? [0]).includes(result.code)) {
      throw new GitError("git_failed", `${step} exited ${result.code}`)
    }
    return result
  }
}

/** The only destination that apply can write. */
function branchRef({ branch, revision, task }: Pick<Target, "branch" | "revision" | "task">): string {
  if (!ownsBranch(branch, task, revision)) throw new GitError("invalid_input", "branch")
  return `refs/heads/${branch}`
}

/** Says what the work starts from and which local work it leaves out. */
export function explainBase(base: string, excluded: Excluded): string {
  const start = `Work starts from commit ${base.slice(0, 12)}.`
  const parts = LOCAL_KINDS.filter((kind) => excluded[kind] > 0).map((kind) => `${excluded[kind]} ${kind}`)
  if (parts.length === 0) return `${start} Your checkout has no other local work.`
  return `${start} Local work outside that commit stays in your checkout and is not included (${parts.join(", ")}).`
}

interface Command {
  readonly args: readonly string[]
  readonly step: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly stdin: string
  readonly maxBytes: number
  readonly timeoutMs: number
}

interface Result {
  readonly code: number
  readonly out: Buffer
}

/** Runs one process without a shell. Its error output is discarded because it can hold paths. */
function run(file: string, command: Command): Promise<Result> {
  const { step, maxBytes, timeoutMs } = command
  return new Promise<Result>((resolve, reject) => {
    const child = spawn(file, [...command.args], {
      cwd: command.cwd,
      env: { ...command.env },
      detached: true,
      stdio: ["pipe", "pipe", "ignore"]
    })
    const chunks: Buffer[] = []
    let size = 0
    let failure: GitError | null = null
    const stop = (error: GitError): void => {
      if (failure !== null) return
      failure = error
      try {
        // Git starts helpers of its own, so the whole process group has to end.
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    }
    const timer = setTimeout(() => stop(new GitError("timed_out", step)), timeoutMs)
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) stop(new GitError("too_large", `${step} output`))
      else if (failure === null) chunks.push(chunk)
    })
    // A process that exits early closes its input. The exit code reports the reason.
    child.stdin.on("error", () => {})
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (failure !== null) reject(failure)
      else if (code === null) reject(new GitError("git_failed", `${step} was killed`))
      else resolve({ code, out: Buffer.concat(chunks) })
    })
    child.stdin.end(command.stdin)
  }).catch((error: unknown) => {
    throw error instanceof GitError ? error : new GitError("git_unavailable", step)
  })
}

function changedFile(
  header: string | undefined,
  path: string | undefined,
  counts: ReadonlyMap<string, ChangedFile["lines"]>
): ChangedFile {
  const [oldMode = "", newMode = "", oldBlob = "", newBlob = "", letter = ""] = (header ?? "").slice(1).split(" ")
  const change = CHANGES[letter]
  const lines = path === undefined ? undefined : counts.get(path)
  if (path === undefined || change === undefined || lines === undefined) {
    throw new GitError("git_failed", "unexpected diff-tree output")
  }
  if (newMode === GITLINK) throw new GitError("unsupported", "nested repository")
  return {
    path,
    change,
    before: change === "added" ? null : { mode: oldMode, blob: oldBlob },
    after: change === "deleted" ? null : { mode: newMode, blob: newBlob },
    lines
  }
}

function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new GitError("unsupported", "names that are not UTF-8")
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function contains(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

function requireText(field: string, value: string): void {
  if (value.trim() === "" || Buffer.byteLength(value) > TEXT_BYTES || UNSAFE_TEXT.test(value)) {
    throw new GitError("invalid_input", field)
  }
}

function requireObjectId(field: string, value: string): void {
  if (!OBJECT_ID.test(value)) throw new GitError("invalid_input", field)
}

/** Accepts only the canonical spelling, so no component can be a symbolic link. */
async function requireDirectory(field: string, path: string): Promise<Stats> {
  if (!isAbsolute(path) || UNSAFE_TEXT.test(path)) throw new GitError("invalid_input", field)
  const info = await stats(path)
  const real = await realpath(path).catch(() => null)
  if (info === null || !info.isDirectory() || real !== path || info.uid !== process.getuid?.()) {
    throw new GitError("unsafe_path", field)
  }
  return info
}

async function stats(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (isObject(error) && (error["code"] === "ENOENT" || error["code"] === "ENOTDIR")) return null
    throw new GitError("unsafe_path", "unreadable path")
  }
}

/** Device numbers can change at restart, so only inodes are compared. */
async function identify({ gitDir, adminDir, checkout }: Place): Promise<string> {
  const inodes: number[] = []
  for (const path of [gitDir, adminDir, checkout]) {
    const info = await stats(path)
    if (info === null || !info.isDirectory()) throw new GitError("workspace_damaged", "directory missing")
    inodes.push(info.ino)
  }
  return inodes.join(" ")
}

/** A claim fails if the record exists. A replacement is complete or absent after a crash. */
async function save(path: string, record: Saved, mode: "claim" | "replace"): Promise<void> {
  const target = mode === "claim" ? path : `${path}.next`
  const file = await disk(open(target, "wx", 0o600))
  try {
    await disk(file.writeFile(JSON.stringify(record)))
    await disk(file.sync())
  } finally {
    await file.close()
  }
  if (mode === "replace") await disk(rename(target, path))
  const directory = await disk(open(dirname(path), "r"))
  try {
    await disk(directory.sync())
  } finally {
    await directory.close()
  }
}

/** File system errors carry private paths, so they are replaced. */
async function disk<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch {
    throw new GitError("state_unavailable")
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isSaved(value: unknown): value is Saved {
  if (!isObject(value)) return false
  const { version, project, workId, base, excluded, identity } = value
  return version === RECORD_VERSION && typeof project === "string" && typeof workId === "string" &&
    typeof base === "string" && OBJECT_ID.test(base) &&
    (identity === null || typeof identity === "string") &&
    isObject(excluded) && LOCAL_KINDS.every((kind) => Number.isSafeInteger(excluded[kind]))
}
