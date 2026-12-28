/**
 * What a voice provider is to the host, and what sound looks like on our own socket.
 *
 * The port asks for three things that not every provider has: the host decides when an answer starts, it
 * can end one, and it can cut the conversation at the moment that was really heard. A provider without
 * them would answer over a person or remember words that nobody heard. docs/VOICE.md says who fits.
 */
import type { Args, Fault, Json } from "../wire.ts"

/** PCM16, mono, little endian. Every client and the provider use this one rate, so nothing is converted. */
export const RATE = 24_000

export type Tool = { name: string; about: string; args: unknown }
export type Setup = { instructions: string; tools: readonly Tool[]; hold: boolean; /** Names that the recognizer should know. */ names: readonly string[] }

/** What the provider reports. `u` names one spoken sentence, `turn` is the number that the host gave to an answer. */
export type SoundEvent =
  | { t: "ready"; /** Milliseconds until the provider ends the session. */ left?: number }
  | { t: "began" | "ended"; u: string }
  | { t: "interim"; u: string; words: string }
  /** Without `words` the recognizer failed. The model still heard the sentence. */
  | { t: "final"; u: string; words?: string }
  | { t: "live"; turn: number }
  | { t: "audio"; turn: number; id: string; pcm: Uint8Array }
  | { t: "text"; turn: number; id: string; s: string }
  | { t: "call"; turn: number; call: string; name: string; args?: Args }
  /** `again` means that this answer failed and the session is fine. */
  | { t: "done"; turn: number; again?: true }
  | { t: "spent"; turn?: number; in: number; out: number; usd: number }
  /** The session is over. `ended` means that its time was up. */
  | { t: "gone"; fault: Fault | "ended" }

/** One session. Everything that comes before `use` waits in order. No call throws. */
export interface SoundSession {
  /** Takes over the conversation. `before` says what was said and done until now. */
  use(before: string): void
  hear(pcm: Uint8Array): void
  hold(on: boolean): void
  /** The key went up. The sound so far is the sentence `u`. */
  commit(u: string): void
  clear(): void
  /** Something to know. It asks for no answer. */
  note(words: string): void
  typed(words: string): void
  answer(turn: number): void
  /** Says something that the host starts. `exact` says these words, otherwise they are instructions. */
  tell(turn: number, words: string, exact: boolean): void
  cancel(turn: number): void
  /** The person heard this many milliseconds of a message. */
  truncate(id: string, ms: number): void
  /** The person heard nothing of a message. */
  forget(id: string): void
  output(call: string, value: Json): void
  close(): void
}
export interface SoundPort {
  readonly id: string
  /** What a person calls it. */
  readonly name: string
  readonly model: string
  /** True when a key is set. The key itself never leaves the adapter. */
  ready(): boolean
  open(setup: Setup, on: (e: SoundEvent) => void): SoundSession
}

// --- Our own socket

export type VoiceState = "off" | "listening" | "hearing" | "thinking" | "speaking" | "muted" | "failed"
export type Way = "sound" | "words"
export type VoiceFrame =
  | { t: "voice"; space: string; state: VoiceState; way: Way; /** Nothing up to this number may be heard any more. */ quiet: number; /** What the person says now. */ words?: string; /** One sentence for the person. */ text?: string }
  | { t: "speak"; space: string; item: string; n: number; s: string }
/** How far the client played. `at` counts samples from the start of the item. */
export type PlayedFrame = { t: "played"; item: number; at: number; cut: boolean }

export const MIC = 0x03, SPEAKER = 0x04
/**
 * The samples of a microphone frame, or null when it is not one. They are copied to an even address, because
 * only there can they be read as numbers. `slice` would not do: on a Buffer it gives a view.
 */
export function parseMic(frame: Uint8Array): Uint8Array | null {
  return frame[0] === MIC && frame.length > 1 && frame.length % 2 === 1 && frame.length <= 1 + RATE * 2 ? new Uint8Array(frame.subarray(1)) : null
}
export function speaker(item: number, at: number, pcm: Uint8Array): Uint8Array {
  const frame = new Uint8Array(9 + pcm.length), view = new DataView(frame.buffer)
  view.setUint8(0, SPEAKER); view.setUint32(1, item, true); view.setUint32(5, at, true)
  frame.set(pcm, 9)
  return frame
}
