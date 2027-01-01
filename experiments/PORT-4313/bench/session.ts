/** A made-up coding agent working in a full-screen terminal program: spinner, clock, a scrolling log region, and
 *  a few results that are on screen for under a second before being painted over. Deterministic per seed. */
export interface Write { readonly t: number; readonly data: string }
export interface Planted { readonly needle: string; readonly t: number }

export const makeSession = (frames: number, cols = 120, rows = 36, seed = 1): { writes: Write[]; planted: Planted[] } => {
  const rnd = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n }
  const words = "read write parse build cache route query token index frame merge patch check retry stream socket".split(" ")
  const spin = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"]
  const writes: Write[] = [], planted: Planted[] = []
  const at = (y: number, x: number, s: string) => `\x1b[${y};${x}H${s}`
  let t = 1_700_000_000_000
  writes.push({ t, data: `\x1b[?1049h\x1b[2J${at(1, 1, "\x1b[7m agent \x1b[0m refactor the router")}${at(3, 1, "─".repeat(cols))}\x1b[5;${rows - 4}r` })
  const gap = Math.floor(frames / 6)
  for (let f = 1; f <= frames; f++) {
    t += 80
    let s = "\x1b[?2026h" + at(rows - 2, 1, `\x1b[36m${spin[f % 10]}\x1b[0m Working… ${(f * 0.08).toFixed(1)}s · ${f * 37} tokens\x1b[K`)
    if (rnd(3) === 0) {
      const path = `src/${words[rnd(16)]}/${words[rnd(16)]}.ts`
      s += at(rows - 4, 1, `\n\x1b[${31 + rnd(6)}m●\x1b[0m ${words[rnd(16)]} \x1b[1m${path}\x1b[0m:${rnd(900)} ${words[rnd(16)]} ${words[rnd(16)]}\x1b[K`)
    }
    // Status line: tests come and go. Planted failures stay for 8 frames (640 ms).
    if (f % gap === gap >> 1 && planted.length < 5) {
      const needle = `FAIL router/${words[rnd(16)]}.test.ts:${100 + rnd(800)} E${1000 + planted.length}`
      planted.push({ needle, t })
      s += at(rows - 1, 1, `\x1b[31m${needle}\x1b[0m\x1b[K`)
    } else if (f % gap === (gap >> 1) + 8) s += at(rows - 1, 1, "\x1b[32mall checks passed\x1b[0m\x1b[K")
    writes.push({ t, data: s + at(rows, 1, "> ") + "\x1b[?2026l" })
  }
  return { writes, planted }
}
/** Plain build output: LONG lines scrolling past, in 4 KiB writes. */
export const makeFlood = (bytes: number): string[] => {
  const out: string[] = []
  let s = "", n = 0
  for (let total = 0; total < bytes;) {
    s += `\x1b[2m[${String(n).padStart(7, "0")}]\x1b[0m compiling \x1b[32mpackage-${n % 97}\x1b[0m module ${(n * 2654435761 >>> 0).toString(16)} ok\r\n`; n++
    if (s.length >= 4096) { out.push(s); total += s.length; s = "" }
  }
  return out
}
