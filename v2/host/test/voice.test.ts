/** Voice: the rules in every order, the words that are read aloud, and whole conversations with a provider that is not real. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { clean, Pieces, sentences } from "../src/voice/aloud.ts"
import { Voice } from "../src/voice.ts"
import { Ops } from "../src/ops.ts"
import { Views } from "../src/views.ts"
import { MIC, parseMic, type PlayedFrame, SPEAKER, type VoiceFrame } from "../src/voice/port.ts"
import { around } from "../src/voice/drive.ts"
import { Gate } from "../src/voice/gate.ts"
import { openai } from "../src/voice/openai.ts"
import { understand } from "../src/voice/words.ts"
import { FakeRealtime, type FakeOptions, type Reply, silence, speech, tone } from "./fake/realtime.ts"
import { type Fakes, installFakes } from "./fake/install.ts"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { TestClient } from "./client.ts"
import { project, rig, type Rig, sh, temp } from "./rig.ts"
import { begin, deadline, type Effect, type Event, LIMITS, PRESS, type Quick, type State, step, view } from "../src/voice/step.ts"

// --- Every order of a small conversation

type Sentence = { u: string; words?: string; quick?: Quick; /** What the model calls when it answers this. */ calls?: string[] }
type World = { s: State; now: number; threads: Event[][]; acts: string[]; wrote: string[]; heard: string[]; cancelled: number[]; answered: string[]; opened: number; handed: string[]; fell: number; lost: boolean; told: string[]; back: string[]; owed: string[] }
type Scene = { sentences: Sentence[]; /** Everything that a provider may send twice comes twice. */ twice?: boolean; also?: Event[][]; hold?: boolean; limits?: Partial<typeof LIMITS> }
const at = 1_000
/** Without the time, which every event has. */
type Bare = Event extends infer E ? E extends { at: number } ? Omit<E, "at"> : never : never
const ev = (e: Bare, now = at): Event => ({ ...e, at: now }) as Event

const heard = (x: Sentence, epoch: number): Event => ev({ t: "final", epoch, u: x.u, ...(x.words === undefined ? {} : { words: x.words }), ...(x.quick ? { quick: x.quick } : {}) })
const spoken = (x: Sentence, epoch: number): Event[] => [ev({ t: "began", epoch, u: x.u }), ev({ t: "ended", epoch, u: x.u }), heard(x, epoch)]

/** What the provider, the client and the tools do after an effect. Each reply is a thread, and threads interleave. */
function replies(w: World, x: Effect, scene: Scene): Event[][] {
  const epoch = w.s.line?.epoch ?? 0
  switch (x.do) {
    case "open": return [[ev({ t: "ready", epoch: x.epoch })]]
    // The next session hears the same sound again and gives the sentence a name of its own.
    case "replay": { const open = scene.sentences.filter((q) => !w.wrote.includes(q.u) && !w.s.hold); return open.length === 0 ? [] : [spoken(open.at(-1)!, epoch)] }
    case "answer": {
      const t = w.s.turns.find((t) => t.n === x.turn)!, mine = t.wants.flatMap((q) => q.t === "answer" ? scene.sentences.filter((s) => s.u === q.u) : [])
      // The model calls what was not done yet, and says something when the tools have answered. It knows what the host did.
      const calls = mine.flatMap((m) => w.s.utterances.find((q) => q.id === m.u)?.quick ? [] : (m.calls ?? []).filter((c) => !w.acts.includes(`${m.u} ${c}`)).map((name) => ev({ t: "call", epoch, turn: x.turn, call: `${m.u} ${name} ${x.turn}`, name, args: {} })))
      const id = `m${x.turn}`, words = [ev({ t: "audio", epoch, turn: x.turn, id, samples: 4800 }), ev({ t: "text", epoch, turn: x.turn, id, s: `answer ${x.turn}` })]
      return [[...(calls.length > 0 ? calls : words), ...(scene.twice ? calls : []), ev({ t: "done", epoch, turn: x.turn })]]
    }
    case "tell": return [[ev({ t: "audio", epoch, turn: x.turn, id: `m${x.turn}`, samples: 4800 }), ev({ t: "text", epoch, turn: x.turn, id: `m${x.turn}`, s: x.words }), ev({ t: "done", epoch, turn: x.turn })]]
    case "play": return [[ev({ t: "played", item: x.item, samples: 2400, cut: false }), ev({ t: "played", item: x.item, samples: 4800, cut: false })]]
    case "perform": return [[ev({ t: "result", call: x.call, value: { ok: true } })]]
    default: return []
  }
}
function next(w: World, e: Event, scene: Scene): World {
  const [s, out] = step(w.s, e), quiet = w.s.quiet
  const n: World = { ...w, s, threads: w.threads, acts: [...w.acts], wrote: [...w.wrote], heard: [...w.heard], cancelled: [...w.cancelled], answered: [...w.answered], handed: [...w.handed], told: [...w.told], back: [...w.back] }
  if (e.t === "stop") n.owed = w.s.utterances.filter((q) => q.over).map((q) => q.id)
  const known = (u?: string) => u !== undefined && n.wrote.includes(u)
  for (const x of out) {
    if (x.do === "open") n.opened++
    if (x.do === "fell") { n.fell++; n.lost = x.lost }
    if (x.do === "back") n.back.push(x.id)
    // The model is never asked to try again what the host did.
    if (x.do === "output") { const c = s.calls.find((c) => c.id === x.call); if (s.utterances.find((q) => q.id === c?.u)?.quick) expect(x.value).toMatchObject({ done: true }) }
    // What was done already is never handed on as new work.
    if (x.do === "hand" && x.did.length === 0) n.handed.push(x.u)
    if (x.do === "wrote") { expect(n.wrote).not.toContain(x.u); n.wrote.push(x.u) }
    if (x.do === "cancel") n.cancelled.push(x.turn)
    if (x.do === "play") { const t = s.turns.find((t) => s.speech.some((p) => p.item === x.item && p.turn === t.n)); if (t) expect(n.cancelled).not.toContain(t.n) }
    if (x.do === "answer") { expect(s.hearing).toBeUndefined(); n.answered.push(...s.turns.find((t) => t.n === x.turn)!.wants.flatMap((q) => q.t === "answer" ? [q.u] : [])) }
    if (x.do === "tell") { expect(s.hearing).toBeUndefined(); if (x.ref) n.told.push(x.ref) }
    if (x.do === "quick") { expect(known(x.u)).toBe(true); for (const o of x.quick.ops) { expect(o.danger).toBeUndefined(); n.acts.push(`${x.u} ${o.op}`) } }
    // A tool works only after the words that caused it are known, or after they are given up.
    if (x.do === "perform") {
      const turn = s.turns.find((t) => t.n === s.calls.find((c) => c.id === x.call)!.turn)!, [u, name] = x.call.split(" ")
      expect(turn.cut).toBeUndefined()
      for (const q of turn.wants) if (q.t === "answer") { const it = s.utterances.find((y) => y.id === q.u)!; expect(it.settled).toBe(true); expect(it.quick).toBeUndefined(); if (e.t !== "tick" && scene.sentences.find((y) => y.u === q.u)!.words) expect(known(q.u)).toBe(true) }
      n.acts.push(`${u} ${name}`)
    }
    if (x.do === "text") n.heard.push(x.s)
    if (x.do === "truncate") { const p = w.s.speech.find((p) => p.id === x.id)!; expect(x.ms).toBeGreaterThan(0); expect(x.ms * 24).toBeLessThanOrEqual(p.got) }
  }
  const more = out.flatMap((x) => replies(n, x, scene))
  // The client stops by itself and says where.
  if (s.quiet > quiet && s.way === "sound") { const p = s.speech.find((p) => p.played < p.got || p.open); if (p) more.push([ev({ t: "played", item: p.item, samples: Math.min(p.played + 480, p.got), cut: true })]) }
  // Reports of one loudspeaker come in order.
  n.threads = [...w.threads, ...more].filter((t) => t.length > 0)
  return n
}
/** Lets time pass until nothing more happens. */
function settle(w: World, scene: Scene): World {
  for (let i = 0; i < 400; i++) {
    const due = deadline(w.s), first = w.threads.findIndex((t) => t.length > 0)
    if (first >= 0) { const [e, ...rest] = w.threads[first]!; w = next({ ...w, threads: w.threads.map((t, j) => j === first ? rest : t) }, { ...e!, at: w.now }, scene); continue }
    if (due === undefined || due > at + 60_000) return w
    expect(due).toBeGreaterThanOrEqual(w.now)
    w = next({ ...w, now: due }, ev({ t: "tick" }, due), scene)
  }
  throw new Error(`never quiet: ${JSON.stringify(w.s)}`)
}
/** Visits every order and calls `check` at the end of each one. Orders that lead to the same place are visited once. */
function every(scene: Scene, check: (w: World) => void, most = 400_000): { ends: number; steps: number } {
  const started = next({ s: begin(scene.limits), now: at, threads: [], acts: [], wrote: [], heard: [], cancelled: [], answered: [], opened: 0, handed: [], fell: 0, lost: false, told: [], back: [], owed: [] }, ev({ t: "start", sound: true, able: true, hold: scene.hold ?? false }), scene)
  const ready = next({ ...started, threads: [] }, ev({ t: "ready", epoch: 1 }), scene), seen = new Set<string>(), ends = new Set<string>()
  const said = scene.sentences.flatMap((x) => {
    const first = [ev({ t: "began", epoch: 1, u: x.u }), ev({ t: "ended", epoch: 1, u: x.u })]
    const final = heard(x, 1)
    return [first, [ev({ t: "interim", epoch: 1, u: x.u, words: "st" }), final, ...(scene.twice ? [final, first[1]!] : [])]]
  })
  // One person says one sentence after the other. The recognizer can be late with any of them.
  const voice = said.filter((_, i) => i % 2 === 0).flat(), words = said.filter((_, i) => i % 2 === 1)
  const stack: World[] = [{ ...ready, threads: [voice, ...words, ...(scene.also ?? [])].filter((t) => t.length > 0) }]
  let steps = 0
  while (stack.length > 0) {
    const w = stack.pop()!, key = Bun.hash(JSON.stringify([w.s, w.threads, w.acts, w.wrote, w.answered, w.handed, w.fell, w.told, w.back])).toString(36)
    if (seen.has(key)) continue
    seen.add(key)
    if (++steps > most) throw new Error(`more than ${most} places`)
    if (w.threads.length === 0 || w.fell > 0) { const over = settle(w, scene); try { check(over) } catch (e) { console.error(JSON.stringify({ acts: over.acts, wrote: over.wrote, answered: over.answered, s: over.s })); throw e } ends.add(key); continue }
    for (let i = 0; i < w.threads.length; i++) stack.push(next({ ...w, threads: w.threads.map((t, j) => j === i ? t.slice(1) : t).filter((t) => t.length > 0) }, w.threads[i]![0]!, scene))
  }
  return { ends: ends.size, steps }
}
const count = (a: string[], x: string) => a.filter((y) => y === x).length

describe("the rules of time and order", () => {
  test("a stop that comes twice, and that the model calls too, stops once", () => {
    const n = every({ twice: true, sentences: [{ u: "a", words: "stop", quick: { stop: true, say: "Stopped.", ops: [{ op: "stop", args: {} }] }, calls: ["stop"] }] }, (w) => {
      expect(count(w.acts, "a stop")).toBe(1); expect(w.wrote).toEqual(["a"]); expect(view(w.s).state).toBe("listening")
    })
    console.log(`stop: ${n.steps} places, ${n.ends} ends`)
  })
  test("two sentences each act once, in every order", () => {
    const n = every({ sentences: [{ u: "a", words: "fix it", calls: ["delegate"] }, { u: "b", words: "only the parser", calls: ["steer"] }] }, (w) => {
      expect(count(w.acts, "a delegate")).toBe(1); expect(count(w.acts, "b steer")).toBe(1); expect(w.wrote.toSorted()).toEqual(["a", "b"]); expect(w.answered).toContain("a"); expect(w.answered).toContain("b"); expect(w.s.wants).toEqual([])
    })
    console.log(`two sentences: ${n.steps} places, ${n.ends} ends`)
  })
  const STOP: Sentence = { u: "a", words: "stop", quick: { stop: true, say: "Stopped.", ops: [{ op: "stop", args: {} }] }, calls: ["stop"] }, FIX: Sentence = { u: "a", words: "fix it", calls: ["delegate"] }
  const done = (w: World, act: string) => count(w.acts, act) + count(w.handed, "a")
  test("a session that dies at any moment loses no words, and does nothing twice", () => {
    for (const x of [STOP, FIX]) every({ sentences: [x], twice: true, also: [[ev({ t: "gone", epoch: 1, fault: "network" })]] }, (w) => {
      const act = `a ${x.calls![0]}`; expect(w.fell).toBe(1); expect(done(w, act)).toBeLessThanOrEqual(1)
      // Without its words, a sentence can only be asked for again. Before it began, there is nothing to ask for.
      if (w.wrote.includes("a")) expect(done(w, act)).toBe(1); else if (done(w, act) === 0 && w.s.utterances.length > 0) expect(w.lost).toBe(true)
    })
  })
  test("a session whose time is up is replaced at any moment, and the sentence goes on", () => {
    for (const x of [STOP, FIX]) every({ sentences: [x], limits: { young: 0 }, also: [[ev({ t: "gone", epoch: 1, fault: "ended" })]] }, (w) => {
      expect(w.fell).toBe(0); if (w.wrote.includes("a")) expect(count(w.acts, `a ${x.calls![0]}`)).toBe(1); expect(w.s.wants).toEqual([]); expect(view(w.s).state).toBe("listening")
    })
  })
  test("switching voice off at any moment keeps the last sentence", () => {
    for (const x of [STOP, FIX]) every({ sentences: [x], twice: true, also: [[ev({ t: "stop" })]] }, (w) => {
      const act = `a ${x.calls![0]}`; expect(view(w.s).state).toBe("off"); expect(w.s.line).toBeUndefined(); for (const u of w.owed) expect(w.wrote).toContain(u); if (w.wrote.includes("a")) expect(done(w, act)).toBe(1); expect(done(w, act)).toBeLessThanOrEqual(1)
    })
  })
  test("news is told once, never over a person, and goes back when voice is off", () => {
    every({ sentences: [FIX], also: [[ev({ t: "news", id: "r1", words: "Run 1 ended." })]] }, (w) => { expect(w.told.length).toBeGreaterThan(0); expect(w.heard.join("").split("Run 1 ended.").length).toBe(2); expect(w.back).toEqual([]); expect(count(w.acts, "a delegate")).toBe(1) })
    every({ sentences: [], also: [[ev({ t: "news", id: "r1", words: "Run 1 ended." })], [ev({ t: "stop" })]] }, (w) => expect(w.back.length + w.told.length).toBeLessThanOrEqual(1))
  })
  test("a cough stops nothing: what it cut off goes on", () => {
    const n = every({ sentences: [FIX, { u: "b", words: "" }] }, (w) => { expect(count(w.acts, "a delegate")).toBe(1); expect(w.wrote).toEqual(["a"]); expect(w.answered).not.toEqual([]); expect(w.s.wants).toEqual([]); expect(w.s.broken).toBe(false) })
    console.log(`cough: ${n.steps} places`)
  })
  test("without words from the recognizer the model still answers", () => { every({ sentences: [{ u: "a", calls: ["delegate"] }] }, (w) => { expect(count(w.acts, "a delegate")).toBe(1); expect(w.wrote).toEqual([]) }) })
  test("a key: what is said while it is down is one sentence", () => {
    const FIXED: Sentence = { u: "key1", words: "fix it", calls: ["delegate"] }, press = (ms: number) => [ev({ t: "talk", down: true, ms: 0 }), ev({ t: "talk", down: false, ms })]
    every({ hold: true, sentences: [], also: [[...press(900), heard(FIXED, 1)]] }, (w) => { expect(w.wrote).toEqual(["key1"]); expect(w.answered).toEqual(["key1"]) })
    every({ hold: true, sentences: [], also: [press(100)] }, (w) => { expect(w.answered).toEqual([]); expect(w.s.utterances).toEqual([]) })
  })
  test("time alone: news waits for a pause, silence closes the session, and a dead answer falls back", () => {
    let s = begin(), out: Effect[] = []
    const go = (e: Bare, now: number) => { [s, out] = step(s, ev(e, now)); return out.map((x) => x.do) }
    expect(go({ t: "start", sound: true, able: true, hold: false }, 0)).toEqual(["open"]); expect(go({ t: "ready", epoch: 1, left: 3_600_000 }, 300)).toEqual(["use"])
    go({ t: "began", epoch: 1, u: "a" }, 1_000); go({ t: "news", id: "r", words: "Done." }, 1_100); expect(go({ t: "ended", epoch: 1, u: "a" }, 2_000)).toEqual(["answer"])
    go({ t: "final", epoch: 1, u: "a", words: "hello" }, 2_100); go({ t: "audio", epoch: 1, turn: 1, id: "m", samples: 24_000 }, 2_200); go({ t: "text", epoch: 1, turn: 1, id: "m", s: "Hello." }, 2_200); go({ t: "done", epoch: 1, turn: 1 }, 2_300)
    expect(deadline(s)).toBe(2_200 + LIMITS.quiet); expect(go({ t: "played", item: 1, samples: 24_000, cut: false }, 3_300)).toEqual(["text", "end"]); expect(deadline(s)).toBe(3_300 + LIMITS.pause)
    // A person who speaks in the pause goes first.
    go({ t: "began", epoch: 1, u: "b" }, 3_900); expect(go({ t: "tick" }, 4_000)).toEqual([]); go({ t: "ended", epoch: 1, u: "b" }, 4_100); go({ t: "final", epoch: 1, u: "b", words: "" }, 4_200); go({ t: "done", epoch: 1, turn: 2 }, 4_300)
    expect(go({ t: "tick" }, 4_900)).toEqual([]); expect(go({ t: "tick" }, 5_000)).toEqual(["tell"]); go({ t: "done", epoch: 1, turn: 3 }, 5_100)
    expect(deadline(s)).toBe(5_000 + LIMITS.quiet); expect(go({ t: "tick" }, 5_000 + LIMITS.quiet)).toEqual(["close"]); expect(view(s).state).toBe("listening"); expect(deadline(s)).toBeUndefined()
    expect(go({ t: "noise", on: true }, 400_000)).toEqual(["open"]); go({ t: "ready", epoch: 2 }, 400_300); go({ t: "began", epoch: 2, u: "c" }, 400_400); go({ t: "noise", on: false }, 401_000); expect(go({ t: "ended", epoch: 2, u: "c" }, 401_000)).toEqual(["answer"]); go({ t: "final", epoch: 2, u: "c", words: "well" }, 401_100)
    expect(go({ t: "tick" }, 401_000 + LIMITS.answer)).toEqual(["close", "fell", "hand"]); expect(view(s)).toMatchObject({ way: "words", state: "thinking" })
  })
  test("a new session is ready before the old one ends, and it takes over in silence", () => {
    let s = begin(), out: Effect[] = []
    const go = (e: Bare, now: number) => { [s, out] = step(s, ev(e, now)); return out }
    go({ t: "start", sound: true, able: true, hold: false }, 0); go({ t: "ready", epoch: 1, left: 3_600_000 }, 0); go({ t: "noise", on: true }, 3_299_000)
    expect(go({ t: "tick" }, 3_300_000)).toEqual([{ do: "open", epoch: 2 }]); go({ t: "began", epoch: 1, u: "a" }, 3_300_050); expect(go({ t: "ready", epoch: 2 }, 3_300_100)).toEqual([])
    expect(go({ t: "ended", epoch: 1, u: "a" }, 3_301_000)).toEqual([{ do: "answer", turn: 1, since: 3_301_000 }]); go({ t: "final", epoch: 1, u: "a", words: "hello" }, 3_301_000); go({ t: "noise", on: false }, 3_301_500)
    expect(go({ t: "done", epoch: 1, turn: 1 }, 3_302_000)).toEqual([{ do: "close", epoch: 1 }, { do: "use", epoch: 2 }])
  })
  test("a client that says late where it stopped does not stop the next answer", () => {
    let s = begin(), out: Effect[] = []
    const go = (e: Bare, now: number) => { [s, out] = step(s, ev(e, now)); return out.map((x) => x.do) }
    go({ t: "start", sound: true, able: true, hold: false }, 0); go({ t: "ready", epoch: 1 }, 0); go({ t: "ended", epoch: 1, u: "a" }, 100); go({ t: "final", epoch: 1, u: "a", words: "tell me" }, 100); go({ t: "audio", epoch: 1, turn: 1, id: "m", samples: 48_000 }, 200); go({ t: "text", epoch: 1, turn: 1, id: "m", s: "One two." }, 200)
    expect(go({ t: "began", epoch: 1, u: "b" }, 300)).toEqual(["cancel"]); go({ t: "done", epoch: 1, turn: 1 }, 310); expect(go({ t: "ended", epoch: 1, u: "b" }, 400)).toEqual(["answer"]); expect(go({ t: "played", item: 1, samples: 2_400, cut: true }, 450)).toEqual(["truncate"]); expect(view(s).state).toBe("thinking")
  })
  test("news waits while there is a voice, even before the provider hears one", () => {
    let s = begin(), out: Effect[] = []
    const go = (e: Bare, now: number) => { [s, out] = step(s, ev(e, now)); return out.map((x) => x.do) }
    go({ t: "start", sound: true, able: true, hold: false }, 0); go({ t: "ready", epoch: 1 }, 0); go({ t: "noise", on: true }, 2_000); expect(go({ t: "news", id: "r", words: "Done." }, 2_100)).toEqual([]); expect(go({ t: "tick" }, 5_000)).toEqual([]); go({ t: "noise", on: false }, 5_100); expect(deadline(s)).toBe(5_100 + LIMITS.pause); expect(go({ t: "tick" }, 5_100 + LIMITS.pause)).toEqual(["tell"])
  })
  test("a session that works again is used as soon as the device is quiet", () => {
    let s = begin(), out: Effect[] = []
    const go = (e: Bare, now: number) => { [s, out] = step(s, ev(e, now)); return out.map((x) => x.do) }
    go({ t: "start", sound: true, able: true, hold: false }, 0); expect(go({ t: "gone", epoch: 1, fault: "busy" }, 100)).toEqual(["close", "fell"]); go({ t: "piece", id: "i", s: "It is busy." }, 100)
    expect(deadline(s)).toBe(100 + LIMITS.rest); expect(go({ t: "tick" }, 100 + LIMITS.rest)).toEqual(["open"]); expect(go({ t: "ready", epoch: 2 }, 61_000)).toEqual([]); expect(go({ t: "played", item: 1, samples: 0, cut: false }, 61_500)).toEqual(["use"]); expect(view(s)).toMatchObject({ way: "sound", state: "listening" })
  })
  test("a client that stops for a noise which is no speech hears the rest", () => {
    let s = begin(), out: Effect[] = []
    const go = (e: Bare, now: number) => { [s, out] = step(s, ev(e, now)); return out.map((x) => x.do) }
    go({ t: "start", sound: true, able: true, hold: false }, 0); go({ t: "ready", epoch: 1 }, 0); go({ t: "ended", epoch: 1, u: "a" }, 100); go({ t: "final", epoch: 1, u: "a", words: "tell me" }, 100)
    go({ t: "audio", epoch: 1, turn: 1, id: "m", samples: 48_000 }, 200); go({ t: "text", epoch: 1, turn: 1, id: "m", s: "One two three four." }, 200); go({ t: "done", epoch: 1, turn: 1 }, 300)
    expect(go({ t: "played", item: 1, samples: 12_000, cut: true }, 700)).toEqual(["truncate", "text", "end"]); expect(out[0]).toEqual({ do: "truncate", id: "m", ms: 500 }); expect(deadline(s)).toBe(700 + LIMITS.resume); expect(go({ t: "tick" }, 2_200)).toEqual(["tell"])
  })
  test("no order lets speech answer with a danger choice", () => {
    every({ twice: true, sentences: [{ u: "a", words: "yes", quick: { ops: [{ op: "answer", args: {}, danger: true }], say: "Allowed." }, calls: ["answer_it"] }] }, (w) => {
      expect(w.acts.filter((x) => x === "a answer")).toEqual([]); expect(PRESS).toContain("press")
    })
  })
})

// --- What is read aloud

const read = (text: string, most = 99, cut = text.length): string[] => { const p = new Pieces(most), out: string[] = []; for (let i = 0; i < text.length; i += cut) out.push(...p.feed(text.slice(i, i + cut))); return [...out, ...p.end()] }
describe("what a system voice reads", () => {
  const TEXT = "## What I did\n\nI fixed **the parser** in `src/parse/lexer.ts:42`. It read `a. b` wrongly, e.g. in lists! See [the docs](https://example.com/a/b?c=d) or https://www.bun.sh/docs/api.\n\n```ts\nconst x = 1. // Not this.\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- All 14 tests pass 🎉\n- Commit `9fceb02a1c` is ready\n1. Next: `if (a && b) { return c }` stays.\n---\nDone"
  test("sentences without code, paths, tables or marks", () => {
    expect(read(TEXT)).toEqual(["What I did", "I fixed the parser in lexer.ts.", "It read a. b wrongly, e.g. in lists!", "See the docs or bun.sh.", "All 14 tests pass", "Commit is ready", "Next: some code stays.", "Done"])
  })
  test("the pieces do not depend on how the text arrives", () => {
    const long = `${"word ".repeat(120)}end. ${"a, longer part with commas, ".repeat(20)}`
    for (const t of [TEXT, long, "One. Two! Three? \"Four.\" Five", "```\ncode", "a\n\n\nb.", ""]) for (const n of [1, 2, 3, 7, 50]) expect(read(t, 99, n)).toEqual(read(t))
    for (const s of read(long)) expect(s.length).toBeLessThanOrEqual(221)
  })
  test("a sentence is ready before the next one is written", () => { const p = new Pieces(9); expect(p.feed("I started it.")).toEqual([]); expect(p.feed(" It")).toEqual(["I started it."]); expect(p.end()).toEqual(["It"]) })
  test("no path or mark survives", () => {
    for (const s of ["/Users/me/a/b.ts", "~/x/y", "./run.sh now", "a/b/c/d.ts:1:2 fails", "src/ is new", "and/or", "r_mnbvcxz12345 ended", "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "<b>x</b>", "a_b_c", "→", "C:\\x\\y", "`rm -rf /tmp/x && echo $(id)`", "http://127.0.0.1:4000/ws?token=abc"]) expect(clean(s)).not.toMatch(/[/\\*_`#|<>{}]|token|mnbvcx|3f2504/)
    expect(clean("and/or")).toBe("and or"); expect(clean("It took 3.5 seconds, i.e. less.")).toBe("It took 3.5 seconds, i.e. less."); expect(clean("Use `parseFoo()` here.")).toBe("Use parseFoo here."); expect(clean("**")).toBe("")
  })
  test("each kind of item has its own length", () => {
    const item = (kind: string, meta?: object) => sentences({ kind, meta } as never)
    expect(["you", "run", "view", "tool"].map((k) => item(k))).toEqual([0, 0, 0, 0]); expect(item("say")).toBe(12); expect(item("say", { from: "r/a" })).toBe(2); expect(item("ask")).toBe(3); expect(item("note", { why: "fault" })).toBe(2); expect(item("note", { why: "moved" })).toBe(0); expect(item("note", { think: true })).toBe(0)
  })
})

// --- What leaves the computer

describe("the gate that a voice reads", () => {
  const wave = (ms: number, height: number) => new Uint8Array(new Int16Array(ms * 24).map((_, i) => Math.round(Math.sin(i / 9) * height * Math.SQRT2)).buffer)
  /** Sends sound in frames of 20 ms and gives how many milliseconds were let through. */
  const through = (g: Gate, pcm: Uint8Array) => { let n = 0; for (let at = 0; at < pcm.length; at += 960) for (const b of g.push(pcm.subarray(at, at + 960))) n += b.length; return n / 48 }
  test("a quiet room, a fan and a click send nothing", () => { const g = new Gate(); expect(through(g, wave(3_000, 20))).toBe(0); expect(through(g, wave(20, 6_000))).toBe(0); expect(through(g, wave(500, 20))).toBe(0); expect(through(new Gate(), wave(3_000, 100))).toBe(0) })
  test("a voice is sent with the moment before it, and ends after a short silence", () => { const g = new Gate(); through(g, wave(1_000, 20)); expect(through(g, wave(1_000, 900))).toBeGreaterThanOrEqual(1_280); expect(g.open).toBe(true); const after = through(g, wave(5_000, 20)); expect(after).toBeGreaterThan(1_100); expect(after).toBeLessThan(1_300); expect(g.open).toBe(false) })
  test("it stays open until the provider has heard the end, but not for ever", () => { const g = new Gate(); through(g, wave(500, 900)); g.keep = true; expect(through(g, wave(6_000, 20))).toBe(6_000); expect(through(g, wave(10_000, 20))).toBeLessThan(4_100); expect(g.open).toBe(false); })
  test("a loud room is learned, and a voice above it still passes", () => { const g = new Gate(); through(g, wave(40_000, 260)); expect(through(g, wave(1_000, 260))).toBe(0); expect(through(g, wave(400, 2_000))).toBeGreaterThan(400) })
})

// --- Whole conversations with a provider that is not real

/** A client with a microphone and a loudspeaker. It plays faster than time, and it checks every sample. */
class Phone {
  readonly frames: VoiceFrame[] = []; readonly faults: string[] = []; readonly pieces: string[] = []; now: (VoiceFrame & { t: "voice" }) | undefined
  /** Samples of each answer: what came and what was heard. */
  readonly came = new Map<number, number>(); readonly heard = new Map<number, number>()
  #queue: { item: number; at: number; n: number }[] = []; #quiet = 0; #told = 0; #timer: Timer; stopped: { item: number; at: number }[] = []
  constructor(readonly out: { mic(b: Uint8Array<ArrayBuffer>): void; played(f: PlayedFrame): void }, readonly speed = 20) { this.#timer = setInterval(() => this.#play(Math.round(5 * 24 * this.speed)), 5) }
  frame(f: VoiceFrame): void {
    this.frames.push(f)
    if (f.t === "speak") { this.pieces.push(f.s); if (f.n > this.#quiet) setTimeout(() => this.out.played({ t: "played", item: f.n, at: 0, cut: false }), 2); return }
    this.now = f
    if (f.quiet > this.#quiet) { this.#quiet = f.quiet; this.#stop((i) => i <= f.quiet) }
  }
  sound(b: Uint8Array): void {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), item = v.getUint32(1, true), at = v.getUint32(5, true), n = (b.byteLength - 9) / 2, had = this.came.get(item) ?? 0
    if (b[0] !== SPEAKER || !Number.isInteger(n)) return void this.faults.push("odd frame")
    if (at !== had) this.faults.push(`item ${item}: sound at ${at} after ${had}`)
    if (v.getInt16(9, true) !== tone(at) || v.getInt16(9 + (n - 1) * 2, true) !== tone(at + n - 1)) this.faults.push(`item ${item}: other sound at ${at}`)
    this.came.set(item, at + n)
    if (item > this.#quiet) this.#queue.push({ item, at, n })
  }
  #play(samples: number): void {
    while (samples > 0 && this.#queue.length > 0) {
      const q = this.#queue[0]!, n = Math.min(samples, q.n)
      q.at += n; q.n -= n; samples -= n; this.#told += n; this.heard.set(q.item, q.at)
      if (q.n === 0) this.#queue.shift()
      if (this.#told >= 4_800 || this.#queue[0]?.item !== q.item) { this.#told = 0; this.out.played({ t: "played", item: q.item, at: q.at, cut: false }) }
    }
  }
  /** Stops at once and says where. */
  #stop(which: (item: number) => boolean): void {
    const first = this.#queue.find((q) => which(q.item))
    this.#queue = this.#queue.filter((q) => !which(q.item))
    if (first) { this.stopped.push({ item: first.item, at: first.at }); this.out.played({ t: "played", item: first.item, at: first.at, cut: true }) }
  }
  get playing(): boolean { return this.#queue.length > 0 }
  mic(wave: Int16Array): void { const b = new Uint8Array(wave.buffer, wave.byteOffset, wave.byteLength); for (let at = 0; at < b.length; at += 960) { const part = b.subarray(at, at + 960), f = new Uint8Array(1 + part.length); f[0] = MIC; f.set(part, 1); this.out.mic(f) } }
  /** The person speaks. The client hears it first and does not wait for the host. */
  say(words: string, ms = 400): void { this.mic(silence(200)); this.#stop(() => true); this.mic(speech(words, ms)); this.mic(silence(1_600)) }
  close(): void { clearInterval(this.#timer) }
}
type Stage = Rig & { voice: Voice; ops: Ops; fake: FakeRealtime; phone: Phone; wrote: { item: string; words: string; via: string }[]; told: string[]; logs: string[]; op(name: string, args?: object): Promise<any>; talk(): string[]; state(want: string): Promise<unknown> }
type StageOptions = FakeOptions & { limits?: Partial<typeof LIMITS>; key?: string; hostKey?: string | null; start?: object | null; speed?: number; /** An agent writes in the folder, so the test has one of its own. */ own?: true }
const stage = (work: (s: Stage) => Promise<void>, { limits, start = {}, hostKey, speed, own, ...more }: StageOptions = {}) => async () => {
  const wrote: Stage["wrote"] = [], told: string[] = [], logs: string[] = [], fake = new FakeRealtime(more)
  let voice!: Voice
  const r = await rig({ ...(own ? {} : { folder: shared }), ended: (id) => voice.ended(id), perform: (op, args, actor) => ops.perform(op, args, actor) }), views = new Views(r.store)
  const ops: Ops = new Ops({ store: r.store, runs: r.runs, asks: r.asks, views, router: r.router, meter: r.meter, data: r.data, wake: () => {}, say: (space, item, words, via) => voice.hear(space, item, words, via) })
  const env = { ...(hostKey === null ? {} : { OPENAI_API_KEY: hostKey ?? fake.o.key }), OPENAI_BASE_URL: fake.url }
  voice = new Voice({ store: r.store, ops, meter: r.meter, runs: r.runs, data: r.data, log: (t) => logs.push(t), port: openai({ data: r.data, env, log: (t) => logs.push(t) }), talk: { hear: (_, item, words, via) => { wrote.push({ item, words, via }) }, ended: (id) => { told.push(id) } }, ...(limits ? { limits } : {}) })
  for (const op of voice.ops()) ops.add(op)
  const phone = new Phone({ mic: (b) => { expect(voice.sound("phone", b)).toBe(true) }, played: (f) => voice.played("phone", f) }, speed)
  voice.join("phone", { frame: (f) => phone.frame(f), sound: (b) => phone.sound(b) })
  const op = (name: string, args: object = {}) => ops.perform(name, args as never, { kind: "person", client: "phone" })
  const until: Rig["until"] = (f, ms = 4_000) => r.until(f, ms).catch((e: Error) => { throw new Error(`${e.message.split("\n")[0]} ${JSON.stringify({ now: phone.now, talk: s.talk(), logs, faults: fake.faults, events: fake.events.slice(-12), sessions: fake.sessions.map((x) => [x.alive, x.received, x.said]) })}`) })
  const s: Stage = { ...r, until, voice, ops, fake, phone, wrote, told, logs, op, talk: () => r.store.page(r.space).items.map((i) => `${i[2].kind}: ${i[3]}`), state: (want) => until(() => phone.now?.state === want) }
  try {
    if (start) await op("voice.start", start)
    await work(s)
    expect(fake.faults).toEqual([]); expect(phone.faults).toEqual([])
    // The key is in no frame, no log and no row.
    const all = JSON.stringify([phone.frames, logs, r.store.db.query("SELECT * FROM body").all(), r.store.db.query("SELECT * FROM turn").all(), r.store.image()]); expect(all).not.toContain("sk-test")
  } finally { phone.close(); voice.close(); fake.close(); await r.close() }
}

const middle = (a: number[], part = 0.5): number => a.toSorted((x, y) => x - y)[Math.floor(a.length * part)]!

// The limit is for a computer that others use too. Alone, no test here needs five seconds.
setDefaultTimeout(20_000)
/** One project for all tests that only talk. Making one takes a second on a busy computer. */
let shared = ""
let fakes: Fakes
// The first rig asks every fake agent who it is. That takes seconds, so it happens before the clock of a test starts.
beforeAll(async () => { fakes = installFakes(); shared = project(); await (await rig({ folder: shared })).close() }); afterAll(() => { fakes.remove(); rmSync(shared, { recursive: true, force: true }) })

// One after the other: they measure time, and the setup of another test would block the same loop.
describe("a conversation with sound", () => {
  test("a frame of the socket is read at any address", () => {
    const b = Buffer.alloc(964); b[3] = MIC; b.writeInt16LE(-321, 4)
    const pcm = parseMic(b.subarray(3))!; expect(new Int16Array(pcm.buffer, pcm.byteOffset, 1)[0]).toBe(-321); b.fill(0); expect(pcm[0]).not.toBe(0)
    for (const bad of [[MIC], [MIC, 1], [1, 2, 3], []]) expect(parseMic(new Uint8Array(bad))).toBeNull()
    expect(parseMic(new Uint8Array(1 + 48_002).fill(MIC, 0, 1))).toBeNull()
  })
  test("words arrive whole, the answer is heard whole, and both are items", stage(async (s) => {
    s.phone.say("How are you?"); await s.until(() => s.talk().length === 2 && !s.phone.playing)
    await s.state("listening"); expect(s.fake.heard).toEqual(["How are you?"]); expect(s.talk()).toEqual(["you: How are you?", "say: I am fine, thank you."])
    const items = s.store.page(s.space).items.map((i) => i[2]); expect(items.map((i) => i.via)).toEqual(["voice", "voice"]); expect(items[1]).toMatchObject({ live: false }); expect(s.phone.heard.get(1)).toBe(s.phone.came.get(1)!)
    expect(s.phone.frames.filter((f) => f.t === "voice").map((f) => f.t === "voice" ? f.state : "").filter((x, i, a) => x !== a[i - 1])).toEqual(["listening", "hearing", "thinking", "speaking", "listening"])
    const used = await s.op("usage"); expect(used.find((u: any) => u.role === "voice")).toMatchObject({ agent: "openai", model: "gpt-realtime-2.1", turns: 1, failed: 0, in: 1000 }); expect(s.wrote).toEqual([])
  }, { model: () => ({ say: "I am fine, thank you." }) }))

  test("speaking over the answer stops it at the sample that was heard", stage(async (s) => {
    const long = "This is a long answer with many words that nobody wants to hear to its end because it goes on and on."
    s.phone.say("Tell me everything."); await s.until(() => (s.phone.heard.get(1) ?? 0) > 30_000); expect(s.phone.playing).toBe(true)
    s.phone.say("Shorter please."); const stop = s.phone.stopped[0]!; expect(s.phone.playing).toBe(false)
    await s.until(() => s.talk().at(-1) === "say: Fine." && !s.phone.playing); await s.state("listening")
    // The provider and the conversation end at the same place, and that is what was heard.
    const cut = s.fake.sessions[0]!.truncated; expect(cut).toHaveLength(1); expect(cut[0]!.ms).toBe(Math.floor(stop.at / 24)); expect(stop.at).toBe(s.phone.heard.get(1)!)
    const said = s.store.page(s.space).items.find((i) => i[2].kind === "say")!; expect(said[2].meta).toEqual({ cut: true }); expect(long.startsWith(said[3])).toBe(true); expect(said[3].length).toBeLessThan(long.length * stop.at / 24_000 / (long.length / 15) + 12); expect(said[3].length).toBeGreaterThan(5)
    expect(s.talk()).toEqual(["you: Tell me everything.", `say: ${said[3]}`, "you: Shorter please.", "say: Fine."])
  }, { speed: 6, pace: 2, model: (a) => ({ say: a.words.startsWith("Tell") ? "This is a long answer with many words that nobody wants to hear to its end because it goes on and on." : "Fine." }) }))

  test("an answer that nobody heard leaves no trace", stage(async (s) => {
    s.phone.say("One."); await s.until(() => s.fake.sessions[0]?.items.some((i) => i.role === "assistant") && s.phone.came.size > 0)
    s.phone.say("Two."); await s.until(() => s.fake.sessions[0]!.deleted.length === 1); await s.until(() => s.talk().includes("you: Two.")); expect(s.talk().slice(0, 2)).toEqual(["you: One.", "you: Two."])
  }, { speed: 0, pace: 30, late: 1, model: () => ({ say: "A sentence that is not heard at all, ever." }) }))

  test("a spoken task starts one agent, and its end is told at a pause", stage(async (s) => {
    s.phone.say("Fix the failing test."); await s.until(() => s.talk().includes("say: I started it."), 8_000)
    // Somebody speaks while the run ends. The news waits.
    await s.until(() => s.store.all("run")[0]?.[1].state === "done", 8_000); await s.until(() => s.talk().includes("say: The test passes now."), 8_000)
    expect(s.store.all("run")).toHaveLength(1); expect(s.read("fixed.txt")).toBe("yes\n"); expect(s.told).toEqual([s.store.all("run")[0]![0]])
    const news = s.fake.sessions[0]!.notes.find((n) => n.startsWith("Work ended"))!; expect(news).toContain("I fixed it."); expect(s.store.page(s.space).items.at(-1)![2].ref).toBe(s.store.all("run")[0]![0])
    expect((s.fake.sessions[0]!.items.find((i) => i.role === "result"))!.text).toContain('"run"')
  }, { model: (a) => a.items.at(-1)!.text.startsWith("Work ended") ? { say: "The test passes now." } : a.results.length > 0 ? { say: "I started it." } : { calls: [{ name: "delegate", args: { title: "Fix the test", task: "@write fixed.txt yes\n@say I fixed it." } }] }, own: true }), 20_000)

  test("a stop acts from the words, and the model's own call does nothing more", stage(async (s) => {
    const run = s.start({ id: "a", title: "a", kind: "command", command: "echo up; sleep 30" }); await s.until(() => s.store.page(`${run}/a`).items.some((i) => i[3].includes("up")))
    const stops: string[] = [], stop = s.ops.all.get("stop")!; s.ops.add({ ...stop, run: (a, actor, id, signal) => { stops.push(actor.kind); return stop.run(a, actor, id, signal) } })
    s.phone.say("Stop."); await s.until(() => s.store.get("run", run)!.state === "stopped"); await s.until(() => s.talk().includes('say: Stopped "T".') && !s.phone.playing); await s.state("listening"); await Bun.sleep(100)
    expect(stops).toEqual(["person"]); expect(s.talk().filter((t) => t.startsWith("say"))).toEqual(['say: Stopped "T".'])
    const calls = s.fake.sessions[0]!.items.filter((i) => i.role === "result"); for (const c of calls) expect(c.text).toMatch(/already|Not done/)
  }, { late: 40, model: (a) => a.results.length > 0 ? { say: "It is stopped." } : { calls: [{ name: "stop", args: { run: "r_unknown" } }] } }))

  test("the host works less than a millisecond on a piece of sound", async () => {
    // From the moment a frame is here until it has left again, both ways. Everything in between runs without a pause.
    const Real = globalThis.WebSocket, up: number[] = [], down: number[] = []; let came = 0
    globalThis.WebSocket = class extends Real { override set onmessage(f: any) { super.onmessage = (m: MessageEvent) => { came = performance.now(); f.call(this, m) } } } as typeof WebSocket
    try {
      await stage(async (s) => {
        const sound = s.phone.sound.bind(s.phone); s.phone.sound = (b) => { down.push(performance.now() - came); sound(b) }; s.phone.say("Talk."); await s.until(() => down.length >= 150, 8_000)
        const b = new Uint8Array(961); new Int16Array(480).forEach((_, i) => new DataView(b.buffer).setInt16(1 + i * 2, i % 2 ? 9_000 : -9_000, true)); b[0] = MIC
        for (let i = 0; i < 500; i++) { const at = performance.now(); s.voice.sound("phone", b); up.push(performance.now() - at); if (i % 50 === 0) await Bun.sleep(1) }
      }, { pace: 2, model: () => ({ say: "word ".repeat(50) }) })()
    } finally { globalThis.WebSocket = Real }
    console.log(`the host's own work: ${middle(up).toFixed(3)} ms for 20 ms from the microphone (p95 ${middle(up, 0.95).toFixed(3)}), ${middle(down).toFixed(3)} ms for 100 ms to the loudspeaker (p95 ${middle(down, 0.95).toFixed(3)})`)
    expect(middle(up)).toBeLessThan(1); expect(middle(down)).toBeLessThan(1)
  }, 20_000)

  test("speech starts work, corrects it and stops it", stage(async (s) => {
    s.phone.say("Fix the parser and the printer."); await s.until(() => s.store.all("run")[0]?.[1].steps[0]?.state === "working" && s.talk().includes("say: I started it."), 8_000); const run = s.store.all("run")[0]![0]; await s.until(() => s.store.page(`${run}/work`).items.length > 0)
    s.phone.say("No, only the parser."); await s.until(() => s.talk().includes("say: I told it."), 8_000); expect(s.store.page(`${run}/work`).items.filter((i) => i[2].kind === "you").map((i) => i[3])).toEqual(["@wait 9000", "Only the parser."])
    s.phone.say("Stop."); await s.until(() => s.store.get("run", run)!.state === "stopped", 8_000); await s.until(() => s.talk().includes('say: Stopped "Fix it".')); expect(s.store.all("run")).toHaveLength(1)
  }, { model: (a) => a.results.length > 0 ? { say: a.words.startsWith("Fix") ? "I started it." : "I told it." } : { calls: [a.words.startsWith("Fix") ? { name: "delegate", args: { title: "Fix it", task: "@wait 9000" } } : { name: "steer", args: { run: /"run":"(\w+)"/.exec(a.items.find((i) => i.role === "result")!.text)![1], text: "Only the parser." } }] }, own: true }), 20_000)

  test("the reflexes answer without the model", stage(async (s) => {
    s.phone.say("What needs me?"); await s.until(() => s.talk().includes("say: Nothing waits for you.")); await s.until(() => s.fake.events.filter((e) => e.endsWith("response.create")).length >= 1); await s.state("listening")
    expect(s.talk()).toEqual(["you: What needs me?", "say: Nothing waits for you."]); expect((s.phone.heard.get(s.phone.now!.quiet + 1) ?? 1)).toBeGreaterThan(0)
  }, { model: () => ({ say: "Let me look." }), pace: 3, late: 1 }))

  test("no speech approves what cannot be taken back", stage(async (s) => {
    for (const [title, body] of [["Allow this command?", "git push --force origin main"], ["Go on?", "This deletes the table users."]] as const) {
      const ask = s.asks.open({ space: s.space, title, body, subject: { title } }); s.store.change((tx) => tx.edit("ask", ask, { seen: 1 }))
      const had = s.talk().length; s.phone.say("Yes."); await s.until(() => s.talk().slice(had).includes(`say: ${PRESS}`)); expect(s.store.get("ask", ask)!.state).toBe("open"); s.asks.withdraw(ask); await s.state("listening")
    }
    const fine = s.asks.open({ space: s.space, title: "Use tabs?", subject: 1 }); s.store.change((tx) => tx.edit("ask", fine, { seen: 1 })); s.phone.say("Yes."); await s.until(() => s.store.get("ask", fine)!.answer === "yes")
    // The way without a key has the same wall.
    await s.op("voice.start", { way: "words" }); const ask = s.asks.open({ space: s.space, title: "Allow this command?", body: "rm -rf build", subject: 2 }); s.store.change((tx) => tx.edit("ask", ask, { seen: 1 })); await s.op("say", { text: "Yes", via: "voice" }); await Bun.sleep(30); expect(s.store.get("ask", ask)!.state).toBe("open"); expect(s.wrote).toEqual([])
    // A "yes" that began before the question was there belongs to something else.
    s.asks.withdraw(ask); const late = s.asks.open({ space: s.space, title: "Use spaces?", subject: 3 }); s.store.change((tx) => tx.edit("ask", late, { seen: 5_000 })); expect(understand("yes", around(s.store, s.ops, s.space, 4_000))).toMatchObject({ ops: [] }); expect(understand("yes", around(s.store, s.ops, s.space, 9_000))).toMatchObject({ ops: [{ op: "answer" }] })
  }, { model: () => ({ say: "Okay." }) }))

  test("a key: down, speak, up", stage(async (s) => {
    s.phone.mic(silence(300)); await s.op("voice.talk", { down: true }); await s.state("hearing"); s.phone.mic(speech("Only the parser.", 600)); await s.op("voice.talk", { down: false }); await s.until(() => s.talk().includes("say: Okay."))
    expect(s.fake.heard).toEqual(["Only the parser."]); expect(s.talk()[0]).toBe("you: Only the parser."); await s.state("listening")
    // A short press sends nothing. Without a key down, nothing is sent at all.
    const had = s.fake.sessions[0]!.received; s.phone.mic(speech("secret")); await Bun.sleep(20); expect(s.fake.sessions[0]!.received).toBe(had)
    await s.op("voice.talk", { down: true }); s.phone.mic(speech("x", 60)); await s.op("voice.talk", { down: false }); await Bun.sleep(30); expect(s.fake.heard).toHaveLength(1)
    // A short press that keeps the microphone open sends the first words again.
    await s.op("voice.talk", { down: true }); s.phone.mic(speech("Now open.", 200)); await s.op("voice.start", { hold: false }); await s.until(() => s.fake.sessions[0]!.setup.audio.input.turn_detection !== null); await s.state("hearing"); s.phone.mic(silence(1_600)); await s.until(() => s.fake.heard.includes("Now open."))
  }, { start: { hold: true } }))

  test("the key can be in a file, and a folder can have any name", stage(async (s) => {
    s.store.change((tx) => tx.edit("space", s.space, { name: "my <odd>\nname" })); expect(await s.op("voice.start", { way: "sound" }).then(() => "fine", (e: Error) => e.message)).toContain("needs an OpenAI key")
    writeFileSync(join(s.data, "openai-key"), `${s.fake.o.key}\n`, { mode: 0o600 }); await s.op("voice.start"); s.phone.say("Hello."); await s.until(() => s.talk().includes("say: Okay.")); expect(s.fake.sessions[0]!.setup.audio.input.transcription.keywords).toContain("my odd name")
  }, { hostKey: null, start: null }))

  test("a tool that takes long is told later, and not to a voice that was switched off", stage(async (s) => {
    let end = () => {}; s.ops.add({ name: "slow.look", title: "A slow look", about: "Takes long.", who: ["talk"], args: { type: "object", properties: {}, additionalProperties: false }, run: () => new Promise((ok) => { end = () => ok({ found: 7 }) }) }); await s.op("voice.start")
    s.phone.say("Look."); await s.until(() => s.talk().includes("say: I look."), 6_000); end(); await s.until(() => s.talk().includes("say: I found seven."), 6_000); expect(s.fake.sessions[0]!.notes.some((n) => n.includes('{"found":7}'))).toBe(true)
    s.phone.say("Look."); await s.until(() => s.talk().filter((t) => t === "say: I look.").length === 2, 6_000); await s.op("voice.stop"); await s.op("voice.start"); end(); await Bun.sleep(60); expect(s.fake.events.filter((e) => e.startsWith("2 response"))).toEqual([])
  }, { model: (a) => a.items.at(-1)!.text.startsWith("A slow look has ended") ? { say: "I found seven." } : a.results.length > 0 ? { say: "I look." } : { calls: [{ name: "slow_look", args: {} }] }, start: null }), 20_000)

  test("silence is not sent, a quiet session closes, and speech opens the next one with the conversation", stage(async (s) => {
    s.phone.say("My name is Ada."); await s.until(() => s.talk().includes("say: Okay.") && !s.phone.playing); const first = s.fake.sessions[0]!, had = first.received
    s.phone.mic(silence(10_000)); await Bun.sleep(20); expect(first.received - had).toBeLessThan(24_000 * 1.7); await s.until(() => !first.alive, 3_000); expect(s.phone.now!.state).toBe("listening")
    s.phone.say("What is my name?"); await s.until(() => s.talk().length === 4); expect(s.fake.sessions).toHaveLength(2); expect(s.fake.heard).toEqual(["My name is Ada.", "What is my name?"]); expect(s.fake.sessions[1]!.notes[0]).toContain("Person: My name is Ada.\nYou: Okay.")
    expect((await s.op("usage")).find((u: any) => u.role === "voice session").turns).toBeGreaterThanOrEqual(1)
  }, { limits: { quiet: 400 } }))

  test("a session is renewed before its end, and nobody notices", stage(async (s) => {
    s.phone.say("One."); await s.until(() => s.talk().length === 2 && !s.phone.playing); await s.until(() => s.fake.sessions.length === 2, 4_000); await s.until(() => !s.fake.sessions[0]!.alive)
    s.phone.say("Two."); await s.until(() => s.talk().length === 4); expect(s.fake.sessions[1]!.notes[0]).toContain("Person: One."); expect(s.fake.heard).toEqual(["One.", "Two."]); expect(s.phone.frames.some((f) => f.t === "voice" && (f.way === "words" || f.text !== undefined))).toBe(false)
  }, { lasts: 3, limits: { renew: 1_800 } }))

  test("a session that ends in the middle of a sentence gives it to the next one", stage(async (s) => {
    s.phone.mic(silence(100)); s.phone.mic(speech("Do not lose this.", 500)); await s.state("hearing"); s.fake.sessions[0]!.end(1001); await s.until(() => s.fake.sessions.length === 2); s.phone.mic(silence(1_600))
    await s.until(() => s.talk().length === 2); expect(s.talk()).toEqual(["you: Do not lose this.", "say: Okay."]); expect(s.phone.now!.way).toBe("sound")
  }, { limits: { young: 0 } }))

  test("typed words are answered aloud, and commands are not", stage(async (s) => {
    await s.until(() => s.fake.events.length > 0); await Bun.sleep(50); await s.op("say", { text: "Hello there" }); await s.until(() => s.talk().length === 2 && !s.phone.playing); expect(s.talk()).toEqual(["you: Hello there", "say: Okay."]); expect(s.fake.sessions[0]!.items.filter((i) => i.role === "user").map((i) => i.text)).toEqual(["Hello there"])
    await s.op("say", { text: "/runs" }); expect(s.wrote.map((w) => w.words)).toEqual(["/runs"]); await s.op("voice.stop"); await s.op("say", { text: "And now?" }); expect(s.wrote[1]!.words).toBe("[Said aloud before this]\nPerson: Hello there\nYou: Okay.\n\n[Now]\nAnd now?"); expect(s.phone.now!.state).toBe("off")
  }))
})

describe("when the better way fails", () => {
  const falls = (name: string, sentence: RegExp, work: (s: Stage) => unknown, more: StageOptions = {}) => test(name, stage(async (s) => {
    const at = performance.now(); await work(s); await s.until(() => s.phone.now?.way === "words" && s.phone.now.state !== "off", 2_500); const ms = performance.now() - at
    const text = s.phone.frames.flatMap((f) => f.t === "voice" && f.text ? [f.text] : []); expect(text).toHaveLength(1); expect(text[0]).toMatch(sentence); expect(text[0]).not.toMatch(/—|sk-|undefined/); expect(ms).toBeLessThan(1_500)
    // The voice of the device says it, and the conversation goes on in the same second.
    await s.until(() => s.phone.pieces.length > 0); expect(text[0]!.startsWith(s.phone.pieces[0]!)).toBe(true); await s.op("say", { text: "Go on.", via: "voice" }); expect(s.wrote.at(-1)!.words).toContain("Go on.")
    expect((await s.op("usage")).find((u: any) => u.role === "voice").failed).toBe(1); for (const l of s.logs) expect(l).not.toMatch(/Incorrect|Something about/)
  }, more))
  falls("a key that is refused", /did not accept the key/, () => {}, { hostKey: "sk-test-wrong" })
  falls("no credit, before the start", /no credit left/, async (s) => { s.fake.status = 429; await s.op("voice.start") }, { start: null })
  falls("a provider that is down", /is busy/, async (s) => { s.fake.status = 503; await s.op("voice.start") }, { start: null })
  falls("a model that this key cannot use", /cannot use the model/, async (s) => { s.fake.status = 404; await s.op("voice.start") }, { start: null })
  falls("nobody answers at that address", /lost its connection/, async (s) => { s.fake.close(); await s.op("voice.start") }, { start: null })
  falls("no credit in the middle", /no credit left/, async (s) => { await s.until(() => s.fake.live.length === 1); s.fake.fail = { type: "insufficient_quota", code: "credit_balance_exhausted" }; s.phone.say("Fix it."); await s.until(() => s.wrote.length === 1); expect(s.wrote[0]!.words).toBe("Fix it.") })
  falls("a socket that breaks in the middle of a sentence", /lost its connection.*say that again/i, async (s) => { await s.until(() => s.fake.live.length === 1); s.phone.mic(speech("Half")); await s.state("hearing"); s.fake.sessions[0]!.end(1006) })
  falls("a limit on the session", /no credit left/, async (s) => { await s.until(() => s.fake.live.length === 1); s.fake.sessions[0]!.error("rate_limit_error", "rate_limit_exceeded") })
  falls("a session that answers nothing", /lost its connection/, async (s) => { await s.until(() => s.fake.live.length === 1); s.fake.mute = true; s.phone.say("Fix it."); await s.until(() => s.wrote.length === 1) }, { limits: { answer: 300 } })

  test("a device that cannot recognize speech says that voice failed", stage(async (s) => {
    s.fake.status = 503; await s.op("voice.start", { words: false }); await s.state("failed"); expect(s.phone.frames.flatMap((f) => f.t === "voice" && f.text ? [f.text] : [])).toEqual(["ChatGPT voice is busy. You can type."])
  }, { start: null }))
  test("a muted microphone sends nothing, and the voice still speaks", stage(async (s) => {
    await s.until(() => s.fake.sessions[0]?.setup.type); await s.op("voice.mute", { on: true }); await s.state("muted"); s.phone.say("Nobody hears this."); await s.op("say", { text: "Hello" }); await s.until(() => s.talk().includes("say: Okay.") && !s.phone.playing); expect(s.fake.sessions[0]!.received).toBe(0); expect(s.phone.heard.get(1)).toBeGreaterThan(0)
    await s.state("muted"); await s.op("voice.mute", { on: false }); s.phone.say("And now?"); await s.until(() => s.fake.heard.includes("And now?"))
  }))
  test("an answer that fails once is asked for again", stage(async (s) => { await s.until(() => s.fake.live.length === 1); s.fake.fail = { type: "invalid_request_error", code: "odd" }; s.phone.say("Hello."); await s.until(() => s.talk().includes("say: Okay.")); expect(s.phone.now!.way).toBe("sound") }))
  test("the better way comes back by itself when it works again", stage(async (s) => {
    s.fake.status = 503; await s.op("voice.start"); await s.until(() => s.phone.now?.way === "words"); s.fake.status = 0; await s.until(() => s.phone.now?.way === "sound", 3_000); s.phone.say("Are you back?"); await s.until(() => s.talk().includes("say: Okay."))
  }, { start: null, limits: { rest: 200 } }))
  test("without a key the device listens and reads, and nothing is asked of a provider", stage(async (s) => {
    expect(s.phone.now).toMatchObject({ way: "words", state: "listening" }); await s.op("say", { text: "Fix it", via: "voice" }); expect(s.wrote).toEqual([{ item: expect.any(String), words: "Fix it", via: "voice" }]); await s.state("thinking")
    const id = s.store.change((tx) => s.store.add(tx, { scope: s.space, kind: "say", live: true })); s.store.append(id, "I started **the fix**. It changes `src/a/b.ts`"); await s.until(() => s.phone.pieces.length === 1); expect(s.phone.pieces).toEqual(["I started the fix."]); s.store.append(id, " now.\n"); await s.until(() => s.phone.pieces.length === 2); expect(s.phone.pieces[1]).toBe("It changes b.ts now.")
    await s.op("voice.hush"); s.store.append(id, "Nobody hears this."); s.store.change((tx) => s.store.finish(tx, id)); await Bun.sleep(20); expect(s.phone.pieces).toHaveLength(2)
    const run = s.start({ id: "a", title: "a", kind: "command", command: "true" }); await s.until(() => s.told.includes(run)); await s.until(() => s.phone.pieces.at(-1) === "T worked."); await s.op("say", { text: "Be quiet", via: "voice" }); expect(s.wrote).toHaveLength(1); expect(s.fake.sessions).toHaveLength(0)
    expect(await s.op("voice.start", { way: "sound" }).then(() => "fine", (e: Error) => e.message)).toContain("needs an OpenAI key")
  }, { hostKey: null }))
  test("the newest microphone in a space wins, and a socket that ends takes its voice with it", stage(async (s) => {
    const other = new Phone({ mic: (b) => { s.voice.sound("tablet", b) }, played: (f) => s.voice.played("tablet", f) }), link = { frame: (f: VoiceFrame) => other.frame(f), sound: (b: Uint8Array) => other.sound(b) }; s.voice.join("tablet", link)
    await s.ops.perform("voice.start", {}, { kind: "person", client: "tablet" }); expect(s.phone.now).toMatchObject({ state: "off", text: "Voice moved to another device." }); other.say("Hello."); await s.until(() => s.talk().length === 2); expect(s.phone.came.size).toBe(0)
    s.voice.leave("tablet", link); await s.until(() => s.fake.live.length === 0); expect(await s.op("voice.mute", { on: true }).then(() => "fine", (e: Error) => e.message)).toBe("Voice is off."); other.close(); expect(other.faults).toEqual([])
  }))
})

// --- The whole host as its own process

const MAIN = join(import.meta.dir, "../src/main.ts")
type Call = { client: TestClient; phone: Phone; fake: FakeRealtime; space: string; folder: string; data: string; raw: string[] }
async function call(work: (c: Call) => Promise<void>, o: FakeOptions = {}): Promise<void> {
  const fake = new FakeRealtime(o), data = temp("host-"), folder = project()
  const p = Bun.spawn([process.execPath, MAIN, "--data", data, "--open", folder, "--tied"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, OPENAI_API_KEY: fake.o.key, OPENAI_BASE_URL: fake.url } })
  const log = new Response(p.stderr).text(), reader = p.stdout.getReader(); let line = ""
  while (!line.includes("\n")) { const r = await reader.read(); if (r.done) throw new Error(`the host ended: ${await log}`); line += Buffer.from(r.value).toString() }
  const client = await new TestClient(JSON.parse(line).url, readFileSync(join(data, "token"), "utf8")).open(), raw: string[] = []
  const phone = new Phone({ mic: (b) => client.ws.send(b), played: (f) => client.send(f) }), on = client.ws.onmessage!
  client.ws.onmessage = (m) => {
    if (typeof m.data !== "string") { const b = new Uint8Array(m.data as ArrayBuffer); if (b[0] === SPEAKER) return phone.sound(b) } else { raw.push(m.data); if (/^\{"t":"(voice|speak)"/.test(m.data)) return phone.frame(JSON.parse(m.data)) }
    on.call(client.ws, m)
  }
  try {
    const space = client.table("space")[0]![0]; client.send({ t: "watch", scope: space, limit: 200 }); await client.until(() => client.table("agent").filter(([, a]) => a.state === "ready").length === 5, "agents", 15_000)
    await work({ client, phone, fake, space, folder, data, raw })
    expect(client.faults).toEqual([]); expect(phone.faults).toEqual([]); expect(fake.faults).toEqual([])
  } catch (e) { p.kill("SIGTERM"); console.error(`the host wrote:\n${await log}`); throw e } finally { phone.close(); client.close(); p.kill("SIGTERM"); await p.exited; fake.close() }
  const logs = await log; for (const s of [logs, raw.join("\n"), ...readdirSync(data).filter((f) => statSync(join(data, f)).isFile()).map((f) => readFileSync(join(data, f), "latin1"))]) expect(s.includes(fake.o.key.slice(0, 12))).toBe(false)
  for (const f of [data, folder]) rmSync(f, { recursive: true, force: true })
}
describe("the whole host", () => {
  test("a task from the first word to an undo, and the other voice when the provider goes", () => call(async ({ client: c, phone, fake, folder }) => {
    expect(await c.op("voice.start")).toEqual({ way: "sound", name: "ChatGPT voice" }); phone.say("Add a file c with hello in it.")
    await c.until(() => c.talk().includes("say: I added the file."), "the spoken report", 15_000); expect(readFileSync(join(folder, "c.txt"), "utf8")).toBe("hello\n")
    const talk = c.talk(); expect(talk[0]).toBe("you: Add a file c with hello in it."); expect(talk).toContain("say: I started it."); expect(talk).toContain("run: Add c"); expect(talk.indexOf("say: I started it.")).toBeLessThan(talk.indexOf("say: I added the file."))
    phone.say("Show me the changes."); await c.until(() => c.table("view").some(([, v]) => v.kind === "diff" && v.place === "side"), "the diff")
    phone.say("Undo that."); await c.until(() => !existsSync(join(folder, "c.txt")), "the undo"); await c.until(() => c.talk().includes('say: Took back "Add c".'), "the words"); expect(c.table("run")).toHaveLength(1)
    // The provider goes away in the middle. The agent that writes knows what was said.
    fake.status = 503; for (const s of fake.live) s.end(1006); await c.until(() => phone.now?.way === "words", "the fallback", 2_000); await c.op("say", { text: "@say We talked about a file. It is gone.", via: "voice" }); await c.until(() => phone.pieces.includes("It is gone."), "the other voice")
    expect(phone.pieces.slice(-2)).toEqual(["We talked about a file.", "It is gone."]); await c.op("voice.stop"); expect(phone.now!.state).toBe("off")
  }, {
    model: (a) => {
      if (a.items.at(-1)!.text.startsWith("Work ended")) return { say: "I added the file." }
      if (a.results.length > 0) return { say: "I started it." }
      return a.words.startsWith("Add") ? { calls: [{ name: "delegate", args: { title: "Add c", task: "@write c.txt hello\n@say I added c.txt." } }] } : { say: "Okay." }
    }
  }), 40_000)

  // It prints and does not judge: on a busy computer this is mostly the time until the process may run. The work of the host has its own test.
  test("how long sound takes through the whole host", () => call(async ({ client: c, phone, fake }) => {
    await c.op("voice.start"); await c.until(() => fake.sessions[0]?.setup.type, "the session"); await Bun.sleep(50)
    const up: number[] = [], down: number[] = [], sent = new Map<number, number>(), left = new Map<number, number>()
    // A socket without the host, used at the same moments. The computer is shared, and its load slows both.
    const hop: number[] = [], echo = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, s) => s.upgrade(r) ? undefined : new Response(), websocket: { message: (_, m) => { hop.push(performance.now() - (m as Buffer).readDoubleLE(0)) } } }), ws = new WebSocket(`ws://127.0.0.1:${echo.port}`); await new Promise((ok) => { ws.onopen = ok })
    const alone = () => { const b = Buffer.alloc(961); b.writeDoubleLE(performance.now(), 0); ws.send(b) }
    // Each frame has its number as a sample. It is a loud frame, so the gate lets it pass.
    fake.arrived = (b) => { for (let i = 0; i + 960 <= b.length; i += 960) { const n = b.readInt16LE(i), at = sent.get(n); if (at !== undefined) { up.push(performance.now() - at); sent.delete(n) } } }
    for (let n = 1; n <= 200; n++) { const wave = new Int16Array(480).map((_, i) => i % 2 ? 9_000 : -9_000); wave[0] = 100 + n; sent.set(100 + n, performance.now()); phone.mic(wave); await Bun.sleep(3); alone(); await Bun.sleep(3) }
    fake.arrived = undefined; expect(up.length).toBeGreaterThan(190); phone.mic(silence(1_600)); const first = hop.splice(0)
    const sound = phone.sound.bind(phone); fake.leaves = (at) => { left.set(at, performance.now()); setTimeout(alone, 2) }; phone.sound = (b) => { const at = left.get(new DataView(b.buffer, b.byteOffset).getUint32(5, true)); if (at !== undefined) down.push(performance.now() - at); sound(b) }
    phone.say("Talk for a while."); await c.until(() => down.length >= 100, "the answer", 10_000); ws.close(); await echo.stop(true)
    // Each way crosses two sockets. What is left is the host.
    const f = (x: number) => x.toFixed(2), added = (all: number[], one: number[]) => middle(all) - 2 * middle(one)
    console.log(`a piece of sound, with both sockets: to the provider ${f(middle(up))} ms at the median and ${f(middle(up, 0.95))} at p95, to the client ${f(middle(down))} and ${f(middle(down, 0.95))}. One socket alone at the same time: ${f(middle(first))} and ${f(middle(hop))}. The host adds ${f(added(up, first))} and ${f(added(down, hop))} ms.`)
  }, { pace: 5, model: () => ({ say: "word ".repeat(70) }) }), 40_000)
})
