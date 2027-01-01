/**
 * A workspace whose work ends only when a test says so, and the rules of a waiting message written a second
 * time. The store, the flow engine and every command are the real ones. Nothing here ships.
 */
import { Principal } from "@smthrs/app-core"
import { createHash, randomUUID } from "node:crypto"
import { connect } from "node:net"
import { join } from "node:path"
import { AUTO_BRANCH, type PlanRequest } from "../../src/catalog.ts"
import type { Candidate, Launch, Plan, TaskRow } from "../../src/domain.ts"
import type { TerminalReport } from "../../src/flows.ts"
import { StateStore } from "../../src/store.ts"
import type { JsonObject, Row, Subject } from "../../src/wire.ts"
import { openWorkspace } from "../../src/workspace.ts"

/** The exact text between two turns, as in protocol/FOLLOWUP.md. */
export const TURN = "\n\nFollow-up:\n"
export const BASE = "0123456789abcdef0123456789abcdef01234567"
const COMMIT = "89abcdef0123456789abcdef0123456789abcdef"
const OWNER = "owner"
const PERSON = { session: "person-secret", actor: "person-1" }
const FRAME = { session: "frame-secret", plugin: "helper", actor: "helper" }

const hash = (text: string): string => createHash("sha256").update(text).digest("hex")

/** The change that the attempt of this revision always seals. */
export const sealOf = (revision: number): Candidate => ({
  digest: hash(`change ${revision}`), tree: hash(`tree ${revision}`).slice(0, 40),
  diff: hash(`diff ${revision}`), files: hash(`files ${revision}`)
})

type Requirement = Plan["requirements"][number]
export const UNIT: Requirement = { kind: "check", id: "unit", spec: hash("unit") }
export const SECOND: Requirement = {
  kind: "review", id: "second", spec: hash("second"), route: { id: "second", provider: "openai" }
}
export const planOf = ({ base, repo, route }: PlanRequest, ...requirements: Requirement[]): Plan =>
  ({ repo, base, route: { id: route, provider: "anthropic" }, requirements })

/** What the host offers at this moment. A test may replace the plan at any time. */
export interface Offer {
  plan: (request: PlanRequest) => Plan | null
}
export const usual = (): Offer => ({ plan: (request) => planOf(request, UNIT, SECOND) })

const route = (id: string, role: string): Row => ({
  table: "route", id, rev: 1,
  row: {
    id, name: id, provider: "anthropic", model: id, effort: "high", account: "Work", payer: "Plan",
    destination: "Anthropic", role, ready: true, reason: null
  }
})
const ROWS: readonly Row[] = [
  {
    table: "repo", id: "orchard", rev: 1,
    row: {
      id: "orchard", name: "Orchard", base: BASE, branch: "main", excluded: 0, where: "This Mac", ready: true, reason: null
    }
  },
  // Two routes are approved, so a refused route is refused although the host could serve it.
  route("opus", "build"), route("astra", "build"), route("second", "review")
]

export interface Queued {
  readonly id: string
  readonly text: string
  readonly held: boolean
}
/** Undefined only when the row has no such field at all. */
export function queuedOf(row: object): Queued | undefined {
  return Object.hasOwn(row, "queued") ? (row as { readonly queued: Queued }).queued : undefined
}

export interface Command {
  readonly req: string
  readonly tag: string
  readonly payload: JsonObject
  readonly expect?: Subject
}
export type Answer =
  | { readonly ok: true; readonly run: string; readonly seq: number }
  | { readonly ok: false; readonly code: string }
interface Seen {
  readonly id: string
  readonly revision: number
}

export const command = (name: string, payload: JsonObject, seen?: Seen): Command => ({
  req: randomUUID(), tag: `task.${name}`, payload,
  ...(seen === undefined ? {} : { expect: { task: seen.id, revision: seen.revision } })
})
export const start = (text: string): Command =>
  command("start", { text, repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH })
export const queue = (seen: Seen, text: string, by = "opus"): Command => command("queue", { text, route: by }, seen)
export const unqueue = (seen: Seen, ticket: string): Command => command("unqueue", { ticket }, seen)
export const followup = (seen: Seen, text: string): Command => command("followup", { text, route: "opus" }, seen)
export const revise = (seen: Seen, text: string): Command => command("revise", { text, route: "opus" }, seen)
export const stop = (seen: Seen): Command => command("stop", {}, seen)
/** Both name the change that the revision seals, also when it has none yet. */
export const recheck = (seen: Seen): Command => command("recheck", { candidate: sealOf(seen.revision).digest }, seen)
export const propose = (seen: Seen): Command =>
  command("propose", { candidate: sealOf(seen.revision).digest, branch: AUTO_BRANCH }, seen)

/** Waits for something that the host does by itself. */
export async function until(holds: () => boolean, what: string): Promise<void> {
  for (const end = performance.now() + 15_000; !holds();) {
    if (performance.now() > end) throw new Error(`waited too long for ${what}`)
    await Bun.sleep(1)
  }
}

/** A lost job throws, so nobody can tell what happened. An ended one proves that nothing will come. */
export type Ending = "passed" | "consistent" | "failed" | "ended" | "lost"

export interface Job {
  readonly launch: Launch
  readonly signal: AbortSignal
  readonly acknowledge: () => Promise<unknown>
  readonly end: (ending: Ending) => void
}

/** Opens a host on `base` without starting it. Opening the same folder again is a restart. `name` names its journal. */
export async function openDesk(base: string, offer: Offer = usual(), concurrency = 16, name = "orchard") {
  const directory = join(base, "state")
  const store = StateStore.open({ directory, outside: [], workspace: name, owner: OWNER })
  const jobs = new Map<string, Job>()
  const launched: Launch[] = []
  const faults: string[] = []
  let isClosing = false

  const sessions: Record<string, Principal.Grant> = {
    [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] },
    [FRAME.session]: { kind: "gui", door: "frame", plugin: FRAME.plugin, subject: OWNER, session: "frame", capabilities: [] }
  }
  const workspace = await openWorkspace({
    store, directory, person: PERSON, rows: ROWS, concurrency, readBlob: () => null,
    credentials: Principal.make({ verify: Principal.sessions(sessions, { [FRAME.plugin]: [] }) }),
    resolve: (request) => offer.plan(request),
    onFault: (where, code) => faults.push(`${where}/${code}`),
    // A stop never ends a job here, because a real client can also answer too late.
    enact: (launch, signal, accept, channel) => new Promise<TerminalReport>((resolve, reject) => {
      const { run, task } = launch
      const lose = (): void => reject(new Error("no answer"))
      if (isClosing) return lose()
      launched.push(launch)
      jobs.set(run, {
        launch, signal,
        acknowledge: async () => channel?.acknowledge(),
        end: (ending) => {
          jobs.delete(run)
          if (ending === "lost") return lose()
          if (ending === "ended") return resolve({ t: "settled", task, run, outcome: "ended", code: "worker_failed" })
          switch (launch.flow) {
            case "attempt":
              return resolve({ t: "candidate", task, revision: launch.revision, run, candidate: sealOf(launch.revision) })
            case "apply":
              accept(COMMIT)
              return resolve({ t: "applied", task, run, commit: COMMIT })
            default:
              return resolve({ t: "proved", task, run, candidate: launch.candidate, verdict: ending, log: hash("log") })
          }
        }
      })
    })
  })

  const tasks = (): TaskRow[] => workspace.service.view().rows
    .filter(({ table }) => table === "task").map(({ row }) => row as unknown as TaskRow)
  const task = (id: string): TaskRow => {
    const found = tasks().find((row) => row.id === id)
    if (found === undefined) throw new Error("the task is not listed")
    return found
  }

  /** The current job of a task, named by its requirement or else by its flow. Older ones that still run do not count. */
  const current = (id: string, name: string): Job | undefined => {
    const run = task(id).runs.find(({ flow, ref, withdrawn }) => !withdrawn && (flow === name || ref === name))
    return run === undefined ? undefined : jobs.get(run.id)
  }
  const job = async (id: string, name: string): Promise<Job> => {
    await until(() => current(id, name) !== undefined, `${name} to start`)
    const found = current(id, name)
    if (found === undefined) throw new Error(`${name} did not stay`)
    return found
  }

  /** Ends the job of one run and waits until the task says so. */
  const finish = async (run: string, ending: Ending): Promise<void> => {
    const found = jobs.get(run)
    if (found === undefined) throw new Error("this run has no job")
    found.end(ending)
    await until(() => {
      const status = task(found.launch.task).runs.find(({ id }) => id === run)?.status
      return status === undefined || status === "unknown"
    }, "the end of a run")
  }
  const end = async (id: string, name: string, ending: Ending): Promise<void> =>
    finish((await job(id, name)).launch.run, ending)
  /** Takes the current attempt to its sealed change. */
  const seal = async (id: string): Promise<void> => {
    const { acknowledge, launch } = await job(id, "attempt")
    await acknowledge()
    await finish(launch.run, "passed")
  }

  return {
    directory, faults, finish, end, job, jobs, launched, seal, store, task, workspace,
    /** Seals the change and passes both of its proofs. */
    complete: async (id: string): Promise<void> => {
      await seal(id)
      await end(id, "unit", "passed")
      await end(id, "second", "passed")
    },
    /** Resolves when only the test can move anything. */
    rest: (): Promise<void> => until(() => tasks().every(({ runs }) =>
      runs.every(({ id, status }) => status === "unknown" || jobs.has(id))), "the host to come to rest"),
    /** Says that nothing is left of a run whose end nobody could tell. */
    reconcile: async (id: string, run: string): Promise<void> => {
      await until(() => workspace.unresolved().some((item) => item.run === run && item.reconcilable), "an unknown run")
      workspace.reconcile(run, { commit: null, evidence: "no-process-left" })
      await until(() => !task(id).runs.some((item) => item.id === run), "a reconciled run")
    },
    person: (sent: Command): Promise<Answer> =>
      Promise.resolve(workspace.service.submit({ via: "web", client: "window", ...sent })),
    frame: async (sent: Command): Promise<Answer> => {
      const reply = await workspace.frame(FRAME, "window").submit({ t: "submit", ...sent })
      return reply.t === "accepted" ? { ok: true, run: reply.run, seq: reply.seq } : { ok: false, code: reply.code }
    },
    /** Every attempt of a task that reached a model here, oldest first. */
    attempts: (id: string): Launch[] => launched.filter((launch) => launch.flow === "attempt" && launch.task === id),
    /** The newest entry of the journal. Every accepted command or report adds exactly one. */
    seq: (): number => store.cursor().seq,
    /** The journal entry that asked for a run. The store keeps it for good. */
    askedAt: (run: string): number | undefined => store.db.query<{ seq: number }, [string]>(
      "SELECT seq FROM studio_launch WHERE id = ?").get(run)?.seq,
    /** Quits the way the product does, which cuts off whatever still runs. */
    shut: async (): Promise<boolean> => {
      isClosing = true
      const closed = workspace.close()
      for (const open of [...jobs.values()]) open.end("lost")
      const isClean = await closed
      if (isClean) store.close()
      return isClean
    }
  }
}
export type Desk = Awaited<ReturnType<typeof openDesk>>

// The rules once more, from the contract and without a look at the product. Where the contract leaves a choice,
// both answers are allowed here and a comment says so.

export type Verdict = "passed" | "consistent" | "failed"
interface ModelProof {
  readonly verdict: Verdict | null
  readonly failures: number
}
interface ModelRun {
  /** What it does and for which revision, such as "unit 2". Two runs that have not ended never share a name. */
  readonly name: string
  readonly status: "requested" | "acknowledged" | "unknown"
  readonly withdrawn: boolean
}
export interface Model {
  readonly revision: number
  readonly text: string
  readonly seed: string | null
  readonly candidate: string | null
  readonly updated: number
  readonly proofs: Readonly<Record<string, ModelProof>>
  readonly runs: readonly ModelRun[]
  readonly isStopped: boolean
  readonly hasProblem: boolean
  readonly isDeciding: boolean
  readonly queued: { readonly text: string; readonly held: boolean } | null
}

export const nameOf = ({ flow, ref, revision }: TaskRow["runs"][number]): string => `${ref ?? flow} ${revision}`
const byName = (runs: readonly ModelRun[]): ModelRun[] => [...runs].sort((left, right) => (left.name < right.name ? -1 : 1))

export const begun = (text: string): Model => ({
  revision: 1, text, seed: null, candidate: null, updated: 0, proofs: {},
  runs: [{ name: "attempt 1", status: "requested", withdrawn: false }],
  isStopped: false, hasProblem: false, isDeciding: false, queued: null
})

/** Reads a published row as a model state, without anything that only the host can choose. */
export function read(row: TaskRow): Model {
  const queued = queuedOf(row)
  return {
    revision: row.revision, text: row.text, seed: row.seed, candidate: row.candidate?.digest ?? null, updated: row.updated,
    proofs: Object.fromEntries(row.proofs.map(({ failures, id, verdict }) => [id, { failures, verdict }])),
    runs: byName(row.runs.map((run) => ({ name: nameOf(run), status: run.status, withdrawn: run.withdrawn }))),
    isStopped: row.stopRequested, hasProblem: row.problem !== null, isDeciding: row.decision !== null,
    queued: queued === undefined ? null : { text: queued.text, held: queued.held }
  }
}

const isLive = ({ runs }: Model): boolean => runs.some(({ withdrawn }) => !withdrawn)
const isLost = ({ runs }: Model): boolean => runs.some(({ status }) => status === "unknown")
/** A result that is failed, limited or missing. Only a person may build on it. */
const isSpoiled = ({ hasProblem, proofs }: Model): boolean =>
  hasProblem || Object.values(proofs).some(({ verdict }) => verdict === "failed" || verdict === "consistent")
const hasFailedBefore = ({ proofs }: Model): boolean => Object.values(proofs).some(({ failures }) => failures > 0)

const withdraw = (model: Model): Model =>
  ({ ...model, isDeciding: false, runs: model.runs.map((run) => ({ ...run, withdrawn: true })) })
const hold = (model: Model): Model =>
  model.queued === null ? model : { ...model, queued: { ...model.queued, held: true } }
const launch = (model: Model, names: readonly string[]): Model => ({
  ...model, hasProblem: false,
  runs: byName([...model.runs, ...names.map((name): ModelRun =>
    ({ name: `${name} ${model.revision}`, status: "requested", withdrawn: false }))])
})
const advance = (model: Model, text: string): Model => launch({
  ...withdraw(model), revision: model.revision + 1, text, seed: model.candidate ?? model.seed, candidate: null,
  proofs: {}, isStopped: false, queued: null
}, ["attempt"])

/** What may happen to the waiting message in the same step as a report. */
function settle(model: Model, isOffered: boolean): Model[] {
  const { queued } = model
  if (queued === null || queued.held) return [model]
  if (model.isStopped || isLost(model)) return [hold(model)]
  // While other checks still run, a spoiled result may hold the message at once or when they end.
  if (isLive(model)) return isSpoiled(model) ? [model, hold(model)] : [model]
  if (isSpoiled(model) || model.candidate === null) return [hold(model)]
  // Older work has not ended. The message must not start, and the contract does not say whether it is held yet.
  if (model.runs.length > 0) return [model, hold(model)]
  if (!isOffered) return [hold(model)]
  const started = advance(model, `${model.text}${TURN}${queued.text}`)
  // A failure that a recheck cleared may still count.
  return hasFailedBefore(model) ? [started, hold(model)] : [started]
}

export type Said = Ending | "acknowledge" | "reconciled"

/** Every state that the report of one run may lead to. */
export function report(before: Model, name: string, said: Said, isOffered: boolean): Model[] {
  const run = before.runs.find((item) => item.name === name)
  if (run === undefined) return [before]
  const others = before.runs.filter((item) => item !== run)
  const change = (status: ModelRun["status"]): ModelRun[] => byName([...others, { ...run, status }])
  if (said === "acknowledge") {
    if (run.withdrawn || run.status !== "requested") return [before]
    return [{ ...before, updated: before.revision, runs: change("acknowledged") }]
  }
  const hasProblem = run.withdrawn ? before.hasProblem : true
  if (said === "lost") return settle({ ...before, hasProblem, runs: change("unknown") }, isOffered)
  const rest: Model = { ...before, runs: others }
  if (said === "ended" || said === "reconciled") return settle({ ...rest, hasProblem }, isOffered)
  // A result that comes too late only shows that its run has ended.
  if (run.withdrawn) return settle(rest, isOffered)
  const [what = ""] = name.split(" ")
  if (what !== "attempt") {
    const failures = (before.proofs[what]?.failures ?? 0) + (said === "failed" ? 1 : 0)
    return settle({ ...rest, proofs: { ...before.proofs, [what]: { verdict: said, failures } } }, isOffered)
  }
  // Without its acknowledgement nobody knows that the model read this request, so its change is refused.
  if (run.status !== "acknowledged") return settle({ ...rest, hasProblem }, isOffered)
  const fresh: ModelProof = { verdict: null, failures: 0 }
  return settle(launch({
    ...rest, candidate: sealOf(before.revision).digest, proofs: { unit: fresh, second: fresh }
  }, ["unit", "second"]), isOffered)
}

export type Action =
  | { readonly t: "queue" | "followup" | "revise"; readonly text: string }
  | { readonly t: "unqueue"; readonly isRight: boolean }
  | { readonly t: "stop" | "recheck" | "propose" | "deny" }

/** The state after an acceptance and the code of a refusal. Null means that this answer would be wrong. */
export interface Ruling {
  readonly accepted: Model | null
  /** "any" where the contract names no code. */
  readonly refused: string | null
}
const yes = (accepted: Model): Ruling => ({ accepted, refused: null })
const no = (refused: string): Ruling => ({ accepted: null, refused })

/** What the host must answer to a command on the current revision. */
export function decide(model: Model, action: Action, isOffered: boolean): Ruling {
  const { candidate, isDeciding, isStopped, queued, runs } = model
  const open = Object.entries(model.proofs).filter(([, { verdict }]) => verdict === null || verdict === "failed")
  if (action.t === "stop") return runs.length === 0 ? no("nothing_running") : yes(hold({ ...withdraw(model), isStopped: true }))
  if (action.t === "unqueue") return queued !== null && action.isRight ? yes({ ...model, queued: null }) : no("stale_subject")
  if (action.t === "deny") return isDeciding ? yes({ ...model, isDeciding: false }) : no("any")
  if (queued !== null) return no("queue_pending")
  switch (action.t) {
    case "queue": {
      const isClean = !isStopped && !isDeciding && !isLost(model) && !isSpoiled(model) && isOffered
      if (isClean && isLive(model)) {
        const accepted = { ...model, queued: { text: action.text, held: false } }
        return hasFailedBefore(model) ? { accepted, refused: "any" } : yes(accepted)
      }
      return no(isClean && runs.length === 0 && candidate !== null ? "nothing_running" : "any")
    }
    case "followup":
      return isLost(model) || isStopped || isDeciding || !isOffered ? no("any") : yes(advance(model, `${model.text}${TURN}${action.text}`))
    case "revise":
      return isLost(model) || !isOffered ? no("any") : yes(advance(model, action.text))
    case "recheck": {
      if (runs.length > 0 || isStopped || candidate === null || open.length === 0) return no("any")
      const cleared = open.map(([name, { failures }]) => [name, { failures, verdict: null }] as const)
      return yes(launch({ ...model, proofs: { ...model.proofs, ...Object.fromEntries(cleared) } }, open.map(([name]) => name)))
    }
    case "propose":
      return isDeciding || runs.length > 0 || isStopped || candidate === null || open.length > 0 ? no("any") : yes({ ...model, isDeciding: true })
  }
}

export type Move =
  | { readonly t: "say"; readonly name: Action["t"]; readonly isRight: boolean }
  | { readonly t: "report"; readonly run: string; readonly said: Said }
  /** A command on a revision that is not current, a plan that comes or goes, a repeated request and a restart. */
  | { readonly t: "late" | "offer" | "repeat" | "restart" }

/** Numbers below a limit. The same seed always gives the same ones. */
export function random(seed: number): (limit: number) => number {
  let state = seed
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit
  }
}

/** Picks the next move. Work mostly goes well, because only then does a waiting message ever start. */
export function choose(model: Model, isOffered: boolean, pick: (limit: number) => number): Move {
  const moves: Array<readonly [weight: number, move: Move]> = []
  const say = (weight: number, name: Action["t"], isRight = true): void => void moves.push([weight, { t: "say", name, isRight }])
  const reports = (run: string, weights: Partial<Record<Said, number>>): void => {
    for (const said of ["acknowledge", "passed", "consistent", "failed", "ended", "lost", "reconciled"] as const) {
      const weight = weights[said]
      if (weight !== undefined) moves.push([weight, { t: "report", run, said }])
    }
  }
  for (const { name, status, withdrawn } of model.runs) {
    if (status === "unknown") reports(name, { reconciled: 10 })
    else if (withdrawn) reports(name, { passed: 4, ended: 4, lost: 1 })
    else if (name.startsWith("attempt")) {
      reports(name, status === "requested" ? { acknowledge: 20, passed: 1, ended: 1, lost: 1 } : { passed: 20, ended: 1, lost: 1 })
    } else reports(name, { passed: 20, failed: 1, ended: 1, lost: 1, ...(name.startsWith("unit") ? { consistent: 1 } : {}) })
  }
  const works = isLive(model)
  say(works && model.queued === null ? 16 : 1, "queue")
  say(model.queued === null ? 1 : model.queued.held ? 4 : 1, "unqueue")
  say(1, "unqueue", false)
  say(1, "recheck")
  say(1, "propose")
  say(model.isDeciding ? 4 : 1, "deny")
  // Every one of these can leave a run behind, and only so many may wait for their end.
  if (model.runs.filter(({ withdrawn }) => withdrawn).length < 3) {
    say(works ? 1 : 6, "followup")
    say(works ? 1 : 3, "revise")
    say(1, "stop")
  }
  moves.push([1, { t: "late" }], [isOffered ? 1 : 12, { t: "offer" }], [1, { t: "repeat" }], [1, { t: "restart" }])

  let left = pick(moves.reduce((sum, [weight]) => sum + weight, 0))
  for (const [weight, move] of moves) {
    if (left < weight) return move
    left -= weight
  }
  throw new Error("no move was picked")
}

/** An MCP client on one of the host's own sockets, as a voice app or a harness would be. */
export async function attachMcp(path: string) {
  const socket = connect(path)
  const answers: Array<Record<string, any>> = []
  let heard = ""
  let read = 0
  let next = 0
  socket.on("error", () => {})
  socket.on("data", (chunk: Buffer) => {
    heard += chunk.toString()
    for (let end = heard.indexOf("\n", read); end !== -1; end = heard.indexOf("\n", read)) {
      answers.push(JSON.parse(heard.slice(read, end)))
      read = end + 1
    }
  })
  const send = (message: object): void => void socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  const ask = async (method: string, params: object = {}): Promise<Record<string, any>> => {
    const id = ++next
    send({ id, method, params })
    // One wait of the host may take 25 seconds.
    for (let waited = 0; waited < 30_000; waited += 5) {
      const found = answers.find((answer) => answer.id === id)
      if (found !== undefined) return found.result ?? found.error
      await Bun.sleep(5)
    }
    throw new Error(`no answer to ${method}`)
  }
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })
  send({ method: "notifications/initialized" })
  return {
    tools: async (): Promise<string[]> =>
      (await ask("tools/list")).tools.map(({ name }: { name: string }) => name).sort(),
    tool: async (name: string, args: object = {}): Promise<Record<string, any>> => {
      const answer = await ask("tools/call", { name, arguments: args })
      return answer.structuredContent ?? answer
    },
    /** Everything that the host ever said on this connection. */
    heard: (): string => heard,
    close: (): void => void socket.destroy()
  }
}
