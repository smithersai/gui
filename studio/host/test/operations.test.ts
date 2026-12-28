import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digestInput, LIMITS, OperationError, Operations } from "../src/operations.ts"
import type { Admission, Claim, Finding, Intent, Page, Recovery, Settlement } from "../src/operations.ts"

const PROCESS_TEST_MS = 30_000
const SCOPE = { task: "task-1", revision: 3 }
const DONE: Settlement = { outcome: "succeeded", receipt: "commit-abc" }
const ABSENT: Finding = { outcome: "absent", evidence: "ref-lookup-1" }

let dir = ""
let now = 0
let connections: Database[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "studio-op-"))
  now = 1_000
})

afterEach(() => {
  closeAll()
  rmSync(dir, { recursive: true, force: true })
})

function closeAll(): void {
  for (const db of connections) db.close()
  connections = []
}

const databaseFile = (): string => join(dir, "studio.db")

function connect() {
  const db = new Database(databaseFile(), { create: true })
  connections.push(db)
  db.run("PRAGMA busy_timeout = 0")
  db.run("PRAGMA journal_mode = WAL")
  return { db, ops: new Operations(db, () => ++now) }
}

function host() {
  const connection = connect()
  connection.ops.install()
  return connection
}

function reopen() {
  closeAll()
  return host()
}

const intent = (change: Partial<Intent> = {}): Intent => ({
  id: "call-1",
  ...SCOPE,
  effect: "apply-branch",
  input: { branch: "slug", base: "abc" },
  ...change
})

function refusal(work: () => unknown): string {
  try {
    work()
  } catch (error) {
    if (error instanceof OperationError) return error.code
    throw error
  }
  return "accepted"
}

function claimOf(result: Admission | Recovery): Claim {
  if (!("claim" in result)) throw new Error(`expected a claim and got ${result.kind}`)
  return result.claim
}

const ids = (page: Page): string[] => page.items.map((item) => item.id)
const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex")

/** Runs a script in a separate Bun process with its own connection to the same database. */
function child(body: string) {
  const script = `
    import { Database } from "bun:sqlite"
    import { appendFileSync } from "node:fs"
    import { Operations } from ${JSON.stringify(join(import.meta.dir, "../src/operations.ts"))}
    const db = new Database(${JSON.stringify(databaseFile())})
    db.run("PRAGMA busy_timeout = 20000")
    const ops = new Operations(db)
    ${body}`
  return Bun.spawn([process.execPath, "--no-install", "-e", script], {
    cwd: dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit"
  })
}

test("install is repeatable, stays in its prefix and refuses another schema version", () => {
  const { db, ops } = connect()
  const pragmas = () =>
    ["user_version", "synchronous", "foreign_keys", "journal_mode"].map((name) => db.query(`PRAGMA ${name}`).get())
  const before = pragmas()
  ops.install()
  const { operation } = ops.prepare(intent())
  ops.install()
  expect(ops.get("call-1")).toEqual(operation)
  expect(pragmas()).toEqual(before)

  const tables = db.query<{ tbl_name: string }, []>("SELECT tbl_name FROM sqlite_master").all()
  expect(tables.length).toBeGreaterThan(0)
  expect(tables.filter(({ tbl_name }) => !tbl_name.startsWith("studio_op"))).toEqual([])

  db.run("UPDATE studio_op_schema SET version = version + 1")
  expect(refusal(() => ops.install())).toBe("schema_unsupported")
})

test("reference, receipt, result and delivery are recorded separately and survive reopening", () => {
  let { ops } = host()
  expect(ops.prepare(intent()).outcome).toBe("created")

  ops = reopen().ops
  const claim = claimOf(ops.admit("call-1", SCOPE, "host-1"))
  expect(refusal(() => ops.deliver("call-1"))).toBe("not_settled")
  const accepted = ops.accept(claim, "request-7")
  expect(accepted).toMatchObject({ state: "dispatching", providerRef: "request-7", receipt: null, settledAt: null })
  expect(ops.accept(claim, "request-7")).toEqual(accepted)
  expect(refusal(() => ops.accept(claim, "request-8"))).toBe("reference_conflict")

  ops = reopen().ops
  const settled = ops.settle(claim, DONE)
  expect(settled).toMatchObject({ state: "succeeded", receipt: "commit-abc", evidence: null, deliveredAt: null })

  ops = reopen().ops
  expect(ops.admit("call-1", SCOPE, "host-2")).toEqual({ kind: "settled", operation: settled })
  expect(ops.recover("call-1", "host-2")).toEqual({ kind: "settled", operation: settled })
  expect(ids(ops.page("undelivered"))).toEqual(["call-1"])
  const delivered = ops.deliver("call-1")

  ops = reopen().ops
  expect(ops.deliver("call-1")).toEqual(delivered)
  expect(ops.page("undelivered")).toEqual({ items: [], next: null })
})

test("a new call for the same effect returns the original and stores no input", () => {
  const { ops } = host()
  const secret = "canary-\u79d8\u5bc6"
  const first = ops.prepare(intent({ input: { token: secret, base: "abc" } }))
  const again = reopen().ops
  expect(again.prepare(intent({ input: { base: "abc", token: secret } }))).toEqual({
    outcome: "repeated",
    operation: first.operation
  })
  expect(again.prepare(intent({ id: "call-2", input: { base: "abc", token: secret } }))).toEqual({
    outcome: "equivalent",
    operation: first.operation
  })
  expect(again.get("call-2")).toBeNull()
  expect(refusal(() => again.admit("call-2", SCOPE, "host-1"))).toBe("not_found")
  expect(again.find({ ...SCOPE, effect: "apply-branch" })).toEqual(first.operation)
  for (const name of readdirSync(dir)) {
    expect(readFileSync(join(dir, name)).includes("canary")).toBe(false)
  }
})

test("identity, intent and scope collisions are refused and leave the row alone", () => {
  const { ops } = host()
  const { operation } = ops.prepare(intent())
  const reused: Partial<Intent>[] = [{ task: "task-2" }, { revision: 4 }, { effect: "push" }, { input: "other" }]
  for (const change of reused) {
    expect(refusal(() => ops.prepare(intent(change)))).toBe("identity_conflict")
  }
  expect(refusal(() => ops.prepare(intent({ id: "call-2", input: "other" })))).toBe("intent_conflict")
  expect(refusal(() => ops.admit("call-1", { ...SCOPE, task: "task-2" }, "host-1"))).toBe("scope_conflict")
  expect(refusal(() => ops.admit("call-1", { ...SCOPE, revision: 4 }, "host-1"))).toBe("scope_conflict")
  expect(refusal(() => ops.recover("call-1", "host-1"))).toBe("not_admitted")
  expect(ops.get("call-1")).toEqual(operation)

  expect(ops.prepare(intent({ id: "call-3", revision: 4 })).outcome).toBe("created")
  expect(ops.prepare(intent({ id: "call-4", task: "task-2" })).outcome).toBe("created")
})

test("the input digest is canonical, exact and bounded", () => {
  const text = "{\"a\":\"\u00e9\",\"b\":[1,true,null],\"\u4efb\u52d9\":{}}"
  expect(digestInput({ "\u4efb\u52d9": {}, b: [1, true, null], a: "\u00e9" })).toBe(sha256(text))
  expect(digestInput("\u00e9")).not.toBe(digestInput("e\u0301"))
  expect(digestInput(["ab", "c"])).not.toBe(digestInput(["a", "bc"]))
  expect(digestInput("x".repeat(LIMITS.inputBytes - 2))).toHaveLength(64)

  const loop: unknown[] = []
  loop.push(loop)
  const refused = [
    undefined, Number.NaN, Infinity, 1n, "\ud800", { "\udc00": 1 }, { a: undefined }, new Array(2),
    new Date(0), new Map(), loop, "x".repeat(LIMITS.inputBytes - 1)
  ]
  for (const value of refused) expect(refusal(() => digestInput(value))).toBe("invalid_input")
})

test("identifiers and references are bounded in bytes and never echoed in errors", () => {
  const { ops } = host()
  const longest = "\u00e9".repeat(LIMITS.identifierBytes / 2)
  expect(ops.prepare(intent({ id: longest, task: "\u4efb\u52d9-\u{1f680}" })).operation).toMatchObject({
    id: longest,
    task: "\u4efb\u52d9-\u{1f680}"
  })
  for (const bad of ["", `${longest}a`, "e\u0301", "a\nb", "a\u0000", "\ud800"]) {
    expect(refusal(() => ops.prepare(intent({ id: bad })))).toBe("invalid_input")
    expect(refusal(() => ops.prepare(intent({ task: bad })))).toBe("invalid_input")
    expect(refusal(() => ops.prepare(intent({ effect: bad })))).toBe("invalid_input")
  }
  for (const revision of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(refusal(() => ops.prepare(intent({ revision })))).toBe("invalid_input")
  }
  expect(() => ops.prepare(intent({ id: "/home/someone/repo\n" }))).toThrow(/^invalid_input \(id\)$/)

  ops.prepare(intent())
  const claim = claimOf(ops.admit("call-1", SCOPE, "host-1"))
  const receipt = "r".repeat(LIMITS.referenceBytes)
  expect(refusal(() => ops.settle(claim, { ...DONE, receipt: `${receipt}r` }))).toBe("invalid_input")
  expect(refusal(() => ops.settle(claim, { ...DONE, receipt: "" }))).toBe("invalid_input")
  expect(ops.get("call-1")?.state).toBe("dispatching")
  expect(ops.settle(claim, { ...DONE, receipt }).receipt).toBe(receipt)
})

test("an outstanding dispatch stays unknown however much time passes", () => {
  const { ops } = host()
  ops.prepare(intent())
  claimOf(ops.admit("call-1", SCOPE, "host-1"))
  now += 365 * 24 * 60 * 60 * 1_000
  const later = reopen().ops
  for (const owner of ["host-1", "host-2"]) {
    expect(later.admit("call-1", SCOPE, owner)).toMatchObject({
      kind: "unknown",
      operation: { state: "dispatching", owner: "host-1" }
    })
  }
})

test("the same settlement is idempotent and a different one fails", () => {
  const { ops } = host()
  ops.prepare(intent())
  const claim = claimOf(ops.admit("call-1", SCOPE, "host-1"))
  expect(refusal(() => ops.reconcile(claim, ABSENT))).toBe("wrong_claim")
  const settled = ops.settle(claim, DONE)
  const again = reopen().ops
  expect(again.settle(claim, DONE)).toEqual(settled)
  expect(refusal(() => again.settle(claim, { ...DONE, receipt: "commit-def" }))).toBe("settlement_conflict")
  expect(refusal(() => again.settle(claim, { ...DONE, outcome: "failed" }))).toBe("settlement_conflict")
  expect(refusal(() => again.accept(claim, "request-7"))).toBe("settlement_conflict")
  expect(again.get("call-1")).toEqual(settled)
})

test("recovery fences off the old owner and every earlier recovery", () => {
  const old = host().ops
  const fresh = host().ops
  old.prepare(intent())
  const late = claimOf(old.admit("call-1", SCOPE, "host-1"))
  const earlier = claimOf(fresh.recover("call-1", "host-2"))
  const current = claimOf(fresh.recover("call-1", "host-2"))

  expect(refusal(() => old.settle(late, DONE))).toBe("stale_owner")
  expect(refusal(() => old.accept(late, "request-7"))).toBe("stale_owner")
  expect(refusal(() => fresh.reconcile(earlier, ABSENT))).toBe("stale_owner")
  expect(refusal(() => fresh.settle(current, DONE))).toBe("wrong_claim")
  expect(old.admit("call-1", SCOPE, "host-1")).toMatchObject({
    kind: "unknown",
    operation: { state: "unknown", owner: "host-2", receipt: null }
  })

  const settled = fresh.reconcile(current, ABSENT)
  expect(settled).toMatchObject({ state: "absent", receipt: null, evidence: "ref-lookup-1" })
  expect(fresh.reconcile(current, ABSENT)).toEqual(settled)
  expect(refusal(() => fresh.reconcile(current, { ...DONE, evidence: "ref-lookup-1" }))).toBe("settlement_conflict")
  expect(refusal(() => old.settle(late, DONE))).toBe("stale_owner")
  expect(old.get("call-1")).toEqual(settled)
})

test("calls join the caller's transaction", () => {
  const { db, ops } = host()
  const rival = host().ops
  ops.prepare(intent())
  const rolledBack = db.transaction(() => {
    claimOf(ops.admit("call-1", SCOPE, "host-1"))
    expect(() => rival.admit("call-1", SCOPE, "host-2")).toThrow("locked")
    throw new Error("outer rollback")
  })
  expect(() => rolledBack()).toThrow("outer rollback")
  expect(rival.get("call-1")?.state).toBe("prepared")

  db.transaction(() => {
    claimOf(ops.admit("call-1", SCOPE, "host-1"))
    expect(refusal(() => ops.prepare(intent({ input: "other" })))).toBe("identity_conflict")
  })()
  expect(rival.admit("call-1", SCOPE, "host-2").kind).toBe("unknown")
})

test("paging stays in order while rows leave the view", () => {
  const { ops } = host()
  const claims = new Map<number, Claim>()
  for (let n = 0; n < 7; n++) {
    ops.prepare(intent({ id: `op-${n}`, effect: `check-${n}` }))
    if (n !== 3) claims.set(n, claimOf(ops.admit(`op-${n}`, SCOPE, "host-1")))
  }
  const first = ops.page("unresolved", { limit: 2 })
  expect(ids(first)).toEqual(["op-0", "op-1"])
  for (const n of [0, 2]) {
    const claim = claims.get(n)
    if (claim === undefined) throw new Error("missing claim")
    ops.settle(claim, { outcome: "failed", receipt: `exit-${n}` })
  }
  const again = reopen().ops
  const second = again.page("unresolved", { after: first.next ?? -1, limit: 2 })
  expect(ids(second)).toEqual(["op-4", "op-5"])
  const third = again.page("unresolved", { after: second.next ?? -1, limit: 2 })
  expect(ids(third)).toEqual(["op-6"])
  expect(third.next).toBeNull()

  const failed = again.page("failed", { limit: 2 })
  expect(ids(failed)).toEqual(["op-0", "op-2"])
  expect(failed.next).toBeNull()
  for (const limit of [0, 1.5, LIMITS.pageRows + 1]) {
    expect(refusal(() => again.page("failed", { limit }))).toBe("invalid_input")
  }
  expect(refusal(() => again.page("failed", { after: -1 }))).toBe("invalid_input")
})

test("racing processes create one row and receive one grant", async () => {
  connect()
  const racers = Array.from({ length: 6 }, (_, n) =>
    child(`
      process.stdout.write("ready")
      await Bun.stdin.text()
      ops.install()
      const { outcome, operation } = ops.prepare({ ...${JSON.stringify(intent())}, id: "call-${n}" })
      const { kind } = ops.admit(operation.id, operation, "worker-${n}")
      process.stdout.write(JSON.stringify({ outcome, kind, id: operation.id }))
    `))
  const readers = racers.map((racer) => racer.stdout.getReader())
  const read = async (n: number): Promise<string> => new TextDecoder().decode((await readers[n]?.read())?.value)

  // Every process has the database open before any of them may start.
  for (const n of racers.keys()) expect(await read(n)).toBe("ready")
  for (const racer of racers) void racer.stdin.end()
  const results: { outcome: string; kind: string; id: string }[] = []
  for (const n of racers.keys()) results.push(JSON.parse(await read(n)))
  expect(await Promise.all(racers.map((racer) => racer.exited))).toEqual(racers.map(() => 0))

  expect(results.map(({ outcome }) => outcome).sort()).toEqual(["created", ...Array(5).fill("equivalent")])
  expect(results.map(({ kind }) => kind).sort()).toEqual(["granted", ...Array(5).fill("unknown")])
  expect(new Set(results.map(({ id }) => id)).size).toBe(1)
  expect(host().ops.page("unresolved").items).toHaveLength(1)
}, PROCESS_TEST_MS)

test("a host killed after its effect leaves an unknown that only evidence resolves", async () => {
  host()
  const receiver = join(dir, "receiver.log")
  const killed = child(`
    const { operation } = ops.prepare(${JSON.stringify(intent())})
    const { kind } = ops.admit(operation.id, operation, "host-1")
    if (kind === "granted") appendFileSync(${JSON.stringify(receiver)}, "effect\\n")
    process.kill(process.pid, "SIGKILL")
  `)
  await killed.exited
  expect(killed.signalCode).toBe("SIGKILL")

  let { ops } = reopen()
  const retried = ops.prepare(intent({ id: "call-after-restart" }))
  expect(retried).toMatchObject({ outcome: "equivalent", operation: { id: "call-1", state: "dispatching" } })
  expect(ops.admit(retried.operation.id, SCOPE, "host-2").kind).toBe("unknown")
  expect(ids(ops.page("unresolved"))).toEqual(["call-1"])
  const claim = claimOf(ops.recover("call-1", "host-2"))

  ops = reopen().ops
  expect(ops.get("call-1")?.state).toBe("unknown")
  expect(readFileSync(receiver, "utf8")).toBe("effect\n")
  const settled = ops.reconcile(claim, { ...DONE, evidence: "receiver-line-1" })

  ops = reopen().ops
  expect(ops.admit("call-1", SCOPE, "host-3")).toEqual({ kind: "settled", operation: settled })
  expect(ops.page("unresolved").items).toEqual([])
}, PROCESS_TEST_MS)
