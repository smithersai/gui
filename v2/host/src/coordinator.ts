/**
 * The agent that talks.
 *
 * It is the cheapest and fastest model there is, it has no hands, and it stays warm. It turns what a
 * person says into runs and says in a sentence what happened. The store holds the conversation, so any
 * model of any provider can take the next turn. That is what makes it safe to lose one.
 */
import { AgentFault, type Session, type TurnEnd } from "./agents/port.ts"
import type { Asks } from "./asks.ts"
import { Log } from "./log.ts"
import type { Meter } from "./meter.ts"
import type { Ops } from "./ops.ts"
import { type Around, reflex } from "./reflex.ts"
import { movedBecause, type Router } from "./router.ts"
import type { Runs } from "./runs.ts"
import type { Store } from "./store.ts"
import { type Actor, isOver, Refusal, type Use } from "./wire.ts"

const PROMPT = `You are Smithers. You talk with a person about work on their code, and other agents do the work.

You cannot read files or run anything yourself. To get something done, call a tool:
- delegate: one task for one agent. This is the normal case.
- plan: a task with parts that can run at the same time, or with steps that need each other. Add a review step when a mistake would be costly.
- check: one shell command.
- steer: more words for an agent that works now.
- stop, undo, open, runs, read, ask.

Rules:
- Act at once. If you can guess what they mean, start the work and say what you started. Ask only when a wrong guess would cost real time.
- Write tasks that stand alone. Include what the person said that matters, in their words, and how to know that it is done. If a test command is known, pass it as check.
- After you start work, say one short sentence and end your turn. Do not wait. You are called again when it ends.
- Never say that work is done, tested or correct unless a result says so. Never invent a result.
- Answer small talk and questions about this conversation yourself, without a tool.
- Speak plainly, in one to three short sentences. No headings, no lists unless they ask, no "I will now".
- When a message is marked (spoken), your answer is read aloud. Use one or two sentences that sound natural, with no code, paths or symbols.`

/** A warm agent that nobody talked to for this long is let go. It costs memory. */
const IDLE = 15 * 60_000
type Heard = { words: string; via: "text" | "voice" | "mcp" | "run" }
type Talk = { session?: Session; use?: Use; opening?: Promise<Session | undefined>; queue: Heard[]; busy: boolean; stop?: AbortController; idle?: Timer; /** The run news that the agent has been told. */ told: Set<string>; turns: number }

export type CoordinatorOptions = { store: Store; router: Router; runs: Runs; asks: Asks; meter: Meter; ops: Ops; door: (actor: Actor) => { url: string; token: string } | undefined; now?: () => number }

export class Coordinator {
  readonly #o: CoordinatorOptions
  readonly #talks = new Map<string, Talk>()
  #closing = false
  constructor(options: CoordinatorOptions) { this.#o = options }

  #talk(space: string): Talk { let t = this.#talks.get(space); if (!t) this.#talks.set(space, t = { queue: [], busy: false, told: new Set(), turns: 0 }); return t }

  hear(space: string, _item: string, words: string, via: "text" | "voice" | "mcp"): void {
    void this.#hear(space, words, via).catch((e) => this.#note(space, `That did not work: ${String(e?.message ?? e).slice(0, 200)}`))
  }
  async #hear(space: string, words: string, via: Heard["via"]): Promise<void> {
    const { store, ops } = this.#o, around: Around = {
      space, now: (this.#o.now ?? Date.now)(), ops: new Map([...ops.all].map(([k, o]) => [k, o.args])),
      runs: store.all("run").filter(([, r]) => r.space === space), asks: store.all("ask").filter(([, a]) => a.space === space), views: store.all("view").filter(([, v]) => v.space === space)
    }
    const quick = reflex(words, around)
    if (quick) {
      let said = quick.say
      for (const o of "ops" in quick ? quick.ops : []) {
        try {
          // An agent that speaks here through MCP keeps its own rights. It cannot answer a question with "yes".
          const value = await ops.perform(o.op, o.args, via === "mcp" ? { kind: "outside", name: "mcp" } : { kind: "person", client: "reflex" })
          if (words.startsWith("/") && value !== null && !(typeof value === "object" && ("run" in value || "view" in value))) said = `\`\`\`json\n${JSON.stringify(value, null, 1).slice(0, 8000)}\n\`\`\``
        } catch (e) { if (!(e instanceof Refusal)) throw e; said = e.message; break }
      }
      if (said) store.change((tx) => store.add(tx, { scope: space, kind: "say", meta: { by: "reflex" } }, said))
      return
    }
    // The words are saved and this mark says that nobody has answered them. A host that starts again finds it.
    store.setMeta(`bell:${space}`, JSON.stringify([...this.#bell(space), { words, via }]))
    const talk = this.#talk(space)
    talk.queue.push({ words, via })
    await this.#drain(space)
  }
  #bell(space: string): Heard[] { return JSON.parse(this.#o.store.meta(`bell:${space}`) ?? "[]") as Heard[] }
  /** Answers what was said to a host that ended before it could answer. */
  resume(): void {
    for (const [space] of this.#o.store.all("space")) { const left = this.#bell(space); if (left.length > 0) { this.#talk(space).queue.push(...left); void this.#drain(space) } }
  }

  /** Starts the agent before the first word arrives, for example when a person starts to type or speak. */
  wake(space: string): void { if (!this.#closing) void this.#open(space).catch(() => {}) }

  /** Tells the conversation how a run ended. A single agent speaks for itself. More steps need one voice. */
  ended(id: string): void {
    const { store, runs } = this.#o, run = store.get("run", id)
    if (!run || this.#closing) return
    const talk = this.#talk(run.space), agents = run.steps.filter((s) => s.kind === "agent")
    if (run.state === "stopped" || run.steps.every((s) => s.kind === "command")) return
    const only = run.steps.length === 1 ? run.steps[0]! : undefined
    if (only || run.state === "failed" || agents.length === 0) {
      const words = only ? run.state === "done" ? runs.report(id, only.id) || only.note || "Done." : only.note ?? "It failed." : run.steps.filter((s) => s.state !== "done").map((s) => `${s.title}: ${s.note ?? s.state}`).join("\n")
      const from = only ?? run.steps.find((s) => s.state === "failed")
      store.change((tx) => store.add(tx, { scope: run.space, kind: "say", ref: id, meta: { from: `${id}/${from?.id ?? ""}`, by: from?.agent ?? "", state: run.state } }, words))
      return
    }
    talk.told.add(id)
    talk.queue.push({ via: "run", words: `The run "${run.title}" ended. Tell the person the result in one to three sentences, the outcome first. Do not start new work.\n\n${this.#news(id, 3000)}` })
    void this.#drain(run.space)
  }
  #news(id: string, room: number): string {
    const { store, runs } = this.#o, run = store.get("run", id)!
    return `Run ${id} "${run.title}": ${run.state}.\n${run.steps.map((s) => { const r = s.kind === "agent" && s.state === "done" ? runs.report(id, s.id) : ""; return `- ${s.id} "${s.title}" ${s.state}${s.agent ? ` by ${s.agent}` : ""}${s.add || s.del ? `, +${s.add ?? 0} -${s.del ?? 0}` : ""}: ${(r || s.note || "").slice(0, room / run.steps.length)}` }).join("\n")}`
  }

  async #drain(space: string): Promise<void> {
    const talk = this.#talk(space)
    if (talk.busy || this.#closing) return
    talk.busy = true
    clearTimeout(talk.idle)
    try {
      while (talk.queue.length > 0 && !this.#closing) {
        const heard = talk.queue.splice(0)
        await this.#turn(space, talk, heard)
        if (!this.#closing) this.#o.store.setMeta(`bell:${space}`, JSON.stringify(talk.queue.filter((h) => h.via !== "run")))
      }
    } finally {
      talk.busy = false
      talk.idle = setTimeout(() => { talk.session?.close(); delete talk.session }, IDLE); talk.idle.unref()
    }
  }
  /** Ends what the agent says now. */
  hush(space: string): void { this.#talks.get(space)?.stop?.abort() }

  /** What the agent must know that it was not told: work that runs, work that ended and open questions. */
  #around(space: string, talk: Talk): string {
    const { store } = this.#o, all = store.all("run").filter(([, r]) => r.space === space).sort((a, b) => a[1].at - b[1].at)
    const working = all.filter(([, r]) => !isOver(r.state)), ended = all.filter(([id, r]) => isOver(r.state) && !talk.told.has(id)).slice(-6), open = store.all("ask").filter(([, a]) => a.space === space && a.state === "open")
    for (const [id] of ended) talk.told.add(id)
    return [
      ...working.map(([id, r]) => `Running: ${id} "${r.title}". ${r.steps.map((s) => `${s.id} ${s.state}`).join(", ")}.`),
      ...ended.map(([id]) => `Ended. ${this.#news(id, 1200)}`), ...open.map(([, a]) => `The person has not answered yet: ${a.title}`)
    ].join("\n")
  }
  /** The conversation so far, for an agent that was not there. */
  #before(space: string): string {
    const { items } = this.#o.store.page(space, undefined, 40)
    const lines = items.filter((i) => i[2].kind === "you" || i[2].kind === "say").map((i) => `${i[2].kind === "you" ? "Person" : i[2].meta?.from ? "Agent" : "You"}: ${i[3].slice(0, 600)}`)
    lines.pop()
    return lines.length === 0 ? "" : `The conversation before now:\n${lines.join("\n").slice(-12_000)}\n\n`
  }

  async #open(space: string, tried: ReadonlySet<string> = new Set()): Promise<Session | undefined> {
    const talk = this.#talk(space), row = this.#o.store.get("space", space)
    if (!row) throw new Refusal("missing", "That space does not exist.")
    if (talk.session?.alive) return talk.session
    return talk.opening ??= (async () => {
      const pick = await this.#o.router.find("talk", { tried })
      if ("why" in pick) { delete talk.use; throw new AgentFault("missing", pick.why, pick.until) }
      talk.use = pick.use; talk.turns = 0
      const door = this.#o.door({ kind: "talk", space })
      return talk.session = await pick.port.open({ cwd: row.folder, model: pick.use.model, hands: "none", system: PROMPT, ...(pick.use.effort ? { effort: pick.use.effort } : {}), ...(door ? { mcp: door } : {}), approve: async () => false })
    })().finally(() => { delete talk.opening })
  }

  async #turn(space: string, talk: Talk, heard: Heard[]): Promise<void> {
    const { store, router, meter } = this.#o, tried = new Set<string>()
    const said = heard.map((h) => h.via === "voice" ? `(spoken) ${h.words}` : h.words).join("\n\n")
    for (;;) {
      const stop = talk.stop = new AbortController(), log = new Log(store, space, { quiet: true }), at = Date.now(), turn = { in: 0, out: 0, usd: 0 } as { first?: number; in: number; out: number; usd: number }
      let end: TurnEnd, spoke = false
      try {
        const session = await this.#open(space, tried), first = talk.turns++ === 0, around = this.#around(space, talk)
        end = await session!.turn(`${first ? this.#before(space) : ""}${around ? `[Now]\n${around}\n\n` : ""}${said}`, (e) => {
          if (e.t === "text" || e.t === "tool") { turn.first ??= Date.now(); spoke = true }
          if (e.t === "spent") { turn.in += e.in; turn.out += e.out; turn.usd += e.usd ?? 0 } else if (e.t === "limit") { if (e.used !== undefined) router.used(talk.use!.agent, e.used) } else if (e.t !== "ref") log.on(e)
        }, stop.signal)
      } catch (e) {
        if (!(e instanceof AgentFault)) throw e
        end = { ok: false, fault: e.fault, text: e.message, ...(e.until ? { until: e.until } : {}) }
      } finally { log.close(); delete talk.stop }
      if (this.#closing) return
      const use = talk.use
      if (use) meter.turn({ role: "talk", agent: use.agent, model: use.model, scope: space, at, end: Date.now(), ...turn, ...(end.ok ? {} : { fault: end.fault }) })
      if (end.ok) { router.worked(use!.agent); return }
      if (end.fault === "stopped") return
      talk.session?.close(); delete talk.session; talk.told.clear()
      if (!use) { this.#note(space, `Nobody can talk now. ${end.text.split("\n").join(". ")}`, "fault"); return }
      router.failed(use.agent, end.fault, end.text, end.until)
      // Words or tools that already reached the person must not happen twice.
      if (spoke) { this.#note(space, `${store.get("agent", use.agent)!.name} stopped in the middle of its answer. Say it again if something is missing.`, "fault"); return }
      if (end.fault !== "context" || tried.has(`${use.agent} ${use.model}`)) tried.add(`${use.agent} ${use.model}`)
      delete talk.use
      const next = router.pick("talk", { tried })
      if ("why" in next) { this.#note(space, `Nobody can talk now. ${next.why.split("\n").join(". ")}.${next.until ? ` ${store.get("agent", use.agent)!.name} is back at ${new Date(next.until).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.` : ""} Commands such as "stop" and "/check" still work.`, "fault"); return }
      this.#note(space, movedBecause(store.get("agent", use.agent)!.name, end.fault, store.get("agent", next.use.agent)!.name), "moved")
    }
  }
  #note(space: string, words: string, why = "fault"): void { this.#o.store.change((tx) => this.#o.store.add(tx, { scope: space, kind: "note", meta: { why } }, words)) }

  close(): void { this.#closing = true; for (const t of this.#talks.values()) { clearTimeout(t.idle); t.stop?.abort(); t.session?.close() } }
}
