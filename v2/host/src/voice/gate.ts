/**
 * Decides which sound leaves this computer.
 *
 * A room is quiet most of the time, and nobody wants a microphone that streams all day. The gate opens
 * when the sound is louder than the room and sends the moment before it too, because a word starts more
 * quietly than it goes on. It closes after silence, but never while the provider waits for the end of a
 * sentence: the provider needs to hear that silence to know that the sentence is over.
 *
 * It counts samples and has no clock, so the same sound always gives the same result.
 */
import { RATE } from "./port.ts"

const BLOCK = RATE / 50 // 20 ms
const BEFORE = RATE * 0.3, AFTER = RATE * 1.2, LONGEST = RATE * 10
/** The quietest speech, as the mean height of a wave of 32,768. It is about -48 dB. */
const LOUD = 130
/** Speech is this much louder than the room. The room is learned: down at once, up by a tenth in a second. */
const ABOVE = 2.5, RISE = 1.1 ** (BLOCK / RATE)

export class Gate {
  open = false
  /** The provider heard somebody start and has not said that they ended. */
  keep = false
  #room = 40; #loud = 0; #silent = 0
  #before: Uint8Array[] = []; #size = 0

  /** Takes sound of any length and gives what must be sent now. */
  push(pcm: Uint8Array): Uint8Array[] {
    const wave = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1), was = this.open
    for (let at = 0; at < wave.length; at += BLOCK) {
      const end = Math.min(at + BLOCK, wave.length)
      let sum = 0
      for (let i = at; i < end; i++) sum += wave[i]! * wave[i]!
      const height = Math.sqrt(sum / (end - at)), voice = height > Math.max(LOUD, this.#room * ABOVE)
      this.#room = Math.max(1, height < this.#room ? height : this.#room * RISE)
      if (voice) { this.#loud++; this.#silent = 0 } else { this.#loud = 0; this.#silent += end - at }
      // One loud block is a click. Two in a row are a voice.
      if (this.#loud >= 2) this.open = true
      else this.open = this.#silent < (this.keep ? LONGEST : this.open ? AFTER : 0)
    }
    if (this.open && !was) { const all = [...this.#before, pcm]; this.#before = []; this.#size = 0; return all }
    if (this.open || was) return [pcm]
    this.wait(pcm)
    return []
  }
  /** Keeps the last moment and sends nothing. */
  wait(pcm: Uint8Array): void {
    this.#before.push(pcm); this.#size += pcm.byteLength >> 1
    while (this.#before.length > 1 && this.#size - (this.#before[0]!.byteLength >> 1) >= BEFORE) this.#size -= this.#before.shift()!.byteLength >> 1
  }
  /** With a key, the person decides. This is the moment before the key went down. */
  take(): Uint8Array[] { const all = this.#before; this.#before = []; this.#size = 0; return all }
  close(): void { this.open = false; this.keep = false; this.#loud = 0; this.#silent = 0; this.take() }
}
