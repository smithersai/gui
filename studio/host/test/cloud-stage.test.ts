import { CauseReceipt } from "@smthrs/app-core"
import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Delegation } from "../src/cloud-delegation.ts"
import type { Launch } from "../src/domain.ts"
import {
  type Enact, FlowError, type FlowOptions, type FlowResult, openFlows, RECEIPT_PENDING, type TerminalReport
} from "../src/flows.ts"
import { Operations } from "../src/operations.ts"

setDefaultTimeout(60_000)

const PRIVATE = "private-prompt-7f3a"
const CRASHED = 86
const SANDBOX = "sb-test0001"
const DIGEST = "ab".repeat(32)
const OTHER = "cd".repeat(32)
const TREE = "89abcdef".repeat(5)
const HEX = /^[0-9a-f]{64}$/

const origin = { task: "t1", revision: 1, repo: "orchard", base: TREE }
const sealed = { ...origin, candidate: DIGEST, tree: TREE }
const attempt: Extract<Launch, { flow: "attempt" }> = {
  flow: "attempt", run: "run-attempt-1", ...origin, route: "opus", text: PRIVATE, seed: null
}
const check: Extract<Launch, { flow: "check" }> = {
  flow: "check", run: "run-check-1", ...sealed, requirement: "unit", spec: OTHER
}
const review: Launch = {
  flow: "review", run: "run-review-1", ...sealed, requirement: "second", spec: OTHER, route: "gemini", text: PRIVATE
}
const apply: Launch = {
  flow: "apply", run: "run-apply-1", ...sealed, branch: "smithers/slugs", decision: "d1", subject: OTHER, by: "person-1"
}

const candidate = ({ revision, run, task }: Launch): TerminalReport => ({
  t: "candidate", task, revision, run, candidate: { digest: DIGEST, tree: TREE, diff: DIGEST, files: OTHER }
})
const ended = ({ run, task }: Launch, code = "no_changes"): TerminalReport =>
  ({ t: "settled", task, run, outcome: "ended", code })
const proved = ({ run, task }: Launch, log = OTHER): TerminalReport =>
  ({ t: "proved", task, run, candidate: DIGEST, verdict: "passed", log })
const reportFor = (launch: Launch): TerminalReport =>
  launch.flow === "attempt" ? candidate(launch) : proved(launch)

type Sent = [kind: string, run: string, receipt: string | undefined]
type Answer = (receipt: string | undefined, signal: AbortSignal) => boolean | Promise<boolean>
type Place = Partial<Pick<Delegation, "sandbox" | "location">>
type Row = { run: string; report: string; receipt: string }

const PENDING: FlowResult = { kind: "unknown", code: RECEIPT_PENDING }

/** Everything that is not a clear yes. */
const REFUSALS: readonly Answer[] = [
  () => false,
  () => {
    throw new Error(PRIVATE)
  },
  () => JSON.parse("1")
]

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

const reported = (report: TerminalReport): FlowResult =>
  ({ kind: "reported", report, receipt: `report:${sha256(CauseReceipt.canonical(report))}` })

/** The exact values of one delegated launch. A later host repeats them, so a change would strand staged results. */
function expected(launch: Launch, report: TerminalReport = reportFor(launch)) {
  const run = sha256(CauseReceipt.canonical(["studio/DelegateV1", "local", SANDBOX, launch]))
  const receipt = sha256(CauseReceipt.canonical([run, report]))
  const begin: Sent = [launch.flow, run, undefined]
  const finish: Sent = [launch.flow, run, receipt]
  const stage: Row = { run: launch.run, report: CauseReceipt.canonical(report), receipt }
  return { begin, finish, stage, evidence: `sandbox:${receipt}`, result: reported(report) }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function privateDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "studio-stage-")))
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

function recorded(answer: Enact = async (launch) => reportFor(launch)) {
  const calls: Launch[] = []
  const enact: Enact = (launch, signal, accept) => {
    calls.push(launch)
    return answer(launch, signal, accept)
  }
  return { calls, enact }
}

/** A test sandbox that records all it is told. It says yes unless the test decides otherwise. */
function sandboxed(answer: Answer = () => true, place: Place = {}) {
  const sent: Sent[] = []
  const delegation: Delegation = {
    sandbox: SANDBOX,
    location: "local",
    ...place,
    dispatch: async (kind, run, receipt, signal) => {
      sent.push([kind, run, receipt])
      return answer(receipt, signal)
    }
  }
  return { delegation, sent }
}

const live = (): AbortSignal => new AbortController().signal

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })

const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => "resolved", (error: unknown) => error instanceof FlowError ? error.code : "not a FlowError")

const rows = (db: Database, table: "stage" | "report"): Row[] =>
  db.query<Row, []>(`SELECT run, report, receipt FROM studio_flow_${table} ORDER BY run`).all()

/** What a second connection sees, so only committed rows count. */
function committed(directory: string, run: string) {
  const db = new Database(join(directory, "studio.db"), { readwrite: true })
  try {
    return { state: new Operations(db).get(run)?.state, stages: rows(db, "stage"), reports: rows(db, "report") }
  } finally {
    db.close()
  }
}

/** Leaves one attempt whose work has ended and whose confirmation was lost. */
async function leaveStaged(directory: string, db: Database): Promise<void> {
  const { delegation } = sandboxed((receipt) => receipt === undefined)
  const flows = await start(directory, db, { delegation, enact: recorded().enact })
  expect(await flows.run(attempt, live())).toEqual(PENDING)
  await flows.close()
}

/** A second host that may only confirm. Its unused folder keeps the engine and its warnings out. */
async function confirming(db: Database) {
  const warnings: string[] = []
  const { delegation, sent } = sandboxed()
  const flows = await start(privateDirectory(), db, {
    incarnation: "host-2",
    delegation,
    onWarning: (code) => {
      warnings.push(code)
    }
  })
  return { flows, sent, warnings }
}

/** Ways a local insert can fail, each with the only word that may be told about it. */
const FAULTS = [
  ["settlement_failed", `SELECT RAISE(ABORT, '${PRIVATE}')`],
  ["disk_full", "INSERT INTO filler VALUES (zeroblob(1000000))"]
] as const

/** Makes every insert into one table fail. The page limit leaves no room for the filler. */
function failInserts(db: Database, table: "stage" | "report", fault: string): void {
  db.run("PRAGMA max_page_count = 100")
  db.run("CREATE TABLE filler (data BLOB) STRICT")
  db.run(`CREATE TRIGGER failing BEFORE INSERT ON studio_flow_${table} BEGIN ${fault}; END`)
}

/** Runs the attempt in another process that exits at the named step. */
async function crash(directory: string, point: "begin" | "enact" | "finish"): Promise<void> {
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
  directory, db, incarnation: "lost-host", isCurrent: () => true,
  enact: async () => { reach("enact"); return ${JSON.stringify(candidate(attempt))} },
  delegation: {
    sandbox: ${JSON.stringify(SANDBOX)}, location: "local",
    dispatch: async (kind, run, receipt) => { reach(receipt === undefined ? "begin" : "finish"); return true }
  }
})
await flows.run(${JSON.stringify(attempt)}, new AbortController().signal)
`)
  const child = Bun.spawn([process.execPath, "--no-install", file], {
    cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore"
  })
  expect(await child.exited).toBe(CRASHED)
}

const endings: Array<[Launch, TerminalReport, string]> = [
  [attempt, candidate(attempt), "succeeded"],
  [attempt, ended(attempt), "failed"],
  [check, proved(check), "succeeded"],
  [review, proved(review), "succeeded"]
]
for (const [launch, report, state] of endings) {
  test(`${launch.flow} with a ${report.t} report begins remotely, acts once and waits for its receipt`, async () => {
    const directory = privateDirectory()
    const { db, operations } = ledgerAt(directory)
    const { begin, evidence, finish, result, stage } = expected(launch, report)
    const events: unknown[] = []
    const observe = (step: string): void => {
      events.push([step, committed(directory, launch.run)])
    }
    const { delegation, sent } = sandboxed((receipt) => {
      observe(receipt === undefined ? "begin" : "finish")
      return true
    })
    const { calls, enact } = recorded(async (_launch, _signal, accept) => {
      observe("enact")
      accept("provider-1")
      return report
    })
    const flows = await start(directory, db, { delegation, enact })

    expect(await flows.run(launch, live())).toEqual(result)
    expect(events).toEqual([
      ["begin", { state: "dispatching", stages: [], reports: [] }],
      ["enact", { state: "dispatching", stages: [], reports: [] }],
      ["finish", { state: "unknown", stages: [stage], reports: [] }]
    ])
    expect(operations.get(launch.run)).toMatchObject({ state, owner: "host-1", providerRef: "provider-1", evidence })
    expect(rows(db, "report")).toHaveLength(1)

    expect(await flows.run(launch, live())).toEqual(result)
    expect(sent).toEqual([begin, finish])
    expect(calls).toEqual([launch])
  })
}

test("launches that run together confirm only their own runs and send nothing private", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const { delegation, sent } = sandboxed()
  const { calls, enact } = recorded()
  const flows = await start(directory, db, { delegation, enact })
  const launches = [attempt, check, review]
  const results = await Promise.all(launches.map((launch) => flows.run(launch, live())))
  expect(results).toEqual(launches.map((launch) => expected(launch).result))
  expect(calls).toHaveLength(3)
  for (const launch of launches) {
    const { begin, finish } = expected(launch)
    expect(sent.filter(([kind]) => kind === launch.flow)).toEqual([begin, finish])
  }

  const digests = sent.flatMap(([, run, receipt]) => receipt === undefined ? [run] : [run, receipt])
  expect(digests).toHaveLength(9)
  expect(digests.every((digest) => HEX.test(digest))).toBe(true)
  const told = JSON.stringify(sent)
  const secrets = [
    PRIVATE, SANDBOX, DIGEST, OTHER, TREE, origin.task, origin.repo, attempt.run, check.run, review.run, "opus", "gemini"
  ]
  for (const secret of secrets) expect(told).not.toContain(secret)
})

test("the digests bind the launch, the place and the report and repeat exactly", async () => {
  const exchange = async (launch: Launch, report: TerminalReport, place: Place = {}) => {
    const directory = privateDirectory()
    const { db } = ledgerAt(directory)
    const { delegation, sent } = sandboxed(undefined, place)
    const flows = await start(directory, db, { delegation, enact: async () => report })
    expect(await flows.run(launch, live())).toEqual(reported(report))
    await flows.close()
    expect(sent).toHaveLength(2)
    const [begin, finish] = sent
    expect(finish?.[1]).toBe(begin?.[1])
    return { run: finish?.[1], receipt: finish?.[2] }
  }
  const report = proved(check)
  const base = await exchange(check, report)
  expect(await exchange(check, report)).toEqual(base)

  const relogged = await exchange(check, proved(check, DIGEST))
  expect(relogged.run).toBe(base.run)
  const others = [
    await exchange({ ...check, spec: DIGEST }, report),
    await exchange(check, report, { sandbox: "sb-test0002" }),
    await exchange(check, report, { location: "cloud" })
  ]
  expect(new Set([base, ...others].map(({ run }) => run)).size).toBe(4)
  expect(new Set([base, relogged, ...others].map(({ receipt }) => receipt)).size).toBe(5)
})

test("a launch without a grant never reaches the sandbox", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { delegation, sent } = sandboxed()
  const flows = await start(directory, db, { delegation, isCurrent: () => false })
  expect(await flows.run(attempt, AbortSignal.abort())).toEqual({ kind: "withheld", reason: "cancelled" })
  expect(await flows.run(attempt, live())).toEqual({ kind: "withheld", reason: "withdrawn" })
  expect(operations.get(attempt.run)?.state).toBe("prepared")
  expect(sent).toEqual([])
})

test("a sandbox that does not clearly begin the run stops the launch before any local work", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  let answer: Answer = () => false
  const { delegation, sent } = sandboxed((receipt, signal) => answer(receipt, signal))
  const { calls, enact } = recorded()
  const flows = await start(directory, db, { delegation, enact })
  for (const [index, refusal] of REFUSALS.entries()) {
    const launch = { ...attempt, run: `refused-${index}` }
    const result = reported(ended(launch, "cloud_not_started"))
    answer = refusal
    expect(await flows.run(launch, live())).toEqual(result)
    expect(await flows.run(launch, live())).toEqual(result)
    expect(sent.splice(0)).toEqual([expected(launch).begin])
    expect(operations.get(launch.run)).toMatchObject({ state: "failed", evidence: null })
  }
  expect(calls).toEqual([])
  expect(rows(db, "stage")).toEqual([])
})

test("a begin that says yes after an abort starts no local work", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const entered = Promise.withResolvers<void>()
  const { delegation, sent } = sandboxed(async (_receipt, signal) => {
    entered.resolve()
    await aborted(signal)
    return true
  })
  const { calls, enact } = recorded()
  const flows = await start(directory, db, { delegation, enact })
  const controller = new AbortController()
  const work = flows.run(attempt, controller.signal)
  await entered.promise
  controller.abort()
  const result = reported(ended(attempt, "aborted"))
  expect(await work).toEqual(result)
  expect(await flows.run(attempt, live())).toEqual(result)
  expect(sent).toEqual([expected(attempt).begin])
  expect(calls).toEqual([])
  expect(rows(db, "stage")).toEqual([])
})

test("a close during the begin ends the launch as aborted for every later host", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const entered = Promise.withResolvers<void>()
  const { delegation, sent } = sandboxed(async (_receipt, signal) => {
    entered.resolve()
    await aborted(signal)
    throw new Error(PRIVATE)
  })
  const { calls, enact } = recorded()
  const flows = await start(directory, db, { delegation, enact })
  const work = flows.run(attempt, live())
  await entered.promise
  await flows.close()
  const result = reported(ended(attempt, "aborted"))
  expect(await work).toEqual(result)

  const reopened = await start(directory, db, { incarnation: "host-2", delegation, enact })
  expect(await reopened.run(attempt, live())).toEqual(result)
  expect(sent).toEqual([expected(attempt).begin])
  expect(calls).toEqual([])
})

test("a lost receipt keeps the result staged until a later host repeats exactly that receipt", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { begin, evidence, finish, result, stage } = expected(attempt)
  let confirm: Answer = () => false
  const lost = sandboxed((receipt, signal) => receipt === undefined || confirm(receipt, signal))
  const { calls, enact } = recorded()
  const flows = await start(directory, db, { delegation: lost.delegation, enact })
  for (const refusal of REFUSALS) {
    confirm = refusal
    expect(await flows.run(attempt, live())).toEqual(PENDING)
    expect(committed(directory, attempt.run)).toEqual({ state: "unknown", stages: [stage], reports: [] })
  }
  expect(lost.sent).toEqual([begin, finish, finish, finish])
  expect(() => db.run("UPDATE studio_flow_stage SET report = '{}'")).toThrow()
  expect(() => db.run("DELETE FROM studio_flow_stage")).toThrow()
  await flows.close()

  // The work did happen, so a later withdrawal does not matter.
  const found = sandboxed()
  const reopened = await start(directory, db, {
    incarnation: "host-2", isCurrent: () => false, delegation: found.delegation, enact
  })
  expect(await reopened.run(attempt, live())).toEqual(result)
  expect(operations.get(attempt.run)).toMatchObject({ state: "succeeded", owner: "host-2", evidence })
  expect(await reopened.run(attempt, live())).toEqual(result)
  expect(await reopened.run(attempt, live())).toEqual(result)
  expect(found.sent).toEqual([finish])
  expect(calls).toEqual([attempt])
  expect(rows(db, "report")).toHaveLength(1)
})

test("a result staged by a lost host is confirmed without repeating the work", async () => {
  const directory = privateDirectory()
  await crash(directory, "finish")
  const { db, operations } = ledgerAt(directory)
  const { finish, result, stage } = expected(attempt)
  expect(operations.get(attempt.run)).toMatchObject({ state: "unknown", owner: "lost-host", settledAt: null })
  expect(rows(db, "stage")).toEqual([stage])
  expect(rows(db, "report")).toEqual([])

  const { delegation, sent } = sandboxed()
  const { calls, enact } = recorded()
  const flows = await start(directory, db, { incarnation: "host-2", delegation, enact })
  expect(await flows.run(attempt, live())).toEqual(result)
  expect(await flows.run(attempt, live())).toEqual(result)
  expect(sent).toEqual([finish])
  expect(calls).toEqual([])
})

test("a host lost before its result was staged leaves nothing to confirm", async () => {
  for (const point of ["begin", "enact"] as const) {
    const directory = privateDirectory()
    await crash(directory, point)
    const { db } = ledgerAt(directory)
    const { delegation, sent } = sandboxed()
    const { calls, enact } = recorded()
    const flows = await start(directory, db, { incarnation: "host-2", delegation, enact })
    expect(await flows.run(attempt, live())).toEqual({ kind: "held", owner: "lost-host" })
    expect(committed(directory, attempt.run)).toEqual({ state: "dispatching", stages: [], reports: [] })
    expect(sent).toEqual([])
    expect(calls).toEqual([])
    await flows.close()
  }
})

test("a staged result stays closed to a host without the same sandbox", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  await leaveStaged(directory, db)
  const { finish, result, stage } = expected(attempt)
  const others = [sandboxed(undefined, { sandbox: "sb-test0002" }), sandboxed(undefined, { location: "cloud" })]
  const wrong: Array<Partial<FlowOptions>> = [{}, ...others.map(({ delegation }) => ({ delegation }))]
  for (const options of wrong) {
    const flows = await start(directory, db, { ...options, incarnation: "host-2" })
    expect(await codeOf(flows.run(attempt, live()))).toBe("archive_damaged")
    await flows.close()
  }
  expect(others.flatMap(({ sent }) => sent)).toEqual([])
  expect(rows(db, "stage")).toEqual([stage])
  expect(rows(db, "report")).toEqual([])

  const { delegation, sent } = sandboxed()
  const flows = await start(directory, db, { incarnation: "host-3", delegation })
  expect(await codeOf(flows.run({ ...attempt, text: "Something else" }, live()))).toBe("launch_conflict")
  expect(sent).toEqual([])
  expect(await flows.run(attempt, live())).toEqual(result)
  expect(sent).toEqual([finish])
})

test("a damaged stage is never confirmed or released", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  await leaveStaged(directory, db)
  const { finish, result, stage } = expected(attempt)
  const { delegation, sent } = sandboxed()
  const flows = await start(directory, db, { incarnation: "host-2", delegation })
  db.run("DROP TRIGGER studio_flow_stage_update")
  const write = ({ receipt, report }: Row): void => {
    db.run("UPDATE studio_flow_stage SET report = ?, receipt = ?", [report, receipt])
  }
  const damaged: Row[] = [
    { ...stage, report: stage.report.replace(OTHER, DIGEST) },
    { ...stage, report: "{}" },
    { ...stage, receipt: "0".repeat(64) },
    // This receipt fits its report, but the report belongs to another run.
    expected(attempt, candidate({ ...attempt, run: "another" })).stage
  ]
  for (const row of damaged) {
    write(row)
    expect(await codeOf(flows.run(attempt, live()))).toBe("archive_damaged")
    expect(operations.get(attempt.run)?.state).toBe("unknown")
  }
  expect(sent).toEqual([])
  expect(rows(db, "report")).toEqual([])

  write(stage)
  expect(await flows.run(attempt, live())).toEqual(result)
  expect(sent).toEqual([finish])
})

test("a local failure after the confirmation is named and keeps the result staged", async () => {
  const { finish, result, stage } = expected(attempt)
  for (const [code, fault] of FAULTS) {
    const directory = privateDirectory()
    const { db } = ledgerAt(directory)
    await leaveStaged(directory, db)
    const { flows, sent, warnings } = await confirming(db)
    failInserts(db, "report", fault)
    expect(await flows.run(attempt, live())).toEqual(PENDING)
    expect(warnings).toEqual([code])
    expect(committed(directory, attempt.run)).toEqual({ state: "unknown", stages: [stage], reports: [] })

    db.run("DROP TRIGGER failing")
    expect(await flows.run(attempt, live())).toEqual(result)
    expect(warnings).toEqual([code])
    expect(sent).toEqual([finish, finish])
  }
})

test("a report that is damaged while it is stored is named and never released", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  await leaveStaged(directory, db)
  const { flows, sent, warnings } = await confirming(db)
  db.run("DROP TRIGGER studio_flow_report_update")
  db.run(`CREATE TRIGGER damaging AFTER INSERT ON studio_flow_report
    BEGIN UPDATE studio_flow_report SET report = '{}'; END`)
  expect(await flows.run(attempt, live())).toEqual(PENDING)
  expect(warnings).toEqual(["archive_damaged"])
  expect(await codeOf(flows.run(attempt, live()))).toBe("archive_damaged")
  expect(sent).toEqual([expected(attempt).finish])
})

test("a result that cannot be staged is named and never confirmed", async () => {
  for (const [code, fault] of FAULTS) {
    const directory = privateDirectory()
    const { db } = ledgerAt(directory)
    const warnings: string[] = []
    const { delegation, sent } = sandboxed()
    const { calls, enact } = recorded()
    const flows = await start(directory, db, {
      delegation,
      enact,
      onWarning: (word) => {
        warnings.push(word)
      }
    })
    failInserts(db, "stage", fault)
    expect(await flows.run(attempt, live())).toEqual({ kind: "unknown", code: "settlement_failed" })
    expect(warnings).toContain(code)
    expect(warnings.join()).not.toContain(PRIVATE)
    expect(committed(directory, attempt.run)).toEqual({ state: "dispatching", stages: [], reports: [] })
    expect(sent).toEqual([expected(attempt).begin])
    expect(calls).toEqual([attempt])
  }
})

test("a confirmation that arrives after an abort or a close does not release the result", async () => {
  const { begin, finish, result, stage } = expected(attempt)
  for (const stop of ["abort", "close"] as const) {
    const directory = privateDirectory()
    const { db } = ledgerAt(directory)
    const entered = Promise.withResolvers<void>()
    const late = sandboxed(async (receipt, signal) => {
      if (receipt !== undefined) {
        entered.resolve()
        await aborted(signal)
      }
      return true
    })
    const { calls, enact } = recorded()
    const flows = await start(directory, db, { delegation: late.delegation, enact })
    const controller = new AbortController()
    const work = flows.run(attempt, controller.signal)
    await entered.promise
    expect(await flows.run(attempt, live())).toEqual({ kind: "held", owner: "host-1" })
    if (stop === "abort") controller.abort()
    else await flows.close()
    expect(await work).toEqual(PENDING)
    expect(late.sent).toEqual([begin, finish])
    expect(rows(db, "stage")).toEqual([stage])
    expect(rows(db, "report")).toEqual([])
    await flows.close()

    const next = sandboxed()
    const reopened = await start(directory, db, { incarnation: "host-2", delegation: next.delegation, enact })
    expect(await reopened.run(attempt, AbortSignal.abort())).toEqual(PENDING)
    expect(next.sent).toEqual([])
    expect(await reopened.run(attempt, live())).toEqual(result)
    expect(next.sent).toEqual([finish])
    expect(calls).toEqual([attempt])
    await reopened.close()
  }
})

test("work that ends after an abort is staged and confirmed by the next offer", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const { begin, finish, result, stage } = expected(attempt)
  const entered = Promise.withResolvers<void>()
  const { delegation, sent } = sandboxed()
  const { calls, enact } = recorded(async (launch, signal) => {
    entered.resolve()
    await aborted(signal)
    return reportFor(launch)
  })
  const flows = await start(directory, db, { delegation, enact })
  const controller = new AbortController()
  const work = flows.run(attempt, controller.signal)
  await entered.promise
  controller.abort()
  expect(await work).toEqual(PENDING)
  expect(sent).toEqual([begin])
  expect(rows(db, "stage")).toEqual([stage])
  expect(rows(db, "report")).toEqual([])

  expect(await flows.run(attempt, live())).toEqual(result)
  expect(sent).toEqual([begin, finish])
  expect(calls).toEqual([attempt])
})

test("work without a clear end is never staged or confirmed", async () => {
  const directory = privateDirectory()
  const { db } = ledgerAt(directory)
  const cases: Array<[Enact, string]> = [
    [forbidden, "enact_failed"],
    [async (launch) => candidate({ ...launch, run: "another" }), "report_refused"],
    [
      async ({ run, task }) => ({ t: "settled", task, run, outcome: "unknown", code: "provider_silent" }),
      "provider_silent"
    ]
  ]
  let work: Enact = forbidden
  const { delegation, sent } = sandboxed()
  const { calls, enact } = recorded((launch, signal, accept) => work(launch, signal, accept))
  const flows = await start(directory, db, { delegation, enact })
  for (const [index, [reply, code]] of cases.entries()) {
    const launch = { ...attempt, run: `unclear-${index}` }
    work = reply
    expect(await flows.run(launch, live())).toEqual({ kind: "unknown", code })
    expect(await flows.run(launch, live())).toEqual({ kind: "unknown", code: "unreconciled" })
    expect(sent.splice(0)).toEqual([expected(launch).begin])
    expect(committed(directory, launch.run)).toEqual({ state: "dispatching", stages: [], reports: [] })
  }
  expect(calls).toHaveLength(cases.length)
})

test("an owner that was recovered during its work stages nothing", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<TerminalReport>()
  const { delegation, sent } = sandboxed()
  const { calls, enact } = recorded(() => {
    entered.resolve()
    return gate.promise
  })
  const flows = await start(directory, db, { delegation, enact })
  const work = flows.run(attempt, live())
  await entered.promise
  operations.recover(attempt.run, "host-2")
  gate.resolve(reportFor(attempt))
  expect(await work).toEqual({ kind: "unknown", code: "settlement_failed" })
  expect(await flows.run(attempt, live())).toEqual({ kind: "unknown", code: "unreconciled" })
  expect(committed(directory, attempt.run)).toEqual({ state: "unknown", stages: [], reports: [] })
  expect(sent).toEqual([expected(attempt).begin])
  expect(calls).toHaveLength(1)
})

test("two hosts may confirm one stage and only one of them settles it", async () => {
  const directory = privateDirectory()
  const { db, operations } = ledgerAt(directory)
  const { begin, finish, result } = expected(attempt)
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<boolean>()
  const slow = sandboxed((receipt) => {
    if (receipt === undefined) return true
    entered.resolve()
    return gate.promise
  })
  const quick = sandboxed()
  const { calls, enact } = recorded()
  const first = await start(directory, db, { delegation: slow.delegation, enact })
  const second = await start(privateDirectory(), db, { incarnation: "host-2", delegation: quick.delegation, enact })
  const work = first.run(attempt, live())
  await entered.promise
  expect(await second.run(attempt, live())).toEqual(result)
  gate.resolve(true)
  expect(await work).toEqual(PENDING)
  expect(await first.run(attempt, live())).toEqual(result)
  expect(slow.sent).toEqual([begin, finish])
  expect(quick.sent).toEqual([finish])
  expect(operations.get(attempt.run)).toMatchObject({ state: "succeeded", owner: "host-2" })
  expect(rows(db, "report")).toHaveLength(1)
  expect(calls).toEqual([attempt])
})

test("an apply and a host without a delegation settle here and never stage a result", async () => {
  const { delegation, sent } = sandboxed(() => false)
  const applied: TerminalReport = { t: "applied", task: apply.task, run: apply.run, commit: TREE }
  const cases: Array<[Launch, TerminalReport, Partial<FlowOptions>]> = [
    [apply, applied, { delegation }],
    [attempt, candidate(attempt), {}],
    [review, proved(review), {}]
  ]
  for (const [launch, report, options] of cases) {
    const directory = privateDirectory()
    const { db, operations } = ledgerAt(directory)
    const { calls, enact } = recorded(async () => report)
    const flows = await start(directory, db, { ...options, enact })
    expect(await flows.run(launch, live())).toEqual(reported(report))
    expect(await flows.run(launch, live())).toEqual(reported(report))
    expect(operations.get(launch.run)).toMatchObject({
      state: "succeeded", owner: "host-1", evidence: null, recoveredAt: null
    })
    expect(rows(db, "stage")).toEqual([])
    expect(calls).toEqual([launch])
    await flows.close()
  }
  expect(sent).toEqual([])
})
