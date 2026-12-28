/**
 * Every rule of voice about time and order, as one pure function.
 *
 * A person, a model, a microphone and a loudspeaker all go on at once, and their messages cross on the
 * way. So nothing here touches a socket or a clock: `step` takes the state and one event, and gives the
 * next state and what to do. The invariants are in docs/VOICE.md, and the tests walk through every order
 * of a small conversation to check them.
 *
 * The host starts every answer itself. The provider only says when somebody speaks. That way one place
 * knows whether an answer is owed, and a tool call can wait until the words that caused it are known.
 */
import type { Args, Fault, Json } from "../wire.ts"
import { RATE, type VoiceState, type Way } from "./port.ts"

export const LIMITS = {
  /** A sentence without words holds up its work for this long. The recognizer can fail. */
  words: 3_000,
  /** News waits for this much silence. */
  pause: 700,
  /** Nobody spoke for this long: the session closes, and opens again on speech. */
  quiet: 120_000,
  /** How long before its end a session is replaced, and how long one lasts when the provider does not say. */
  renew: 300_000, life: 3_600_000,
  /** A session that ends before this age did not end because of its age. */
  young: 10_000,
  opening: 5_000,
  /** An answer that sends nothing for this long is dead. */
  answer: 12_000,
  /** The client stopped the sound for a noise that the provider did not take for speech. After this time the answer goes on. */
  resume: 1_500,
  /** A client that must be quiet says where it stopped. After this time its last report counts. */
  report: 500,
  /** How long a provider that failed rests. Each failure doubles it, up to 16 times. */
  rest: 60_000,
  /** A shorter press of the key holds no words. */
  press: 250,
  /** The agent that writes has this long to say something before nobody waits for it any more. */
  asked: 60_000,
  /** How many answers in a row may come from tools alone. A model that repeats a wrong call stops here. */
  chain: 12
}
/** People speak about this many letters in a second. It is used only while the length of a message is not known. */
const LETTERS = 15
export const WAIT = "wait_for_user"

export type Act = { op: string; args: Args; /** Speech may not do this. */ danger?: boolean }
/** What the host understood without a model. It is the whole answer to a sentence. */
export type Quick = { ops: readonly Act[]; say?: string; /** The words mean everything of this kind. */ all?: boolean; stop?: boolean; hush?: boolean }

export type Event = { at: number } & (
  | { t: "start"; sound: boolean; able: boolean; hold: boolean }
  | { t: "stop" | "hush" | "tick" }
  | { t: "mute" | "noise" | "asked"; on: boolean }
  | { t: "talk"; down: boolean; /** Milliseconds of sound since the key went down. */ ms: number }
  | { t: "played"; item: number; samples: number; cut: boolean }
  | { t: "piece"; id: string; s: string }
  | { t: "typed"; u: string; words: string }
  | { t: "news"; id: string; words: string }
  /** That news is not true any more, for example because the question was answered by hand. */
  | { t: "old"; id: string }
  | { t: "said"; words: string }
  | { t: "result"; call: string; value: Json }
  | { t: "ready"; epoch: number; left?: number } | { t: "gone"; epoch: number; fault: Fault | "ended" }
  | { t: "began" | "ended"; epoch: number; u: string }
  | { t: "interim"; epoch: number; u: string; words: string }
  | { t: "final"; epoch: number; u: string; words?: string; quick?: Quick }
  | { t: "live"; epoch: number; turn: number }
  | { t: "audio"; epoch: number; turn: number; id: string; samples: number }
  | { t: "text"; epoch: number; turn: number; id: string; s: string }
  | { t: "call"; epoch: number; turn: number; call: string; name: string; args?: Args }
  | { t: "done"; epoch: number; turn: number; again?: true }
)

export type Effect =
  | { do: "open"; epoch: number } | { do: "close"; epoch: number }
  /** The session takes over the conversation. It is told what was said before. */
  | { do: "use"; epoch: number }
  /** Sends the sentence again that the last session did not hear to its end. */
  | { do: "replay" }
  | { do: "hold"; on: boolean } | { do: "commit"; u: string } | { do: "clear" }
  | { do: "answer"; turn: number; /** When the person stopped speaking. */ since: number } | { do: "tell"; turn: number; words: string; exact: boolean; ref?: string } | { do: "cancel"; turn: number }
  | { do: "truncate"; id: string; ms: number } | { do: "forget"; id: string }
  | { do: "play"; item: number; at: number } | { do: "speak"; id: string; n: number; s: string }
  /** The conversation: a sentence of the person, the words of an answer, and its end. */
  | { do: "wrote"; u: string; words: string } | { do: "typed"; u: string; words: string }
  | { do: "text"; item: number; s: string; ref?: string } | { do: "end"; item: number; cut: boolean }
  | { do: "quick"; u: string; quick: Quick } | { do: "perform"; call: string; name: string; args: Args } | { do: "output"; call: string; value: Json }
  /** The better way failed. The agent that writes takes what is still owed. */
  | { do: "fell"; fault: Fault; lost: boolean } | { do: "hand"; u: string; words: string; /** What was already done for it. */ did: readonly string[] } | { do: "back"; id: string }

type Line = { epoch: number; at: number; ready: boolean; /** When the next one is opened. */ renew: number }
type Utterance = { id: string; over: boolean; end: number; /** Its words are known, or nobody waits for them any more. */ settled: boolean; words?: string; quick?: boolean; did: string[] }
type Want = { t: "answer"; u: string } | { t: "say"; words: string } | { t: "news"; id: string; words: string } | { t: "resume" }
type Turn = { n: number; wants: Want[]; at: number; over: boolean; cut?: number; spoke: boolean; acted: boolean }
type Call = { id: string; turn: number; u?: string; name: string; args?: Args; state: "held" | "working" | "done" }
/** One message of the agent on its way to the person's ears. */
type Speech = { item: number; id: string; turn: number; got: number; played: number; text: string; shown: number; open: boolean; cut?: number; u?: string; ref?: string; /** Its words are on screen already. */ silent: boolean }

export type State = {
  limits: typeof LIMITS
  on: boolean; hold: boolean; muted: boolean; /** The client can recognize and read by itself. */ able: boolean
  way: Way; fault?: Fault
  line?: Line; next?: Line; epochs: number; retry?: number; fails: number; again: number; chain: number
  utterances: Utterance[]; hearing?: string; interim?: string; presses: number; noise: boolean
  wants: Want[]; turns: Turn[]; count: number; calls: Call[]; speech: Speech[]
  /** Text that must not appear before the sentence that it answers. */
  later: { u: string; effect: Effect }[]
  item: number; quiet: number; spoken: number; /** When the agent that writes was asked. */ asked?: number
  /** Something interrupted an answer, and nobody knows yet whether it was a person. */
  broken: boolean
  still: number; active: number
}
export const begin = (limits: Partial<typeof LIMITS> = {}): State => ({
  limits: { ...LIMITS, ...limits }, on: false, hold: false, muted: false, able: true, way: "words", epochs: 0, fails: 0, again: 0, chain: 0, utterances: [], presses: 0, noise: false,
  wants: [], turns: [], count: 0, calls: [], speech: [], later: [], item: 0, quiet: 0, spoken: 0, broken: false, still: 0, active: 0
})

const NOT_DONE = { done: false, note: "Not done. The person went on speaking. Decide again when they are finished." }
const QUICK = { done: true, note: "The host did what the person said already. Do nothing more for it." }
export const PRESS = "This one needs a press."
const RESUME = "A noise interrupted you, not the person. Go on from where you were cut off, without starting again."

const turnNow = (s: State): Turn | undefined => s.turns.find((t) => !t.over)
const find = (s: State, u: string): Utterance | undefined => s.utterances.find((x) => x.id === u)
/** The words of every sentence that an answer covers are known. */
const known = (s: State, t: Turn): boolean => t.wants.every((w) => w.t !== "answer" || find(s, w.u)?.settled !== false)
const waiting = (s: State): boolean => s.utterances.some((u) => u.over && !u.settled)
const busy = (s: State): boolean => s.hearing !== undefined || turnNow(s) !== undefined || s.speech.length > 0 || waiting(s) || s.calls.some((c) => c.state !== "done") || s.wants.some((w) => w.t !== "news") || s.noise || (s.way === "words" && (s.asked !== undefined || s.item > Math.max(s.spoken, s.quiet)))

/** Nothing goes on that news or the rest of an answer could disturb. They wait only for enough silence. */
const calm = (s: State): boolean => s.wants.every((w) => w.t === "news" || w.t === "resume") && !s.noise && s.hearing === undefined && !turnNow(s) && s.speech.length === 0 && !waiting(s) && !s.calls.some((c) => c.state !== "done")

/** What the client draws. */
export function view(s: State): { state: VoiceState; way: Way; quiet: number; words?: string } {
  const t = turnNow(s), owed = (w: Want) => w.t === "answer" || w.t === "say"
  const state: VoiceState = !s.on ? "off"
    : s.way === "words" ? !s.able ? "failed" : s.item > Math.max(s.spoken, s.quiet) ? "speaking" : s.muted ? "muted" : s.asked !== undefined ? "thinking" : "listening"
    : s.hearing !== undefined ? "hearing" : s.speech.some((p) => p.cut === undefined) ? "speaking"
    : (t && t.cut === undefined && t.wants.some(owed)) || s.wants.some(owed) || waiting(s) || s.calls.some((c) => c.state === "working") ? "thinking" : s.muted ? "muted" : "listening"
  return { state, way: s.way, quiet: s.quiet, ...(s.interim ? { words: s.interim } : {}) }
}

/** When the next `tick` can change something. */
export function deadline(s: State): number | undefined {
  const { limits: l } = s, due: number[] = [], t = turnNow(s)
  for (const u of s.utterances) if (u.over && !u.settled) due.push(u.end + l.words)
  for (const p of s.speech) if (p.cut !== undefined) due.push(p.cut + l.report)
  if (t) due.push(Math.max(t.at, t.cut ?? 0) + l.answer)
  for (const n of [s.line, s.next]) if (n && !n.ready) due.push(n.at + l.opening)
  if (s.line?.ready) { due.push(s.active + l.quiet); if (!s.next) due.push(s.line.renew) }
  if (s.on && s.asked !== undefined) due.push(s.asked + l.asked)
  if (s.on && s.way === "words" && s.retry !== undefined && !s.next) due.push(s.retry)
  if (s.on && s.line?.ready && calm(s)) { if (s.wants.length > 0) due.push(s.still + l.pause); else if (s.broken) due.push(s.still + l.resume) }
  return due.length === 0 ? undefined : Math.min(...due)
}

/** `before` is never changed. The rules work on a copy, which keeps them short. */
export function step(before: State, e: Event): [State, Effect[]] {
  const s: State = { ...before, utterances: before.utterances.map((u) => ({ ...u, did: [...u.did] })), wants: [...before.wants], turns: before.turns.map((t) => ({ ...t })), calls: before.calls.map((c) => ({ ...c })), speech: before.speech.map((p) => ({ ...p })), later: [...before.later], ...(before.line ? { line: { ...before.line } } : {}), ...(before.next ? { next: { ...before.next } } : {}) }
  const out: Effect[] = []
  apply(s, e, out)
  pump(s, e.at, out)
  s.utterances = s.utterances.slice(-16); s.turns = s.turns.slice(-8); s.calls = s.calls.slice(-64)
  return [s, out]
}

function apply(s: State, e: Event, out: Effect[]): void {
  const at = e.at
  // An older session can still talk. Its work is settled before it is replaced, so nothing it says counts.
  if ("epoch" in e && e.t !== "ready" && e.t !== "gone" && e.epoch !== s.line?.epoch) return
  switch (e.t) {
    case "start": {
      s.able = e.able
      if (s.on && (s.way === "sound") === e.sound) {
        if (s.hold === e.hold) return
        s.hold = e.hold
        // A short press keeps the microphone open. What was said so far is sent again, now without a key.
        const said = s.hearing !== undefined
        if (said) { drop(s, s.hearing!); out.push({ do: "clear" }) }
        out.push({ do: "hold", on: e.hold }); if (said) out.push({ do: "replay" })
        return
      }
      // The last sentence before the switch still waits for its words. It keeps its session.
      if (!s.on && e.sound && s.line && waiting(s)) { s.on = true; if (s.hold !== e.hold) { s.hold = e.hold; out.push({ do: "hold", on: e.hold }) } return }
      close(s, out)
      Object.assign(s, { ...begin(s.limits), epochs: s.epochs, count: s.count, presses: s.presses, item: s.item, quiet: s.item, on: true, able: e.able, hold: e.hold, way: e.sound ? "sound" : "words", still: at, active: at } satisfies State)
      delete s.fault; delete s.retry; delete s.interim; delete s.hearing; delete s.asked
      if (e.sound) open(s, at, out)
      return
    }
    case "stop": {
      if (!s.on) return
      if (s.hearing !== undefined) { drop(s, s.hearing); out.push({ do: "clear" }) }
      cut(s, at, out, false); settleSpeech(s, at, out)
      const owed = unanswered(s)
      s.on = false; s.muted = false; s.noise = false; delete s.asked; s.quiet = s.item
      // A person can say something and switch voice off at once. It still counts.
      for (const u of owed) if (u.settled && u.words) out.push({ do: "hand", u: u.id, words: u.words, did: u.did })
      giveBack(s, out); s.wants = []
      return leave(s, out)
    }
    case "mute": {
      s.muted = e.on
      if (e.on && s.hearing !== undefined) { drop(s, s.hearing); out.push({ do: "clear" }) }
      return
    }
    case "noise": {
      s.noise = e.on
      if (e.on) { s.active = at; if (s.on && s.way === "sound" && !s.line) open(s, at, out) } else s.still = Math.max(s.still, at)
      return
    }
    case "talk": {
      if (!s.on || !s.hold || s.way !== "sound" || s.muted) return
      if (e.down) {
        if (s.hearing !== undefined) return
        if (!s.line) open(s, at, out)
        return hear(s, `key${++s.presses}`, at, out)
      }
      const u = s.hearing
      if (u === undefined) return
      if (e.ms < s.limits.press) { drop(s, u); s.broken = false; out.push({ do: "clear" }); return }
      out.push({ do: "commit", u }); return over(s, find(s, u)!, at)
    }

    // --- What the person says
    case "began": return hear(s, e.u, at, out)
    case "ended": { if (!find(s, e.u)) hear(s, e.u, at, out); return over(s, find(s, e.u)!, at) }
    // Words that can still change may stop the sound. They do nothing else.
    case "interim": { if (!find(s, e.u)) hear(s, e.u, at, out); if (!find(s, e.u)!.settled) s.interim = e.words; return }
    case "final": return final(s, e, out)
    case "typed": {
      s.utterances.push({ id: e.u, over: true, end: at, settled: true, words: e.words, did: [] })
      s.active = at; s.chain = 0; cut(s, at, out, true); s.broken = false
      s.wants.push({ t: "answer", u: e.u })
      // A session that is not there yet reads these words in the conversation.
      if (s.line?.ready) out.push({ do: "typed", u: e.u, words: e.words })
      return
    }

    // --- What the host wants to say
    case "news": if (s.on) s.wants.push({ t: "news", id: e.id, words: e.words }); return
    case "old": s.wants = s.wants.filter((w) => w.t !== "news" || w.id !== e.id); return
    case "said": if (s.on && e.words !== "" && s.way === "sound") s.wants.push({ t: "say", words: e.words }); return

    // --- What the model does
    case "live": { const t = s.turns.find((t) => t.n === e.turn); if (t) t.at = at; return }
    case "audio": case "text": {
      const t = s.turns.find((t) => t.n === e.turn)
      if (!t || t.cut !== undefined || t.over) return
      t.at = at; s.again = 0
      let p = s.speech.find((p) => p.id === e.id)
      if (!p) {
        const w = t.wants.at(-1), first = t.wants[0]
        s.speech.push(p = { item: ++s.item, id: e.id, turn: t.n, got: 0, played: 0, text: "", shown: 0, open: true, silent: first?.t === "say", ...(w?.t === "answer" ? { u: w.u } : {}), ...(w?.t === "news" ? { ref: w.id } : {}) })
      }
      if (e.t === "text") { p.text += e.s; return }
      t.spoke = true; s.active = at; s.fails = 0
      out.push({ do: "play", item: p.item, at: p.got }); p.got += e.samples
      return
    }
    case "call": {
      if (s.calls.some((c) => c.id === e.call)) return
      const t = s.turns.find((t) => t.n === e.turn), w = t?.wants.findLast((w) => w.t === "answer"), u = w?.t === "answer" ? find(s, w.u) : undefined
      const c: Call = { id: e.call, turn: e.turn, name: e.name, state: "held", ...(u ? { u: u.id } : {}), ...(e.args ? { args: e.args } : {}) }
      s.calls.push(c)
      if (t) t.at = at
      // "Not done" would ask the model to try again, so it hears first that the host did it.
      if (u?.quick) return refuse(c, QUICK, out)
      // Only an answer to a person can act. News and answers that were cut cannot.
      if (!t || !w || t.cut !== undefined) return refuse(c, NOT_DONE, out)
      if (e.name === WAIT) return refuse(c, {}, out)
      if (known(s, t)) work(s, c, out)
      return
    }
    case "result": {
      const c = s.calls.find((c) => c.id === e.call)
      if (c?.state !== "working") return
      c.state = "done"; s.active = at
      if (!s.line?.ready) return
      out.push({ do: "output", call: c.id, value: e.value })
      return followUp(s, s.turns.find((t) => t.n === c.turn))
    }
    case "done": {
      const t = s.turns.find((t) => t.n === e.turn)
      if (!t || t.over) return
      t.over = true; s.still = Math.max(s.still, at)
      for (const p of s.speech) if (p.turn === t.n) { p.open = false; if (p.cut === undefined) show(s, p, at, out) }
      if (e.again && t.cut === undefined && !t.spoke && !t.acted) {
        if (++s.again > 1) return fail(s, "busy", at, out)
        s.wants.unshift(...t.wants); return
      }
      return followUp(s, t)
    }

    // --- What the person hears
    case "played": {
      if (s.way === "words") { if (e.item <= s.item) s.spoken = Math.max(s.spoken, e.item); if (e.cut) s.quiet = s.item; s.still = at; return }
      const p = s.speech.find((p) => p.item === e.item)
      if (!p) return
      // Messages are played in order. The one before this was heard to its end.
      for (const q of s.speech.filter((q) => q.item < p.item && q.cut === undefined)) { q.played = q.got; q.open = false; show(s, q, at, out) }
      p.played = Math.max(p.played, Math.min(e.samples, p.got))
      if (!e.cut) return p.cut === undefined ? show(s, p, at, out) : undefined
      // The client can stop by itself. When it only confirms that it stopped, a newer answer goes on.
      if (p.cut === undefined) cut(s, at, out, true)
      for (const q of s.speech.filter((q) => q.item >= p.item && q.cut !== undefined)) endSpeech(s, q, at, out)
      return
    }
    case "hush": {
      s.wants = s.wants.filter((w) => w.t === "answer" || w.t === "news"); delete s.asked; s.quiet = s.item
      cut(s, at, out, false); s.broken = false; return
    }
    case "asked": if (e.on) s.asked = at; else delete s.asked; return
    case "piece": if (s.on && s.way === "words") { delete s.asked; out.push({ do: "speak", id: e.id, n: ++s.item, s: e.s }) } return

    // --- Sessions
    case "ready": {
      const n = [s.line, s.next].find((n) => n?.epoch === e.epoch)
      if (!n) { out.push({ do: "close", epoch: e.epoch }); return }
      const left = e.left ?? s.limits.life
      n.ready = true; n.renew = at + left - Math.min(s.limits.renew, left / 4)
      if (n === s.line) { s.active = at; out.push({ do: "use", epoch: n.epoch }) }
      return
    }
    case "gone": {
      if (e.epoch === s.next?.epoch) { delete s.next; if (s.way === "words") rest(s, e.fault === "ended" ? "network" : e.fault, at); else if (s.line) s.line.renew = at + s.limits.rest / 2; return }
      if (e.epoch !== s.line?.epoch) return
      if (!s.on) { delete s.line; s.utterances = []; return }
      // Its time was up. That is no failure, so the next one goes on in the middle of a sentence.
      if (s.line.ready && at >= s.line.at + s.limits.young && (e.fault === "ended" || at >= s.line.renew)) return replace(s, at, out)
      return fail(s, e.fault === "ended" ? "network" : e.fault, at, out)
    }
    case "tick": return tick(s, at, out)
  }
}

/** Somebody starts to speak. Whatever the agent says ends now. */
function hear(s: State, id: string, at: number, out: Effect[]): void {
  if (find(s, id)) return
  s.utterances.push({ id, over: false, end: 0, settled: false, did: [] })
  s.hearing = id; s.active = at; delete s.interim
  cut(s, at, out, true)
}
/** The sentence is complete, and an answer is owed. */
function over(s: State, u: Utterance, at: number): void {
  if (u.over) return
  u.over = true; u.end = at; s.still = at; s.active = at
  s.chain = 0
  if (s.hearing === u.id) delete s.hearing
  if (s.on) s.wants.push({ t: "answer", u: u.id })
}
/** Forgets a sentence that was never complete. */
function drop(s: State, id: string): void {
  s.utterances = s.utterances.filter((u) => u.id !== id); s.wants = s.wants.filter((w) => w.t !== "answer" || w.u !== id); s.later = s.later.filter((l) => l.u !== id)
  if (s.hearing === id) { delete s.hearing; delete s.interim }
}

function final(s: State, e: Event & { t: "final" }, out: Effect[]): void {
  if (!find(s, e.u)) hear(s, e.u, e.at, out)
  const u = find(s, e.u)!, at = e.at
  over(s, u, at)
  // The first words count. The same sentence can never act again.
  if (u.words !== undefined) return
  if (e.words === undefined) { s.broken = false; return settle(s, u, out) }
  u.words = e.words.trim(); delete s.interim
  if (u.words !== "") out.push({ do: "wrote", u: u.id, words: u.words })
  if (!s.on) { u.settled = true; if (e.quick) out.push({ do: "quick", u: u.id, quick: safe(e.quick, u) }); else if (u.words !== "") out.push({ do: "hand", u: u.id, words: u.words, did: u.did }); return leave(s, out) }

  const mine = turnNow(s), forIt = mine?.wants.some((w) => w.t === "answer" && w.u === u.id) ? mine : undefined
  if (u.words === "") {
    // A cough or a door. It gets no answer, and what it interrupted goes on.
    s.wants = s.wants.filter((w) => w.t !== "answer" || w.u !== u.id)
    if (forIt && !forIt.spoke && !forIt.acted) { forIt.wants = forIt.wants.filter((w) => w.t !== "answer" || w.u !== u.id); cut(s, at, out, true) }
    if (s.broken) { s.broken = false; if (!s.wants.some((w) => w.t === "answer")) s.wants.push({ t: "resume" }) }
    return settle(s, u, out)
  }
  const wasBroken = s.broken
  s.broken = false; s.wants = s.wants.filter((w) => w.t !== "resume")
  if (!e.quick) return settle(s, u, out)

  const quick = safe(e.quick, u)
  // The model was faster, because the words came very late. Then the work is done and only the words are missing.
  if (e.quick.ops.length > 0 && quick.ops.length === 0 && quick.say === undefined) return settle(s, u, out)
  u.quick = true
  for (const c of s.calls) if (c.state === "held" && c.u === u.id) refuse(c, QUICK, out)
  s.wants = s.wants.filter((w) => w.t !== "answer" || (w.u !== u.id && !quick.stop && !quick.hush))
  if (forIt || quick.stop || quick.hush) {
    // The same answer may cover an earlier sentence. That one is still owed, unless the person stopped everything.
    const others = forIt && !forIt.spoke && !forIt.acted && !quick.stop && !quick.hush ? forIt.wants.filter((w) => w.t === "answer" && w.u !== u.id) : []
    cut(s, at, out, false); s.broken = false; s.wants.unshift(...others)
  }
  if (quick.stop) for (const c of s.calls) if (c.state === "held") refuse(c, NOT_DONE, out)
  settle(s, u, out)
  if (quick.hush) return
  // "Stop" while the agent talks and nothing runs means the talking. It has stopped.
  const { say, ...rest } = quick
  out.push({ do: "quick", u: u.id, quick: say === undefined || (quick.stop && quick.ops.length === 0 && wasBroken) ? rest : { ...rest, say } })
}
/** Speech never does what needs a press, and it does nothing that this sentence did already. */
function safe(q: Quick, u: Utterance): Quick {
  if (q.ops.some((o) => o.danger)) return { ops: [], say: PRESS }
  const ops = q.ops.filter((o) => q.all || !u.did.includes(o.op)), { say, ...rest } = q
  u.did.push(...ops.map((o) => o.op))
  return { ...rest, ops, ...(say !== undefined && (ops.length > 0 || q.ops.length === 0) && !(q.ops.length === 0 && u.did.length > 0) ? { say } : {}) }
}
/** The words of a sentence are known. What waited for them goes on. */
function settle(s: State, u: Utterance, out: Effect[]): void {
  u.settled = true; delete s.interim
  out.push(...s.later.filter((l) => l.u === u.id).map((l) => l.effect)); s.later = s.later.filter((l) => l.u !== u.id)
  for (const c of s.calls) if (c.state === "held") { const t = s.turns.find((t) => t.n === c.turn); if (t && known(s, t)) work(s, c, out) }
}

function work(s: State, c: Call, out: Effect[]): void {
  const t = s.turns.find((t) => t.n === c.turn)
  c.state = "working"; if (t) t.acted = true
  if (c.args === undefined) { out.push({ do: "perform", call: c.id, name: "", args: {} }); return }
  for (const w of t?.wants ?? []) if (w.t === "answer") find(s, w.u)?.did.push(c.name)
  out.push({ do: "perform", call: c.id, name: c.name, args: c.args })
}
function refuse(c: Call, value: Json, out: Effect[]): void { c.state = "done"; delete c.args; out.push({ do: "output", call: c.id, value }) }
/** After its tools have answered, the model says how it went. A newer sentence gets one answer for both. */
function followUp(s: State, t: Turn | undefined): void {
  if (!t?.over || t.cut !== undefined || !t.acted) return
  const calls = s.calls.filter((c) => c.turn === t.n)
  if (calls.some((c) => c.state !== "done")) return
  t.acted = false
  const w = t.wants.findLast((w) => w.t === "answer")
  if (w && !s.wants.some((x) => x.t === "answer") && ++s.chain <= s.limits.chain) s.wants.push(w)
}

/** Ends the answer that is made or heard now. `keep` says that a person is still owed what nobody heard. */
function cut(s: State, at: number, out: Effect[], keep: boolean): void {
  const t = turnNow(s)
  if (t && t.cut === undefined) {
    t.cut = at; out.push({ do: "cancel", turn: t.n })
    if (t.spoke || t.acted) s.broken = true
    else if (keep) s.wants.unshift(...t.wants.filter((w) => w.t === "answer" || w.t === "news"))
    for (const c of s.calls) if (c.turn === t.n && c.state === "held") refuse(c, NOT_DONE, out)
  }
  for (const p of s.speech) if (p.cut === undefined) { p.cut = at; s.broken = true }
  if (s.speech.length > 0 || s.way === "words") s.quiet = s.item
}
/** How many letters of a message a person has heard. */
function heard(p: Speech): number {
  if (!p.open && p.played >= p.got) return p.text.length
  const n = Math.min(p.text.length, Math.floor(p.open ? p.played / RATE * LETTERS : p.text.length * p.played / Math.max(p.got, 1)))
  if (n >= p.text.length) return n
  const space = p.text.lastIndexOf(" ", n)
  return Math.max(p.shown, space < 0 ? 0 : space)
}
function write(s: State, p: Speech, effect: Effect, out: Effect[]): void {
  if (p.silent) return
  if (p.u !== undefined && find(s, p.u)?.settled === false) s.later.push({ u: p.u, effect }); else out.push(effect)
}
/** Brings the words that were heard into the conversation, and ends a message that was heard to the end. */
function show(s: State, p: Speech, at: number, out: Effect[]): void {
  const n = heard(p), whole = !p.open && p.played >= p.got
  if (n > p.shown) { write(s, p, { do: "text", item: p.item, s: p.text.slice(p.shown, n), ...(p.ref ? { ref: p.ref } : {}) }, out); p.shown = n }
  if (!whole || p.cut !== undefined) return
  if (p.shown > 0) write(s, p, { do: "end", item: p.item, cut: false }, out)
  s.speech = s.speech.filter((q) => q !== p); s.still = Math.max(s.still, at); s.active = at
}
/** Ends a message where the person stopped hearing it, in our conversation and in the provider's. */
function endSpeech(s: State, p: Speech, at: number, out: Effect[]): void {
  const all = !p.open && p.played >= p.got
  if (p.played === 0) out.push({ do: "forget", id: p.id }); else if (!all) out.push({ do: "truncate", id: p.id, ms: Math.floor(p.played / (RATE / 1000)) })
  const n = p.played === 0 ? 0 : heard(p)
  if (n > p.shown) { write(s, p, { do: "text", item: p.item, s: p.text.slice(p.shown, n), ...(p.ref ? { ref: p.ref } : {}) }, out); p.shown = n }
  if (p.shown > 0) write(s, p, { do: "end", item: p.item, cut: !all }, out)
  s.speech = s.speech.filter((q) => q !== p); s.still = Math.max(s.still, at)
}
const settleSpeech = (s: State, at: number, out: Effect[]): void => { for (const p of [...s.speech]) endSpeech(s, p, at, out) }

/** Starts the next answer when nothing else goes on. There is one at a time. */
function pump(s: State, at: number, out: Effect[]): void {
  if (!s.on) return
  if (s.next?.ready && !busy(s)) take(s, at, out)
  if (s.way !== "sound") return
  if (s.wants.length > 0 && !s.line) open(s, at, out)
  if (!s.line?.ready || turnNow(s) || s.hearing !== undefined) return
  const first = s.wants.find((w) => w.t === "answer" || w.t === "say")
  const start = (wants: Want[]): Turn => { const t: Turn = { n: ++s.count, wants, at, over: false, spoke: false, acted: false }; s.turns.push(t); s.wants = s.wants.filter((w) => !wants.includes(w)); s.active = at; return t }
  if (first?.t === "say") { const t = start([first]); out.push({ do: "tell", turn: t.n, words: first.words, exact: true }); return }
  if (first) {
    // One answer covers everything that was said since the last one.
    const t = start(s.wants.filter((w) => w.t === "answer"))
    out.push({ do: "answer", turn: t.n, since: Math.max(...t.wants.map((w) => w.t === "answer" ? find(s, w.u)?.end ?? at : at)) }); return
  }
  // News never comes over a person, over an answer or into a pause between two words.
  if (s.broken && s.wants.length === 0 && calm(s) && at - s.still >= s.limits.resume) { s.broken = false; s.wants.push({ t: "resume" }) }
  if (s.wants.length === 0 || !calm(s) || at - s.still < s.limits.pause) return
  if (s.wants[0]!.t === "resume") { const t = start([s.wants[0]!]); out.push({ do: "tell", turn: t.n, words: RESUME, exact: false }); return }
  const news = s.wants.filter((w) => w.t === "news"), t = start(news)
  out.push({ do: "tell", turn: t.n, words: news.map((w) => w.words).join("\n\n"), exact: false, ref: news.at(-1)!.id })
}

// --- Sessions

function open(s: State, at: number, out: Effect[]): void { s.line = { epoch: ++s.epochs, at, ready: false, renew: at + s.limits.life }; out.push({ do: "open", epoch: s.line.epoch }) }
function close(s: State, out: Effect[]): void { for (const n of [s.line, s.next]) if (n) out.push({ do: "close", epoch: n.epoch }); delete s.line; delete s.next }
/** Changes to the session that waits. Nobody speaks now, so nobody notices. */
function take(s: State, at: number, out: Effect[]): void {
  if (s.line) out.push({ do: "close", epoch: s.line.epoch })
  s.line = s.next!; delete s.next
  s.way = "sound"; s.active = at; delete s.fault; delete s.retry
  s.quiet = Math.max(s.quiet, s.spoken)
  out.push({ do: "use", epoch: s.line.epoch })
}
/** The session ended by itself. A sentence that is still owed an answer is sent again to the next one. */
function replace(s: State, at: number, out: Effect[]): void {
  // An answer is still owed when nobody heard it, or when its tools wait for words that this session will not send.
  for (const t of s.turns) {
    const held = s.calls.some((c) => c.turn === t.n && c.state === "held")
    if (t.cut === undefined && (held || (!t.over && !t.spoke && !t.acted))) s.wants.unshift(...t.wants.filter((w) => w.t !== "resume"))
    if (held || !t.over) { t.over = true; t.cut ??= at }
  }
  const lost = s.utterances.filter((u) => !u.settled), owed = lost.filter((u) => !u.over || s.wants.some((w) => w.t === "answer" && w.u === u.id))
  for (const u of lost) if (!owed.includes(u)) settle(s, u, out)
  for (const c of s.calls) if (c.state !== "done") c.state = "done"
  for (const p of [...s.speech]) { p.open = false; if (p.cut === undefined) show(s, p, at, out) }
  // The next session finds the sentence by itself and names it anew. With a key, the name is ours and stays.
  if (!s.hold) for (const u of owed) drop(s, u.id)
  delete s.line
  if (s.next?.ready) take(s, at, out); else { if (s.next) out.push({ do: "close", epoch: s.next.epoch }); delete s.next; open(s, at, out) }
  if (owed.length > 0) out.push({ do: "replay" })
  if (s.hold) for (const u of owed) if (u.over) out.push({ do: "commit", u: u.id })
}
/** Sentences that nobody has answered. */
function unanswered(s: State): Utterance[] {
  const t = turnNow(s), wants = [...(t && !t.spoke && !t.acted ? t.wants : []), ...s.wants]
  return s.utterances.filter((u) => !u.quick && wants.some((w) => w.t === "answer" && w.u === u.id))
}
/** News that nobody has heard goes back to the agent that writes. */
function giveBack(s: State, out: Effect[]): void {
  const t = turnNow(s)
  for (const w of [...(t && !t.spoke ? t.wants : []), ...s.wants]) if (w.t === "news") out.push({ do: "back", id: w.id })
}
function rest(s: State, fault: Fault, at: number): void {
  s.fails++
  if (fault === "signin" || fault === "missing" || fault === "model") delete s.retry; else s.retry = at + s.limits.rest * (fault === "limit" ? 15 : 2 ** Math.min(s.fails - 1, 4))
}
/** The better way does not work now. The simple way takes over in the same moment, with everything that is owed. */
function fail(s: State, fault: Fault, at: number, out: Effect[]): void {
  const owed = unanswered(s), lost = s.utterances.some((u) => !u.settled)
  close(s, out)
  s.quiet = s.item; s.spoken = s.item
  const silent: Effect[] = []; for (const p of [...s.speech]) { p.u !== undefined && find(s, p.u) && (find(s, p.u)!.settled = true); endSpeech(s, p, at, silent) }
  out.push(...s.later.map((l) => l.effect), ...silent.filter((x) => x.do === "text" || x.do === "end")); s.later = []
  out.push({ do: "fell", fault, lost })
  for (const u of owed) if (u.settled && u.words) { out.push({ do: "hand", u: u.id, words: u.words, did: u.did }); s.asked = at }
  giveBack(s, out)
  s.way = "words"; s.fault = fault; s.wants = []; s.turns = []; s.calls = []; s.utterances = []; s.broken = false; delete s.hearing; delete s.interim
  rest(s, fault, at)
}
/** After voice is off, the session stays only until the last sentence has its words. */
function leave(s: State, out: Effect[]): void { if (!waiting(s)) { close(s, out); s.utterances = []; s.turns = []; s.calls = []; s.later = [] } }

function tick(s: State, at: number, out: Effect[]): void {
  const { limits: l } = s, t = turnNow(s)
  for (const u of s.utterances) if (u.over && !u.settled && at >= u.end + l.words) { s.broken = false; settle(s, u, out) }
  if (!s.on) return leave(s, out)
  for (const p of [...s.speech]) if (p.cut !== undefined && at >= p.cut + l.report) endSpeech(s, p, at, out)
  if (t && at >= Math.max(t.at, t.cut ?? 0) + l.answer) return fail(s, "network", at, out)
  if (s.line && !s.line.ready && at >= s.line.at + l.opening) return fail(s, "network", at, out)
  if (s.next && !s.next.ready && at >= s.next.at + l.opening) { out.push({ do: "close", epoch: s.next.epoch }); delete s.next; if (s.way === "words") rest(s, "network", at); else if (s.line) s.line.renew = at + l.rest / 2 }
  const ahead = (): void => { s.next = { epoch: ++s.epochs, at, ready: false, renew: at + l.life }; out.push({ do: "open", epoch: s.next.epoch }) }
  if (s.asked !== undefined && at >= s.asked + l.asked) delete s.asked
  if (s.way === "words") { if (s.retry !== undefined && at >= s.retry && !s.next) ahead(); return }
  if (!s.line) return
  if (at >= s.active + l.quiet) { if (!busy(s) && s.wants.length === 0) return close(s, out); s.active = at }
  if (s.line.ready && !s.next && at >= s.line.renew) ahead()
}
