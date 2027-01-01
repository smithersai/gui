/** Random valid terminal streams through this engine and xterm.js: text, colours, attributes, cursor.
 *  bun bench/differential.ts CMP_DIR [ROUNDS] [wasm]   Pass another wasm file to test the test. */
import { readFileSync } from "node:fs"
import { Flag, Screen } from "../src/reel.ts"

const [cmp, rounds = "1500", wasm] = process.argv.slice(2) as [string, string?, string?]
const module = new WebAssembly.Module(readFileSync(wasm ?? new URL("../build/reel.wasm", import.meta.url)))
const { Terminal } = require(`${cmp}/node_modules/@xterm/headless`)
let seed = 7
const rnd = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n }
const pick = <T>(a: readonly T[]) => a[rnd(a.length)]!
const plain = ["\r\n", "\n", "\r", "\b", "\t", "\x1bM", "\x1bD", "\x1bE", "\x1b[4h", "\x1b[4l", "\x1b(0", "\x1b(B",
  "中文", "é", "e\u0301", "\x1b]0;title\x07", "\x1bP1$q\x1b\\", "\x1b[?25l", "\x1b[>1u", "\x1b[?u", "\x1b[38;5;200m", "\x1b[48;2;1;2;3m", "\x1b[38:2::9:8:7m", "\x1b[0m", "\x1b[m", "\x1b[4:0m", "\x1b[4:3m", "\x1b[r"]
const more = ["\r\x1b7\x1b[1;1Hxy\x1b8", "\x1b[Z", "\x1b[2Z", "\x1b[r\x1b[?1049h", "\x1b[r\x1b[?1049l", "\x1b[?7l", "\x1b[?7h"]
// Not generated, because xterm.js alone departs from the DEC manuals there: relative moves in origin mode (it adds the
// margin twice), a saved cursor after the screen scrolled or at a pending wrap, and the background of SD (T).
// test/reel.test.ts covers those by hand.
const make = (cols: number, rows: number) => {
  const s: string[] = []
  let alt = false
  for (let i = 0; i < 120; i++) switch (rnd(5)) {
    case 0: {
      const token = pick(rnd(4) ? plain : more)
      if (token.includes("1049")) { if (token.endsWith("h") === alt) break; alt = !alt }
      s.push(token)
      break
    }
    case 1: s.push(`\x1b[${rnd(5) ? rnd(rows + 2) : ""}${pick([..."ABCDEFGLMPSX@d`aeI"])}`); break
    case 2: s.push(pick([`\x1b[${rnd(rows + 2)};${rnd(cols + 2)}H`, `\x1b[${rnd(3)}J`, `\x1b[${rnd(3)}K`, `\x1b[${1 + rnd(rows)};${1 + rnd(rows)}r`, `\x1b[${rnd(9)}b`])); break
    case 3: s.push(`\x1b[${pick([1, 2, 3, 4, 7, 8, 9, 22, 23, 24, 27, 28, 29, 31, 39, 42, 49, 95, 104])}m`); break
    default: s.push(Array.from({ length: rnd(30) }, () => String.fromCharCode(32 + rnd(95))).join(""))
  }
  return s
}
const colour = (isDefault: boolean, rgb: boolean, v: number) => (isDefault ? 0 : ((rgb ? 2 : 1) << 24 | v) >>> 0)
/** "" if both agree, undefined if xterm.js threw. */
const compare = (cols: number, rows: number, s: string): string | undefined => {
  const a = new Screen(module, cols, rows, false), x = new Terminal({ cols, rows, allowProposedApi: true, logLevel: "off" })
  a.feed(new TextEncoder().encode(s))
  // write() would hang for good when xterm.js throws mid-parse, so parse synchronously and set those streams aside.
  try { x._core.writeSync(s) } catch { return undefined }
  const b = x.buffer.active
  if (a.cursor.y !== b.cursorY || a.cursor.x !== Math.min(b.cursorX, cols - 1)) return `cursor ${JSON.stringify(a.cursor)} xterm ${b.cursorX},${b.cursorY}`
  for (let y = 0; y < rows; y++) {
    const cells = a.cells(y), l = b.getLine(b.baseY + y)
    for (let i = 0; i < cols; i++) {
      const [cp, comb, fg, bg, fl] = cells.subarray(i * 5, i * 5 + 5) as unknown as [number, number, number, number, number], c = l.getCell(i)
      const text = (t: string) => t || " "
      const mine = [fl & Flag.spacer ? "half" : text(cp ? String.fromCodePoint(cp) + (comb ? String.fromCodePoint(comb) : "") : ""), fg, bg, ...[1, 2, 4, 8, 32, 64, 128].map((f) => !!(fl & f))]
      const theirs = [c.getWidth() === 0 ? "half" : text(c.getChars()), colour(c.isFgDefault(), c.isFgRGB(), c.getFgColor()), colour(c.isBgDefault(), c.isBgRGB(), c.getBgColor()),
        !!c.isBold(), !!c.isDim(), !!c.isItalic(), !!c.isUnderline(), !!c.isInverse(), !!c.isInvisible(), !!c.isStrikethrough()]
      if (mine[0] === " " && theirs[0] === " ") mine[1] = theirs[1] // the ink of an empty cell is invisible
      if (JSON.stringify(mine) !== JSON.stringify(theirs)) return `cell ${i},${y} reel ${JSON.stringify(mine)} xterm ${JSON.stringify(theirs)}`
    }
  }
  return ""
}
let bad = 0, threw = 0
for (let r = 0; r < +rounds; r++) {
  const cols = 5 + rnd(40), rows = 2 + rnd(12)
  let s = make(cols, rows)
  const why = compare(cols, rows, s.join(""))
  if (why === undefined) { threw++; continue }
  if (!why || bad++ >= 12) continue
  for (let i = s.length - 1; i >= 0; i--) { const less = s.toSpliced(i, 1); if (compare(cols, rows, less.join(""))) s = less } // shrink
  console.log(`round ${r} ${cols}x${rows}: ${compare(cols, rows, s.join(""))}\n   ${JSON.stringify(s)}`)
}
console.log(`differential: ${+rounds - threw - bad}/${+rounds - threw} streams identical to xterm.js; xterm.js itself threw on ${threw} more`)
process.exitCode = bad / (+rounds - threw) > 0.01 ? 1 : 0 // README.md lists the known differences
