/**
 * Runs and their steps.
 *
 * A run is one durable flow. A step is an agent, a command, an operation of the host or a question. The
 * engine decides when a step is entered and this file does the work. The store is the only record of how
 * far a step got, so a step that was working when the host died continues from what the store says.
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { AgentFault, type AgentEvent, type Session, type TurnEnd } from "./agents/port.ts"
import { Child } from "./agents/child.ts"
import { type Asks, PRESS_NO } from "./asks.ts"
import { END, type Engine } from "./engine.ts"
import { type FileChange, Repo } from "./git.ts"
import { Log } from "./log.ts"
import type { Meter } from "./meter.ts"
import { movedBecause, type Router } from "./router.ts"
import { CACHES, type Fence, fence, fenced } from "./sandbox.ts"
import { newId, type Store } from "./store.ts"
import { type Actor, type Args, type Choice, type Fault, isOver, type Json, Refusal, type Run, type State, type Step, type StepKind, type Use } from "./wire.ts"

/** What a step does. It is written once, when the run starts. */
export type Job = {
  id: string; title: string; kind: StepKind; needs?: string[]
  role?: string; brief?: string; hands?: "read" | "write"
  /** `auto` works in the folder when nobody else writes there, and in a folder of its own otherwise. */
  where?: "auto" | "own"
  use?: Use
  /** A command that must succeed before the agent's work counts as done. */
  check?: string
  /** `RUN/STEP` of earlier work that this step goes on with. */
  continues?: string
  command?: string; op?: string; args?: Args
  body?: string; choices?: Choice[]
}
/** How far a step got. `pairs` are the changes that it made to the space's folder, in order. */
type Work = { ref?: string; use?: Use; folder?: string; base?: string; before?: string; after?: string; pairs?: { from: string; to: string }[]; turns?: number }
type End = { state: "done" | "failed" | "stopped"; note: string }

const FIXES = 3, MERGES = 3, COMMAND_MS = 30 * 60_000
/** Commands that change something outside this computer. The sandbox cannot take them back, so a person decides. */
const OUTWARD = /\bgit\s+(?:(?:-[cC]|--git-dir|--work-tree)\s+\S+\s+|-\S+\s+)*push\b|\bgh\s+(pr|release|repo|issue|workflow|secret|api)\b|\b(npm|pnpm|yarn|bun|cargo|gem|twine)\s+(publish|yank|unpublish)\b|\b(terraform|pulumi|tofu)\s+(apply|destroy|up)\b|\b(kubectl|helm|fly|flyctl|vercel|netlify|wrangler|heroku|aws|gcloud|az)\s|\bdocker\s+push\b|\bssh\s|\bscp\s|\brsync\s.*:|\bcurl\b.*(-X\s*(POST|PUT|PATCH|DELETE)|--data|-d\s|-F\s|--upload)/i
export const outward = (command: string): boolean => OUTWARD.test(command)
/** The whole command, because a title shows only its first line and the push may be on the second. */
const wordsOf = ({ title, input }: { title: string; input: unknown }): string => {
  const command = (input as { command?: unknown } | null)?.command
  return typeof command === "string" && command.trim() !== "" ? command.trim() : Array.isArray(command) && command.length > 0 ? command.join(" ") : title
}

/** One holder at a time for each folder. */
class Turns {
  readonly #lines = new Map<string, (() => void)[]>()
  busy(key: string): boolean { return this.#lines.has(key) }
  async take(key: string, signal: AbortSignal): Promise<() => void> {
    const line = this.#lines.get(key)
    if (line) {
      await new Promise<void>((resolve) => {
        const go = () => { signal.removeEventListener("abort", leave); resolve() }
        const leave = () => { const at = line.indexOf(go); if (at >= 0) { line.splice(at, 1); resolve() } }
        line.push(go); signal.addEventListener("abort", leave, { once: true })
      })
      if (signal.aborted) return () => {}
    } else this.#lines.set(key, [])
    let held = true
    return () => { if (!held) return; held = false; const next = this.#lines.get(key)?.shift(); next ? next() : this.#lines.delete(key) }
  }
}

export type RunsOptions = {
  store: Store; router: Router; asks: Asks; meter: Meter; data: string
  /** The address and the token with which an agent reaches the host's own operations. */
  door: (actor: Actor) => { url: string; token: string } | undefined
  perform: (op: string, args: Args, actor: Actor, signal?: AbortSignal) => Promise<Json>
  /** Called once for each run that ended, after its rows are saved. */
  ended: (run: string) => void
  /** A plugin can make better folders than plain Git does. */
  worktree?: (repo: Repo, folder: string, at: string) => Promise<Repo>
  drop?: (repo: Repo, folder: string) => Promise<void>
  engine: () => Promise<Engine>
  /** What keeps a command inside its folder. */
  fence?: Fence
}

export class Runs {
  readonly #o: RunsOptions
  readonly #folders = new Turns()
  readonly #sessions = new Map<string, Session>()
  readonly #queued = new Map<string, string[]>()
  readonly #gates = new Set<() => void>()
  readonly #stopping = new Set<string>()
  readonly #notes = new Map<string, Timer>()
  #closing = false

  constructor(options: RunsOptions) { this.#o = options }
  #fence(): Fence { return this.#o.fence ?? fence }

  // --- Starting, stopping and talking to a run

  /** `id` makes a repeated request find the run that it made the first time. */
  start(run: { space: string; title: string; steps: Job[]; cid?: string; id?: string }): string {
    const { store } = this.#o, space = store.get("space", run.space)
    if (run.id !== undefined && store.get("run", run.id)) return run.id
    if (!space) throw new Refusal("missing", "That space does not exist.")
    checkPlan(run.steps)
    const id = run.id ?? newId("r")
    store.change((tx) => {
      const item = store.add(tx, { scope: run.space, kind: "run", ref: id, ...(run.cid ? { cid: run.cid } : {}) }, run.title)
      const steps: Step[] = run.steps.map((j) => ({ id: j.id, title: j.title, kind: j.kind, state: "queued", needs: j.needs ?? [], ...(j.role ? { role: j.role } : {}) }))
      tx.put("run", id, { space: run.space, item, title: run.title, state: "queued", at: Date.now(), steps })
      store.setMeta(`job:${id}`, JSON.stringify(run.steps))
    })
    this.#go(id)
    return id
  }
  #go(id: string): void {
    const steps = this.#o.store.get("run", id)!.steps.map((s) => s.id)
    this.#o.engine().then((e) => e.run(id, steps)).catch((error) => {
      if (this.#closing || this.#stopping.has(id)) return
      this.#settle(id, "failed", `The run could not continue: ${String(error?.message ?? error).slice(0, 200)}`)
    })
  }
  /** Continues every run that was not over when the last host ended. */
  resume(): number {
    const open = this.#o.store.all("run").filter(([, r]) => !isOver(r.state))
    for (const [id] of open) this.#go(id)
    return open.length
  }

  async stop(id: string): Promise<void> {
    const run = this.#run(id)
    if (isOver(run.state)) return
    this.#stopping.add(id)
    try {
      await (await this.#o.engine()).stop(id)
      // An interrupted step still writes down what it changed, so that undo can take it back.
      await Promise.race([Promise.allSettled(this.#active.get(id) ?? []), Bun.sleep(8000)])
    } finally { this.#settle(id, "stopped"); this.#stopping.delete(id) }
  }
  /** Gives more words to an agent that works now. */
  steer(id: string, text: string, step?: string, cid?: string): string {
    const run = this.#run(id), agents = run.steps.filter((s) => s.kind === "agent" && (s.state === "working" || s.state === "waiting") && (step === undefined || s.id === step))
    if (agents.length === 0) throw new Refusal("over", step === undefined ? "No agent is working in that run." : "That step is not working.")
    if (agents.length > 1) throw new Refusal("which", `Say which step: ${agents.map((s) => s.id).join(", ")}.`)
    const key = `${id}/${agents[0]!.id}`
    this.#o.store.change((tx) => this.#o.store.add(tx, { scope: key, kind: "you", ...(cid ? { cid } : {}) }, text))
    if (!this.#sessions.get(key)?.steer(text)) this.#queued.set(key, [...(this.#queued.get(key) ?? []), text])
    return agents[0]!.id
  }
  /** Ends the work without settling it, so that the next host continues it. */
  async close(): Promise<void> {
    this.#closing = true; for (const s of this.#sessions.values()) s.close(); for (const t of this.#notes.values()) clearTimeout(t)
    await Promise.race([Promise.allSettled([...this.#active.values()].flatMap((a) => [...a])), Bun.sleep(3000)])
  }

  #run(id: string): Run { const run = this.#o.store.get("run", id); if (!run) throw new Refusal("missing", "That run does not exist."); return run }
  jobs(id: string): Job[] { return JSON.parse(this.#o.store.meta(`job:${id}`) ?? "[]") as Job[] }
  #work(key: string): Work { return JSON.parse(this.#o.store.meta(`work:${key}`) ?? "{}") as Work }
  #save(key: string, work: Work): void { this.#o.store.setMeta(`work:${key}`, JSON.stringify(work)) }

  // --- What the engine calls

  readonly enter = (id: string, stepId: string, signal: AbortSignal): Promise<string> => {
    const work = this.#enter(id, stepId, signal), active = this.#active.get(id) ?? new Set()
    this.#active.set(id, active.add(work))
    return work.finally(() => { active.delete(work); if (active.size === 0) this.#active.delete(id) })
  }
  readonly #active = new Map<string, Set<Promise<string>>>()
  async #enter(id: string, stepId: string, signal: AbortSignal): Promise<string> {
    if (stepId === END) { this.#settle(id); return this.#run(id).state }
    const job = this.jobs(id).find((j) => j.id === stepId)!, before = this.#step(id, stepId)
    if (isOver(before.state)) return before.state
    const blocked = await this.#needs(id, job, signal)
    if (this.#closing) return "queued"
    if (blocked !== undefined || signal.aborted) return this.#end(id, stepId, { state: "stopped", note: blocked ?? "Stopped." })
    const again = before.state === "working" || before.state === "waiting"
    this.#edit(id, stepId, { state: "working", ...(before.at ? {} : { at: Date.now() }) })
    let end: End
    try {
      end = job.kind === "agent" ? await this.#agent(id, job, again, signal) : job.kind === "command" ? await this.#command(id, job, signal) : job.kind === "op" ? await this.#op(id, job, again, signal) : await this.#ask(id, job, signal)
    } catch (error) {
      end = { state: signal.aborted ? "stopped" : "failed", note: error instanceof Refusal ? error.message : `Something went wrong: ${String((error as Error)?.message ?? error).slice(0, 300)}` }
    }
    // When the host closes, the step stays "working" and the next host enters it again.
    return this.#closing ? "working" : this.#end(id, stepId, end)
  }

  async #needs(id: string, job: Job, signal: AbortSignal): Promise<string | undefined> {
    for (;;) {
      if (signal.aborted) return undefined
      const needs = (job.needs ?? []).map((n) => this.#step(id, n)), bad = needs.find((n) => isOver(n.state) && n.state !== "done")
      if (bad) return `Skipped, because "${bad.title}" ${bad.state === "failed" ? "failed" : "did not finish"}.`
      if (needs.every((n) => n.state === "done")) return undefined
      await new Promise<void>((resolve) => { const go = () => { this.#gates.delete(go); signal.removeEventListener("abort", go); resolve() }; this.#gates.add(go); signal.addEventListener("abort", go, { once: true }) })
    }
  }

  // --- Rows

  #step(id: string, step: string): Step { return this.#run(id).steps.find((s) => s.id === step)! }
  #edit(id: string, step: string, change: Partial<Step>): void {
    const run = this.#run(id), steps = run.steps.map((s) => s.id === step ? { ...s, ...change } : s)
    const state: State = steps.some((s) => s.state === "waiting") ? "waiting" : steps.some((s) => s.state === "working" || isOver(s.state)) ? "working" : "queued"
    this.#o.store.change((tx) => tx.edit("run", id, { steps, state }))
    for (const g of [...this.#gates]) g()
  }
  /** Shows what a step does now, at most four times in a second. */
  #doing(id: string, step: string, note: string): void {
    const key = `${id}/${step}`, waiting = this.#notes.has(key)
    this.#latest.set(key, note)
    if (waiting) return
    this.#notes.set(key, setTimeout(() => { this.#notes.delete(key); if (this.#step(id, step).state === "working") this.#edit(id, step, { note: this.#latest.get(key)! }) }, 250))
  }
  readonly #latest = new Map<string, string>()
  #end(id: string, step: string, end: End): string {
    const key = `${id}/${step}`
    clearTimeout(this.#notes.get(key)); this.#notes.delete(key); this.#latest.delete(key); this.#queued.delete(key)
    if (!isOver(this.#step(id, step).state)) this.#edit(id, step, { ...end, end: Date.now() })
    return end.state
  }
  /** Ends the run once. Steps that have not ended are stopped with it. */
  #settle(id: string, forced?: State, note?: string): void {
    const run = this.#run(id)
    if (isOver(run.state)) return
    const now = Date.now(), steps = run.steps.map((s) => isOver(s.state) ? s : { ...s, state: "stopped" as const, end: now })
    const state = forced ?? (steps.some((s) => s.state === "failed") ? "failed" : steps.some((s) => s.state !== "done") ? "stopped" : "done")
    const made = this.changes(id), { store } = this.#o
    store.change((tx) => {
      tx.edit("run", id, { steps, state, end: now, ...(note ? { note } : {}), ...(made.length > 0 ? { undo: true } : {}) })
      if (made.length > 0) tx.put("view", `v_${id}`, { space: run.space, kind: "diff", title: run.title, key: `diff:${id}`, place: "hidden", rev: 1, at: now, data: { run: id, add: steps.reduce((n, s) => n + (s.add ?? 0), 0), del: steps.reduce((n, s) => n + (s.del ?? 0), 0) } })
    })
    for (const g of [...this.#gates]) g()
    this.#o.ended(id)
  }

  /** The changes that a run made to the folder, oldest first. */
  changes(id: string): { step: string; from: string; to: string }[] {
    return this.#run(id).steps.flatMap((s) => (this.#work(`${id}/${s.id}`).pairs ?? []).map((p) => ({ step: s.id, ...p })))
  }
  async repo(space: string): Promise<Repo> { return Repo.open(this.#o.store.get("space", space)!.folder, this.#o.data) }
  async files(id: string): Promise<(FileChange & { step: string; fromCommit: string; toCommit: string })[]> {
    const repo = await this.repo(this.#run(id).space)
    return (await Promise.all(this.changes(id).map(async (p) => (await repo.changes(p.from, p.to)).map((f) => ({ ...f, step: p.step, fromCommit: p.from, toCommit: p.to }))))).flat()
  }
  /** Takes the changes of a run back. Work that somebody did since stays. A clash changes nothing. */
  async undo(id: string): Promise<string[]> {
    const run = this.#run(id)
    if (!isOver(run.state)) throw new Refusal("busy", "Stop the run first.")
    if (run.note === UNDONE) return []
    const pairs = this.changes(id).reverse()
    if (pairs.length === 0) throw new Refusal("nothing", "That run changed no files.")
    const repo = await this.repo(run.space), free = await this.#folders.take(repo.root, new AbortController().signal)
    try {
      const files = new Set<string>()
      // Several pairs are one change. If a later one clashes, the earlier ones go back on.
      const taken: typeof pairs = []
      for (const p of pairs) {
        try { for (const f of (await repo.apply(p.to, p.from)).files) files.add(f); taken.push(p) } catch (error) { for (const t of taken.reverse()) await repo.apply(t.from, t.to); throw error }
      }
      this.#o.store.change((tx) => tx.edit("run", id, { note: UNDONE, undo: false }))
      return [...files]
    } finally { free() }
  }

  // --- The four kinds of step

  async #ask(id: string, job: Job, signal: AbortSignal): Promise<End> {
    const { asks } = this.#o, run = this.#run(id), question = `step_${id}_${job.id}`
    asks.open({ id: question, space: run.space, run: id, step: job.id, title: job.title, body: job.body ?? "", ...(job.choices ? { choices: job.choices } : {}), subject: { run: id, step: job.id, title: job.title, body: job.body ?? "" } })
    this.#edit(id, job.id, { state: "waiting" })
    // The row stays open when the host closes. The next host waits on the same question.
    const answer = await asks.wait(question, this.#closeable(signal))
    if (answer === "") return { state: "stopped", note: "Nobody answered." }
    const choice = this.#o.store.get("ask", question)!.choices.find((c) => c.id === answer)!
    return answer === "no" ? { state: "stopped", note: `You chose "${choice.label}".` } : { state: "done", note: choice.label }
  }
  /** An abort that comes from closing the host must not withdraw a question. */
  #closeable(signal: AbortSignal): AbortSignal {
    const own = new AbortController(), pass = () => { if (!this.#closing) own.abort() }
    signal.aborted ? pass() : signal.addEventListener("abort", pass, { once: true })
    return own.signal
  }

  async #op(id: string, job: Job, again: boolean, signal: AbortSignal): Promise<End> {
    const run = this.#run(id), key = `${id}/${job.id}`, { store } = this.#o
    // Nobody knows whether an operation that was cut off took effect, and a repeat could do it twice.
    if (again) return { state: "failed", note: "The computer restarted during this step. It is not known whether it took effect." }
    const value = await this.#o.perform(job.op!, job.args ?? {}, { kind: "step", space: run.space, run: id, step: job.id }, signal)
    if (signal.aborted) return { state: "stopped", note: "Stopped." }
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 1)
    store.change((tx) => store.add(tx, { scope: key, kind: "say" }, text))
    return { state: "done", note: firstSentence(text) }
  }

  async #command(id: string, job: Job, signal: AbortSignal): Promise<End> {
    const run = this.#run(id), repo = await this.repo(run.space), folder = this.#o.store.get("space", run.space)!.folder
    const log = new Log(this.#o.store, `${id}/${job.id}`)
    const r = await this.#shell(id, job.id, job.command!, folder, repo, log, signal)
    return signal.aborted ? { state: "stopped", note: "Stopped." } : r.code === 0 ? { state: "done", note: r.ms < 1000 ? "Passed." : `Passed in ${seconds(r.ms)}.` } : { state: "failed", note: r.why }
  }
  async #shell(id: string, step: string, command: string, folder: string, repo: Repo, log: Log, signal: AbortSignal): Promise<{ code: number; tail: string; why: string; ms: number }> {
    const open = this.#fence() === "none"
    if ((open || outward(command)) && !await this.#permit(id, step, command, { command, folder }, signal, open ? "Nothing on this computer keeps the command inside its folder. Install bubblewrap to stop this question." : "", outward(command))) return { code: -1, tail: "", why: "It was not allowed.", ms: 0 }
    const call = newId("t"), at = performance.now(), decoder = new TextDecoder()
    let tail = ""
    log.on({ t: "tool", id: call, name: "shell", title: command })
    const child = new Child(fenced(["/bin/sh", "-c", `exec 2>&1\n${command}`], { write: [folder, repo.dir, ...CACHES] }), { cwd: folder, out: (b) => { const s = decoder.decode(b, { stream: true }); tail = (tail + s).slice(-6000); log.on({ t: "out", id: call, s }) } })
    child.endInput()
    const stop = () => child.stop(), timer = setTimeout(stop, COMMAND_MS)
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop() // It came while the command started.
    const exit = await child.exited
    clearTimeout(timer); signal.removeEventListener("abort", stop)
    const code = exit.code ?? -1, ms = performance.now() - at
    log.on({ t: "end", id: call, ok: code === 0, s: exit.error })
    return { code, tail: tail + exit.error, ms, why: exit.signal ? ms >= COMMAND_MS ? "It took longer than 30 minutes." : `It was ended by ${exit.signal}.` : `It ended with code ${code}.` }
  }

  /** Asks a person before something that the sandbox cannot take back. */
  async #permit(id: string, step: string, title: string, subject: Json, signal: AbortSignal, why = "", final = false): Promise<boolean> {
    const { asks } = this.#o, run = this.#run(id)
    const line = title.split("\n", 1)[0]!, short = line.length > 120 ? `${line.slice(0, 117)}…` : line === title ? title : `${line} …`
    const question = asks.open({ space: run.space, run: id, step, title: short, body: [short === title ? "" : title, why].filter(Boolean).join("\n\n"), subject, ...(final ? { choices: PRESS_NO } : {}) })
    this.#edit(id, step, { state: "waiting" })
    try { return await asks.wait(question, signal) === "yes" } finally { if (!this.#closing && !isOver(this.#step(id, step).state)) this.#edit(id, step, { state: "working" }) }
  }

  async #agent(id: string, job: Job, again: boolean, signal: AbortSignal): Promise<End> {
    const { store, router, meter } = this.#o, run = this.#run(id), space = store.get("space", run.space)!, key = `${id}/${job.id}`, role = job.role ?? "build", hands = job.hands ?? "write"
    const log = new Log(store, key), work = this.#work(key), main = await this.repo(run.space)
    const earlier = job.continues ? this.#work(job.continues) : undefined
    if (earlier && !again) { if (earlier.ref) work.ref = earlier.ref; if (earlier.use) work.use = earlier.use }
    const task = this.#task(id, job)
    if (!again) store.change((tx) => store.add(tx, { scope: key, kind: "you" }, task))

    let free = () => {}, repo = main, folder = space.folder
    if (hands === "write") {
      const own = again ? work.folder !== undefined : job.where === "own" || this.#folders.busy(main.root)
      if (own) {
        work.folder ??= join(this.#o.data, "work", `${id}-${job.id}`)
        work.base ??= await main.snapshot(`${key}/base`)
        this.#save(key, work)
        repo = existsSync(work.folder) ? await Repo.worktree(work.folder) : await (this.#o.worktree ?? ((r, f, at) => r.addWorktree(f, at)))(main, work.folder, work.base)
        // The space can be a folder inside its repository. The agent starts in the same place.
        folder = join(work.folder, space.folder.slice(main.root.length))
      } else {
        free = await this.#folders.take(main.root, signal)
        work.before ??= await main.snapshot(`${key}/before`)
        this.#save(key, work)
      }
    }

    let session: Session | undefined, heavy = false, said = ""
    const on = (turn: { first?: number; in: number; out: number; usd: number }) => (e: AgentEvent) => {
      if (this.#closing) return
      if (e.t === "text" || e.t === "tool") turn.first ??= Date.now()
      if (e.t === "part") said = ""
      if (e.t === "text") said = (said + e.s).slice(-4000)
      if (e.t === "tool") { heavy = true; this.#doing(id, job.id, e.title) }
      if (e.t === "ref") { if (work.ref !== e.ref) { work.ref = e.ref; this.#save(key, work) } return }
      if (e.t === "spent") { turn.in += e.in; turn.out += e.out; turn.usd += e.usd ?? 0; return }
      if (e.t === "limit") { if (e.used !== undefined) router.used(work.use!.agent, e.used); return }
      log.on(e)
    }
    const speak = async (words: string): Promise<TurnEnd> => {
      const at = Date.now(), turn = { in: 0, out: 0, usd: 0 } as { first?: number; in: number; out: number; usd: number }
      const end = await session!.turn(words, on(turn), signal)
      log.close()
      meter.turn({ role, agent: work.use!.agent, model: work.use!.model, scope: key, at, end: Date.now(), ...turn, ...(end.ok ? {} : { fault: end.fault }) })
      return end
    }

    try {
      // `dead` models cannot do this task at all. The others of `tried` can be asked again after a rest.
      const tried = new Set<string>(), dead = new Set<string>()
      let last = ""
      let words = again && work.ref ? "The computer restarted while you worked. Look at what you have done already, then finish the same task. If it is finished, report the result." : again ? await this.#handoff(job, task, repo, work, "") : task
      let fresh = 0, fixes = 0, merges = 0
      for (;;) {
        if (signal.aborted) return STOPPED
        const author = role === "review" ? this.#author(id, job) : undefined
        const pick = await router.find(role, { tried, ...(author ? { not: author } : {}), ...(work.use ?? job.use ? { want: (work.use ?? job.use)! } : {}) })
        if (signal.aborted) return STOPPED
        if ("why" in pick) {
          if (pick.spent && last) { await this.#finish(id, job, work, main); return { state: "failed", note: firstSentence(last) } }
          if (await this.#noModel(id, job, pick, signal)) { for (const t of tried) if (!dead.has(t)) tried.delete(t); continue }
          return signal.aborted ? STOPPED : { state: "failed", note: `No model could do this. ${pick.why.split("\n").join(". ")}.` }
        }
        const { port, use } = pick, name = store.get("agent", use.agent)!.name, moved = work.use !== undefined && work.use.agent !== use.agent
        if (moved) delete work.ref
        work.use = use; this.#save(key, work)
        this.#edit(id, job.id, { agent: use.agent, model: use.model, ...(use.effort ? { effort: use.effort } : {}) })
        let end: TurnEnd
        const resumed = work.ref !== undefined
        said = ""; heavy = false
        try {
          const door = this.#o.door({ kind: "step", space: run.space, run: id, step: job.id })
          session = await port.open({
            cwd: folder, model: use.model, hands, system: STANDING, ...(use.effort ? { effort: use.effort } : {}), ...(work.ref ? { resume: work.ref } : {}), ...(door ? { mcp: door } : {}),
            // Inside a sandbox an agent may do what the sandbox allows, except reach outside.
            approve: async (call, stop) => {
              const words = wordsOf(call), out = outward(words), held = call.held === true || this.#fence() === "machine" || (port.fenced && this.#fence() !== "none")
              return (held && !out) || this.#permit(id, job.id, words, { tool: call.tool, input: call.input as Json }, AbortSignal.any([stop, signal]), "", out)
            }
          })
          this.#sessions.set(key, session)
          end = await speak(words)
          while (end.ok && !signal.aborted) {
            const more = this.#queued.get(key)
            if (more) { this.#queued.delete(key); end = await speak(more.join("\n\n")); continue }
            if (job.check) {
              const r = await this.#shell(id, job.id, job.check, folder, repo, log, signal); log.close()
              if (signal.aborted) break
              if (r.code !== 0) {
                if (++fixes > FIXES) return await this.#failedWith(key, work, repo, main, `The check still fails after ${FIXES} tries. ${r.why}`)
                end = await speak(`The check \`${job.check}\` failed. ${r.why}\n\n\`\`\`\n${r.tail.trim()}\n\`\`\`\n\nFix the cause. Do not weaken the check.`)
                continue
              }
            }
            if (work.folder) {
              const clash = await this.#land(key, work, repo, main, signal)
              if (clash.length > 0) {
                if (++merges > MERGES) return await this.#failedWith(key, work, repo, main, "Other work kept changing the same lines.")
                log.note(`${clash.join(", ")} changed at the same time. The agent joins both versions.`)
                end = await speak(`Other work changed the same lines while you worked. Your folder now holds both versions. Resolve the conflict marks in ${clash.join(", ")} so that both changes keep their purpose. Then report in one sentence.`)
                continue
              }
            }
            break
          }
        } catch (error) {
          if (!(error instanceof AgentFault)) throw error
          end = { ok: false, fault: error.fault, text: error.message, ...(error.until ? { until: error.until } : {}) }
        } finally { this.#sessions.delete(key); session?.close(); session = undefined; log.close() }

        if (this.#closing) return STOPPED
        if (end.ok && !signal.aborted) {
          router.worked(use.agent)
          await this.#finish(id, job, work, main)
          return { state: "done", note: firstSentence(end.text) || "Done." }
        }
        if (signal.aborted || (!end.ok && end.fault === "stopped")) { await this.#finish(id, job, work, main); return STOPPED }
        const { fault, text, until } = end as Extract<TurnEnd, { ok: false }>
        // An old session that cannot be opened again is not a fault of the provider.
        if (resumed && !heavy && said === "" && (fault === "crash" || fault === "model")) { delete work.ref; words = await this.#handoff(job, task, repo, work, ""); continue }
        if (fault === "refused") { await this.#finish(id, job, work, main); return { state: "failed", note: `${name} refused: ${firstSentence(text)}` } }
        router.failed(use.agent, fault, text, until)
        last = `${name}: ${text}`
        const stays = fault === "context" && ++fresh <= 2, model = `${use.agent} ${use.model}`
        if (stays) log.note(`${name} ran out of room and continues in a new session.`)
        else { tried.add(model); if (fault === "context" || fault === "model") dead.add(model) }
        const next = router.pick(role, { tried, ...(author ? { not: author } : {}) })
        if (!stays && "port" in next) log.note(movedBecause(name, fault, store.get("agent", next.use.agent)!.name), { from: use.agent, to: next.use.agent, fault })
        delete work.ref; delete work.use; this.#save(key, work)
        words = heavy || said !== "" ? await this.#handoff(job, task, repo, work, said) : task
      }
    } finally { free() }
  }

  /** What the agent reads first: the task and what earlier steps found. */
  #task(id: string, job: Job): string {
    const results = (job.needs ?? []).map((n) => ({ step: this.#step(id, n), text: this.report(id, n) })).filter((r) => r.text !== "")
    return [job.brief ?? job.title, ...results.map((r) => `Result of "${r.step.title}":\n${r.text.slice(0, 12_000)}`), ...(job.check ? [`Your work counts as done when this command succeeds: \`${job.check}\``] : [])].join("\n\n")
  }
  /** What a new agent needs to go on with work that another one began. */
  async #handoff(job: Job, task: string, repo: Repo, work: Work, said: string): Promise<string> {
    const from = work.folder ? work.base : work.before
    const files = from && job.hands !== "read" ? await repo.changes(from, await repo.snapshot("handoff")) : []
    return [task, "Another agent began this task and had to stop. Go on from where it is. Do not start again.",
      files.length > 0 ? `It changed these files already:\n${files.slice(0, 60).map((f) => `- ${f.path} (+${f.add} -${f.del})`).join("\n")}` : "It has changed no files.",
      ...(said.trim() ? [`Its last words:\n${said.trim().slice(-2000)}`] : [])].join("\n\n")
  }
  /** The provider that made what a review reads. */
  #author(id: string, job: Job): string | undefined { return (job.needs ?? []).map((n) => this.#step(id, n).agent).find(Boolean) }

  /** Waits until a model can work, or until the person gives up. Returns false when it is over. */
  async #noModel(id: string, job: Job, no: { why: string; until?: number }, signal: AbortSignal): Promise<boolean> {
    const { asks, store } = this.#o, run = this.#run(id), at = no.until ? new Date(no.until).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : ""
    const question = asks.open({ space: run.space, run: id, step: job.id, title: `No model can work on "${job.title}" now`, body: `${no.why}${at ? `\nIt continues by itself at ${at}.` : ""}`, choices: [{ id: "again", label: "Try again", style: "main" }, { id: "no", label: "Stop", style: "plain" }], subject: { run: id, step: job.id, why: no.why } })
    this.#edit(id, job.id, { state: "waiting", note: at ? `Waits for a model until ${at}` : "Waits for a model" })
    const own = new AbortController(), wake = () => own.abort()
    const deaf = store.listen({ batch: (b) => { if (b.put.some((p) => p[0] === "agent" && (p[3] as { state: string }).state === "ready")) wake() }, text: () => {} })
    try {
      const answer = await asks.wait(question, AbortSignal.any([own.signal, signal]))
      return !signal.aborted && answer !== "no"
    } finally { deaf(); if (!this.#closing && !signal.aborted) this.#edit(id, job.id, { state: "working" }) }
  }

  /** Brings the change from its own folder to the space's folder. Returns the files that clash. */
  async #land(key: string, work: Work, repo: Repo, main: Repo, signal: AbortSignal): Promise<string[]> {
    const free = await this.#folders.take(main.root, signal)
    try {
      if (signal.aborted) return []
      const made = await repo.snapshot(`${key}/made`), now = await main.snapshot(`${key}/now`)
      if (await main.same(work.base!, made)) return []
      const merged = await main.merge(work.base!, now, made)
      if (merged.clashes.length > 0) {
        // From here the agent's base is the folder as it is now, so its next change is only the join.
        await repo.reset(merged.commit); work.base = now; this.#save(key, work)
        return merged.clashes
      }
      await main.apply(now, merged.commit)
      const after = await main.snapshot(`${key}/after`)
      work.pairs = [...(work.pairs ?? []), { from: now, to: after }]; work.base = after; this.#save(key, work)
      return []
    } finally { free() }
  }
  /** Records what the step changed and gives its own folder back. */
  async #finish(id: string, job: Job, work: Work, main: Repo): Promise<void> {
    const key = `${id}/${job.id}`
    if (work.before && !work.folder) { work.after = await main.snapshot(`${key}/after`); if (!await main.same(work.before, work.after)) work.pairs = [{ from: work.before, to: work.after }] }
    if (work.folder) { await (this.#o.drop ?? ((r, f) => r.dropWorktree(f)))(main, work.folder); delete work.folder }
    this.#save(key, work)
    let add = 0, del = 0
    for (const p of work.pairs ?? []) for (const f of await main.changes(p.from, p.to)) { add += f.add; del += f.del }
    if (add + del > 0) this.#edit(id, job.id, { add, del })
  }
  async #failedWith(key: string, work: Work, repo: Repo, main: Repo, note: string): Promise<End> {
    if (work.folder) { work.after = await repo.snapshot(`${key}/kept`); this.#save(key, work) }
    const [id, step] = key.split("/") as [string, string]
    await this.#finish(id, this.jobs(id).find((j) => j.id === step)!, work, main)
    return { state: "failed", note }
  }

  /** The last words of a step. For an agent this is its report. */
  report(id: string, step: string): string {
    const { items } = this.#o.store.page(`${id}/${step}`, undefined, 50), say = items.findLast((i) => i[2].kind === "say")
    return say?.[3].trim() ?? ""
  }
}

export const UNDONE = "Undone"
const STOPPED: End = { state: "stopped", note: "Stopped." }
const STANDING = `You work for a person who sees a short report, not your screen. Do the task completely, in the folder you are in. Do not commit, push or open a pull request unless the task says so. When you end, report in at most five short sentences: what you changed and how you know that it works. Put the result first. Use plain words. If something is still wrong, say it first.`
const seconds = (ms: number): string => ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`
export function firstSentence(text: string, max = 160): string {
  const line = text.trim().split("\n").find((l) => l.trim() !== "" && !/^(```|#+\s*$|---)/.test(l.trim()))?.trim().replace(/^#+\s*|^[-*]\s+/, "").replace(/\*\*|`/g, "") ?? ""
  const end = /^.+?[.!?](?=\s|$)/.exec(line)?.[0] ?? line
  return end.length > max ? `${end.slice(0, max - 1).trimEnd()}…` : end
}

/** Refuses a plan that could never end. */
export function checkPlan(steps: readonly Job[]): void {
  if (steps.length === 0) throw new Refusal("args", "A plan needs at least one step.")
  if (steps.length > 64) throw new Refusal("args", "A plan has at most 64 steps.")
  const ids = new Set<string>()
  for (const s of steps) {
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(s.id)) throw new Refusal("args", `"${s.id}" is not a good step id. Use letters, digits and dashes.`)
    if (ids.has(s.id)) throw new Refusal("args", `Two steps are named ${s.id}.`)
    ids.add(s.id)
    if (s.kind === "command" && !s.command) throw new Refusal("args", `Step ${s.id} has no command.`)
    if (s.kind === "op" && !s.op) throw new Refusal("args", `Step ${s.id} has no operation.`)
  }
  const left = new Map(steps.map((s) => [s.id, new Set(s.needs ?? [])]))
  for (const [id, needs] of left) for (const n of needs) if (!ids.has(n)) throw new Refusal("args", `Step ${id} needs ${n}, which does not exist.`)
  for (let moved = true; moved && left.size > 0;) { moved = false; for (const [id, needs] of left) if (needs.size === 0) { left.delete(id); for (const o of left.values()) o.delete(id); moved = true } }
  if (left.size > 0) throw new Refusal("args", `These steps wait for each other: ${[...left.keys()].join(", ")}.`)
}
