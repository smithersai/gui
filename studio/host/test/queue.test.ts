/** Messages that wait for the current work, from the rules alone to a host that is killed while one waits. */
import { Principal } from "@smthrs/app-core"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { openAttachment, scopedTasks } from "../src/attachment.ts"
import { taskBranch } from "../src/branch.ts"
import {
  type ActiveRun, AUTO_BRANCH, type CatalogOptions, openCatalog, type Outcome, type PlanRequest, QUEUE_CAPABILITY,
  type Reply, type SubmitFrame
} from "../src/catalog.ts"
import {
  type Candidate, type Input, isLaunch, isTask, LIMITS, type Phase, type Plan, readCommand, type Step, step, type Task,
  type TaskRow
} from "../src/domain.ts"
import { StateStore } from "../src/store.ts"
import { canonical, decodeClient, type JsonObject } from "../src/wire.ts"
import { launch, makePlace } from "./support/hosts.ts"
import { build, git, judge, makeProject, makeSettings, Peer, type Scripted, scripted, SLUG } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const OWNER = "owner"
const PERSON = { session: "person-secret", actor: "person-1" }
const FRAME = { session: "frame-secret", plugin: "helper", actor: "helper" }
const BASE = "0123456789abcdef0123456789abcdef01234567"
const hex = (digit: string, length = 64): string => digit.repeat(length)
const sealOf = (digit: string): Candidate => ({ digest: hex(digit), tree: hex(digit, 40), diff: hex(digit), files: hex(digit) })
const A = sealOf("a")
const B = sealOf("b")
const ONE = "Make slugs unique"
const NEXT = "Then document it"
/** What the person wants in place of the message that waits. */
const INSTEAD = "Then add a test"
/** The same text as between two immediate turns. */
const TURN = "\n\nFollow-up:\n"
type Verdict = "passed" | "consistent" | "failed"

// The rules alone

const SMALL: Plan = {
  repo: "orchard", base: BASE, route: { id: "opus", provider: "fixture" },
  requirements: [{ kind: "check", id: "unit", spec: hex("c") }]
}
/** The same repository, base and route with another definition of the check. */
const CHANGED: Plan = { ...SMALL, requirements: [{ kind: "check", id: "unit", spec: hex("8") }] }
const CLOSED: ReadonlySet<Input["t"]> = new Set<Input["t"]>(["revise", "followup", "queue", "recheck", "propose", "edited"])
const HOST: ReadonlySet<Input["t"]> = new Set<Input["t"]>(["candidate", "edited", "proved", "settled"])

/** Plays the host. Every step gets ids that no earlier step had. */
function tell(task: Task | null, input: Input, plan: Plan | null = SMALL): Step {
  const ids = Array.from({ length: LIMITS.requirements }, (_, index) => `x${task?.rev ?? 0}-${index}`)
  const door = input.t === "acknowledge" ? "worker" : HOST.has(input.t) ? "host" : "person"
  const actor = door === "worker" && "run" in input ? input.run : "p1"
  return step(task, input, { at: 1, door, actor, ids, plan, subject: hex("9") })
}
function taken(...words: Parameters<typeof tell>): Extract<Step, { ok: true }> {
  const result = tell(...words)
  if (!result.ok) throw new Error(`${words[1].t} refused as ${result.code}`)
  return result
}
const START: Input = { t: "start", text: ONE, repo: "orchard", base: BASE, route: "opus", branch: "smithers/slugs" }

function inputsFor(task: Task): Input[] {
  const at = { task: task.id, revision: task.revision }
  const candidate = task.candidate?.digest ?? A.digest
  const ticket = task.queued?.id ?? "none"
  const found: Input[] = [
    { t: "queue", ...at, text: NEXT, route: "opus" },
    { t: "replace_queued", ...at, text: INSTEAD, route: "opus", ticket },
    { t: "replace_queued", ...at, text: INSTEAD, route: "opus", ticket: "another" },
    { t: "replace_queued", ...at, text: INSTEAD, route: "astra", ticket },
    { t: "replace_queued", task: task.id, revision: task.revision + 1, text: INSTEAD, route: "opus", ticket },
    { t: "unqueue", ...at, ticket },
    { t: "unqueue", ...at, ticket: "another" },
    { t: "stop", ...at },
    { t: "followup", ...at, text: "More", route: "opus" },
    { t: "revise", ...at, text: "Less", route: "opus" },
    { t: "recheck", ...at, candidate },
    { t: "propose", ...at, candidate, branch: "smithers/slugs" },
    { t: "edited", ...at, previous: candidate, candidate: B }
  ]
  for (const { id: run } of task.runs) {
    found.push(
      { t: "acknowledge", ...at, run },
      { t: "candidate", ...at, run, candidate: task.revision === 1 ? A : B },
      { t: "proved", task: task.id, run, candidate, verdict: "passed", log: hex("e") },
      { t: "proved", task: task.id, run, candidate, verdict: "consistent", log: hex("e") },
      { t: "proved", task: task.id, run, candidate, verdict: "failed", log: hex("e") },
      { t: "settled", task: task.id, run, outcome: "ended", code: "exited" },
      { t: "settled", task: task.id, run, outcome: "unknown", code: "exited" }
    )
  }
  return found
}

/** Names a state without its counters, so equal states reached by different paths meet. */
function keyOf(task: Task): string {
  const names: string[] = []
  return canonical({ ...task, rev: 0, text: "" }).replace(/x\d+-\d+/g, (found) => {
    if (!names.includes(found)) names.push(found)
    return `x${names.indexOf(found)}`
  })
}
const apart = ({ at: _at, queued: _queued, rev: _rev, ...rest }: Task): string => canonical(rest)

/**
 * The one right answer to a replacement, from the contract and without the production helpers. A message that is not
 * held waits only for clean work, so no stop, failure or unknown end can be the reason.
 */
function rulingOf(task: Task, input: Extract<Input, { t: "replace_queued" }>, plan: Plan | null): string {
  const { queued } = task
  if (input.revision !== task.revision || queued === undefined || queued.id !== input.ticket || queued.held) return "stale_subject"
  // This revision is complete, and only an earlier run that has not ended keeps the message back.
  if (task.runs.every(({ withdrawn }) => withdrawn)) return "nothing_running"
  const isSame = plan !== null && canonical(plan) === canonical(task.plan) && input.route === task.plan.route.id
  return isSame ? "accepted" : "plan_mismatch"
}

/** States the rules again without calling the production helpers. */
function audit(before: Task, input: Input, plan: Plan | null, { halts, launches, task: after }: Extract<Step, { ok: true }>): string[] {
  const { queued } = before
  const isOut = queued !== undefined && after.revision > before.revision
  const run = "run" in input ? before.runs.find(({ id }) => id === input.run) : undefined
  // The one report that leaves nothing running and nothing open.
  const isLast = run !== undefined && before.runs.length === 1 && before.candidate !== null && (input.t === "proved"
    ? !run.withdrawn && input.verdict === "passed" && before.proofs.every(({ id, verdict }) => id === run.ref || verdict === "passed")
    : input.t === "settled" && run.withdrawn && input.outcome === "ended" && before.proofs.every(({ verdict }) => verdict === "passed"))
  const isSame = plan !== null && canonical(plan) === canonical(before.plan)
  const rules: Record<string, boolean> = {
    "it goes out exactly when everything passed under the same plan":
      queued === undefined || isOut === (!queued.held && isLast && isSame),
    "it never goes out over a stop, a problem or a decision": !isOut || (
      !before.stopRequested && before.problem === null && before.decision === null && before.updated === before.revision),
    "it goes out as one attempt on the finished change": !isOut || (
      after.queued === undefined && after.runs.length === 1 && after.revision === before.revision + 1 &&
      canonical(launches) === canonical([{
        flow: "attempt", run: after.runs[0]?.id ?? "", task: before.id, revision: before.revision + 1, repo: "orchard",
        base: BASE, route: "opus", text: `${before.text}${TURN}${queued?.text}`, seed: before.candidate?.digest ?? ""
      }])),
    "until then only the checks of the same work start": queued === undefined || isOut || (
      after.revision === before.revision && after.text === before.text && launches.every(({ flow }) => flow === "check")),
    "it leaves only by its ticket or by going out": queued === undefined || after.queued !== undefined || isOut ||
      (input.t === "unqueue" && input.ticket === queued.id),
    "a held one stays held": queued?.held !== true || after.queued === undefined || after.queued.held,
    "only a replacement changes it while it waits": queued === undefined || after.queued === undefined ||
      input.t === "replace_queued" || (after.queued.id === queued.id && after.queued.text === queued.text),
    "a replacement holds only the new words under a ticket that never named anything": input.t !== "replace_queued" || (
      queued !== undefined && !queued.held && queued.id === input.ticket && after.queued !== undefined &&
      canonical(after.queued) === canonical({ id: after.queued.id, text: input.text, held: false }) &&
      ![queued.id, before.id, ...before.runs.map(({ id }) => id)].includes(after.queued.id)),
    "it waits only for clean work that still runs": after.queued?.held !== false || (
      after.runs.length > 0 && !after.stopRequested && after.problem === null &&
      after.runs.every(({ status }) => status !== "unknown") &&
      after.proofs.every(({ verdict }) => verdict === null || verdict === "passed")),
    "only its own command makes one wait": after.queued === undefined || queued !== undefined || input.t === "queue",
    "queueing, replacing and removing touch nothing else": !["queue", "replace_queued", "unqueue"].includes(input.t) || (
      apart(after) === apart(before) && launches.length === 0 && halts.length === 0),
    "nothing replaces the request while one waits": queued === undefined || !CLOSED.has(input.t),
    "each step counts once": after.rev === before.rev + 1,
    "the task stays valid": isTask(JSON.parse(canonical(after)))
  }
  return Object.keys(rules).filter((rule) => !rules[rule]).map((rule) => `${rule} (${input.t})`)
}

// Bounds are two revisions, two live runs, one required check and one failure.
test("every state reachable within the bounds sends a waiting message once or holds it for good", () => {
  const states = [taken(null, START).task]
  const seen = new Set(states.map(keyOf))
  const met = new Set<string>()
  const broken: string[] = []
  for (const task of states) {
    for (const input of inputsFor(task)) {
      const isDue = "run" in input && task.queued?.held === false
      for (const plan of isDue || input.t === "replace_queued" ? [SMALL, CHANGED, null] : [SMALL]) {
        const result = tell(task, input, plan)
        if (input.t === "replace_queued") {
          const [wanted, given] = [rulingOf(task, input, plan), result.ok ? "accepted" : result.code]
          if (given !== wanted) broken.push(`a replacement gave ${given} and not ${wanted}`)
          met.add(`replacement ${given}`)
        }
        if (!result.ok) {
          const isClosed = task.queued !== undefined && CLOSED.has(input.t)
          if (isClosed !== (result.code === "queue_pending")) broken.push(`${input.t} refused as ${result.code}`)
          continue
        }
        broken.push(...audit(task, input, plan, result))
        const next = result.task
        if (task.queued !== undefined && next.revision > task.revision) met.add(task.queued.text === NEXT ? "sent" : "sent instead")
        if (next.queued?.held === true) met.add("held")
        if (next.queued?.held === false && next.runs.every(({ withdrawn }) => withdrawn)) met.add("waits for an earlier run")
        if (next.revision > 2 || next.runs.length > 2 || next.proofs.some(({ failures }) => failures > 1)) continue
        const key = keyOf(next)
        if (seen.has(key)) continue
        seen.add(key)
        states.push(next)
      }
    }
    if (broken.length > 0) break
  }
  expect(broken).toEqual([])
  expect([...met].sort()).toEqual([
    "held", "replacement accepted", "replacement nothing_running", "replacement plan_mismatch", "replacement stale_subject",
    "sent", "sent instead", "waits for an earlier run"
  ])
}, 60_000)

test("a host that has no new ticket to give cannot replace a message", () => {
  const { task } = taken(null, START)
  const at = { task: task.id, revision: 1 }
  const waiting = taken(task, { t: "queue", ...at, text: NEXT, route: "opus" }).task
  const ticket = waiting.queued?.id ?? ""
  const input: Input = { t: "replace_queued", ...at, text: INSTEAD, route: "opus", ticket }
  const context = { at: 1, door: "person" as const, actor: "p1", plan: SMALL, subject: null }
  // The old ticket must name nothing afterwards, so it cannot come back as the new one.
  for (const ids of [[], [ticket], [task.runs[0]?.id ?? ""]]) {
    expect(step(waiting, input, { ...context, ids })).toEqual({ ok: false, code: "bad_context" })
  }
  expect(step(waiting, input, { ...context, ids: ["x9-0"] })).toEqual({
    ok: true, launches: [], halts: [],
    task: { ...waiting, rev: waiting.rev + 1, at: 1, queued: { id: "x9-0", text: INSTEAD, held: false } }
  })
  // The step does not touch the task that it was given.
  expect(waiting.queued).toEqual({ id: ticket, text: NEXT, held: false })
})

test("without required proof the sealed change itself sends the message", () => {
  const plan: Plan = { ...SMALL, requirements: [] }
  const { task } = taken(null, START, plan)
  const at = { task: task.id, revision: 1 }
  const run = task.runs[0]?.id ?? ""
  const waiting = taken(taken(task, { t: "queue", ...at, text: NEXT, route: "opus" }, plan).task, { t: "acknowledge", ...at, run }).task
  const sealed: Input = { t: "candidate", ...at, run, candidate: A }
  expect(taken(waiting, sealed, plan)).toMatchObject({
    task: { revision: 2, text: `${ONE}${TURN}${NEXT}`, seed: A.digest, candidate: null },
    launches: [{ flow: "attempt", revision: 2, seed: A.digest }]
  })
  // Too few ids or a missing plan are faults of the host. The report still counts and only the message is held.
  const context = { at: 1, door: "host" as const, actor: "p1", plan, subject: null }
  for (const poor of [{ ...context, ids: [] }, { ...context, ids: ["x9-0"], plan: null }]) {
    expect(step(waiting, sealed, poor)).toMatchObject({
      ok: true, launches: [], task: { revision: 1, runs: [], candidate: { digest: A.digest }, queued: { text: NEXT, held: true } }
    })
  }
})

test("the documented frames are accepted", async () => {
  const document = await Bun.file(new URL("../../protocol/FOLLOWUP.md", import.meta.url)).text()
  const lines = [...document.matchAll(/^```submit\n([\s\S]*?)^```$/gm)].flatMap(([, body = ""]) => body.trim().split("\n"))
  const names = lines.map((line) => {
    const frame = decodeClient(line)
    return frame.t === "submit" ? readCommand(frame.tag, frame.payload, frame.expect)?.t : undefined
  })
  expect(names).toEqual(["followup", "queue", "unqueue", "replace_queued"])
})

// The durable command

const grants: Record<string, Principal.Grant> = {
  [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] },
  [FRAME.session]: { kind: "gui", door: "frame", plugin: FRAME.plugin, subject: OWNER, session: "frame", capabilities: [] }
}
type Resolve = CatalogOptions["resolve"]
/** Two checks, so that one can end while the other still runs. */
const planWith = (spec: string): Resolve => ({ base, repo, route }: PlanRequest) =>
  repo === "orchard" && (route === "opus" || route === "astra")
    ? {
      repo, base, route: { id: route, provider: "fixture" },
      requirements: [{ kind: "check", id: "unit", spec }, { kind: "check", id: "lint", spec: hex("d") }]
    }
    : null
const resolve = planWith(hex("c"))

function scratch(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-queue-")))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** `plans.resolve` can change while the catalog is open, as settings and commits do. */
async function open(base = scratch(), plans: { resolve: Resolve } = { resolve }) {
  const store = StateStore.open({ directory: join(base, "state"), outside: [], workspace: "orchard", owner: OWNER })
  cleanups.push(() => store.close())
  const faults: string[] = []
  const catalog = await openCatalog({
    store, person: PERSON, resolve: (request) => plans.resolve(request),
    credentials: Principal.make({ verify: Principal.sessions(grants, { [FRAME.plugin]: [] }) }),
    onFault: (where, code) => faults.push(`${where} ${code}`)
  })
  return { ...catalog, faults, plans, store, person: catalog.clients.person("window"), frame: catalog.clients.frame(FRAME, "window") }
}
type App = Awaited<ReturnType<typeof open>>
type Seen = { id: string; revision: number }

const submit = (req: string, name: string, payload: JsonObject, seen?: Seen): SubmitFrame => ({
  t: "submit", req, tag: `task.${name}`, payload,
  ...(seen === undefined ? {} : { expect: { task: seen.id, revision: seen.revision } })
})
const later = (req: string, seen: Seen, text = NEXT, more: JsonObject = {}): SubmitFrame =>
  submit(req, "queue", { text, route: "opus", ...more }, seen)
const remove = (req: string, seen: TaskRow, ticket = seen.queued?.id ?? "none"): SubmitFrame =>
  submit(req, "unqueue", { ticket }, seen)
/** Names the message that `seen` shows, unless `more` says otherwise. */
const swap = (req: string, seen: TaskRow, text = INSTEAD, more: JsonObject = {}): SubmitFrame =>
  submit(req, "replace_queued", { text, route: "opus", ticket: seen.queued?.id ?? "none", ...more }, seen)
const say = (req: string, seen: Seen, text: string): SubmitFrame => submit(req, "followup", { text, route: "opus" }, seen)

const code = (reply: Reply | Outcome): string => {
  if ("ok" in reply) return reply.ok ? "accepted" : reply.code
  return reply.t === "refused" ? reply.code : reply.t
}
const only = (app: App): TaskRow => {
  const [found, ...others] = app.clients.tasks().rows
  if (found === undefined || others.length > 0) throw new Error("expected one task")
  return found.row
}
/** The live attempt, or the live run of one check. */
const live = (app: App, check: string | null = null): ActiveRun => {
  const run = app.workers.runs().find(({ ref, withdrawn }) => !withdrawn && ref === check)
  if (run === undefined) throw new Error("expected a live run")
  return run
}
/** Everything that a command may write. */
const state = (app: App) => [app.clients.tasks(), app.workers.runs(), app.store.outbox()]
const attempts = (app: App) =>
  app.store.outbox().items.filter(({ kind }) => kind === "attempt").map(({ input }) => input)

async function begin(text = ONE, app?: App): Promise<App> {
  const opened = app ?? await open()
  const reply = await opened.person.submit(submit("start", "start", { text, repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH }))
  expect(code(reply)).toBe("accepted")
  return opened
}
async function wait(app: App, text = NEXT): Promise<void> {
  const task = only(app)
  expect(code(await app.person.submit(later(`wait-${task.rev}`, task, text)))).toBe("accepted")
}
async function settle(app: App, { id: run, task }: ActiveRun, outcome: "ended" | "unknown"): Promise<void> {
  expect(code(await app.workers.fromHost(`${run}:${outcome}`, { t: "settled", task, run, outcome, code: "worker_failed" })))
    .toBe("accepted")
}
/** Takes the live attempt to a sealed change whose two checks run. */
async function seal(app: App, candidate: Candidate): Promise<void> {
  const { id: run, revision, task } = live(app)
  expect(code(await app.workers.fromWorker(run, "ack", { t: "acknowledge", task, revision, run }))).toBe("accepted")
  expect(code(await app.workers.fromHost(`${run}:sealed`, { t: "candidate", task, revision, run, candidate }))).toBe("accepted")
}
/** What the host reports about the running check. */
const resultOf = (app: App, check: string, verdict: Verdict = "passed") => {
  const { candidate, id: run, task } = live(app, check)
  return { t: "proved", task, run, candidate: candidate ?? "", verdict, log: hex("e") } as const
}
async function prove(app: App, check: string, verdict: Verdict = "passed"): Promise<void> {
  const result = resultOf(app, check, verdict)
  expect(code(await app.workers.fromHost(`${result.run}:proved`, result))).toBe("accepted")
}
async function finish(app: App, candidate: Candidate, verdict: Verdict = "passed"): Promise<void> {
  await seal(app, candidate)
  await prove(app, "unit", verdict)
  await prove(app, "lint")
}
async function stop(app: App): Promise<void> {
  expect(code(await app.person.submit(submit("stop", "stop", {}, only(app))))).toBe("accepted")
}
async function propose(app: App): Promise<void> {
  await finish(app, A)
  expect(code(await app.person.submit(submit("propose", "propose", { candidate: A.digest, branch: AUTO_BRANCH }, only(app))))).toBe("accepted")
}
async function press(app: App): Promise<void> {
  const { decision } = only(app)
  if (decision === null) throw new Error("expected an open decision")
  expect(code(await app.person.press({ t: "press", req: "press", decision: decision.id, subject: decision.subject }))).toBe("accepted")
}

test("a message waits for the work in progress and goes out once, in the commit of the last result", async () => {
  const base = scratch()
  const app = await begin(ONE, await open(base))
  const first = only(app)
  const launched = app.store.outbox()
  const asked = later("q1", first)
  const replies = await Promise.all(Array.from({ length: 4 }, () => app.frame.submit(asked)))
  expect(replies.map(code)).toEqual(replies.map(() => "accepted"))
  expect(new Set(replies.map((reply) => JSON.stringify(reply))).size).toBe(1)
  // Nothing about the work moved.
  const { queued, ...same } = only(app)
  expect(queued).toEqual({ id: expect.any(String), text: NEXT, held: false })
  expect(same).toEqual({ ...first, rev: first.rev + 1, at: expect.any(Number) })
  expect(app.store.outbox()).toEqual(launched)

  await seal(app, A)
  await prove(app, "unit")
  expect(only(app)).toMatchObject({ revision: 1, phase: "checking", queued })
  expect(attempts(app)).toHaveLength(1)

  const result = resultOf(app, "lint")
  const done = await app.workers.fromHost("last", result)
  const two = `${ONE}${TURN}${NEXT}`
  const second = only(app)
  expect(second).toMatchObject({
    revision: 2, phase: "starting", workersUpdated: false, text: two, plan: first.plan, seed: A.digest, candidate: null,
    proofs: [], decision: null, stopRequested: false, branch: taskBranch(first.id, 2, two)
  })
  expect(Object.hasOwn(second, "queued")).toBe(false)
  expect(attempts(app)).toMatchObject([
    { revision: 1, text: ONE, seed: null },
    { revision: 2, run: live(app).id, route: "opus", repo: "orchard", base: BASE, text: two, seed: A.digest }
  ])
  expect(attempts(app).every((input) => isLaunch(input))).toBe(true)
  expect(done).toEqual({ ok: true, task: first.id, seq: app.store.outbox().items.at(-1)?.seq ?? 0 })

  // Neither the same report, nor one under another name, nor an old screen does anything more.
  const before = state(app)
  expect(await app.workers.fromHost("last", result)).toEqual(done)
  expect(code(await app.workers.fromHost("again", result))).toBe("stale_run")
  for (const old of [later("x1", first), say("x2", first, NEXT), submit("x3", "unqueue", { ticket: queued?.id ?? "" }, first)]) {
    expect(code(await app.person.submit(old))).toBe("stale_subject")
  }
  expect(state(app)).toEqual(before)
  app.store.close()

  const again = await open(base)
  expect(await again.workers.fromHost("last", result)).toEqual(done)
  expect(await again.frame.submit(asked)).toEqual(replies[0]!)
  expect(code(await again.frame.submit(later("q1", first, "Other words")))).toBe("identity_conflict")
  expect(state(again)).toEqual(before)

  // The next revision can have a message of its own.
  await wait(again, "And add a test")
  await finish(again, B)
  expect(attempts(again).at(-1)).toMatchObject({ revision: 3, text: `${two}${TURN}And add a test`, seed: B.digest })
  expect(attempts(again)).toHaveLength(3)
})

test("while a message waits, no command that ignores it changes the request or its work", async () => {
  const app = await begin()
  await wait(app)
  const task = only(app)
  const before = state(app)
  const closed = [
    later("x", task, "Something else"), say("x", task, "More"), submit("x", "revise", { text: "Less", route: "opus" }, task),
    submit("x", "recheck", { candidate: A.digest }, task),
    submit("x", "propose", { candidate: A.digest, branch: AUTO_BRANCH }, task)
  ]
  for (const frame of closed) {
    for (const client of [app.person, app.frame]) {
      expect([frame.tag, await client.submit(frame)]).toEqual([frame.tag, {
        t: "refused", req: "x", code: "queue_pending",
        detail: "A follow-up already waits on this task. Remove it before you change anything else."
      }])
    }
  }
  const edited = { t: "edited", task: task.id, revision: 1, previous: A.digest, candidate: B } as const
  expect(code(await app.workers.fromHost("edited", edited))).toBe("queue_pending")
  expect(state(app)).toEqual(before)

  await stop(app)
  expect(only(app)).toMatchObject({ phase: "stopping", queued: { ...task.queued, held: true } })
  expect(app.faults).toEqual([])
})

test("a ticket removes exactly its own message and leaves the work alone", async () => {
  const app = await begin()
  const launched = app.store.outbox()
  await wait(app)
  const first = only(app)
  expect(code(await app.person.submit(remove("x1", first, "another")))).toBe("stale_subject")
  expect(code(await app.person.submit(remove("x2", { ...first, revision: 2 })))).toBe("stale_subject")
  expect(only(app)).toEqual(first)

  const removed = await app.frame.submit(remove("r1", first))
  expect(code(removed)).toBe("accepted")
  const { queued: _queued, ...rest } = first
  expect(only(app)).toEqual({ ...rest, rev: first.rev + 1, at: expect.any(Number) })
  expect(Object.hasOwn(only(app), "queued")).toBe(false)
  expect(app.store.outbox()).toEqual(launched)

  // The first ticket names nothing any more, also after another message took the place.
  await wait(app, "And add a test")
  const second = only(app)
  expect(second.queued?.id).not.toBe(first.queued?.id)
  expect(await app.frame.submit(remove("r1", first))).toEqual(removed)
  expect(code(await app.person.submit(remove("x3", first)))).toBe("stale_subject")
  expect(only(app)).toEqual(second)
  await finish(app, A)
  expect(attempts(app).at(-1)).toMatchObject({ revision: 2, text: `${ONE}${TURN}And add a test` })
})

test("a removal and the last result that arrive together have one winner", async () => {
  for (const order of ["result", "removal"]) {
    const app = await begin()
    await wait(app)
    await seal(app, A)
    await prove(app, "unit")
    const task = only(app)
    const report = () => app.workers.fromHost("last", resultOf(app, "lint"))
    const removal = () => app.person.submit(remove("r1", task))
    const [one, other] = order === "result" ? [report(), removal()] : [removal(), report()]
    const codes = [code(await one), code(await other)]
    const isRemoved = codes.every((found) => found === "accepted")
    if (!isRemoved) expect([...codes].sort()).toEqual(["accepted", "stale_subject"])
    expect(only(app)).toMatchObject(isRemoved ? { revision: 1, phase: "review" } : { revision: 2, phase: "starting" })
    expect(Object.hasOwn(only(app), "queued")).toBe(false)
    expect(attempts(app)).toHaveLength(isRemoved ? 1 : 2)
  }
})

test("a replacement takes the place of the message in one commit, and only the new words ever go out", async () => {
  const base = scratch()
  const app = await begin(ONE, await open(base))
  await wait(app)
  const first = only(app)
  const launched = app.store.outbox()
  const { seq } = app.store.cursor()
  const asked = swap("s1", first)
  const replies = await Promise.all(Array.from({ length: 4 }, () => app.frame.submit(asked)))
  // Four copies of one request are one journal entry with one answer, and that answer holds no words and no ticket.
  for (const reply of replies) expect(reply).toEqual({ t: "accepted", req: "s1", run: first.id, seq: seq + 1 })
  expect(app.store.cursor().seq).toBe(seq + 1)
  const second = only(app)
  expect(second).toEqual({
    ...first, rev: first.rev + 1, at: expect.any(Number), queued: { id: expect.any(String), text: INSTEAD, held: false }
  })
  expect(second.queued?.id).not.toBe(first.queued?.id)
  expect(app.store.outbox()).toEqual(launched)

  // The first ticket names nothing any more, and a plain message still does not push this one out.
  const waiting = state(app)
  const late: Array<[refusal: string, frame: SubmitFrame]> = [
    ["stale_subject", swap("x1", first, "Something else")],
    ["stale_subject", remove("x2", first)],
    ["queue_pending", later("x3", second, "Something else")]
  ]
  for (const [refusal, frame] of late) {
    for (const client of [app.person, app.frame]) {
      expect([frame.tag, code(await client.submit(frame))]).toEqual([frame.tag, refusal])
    }
  }
  expect(state(app)).toEqual(waiting)

  await finish(app, A)
  const two = `${ONE}${TURN}${INSTEAD}`
  expect(only(app)).toMatchObject({
    revision: 2, phase: "starting", text: two, seed: A.digest, branch: taskBranch(first.id, 2, two)
  })
  expect(Object.hasOwn(only(app), "queued")).toBe(false)
  expect(attempts(app)).toMatchObject([{ revision: 1, text: ONE, seed: null }, { revision: 2, text: two, seed: A.digest }])
  const before = state(app)
  expect(JSON.stringify(before)).not.toContain(NEXT)
  app.store.close()

  // Suppose that the answer was lost. The repeat still gets it, long after the message has gone out, and does nothing.
  const again = await open(base)
  expect(await again.frame.submit(asked)).toEqual(replies[0]!)
  const others = [
    swap("s1", first, "Something else"), swap("s1", first, INSTEAD, { ticket: "another" }), later("s1", first, INSTEAD)
  ]
  for (const frame of others) expect(code(await again.frame.submit(frame))).toBe("identity_conflict")
  expect(code(await again.frame.submit(swap("s2", first)))).toBe("stale_subject")
  expect(state(again)).toEqual(before)
  expect([...app.faults, ...again.faults]).toEqual([])
})

test("a replacement that is damaged, too long or meant for something else keeps the message", async () => {
  const app = await begin(ONE, await open(scratch(), { resolve }))
  const room = LIMITS.textBytes - Buffer.byteLength(ONE + TURN)
  // This one fills the request. Its size must not count against the words that take its place.
  await wait(app, "b".repeat(room))
  const task = only(app)
  const before = state(app)
  const texts = [
    "", " \n\t", "\ud800", "a".repeat(room + 1), "\u00e9".repeat(Math.floor(room / 2) + 1),
    `Look at [Source src/slug.ts:1 · orchard@${BASE}]`, "Look at [Source src/other.ts"
  ]
  const cases: Array<[refusal: string, frame: SubmitFrame]> = [
    ...texts.map((text): [string, SubmitFrame] => ["invalid_payload", swap("x", task, text)]),
    ["invalid_payload", submit("x", "replace_queued", { text: INSTEAD, route: "opus" }, task)],
    ["invalid_payload", submit("x", "replace_queued", { text: INSTEAD, ticket: task.queued?.id ?? "" }, task)],
    ["invalid_payload", swap("x", task, INSTEAD, { ticket: "" })],
    ["invalid_payload", swap("x", task, INSTEAD, { ticket: null })],
    ["invalid_payload", swap("x", task, INSTEAD, { held: false })],
    ["plan_mismatch", swap("x", task, INSTEAD, { route: "astra" })],
    ["stale_subject", swap("x", task, INSTEAD, { ticket: "another" })],
    ["stale_subject", swap("x", { ...task, revision: 2 })],
    ["not_found", swap("x", { ...task, id: "missing" })]
  ]
  for (const [refusal, frame] of cases) {
    for (const client of [app.person, app.frame]) {
      const reply = await client.submit(frame)
      expect([frame, code(reply)]).toEqual([frame, refusal])
      expect(JSON.stringify(reply)).not.toContain(INSTEAD)
    }
  }
  for (const changed of [() => null, planWith(hex("8"))]) {
    app.plans.resolve = changed
    expect(code(await app.person.submit(swap("x", task)))).toBe("plan_mismatch")
  }
  app.plans.resolve = resolve
  expect(state(app)).toEqual(before)
  expect(app.faults).toEqual([])

  // No refusal used up the name of its request. The largest message that fits also goes out whole.
  expect(code(await app.frame.submit(swap("x", task, "a".repeat(room))))).toBe("accepted")
  await finish(app, A)
  expect(only(app)).toMatchObject({ revision: 2, text: `${ONE}${TURN}${"a".repeat(room)}` })
})

test("a message that is held, gone or already out is never replaced or brought back", async () => {
  const discard = async (app: App): Promise<void> => {
    expect(code(await app.person.submit(remove("r1", only(app))))).toBe("accepted")
  }
  const cases: Array<[why: string, held: boolean | undefined, reach: (app: App) => Promise<void>]> = [
    ["removed", undefined, discard],
    ["removed, and another one waits", false, async (app) => {
      await discard(app)
      await wait(app, "And add a page")
    }],
    ["out", undefined, (app) => finish(app, A)],
    ["out, and another one waits", false, async (app) => {
      await finish(app, A)
      await wait(app, "And add a page")
    }],
    ["held by a stop", true, stop],
    ["held by a failure", true, (app) => settle(app, live(app), "ended")],
    ["held by an unknown end", true, (app) => settle(app, live(app), "unknown")],
    ["held by a failed check", true, (app) => finish(app, A, "failed")],
    ["held by a limited check", true, (app) => finish(app, A, "consistent")],
    ["held by another plan that is gone again", true, async (app) => {
      app.plans.resolve = planWith(hex("8"))
      await finish(app, A)
      app.plans.resolve = resolve
    }]
  ]
  for (const [why, held, reach] of cases) {
    const app = await begin(ONE, await open(scratch(), { resolve }))
    await wait(app)
    const seen = only(app)
    await reach(app)
    expect([why, only(app).queued?.held]).toEqual([why, held])
    const before = state(app)
    // An old screen names the old revision, and a client that looked again names the current one.
    for (const revision of new Set([seen.revision, only(app).revision])) {
      for (const client of [app.person, app.frame]) {
        expect([why, code(await client.submit(swap("x", { ...seen, revision })))]).toEqual([why, "stale_subject"])
      }
    }
    expect(state(app)).toEqual(before)
  }
})

test("a message that only an earlier run keeps back is not replaced and still goes out once", async () => {
  const app = await begin()
  const old = live(app)
  expect(code(await app.person.submit(say("r2", only(app), "Per tenant")))).toBe("accepted")
  await wait(app)
  // While this revision still runs, the earlier run is no obstacle.
  expect(code(await app.person.submit(swap("s1", only(app))))).toBe("accepted")
  await finish(app, A)
  expect(only(app)).toMatchObject({ revision: 2, phase: "review", queued: { text: INSTEAD, held: false } })
  const before = state(app)
  expect(code(await app.person.submit(swap("s2", only(app), "Too late")))).toBe("nothing_running")
  expect(state(app)).toEqual(before)

  await settle(app, old, "ended")
  expect(only(app)).toMatchObject({ revision: 3, text: `${ONE}${TURN}Per tenant${TURN}${INSTEAD}` })
  expect(attempts(app)).toHaveLength(3)
})

test("a replacement and whatever meets it have one winner, and never both messages or neither", async () => {
  const OTHER = "Something else"
  for (const rival of ["result", "removal", "stop", "replacement"] as const) {
    for (const isFirst of [true, false]) {
      const app = await begin()
      await wait(app)
      await seal(app, A)
      await prove(app, "unit")
      const task = only(app)
      const mine = () => app.frame.submit(swap("s1", task))
      const theirs = (): Promise<Reply | Outcome> => {
        switch (rival) {
          case "result": return app.workers.fromHost("last", resultOf(app, "lint"))
          case "removal": return app.person.submit(remove("r1", task))
          case "stop": return app.person.submit(submit("stop", "stop", {}, task))
          case "replacement": return app.person.submit(swap("s1", task, OTHER))
        }
      }
      // Both are on their way before either is answered.
      const early = isFirst ? mine() : null
      const their = theirs()
      const [given, answer] = (await Promise.all([early ?? mine(), their])).map(code)

      const isMine = given === "accepted"
      if (!isMine) expect([rival, given]).toEqual([rival, "stale_subject"])
      const words = isMine ? INSTEAD : rival === "replacement" ? OTHER : NEXT
      const once = isMine ? "stale_subject" : "accepted"
      // The answer to the rival, the revision, the request and what still waits.
      const wanted: Record<typeof rival, unknown[]> = {
        result: ["accepted", 2, `${ONE}${TURN}${words}`, null],
        removal: [once, 1, ONE, isMine ? [words, false] : null],
        stop: ["accepted", 1, ONE, [words, true]],
        replacement: [once, 1, ONE, [words, false]]
      }
      const { queued, revision, text } = only(app)
      const found: unknown[] = [answer, revision, text, queued === undefined ? null : [queued.text, queued.held]]
      expect([rival, isFirst, ...found]).toEqual([rival, isFirst, ...wanted[rival]])
      expect(attempts(app)).toHaveLength(revision)
      expect(app.faults).toEqual([])
    }
  }
})

test("a replacement that cannot be recorded keeps the message, and its repeat replaces it once", async () => {
  const app = await begin()
  await wait(app)
  const before = state(app)
  const asked = swap("s1", only(app))
  // The task is written after the request and its reply, so all three have to be undone.
  app.store.db.run("CREATE TEMP TRIGGER broken BEFORE UPDATE ON studio_row BEGIN SELECT RAISE(ABORT, 'injected'); END")
  expect(code(await app.frame.submit(asked))).toBe("unavailable")
  expect(state(app)).toEqual(before)
  expect(app.faults).toEqual(["task/replace_queued store_failed"])
  app.store.db.run("DROP TRIGGER broken")

  const done = await app.frame.submit(asked)
  expect(code(done)).toBe("accepted")
  const after = state(app)
  expect(only(app).queued).toMatchObject({ text: INSTEAD, held: false })
  expect(await app.frame.submit(asked)).toEqual(done)
  expect(state(app)).toEqual(after)
  await finish(app, A)
  expect(attempts(app)).toMatchObject([{ text: ONE }, { text: `${ONE}${TURN}${INSTEAD}` }])
})

test("anything but a clean end holds the message, and nothing sends it later", async () => {
  const cases: Array<[why: string, phase: Phase, reach: (app: App) => Promise<void>]> = [
    ["a stop", "stopping", stop],
    ["an attempt without a change", "failed", (app) => settle(app, live(app), "ended")],
    ["an attempt with an unknown end", "unknown", (app) => settle(app, live(app), "unknown")],
    ["a failed check", "review", (app) => finish(app, A, "failed")],
    ["a limited check", "review", (app) => finish(app, A, "consistent")],
    ["a check without a result", "review", async (app) => {
      await seal(app, A)
      await settle(app, live(app, "unit"), "ended")
      await prove(app, "lint")
    }],
    ["a check with an unknown end", "unknown", async (app) => {
      await seal(app, A)
      await settle(app, live(app, "unit"), "unknown")
      await prove(app, "lint")
    }],
    ["a base that is no longer offered", "review", async (app) => {
      app.plans.resolve = () => null
      await finish(app, A)
    }],
    ["another definition of a check", "review", async (app) => {
      app.plans.resolve = planWith(hex("8"))
      await finish(app, A)
    }]
  ]
  for (const [why, phase, reach] of cases) {
    const base = scratch()
    const app = await begin(ONE, await open(base, { resolve }))
    await wait(app)
    const held = { ...only(app).queued, held: true }
    await reach(app)
    expect([why, only(app).phase, only(app).queued]).toEqual([why, phase, held as TaskRow["queued"]])
    const before = state(app)
    app.store.close()

    // A new host, the old plan and the end of everything that was still open change nothing about it.
    const again = await open(base)
    expect(state(again)).toEqual(before)
    for (const run of again.workers.runs()) await settle(again, run, "ended")
    expect([why, only(again).revision, only(again).queued]).toEqual([why, 1, held as TaskRow["queued"]])
    expect(attempts(again)).toHaveLength(1)

    // The person decides. They remove it first and then say what they want now.
    expect(code(await again.person.submit(say("early", only(again), "More")))).toBe("queue_pending")
    expect(code(await again.person.submit(remove("remove", only(again))))).toBe("accepted")
    const revise = submit("revise", "revise", { text: "Only the title", route: "opus" }, only(again))
    expect(code(await again.person.submit(revise))).toBe("accepted")
    expect(only(again)).toMatchObject({ revision: 2, phase: "starting", text: "Only the title" })
    expect(attempts(again)).toHaveLength(2)
  }
})

test("a held message keeps a finished change from getting a branch until it is removed", async () => {
  const app = await begin()
  await wait(app)
  await finish(app, A, "consistent")
  const task = only(app)
  expect(task).toMatchObject({ phase: "review", blocked: "queue_pending", evidence: { label: "consistent" }, queued: { held: true } })
  const proposal = (req: string) => submit(req, "propose", { candidate: A.digest, branch: AUTO_BRANCH }, task)
  expect(code(await app.person.submit(proposal("p1")))).toBe("queue_pending")
  expect(code(await app.person.submit(remove("r1", task)))).toBe("accepted")
  expect(only(app).blocked).toBeNull()
  expect(code(await app.person.submit(proposal("p2")))).toBe("accepted")
})

test("an earlier run that has not ended delays the message, and an unknown end of it holds the message", async () => {
  for (const outcome of ["ended", "unknown"] as const) {
    const app = await begin()
    const old = live(app)
    expect(code(await app.person.submit(say("r2", only(app), "Per tenant")))).toBe("accepted")
    await wait(app)
    await finish(app, A)
    expect(only(app)).toMatchObject({ revision: 2, phase: "review", blocked: "busy", queued: { text: NEXT, held: false } })
    expect(attempts(app)).toHaveLength(2)

    await settle(app, old, outcome)
    if (outcome === "ended") {
      expect(only(app)).toMatchObject({ revision: 3, phase: "starting", text: `${ONE}${TURN}Per tenant${TURN}${NEXT}`, seed: A.digest })
      expect(attempts(app)).toHaveLength(3)
      continue
    }
    await settle(app, old, "ended")
    expect(only(app)).toMatchObject({ revision: 2, phase: "review", queued: { text: NEXT, held: true } })
    expect(attempts(app)).toHaveLength(2)
  }
})

test("a result is recorded even when the next attempt cannot be, and the message is then held", async () => {
  const base = scratch()
  const app = await begin(ONE, await open(base))
  await wait(app)
  await seal(app, A)
  await prove(app, "unit")
  // Stands in for a full outbox. Only the attempt needs a new launch and the result does not.
  app.store.db.run(
    "CREATE TEMP TRIGGER broken BEFORE INSERT ON studio_outbox BEGIN SELECT RAISE(ABORT, 'injected'); END")
  const result = resultOf(app, "lint")
  const done = await app.workers.fromHost("last", result)
  expect(code(done)).toBe("accepted")
  expect(only(app)).toMatchObject({
    revision: 1, phase: "review", runs: [], candidate: { digest: A.digest }, evidence: { label: "verified" },
    queued: { text: NEXT, held: true }
  })
  expect(app.faults).toEqual(["task/report store_failed"])
  app.store.db.run("DROP TRIGGER broken")

  // A host that died before it could release the finished launch reports the same result again.
  const before = state(app)
  expect(await app.workers.fromHost("last", result)).toEqual(done)
  app.store.close()
  const again = await open(base)
  expect(await again.workers.fromHost("last", result)).toEqual(done)
  expect(state(again)).toEqual(before)
  expect(attempts(again)).toHaveLength(1)
})

test("a message is taken only while work that can still end cleanly is running", async () => {
  const cases: Array<[phase: Phase, refusal: string, reach: (app: App) => Promise<void>]> = [
    // The work was ready before the message came. It must not turn into an immediate correction.
    ["review", "nothing_running", (app) => finish(app, A)],
    ["deciding", "nothing_running", propose],
    ["applying", "busy", async (app) => {
      await propose(app)
      await press(app)
    }],
    ["applied", "nothing_running", async (app) => {
      await propose(app)
      await press(app)
      const { id: run, task } = app.workers.runs()[0] ?? live(app)
      expect(code(await app.workers.fromHost("applied", { t: "applied", task, run, commit: hex("f", 40) }))).toBe("accepted")
    }],
    ["stopping", "stopped", stop],
    ["stopped", "stopped", async (app) => {
      const run = live(app)
      await stop(app)
      await settle(app, run, "ended")
    }],
    ["failed", "nothing_running", (app) => settle(app, live(app), "ended")],
    ["unknown", "outcome_unknown", (app) => settle(app, live(app), "unknown")],
    ["checking", "proof_failed", async (app) => {
      await seal(app, A)
      await prove(app, "unit", "failed")
    }],
    ["checking", "proof_missing", async (app) => {
      await seal(app, A)
      await prove(app, "unit", "consistent")
    }],
    ["checking", "proof_missing", async (app) => {
      await seal(app, A)
      await settle(app, live(app, "unit"), "ended")
    }],
    ["starting", "plan_mismatch", async (app) => {
      app.plans.resolve = () => null
    }],
    ["starting", "plan_mismatch", async (app) => {
      app.plans.resolve = planWith(hex("8"))
    }]
  ]
  for (const [phase, refusal, reach] of cases) {
    const app = await begin(ONE, await open(scratch(), { resolve }))
    await reach(app)
    expect(only(app).phase).toBe(phase)
    const before = state(app)
    for (const client of [app.person, app.frame]) {
      expect([phase, code(await client.submit(later("x", only(app))))]).toEqual([phase, refusal])
    }
    expect(state(app)).toEqual(before)
  }
})

test("a message is judged with the request that it will join", async () => {
  const app = await begin()
  const task = only(app)
  const before = state(app)
  const room = LIMITS.textBytes - Buffer.byteLength(ONE + TURN)
  const cases: Array<[refusal: string, frame: SubmitFrame]> = [
    ...["", " \n\t", "\ud800", "a".repeat(room + 1), "\u00e9".repeat(Math.floor(room / 2) + 1)]
      .map((text): [string, SubmitFrame] => ["invalid_payload", later("x", task, text)]),
    ["invalid_payload", submit("x", "queue", { text: NEXT }, task)],
    ["invalid_payload", later("x", task, NEXT, { ticket: "q1" })],
    ["invalid_payload", submit("x", "unqueue", { ticket: "" }, task)],
    ["invalid_payload", submit("x", "unqueue", { ticket: "q1", text: NEXT }, task)],
    ["plan_mismatch", later("x", task, NEXT, { route: "astra" })],
    ["stale_subject", later("x", { ...task, revision: 2 })],
    ["stale_subject", submit("x", "unqueue", { ticket: "q1" }, task)],
    ["not_found", later("x", { ...task, id: "missing" })]
  ]
  for (const [refusal, frame] of cases) {
    for (const client of [app.person, app.frame]) expect([frame, code(await client.submit(frame))]).toEqual([frame, refusal])
  }
  expect(state(app)).toEqual(before)

  // The largest message that fits also goes out whole.
  await wait(app, "a".repeat(room))
  await finish(app, A)
  expect(only(app).revision).toBe(2)
  expect(Buffer.byteLength(only(app).text)).toBe(LIMITS.textBytes)
})

test("a waiting message never changes which source the model receives", async () => {
  const slug = `[Source src/slug.ts:1 · orchard@${BASE}]`
  const cases: Array<[request: string, message: string]> = [
    [ONE, `Look at ${slug}`],
    [`${ONE} ${slug}`, `Look at ${slug}`],
    [`${ONE} ${slug}`, "Look at [Source src/other.ts"],
    // Harmless alone, these two would open a reference once they are joined.
    ["Rename the heading [Source", "More"]
  ]
  for (const [request, message] of cases) {
    const app = await begin(request)
    const before = state(app)
    for (const client of [app.person, app.frame]) {
      expect([message, code(await client.submit(later("x", only(app), message)))]).toEqual([message, "invalid_payload"])
    }
    expect(state(app)).toEqual(before)
  }
  const app = await begin(`${ONE} ${slug}`)
  await wait(app, "As in src/other.ts:1, also per tenant")
  await finish(app, A)
  expect(only(app)).toMatchObject({ revision: 2, text: `${ONE} ${slug}${TURN}As in src/other.ts:1, also per tenant` })
})

test("no answer to an agent holds the words of a waiting message", async () => {
  const app = await begin()
  await wait(app)
  const scope = { repo: "orchard", base: BASE, route: "opus" }
  const attachment = openAttachment({
    grant: { id: "grant-1", caller: FRAME.actor, ...scope, may: ["text", "followup", "stop"], expiresAt: Date.now() + 60_000 },
    client: app.frame, tasks: scopedTasks(() => app.clients.tasks(), scope), signal: new AbortController().signal
  })
  const send = (message: object): Promise<string | null> => attachment.handle(JSON.stringify({ jsonrpc: "2.0", ...message }))
  await send({
    id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  })
  await send({ method: "notifications/initialized" })
  const task = `${only(app).id}@1`
  const answers = [
    await send({ id: 2, method: "tools/call", params: { name: "task__status", arguments: { task } } }),
    await send({ id: 3, method: "tools/call", params: { name: "task__text", arguments: { task } } }),
    await send({ id: 4, method: "tools/call", params: { name: "task__followup", arguments: { key: "follow-0001", task, text: "More" } } })
  ].map(String)
  expect(answers[0]).toContain(task)
  expect(answers[1]).toContain(ONE)
  expect(answers[2]).toContain("queue_pending")
  for (const answer of answers) expect(answer).not.toContain(NEXT)
})

// Whole hosts

const REQUEST = "append src/slug.ts export const one = 1"
const ADDITION = "append src/slug.ts export const two = 2"
const JOINED = `${REQUEST}${TURN}${ADDITION}`
const waitFor = (req: string, task: string) =>
  ({ t: "submit", req, tag: "task.queue", payload: { text: ADDITION, route: "builder" }, expect: { task, revision: 1 } })
const requestAt = (task: string, revision: number) =>
  ({ t: "read", query: "task.request", args: { task, revision }, limit: 1 })

test("a real host does the next step by itself after everyone has left, and only once", async () => {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const models = new Map<string, Scripted>()
  const start = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html>"]]),
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "builder" ? build : judge)
        models.set(route.id, known)
        return known
      }
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  const studio = await start()
  const page = await Peer.web(studio.url, studio.tokens.web)
  expect(page.welcome).toMatchObject({ capabilities: expect.arrayContaining([{ id: QUEUE_CAPABILITY, state: "proven" }]) })
  const builder = models.get("builder")
  if (builder === undefined) throw new Error("expected a builder")
  const gate = Promise.withResolvers<void>()
  builder.reply = async (prompt) => {
    if (builder.prompts.length === 1) await gate.promise
    return build(prompt)
  }

  const id = await page.start(REQUEST, base)
  await page.until(() => builder.prompts.length === 1)
  const asked = waitFor("wait-1", id)
  const accepted = await page.ask(asked)
  expect(accepted).toMatchObject({ t: "accepted", run: id })
  await page.until(() => page.task(id).queued !== undefined)
  expect(page.task(id)).toMatchObject({ revision: 1, text: REQUEST, queued: { text: ADDITION, held: false } })
  // It is no request yet, so the history does not know it.
  expect(await page.ask(requestAt(id, 2))).toMatchObject({ t: "refused", code: "not_found" })

  // The window that asked is gone when the model answers.
  page.close()
  gate.resolve()
  await studio.idle()
  const other = await Peer.web(studio.url, studio.tokens.web, "web-2")
  const task = other.task(id)
  expect(task).toMatchObject({
    revision: 2, phase: "review", text: JOINED, seed: expect.any(String), blocked: null, evidence: { label: "verified" }
  })
  expect(Object.hasOwn(task, "queued")).toBe(false)
  expect(builder.prompts).toHaveLength(2)
  expect(builder.prompts.map((prompt) => prompt.includes(ADDITION))).toEqual([false, true])
  expect(builder.prompts[1]).toContain("\nEARLIER CHANGE\n")
  expect(git(project, "cat-file", "blob", `${task.candidate?.tree}:src/slug.ts`))
    .toBe(`${SLUG}export const one = 1\nexport const two = 2`)
  expect(git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")
  expect(await other.ask(requestAt(id, 2))).toMatchObject({ t: "rows", rows: [{ row: { revision: 2, text: JOINED } }] })
  await studio.close()

  const again = await start()
  const back = await Peer.web(again.url, again.tokens.web)
  expect(await back.ask(asked)).toEqual(accepted)
  await again.idle()
  expect(back.task(id)).toEqual(task)
  expect(builder.prompts).toHaveLength(2)
  const log = readFileSync(join(home, "logs/host.jsonl"), "utf8")
  expect(log).toContain("command.task.queue")
  expect(log).not.toContain("export const")
})

test("a message that waited in a host that was killed is held and never sent", async () => {
  const { base, home, project, prompts, remove: clear } = makePlace()
  cleanups.push(clear)
  const isReady = (peer: Peer): Promise<void> =>
    peer.until(() => peer.row("route", "builder")?.ready === true && peer.row("repo", "orchard")?.ready === true)
  const early = await launch(home, project, 60_000)
  cleanups.push(early.kill)
  const page = await Peer.native(early.socket, early.tokens.native)
  await isReady(page)
  const id = await page.start(REQUEST, base)
  await page.until(() => prompts().length === 1)
  const asked = waitFor("wait-1", id)
  const accepted = await page.ask(asked)
  expect(accepted).toMatchObject({ t: "accepted", run: id })
  await early.kill()

  const next = await launch(home, project, 0)
  cleanups.push(next.kill)
  const back = await Peer.native(next.socket, next.tokens.native)
  await back.until(() => back.task(id).phase === "failed")
  const { queued } = back.task(id)
  expect(queued).toEqual({ id: expect.any(String), text: ADDITION, held: true })
  // The reply may have been lost with the host. Asking again returns it and sends nothing.
  expect(await back.ask(asked)).toEqual(accepted)
  await Bun.sleep(300)
  expect(prompts()).toEqual(["builder"])

  await isReady(back)
  const at = { task: id, revision: 1 }
  const now = { t: "submit", tag: "task.followup", payload: { text: ADDITION, route: "builder" }, expect: at }
  expect(await back.ask(now)).toMatchObject({ t: "refused", code: "queue_pending" })
  const removal = { t: "submit", tag: "task.unqueue", payload: { ticket: queued?.id ?? "" }, expect: at }
  expect(await back.ask(removal)).toMatchObject({ t: "accepted", run: id })
  expect(await back.ask(now)).toMatchObject({ t: "accepted", run: id })
  await back.until(() => back.task(id).revision === 2 && back.task(id).phase === "review")
  expect(back.task(id).text).toBe(JOINED)
  expect(prompts()).toEqual(["builder", "builder", "second"])
})
