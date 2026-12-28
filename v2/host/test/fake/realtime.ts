/**
 * A provider that hears and speaks, without a model and without the network.
 *
 * It follows the OpenAI Realtime API as it was documented on 2026-12-28
 * (https://developers.openai.com/api/reference/resources/realtime/client-events and /server-events). Whatever
 * the documentation does not allow is written down in `faults`, and a test expects none.
 *
 * Words travel inside of the sound: `speech("stop")` gives samples that this server can read again. So a
 * test proves that the sound itself arrived, complete and in order. The sound of an answer counts its own
 * samples, so a client can prove the same for the way back.
 */
import type { ServerWebSocket } from "bun"

const RATE = 24_000, START = 30_001, END = 30_002, LETTER = 20_000
/** Sound that says these words. It is as loud as a voice. */
export function speech(words: string, ms = 400): Int16Array {
  const bytes = new TextEncoder().encode(words), wave = new Int16Array(Math.max(Math.ceil(ms * RATE / 1000), bytes.length + 2)).map((_, i) => i % 2 ? 9_000 : -9_000)
  wave[0] = START; bytes.forEach((b, i) => { wave[i + 1] = LETTER + b }); wave[wave.length - 1] = END
  return wave
}
/** A quiet room. */
export const silence = (ms: number): Int16Array => new Int16Array(Math.ceil(ms * RATE / 1000)).map((_, i) => i % 2 ? 12 : -12)
/** The sample at a place of an answer. */
export const tone = (at: number): number => (at % 30_000) - 15_000

export type Reply = { say?: string; calls?: { name: string; args: unknown }[]; /** Says this before the calls. */ first?: string }
/** What the model sees: the last words of the person, and everything in the conversation. */
export type Asked = { words: string; results: string[]; instructions?: string; items: readonly Item[]; session: number }
type Item = { id: string; role: "user" | "system" | "assistant" | "call" | "result"; text: string; samples?: number; heard?: number; call?: string }
export type FakeOptions = {
  key?: string; model?: (asked: Asked) => Reply
  /** Milliseconds until the recognizer has the words. */
  late?: number
  /** Milliseconds from one tenth of a second of sound to the next. A real one is faster than the sound too. */
  pace?: number
  /** Seconds that a session lasts. */
  lasts?: number
}
type Socket = ServerWebSocket<{ session: Session }>

export class FakeRealtime {
  readonly faults: string[] = []; readonly sessions: Session[] = []; readonly events: string[] = []
  /** The answer to the next socket and to `GET /v1/models/…`. */
  status = 0
  /** The next answer fails with this. */
  fail: { type: string; code: string } | undefined
  /** The recognizer hears nothing. */
  deaf = false; mute = false
  /** For a test that measures: sound that arrived, and sound that leaves. */
  arrived: ((pcm: Buffer) => void) | undefined; leaves: ((at: number) => void) | undefined
  readonly #server; readonly o: Required<FakeOptions>
  constructor(o: FakeOptions = {}) {
    this.o = { key: "sk-test-secret-1234567890", model: () => ({ say: "Okay." }), late: 5, pace: 1, lasts: 3_600, ...o }
    const fake = this
    this.#server = Bun.serve<{ session: Session }>({
      port: 0, hostname: "127.0.0.1", idleTimeout: 0,
      fetch(request, server) {
        const url = new URL(request.url), auth = request.headers.get("authorization")
        const status = fake.status || (auth === `Bearer ${fake.o.key}` ? 0 : 401)
        if (status) return Response.json({ error: { type: "invalid_request_error", code: "refused", message: `Incorrect API key provided: ${fake.o.key.slice(0, 12)}` } }, { status })
        if (url.pathname.startsWith("/v1/models/")) return Response.json({ id: url.pathname.split("/").at(-1), object: "model" })
        if (url.pathname !== "/v1/realtime" || !url.searchParams.get("model")) { fake.faults.push(`asked for ${url.pathname}`); return new Response(null, { status: 404 }) }
        const session = new Session(fake, fake.sessions.length + 1); fake.sessions.push(session)
        return server.upgrade(request, { data: { session } }) ? undefined : new Response(null, { status: 426 })
      },
      websocket: { maxPayloadLength: 16 << 20, open: (ws: Socket) => ws.data.session.open(ws), message: (ws: Socket, m) => ws.data.session.hear(m), close: (ws: Socket) => ws.data.session.left() }
    })
  }
  get url(): string { return `http://127.0.0.1:${this.#server.port}/v1` }
  get live(): Session[] { return this.sessions.filter((s) => s.alive) }
  /** Everything that any session heard. */
  get heard(): string[] { return this.sessions.flatMap((s) => s.said) }
  close(): void { for (const s of this.sessions) s.end(1001); void this.#server.stop(true) }
}

const isRecord = (x: unknown): x is Record<string, any> => typeof x === "object" && x !== null && !Array.isArray(x)
/** Every field that the documentation names, for the events that a host may send. */
const FIELDS: Record<string, readonly string[]> = {
  "session.update": ["session"], "input_audio_buffer.append": ["audio"], "input_audio_buffer.commit": [], "input_audio_buffer.clear": [], "conversation.item.create": ["item", "previous_item_id"],
  "conversation.item.truncate": ["item_id", "content_index", "audio_end_ms"], "conversation.item.delete": ["item_id"], "response.create": ["response"], "response.cancel": ["response_id"]
}
const SESSION = ["type", "output_modalities", "instructions", "reasoning", "max_output_tokens", "audio", "tools", "tool_choice", "truncation", "prompt", "tracing", "include", "model", "parallel_tool_calls"]
const RESPONSE = ["audio", "conversation", "input", "instructions", "max_output_tokens", "metadata", "output_modalities", "parallel_tool_calls", "prompt", "reasoning", "tool_choice", "tools"]

export class Session {
  alive = false; readonly said: string[] = []; readonly items: Item[] = []; setup: Record<string, any> = {}
  /** Samples that arrived. Silence that is not sent does not count. */
  received = 0; truncated: { item: string; ms: number }[] = []; deleted: string[] = []; notes: string[] = []; responses = 0
  #ws!: Socket; #n = 0; #buffer: number[] = []; #speaking: string | undefined; #silent = 0; #ended = false; #active: { id: string; stop: boolean } | undefined
  constructor(readonly fake: FakeRealtime, readonly number: number) {}

  #send(type: string, body: object = {}): void { if (this.alive) this.#ws.send(JSON.stringify({ type, event_id: `event_${this.number}_${++this.#n}`, ...body })) }
  #id(kind: string): string { return `${kind}_${this.number}x${++this.#n}` }
  #fault(text: string, code = "invalid_value", event?: string): void { this.fake.faults.push(`session ${this.number}: ${text}`); this.error("invalid_request_error", code, event) }
  error(type: string, code: string, event?: string): void { this.#send("error", { error: { type, code, message: `Something about ${this.fake.o.key.slice(0, 14)}`, param: null, event_id: event ?? null } }) }
  /** The provider ends the session. */
  end(code: number): void { if (this.alive) { this.alive = false; if (this.#active) this.#active.stop = true; code === 1006 ? this.#ws.terminate() : this.#ws.close(code, "ended") } }
  left(): void { this.alive = false; if (this.#active) this.#active.stop = true }
  open(ws: Socket): void {
    this.#ws = ws; this.alive = true
    this.#send("session.created", { session: { type: "realtime", id: `sess_${this.number}`, object: "realtime.session", model: "gpt-realtime-2.1", expires_at: Math.floor(Date.now() / 1000) + this.fake.o.lasts } })
  }

  hear(raw: string | Buffer): void {
    if (typeof raw !== "string") return this.#fault("binary frame")
    let e: any
    try { e = JSON.parse(raw) } catch { return this.#fault("not JSON") }
    const fields = FIELDS[e.type]
    if (!fields) return this.#fault(`unknown event ${e.type}`, "invalid_value", e.event_id)
    for (const k of Object.keys(e)) if (k !== "type" && k !== "event_id" && !fields.includes(k)) this.#fault(`${e.type} does not know ${k}`, "unknown_parameter", e.event_id)
    if (e.event_id !== undefined && (typeof e.event_id !== "string" || e.event_id.length > 512)) this.#fault("bad event_id")
    if (e.type !== "input_audio_buffer.append") this.fake.events.push(`${this.number} ${e.type}`)
    if (this.setup.type === undefined && e.type !== "session.update") this.#fault(`${e.type} before the setup`)
    switch (e.type) {
      case "session.update": return this.#update(e.session, e.event_id)
      case "input_audio_buffer.append": {
        if (typeof e.audio !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(e.audio)) return this.#fault("audio is not base64")
        const b = Buffer.from(e.audio, "base64")
        if (b.length % 2) return this.#fault("half a sample")
        this.fake.arrived?.(b)
        for (let i = 0; i < b.length; i += 2) this.#sample(b.readInt16LE(i))
        return
      }
      case "input_audio_buffer.commit": {
        if (this.setup.audio?.input?.turn_detection) this.#fault("commit while the provider finds the turns")
        if (this.#buffer.length < RATE / 10) return this.error("invalid_request_error", "input_audio_buffer_commit_empty", e.event_id)
        const id = this.#id("item"); this.#commit(id); return
      }
      case "input_audio_buffer.clear": this.#buffer = []; this.#speaking = undefined; this.#ended = false; return this.#send("input_audio_buffer.cleared")
      case "conversation.item.create": return this.#create(e.item, e.event_id)
      case "conversation.item.truncate": {
        const item = this.items.find((i) => i.id === e.item_id)
        if (!item || item.role !== "assistant" || e.content_index !== 0 || !Number.isInteger(e.audio_end_ms) || e.audio_end_ms < 0) return this.#fault(`truncate of ${item?.role ?? "nothing"} at ${e.audio_end_ms}`)
        if (e.audio_end_ms > (item.samples ?? 0) / (RATE / 1000)) return this.#fault(`truncate at ${e.audio_end_ms} ms of ${(item.samples ?? 0) / 24} ms`)
        item.heard = e.audio_end_ms; item.text = ""; this.truncated.push({ item: item.id, ms: e.audio_end_ms })
        return this.#send("conversation.item.truncated", { item_id: item.id, content_index: 0, audio_end_ms: e.audio_end_ms })
      }
      case "conversation.item.delete": {
        const at = this.items.findIndex((i) => i.id === e.item_id)
        if (at < 0) return this.#fault(`delete of ${e.item_id}`)
        this.deleted.push(e.item_id); this.items.splice(at, 1); return this.#send("conversation.item.deleted", { item_id: e.item_id })
      }
      case "response.create": return void this.#respond(e.response ?? {}, e.event_id)
      case "response.cancel":
        if (!this.#active || (e.response_id !== undefined && e.response_id !== this.#active.id)) return this.error("invalid_request_error", "response_cancel_not_active", e.event_id)
        this.#active.stop = true; return
    }
  }

  #update(s: any, event?: string): void {
    if (!isRecord(s) || s.type !== "realtime") return this.#fault("a session needs its type", "missing_required_parameter", event)
    for (const k of Object.keys(s)) if (!SESSION.includes(k)) this.#fault(`the session does not know ${k}`, "unknown_parameter", event)
    const input = s.audio?.input, vad = input?.turn_detection
    for (const f of [input?.format, s.audio?.output?.format]) if (f && (f.type !== "audio/pcm" || f.rate !== RATE)) this.#fault("the wrong format")
    if (vad && (vad.type === "semantic_vad" ? !["low", "medium", "high", "auto"].includes(vad.eagerness) : vad.type !== "server_vad")) this.#fault("the wrong turn detection")
    if (input?.transcription && input.transcription.model !== "gpt-transcribe") this.#fault("this recognizer does not work with turn detection")
    if (input?.transcription?.keywords?.some((k: unknown) => typeof k !== "string" || k === "" || /[<>\r\n]/.test(k))) return this.#fault("a keyword that the API refuses", "invalid_value", event)
    if (s.tools) for (const t of s.tools) if (t.type !== "function" || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name) || typeof t.description !== "string" || t.parameters?.type !== "object") this.#fault(`the tool ${t.name}`)
    const old = this.setup.audio
    this.setup = { ...this.setup, ...s, audio: { input: { ...old?.input, ...input }, output: { ...old?.output, ...s.audio?.output } } }
    this.#send("session.updated", { session: this.setup })
  }
  #create(item: any, event?: string): void {
    const id = this.#id("item")
    if (item?.type === "message") {
      if (!["user", "system"].includes(item.role) || !Array.isArray(item.content) || item.content.some((c: any) => c.type !== "input_text" || typeof c.text !== "string")) return this.#fault("a message", "invalid_value", event)
      const text = item.content.map((c: any) => c.text).join("\n"); this.items.push({ id, role: item.role, text }); if (item.role === "system") this.notes.push(text)
    } else if (item?.type === "function_call_output") {
      const call = this.items.find((i) => i.role === "call" && i.call === item.call_id)
      if (!call || typeof item.output !== "string" || this.items.some((i) => i.role === "result" && i.call === item.call_id)) return this.#fault(`a result for ${item.call_id}`, "invalid_value", event)
      this.items.push({ id, role: "result", text: item.output, call: item.call_id })
    } else return this.#fault("an item")
    this.#send("conversation.item.added", { item: { id, ...item } }); this.#send("conversation.item.done", { item: { id, ...item } })
  }

  // --- Hearing

  #sample(v: number): void {
    this.received++; this.#buffer.push(v)
    if (!this.setup.audio?.input?.turn_detection) return
    if (v === START && this.#speaking === undefined) { this.#speaking = this.#id("item"); this.#ended = false; this.#buffer = [v]; this.#send("input_audio_buffer.speech_started", { audio_start_ms: Math.floor(this.received / 24), item_id: this.#speaking }); return }
    if (v === END) { this.#ended = true; this.#silent = 0; return }
    if (this.#speaking === undefined) { if (this.#buffer.length > RATE) this.#buffer.splice(0, RATE / 2); return }
    this.#silent = Math.abs(v) < 200 ? this.#silent + 1 : 0
    // A real one waits for silence too. Without it the sentence never ends.
    if (this.#ended && this.#silent >= RATE / 2) { const id = this.#speaking; this.#speaking = undefined; this.#send("input_audio_buffer.speech_stopped", { audio_end_ms: Math.floor(this.received / 24), item_id: id }); this.#commit(id) }
  }
  #commit(id: string): void {
    const wave = this.#buffer, from = wave.indexOf(START), to = wave.indexOf(END, from); this.#buffer = []
    const words = from < 0 ? "" : Buffer.from(wave.slice(from + 1, to < 0 ? undefined : to).filter((v) => v >= LETTER && v < LETTER + 256).map((v) => v - LETTER)).toString("utf8")
    const last = this.items.at(-1)?.id ?? null
    this.said.push(words); this.items.push({ id, role: "user", text: words })
    this.#send("input_audio_buffer.committed", { item_id: id, previous_item_id: last }); this.#send("conversation.item.added", { item: { id, type: "message", role: "user" } }); this.#send("conversation.item.done", { item: { id, type: "message", role: "user" } })
    setTimeout(() => {
      if (this.fake.deaf) return this.#send("conversation.item.input_audio_transcription.failed", { item_id: id, content_index: 0, error: { type: "transcription_error", code: "failed", message: "no" } })
      const half = Math.ceil(words.length / 2)
      for (const delta of [words.slice(0, half), words.slice(half)]) if (delta) this.#send("conversation.item.input_audio_transcription.delta", { item_id: id, content_index: 0, delta })
      this.#send("conversation.item.input_audio_transcription.completed", { item_id: id, content_index: 0, transcript: words, usage: { type: "duration", seconds: wave.length / RATE } })
    }, this.fake.o.late)
  }

  // --- Speaking

  async #respond(r: any, event?: string): Promise<void> {
    if (this.#active) return this.#fault("two answers at once", "conversation_already_has_active_response", event)
    for (const k of Object.keys(r)) if (!RESPONSE.includes(k)) this.#fault(`the answer does not know ${k}`, "unknown_parameter", event)
    if (r.metadata && Object.entries(r.metadata).some(([k, v]) => k.length > 64 || typeof v !== "string" || v.length > 512)) this.#fault("metadata")
    if (this.fake.mute) return
    const id = this.#id("resp"), me = this.#active = { id, stop: false }, output: any[] = [], metadata = r.metadata ?? null; this.responses++
    this.#send("response.created", { response: { id, object: "realtime.response", status: "in_progress", metadata, output: [] } })
    const end = (status: string, details: object | null = null, out = 0) => {
      this.#active = undefined
      this.#send("response.done", { response: { id, object: "realtime.response", status, status_details: details, metadata, output, usage: { total_tokens: 1100 + out, input_tokens: 1000, output_tokens: 100 + out, input_token_details: { text_tokens: 700, audio_tokens: 300, cached_tokens: 500, cached_tokens_details: { text_tokens: 400, audio_tokens: 100 } }, output_token_details: { text_tokens: 40, audio_tokens: 60 + out } } } })
    }
    const fail = this.fake.fail
    if (fail) { this.fake.fail = undefined; await Bun.sleep(this.fake.o.late * 4); return end("failed", { type: "failed", error: fail }) }
    const user = this.items.findLastIndex((i) => i.role === "user"), results = this.items.slice(user + 1).filter((i) => i.role === "result").map((i) => i.text)
    const exact = /^Say exactly the following and nothing else:\n([\s\S]*)$/.exec(r.instructions ?? "")?.[1]
    const reply = exact !== undefined ? { say: exact } : this.fake.o.model({ words: this.items[user]?.text ?? "", results, items: this.items, session: this.number, ...(r.instructions ? { instructions: r.instructions } : {}) })
    if (reply.first && !await this.#talk(me, reply.first, output)) return end("cancelled", { type: "cancelled", reason: "client_cancelled" })
    if (!r.tools || r.tools.length > 0) for (const c of reply.calls ?? []) {
      const item = { id: this.#id("item"), type: "function_call", status: "completed", name: c.name, call_id: this.#id("call"), arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) }
      if (!(this.setup.tools as any[]).some((t) => t.name === c.name)) this.fake.faults.push(`the script calls ${c.name}, which is no tool`)
      this.items.push({ id: item.id, role: "call", text: item.arguments, call: item.call_id })
      this.#send("response.output_item.added", { response_id: id, output_index: output.length, item: { ...item, status: "in_progress", arguments: "" } }); this.#send("response.function_call_arguments.delta", { response_id: id, item_id: item.id, call_id: item.call_id, delta: item.arguments }); this.#send("response.function_call_arguments.done", { response_id: id, item_id: item.id, call_id: item.call_id, name: c.name, arguments: item.arguments })
      this.#send("response.output_item.done", { response_id: id, output_index: output.length, item }); output.push(item)
    }
    if (reply.say && !(reply.calls?.length) && !await this.#talk(me, reply.say, output)) return end("cancelled", { type: "cancelled", reason: "client_cancelled" })
    end("completed")
  }
  /** Sends the words and their sound, a tenth of a second at a time. False when it was cut off. */
  async #talk(me: { id: string; stop: boolean }, words: string, output: any[]): Promise<boolean> {
    const item: Item = { id: this.#id("item"), role: "assistant", text: words, samples: 0 }, total = Math.max(Math.round(words.length / 15 * RATE / 2400), 1) * 2400, base = { response_id: me.id, item_id: item.id, output_index: output.length, content_index: 0 }
    this.items.push(item)
    this.#send("response.output_item.added", { response_id: me.id, output_index: output.length, item: { id: item.id, type: "message", role: "assistant", status: "in_progress" } })
    // The words are ahead of the sound, as they are in the real one.
    const parts = words.match(/\S+\s*/g) ?? []
    for (let at = 0; at < total; at += 2400) {
      if (me.stop || !this.alive) { output.push({ id: item.id, type: "message", role: "assistant", status: "incomplete" }); return false }
      for (const delta of parts.splice(0, 3)) this.#send("response.output_audio_transcript.delta", { ...base, delta })
      const pcm = Buffer.alloc(4800); for (let i = 0; i < 2400; i++) pcm.writeInt16LE(tone(at + i), i * 2)
      item.samples = at + 2400; this.fake.leaves?.(at); this.#send("response.output_audio.delta", { ...base, delta: pcm.toString("base64") })
      await Bun.sleep(this.fake.o.pace)
    }
    if (parts.length > 0) this.#send("response.output_audio_transcript.delta", { ...base, delta: parts.join("") })
    this.#send("response.output_audio.done", base); this.#send("response.output_audio_transcript.done", { ...base, transcript: words })
    const done = { id: item.id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_audio", transcript: words }] }
    this.#send("response.output_item.done", { response_id: me.id, output_index: output.length, item: done }); output.push(done)
    return true
  }
}
