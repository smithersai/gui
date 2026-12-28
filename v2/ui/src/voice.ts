/**
 * The client's half of voice: it carries sound, stops it at once and says how much was heard.
 *
 * The host decides when to answer and what to say. This never waits for the host to be quiet, because a
 * person who speaks has to win in the same moment. docs/VOICE.md has the rules by number.
 */
import type { Model } from "./model.ts"
import type { Stop } from "./platform.ts"

export type VoiceState = "off" | "listening" | "hearing" | "thinking" | "speaking" | "muted" | "failed"
export type VoiceFrame =
  | { t: "voice"; space: string; state: VoiceState; way: "sound" | "words"; quiet: number; words?: string; text?: string }
  | { t: "speak"; space: string; item: string; n: number; s: string }
type Part = { item: number; at: number; pcm: Int16Array } | { item: number; words: string }

/** A press that is shorter leaves the microphone open. */
const TAP = 300
/** Reports of what was heard: 200 ms of sound. */
const REPORT = 4_800
/** Three loud frames of 20 ms are a voice. One is a key or a cup. */
const LOUD = 0.045, FRAMES = 3

export class Voice {
  /** What to draw. `words` is what the person says now, `text` is one sentence for the person. */
  now: { state: VoiceState; way: "sound" | "words"; words: string; text?: string } = { state: "off", way: "words", words: "" }
  /** How loud the microphone is, from 0 to 1. */
  level = 0
  #space: string | undefined
  #hold = false; #pressed = 0; #muted = false; #turn = 0
  #ears: Stop | undefined
  #queue: Part[] = []; #playing = 0; #came = new Map<number, number>(); #told = 0; #quiet = 0; #mouth: Stop | undefined; #loud = 0
  constructor(readonly model: Model) { model.platform.sound.heard = (item, samples) => this.#heard(item, samples) }

  /** True while this client has the microphone or speaks. */
  get on(): boolean { return this.#space !== undefined }
  get held(): boolean { return this.#pressed > 0 }

  // --- What a person does

  /** The key or the microphone went down. */
  async down(space: string): Promise<void> {
    if (this.#pressed) return
    this.#pressed = this.model.platform.now(); this.#cut()
    // A key ends an open microphone for as long as it is down.
    this.#hold = true
    if (await this.#start(space, true) && this.#pressed) await this.#say("voice.talk", { down: true })
  }
  /** It went up. A short press leaves the microphone open, or ends one that was. */
  async up(): Promise<void> {
    if (!this.#pressed) return
    const short = this.model.platform.now() - this.#pressed < TAP, space = this.#space; this.#pressed = 0
    if (!space) return
    if (short) return this.open(space)
    if (this.now.way === "words") this.#finish()
    await this.#say("voice.talk", { down: false }); if (this.#hold && !this.#pressed && this.now.way === "sound") this.#deaf()
  }
  /** Listens until `stop`. */
  async open(space: string): Promise<void> { this.#hold = false; await this.#start(space, false) }
  async stop(): Promise<void> { if (this.#space === undefined) return; this.#off(); await this.#say("voice.stop") }
  async mute(on: boolean): Promise<void> { this.#muted = on; await this.#say("voice.mute", { on }) }
  /** Ends what is said now. Work goes on. */
  async hush(): Promise<void> { this.#cut(); await this.#say("voice.hush") }

  async #say(op: string, args: object = {}): Promise<boolean> {
    try { await this.model.op(op, args); return true } catch (e) { if (op === "voice.start") { this.#off(); this.now = { ...this.now, state: "failed", text: (e as Error).message }; this.model.draw() } return false }
  }
  async #start(space: string, hold: boolean): Promise<boolean> {
    if (this.#space !== space) this.#deaf()
    this.#space = space; const words = this.model.platform.speech.unavailable === undefined, turn = ++this.#turn
    if (!await this.#say("voice.start", { space, hold, words }) || turn !== this.#turn) return false
    this.#listen(); return true
  }
  #off(): void { this.#turn++; this.#space = undefined; this.#pressed = 0; this.#muted = false; this.#deaf(); this.#cut(); this.#queue = []; this.now = { state: "off", way: this.now.way, words: "" }; this.model.draw() }

  // --- Ears

  #deaf(): void { this.#ears?.(); this.#ears = undefined; this.level = 0 }
  /** Opens the microphone for the way that the host chose. */
  #listen(): void {
    if (this.#ears || this.#space === undefined) return
    const { sound, speech } = this.model.platform
    let over = false, end: Stop | undefined
    const ended = (why?: string) => { if (over) return; over = true; this.#ears = undefined; this.level = 0; if (why) { void this.stop(); this.now = { ...this.now, state: "failed", text: why } } else if (this.now.way === "words" && this.#space !== undefined && !this.#hold) { this.#finish(); this.#listen() } this.model.draw() }
    this.#ears = () => { over = true; end?.() }
    if (this.now.way === "words") {
      end = speech.listen(({ text, final }) => {
        if (over || this.#muted) return
        if (text.trim()) this.#cut()
        this.now = { ...this.now, words: text }; this.model.draw()
        if (final && !this.#hold && text.trim()) { this.#deaf(); this.#finish(); this.#listen() }
      }, (level) => { this.level = level; this.model.draw() }, ended)
      if (over) end()
      return
    }
    void sound.capture((pcm) => {
      if (over || this.#muted) return
      let sum = 0; for (const v of pcm) sum += (v / 32768) ** 2
      const rms = Math.sqrt(sum / pcm.length); this.level = Math.min(1, rms * 5)
      this.#loud = rms > LOUD ? this.#loud + 1 : 0
      if (this.#loud === FRAMES) this.#cut()
      const f = new Uint8Array(1 + pcm.byteLength); f[0] = 3; f.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 1); this.model.link.send(f)
      this.model.draw()
    }, ended).then((stop) => { if (over) stop(); else end = stop })
  }
  /** The words of the device are final. */
  #finish(): void {
    const words = this.now.words.trim(), space = this.#space
    if (this.#hold) this.#deaf()
    this.now = { ...this.now, words: "" }
    if (words && space) void this.model.say(space, words, "voice").catch(() => {})
    this.model.draw()
  }

  // --- Mouth

  /** Silence at once, and the host learns where it stopped. Rule 1. */
  #cut(upTo = Infinity): void {
    const playing = this.#playing
    this.#queue = this.#queue.filter((p) => p.item > upTo)
    if (playing === 0 || playing > upTo) return
    this.#playing = 0; this.#told = 0
    if (this.#mouth) { this.#mouth(); this.#mouth = undefined; this.#played(playing, 0, true) } else { const h = this.model.platform.sound.hush(); this.#played(playing, h?.item === playing ? h.samples : 0, true) }
    this.#next()
  }
  #played(item: number, at: number, cut: boolean): void { this.model.link.send(JSON.stringify({ t: "played", item, at, cut })) }
  /** Gives the device one item at a time, so a later one survives when this one is cut. */
  #next(): void {
    if (this.#mouth) return
    const p = this.#queue[0]
    if (!p || (this.#playing && this.#playing !== p.item)) return
    if ("words" in p) {
      // A piece is read when the person is silent.
      if (this.now.words.trim()) return
      this.#queue.shift(); this.#playing = p.item
      this.#mouth = this.model.platform.speech.speak(p.words, () => { if (this.#playing !== p.item) return; this.#mouth = undefined; this.#playing = 0; this.#played(p.item, 0, false); this.#next() })
      if (this.#playing !== p.item) this.#mouth = undefined
      return
    }
    this.#playing = p.item
    for (let q = this.#queue[0]; q && q.item === p.item && !("words" in q); q = this.#queue[0]) { this.#queue.shift(); this.model.platform.sound.play(q.item, q.at, q.pcm) }
  }
  /** The device played this much of an item. */
  #heard(item: number, samples: number): void {
    if (item !== this.#playing) return
    const all = samples >= (this.#came.get(item) ?? Infinity)
    if (!all && samples - this.#told < REPORT) return
    this.#told = all ? 0 : samples; this.#played(item, samples, false)
    if (all) { this.#playing = 0; this.#next() }
  }

  // --- From the host. The link calls these

  /** @internal */ frame(f: VoiceFrame): void {
    if (f.space !== this.#space) return
    if (f.t === "speak") { if (f.n > this.#quiet) this.#queue.push({ item: f.n, words: f.s }); return this.#next() }
    const changed = f.way !== this.now.way
    // In `words` this device hears first, so its own words stay.
    this.now = { state: f.state, way: f.way, words: f.way === "words" ? this.now.words : f.words ?? "", ...(f.text ? { text: f.text } : {}) }
    if (f.quiet > this.#quiet) { this.#quiet = f.quiet; this.#cut(f.quiet) }
    if (f.state === "off") this.#off(); else if (changed && this.#ears) { this.#deaf(); this.#listen() }
    this.model.draw()
  }
  /** @internal */ sound(b: Uint8Array): void {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), item = v.getUint32(1, true), at = v.getUint32(5, true), pcm = new Int16Array(b.slice(9).buffer)
    if (this.#space === undefined || item <= this.#quiet) return
    if (this.#came.size > 64) this.#came.clear()
    this.#came.set(item, at + pcm.length)
    // More of an item that was heard to its end goes on where it stopped.
    this.#queue.push({ item, at, pcm }); this.#next()
  }
  /** @internal The socket is new, so the host forgot this voice. Its numbers start again. */
  again(): void {
    const space = this.#space
    if (space === undefined) return
    this.#cut(); this.#queue = []; this.#quiet = 0; this.#came.clear(); void this.#start(space, this.#hold)
  }
}
