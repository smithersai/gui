/**
 * ChatGPT voice through the OpenAI Realtime API.
 *
 * Read on 2026-12-28: https://developers.openai.com/api/docs/guides/realtime-conversations and
 * https://developers.openai.com/api/reference/resources/realtime/client-events and /server-events.
 *
 * The person's own key stays in this file. What the provider writes in an error can repeat a part of the
 * key, so its sentences go nowhere: the host knows an error by its code and has its own words for it.
 *
 * `create_response` and `interrupt_response` are off. The provider reports speech and the host decides
 * (see step.ts). It costs one way to the provider and back for each answer.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Args, Fault, Json } from "../wire.ts"
import type { Setup, SoundEvent, SoundPort, SoundSession } from "./port.ts"

export const MODEL = "gpt-realtime-2.1", RECOGNIZER = "gpt-transcribe"
/** Dollars for a million tokens, from https://developers.openai.com/api/docs/models/gpt-realtime-2.1, and for a minute of the recognizer. */
type Price = { text: [input: number, cached: number, output: number]; audio: [input: number, cached: number, output: number] }
const PRICES: Record<string, Price> = { "gpt-realtime-2.1": { text: [4, 0.4, 24], audio: [32, 0.4, 64] }, "gpt-realtime-2.1-mini": { text: [0.6, 0.06, 2.4], audio: [10, 0.3, 20] } }
const MINUTE_USD = 0.0045

export type OpenAiOptions = { data: string; env?: Record<string, string | undefined>; log?: (text: string) => void }
export function openai({ data, env = process.env, log = () => {} }: OpenAiOptions): SoundPort {
  // Both are read each time, so a key that is added while the host runs works at once.
  const key = (): string => {
    const file = join(data, "openai-key")
    return env.OPENAI_API_KEY?.trim() || (existsSync(file) ? readFileSync(file, "utf8").trim() : "")
  }
  const base = (env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, ""), model = env.SMITHERS_VOICE_MODEL?.trim() || MODEL
  return { id: "openai", name: "ChatGPT voice", model, ready: () => key() !== "", open: (setup, on) => new Session(base, model, key(), setup, on, log) }
}

/** The faults that end a session. All others are about one event, and the session goes on. */
function faultOf(e: { type?: unknown; code?: unknown } | null | undefined): Fault | "ended" | undefined {
  const all = `${String(e?.type ?? "")} ${String(e?.code ?? "")}`
  if (/session_expired/.test(all)) return "ended"
  if (/quota|credit_balance|spend_limit|usage_limit|billing|rate_limit|slow_down/.test(all)) return "limit"
  if (/invalid_api_key|authentication|permission/.test(all)) return "signin"
  if (/model_not_found/.test(all)) return "model"
  return /server_error|overloaded/.test(all) ? "busy" : undefined
}
const record = (x: unknown): Args | undefined => { try { const v = typeof x === "string" ? JSON.parse(x === "" ? "{}" : x) : undefined; return typeof v === "object" && v !== null && !Array.isArray(v) ? v as Args : undefined } catch { return undefined } }

class Session implements SoundSession {
  readonly #ws: WebSocket
  /** What waits until the session has the conversation. */
  #wait: string[] | undefined = []
  #ready = false; #over = false
  /** The provider's ids of answers and sentences, and ours. */
  readonly #turns = new Map<string, number>()
  readonly #commits: string[] = []
  readonly #names = new Map<string, string>()
  readonly #words = new Map<string, string>()

  constructor(readonly base: string, readonly model: string, readonly key: string, readonly setup: Setup, readonly on: (e: SoundEvent) => void, readonly log: (text: string) => void) {
    this.#ws = new WebSocket(`${base.replace(/^http/, "ws")}/realtime?model=${encodeURIComponent(model)}`, { headers: { authorization: `Bearer ${key}` } } as unknown as string[])
    this.#ws.onmessage = (m) => { if (!this.#over && typeof m.data === "string") this.#hear(m.data) }
    this.#ws.onclose = (c) => { if (!this.#over) void this.#closed(c.code) }
    this.#ws.onerror = () => {}
  }

  // --- To the provider

  #send(e: { type: string } & Record<string, unknown>, now = false): void {
    if (this.#over) return
    const s = JSON.stringify(e)
    if (this.#wait && !now) this.#wait.push(s); else if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(s)
  }
  #listen(hold: boolean): object | null { return hold ? null : { type: "semantic_vad", eagerness: "auto", create_response: false, interrupt_response: false } }
  #configure(): void {
    // One keyword with an angle bracket or a new line would refuse the whole session, and a folder can have any name.
    this.#send({
      type: "session.update", event_id: "setup", session: {
        type: "realtime", output_modalities: ["audio"], instructions: this.setup.instructions, reasoning: { effort: "low" }, max_output_tokens: 4096,
        audio: {
          input: { format: { type: "audio/pcm", rate: 24_000 }, noise_reduction: { type: "far_field" }, transcription: { model: RECOGNIZER, keywords: this.setup.names.map((n) => n.replace(/[<>\s]+/g, " ").trim()).filter(Boolean) }, turn_detection: this.#listen(this.setup.hold) },
          output: { format: { type: "audio/pcm", rate: 24_000 }, voice: "marin" }
        },
        tools: this.setup.tools.map((t) => ({ type: "function", name: t.name, description: t.about, parameters: t.args })), tool_choice: "auto",
        // Every answer reads the conversation again. This keeps an hour of talk from costing more with each sentence.
        truncation: { type: "retention_ratio", retention_ratio: 0.8, token_limits: { post_instructions: 12_000 } }
      }
    }, true)
  }
  #message(role: "user" | "system", text: string, now = false): void { this.#send({ type: "conversation.item.create", item: { type: "message", role, content: [{ type: "input_text", text }] } }, now) }

  use(before: string): void {
    if (before !== "") this.#message("system", before, true)
    const wait = this.#wait ?? []
    this.#wait = undefined
    for (const s of wait) if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(s)
  }
  /** This runs fifty times a second, so it builds its one line by hand. Base64 needs no escapes. */
  hear(pcm: Uint8Array): void {
    if (this.#over) return
    const s = `{"type":"input_audio_buffer.append","audio":"${Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64")}"}`
    if (this.#wait) this.#wait.push(s); else if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(s)
  }
  hold(on: boolean): void { this.#send({ type: "session.update", session: { type: "realtime", audio: { input: { turn_detection: this.#listen(on) } } } }) }
  commit(u: string): void { this.#commits.push(u); this.#send({ type: "input_audio_buffer.commit", event_id: `commit ${u}` }) }
  clear(): void { this.#send({ type: "input_audio_buffer.clear" }) }
  note(words: string): void { this.#message("system", words) }
  typed(words: string): void { this.#message("user", words) }
  answer(turn: number): void { this.#send({ type: "response.create", event_id: `turn ${turn}`, response: { metadata: { turn: String(turn) } } }) }
  tell(turn: number, words: string, exact: boolean): void {
    if (!exact) this.#message("system", words)
    this.#send({
      type: "response.create", event_id: `turn ${turn}`,
      response: { metadata: { turn: String(turn) }, tools: [], tool_choice: "none", ...(exact ? { input: [], instructions: `Say exactly the following and nothing else:\n${words}` } : {}) }
    })
  }
  cancel(turn: number): void {
    const id = [...this.#turns].find(([, n]) => n === turn)?.[0]
    this.#send({ type: "response.cancel", event_id: `cancel ${turn}`, ...(id ? { response_id: id } : {}) })
  }
  truncate(id: string, ms: number): void { this.#send({ type: "conversation.item.truncate", item_id: id, content_index: 0, audio_end_ms: ms }) }
  forget(id: string): void { this.#send({ type: "conversation.item.delete", item_id: id }) }
  output(call: string, value: Json): void { this.#send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: call, output: JSON.stringify(value) } }) }
  close(): void { if (this.#over) return; this.#over = true; this.#wait = undefined; this.#ws.close(1000) }

  // --- From the provider

  #hear(raw: string): void {
    let e: any
    try { e = JSON.parse(raw) } catch { return }
    const turn = this.#turns.get(e.response_id), u = this.#names.get(e.item_id) ?? String(e.item_id ?? "")
    switch (e.type) {
      case "session.created": this.#left = typeof e.session?.expires_at === "number" ? e.session.expires_at * 1000 - Date.now() : undefined; return this.#configure()
      case "session.updated":
        if (!this.#ready) { this.#ready = true; this.on({ t: "ready", ...(this.#left !== undefined && this.#left > 0 ? { left: this.#left } : {}) }) }
        return
      case "input_audio_buffer.speech_started": return this.on({ t: "began", u })
      // The sentence is in the conversation only now, so an answer can be asked for only now.
      case "input_audio_buffer.committed": {
        const ours = this.#commits.shift()
        if (ours === undefined) return this.on({ t: "ended", u })
        this.#names.set(e.item_id, ours); return
      }
      case "conversation.item.input_audio_transcription.delta": { const words = (this.#words.get(u) ?? "") + String(e.delta ?? ""); this.#words.set(u, words); return this.on({ t: "interim", u, words }) }
      case "conversation.item.input_audio_transcription.completed": {
        this.#words.delete(u); this.on({ t: "final", u, words: String(e.transcript ?? "") })
        const spent = e.usage?.type === "duration" ? Number(e.usage.seconds) || 0 : 0
        if (spent > 0) this.on({ t: "spent", in: 0, out: 0, usd: spent / 60 * MINUTE_USD })
        return
      }
      case "conversation.item.input_audio_transcription.failed": this.#words.delete(u); return this.on({ t: "final", u })
      case "response.created": {
        const n = Number(e.response?.metadata?.turn)
        if (!Number.isSafeInteger(n) || n <= 0) return
        this.#turns.set(e.response.id, n)
        if (this.#turns.size > 32) this.#turns.delete(this.#turns.keys().next().value!)
        return this.on({ t: "live", turn: n })
      }
      case "response.output_audio.delta": if (turn !== undefined && typeof e.delta === "string") this.on({ t: "audio", turn, id: e.item_id, pcm: Buffer.from(e.delta, "base64") }); return
      case "response.output_audio_transcript.delta": if (turn !== undefined) this.on({ t: "text", turn, id: e.item_id, s: String(e.delta ?? "") }); return
      case "response.output_item.done": if (turn !== undefined) this.#called(turn, e.item); return
      case "response.done": return this.#done(e.response)
      case "error": return this.#failed(e.error)
    }
  }
  #left: number | undefined
  /** A call that was cut off has arguments that are not complete, so only a completed one counts. */
  #called(turn: number, item: any): void {
    if (item?.type !== "function_call" || item.status !== "completed" || typeof item.call_id !== "string") return
    const args = record(item.arguments)
    this.on({ t: "call", turn, call: item.call_id, name: String(item.name ?? ""), ...(args ? { args } : {}) })
  }
  #done(r: any): void {
    const turn = this.#turns.get(r?.id)
    if (turn === undefined) return
    // The end repeats every call. The host does each one once.
    for (const item of r.output ?? []) this.#called(turn, item)
    const spent = r.usage && this.#cost(r.usage)
    if (spent) this.on({ t: "spent", turn, ...spent })
    if (r.status === "failed") {
      const error = r.status_details?.error, fault = faultOf(error)
      this.#note("answer", error)
      if (fault) return this.#gone(fault)
      return this.on({ t: "done", turn, again: true })
    }
    this.on({ t: "done", turn })
  }
  #cost(u: any): { in: number; out: number; usd: number } {
    const p = PRICES[this.model], n = (x: unknown) => Number(x) || 0, i = u.input_token_details ?? {}, c = i.cached_tokens_details ?? {}, o = u.output_token_details ?? {}
    // Cached tokens are a part of the input tokens, so they are taken out before they are counted at their own price.
    const usd = !p ? 0 : (Math.max(n(i.text_tokens) - n(c.text_tokens), 0) * p.text[0] + n(c.text_tokens) * p.text[1] + n(o.text_tokens) * p.text[2] + Math.max(n(i.audio_tokens) - n(c.audio_tokens), 0) * p.audio[0] + n(c.audio_tokens) * p.audio[1] + n(o.audio_tokens) * p.audio[2]) / 1e6
    return { in: n(u.input_tokens), out: n(u.output_tokens), usd }
  }
  #failed(error: any): void {
    const [what, id] = String(error?.event_id ?? "").split(" "), fault = faultOf(error)
    this.#note(what || "session", error)
    if (fault) return this.#gone(fault)
    if (what === "setup") return this.#gone("crash")
    if (what === "turn") return this.on({ t: "done", turn: Number(id), again: true })
    // There was too little sound for a sentence.
    if (what === "commit" && id) { const at = this.#commits.indexOf(id); if (at >= 0) this.#commits.splice(at, 1); this.on({ t: "final", u: id, words: "" }) }
  }
  /** Only codes are written down. The message can hold a part of the key or of what was said. */
  #note(what: string, error: any): void { const safe = (x: unknown) => String(x ?? "").replace(/[^a-z0-9_.]/gi, "").slice(0, 48); this.log(`voice: openai ${safe(what)} error ${safe(error?.type)} ${safe(error?.code)}`.trimEnd()) }
  #gone(fault: Fault | "ended"): void { if (this.#over) return; this.close(); this.on({ t: "gone", fault }) }

  async #closed(code: number): Promise<void> {
    this.log(`voice: openai closed the socket with ${code}`)
    // Bun does not say why a socket was refused, and its versions close it with different codes. Asking for the model costs nothing and gives the reason.
    this.#gone(!this.#ready ? await this.#why() : code === 1000 || code === 1001 ? "ended" : "network")
  }
  async #why(): Promise<Fault> {
    const status = await fetch(`${this.base}/models/${encodeURIComponent(this.model)}`, { headers: { authorization: `Bearer ${this.key}` }, signal: AbortSignal.timeout(700) }).then((r) => { void r.body?.cancel(); return r.status }, () => 0)
    return status === 401 || status === 403 ? "signin" : status === 404 ? "model" : status === 429 ? "limit" : status === 0 ? "network" : "busy"
  }
}
