/** The client's half of voice against a real host and a provider that checks every event. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openHost } from "../../host/src/host.ts"
import { Ptys } from "../../host/src/pty.ts"
import { type Fakes, installFakes } from "../../host/test/fake/install.ts"
import { FakeRealtime, type FakeOptions, silence, speech, tone } from "../../host/test/fake/realtime.ts"
import { project, temp } from "../../host/test/rig.ts"
import { Kind } from "../src/core.ts"
import { Model } from "../src/model.ts"
import type { Heard, Sound, Speech } from "../src/platform.ts"
import { testPlatform } from "./platform.ts"

const wasm = readFileSync(join(import.meta.dir, "../../core/zig-out/lib/smithers_core.wasm"))
let fakes: Fakes; const keep = { key: process.env.OPENAI_API_KEY, base: process.env.OPENAI_BASE_URL }
beforeAll(() => { fakes = installFakes(); delete process.env.OPENAI_API_KEY }); afterAll(() => { fakes.remove(); for (const [n, v] of [["OPENAI_API_KEY", keep.key], ["OPENAI_BASE_URL", keep.base]] as const) v === undefined ? delete process.env[n] : process.env[n] = v })

/** Loudspeaker and microphone. It plays twenty times as fast as a real one and checks each sample. */
class Ear implements Sound {
  heard?: (item: number, samples: number) => void
  readonly faults: string[] = []; readonly cuts: { item: number; samples: number }[] = []; mic: ((pcm: Int16Array) => void) | undefined
  #queue: { item: number; at: number; end: number }[] = []; #last = { item: 0, samples: 0 }
  readonly #timer = setInterval(() => { let left = 2400; while (left > 0 && this.#queue[0]) { const q = this.#queue[0], n = Math.min(left, q.end - q.at); q.at += n; left -= n; this.#last = { item: q.item, samples: q.at }; if (q.at === q.end) this.#queue.shift(); this.heard?.(q.item, q.at) } }, 5)
  async capture(frame: (pcm: Int16Array) => void) { this.mic = frame; return () => { this.mic = undefined } }
  play(item: number, at: number, pcm: Int16Array) { if (pcm[0] !== tone(at) || pcm.at(-1) !== tone(at + pcm.length - 1)) this.faults.push(`other sound at ${at}`); if (this.#queue.at(-1) && this.#queue.at(-1)!.item === item && this.#queue.at(-1)!.end !== at) this.faults.push(`gap at ${at}`); this.#queue.push({ item, at, end: at + pcm.length }) }
  hush() { if (this.#queue.length === 0) return undefined; this.#queue = []; this.cuts.push(this.#last); return this.#last }
  get playing() { return this.#queue.length > 0 }
  say(words: string) { for (const wave of [silence(200), speech(words), silence(1_600)]) for (let at = 0; at < wave.length; at += 480) this.mic?.(wave.slice(at, at + 480)) }
  close() { clearInterval(this.#timer) }
}
class Device implements Speech {
  unavailable: string | undefined; hear: ((h: Heard) => void) | undefined; end: ((why?: string) => void) | undefined; readonly read: string[] = []; readonly stopped: string[] = []; slow = false
  listen(heard: (h: Heard) => void, _: (n: number) => void, ended: (why?: string) => void) { this.hear = heard; this.end = ended; return () => { this.hear = undefined } }
  speak(text: string, done: () => void) { this.read.push(text); const t = setTimeout(done, this.slow ? 5_000 : 2); return () => { clearTimeout(t); this.stopped.push(text) } }
}
type Scene = { m: Model; space: string; ear: Ear; device: Device; fake: FakeRealtime; sockets: WebSocket[]; talk(): string[]; until(f: () => unknown, what: string): Promise<void> }
const scene = (work: (s: Scene) => Promise<void>, { key = true, ...o }: FakeOptions & { key?: boolean | undefined } = {} as never) => async () => {
  const fake = new FakeRealtime(o as FakeOptions), data = temp("ui-voice-"), ear = new Ear(), device = new Device(), sockets: WebSocket[] = []; process.env.OPENAI_BASE_URL = fake.url
  const host = await openHost({ data, terminals: async () => new Ptys(), log: () => {} }); if (key !== false) writeFileSync(join(data, "openai-key"), fake.o.key, { mode: 0o600 })
  const { space } = await host.ops.perform("space.open", { folder: project() }, { kind: "person", client: "t" }) as { space: string }
  const m = await Model.open({ platform: { ...testPlatform(), sound: ear, speech: device }, wasm, url: `${host.url.replace("http", "ws")}/ws`, token: host.token, socket: (u) => { const w = new WebSocket(u); sockets.push(w); return w } })
  const talk = () => { const t = m.timeline(space); return Array.from({ length: t.count }, (_, i) => { const r = t.row(i)!; return `${r.kind === Kind.you ? "you" : "say"}: ${t.text(r)}` }) }
  const until = async (f: () => unknown, what: string) => { for (const end = Date.now() + 8_000; Date.now() < end; await Bun.sleep(3)) if (f()) return; throw new Error(`waited for ${what}: ${JSON.stringify([m.voice.now, talk(), device.read])}`) }
  try { await until(() => m.connection === "live" && m.table("agent").filter(([, a]) => a.state === "ready").length === 5, "agents"); await work({ m, space, ear, device, fake, sockets, talk, until }); expect(ear.faults).toEqual([]); expect(fake.faults).toEqual([]) } finally { m.close(); ear.close(); await host.close(); fake.close() }
}
const LONG = Array.from({ length: 30 }, (_, i) => `This is sentence ${i + 1}.`).join(" ")

test("sound: a question is answered aloud, and a voice cuts the answer where it was heard", scene(async ({ m, space, ear, talk, until }) => {
  await m.voice.open(space); await until(() => m.voice.now.state === "listening" && ear.mic, "the microphone"); expect(m.voice.now.way).toBe("sound")
  ear.say("Hello."); await until(() => talk().includes("say: Hello to you."), "the whole answer"); expect(talk()[0]).toBe("you: Hello."); await until(() => m.voice.now.state === "listening" && !ear.playing, "silence")
  ear.say("Tell me a story."); await until(() => ear.playing && talk().some((t) => t.includes("sentence 2.")), "the story"); ear.say("Stop."); expect(ear.cuts).toHaveLength(1); expect(ear.playing).toBe(false)
  await until(() => m.voice.now.state === "listening", "the end"); const heard = talk().find((t) => t.startsWith("say: This is"))!; expect(heard.length).toBeLessThan(LONG.length); expect(LONG.startsWith(heard.slice(5).replace(/…$/, "").trimEnd().slice(0, 30))).toBe(true)
  await m.voice.stop(); expect(m.voice.now.state).toBe("off"); expect(ear.mic).toBeUndefined()
}, { model: (a) => ({ say: a.words.startsWith("Tell") ? LONG : "Hello to you." }) }), 20_000)

test("sound: a key that is held, a short press, and a new socket", scene(async ({ m, space, ear, fake, talk, sockets, until }) => {
  await m.voice.down(space); await until(() => ear.mic, "the microphone"); ear.say("One."); await Bun.sleep(320); await m.voice.up(); await until(() => talk().includes("you: One."), "the words"); expect(ear.mic).toBeUndefined()
  await m.voice.down(space); await m.voice.up(); await until(() => ear.mic && m.voice.now.state === "listening", "an open microphone"); const n = sockets.length, mic = ear.mic; sockets.at(-1)!.close(); await until(() => sockets.length > n && m.connection === "live" && ear.mic && fake.live.length > 0 && m.voice.now.state === "listening", "voice again"); await Bun.sleep(100); expect(mic).toBeDefined()
  ear.say("Two."); await until(() => talk().includes("you: Two."), "the words after the cut")
}), 20_000)

test("words: the device hears and reads, and a new word stops it", scene(async ({ m, space, device, talk, until }) => {
  await m.voice.open(space); await until(() => device.hear, "the recognizer"); expect(m.voice.now.way).toBe("words")
  device.hear!({ text: "Look.\n@say It wor", final: false }); expect(m.voice.now.words).toBe("Look.\n@say It wor"); device.hear!({ text: "Look.\n@say It works. All of it.", final: true }); await until(() => device.read.length === 2, "both sentences"); expect(device.read).toEqual(["It works.", "All of it."]); expect(talk()).toEqual(["you: Look.\n@say It works. All of it.", "say: It works. All of it."])
  await Bun.sleep(50); device.slow = true; device.hear!({ text: "Go.\n@say A long one. And more.", final: true }); await until(() => device.read.includes("A long one."), "the first piece"); device.hear!({ text: "wait", final: false }); expect(device.stopped).toEqual(["A long one."]); await Bun.sleep(100); expect(device.read).not.toContain("And more.")
}, { key: false }), 20_000)

test("nothing can listen, and the person reads why", scene(async ({ m, space, device }) => {
  device.unavailable = "No recognizer."; await m.voice.open(space); expect(m.voice.now).toMatchObject({ state: "failed", text: "This device cannot recognize speech by itself, and there is no OpenAI key." }); expect(m.voice.on).toBe(false)
}, { key: false }), 20_000)
