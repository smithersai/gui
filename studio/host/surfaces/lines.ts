/**
 * Splits a stream of bytes into lines.
 *
 * - The bytes of a line are joined once, when its line feed arrives. A text that grows with every chunk
 *   would be copied again and again, and a call line can be almost 1 MiB.
 * - Nothing more is read while the reader handles a line, so lines never pile up as values here.
 * - A line over the limit yields its first bytes once, with `whole` false, as soon as it is too long.
 *   The rest of it is dropped. An unfinished line at the end of the stream says nothing.
 */
export interface Line {
  readonly bytes: Uint8Array
  readonly whole: boolean
}

const LINE_FEED = 0x0a
/** How much a line that is too long still shows, enough to name its call. */
const START = 4096

/** The first `length` bytes of all parts together. */
function joined(parts: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length)
  let at = 0
  for (const part of parts) {
    if (at >= length) break
    out.set(part.subarray(0, length - at), at)
    at += part.length
  }
  return out
}

export async function* linesOf(input: AsyncIterable<Uint8Array>, max: number): AsyncGenerator<Line, void, undefined> {
  let parts: Uint8Array[] = []
  let held = 0
  // Set while the rest of a line that was too long is still arriving.
  let skipping = false
  for await (const chunk of input) {
    for (let from = 0; from < chunk.length;) {
      const end = chunk.indexOf(LINE_FEED, from)
      const part = chunk.subarray(from, end < 0 ? chunk.length : end)
      from = end < 0 ? chunk.length : end + 1
      if (!skipping) {
        parts.push(part)
        held += part.length
        if (held > max) {
          const bytes = joined(parts, Math.min(held, START))
          parts = []
          held = 0
          skipping = true
          yield { bytes, whole: false }
        } else if (end >= 0) {
          const bytes = parts.length === 1 ? part : joined(parts, held)
          parts = []
          held = 0
          yield { bytes, whole: true }
        }
      }
      if (end >= 0) skipping = false
    }
  }
}
