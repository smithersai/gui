/**
 * One voice: one client's microphone and loudspeaker in one conversation.
 *
 * This file does what step.ts decides. It owns the sockets, the clock and the rows, and it has no rule of
 * its own about what comes first. Events wait in a line, because one effect can cause the next event.
 *
 * Nothing that a provider writes is shown or logged here, and no sound is kept: the last sentence stays in
 * memory until it is answered, so that another session can hear it when the first one ends.
 */
import type { Meter } from "../meter.ts"
import type { Ops } from "../ops.ts"
import type { Around } from "../reflex.ts"
import type { Fields } from "../schema.ts"
import type { Store } from "../store.ts"
import { type Args, type Fault, isOver, type Item, type Json, Refusal } from "../wire.ts"
import { aloud, Reader } from "./aloud.ts"
import { Gate } from "./gate.ts"
import { parseMic, type PlayedFrame, RATE, type SoundEvent, type SoundPort, type SoundSession, speaker, type Tool, type VoiceFrame } from "./port.ts"
import { begin, deadline, type Effect, type Event, type LIMITS, type Quick, type State, step, view, WAIT } from "./step.ts"
import { PROMPT, understand } from "./words.ts"

/** The way to one client. */
export type VoiceLink = { frame(f: VoiceFrame): void; sound(b: Uint8Array): void }
export type DriveOptions = {
  store: Store; ops: Ops; meter: Meter; port: SoundPort; space: string; link: VoiceLink
  /** The agent that writes. It takes what is owed when this voice cannot. */
  hand: (item: string, words: string) => void; ended: (run: string) => void
  report: (run: string, step: string) => string
  /** One line of the spoken conversation, for the agent that writes. */
  told: (line: string) => void
  log: (text: string) => void; limits?: Partial<typeof LIMITS>; /** Numbers go on from an earlier voice of this client. */ from?: number
}
type Without<E> = E extends { at: number } ? Omit<E, "at"> : never
type Live = { session: SoundSession; at: number; usd: number }

/** A tool that needs longer answers later. The person does not wait in silence. */
const SLOW = 1_000
/** The sound of a sentence that can be sent again: 30 seconds. */
const TAIL = RATE * 2 * 30
const outName = (op: string): string => op.replaceAll(".", "_")

/** What the reflexes need to know about a conversation. */
export const around = (store: Store, ops: Ops, space: string, now: number): Around => ({
  space, now, ops: new Map([...ops.all].map(([k, o]) => [k, o.args])),
  runs: store.all("run").filter(([, r]) => r.space === space), asks: store.all("ask").filter(([, a]) => a.space === space), views: store.all("view").filter(([, v]) => v.space === space)
})
/** The operations of the talking agent. The space is known, so the model is not asked for it. */
function tools(ops: Ops): Tool[] {
  return [
    ...ops.for("talk").map((o) => { const { space: _, ...properties } = o.args.properties; return { name: outName(o.name), about: o.about, args: { ...o.args, properties, required: (o.args.required ?? []).filter((r) => r !== "space") } satisfies Fields } }),
    { name: WAIT, about: "Says nothing. Use it for noise, for words that are not for you, and when the person has not finished.", args: { type: "object", properties: {}, required: [], additionalProperties: false } }
  ]
}

export class Drive {
  #s: State
  readonly #o: DriveOptions
  readonly #line: { e: Event; pcm: Uint8Array | undefined }[] = []
  #busy = false; #timer: Timer | undefined; #pcm: Uint8Array | undefined; #shown = ""; #text: string | undefined; #closed = false
  readonly #live = new Map<number, Live>()
  readonly #gate = new Gate()
  /** The sound since the last sentence began. */
  #tail: Uint8Array[] = []; #kept = 0
  /** Samples since the key went down. */
  #held = 0
  readonly #began = new Map<string, number>()
  /** The rows of answers that are heard now, and the last sentence of the person. */
  readonly #items = new Map<number, string>(); #you = ""
  readonly #turns = new Map<number, { at: number; first?: number }>()
  readonly #reader: Reader; readonly #deaf: () => void
  #writing = false
  #abort = new AbortController()

  constructor(o: DriveOptions) {
    this.#o = o
    const from = o.from ?? 0
    this.#s = { ...begin(o.limits), item: from, quiet: from, spoken: from }
    this.#reader = new Reader(o.store, o.space, (id, s) => { if (this.#s.on && this.#s.way === "words") this.#go({ t: "piece", id, s }) }, () => this.#writing, (id, i) => this.#wrote(id, i))
    this.#deaf = o.store.listen({
      batch: (b) => {
        for (const [table, id, , row] of b.put) if (table === "ask" && this.#s.on) {
          const a = o.store.get("ask", id)
          if (!a || a.space !== o.space || row === undefined) continue
          if (a.state !== "open") this.#go({ t: "old", id })
          else if (a.run && a.seen === undefined && this.#s.way === "sound") this.#go({ t: "news", id, words: `A question for the person is on the screen now: "${a.title}" Tell them in one short sentence. Do not answer it, and do not repeat commands or paths.` })
        }
      },
      text() {}
    })
  }

  get space(): string { return this.#o.space }
  get on(): boolean { return this.#s.on }
  get way(): State["way"] { return this.#s.way }
  get last(): number { return this.#s.item }
  /** True while the model that speaks answers for this conversation. */
  get answers(): boolean { return this.#s.on && this.#s.way === "sound" }

  // --- From the client

  start(sound: boolean, able: boolean, hold: boolean): void { if (hold) { this.#gate.close(); if (this.#s.noise) this.#go({ t: "noise", on: false }) } this.#go({ t: "start", sound, able, hold }) }
  /** The last sentence can still need its words, so its session ends a little later. */
  stop(text?: string): void { this.#gate.close(); this.#abort.abort(); this.#abort = new AbortController(); this.#text = text; this.#go({ t: "stop" }) }
  mute(on: boolean): void { this.#gate.close(); this.#go({ t: "noise", on: false }); this.#go({ t: "mute", on }) }
  hush(): void { this.#go({ t: "hush" }) }
  talk(down: boolean): void {
    if (!down) return this.#go({ t: "talk", down, ms: Math.round(this.#held / (RATE / 1000)) })
    if (this.#s.hearing !== undefined) return
    this.#held = 0; this.#forget(); this.#go({ t: "talk", down, ms: 0 })
    if (this.#s.hearing !== undefined) for (const b of this.#gate.take()) this.#send(b)
  }
  played(f: PlayedFrame): void { this.#go({ t: "played", item: f.item, samples: f.at, cut: f.cut }) }
  asked(on: boolean): void { this.#go({ t: "asked", on }) }
  /** False when the frame is not sound. */
  mic(frame: Uint8Array): boolean {
    const pcm = parseMic(frame), s = this.#s
    if (!pcm) return false
    if (!this.answers || s.muted) return true
    if (s.hold) { if (s.hearing === undefined) this.#gate.wait(pcm); else { this.#held += pcm.byteLength >> 1; this.#send(pcm) } return true }
    const was = this.#gate.open
    this.#gate.keep = s.hearing !== undefined
    const now = this.#gate.push(pcm)
    if (this.#gate.open && !was) { if (!s.utterances.some((u) => !u.settled)) this.#forget(); this.#go({ t: "noise", on: true }) }
    for (const b of now) this.#send(b)
    if (was && !this.#gate.open) this.#go({ t: "noise", on: false })
    return true
  }
  #send(pcm: Uint8Array): void {
    this.#tail.push(pcm); this.#kept += pcm.byteLength
    while (this.#kept > TAIL) this.#kept -= this.#tail.shift()!.byteLength
    this.#session?.hear(pcm)
  }
  #forget(): void { this.#tail = []; this.#kept = 0 }

  // --- From the host

  /** Words that a person typed while the model speaks for this conversation. */
  typed(item: string, words: string): void { this.#o.told(`Person: ${words}`); this.#go({ t: "typed", u: item, words }) }
  /** A run ended. True when this voice tells it and nobody else has to. */
  ended(id: string): boolean {
    const run = this.#o.store.get("run", id), command = run?.steps.every((s) => s.kind === "command")
    if (!run || run.state === "stopped" || !this.#s.on) return false
    if (!this.answers) { if (command) this.#go({ t: "piece", id: run.item, s: aloud(`${run.title} ${run.state === "done" ? "worked" : "failed"}`, 1) }); return false }
    const steps = run.steps.map((s) => `- ${s.title}: ${s.state}. ${(s.kind === "agent" && s.state === "done" ? this.#o.report(id, s.id) : "") || s.note || ""}`.slice(0, Math.max(200, 3_000 / run.steps.length)))
    this.#go({ t: "news", id, words: `Work ended: "${run.title}", ${run.state}. Tell the person in one sentence, the outcome first. Start nothing.\n${steps.join("\n")}` })
    return run.steps.length > 1 && run.state === "done" && run.steps.some((s) => s.kind === "agent")
  }
  /** Something else wrote in this conversation. The model that speaks should know it. */
  #wrote(id: string, i: Item): void {
    if (i.kind === "say" || (i.kind === "note" && i.meta?.why === "fault")) this.#go({ t: "asked", on: false })
    // The report of a run comes as news.
    if (i.kind === "say" && i.meta?.from === undefined) this.note(`This is on the screen now: ${this.#o.store.text(id).slice(0, 2_000)}`)
  }
  /** Something to know. A session that is not there yet reads it in the conversation. */
  note(words: string): void { if (this.answers && this.#s.line?.ready) this.#session?.note(words) }

  // --- The rules decide, and this does it

  #go(e: Without<Event>, pcm?: Uint8Array): void {
    this.#line.push({ e: { ...e, at: Date.now() } as Event, pcm })
    if (this.#busy || this.#closed) return
    this.#busy = true
    try {
      for (let next = this.#line.shift(); next; next = this.#line.shift()) {
        const quiet = this.#s.quiet, [state, effects] = step(this.#s, next.e)
        this.#s = state; this.#pcm = next.pcm
        if (state.quiet > quiet) this.#reader.hush()
        for (const x of effects) this.#do(x, next.e.at)
      }
    } finally { this.#busy = false }
    this.#show(); this.#arm()
  }
  #show(): void {
    const v = view(this.#s), key = JSON.stringify(v), text = this.#text
    if (key === this.#shown && text === undefined) return
    this.#shown = key; this.#text = undefined
    this.#o.link.frame({ t: "voice", space: this.space, ...v, ...(text === undefined ? {} : { text }) })
  }
  #arm(): void {
    clearTimeout(this.#timer)
    const due = deadline(this.#s)
    if (due !== undefined && !this.#closed) this.#timer = setTimeout(() => this.#go({ t: "tick" }), Math.max(due - Date.now(), 5))
  }
  get #session(): SoundSession | undefined { return this.#live.get(this.#s.line?.epoch ?? -1)?.session }

  #do(x: Effect, at: number): void {
    const { store, link } = this.#o
    switch (x.do) {
      case "open": return this.#open(x.epoch)
      case "close": this.#live.get(x.epoch)?.session.close(); return this.#over(x.epoch)
      case "use": return this.#session?.use(this.#before())
      case "replay": for (const b of this.#tail) this.#session?.hear(b); return
      case "hold": for (const { session } of this.#live.values()) session.hold(x.on); return
      case "commit": return this.#session?.commit(x.u)
      case "clear": return this.#session?.clear()
      case "answer": this.#turns.set(x.turn, { at: x.since }); return this.#session?.answer(x.turn)
      case "tell": this.#turns.set(x.turn, { at }); return this.#session?.tell(x.turn, x.words, x.exact)
      case "cancel": return this.#session?.cancel(x.turn)
      case "truncate": return this.#session?.truncate(x.id, x.ms)
      case "forget": return this.#session?.forget(x.id)
      case "output": return this.#session?.output(x.call, x.value)
      case "typed": return this.#session?.typed(x.words)
      case "play": if (this.#pcm) link.sound(speaker(x.item, x.at, this.#pcm)); return
      case "speak": return link.frame({ t: "speak", space: this.space, item: x.id, n: x.n, s: x.s })
      case "wrote":
        this.#you = this.#mine(() => store.change((tx) => { tx.edit("space", this.space, { at: Date.now() }); return store.add(tx, { scope: this.space, kind: "you", via: "voice" }, x.words) }))
        this.#began.delete(x.u); return this.#o.told(`Person: ${x.words}`)
      case "text": {
        let id = this.#items.get(x.item)
        if (id === undefined) this.#items.set(x.item, id = this.#mine(() => store.change((tx) => store.add(tx, { scope: this.space, kind: "say", via: "voice", live: true, ...(x.ref ? { ref: x.ref } : {}) }))))
        return store.append(id, x.s)
      }
      case "end": {
        const id = this.#items.get(x.item)
        if (id === undefined) return
        this.#items.delete(x.item); this.#o.told(`You: ${store.text(id)}`)
        store.change((tx) => store.finish(tx, id, x.cut ? { meta: { cut: true } } : {})); return
      }
      case "quick": void this.#quick(x.quick); return
      case "perform": void this.#perform(x.call, x.name, x.args); return
      case "fell": return this.#fell(x.fault, x.lost, at)
      case "hand": {
        // Work that began already goes on and is seen on the screen. Asking for it again would do it twice.
        if (x.did.some((name) => ![...this.#o.ops.all.values()].find((o) => o.name === name || outName(o.name) === name)?.reads)) return this.#go({ t: "asked", on: false })
        return this.#o.hand(this.#you, x.words)
      }
      case "back": return this.#o.ended(x.id)
    }
  }
  /** What this voice writes is no news for it. */
  #mine<T>(work: () => T): T { this.#writing = true; try { return work() } finally { this.#writing = false } }

  async #quick(q: Quick): Promise<void> {
    const { store, ops } = this.#o
    let said = q.say
    // All of them start at once, so that a stop never waits for another one.
    for (const r of await Promise.allSettled(q.ops.map((o) => ops.perform(o.op, o.args, { kind: "person", client: "voice" })))) if (r.status === "rejected") {
      if (r.reason instanceof Refusal) said = r.reason.message; else { this.#o.log(`voice: a reflex failed: ${String(r.reason)}`); said = "That did not work. The log of the host says why." }
    }
    if (this.#closed) return
    // The model heard the sentence too. Without an answer in the conversation it would do it again.
    if (said === undefined || said === "") return this.note("The host did what the person said last. Nothing is left to do for it.")
    this.#mine(() => store.change((tx) => store.add(tx, { scope: this.space, kind: "say", via: "voice", meta: { by: "reflex" } }, said)))
    this.#o.told(`You: ${said}`); this.#go({ t: "said", words: aloud(said) })
  }
  async #perform(call: string, name: string, args: Args): Promise<void> {
    const { ops, log } = this.#o, { signal } = this.#abort, op = ops.for("talk").find((o) => outName(o.name) === name)
    const work: Promise<Json> = name === "" ? Promise.resolve({ error: "The arguments were not valid JSON. Call the tool again." }) : !op ? Promise.resolve({ error: "There is no such tool." })
      : ops.perform(op.name, args, { kind: "talk", space: this.space }, undefined, signal).catch((e): Json => { if (e instanceof Refusal) return { error: e.message }; log(`voice: ${op.name} failed: ${String(e)}`); return { error: "Something went wrong in the host." } })
    const soon = await Promise.race([work, Bun.sleep(SLOW).then(() => undefined)])
    this.#go({ t: "result", call, value: soon === undefined ? { note: "It goes on. The person sees it, and you are told when it ends." } : short(soon) })
    if (soon !== undefined) return
    const value = await work
    if (!signal.aborted) this.#go({ t: "news", id: call, words: `${op!.title} has ended: ${JSON.stringify(short(value))} Tell the person in one sentence, or go on with what they wanted.` })
  }

  // --- Sessions

  #open(epoch: number): void {
    const { port, ops, store } = this.#o, space = store.get("space", this.space)
    if (!port.ready()) return this.#go({ t: "gone", epoch, fault: "missing" })
    try {
      const session = port.open({ instructions: PROMPT, tools: tools(ops), hold: this.#s.hold, names: ["Smithers", ...(space ? [space.name] : []), "Claude", "Codex", "Gemini", "diff", "repo"] }, (e) => this.#heard(epoch, e))
      this.#live.set(epoch, { session, at: Date.now(), usd: 0 })
    } catch (e) { this.#o.log(`voice: no session: ${e instanceof Error ? e.name : "error"}`); this.#go({ t: "gone", epoch, fault: "network" }) }
  }
  #heard(epoch: number, e: SoundEvent): void {
    const now = Date.now()
    if (this.#closed) return
    switch (e.t) {
      case "spent": return this.#spent(epoch, e, now)
      case "audio": this.#first(e.turn, now); return this.#go({ t: "audio", epoch, turn: e.turn, id: e.id, samples: e.pcm.byteLength >> 1 }, e.pcm)
      case "call": this.#first(e.turn, now); break
      case "done": this.#turns.delete(e.turn); break
      case "began": this.#began.set(e.u, now); if (this.#began.size > 32) this.#began.delete(this.#began.keys().next().value!); break
      case "final": {
        const quick = e.words?.trim() ? understand(e.words, around(this.#o.store, this.#o.ops, this.space, this.#began.get(e.u) ?? now)) : undefined
        return this.#go({ ...e, epoch, ...(quick ? { quick } : {}) })
      }
      case "gone": this.#over(epoch); break
    }
    this.#go({ ...e, epoch })
  }
  #first(turn: number, now: number): void { const t = this.#turns.get(turn); if (t) t.first ??= now }
  #spent(epoch: number, e: SoundEvent & { t: "spent" }, end: number): void {
    const { meter, port } = this.#o, t = e.turn === undefined ? undefined : this.#turns.get(e.turn), live = this.#live.get(epoch)
    if (e.turn === undefined) { if (live) live.usd += e.usd; return }
    this.#turns.delete(e.turn)
    meter.turn({ role: "voice", agent: port.id, model: port.model, scope: this.space, at: t?.at ?? end, ...(t?.first === undefined ? {} : { first: t.first }), end, in: e.in, out: e.out, usd: e.usd })
  }
  /** Writes how long a session was open and what its recognizer cost. */
  #over(epoch: number): void {
    const live = this.#live.get(epoch), { meter, port } = this.#o
    if (!live) return
    this.#live.delete(epoch)
    meter.turn({ role: "voice session", agent: port.id, model: port.model, scope: this.space, at: live.at, end: Date.now(), in: 0, out: 0, usd: live.usd })
  }
  #fell(fault: Fault, lost: boolean, at: number): void {
    const { store, meter, port, log } = this.#o, able = this.#s.able
    this.#abort.abort(); this.#abort = new AbortController(); this.#turns.clear(); this.#gate.close()
    log(`voice: ${port.id} fell back: ${fault}`)
    meter.turn({ role: "voice", agent: port.id, model: port.model, scope: this.space, at, end: at, in: 0, out: 0, usd: 0, fault })
    const why = { limit: "has no credit left or reached its limit", signin: "did not accept the key", missing: "has no key", network: "lost its connection", busy: "is busy", model: `cannot use the model ${port.model} with this key` }[fault as string] ?? "stopped"
    this.#text = `${port.name} ${why}. ${able ? "The voice of this device goes on." : "You can type."}${lost ? " Please say that again." : ""}`
    // It is read aloud too, by the voice that goes on.
    store.change((tx) => store.add(tx, { scope: this.space, kind: "note", meta: { why: "voice", fault } }, this.#text!))
  }
  /** What was said and done until now, for a session that was not there. */
  #before(): string {
    const { store } = this.#o, { items } = store.page(this.space, undefined, 60)
    const lines = items.flatMap(([, , i, s]) => i.kind === "you" ? [`Person: ${s.slice(0, 600)}`] : i.kind === "say" ? [`${i.meta?.from ? "Agent" : "You"}: ${s.slice(0, 600)}${i.meta?.cut ? " (cut off)" : ""}`] : i.kind === "run" ? [`(Work was started: ${s.slice(0, 120)})`] : [])
    const runs = store.all("run").filter(([, r]) => r.space === this.space && !isOver(r.state)), asks = store.all("ask").filter(([, a]) => a.space === this.space && a.state === "open")
    const now = [...runs.map(([id, r]) => `Running: ${id} "${r.title}". ${r.steps.map((s) => `${s.id} ${s.state}`).join(", ")}.`), ...asks.map(([, a]) => `The person has not answered yet: ${a.title}`)]
    return [lines.length > 0 ? `The conversation before now:\n${lines.join("\n").slice(-12_000)}` : "", now.length > 0 ? `Now:\n${now.join("\n")}` : ""].filter(Boolean).join("\n\n")
  }

  /** Ends everything at once. */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timer); this.#abort.abort(); this.#reader.close(); this.#deaf()
    for (const [epoch, { session }] of [...this.#live]) { session.close(); this.#over(epoch) }
    for (const id of this.#items.values()) this.#o.store.change((tx) => this.#o.store.finish(tx, id, { meta: { cut: true } }))
  }
}
/** A long result would be read again with every answer. */
function short(value: Json): Json { const s = JSON.stringify(value); return s.length <= 12_000 ? value : { part: s.slice(0, 12_000), note: "This is only the first part." } }
