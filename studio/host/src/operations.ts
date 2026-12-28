/**
 * Host operation ledger.
 *
 * One row records one external effect, so a crash, a lost reply or a competing worker cannot
 * repeat it. The ledger only records decisions. It never launches, schedules, retries or logs.
 *
 *   prepared --admit--> dispatching --settle--> succeeded | failed
 *                            |
 *                         recover
 *                            v
 *                         unknown --reconcile--> succeeded | failed | absent
 *
 * Minimal use inside a flow action
 *
 *   const { operation } = ops.prepare({ id, task, revision, effect: "apply-branch", input })
 *   const admission = ops.admit(operation.id, { task, revision }, hostEpoch)
 *   if (admission.kind === "granted") {
 *     const commit = await createBranch()
 *     ops.settle(admission.claim, { outcome: "succeeded", receipt: commit })
 *   }
 *
 * Rules for callers
 * - Continue with the id that prepare returns. It can differ from the id that was passed in.
 * - Dispatch only on "granted", and only after the outermost transaction has committed.
 * - Check that the revision is still current in the same transaction as admit. The ledger
 *   knows which revision an operation belongs to and not which one is current.
 * - Settle as failed only when the failure is confirmed. If a call ended without a clear
 *   answer, leave the row alone and recover it.
 * - An unknown outcome is never granted again and time alone changes nothing. Stop the old
 *   owner, call recover, inspect the provider or a local postcondition, then reconcile.
 * - A deliberate second try is a new effect name such as "apply-branch/2".
 * - References are short opaque pointers. Never pass payloads, credentials or file paths.
 * - Connection pragmas belong to the caller. Surviving power loss needs synchronous FULL or
 *   stronger. A call that throws SQLITE_BUSY recorded nothing.
 */
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"

export const LIMITS = {
  identifierBytes: 200,
  referenceBytes: 512,
  inputBytes: 256 * 1024,
  inputDepth: 32,
  pageRows: 200
} as const

const SCHEMA_VERSION = 1

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

/** The exact task revision that an operation belongs to. */
export interface Scope {
  readonly task: string
  readonly revision: number
}

export interface Intent extends Scope {
  /** Names this call. A retried tool call may arrive with a new one. */
  readonly id: string
  /** Names the logical effect. It happens at most once per task revision. */
  readonly effect: string
  /** Everything that determines the effect. Only its digest is stored. */
  readonly input: Json
}

export type State = "prepared" | "dispatching" | "unknown" | "succeeded" | "failed" | "absent"

export interface Operation extends Scope {
  /** Paging position. It follows commit order. */
  readonly seq: number
  readonly id: string
  readonly effect: string
  readonly inputDigest: string
  readonly state: State
  /** Who was admitted, or who recovered the operation most recently. */
  readonly owner: string | null
  /** The provider acknowledged the request. This does not show that the effect happened. */
  readonly providerRef: string | null
  /** What the effect or the confirmed failure left behind. */
  readonly receipt: string | null
  /** The independent check behind a reconciled outcome. Null when the owner settled it. */
  readonly evidence: string | null
  readonly preparedAt: number
  readonly admittedAt: number | null
  readonly recoveredAt: number | null
  readonly settledAt: number | null
  readonly deliveredAt: number | null
}

/** Authority to write a result. It comes only from admit or recover, never from a lookup. */
export interface Claim {
  readonly id: string
  readonly owner: string
  readonly fence: number
}

export interface Prepared {
  /**
   * "created" is a new effect and "repeated" is the same call again. "equivalent" means a new
   * id asked for an effect that is already recorded, and `operation` is the original.
   */
  readonly outcome: "created" | "repeated" | "equivalent"
  readonly operation: Operation
}

export type Admission =
  | { readonly kind: "granted"; readonly claim: Claim; readonly operation: Operation }
  | { readonly kind: "settled"; readonly operation: Operation }
  | { readonly kind: "unknown"; readonly operation: Operation }

export type Recovery =
  | { readonly kind: "claimed"; readonly claim: Claim; readonly operation: Operation }
  | { readonly kind: "settled"; readonly operation: Operation }

export interface Settlement {
  readonly outcome: "succeeded" | "failed"
  readonly receipt: string
}

/** "absent" means the evidence shows that the effect never happened. */
export type Finding =
  | (Settlement & { readonly evidence: string })
  | { readonly outcome: "absent"; readonly evidence: string }

export interface Page {
  readonly items: readonly Operation[]
  /** Pass as `after` to continue. Null on the last page. */
  readonly next: number | null
}

export type OperationErrorCode =
  | "invalid_input"
  | "not_found"
  | "identity_conflict"
  | "intent_conflict"
  | "scope_conflict"
  | "stale_owner"
  | "wrong_claim"
  | "reference_conflict"
  | "settlement_conflict"
  | "not_admitted"
  | "not_settled"
  | "schema_unsupported"

/** The message holds a code and a field name. It never repeats a caller's value. */
export class OperationError extends Error {
  override readonly name = "OperationError"
  readonly code: OperationErrorCode

  constructor(code: OperationErrorCode, field?: string) {
    super(field === undefined ? code : `${code} (${field})`)
    this.code = code
  }
}

const VIEWS = {
  /** Dispatched without a recorded result. Read this at boot. */
  unresolved: "state IN ('dispatching', 'unknown')",
  /** Has a result that its consumer has not confirmed. */
  undelivered: "settled_at IS NOT NULL AND delivered_at IS NULL",
  failed: "state IN ('failed', 'absent')"
} as const

export type View = keyof typeof VIEWS

const TABLE = `CREATE TABLE studio_op (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  task TEXT NOT NULL,
  revision INTEGER NOT NULL,
  effect TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  state TEXT NOT NULL
    CHECK (state IN ('prepared', 'dispatching', 'unknown', 'succeeded', 'failed', 'absent')),
  owner TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  provider_ref TEXT,
  receipt TEXT,
  evidence TEXT,
  prepared_at INTEGER NOT NULL,
  admitted_at INTEGER,
  recovered_at INTEGER,
  settled_at INTEGER,
  delivered_at INTEGER,
  UNIQUE (task, revision, effect),
  CHECK ((state = 'prepared') = (fence = 0)),
  CHECK ((owner IS NULL) = (fence = 0)),
  CHECK ((state IN ('succeeded', 'failed', 'absent')) = (settled_at IS NOT NULL)),
  CHECK ((state IN ('succeeded', 'failed')) = (receipt IS NOT NULL)),
  CHECK (delivered_at IS NULL OR settled_at IS NOT NULL)
) STRICT`

const COLUMNS = `seq, id, task, revision, effect, input_digest AS inputDigest, state, owner,
  provider_ref AS providerRef, receipt, evidence, prepared_at AS preparedAt,
  admitted_at AS admittedAt, recovered_at AS recoveredAt, settled_at AS settledAt,
  delivered_at AS deliveredAt`

type Binding = string | number | null

export class Operations {
  readonly #db: Database
  readonly #now: () => number

  /** The clock only labels rows. No decision depends on it. */
  constructor(db: Database, now: () => number = Date.now) {
    this.#db = db
    this.#now = now
  }

  /** Creates the tables once. Safe to call at every boot and from competing processes. */
  install(): void {
    this.#atomic(() => {
      this.#db.run("CREATE TABLE IF NOT EXISTS studio_op_schema (version INTEGER NOT NULL) STRICT")
      const found = this.#db.query<{ version: number }, []>("SELECT version FROM studio_op_schema").get()
      if (found?.version === SCHEMA_VERSION) return
      if (found !== null) throw new OperationError("schema_unsupported")
      this.#db.run(TABLE)
      for (const [view, rows] of Object.entries(VIEWS)) {
        this.#db.run(`CREATE INDEX studio_op_${view} ON studio_op (seq) WHERE ${rows}`)
      }
      this.#db.run("INSERT INTO studio_op_schema (version) VALUES (?)", [SCHEMA_VERSION])
    })
  }

  /** Records an intended effect before anything is sent. */
  prepare(intent: Intent): Prepared {
    const id = identifier("id", intent.id)
    const { task, revision } = checkedScope(intent)
    const effect = identifier("effect", intent.effect)
    const digest = digestInput(intent.input)
    return this.#atomic((): Prepared => {
      const named = this.get(id)
      if (named !== null) {
        const same = named.task === task && named.revision === revision &&
          named.effect === effect && named.inputDigest === digest
        if (!same) throw new OperationError("identity_conflict")
        return { outcome: "repeated", operation: named }
      }
      const intended = this.find({ task, revision, effect })
      if (intended !== null) {
        if (intended.inputDigest !== digest) throw new OperationError("intent_conflict")
        return { outcome: "equivalent", operation: intended }
      }
      this.#db.query<Operation, Binding[]>(
        `INSERT INTO studio_op (id, task, revision, effect, input_digest, state, prepared_at)
         VALUES (?, ?, ?, ?, ?, 'prepared', ?)`
      ).run(id, task, revision, effect, digest, this.#now())
      return { outcome: "created", operation: this.#must(id) }
    })
  }

  /**
   * Grants the single dispatch. Every later call gets the settled result, or "unknown" while
   * the first dispatch has none. Branch on `operation.state` to tell success from failure.
   */
  admit(id: string, scope: Scope, owner: string): Admission {
    identifier("id", id)
    identifier("owner", owner)
    const { task, revision } = checkedScope(scope)
    return this.#atomic((): Admission => {
      const before = this.#must(id)
      if (before.task !== task || before.revision !== revision) throw new OperationError("scope_conflict")
      if (before.settledAt !== null) return { kind: "settled", operation: before }
      const { changes } = this.#db.query<Operation, Binding[]>(
        `UPDATE studio_op SET state = 'dispatching', owner = ?, fence = 1, admitted_at = ?
         WHERE id = ? AND state = 'prepared'`
      ).run(owner, this.#now(), id)
      const operation = this.#must(id)
      return changes === 1
        ? { kind: "granted", claim: { id, owner, fence: 1 }, operation }
        : { kind: "unknown", operation }
    })
  }

  /** Records the provider's own identifier as soon as it is known. It can be set once. */
  accept(claim: Claim, providerRef: string): Operation {
    reference("providerRef", providerRef)
    return this.#atomic(() => {
      const before = this.#held(claim)
      if (before.providerRef === providerRef) return before
      if (before.providerRef !== null) throw new OperationError("reference_conflict")
      if (before.settledAt !== null) throw new OperationError("settlement_conflict")
      return this.#change(claim.id, "provider_ref = ?", providerRef)
    })
  }

  /** Records what the admitted owner observed. Repeating the same settlement changes nothing. */
  settle(claim: Claim, settlement: Settlement): Operation {
    const receipt = reference("receipt", settlement.receipt)
    return this.#finish(claim, "dispatching", settlement.outcome, receipt, null)
  }

  /**
   * Marks a dispatch as unknown and takes over its investigation. All earlier claims stop
   * working at once. This does not stop a provider that is still acting on the request.
   */
  recover(id: string, owner: string): Recovery {
    identifier("id", id)
    identifier("owner", owner)
    return this.#atomic((): Recovery => {
      const before = this.#must(id)
      if (before.settledAt !== null) return { kind: "settled", operation: before }
      if (before.state === "prepared") throw new OperationError("not_admitted")
      const row = this.#db.query<{ fence: number }, Binding[]>(
        `UPDATE studio_op SET state = 'unknown', owner = ?, fence = fence + 1, recovered_at = ?
         WHERE id = ? RETURNING fence`
      ).get(owner, this.#now(), id)
      if (row === null) throw new OperationError("not_found")
      return { kind: "claimed", claim: { id, owner, fence: row.fence }, operation: this.#must(id) }
    })
  }

  /**
   * Closes a recovered operation. `evidence` points to a check made after recover returned,
   * against the provider or a local postcondition. The ledger cannot judge its quality.
   */
  reconcile(claim: Claim, finding: Finding): Operation {
    const evidence = reference("evidence", finding.evidence)
    const receipt = finding.outcome === "absent" ? null : reference("receipt", finding.receipt)
    return this.#finish(claim, "unknown", finding.outcome, receipt, evidence)
  }

  /** Confirms that the consumer has the result. Hand the result over first, then call this. */
  deliver(id: string): Operation {
    return this.#atomic(() => {
      const before = this.#must(id)
      if (before.settledAt === null) throw new OperationError("not_settled")
      if (before.deliveredAt !== null) return before
      return this.#change(id, "delivered_at = ?", this.#now())
    })
  }

  get(id: string): Operation | null {
    return this.#one("id = ?", id)
  }

  /** Looks up an effect without knowing which call prepared it. */
  find(effect: Scope & { readonly effect: string }): Operation | null {
    return this.#one("task = ? AND revision = ? AND effect = ?", effect.task, effect.revision, effect.effect)
  }

  /**
   * Reads one page in commit order. Rows that leave the view never shift later pages. An older
   * row that enters the view behind the cursor appears when reading restarts from the beginning.
   */
  page(view: View, { after = 0, limit = LIMITS.pageRows }: { after?: number; limit?: number } = {}): Page {
    if (!Object.hasOwn(VIEWS, view)) throw new OperationError("invalid_input", "view")
    whole("after", after, 0)
    whole("limit", limit, 1, LIMITS.pageRows)
    const rows = this.#db.query<Operation, Binding[]>(
      `SELECT ${COLUMNS} FROM studio_op WHERE seq > ? AND ${VIEWS[view]} ORDER BY seq LIMIT ?`
    ).all(after, limit + 1)
    const items = rows.slice(0, limit)
    return { items, next: rows.length > limit ? (items.at(-1)?.seq ?? null) : null }
  }

  /** Takes the write lock up front, or a savepoint when the caller already has a transaction. */
  #atomic<T>(work: () => T): T {
    return this.#db.transaction(work).immediate()
  }

  #one(where: string, ...values: Binding[]): Operation | null {
    return this.#db.query<Operation, Binding[]>(`SELECT ${COLUMNS} FROM studio_op WHERE ${where}`).get(...values)
  }

  #must(id: string): Operation {
    const found = this.get(id)
    if (found === null) throw new OperationError("not_found")
    return found
  }

  #held(claim: Claim): Operation {
    const held = this.#one("id = ? AND owner = ? AND fence = ?", claim.id, claim.owner, claim.fence)
    if (held !== null) return held
    this.#must(claim.id)
    throw new OperationError("stale_owner")
  }

  #change(id: string, set: string, ...values: Binding[]): Operation {
    this.#db.query<Operation, Binding[]>(`UPDATE studio_op SET ${set} WHERE id = ?`).run(...values, id)
    return this.#must(id)
  }

  #finish(
    claim: Claim,
    from: "dispatching" | "unknown",
    outcome: Finding["outcome"],
    receipt: string | null,
    evidence: string | null
  ): Operation {
    return this.#atomic(() => {
      const before = this.#held(claim)
      if (before.settledAt !== null) {
        const same = before.state === outcome && before.receipt === receipt && before.evidence === evidence
        if (!same) throw new OperationError("settlement_conflict")
        return before
      }
      // An admitted owner settles. A recovered operation needs evidence and must reconcile.
      if (before.state !== from) throw new OperationError("wrong_claim")
      return this.#change(
        claim.id,
        "state = ?, receipt = ?, evidence = ?, settled_at = ?",
        outcome,
        receipt,
        evidence,
        this.#now()
      )
    })
  }
}

const LONE_SURROGATE = /\p{Cs}/u
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}]/u

/**
 * SHA-256 of canonical JSON with keys sorted by UTF-16 code unit. Text is hashed exactly as
 * given, without Unicode normalization. Values that JSON would drop or alter are refused.
 */
export function digestInput(input: unknown): string {
  const hash = createHash("sha256")
  let bytes = 0
  const write = (text: string): void => {
    bytes += Buffer.byteLength(text)
    if (bytes > LIMITS.inputBytes) throw new OperationError("invalid_input", "input size")
    hash.update(text)
  }
  const visit = (value: unknown, depth: number): void => {
    if (depth > LIMITS.inputDepth) throw new OperationError("invalid_input", "input depth")
    if (value === null || typeof value === "boolean") {
      write(String(value))
    } else if (typeof value === "number" && Number.isFinite(value)) {
      write(JSON.stringify(value))
    } else if (typeof value === "string" && !LONE_SURROGATE.test(value)) {
      write(JSON.stringify(value))
    } else if (Array.isArray(value)) {
      write("[")
      for (const [index, item] of value.entries()) {
        if (index > 0) write(",")
        visit(item, depth + 1)
      }
      write("]")
    } else if (isRecord(value)) {
      write("{")
      for (const [index, key] of Object.keys(value).sort().entries()) {
        if (index > 0) write(",")
        visit(key, depth)
        write(":")
        visit(value[key], depth + 1)
      }
      write("}")
    } else {
      throw new OperationError("invalid_input", "input value")
    }
  }
  visit(input, 0)
  return hash.digest("hex")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function boundedText(field: string, value: string, maxBytes: number): string {
  const valid = typeof value === "string" && value !== "" &&
    Buffer.byteLength(value) <= maxBytes && !UNSAFE_TEXT.test(value)
  if (!valid) throw new OperationError("invalid_input", field)
  return value
}

/** Requires NFC, so two spellings of the same visible name cannot become two operations. */
function identifier(field: string, value: string): string {
  boundedText(field, value, LIMITS.identifierBytes)
  if (value.normalize("NFC") !== value) throw new OperationError("invalid_input", field)
  return value
}

function reference(field: string, value: string): string {
  return boundedText(field, value, LIMITS.referenceBytes)
}

function whole(field: string, value: number, min: number, max: number = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new OperationError("invalid_input", field)
  return value
}

function checkedScope(scope: Scope): Scope {
  return { task: identifier("task", scope.task), revision: whole("revision", scope.revision, 0) }
}
