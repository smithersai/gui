import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Launch } from "../src/domain.ts"
import { type Enact, FlowError, type FlowOptions, openFlows, type TerminalReport } from "../src/flows.ts"
import { Operations } from "../src/operations.ts"

setDefaultTimeout(60_000)

const PRIVATE = "private-prompt-7f3a"
const CRASHED = 86
const DIGEST = "ab".repeat(32)
const OTHER = "cd".repeat(32)
const TREE = "89abcdef".repeat(5)

const origin = { task: "t1", revision: 1, repo: "orchard", base: TREE }
const sealed = { ...origin, candidate: DIGEST, tree: TREE }
const attempt: Extract<Launch, { flow: "attempt" }> = {
  flow: "attempt", run: "run-attempt-1", ...origin, route: "opus", text: PRIVATE, seed: null
}
const check: Launch = { flow: "check", run: "run-check-1", ...sealed, requirement: "unit", spec: OTHER }
const review: Launch = {
  flow: "review", run: "run-review-1", ...sealed, requirement: "second", spec: OTHER, route: "gemini", text: PRIVATE
}
const apply: Launch = {
  flow: "apply", run: "run-apply-1", ...sealed, branch: "smithers/slugs", decision: "d1", subject: OTHER, by: "person-1"
}

const candidate = ({ revision, run, task }: Launch): TerminalReport => ({
  t: "candidate", task, revision, run, candidate: { digest: DIGEST, tree: TREE, diff: DIGEST, files: OTHER }
})
const ended = ({ run, task }: Launch): TerminalReport =>
  ({ t: "settled", task, run, outcome: "ended", code: "no_changes" })
const proved = ({ run, task }: Launch, digest: string, verdict: "passed" | "consistent"): TerminalReport =>
  ({ t: "proved", task, run, candidate: digest, verdict, log: OTHER })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function privateDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "studio-flows-")))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function ledgerAt(directory: string) {
  const db = new Database(join(directory, "studio.db"), { create: true, readwrite: true, strict: true })
  cleanups.push(() => db.close())
  db.run("PRAGMA journal_mode = WAL")
  const operations = new Operations(db)
  operations.install()
  return { db, operations }
}

const forbidden: Enact = () => {
  throw new Error("This launch must not be enacted")
}

async function start(directory: string, db: Database, options: Partial<FlowOptions> = {}) {
  const flows = await openFlows({
    directory, db, incarnation: "host-1", isCurrent: () => true, enact: forbidden, ...options
  })
  cleanups.push(() => flows.close())
  return flows
}

function recorded(answer: Enact) {
  const calls: Launch[] = []
  const enact: Enact = (launch, signal, accept) => {
    calls.push(launch)
    return answer(launch, signal, accept)
  }
  return { calls, enact }
}

/** Work that reports when it has begun and ends when the test says so. */
function gated() {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<TerminalReport>()
  const { calls, enact } = recorded(() => {
    entered.resolve()
    return gate.promise
  })
  return { calls, enact, entered: entered.promise, release: gate.resolve }
}

const live = (): AbortSignal => new AbortController().signal

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })

const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => "resolved", (error: unknown) => error instanceof FlowError ? error.code : "not a FlowError")

/** A running engine listens for the signals that end a host, and a stopped one no longer does. */
const listeners = (): number => process.listenerCount("SIGTERM")

const archive = (db: Database) =>
  db.query<{ run: string; report: string; receipt: string }, []>("SELECT * FROM studio_flow_report ORDER BY run").all()

/** Every value in every table of the engine's own database. */
function dump(file: string): string {
  const db = new Database(file, { readwrite: true })
  try {
    return db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
      .flatMap(({ name }) => db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all())
      .flatMap((row) => Object.values(row))
      .map((value) => value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value))
      .join("\n")
  } finally {
    db.close()
  }
}

/** Runs a launch in another process that exits inside the named callback. */
async function crash(directory: string, launch: Launch, point: "isCurrent" | "enact"): Promise<void> {
  const source = (name: string): string =>
    JSON.stringify(fileURLToPath(new URL(`../src/${name}`, import.meta.url)))
  const file = join(directory, "crash.ts")
  writeFileSync(file, `
import { Database } from "bun:sqlite"
import { openFlows } from ${source("flows.ts")}
import { Operations } from ${source("operations.ts")}
const directory = ${JSON.stringify(directory)}
const db = new Database(directory + "/studio.db", { create: true, readwrite: true, strict: true })
new Operations(db).install()
const reach = (point) => { if (point === ${JSON.stringify(point)}) process.exit(${CRASHED}) }
const flows = await openFlows({
  directory, db, incarnation: "lost-host",
  isCurrent: () => { reach("isCurrent"); return true },
  enact: async () => { reach("enact"); throw new Error("unreachable") }
})
await flows.run(${JSON.stringify(launch)}, new AbortController().signal)
`)
  const child = Bun.spawn([process.execPath, "--no-install", file], {
    cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore"
  })
  expect(await child.exited).toBe(CRASHED)
}

test("a launch is granted durably, enacted once and its report survives a reopen", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const seen: Record<string, unknown> = {}
  const { calls, enact } = recorded(async (launch, signal, accept) => {
    // A second connection sees the grant only if its transaction has committed.
    const other = new Database(join(directory, "studio.db"), { readwrite: true })
    seen["state"] = new Operations(other).get(launch.run)?.state
    other.close()
    seen["frozen"] = Object.isFrozen(launch)
    seen["signal"] = signal instanceof AbortSignal && !signal.aborted
    accept("provider-1")
    return candidate(launch)
  })
  const flows = await start(directory, db, {
    enact,
    isCurrent: (launch) => {
      seen["checked"] = [launch.run, db.inTransaction]
      return true
    }
  })

  const first = await flows.run(attempt, live())
  expect(seen).toEqual({ checked: [attempt.run, true], state: "dispatching", frozen: true, signal: true })
  expect(calls).toEqual([attempt])

  const [saved] = archive(db)
  const receipt = `report:${createHash("sha256").update(saved?.report ?? "").digest("hex")}`
  expect(first).toEqual({ kind: "reported", report: candidate(attempt), receipt })
  expect(JSON.parse(saved?.report ?? "null")).toEqual(candidate(attempt))
  expect(operations.get(attempt.run)).toMatchObject({
    state: "succeeded", owner: "host-1", providerRef: "provider-1", receipt, deliveredAt: null
  })
  expect(() => db.run("UPDATE studio_flow_report SET report = '{}'")).toThrow()
  expect(() => db.run("DELETE FROM studio_flow_report")).toThrow()
  expect(await flows.run(attempt, live())).toEqual(first)
  await flows.close()

  // A stored result outlives a later withdrawal, because the work did happen.
  const reopened = await start(directory, db, { incarnation: "host-2", isCurrent: () => false })
  expect(await reopened.run(attempt, live())).toEqual(first)
  expect(calls).toHaveLength(1)
})

test("the engine store holds the execution and never the prompt", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const flows = await start(directory, db, {
    enact: async () => {
      throw new Error(PRIVATE)
    }
  })
  const result = await flows.run(attempt, live())
  expect(result).toEqual({ kind: "unknown", code: "enact_failed" })
  await flows.close()
  const stored = dump(join(directory, "flow-state", "engine.db"))
  expect(stored).toContain(attempt.run)
  expect(stored).toContain("studio/LaunchV1")
  expect(stored).not.toContain(PRIVATE)
})

test("withdrawn work never starts, and the engine replays that decision after a reopen", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const flows = await start(directory, db, { isCurrent: () => false })
  const withdrawn = { kind: "withheld", reason: "withdrawn" } as const
  expect(await flows.run(attempt, live())).toEqual(withdrawn)
  await flows.close()

  // The ledger still allows a grant here, so only the stored execution can refuse it.
  expect(operations.get(attempt.run)?.state).toBe("prepared")
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  const reopened = await start(directory, db, { incarnation: "host-2", enact })
  expect(await reopened.run(attempt, live())).toEqual(withdrawn)
  expect(calls).toHaveLength(0)
})

test("a call cancelled before its grant can be offered again", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => ended(launch))
  const flows = await start(directory, db, { enact })
  expect(await flows.run(attempt, AbortSignal.abort())).toEqual({ kind: "withheld", reason: "cancelled" })

  const controller = new AbortController()
  const raced = flows.run(attempt, controller.signal)
  controller.abort()
  expect(await raced).toEqual({ kind: "withheld", reason: "cancelled" })
  expect(operations.get(attempt.run)?.state).toBe("prepared")
  expect(calls).toHaveLength(0)

  expect(await flows.run(attempt, live())).toMatchObject({ kind: "reported", report: ended(attempt) })
  expect(calls).toHaveLength(1)
})

test("a failed currency check starts nothing and leaves the execution open", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  let broken = true
  const flows = await start(directory, db, {
    enact,
    isCurrent: () => {
      if (broken) throw new Error(PRIVATE)
      return true
    }
  })
  expect(await codeOf(flows.run(attempt, live()))).toBe("admission_failed")
  expect(operations.get(attempt.run)?.state).toBe("prepared")
  expect(calls).toHaveLength(0)
  broken = false
  expect((await flows.run(attempt, live())).kind).toBe("reported")
  expect(calls).toHaveLength(1)
})

test("an abort ends work only when the work proves it", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  let entered = Promise.withResolvers<void>()
  const { calls, enact } = recorded(async (launch, signal) => {
    entered.resolve()
    await aborted(signal)
    if (launch.run === "unproven") throw signal.reason
    return ended(launch)
  })
  const flows = await start(directory, db, { enact })
  const stop = async (launch: Launch) => {
    entered = Promise.withResolvers<void>()
    const controller = new AbortController()
    const work = flows.run(launch, controller.signal)
    await entered.promise
    controller.abort()
    return work
  }

  const proven = { ...attempt, run: "proven" }
  const unproven = { ...attempt, run: "unproven" }
  expect(await stop(proven)).toMatchObject({ kind: "reported", report: ended(proven) })
  expect(operations.get("proven")?.state).toBe("failed")
  expect(await stop(unproven)).toEqual({ kind: "unknown", code: "aborted" })
  expect(operations.get("unproven")?.state).toBe("dispatching")

  expect(await flows.run(unproven, live())).toEqual({ kind: "unknown", code: "unreconciled" })
  expect(calls.map((launch) => launch.run)).toEqual(["proven", "unproven"])
})

test("a report that does not answer its launch is never stored", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const malformed: TerminalReport = JSON.parse("{\"t\":\"settled\"}")
  const cases: Array<[Launch, (launch: Launch) => TerminalReport, string]> = [
    [attempt, (launch) => ({ ...ended(launch), run: "another" }), "report_refused"],
    [attempt, (launch) => candidate({ ...launch, revision: 2 }), "report_refused"],
    [attempt, () => malformed, "report_refused"],
    [check, candidate, "report_refused"],
    [check, (launch) => proved(launch, OTHER, "passed"), "report_refused"],
    [review, (launch) => proved(launch, DIGEST, "consistent"), "report_refused"],
    [
      apply,
      ({ run, task }) => ({ t: "settled", task, run, outcome: "unknown", code: "provider_silent" }),
      "provider_silent"
    ]
  ]
  let answer: (launch: Launch) => TerminalReport = ended
  const flows = await start(directory, db, { enact: async (launch) => answer(launch) })
  for (const [index, [base, reply, code]] of cases.entries()) {
    const launch = { ...base, run: `refused-${index}` }
    answer = reply
    expect(await flows.run(launch, live())).toEqual({ kind: "unknown", code })
    expect(operations.get(launch.run)?.state).toBe("dispatching")
  }
  expect(archive(db)).toEqual([])
})

test("checks in one revision are separate effects and each keeps its own report", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => proved(launch, DIGEST, "passed"))
  const flows = await start(directory, db, { enact })
  const launches = [check, { ...check, run: "run-recheck-1" }, review]
  const results = await Promise.all(launches.map((launch) => flows.run(launch, live())))
  expect(results.map((result) => result.kind)).toEqual(["reported", "reported", "reported"])
  expect(calls).toHaveLength(3)
  expect(archive(db).map((row) => row.run)).toEqual(launches.map((launch) => launch.run).sort())
})

test("a changed launch and a second run of one approval are refused", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const { calls, enact } = recorded(async ({ run, task }) => ({ t: "applied", task, run, commit: TREE }))
  const flows = await start(directory, db, { enact })
  expect((await flows.run(apply, live())).kind).toBe("reported")
  expect(await codeOf(flows.run({ ...apply, tree: "0".repeat(40) }, live()))).toBe("launch_conflict")
  expect(await codeOf(flows.run({ ...apply, run: "run-apply-2" }, live()))).toBe("launch_conflict")
  expect(await codeOf(flows.run({ ...apply, run: "" }, live()))).toBe("invalid_input")
  expect(calls).toHaveLength(1)
})

test("concurrent calls share one grant and only the first gets the report", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const { calls, enact, entered, release } = gated()
  const flows = await start(directory, db, { enact })
  const first = flows.run(attempt, live())
  const early = flows.run(attempt, live())
  await entered
  const held = { kind: "held", owner: "host-1" } as const
  expect(await early).toEqual(held)
  expect(await flows.run(attempt, live())).toEqual(held)
  expect(await codeOf(flows.run({ ...attempt, text: "Something else" }, live()))).toBe("launch_conflict")
  release(candidate(attempt))
  expect((await first).kind).toBe("reported")
  expect(calls).toHaveLength(1)
})

test("a second host is held, and an owner that was recovered cannot store its report", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { calls, enact, entered, release } = gated()
  const first = await start(directory, db, { enact })
  const second = await start(privateDirectory(), db, { incarnation: "host-2" })
  const work = first.run(attempt, live())
  await entered
  expect(await second.run(attempt, live())).toEqual({ kind: "held", owner: "host-1" })

  const recovery = operations.recover(attempt.run, "host-2")
  release(candidate(attempt))
  expect(await work).toEqual({ kind: "unknown", code: "settlement_failed" })
  expect(archive(db)).toEqual([])
  expect(await second.run(attempt, live())).toEqual({ kind: "unknown", code: "unreconciled" })

  if (recovery.kind !== "claimed") throw new Error("The dispatch should be open to recovery")
  const operation = operations.reconcile(recovery.claim, { outcome: "absent", evidence: "inspection-1" })
  expect(await second.run(attempt, live())).toEqual({ kind: "reconciled", operation })
  expect(calls).toHaveLength(1)
})

test("close aborts active work, keeps its report and refuses new launches", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const entered = Promise.withResolvers<void>()
  const flows = await start(directory, db, {
    enact: async (launch, signal) => {
      entered.resolve()
      await aborted(signal)
      return ended(launch)
    }
  })
  const work = flows.run(attempt, live())
  await entered.promise
  await flows.close()
  expect(archive(db)).toHaveLength(1)
  expect(await work).toMatchObject({ kind: "reported", report: ended(attempt) })
  expect(await codeOf(flows.run(check, live()))).toBe("closed")
})

test("work admitted by a lost host is never enacted again", async () => {
  const directory = privateDirectory()
  await crash(directory, attempt, "enact")
  const { db, operations } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  const flows = await start(directory, db, { incarnation: "host-2", enact })
  expect(await flows.run(attempt, live())).toEqual({ kind: "held", owner: "lost-host" })
  expect(operations.page("unresolved").items.map((item) => item.id)).toEqual([attempt.run])
  expect(archive(db)).toEqual([])
  expect(calls).toHaveLength(0)
})

test("an execution lost before its grant resumes under the same id and acts once", async () => {
  const directory = privateDirectory()
  await crash(directory, attempt, "isCurrent")
  const { db, operations } = ledgerAt(directory)
  expect(operations.get(attempt.run)?.state).toBe("prepared")
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  const flows = await start(directory, db, { incarnation: "host-2", enact })
  expect(await flows.run(attempt, live())).toMatchObject({ kind: "reported", report: candidate(attempt) })
  expect(operations.get(attempt.run)).toMatchObject({ state: "succeeded", owner: "host-2" })
  expect(calls).toHaveLength(1)
})

test("a host that is never used starts no engine, also after a reopen", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const before = listeners()
  for (const incarnation of ["host-1", "host-2"]) {
    const flows = await start(directory, db, { incarnation })
    expect(await codeOf(flows.run({ ...attempt, run: "" }, live()))).toBe("invalid_input")
    expect(await flows.run(attempt, AbortSignal.abort())).toEqual({ kind: "withheld", reason: "cancelled" })
    expect(listeners()).toBe(before)
    await flows.close()
    expect(readdirSync(join(directory, "flow-state"))).toEqual([])
    expect(await codeOf(flows.run(attempt, live()))).toBe("closed")
  }
})

test("the first launches start one engine together, and it stays until close", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  const before = listeners()
  const flows = await start(directory, db, { enact })
  expect(listeners()).toBe(before)

  const launches = ["first", "second", "third"].map((run) => ({ ...attempt, run }))
  const results = await Promise.all(launches.map((launch) => flows.run(launch, live())))
  expect(results.map((result) => result.kind)).toEqual(["reported", "reported", "reported"])
  expect(calls.map((launch) => launch.run).sort()).toEqual(["first", "second", "third"])
  expect(existsSync(join(directory, "flow-state", "engine.db"))).toBe(true)
  const running = listeners()
  expect(running).toBeGreaterThan(before)
  await flows.close()
  expect(listeners()).toBe(before)

  // The folder now has a database, so the next host starts its engine at once. It is just one again.
  const reopened = await start(directory, db, { incarnation: "host-2" })
  expect(listeners()).toBe(running)
  await reopened.close()
  expect(listeners()).toBe(before)
})

test("closing while the engine first starts grants nothing and keeps the launch", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  const before = listeners()
  const flows = await start(directory, db, { enact })
  const work = flows.run(attempt, live())
  await flows.close()
  expect(await work).toEqual({ kind: "withheld", reason: "cancelled" })
  expect(listeners()).toBe(before)
  expect(operations.get(attempt.run)?.state).toBe("prepared")
  expect(calls).toHaveLength(0)

  const reopened = await start(directory, db, { incarnation: "host-2", enact })
  expect(await reopened.run(attempt, live())).toMatchObject({ kind: "reported", report: candidate(attempt) })
  expect(calls).toHaveLength(1)
})

test("a first start that fails grants nothing, and a reopened host does the work", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  const before = listeners()
  const flows = await start(directory, db, { enact })
  const file = join(directory, "flow-state", "engine.db")
  symlinkSync(join(directory, "missing"), file)
  const other = { ...attempt, run: "run-attempt-2" }
  const failed = await Promise.all([attempt, other].map((launch) => codeOf(flows.run(launch, live()))))
  expect(failed).toEqual(["engine_failed", "engine_failed"])
  rmSync(file)
  // The failure is final for this host, so no launch depends on when it was offered.
  expect(await codeOf(flows.run(attempt, live()))).toBe("engine_failed")
  expect(listeners()).toBe(before)
  expect(operations.get(attempt.run)?.state).toBe("prepared")
  expect(calls).toHaveLength(0)
  await flows.close()

  const reopened = await start(directory, db, { incarnation: "host-2", enact })
  expect((await reopened.run(attempt, live())).kind).toBe("reported")
  expect(calls).toHaveLength(1)
})

test("an engine with saved work starts before any launch is offered", async () => {
  const directory = privateDirectory()
  await crash(directory, attempt, "isCurrent")
  const { db } = ledgerAt(directory)
  const { calls, enact } = recorded(async (launch) => candidate(launch))
  const before = listeners()
  const flows = await start(directory, db, { incarnation: "host-2", enact })
  expect(listeners()).toBeGreaterThan(before)
  expect(calls).toHaveLength(0)
  expect((await flows.run(attempt, live())).kind).toBe("reported")
  expect(calls).toHaveLength(1)
})

test("whatever an earlier engine left behind starts the engine at once", async () => {
  const leftovers: Array<(state: string) => void> = [
    (state) => writeFileSync(join(state, "engine.db-wal"), ""),
    (state) => mkdirSync(join(state, ".engine.db.initializing-lost"))
  ]
  for (const leave of leftovers) {
    const directory = privateDirectory()
    const { db } = ledgerAt(directory)
    const state = join(directory, "flow-state")
    mkdirSync(state, { mode: 0o700 })
    leave(state)
    const before = listeners()
    const flows = await start(directory, db)
    expect(listeners()).toBeGreaterThan(before)
    await flows.close()
  }
})

test("a damaged or linked engine database still fails the open", async () => {
  const obstacles: Array<(file: string) => void> = [
    (file) => writeFileSync(file, "not a database ".repeat(512)),
    (file) => symlinkSync(`${file}.missing`, file)
  ]
  for (const obstruct of obstacles) {
    const directory = privateDirectory()
    const { db } = ledgerAt(directory)
    mkdirSync(join(directory, "flow-state"), { mode: 0o700 })
    obstruct(join(directory, "flow-state", "engine.db"))
    const before = listeners()
    expect(await codeOf(start(directory, db))).toBe("engine_failed")
    expect(listeners()).toBe(before)
  }
})

// The superuser is never denied.
test.skipIf(process.getuid?.() === 0)("an engine folder that denies writing still fails the open", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  mkdirSync(join(directory, "flow-state"), { mode: 0o500 })
  expect(await codeOf(start(directory, db))).toBe("engine_failed")
})

test("a directory that others can enter is refused", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  chmodSync(directory, 0o755)
  expect(await codeOf(start(directory, db))).toBe("unsafe_directory")
})
