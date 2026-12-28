/**
 * Durable state for one workspace that belongs to one person.
 *
 * app-core decides who may run a command and keeps live rows in memory. This adapter plugs a
 * SQLite journal into the `commit` hook of `Core.make`. An accepted command commits its rows,
 * receipt, reply and launches in one transaction before any reader can see them.
 *
 *   const store = StateStore.open({ directory, outside: [repository], workspace, owner })
 *   const engine = await Effect.runPromise(store.mount({ credentials, flows, projections }))
 *   const core = await Effect.runPromise(engine.openPerson({ session }))
 *   const intent = bindRequest(client, request, { operation: "task/save", payload })
 *   const done = await Effect.runPromise(core.submit(intent))
 *
 * Who must use it, and how
 * - The command server gives every intent an identity with `bindRequest`, using the client it
 *   authenticated. The same bound intent goes to `engine.confirm` and `submit`, so a
 *   confirmation covers one request. MCP callers see the identity as a required `request` field.
 * - The catalog passes all flows to `mount`. A flow added later with `engine.register` cannot
 *   commit. Handlers stay synchronous and reach the outside world only through `tx.launch`.
 * - The launcher reads `outbox`, starts each launch with its id as the execution id, then calls
 *   `acknowledge`. Delivery is at least once. To hand over to the operation ledger, call
 *   `Operations.prepare` and `acknowledge` inside one `store.db.transaction(...).immediate()`.
 * - The publisher walks `changes` and applies the pages together once `done` is true. After
 *   "resync_required" it starts again from null.
 * - `changes`, `outbox` and `db` skip app-core's capability checks. Filter what they return
 *   before it reaches a frame or an agent, and never write studio tables through `db`.
 * - After "stale_engine", drop the engine, mount again and retry the same request. A stale
 *   engine refuses commands and still answers reads from its old memory.
 *
 * Limits of this adapter
 * - app-core has no delete, so a removed row reads as null through `core.read`.
 * - app-core bounds each payload and output to 64 KiB. Its receipts stay in memory until the
 *   next mount, even after old replies have left the disk.
 * - The fence protects data and does not keep a second host process from starting.
 * - SQLite's macOS `fullfsync` setting stays at its default, so power loss is not covered.
 */
import { CauseReceipt, Core, type Principal } from "@smthrs/app-core"
import { Database } from "bun:sqlite"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"

export const LIMITS = {
  nameBytes: 200,
  requestBytes: 1_024,
  rowBytes: 64 * 1024,
  commitBytes: 1024 * 1024,
  /** Also the size of a change page, so that a page always holds at least one whole commit. */
  commitRows: 256,
  commitLaunches: 16,
  workspaceRows: 50_000,
  outstandingLaunches: 4_096,
  outboxPage: 256,
  history: 10_000,
  busyMs: 1_000
} as const

/** Earlier versions can corrupt a write-ahead log. See https://www.sqlite.org/wal.html */
export const MINIMUM_SQLITE = "3.51.3"

const SCHEMA_VERSION = 1
const REQUEST = "request"
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.db$/
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}]/u

const SCHEMA = [
  `CREATE TABLE studio_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1), workspace TEXT NOT NULL, owner TEXT NOT NULL,
    epoch TEXT NOT NULL, fence INTEGER NOT NULL) STRICT`,
  // Identities are kept for good, so an old request can expire but can never run twice.
  `CREATE TABLE studio_request (
    seq INTEGER PRIMARY KEY, act TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL,
    UNIQUE (act, request)) STRICT`,
  `CREATE TABLE studio_reply (
    seq INTEGER PRIMARY KEY, owner TEXT, receipt TEXT NOT NULL, output TEXT NOT NULL) STRICT`,
  // `ord` keeps first-write order. A null body marks a removed row.
  `CREATE TABLE studio_row (
    ord INTEGER PRIMARY KEY, collection TEXT NOT NULL, name TEXT NOT NULL,
    rev INTEGER NOT NULL, body TEXT, UNIQUE (collection, name)) STRICT`,
  "CREATE INDEX studio_row_rev ON studio_row (rev, ord)",
  "CREATE TABLE studio_launch (id TEXT PRIMARY KEY, seq INTEGER NOT NULL) STRICT, WITHOUT ROWID",
  `CREATE TABLE studio_outbox (
    pos INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, seq INTEGER NOT NULL,
    kind TEXT NOT NULL, input TEXT NOT NULL) STRICT`,
  "CREATE INDEX studio_outbox_seq ON studio_outbox (seq)"
]

export type StoreErrorCode =
  | "invalid_input"
  | "unsafe_location"
  | "sqlite_unsupported"
  | "schema_unsupported"
  | "foreign_database"
  | "stale_engine"
  | "stale_revision"
  | "request_conflict"
  | "reply_expired"
  | "launch_conflict"
  | "commit_too_large"
  | "workspace_full"
  | "outbox_full"
  | "unrecorded_flow"
  | "nested_commit"
  | "not_found"
  | "resync_required"
  /** SQLite rolled the write back, so nothing was recorded. */
  | "disk_full"
  | "store_failed"

/**
 * `open` and the direct store methods throw this. During a submission the same code arrives in
 * `CoreError.code`. The message never repeats a caller's value.
 */
export class StoreError extends Error {
  override readonly name = "StoreError"
  readonly code: StoreErrorCode

  constructor(code: StoreErrorCode, field?: string, options?: ErrorOptions) {
    super(field === undefined ? code : `${code} (${field})`, options)
    this.code = code
  }
}

export interface OpenOptions {
  /** Absolute path of a directory only this user can enter. Created when its parent exists. */
  readonly directory: string
  /** Repositories, worktrees and other watched trees that must not contain the database. */
  readonly outside: readonly string[]
  readonly workspace: string
  /** The only subject whose credentials can open this workspace. */
  readonly owner: string
  /** Defaults to `workspaceFile(workspace)`. Must end in `.db`. */
  readonly file?: string
  /** How many recent replies and removed rows to keep. */
  readonly history?: number
}

export interface Launch {
  /** Names one start for good, normally an attempt id. */
  readonly id: string
  readonly kind: string
  readonly input: Core.Json
}

export interface Tx extends Core.Tx {
  readonly remove: (collection: string, key: string) => void
  /**
   * Refuses the whole command with "stale_revision" unless the row still has this `rev`, as
   * reported by `changes`. Zero means that the row must not exist.
   */
  readonly expect: (collection: string, key: string, rev: number) => void
  /** Records work to start. It becomes visible only if this command commits. */
  readonly launch: (launch: Launch) => void
}

/** An app-core flow whose handler can also launch, remove and expect. */
export interface Flow extends Omit<Core.Flow, "run"> {
  readonly run: (payload: Core.Fields, tx: Tx) => Core.Json | Core.Failed
}

export interface MountOptions {
  readonly credentials: Principal.Credentials
  readonly flows: readonly Flow[]
  readonly projections?: readonly Core.Projection[]
  readonly causeCapabilities?: readonly string[]
}

export interface Cursor {
  readonly epoch: string
  readonly seq: number
}

export interface Change {
  readonly table: string
  readonly id: string
  readonly rev: number
  /** Null means the row was removed. */
  readonly row: Core.Json | null
}

export interface ChangePage {
  readonly changes: readonly Change[]
  readonly to: Cursor
  readonly done: boolean
}

export interface Outstanding extends Launch {
  readonly position: number
  /** Journal sequence of the command that asked for it. */
  readonly seq: number
}

export interface OutboxPage {
  readonly items: readonly Outstanding[]
  /** Pass as `after` to continue. Null on the last page. */
  readonly next: number | null
}

type Binding = string | number | null
type Committed = { readonly _tag: "Committed" | "Duplicate"; readonly run: Core.Requested }

interface Lease {
  readonly fence: number
  head: number
}

interface Draft {
  readonly kind: "draft"
  readonly act: string
  readonly request: string
  readonly digest: string
  readonly owner: string | null
  readonly output: Core.Json
  readonly rows: ReadonlyMap<string, { collection: string; name: string; body: string | null }>
  readonly launches: ReadonlyArray<{ id: string; kind: string; input: string }>
  readonly expected: ReadonlyArray<{ collection: string; name: string; rev: number }>
}

type Pending = Draft | { readonly kind: "saved"; readonly output: Core.Json; readonly run: Core.Requested }

/** The default file name. It reveals nothing about the workspace. */
export const workspaceFile = (workspace: string): string => `${sha256(workspace).slice(0, 32)}.db`

/** Gives an intent its stable identity. A retry must use the same client, request and payload. */
export function bindRequest(client: string, request: string, intent: Core.Intent): Core.Intent {
  const identity = JSON.stringify([checkedName("client", client), checkedName("request", request)])
  const payload = intent.payload ?? {}
  if (typeof payload !== "object" || Array.isArray(payload) || Object.hasOwn(payload, REQUEST)) {
    throw new StoreError("invalid_input", "payload")
  }
  return { ...intent, payload: { ...payload, [REQUEST]: identity } }
}

export class StateStore {
  /** Shared with `Operations` so both can take part in one transaction. */
  readonly db: Database
  readonly #owner: string
  readonly #history: number
  #closed = false

  private constructor(db: Database, owner: string, history: number) {
    this.db = db
    this.#owner = owner
    this.#history = history
  }

  static open(options: OpenOptions): StateStore {
    let db: Database | undefined
    try {
      const workspace = checkedName("workspace", options.workspace)
      const owner = checkedName("owner", options.owner)
      const history = options.history ?? LIMITS.history
      if (!isWhole(history, 1, LIMITS.history)) throw new StoreError("invalid_input", "history")
      db = new Database(privateFile(options), { readwrite: true, strict: true })
      prepareDatabase(db, workspace, owner)
      return new StateStore(db, owner, history)
    } catch (error) {
      db?.close()
      throw storeError(error)
    }
  }

  close(): void {
    if (!this.#closed) this.db.close()
    this.#closed = true
  }

  /**
   * Builds an engine from everything committed so far. Each mount supersedes all earlier
   * engines on this database, including those in other processes.
   */
  mount(options: MountOptions): Effect.Effect<Core.Engine, Core.CoreError | StoreError> {
    return Effect.suspend((): Effect.Effect<Core.Engine, Core.CoreError | StoreError> => {
      try {
        return this.#mount(options)
      } catch (error) {
        return Effect.fail(storeError(error))
      }
    })
  }

  /** The current end of the journal. */
  cursor(): Cursor {
    const { epoch, head } = this.#position()
    return { epoch, seq: head }
  }

  /**
   * Reads rows changed after `from`, or every row for null. A row that changed twice appears
   * once at its newest `rev`, so only the pages up to `done` form a consistent state.
   */
  changes(from: Cursor | null): ChangePage {
    return this.db.transaction((): ChangePage => {
      const { epoch, seq } = this.cursor()
      const after = from?.seq ?? 0
      if (from !== null && (from.epoch !== epoch || !isWhole(after, 0, seq))) {
        throw new StoreError("resync_required")
      }
      const found = this.#all<{ table: string; id: string; rev: number; body: string | null }>(
        `SELECT collection AS "table", name AS id, rev, body FROM studio_row
         WHERE rev > ? ORDER BY rev, ord LIMIT ?`,
        after,
        LIMITS.commitRows + 1
      )
      // The extra row shows where the page would split a commit. Stop before that commit.
      const cut = found[LIMITS.commitRows]?.rev
      const whole = cut === undefined ? found : found.filter(({ rev }) => rev < cut)
      return {
        changes: whole.map(({ body, id, rev, table }) => ({ table, id, rev, row: parseBody(body) })),
        to: { epoch, seq: cut === undefined ? seq : cut - 1 },
        done: cut === undefined
      }
    })()
  }

  /** Reads launches that nobody has acknowledged, oldest first. */
  outbox({ after = 0, limit = LIMITS.outboxPage }: { after?: number; limit?: number } = {}): OutboxPage {
    if (!isWhole(after, 0) || !isWhole(limit, 1, LIMITS.outboxPage)) throw new StoreError("invalid_input", "page")
    const found = this.#all<{ position: number; seq: number; id: string; kind: string; input: string }>(
      "SELECT pos AS position, seq, id, kind, input FROM studio_outbox WHERE pos > ? ORDER BY pos LIMIT ?",
      after,
      limit + 1
    )
    const items = found.slice(0, limit).map((row): Outstanding => ({ ...row, input: parseJson(row.input) }))
    return { items, next: found.length > limit ? (items.at(-1)?.position ?? null) : null }
  }

  /** Removes a launch once its receiver holds it durably. False means it was already removed. */
  acknowledge(id: string): boolean {
    if (this.#run("DELETE FROM studio_outbox WHERE id = ?", id) === 1) return true
    if (this.#all("SELECT seq FROM studio_launch WHERE id = ?", id).length === 0) {
      throw new StoreError("not_found", "launch")
    }
    return false
  }

  #mount(options: MountOptions): Effect.Effect<Core.Engine, Core.CoreError> {
    // Core runs a handler and its commit hook under one permit, so one slot is enough.
    let pending: Pending | undefined
    const flows = options.flows.map((flow): Core.Flow => ({
      ...flow,
      payload: withRequest(flow.payload),
      run: (payload, tx) => {
        pending = undefined
        const next = this.#record(flow, lease, payload, tx)
        if (next instanceof Core.Failed) return next
        pending = next
        return next.output
      }
    }))
    const image = this.#take()
    const lease: Lease = { fence: image.fence, head: image.head }
    return Core.make({
      credentials: {
        ...options.credentials,
        // Another subject's principal reads as no authority, for commands and for queries.
        authority: (principal) => {
          const facts = options.credentials.authority(principal)
          return facts?.subject === this.#owner ? facts : undefined
        }
      },
      flows,
      projections: options.projections,
      causeCapabilities: options.causeCapabilities,
      initialJournalSeq: image.head,
      initialRows: image.rows,
      initialReceipts: image.receipts,
      commit: (_output, atSequence) =>
        Effect.suspend((): Effect.Effect<Committed, Core.CoreError> => {
          const current = pending
          pending = undefined
          try {
            if (current === undefined) throw new StoreError("unrecorded_flow")
            if (current.kind === "saved") return Effect.succeed({ _tag: "Duplicate", run: current.run })
            const run = this.#commit(lease, current, atSequence)
            lease.head = run.journalSeq
            return Effect.succeed({ _tag: "Committed", run })
          } catch (error) {
            // If SQLite did commit, the head no longer matches and the next command is refused.
            const { code, message } = storeError(error)
            return Effect.fail(
              new Core.CoreError({ reason: "operation_failed", target: "commit", detail: message, code })
            )
          }
        })
    })
  }

  /** Answers a repeated request from the journal, or runs the handler and collects its writes. */
  #record(flow: Flow, lease: Lease, payload: Core.Fields, tx: Core.Tx): Pending | Core.Failed {
    const { [REQUEST]: identity, ...input } = payload
    const act = tx.act ?? "person"
    // Same bytes as app-core's promptHash, which lets the hook prove it holds the right draft.
    const digest = sha256(CauseReceipt.canonical({ operation: flow.tag, payload }))
    let request: string
    let saved: Core.Requested | undefined
    try {
      request = checkedName(REQUEST, identity, LIMITS.requestBytes)
      this.#verify(lease)
      saved = this.#reply(act, request, digest)
    } catch (error) {
      const { code, message } = storeError(error)
      return new Core.Failed(code, message)
    }
    if (saved !== undefined) return { kind: "saved", output: saved.output, run: saved }

    const rows = new Map<string, { collection: string; name: string; body: string | null }>()
    const launches: Array<{ id: string; kind: string; input: string }> = []
    const expected: Array<{ collection: string; name: string; rev: number }> = []
    const write = (collection: string, name: string, row: Core.Json): void => {
      tx.put(collection, name, row)
      const body = row === null ? null : JSON.stringify(row)
      rows.set(JSON.stringify([collection, name]), { collection, name, body })
    }
    const output = flow.run(input, {
      ...tx,
      get: (collection, name) => tx.get(collection, name) ?? undefined,
      rows: (collection) => tx.rows(collection).filter((row) => row !== null),
      put: write,
      remove: (collection, name) => write(collection, name, null),
      expect: (collection, name, rev) => {
        expected.push({ collection, name, rev })
      },
      launch: (next) => {
        launches.push({ id: next.id, kind: next.kind, input: JSON.stringify(next.input) })
      }
    })
    if (output instanceof Core.Failed) return output
    const owner = flow.private === true ? tx.subject : null
    return { kind: "draft", act, request, digest, owner, output, rows, launches, expected }
  }

  #commit(lease: Lease, draft: Draft, atSequence: (seq: number) => Core.Requested): Core.Requested {
    checkDraft(draft)
    // Inside a caller's transaction this would only be a savepoint that could still vanish.
    if (this.db.inTransaction) throw new StoreError("nested_commit")
    return this.db.transaction((): Core.Requested => {
      this.#verify(lease)
      const seq = lease.head + 1
      const run = atSequence(seq)
      if (run.cause.promptHash !== draft.digest) throw new StoreError("unrecorded_flow")
      for (const { collection, name, rev } of draft.expected) {
        const found = this.#all<{ rev: number }>(
          "SELECT rev FROM studio_row WHERE collection = ? AND name = ?",
          collection,
          name
        )
        if ((found[0]?.rev ?? 0) !== rev) throw new StoreError("stale_revision")
      }
      this.#run(
        "INSERT INTO studio_request (seq, act, request, digest) VALUES (?, ?, ?, ?)",
        seq,
        draft.act,
        draft.request,
        draft.digest
      )
      this.#run(
        "INSERT INTO studio_reply (seq, owner, receipt, output) VALUES (?, ?, ?, ?)",
        seq,
        draft.owner,
        JSON.stringify(run.cause),
        JSON.stringify(run.output)
      )
      for (const { body, collection, name } of draft.rows.values()) {
        this.#run(
          `INSERT INTO studio_row (collection, name, rev, body) VALUES (?, ?, ?, ?)
           ON CONFLICT (collection, name) DO UPDATE SET rev = excluded.rev, body = excluded.body`,
          collection,
          name,
          seq,
          body
        )
      }
      for (const { id, input, kind } of draft.launches) {
        const added = this.#run("INSERT INTO studio_launch (id, seq) VALUES (?, ?) ON CONFLICT DO NOTHING", id, seq)
        if (added === 0) throw new StoreError("launch_conflict")
        this.#run("INSERT INTO studio_outbox (id, seq, kind, input) VALUES (?, ?, ?, ?)", id, seq, kind, input)
      }
      if (this.#count("studio_row") > LIMITS.workspaceRows) throw new StoreError("workspace_full")
      if (this.#count("studio_outbox") > LIMITS.outstandingLaunches) throw new StoreError("outbox_full")
      // A reply outlives the history bound for as long as its launch is outstanding.
      this.#run(
        `DELETE FROM studio_reply WHERE seq <= ? AND NOT EXISTS
          (SELECT 1 FROM studio_outbox WHERE studio_outbox.seq = studio_reply.seq)`,
        seq - this.#history
      )
      return run
    }).immediate()
  }

  /** Takes the fence and reads the whole image in one transaction. */
  #take() {
    return this.db.transaction(() => {
      if (this.#count("studio_row WHERE body IS NULL") > this.#history) {
        // Old cursors can no longer learn about these removals, so the epoch changes with them.
        this.#run("DELETE FROM studio_row WHERE body IS NULL")
        this.#run("UPDATE studio_meta SET epoch = ?", randomUUID())
      }
      this.#run("UPDATE studio_meta SET fence = fence + 1")
      return {
        ...this.#position(),
        rows: this.#all<{ collection: string; name: string; body: string | null }>(
          "SELECT collection, name, body FROM studio_row ORDER BY ord"
        ).map(({ body, collection, name }) => ({ collection, key: name, row: parseBody(body) })),
        receipts: this.#all<{ owner: string | null; receipt: string }>(
          "SELECT owner, receipt FROM studio_reply ORDER BY seq"
        ).map(({ owner, receipt }) => ({
          receipt: readReceipt(parseJson(receipt)),
          ...(owner === null ? {} : { owner })
        }))
      }
    }).immediate()
  }

  #verify(lease: Lease): void {
    const { fence, head } = this.#position()
    if (fence !== lease.fence || head !== lease.head) throw new StoreError("stale_engine")
  }

  #reply(act: string, request: string, digest: string): Core.Requested | undefined {
    const found = this.#all<{ digest: string; receipt: string | null; output: string | null }>(
      `SELECT digest, receipt, output FROM studio_request LEFT JOIN studio_reply USING (seq)
       WHERE act = ? AND request = ?`,
      act,
      request
    )[0]
    if (found === undefined) return undefined
    if (found.digest !== digest) throw new StoreError("request_conflict")
    if (found.receipt === null || found.output === null) throw new StoreError("reply_expired")
    const cause = CauseReceipt.stamp(readReceipt(parseJson(found.receipt)))
    const { journalSeq, outputRef, runId } = cause
    return Object.freeze({ runId, outputRef, journalSeq, output: parseJson(found.output), cause })
  }

  #position(): { epoch: string; fence: number; head: number } {
    const found = this.#all<{ epoch: string; fence: number; head: number }>(
      "SELECT epoch, fence, (SELECT coalesce(max(seq), 0) FROM studio_request) AS head FROM studio_meta"
    )[0]
    if (found === undefined) throw new StoreError("store_failed", "meta")
    return found
  }

  #count(from: string): number {
    return this.#all<{ total: number }>(`SELECT count(*) AS total FROM ${from}`)[0]?.total ?? 0
  }

  #all<Row>(sql: string, ...values: Binding[]): Row[] {
    return this.db.query<Row, Binding[]>(sql).all(...values)
  }

  #run(sql: string, ...values: Binding[]): number {
    return this.db.query<unknown, Binding[]>(sql).run(...values).changes
  }
}

const readReceipt = Schema.decodeUnknownSync(CauseReceipt.CauseReceipt)

const parseJson = (text: string): Core.Json => JSON.parse(text)

const parseBody = (body: string | null): Core.Json => body === null ? null : parseJson(body)

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unexpected"
}

function storeError(error: unknown): StoreError {
  if (error instanceof StoreError) return error
  const code = errorCode(error)
  return new StoreError(code === "SQLITE_FULL" || code === "ENOSPC" ? "disk_full" : "store_failed", code, { cause: error })
}

function isWhole(value: number, min: number, max: number = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function checkedName(field: string, value: unknown, maxBytes: number = LIMITS.nameBytes): string {
  const valid = typeof value === "string" && value !== "" &&
    Buffer.byteLength(value) <= maxBytes && !UNSAFE_TEXT.test(value)
  if (!valid) throw new StoreError("invalid_input", field)
  return value
}

function checkDraft({ launches, rows }: Draft): void {
  let total = 0
  const add = (text: string): void => {
    const bytes = Buffer.byteLength(text)
    total += bytes
    if (bytes > LIMITS.rowBytes || total > LIMITS.commitBytes) throw new StoreError("commit_too_large", "bytes")
  }
  if (rows.size > LIMITS.commitRows) throw new StoreError("commit_too_large", "rows")
  if (launches.length > LIMITS.commitLaunches) throw new StoreError("commit_too_large", "launches")
  for (const { body, collection, name } of rows.values()) {
    checkedName("collection", collection)
    checkedName("key", name)
    add(body ?? "")
  }
  for (const { id, input, kind } of launches) {
    checkedName("launch id", id)
    checkedName("launch kind", kind)
    add(input)
  }
}

function withRequest(payload: Core.Flow["payload"]): Core.Flow["payload"] {
  if (Object.hasOwn(payload.properties ?? {}, REQUEST)) throw new StoreError("invalid_input", "flow payload")
  return {
    ...payload,
    properties: { ...payload.properties, [REQUEST]: { type: "string", minLength: 1 } },
    required: [...(payload.required ?? []), REQUEST]
  }
}

const inode = (path: string): string => {
  const { dev, ino } = statSync(path)
  return `${dev}:${ino}`
}

function unlessExists(create: () => void): void {
  try {
    create()
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error
  }
}

/** Passes when the path is absent. A link, another user's entry or wider access is refused. */
function assertPrivate(path: string, kind: "directory" | "file"): void {
  const found = lstatSync(path, { throwIfNoEntry: false })
  if (found === undefined) return
  const expected = kind === "directory" ? found.isDirectory() : found.isFile() && found.nlink === 1
  if (!expected || found.uid !== process.getuid?.() || (found.mode & 0o077) !== 0) {
    throw new StoreError("unsafe_location", kind)
  }
}

function privateFile({ directory, file, outside, workspace }: OpenOptions): string {
  const base = file ?? workspaceFile(workspace)
  if (!isAbsolute(directory) || !FILE_NAME.test(base)) throw new StoreError("invalid_input", "location")
  // Compare inodes, because path text misses links and case-insensitive names.
  const watched = new Set(outside.map(inode))
  for (let at = realpathSync(existsSync(directory) ? directory : dirname(directory));; at = dirname(at)) {
    if (watched.has(inode(at))) throw new StoreError("unsafe_location", "watched")
    if (dirname(at) === at) break
  }
  unlessExists(() => mkdirSync(directory, { mode: 0o700 }))
  assertPrivate(directory, "directory")
  const path = join(realpathSync(directory), base)
  // Never open an existing database here. Closing it would drop SQLite's locks in this process.
  unlessExists(() => {
    closeSync(openSync(path, "wx", 0o600))
    const parent = openSync(dirname(path), "r")
    try {
      fsyncSync(parent)
    } finally {
      closeSync(parent)
    }
  })
  for (const suffix of ["", "-wal", "-shm"]) assertPrivate(path + suffix, "file")
  return path
}

const scalar = (db: Database, sql: string): unknown =>
  Object.values(db.query<Record<string, unknown>, []>(sql).get() ?? {})[0]

/** False for an empty file. Anything that is neither empty nor this version is refused. */
function isInstalled(db: Database): boolean {
  const version = scalar(db, "PRAGMA user_version")
  if (version === SCHEMA_VERSION) return true
  if (version !== 0 || scalar(db, "SELECT count(*) FROM sqlite_schema") !== 0) {
    throw new StoreError("schema_unsupported")
  }
  return false
}

function prepareDatabase(db: Database, workspace: string, owner: string): void {
  db.run(`PRAGMA busy_timeout = ${LIMITS.busyMs}`)
  const version = String(scalar(db, "SELECT sqlite_version()"))
  if (Bun.semver.order(version, MINIMUM_SQLITE) < 0) throw new StoreError("sqlite_unsupported", version)
  // Look before changing anything, because switching to WAL already writes to the file.
  isInstalled(db)
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA synchronous = FULL")
  if (scalar(db, "PRAGMA journal_mode") !== "wal" || scalar(db, "PRAGMA synchronous") !== 2) {
    throw new StoreError("store_failed", "pragma")
  }
  db.transaction(() => {
    // Ask again under the write lock. A competing process may have installed it first.
    if (!isInstalled(db)) {
      for (const statement of SCHEMA) db.run(statement)
      db.run(
        "INSERT INTO studio_meta (id, workspace, owner, epoch, fence) VALUES (1, ?, ?, ?, 0)",
        [workspace, owner, randomUUID()]
      )
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    }
    const bound = db.query<{ workspace: string; owner: string }, []>("SELECT workspace, owner FROM studio_meta").get()
    if (bound?.workspace !== workspace || bound.owner !== owner) throw new StoreError("foreign_database")
  }).immediate()
}
