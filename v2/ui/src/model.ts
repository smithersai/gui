/**
 * What a surface reads and what it can do. This is the whole contract between the pixels and the rest.
 *
 * A surface subscribes with `watch` and is called at most once for each frame. Everything it reads is
 * the host's truth as the core holds it. A row keeps its object until it changes.
 */
import { Core, type TableName, type Timeline } from "./core.ts"
import { Link } from "./link.ts"
import type { Platform, Stop } from "./platform.ts"
import { Voice } from "./voice.ts"

export type State = "queued" | "working" | "waiting" | "done" | "failed" | "stopped" | "unknown"
export type Space = { name: string; folder: string; branch: string; at: number }
export type Step = { id: string; title: string; kind: "agent" | "command" | "op" | "ask"; state: State; needs: string[]; role?: string; agent?: string; model?: string; effort?: string; note?: string; add?: number; del?: number; at?: number; end?: number }
export type Run = { space: string; item: string; title: string; state: State; at: number; end?: number; steps: Step[]; note?: string; /** Its changes to the folder can be taken back. */ undo?: boolean }
export type Place = "hidden" | "inline" | "side" | "full"
export type View = { space: string; kind: "diff" | "file" | "term" | "app" | "web" | "watch"; title: string; key: string; place: Place; rev: number; at: number; data: Record<string, any> }
export type Choice = { id: string; label: string; style?: "main" | "plain" | "danger" }
export type Ask = { space: string; run?: string; step?: string; title: string; body: string; choices: Choice[]; subject: string; state: "open" | "answered" | "stale"; answer?: string; note?: string; seen?: number; done?: number; at: number }
export type Agent = { name: string; at: number; state: "ready" | "cooling" | "signedout" | "missing" | "checking"; used?: number; until?: number; models: { id: string; name: string; efforts: string[] }[]; why?: string; version?: string }
export type Route = { title: string; at: number; use: { agent: string; model: string; effort?: string }[]; pinned: boolean }
export type Plugin = { name: string; at: number; version: string; state: "on" | "off" | "failed" | "starting"; about: string; ops: { name: string; title: string }[]; why?: string }
export type Item = { scope: string; n: number; kind: "you" | "say" | "run" | "view" | "ask" | "note" | "tool"; len: number; live: boolean; at: number; ref?: string; via?: "text" | "voice" | "mcp"; cid?: string; meta?: Record<string, any>; /** Only on words that wait or were refused. See `failure`. */ op?: number }
export type Operation = { name: string; title: string; about: string; args: any; reads: boolean }
export type Rows = { space: Space; run: Run; view: View; ask: Ask; agent: Agent; route: Route; plugin: Plugin }
type Entry<T> = readonly [id: string, row: T]

export const isOver = (s: State): boolean => s === "done" || s === "failed" || s === "stopped" || s === "unknown"
/** The host said no. `message` is a sentence for the person, `code` is for the program. */
export class Refused extends Error { constructor(readonly code: string, text: string) { super(text) } }

/** The bytes of one shell, as they arrive. `reset` means: clear the screen first. */
export type TerminalSink = { write(data: Uint8Array): void; reset(): void }

export class Model {
  readonly #watchers = new Set<() => void>()
  readonly #waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void; words?: true }>()
  readonly #terminals = new Map<number, { view: string; at: number; sink: TerminalSink }>()
  readonly #attached = new Map<string, { sink: TerminalSink; cols: number; rows: number; terminal?: number; at?: number }>()
  readonly #timelines = new Map<string, Timeline>()
  readonly link: Link
  /** The microphone and the spoken answer. */
  readonly voice: Voice
  #due: Stop | undefined
  #live = false
  /** Why the host does not want this client. The surface asks for a new token or a reload. */
  refused: "token" | "version" | undefined

  readonly #url: string; readonly #token: string
  private constructor(readonly core: Core, readonly platform: Platform, url: string, token: string, socket?: (url: string) => WebSocket) {
    this.#url = url; this.#token = token
    this.link = new Link({ url, token, core, changed: () => this.#changed(), bytes: (t, at, b) => this.#bytes(t, at, b), refused: (why) => { this.refused = why; this.#changed() }, voice: (f) => this.voice.frame(f), sound: (b) => this.voice.sound(b), ...(socket ? { socket } : {}) })
    this.voice = new Voice(this)
  }
  static async open(o: { platform: Platform; wasm: Response | Promise<Response> | BufferSource; url: string; token: string; socket?: (url: string) => WebSocket }): Promise<Model> {
    const m = new Model(await Core.load(o.wasm, crypto.getRandomValues(new Uint8Array(16))), o.platform, o.url, o.token, o.socket)
    m.link.open(); o.platform.watch((visible) => { if (visible) m.link.now() })
    return m
  }

  #changed(): void {
    for (const [op, w] of this.#waiting) { const r = this.core.result(op); if (r === undefined) continue; this.#waiting.delete(op); if (r.ok || !w.words) this.core.forget(op); r.ok ? w.ok(r.value) : w.no(new Refused(r.code, r.text)) }
    const live = this.core.link === "live"
    // A shell goes on where this client stopped reading.
    if (live && !this.#live) for (const [view, a] of this.#attached) void this.#attach(view, a)
    if (live && !this.#live) this.voice.again()
    this.#live = live
    this.draw()
  }
  /** @internal Something that is drawn changed. */
  draw(): void {
    this.#due ??= this.platform.frame(() => { this.#due = undefined; for (const w of [...this.#watchers]) w() })
  }
  /** Calls `draw` once now and then after changes, at most once for each frame. */
  watch(draw: () => void): Stop { this.#watchers.add(draw); draw(); return () => { this.#watchers.delete(draw) } }

  // --- What is

  get connection(): "closed" | "opening" | "live" { return this.core.link }
  get host(): { name: string; version: string; cloud: boolean } | undefined { return this.core.welcome?.host }
  get operations(): readonly Operation[] { return this.core.welcome?.ops ?? [] }
  table<T extends TableName>(name: T): readonly Entry<Rows[T]>[] { return this.core.table(name) as readonly Entry<Rows[T]>[] }
  get<T extends TableName>(name: T, id: string): Rows[T] | undefined { return this.table(name).find((r) => r[0] === id)?.[1] }
  /** The rows of a conversation or of `RUN/STEP`. It stays open until `leave`. */
  timeline(scope: string): Timeline { let t = this.#timelines.get(scope); if (!t) { this.#timelines.set(scope, t = this.core.timeline(scope)); this.link.flush() } return t }
  /** Asks for older rows. True when more were asked for. */
  more(scope: string): boolean { const asked = this.#timelines.get(scope)?.more() ?? false; this.link.flush(); return asked }
  /** Gives the host a file that a person dropped or pasted. The path belongs in the words that follow. */
  async give(name: string, bytes: Blob): Promise<string> {
    const u = new URL(this.#url.replace(/^ws/, "http")); u.pathname = "/file"; u.search = new URLSearchParams({ name }).toString()
    const r = await fetch(u, { method: "POST", body: bytes, headers: { authorization: `Bearer ${this.#token}` } })
    if (!r.ok) throw new Refused("file", r.status === 413 ? "The file is larger than 32 MB." : await r.text())
    return ((await r.json()) as { path: string }).path
  }
  leave(scope: string): void { this.#timelines.get(scope)?.close(); this.#timelines.delete(scope); this.link.flush() }

  /** What a person has to look at, most urgent first. */
  attention(space: string): { asks: Entry<Ask>[]; working: Entry<Run>[]; side: Entry<View> | undefined; full: Entry<View> | undefined } {
    const views = this.table("view").filter(([, v]) => v.space === space)
    return { asks: this.table("ask").filter(([, a]) => a.space === space && a.state === "open"), working: this.table("run").filter(([, r]) => r.space === space && !isOver(r.state)), side: views.find(([, v]) => v.place === "side"), full: views.find(([, v]) => v.place === "full") }
  }

  // --- What a person can do

  op<R = any>(name: string, args: object = {}): Promise<R> {
    const op = this.core.op(name, args); this.link.flush()
    if (op === 0) return Promise.reject(new Refused("full", "Too many requests are waiting. Try again when the host is back."))
    return new Promise((ok, no) => { this.#waiting.set(op, { ok, no }) })
  }
  /** Shows the words at once and sends them. They wait in the core when the host is away. */
  say(space: string, words: string, via: "text" | "voice" = "text"): Promise<{ item: string }> {
    const op = this.core.say(this.timeline(space).handle, words, via); this.link.flush(); this.#changed()
    if (op === 0) return Promise.reject(new Refused("full", "Too many messages are waiting. Try again when the host is back."))
    return new Promise((ok, no) => { this.#waiting.set(op, { ok, no, words: true }) })
  }
  /** Why a message was not taken. Its row stays, and `item.op` is the number to give here. */
  failure(op: number): string | undefined { const r = this.core.result(op); return r && !r.ok ? r.text : undefined }
  /** Removes the row of a message that was not taken. To try again, `say` its words after this. */
  dismiss(op: number): void { this.core.forget(op); this.#changed() }
  answer(id: string, choice: string): Promise<unknown> { return this.op("answer", { ask: id, choice, subject: this.get("ask", id)?.subject ?? "" }) }
  seen(id: string): void { const a = this.get("ask", id); if (a?.state === "open" && a.seen === undefined) void this.op("seen", { ask: id, subject: a.subject }).catch(() => {}) }

  // --- Terminals

  /** Connects a drawn terminal to its shell and keeps it connected. */
  attach(view: string, sink: TerminalSink, cols: number, rows: number): Stop {
    const a: { sink: TerminalSink; cols: number; rows: number; terminal?: number; at?: number } = { sink, cols, rows }
    this.#attached.set(view, a)
    if (this.#live) void this.#attach(view, a)
    return () => { if (this.#attached.get(view) !== a) return; this.#attached.delete(view); if (a.terminal !== undefined) this.#terminals.delete(a.terminal); void this.op("term.detach", { view }).catch(() => {}) }
  }
  async #attach(view: string, a: { sink: TerminalSink; cols: number; rows: number; terminal?: number; at?: number }): Promise<void> {
    const held = a.terminal === undefined ? undefined : this.#terminals.get(a.terminal)
    try {
      const r = await this.op<{ terminal: number; from: number }>("term.attach", { view, cols: a.cols, rows: a.rows, ...(held ? { terminal: a.terminal, from: held.at } : {}) })
      if (this.#attached.get(view) !== a) return
      if (!held || r.terminal !== a.terminal || r.from !== held.at) a.sink.reset()
      a.terminal = r.terminal; this.#terminals.set(r.terminal, { view, at: r.from, sink: a.sink })
    } catch (e) { if (!(e instanceof Refused)) throw e }
  }
  #bytes(terminal: number, offset: number, data: Uint8Array): void {
    const t = this.#terminals.get(terminal)
    if (!t) return
    if (offset > t.at) t.sink.reset()
    const skip = Math.max(t.at - offset, 0)
    if (skip < data.length) t.sink.write(data.subarray(skip))
    t.at = Math.max(t.at, offset + data.length)
  }
  type(view: string, bytes: Uint8Array): void {
    const id = this.#attached.get(view)?.terminal
    if (id === undefined) return
    const f = new Uint8Array(5 + bytes.length); f[0] = 1; new DataView(f.buffer).setUint32(1, id, true); f.set(bytes, 5); this.link.send(f)
  }
  resize(view: string, cols: number, rows: number): void { const a = this.#attached.get(view); if (!a || (a.cols === cols && a.rows === rows)) return; a.cols = cols; a.rows = rows; void this.op("term.resize", { view, cols, rows }).catch(() => {}) }

  close(): void { this.link.close(); this.#due?.() }
}
