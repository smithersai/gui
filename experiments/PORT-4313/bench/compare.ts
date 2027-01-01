/** Same bytes, three designs: the shipped text surface, xterm.js with history bolted on, and this engine.
 *  bun bench/compare.ts GUI_ROOT CMP_DIR [FRAMES] [FLOOD_MB] */
import { readFileSync } from "node:fs"
import { Reel } from "../src/reel.ts"
import { originalApplyChunk } from "./original.ts"
import { makeFlood, makeSession } from "./session.ts"
import { loadXterm, XtermArm } from "./xterm-arm.ts"

console.warn = () => {}
const [gui, cmp, frames = "45000", floodMb = "32"] = process.argv.slice(2) as [string, string, string?, string?]
const module = new WebAssembly.Module(readFileSync(new URL("../build/reel.wasm", import.meta.url)))
const applyChunk = originalApplyChunk(gui), lib = loadXterm(cmp)
const ms = (f: () => void) => { const t = performance.now(); f(); return performance.now() - t }
const pct = (a: number[], p: number) => a.toSorted((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]!.toFixed(2)
const row = (k: string, ...v: (string | number)[]) => console.log(k.padEnd(46), ...v.map((x) => String(x).padStart(16)))

const { writes, planted } = makeSession(+frames)
const chars = writes.reduce((n, w) => n + w.data.length, 0)
console.log(`\nAgent session: ${frames} frames, ${(+frames * 0.08 / 60).toFixed(0)} min, ${(chars / 1e6).toFixed(1)}M chars, ${planted.length} results visible for 0.64 s each`)
row("", "shipped", "xterm.js+history", "reel")
let pre = "", pre64 = false
const tail = writes.slice(-20000)
const tOld = ms(() => { for (const w of tail) pre = applyChunk(pre, w.data) })
pre = ""; for (const w of writes) pre = applyChunk(pre, w.data)
const xt = new XtermArm(lib, 120, 36), reel = new Reel(module, 120, 36, { capBytes: 1 << 30 })
const tX = ms(() => { for (const w of writes) xt.write(w.data, w.t) }), tR = ms(() => { for (const w of writes) reel.write(w.data, w.t) })
row("CPU per frame, no painting (µs)", (tOld / tail.length * 1e3).toFixed(1), (tX / writes.length * 1e3).toFixed(1), (tR / writes.length * 1e3).toFixed(1))
const good = (screen: string[], n: string) => screen.join("\n").includes(n)
let a = 0, b = 0, c = 0
for (const { needle } of planted) {
  if (pre.includes(needle)) a++
  const h = xt.search(needle); if (h.length && good(xt.at(h[0]!.pos), needle)) b++
  const g = reel.search(needle).hits; if (g.length && good(reel.at(g[0]!.pos).lines(), needle)) c++
}
row("transient results recovered after the session", `${a}/${planted.length}`, `${b}/${planted.length}`, `${c}/${planted.length}`)
const seeks = (at: (p: number) => unknown, end: number, n: number) => { let s = 99; const out: number[] = []; for (let i = 0; i < n; i++) { s = (s * 48271) % 2147483647; const p = s % end; out.push(ms(() => at(p))) } return out }
const sx = seeks((p) => xt.at(p), xt.end, 200), sr = seeks((p) => reel.at(p), reel.end, 2000)
row("jump to a random moment, p50 / p95 / max (ms)", "impossible", `${pct(sx, 0.5)}/${pct(sx, 0.95)}/${pct(sx, 1)}`, `${pct(sr, 0.5)}/${pct(sr, 0.95)}/${pct(sr, 1)}`)
const q = (f: () => unknown) => pct(Array.from({ length: 15 }, () => ms(f)), 0.5)
row("search all history, p50 (ms)", "impossible", q(() => xt.search("never-shown-needle")), q(() => reel.search("never-shown-needle")))
row("history memory (MB)", "0", "not measured", (reel.bytes / 1e6).toFixed(1))

const fl = makeFlood(+floodMb << 20), fc = fl.reduce((n, s) => n + s.length, 0)
console.log(`\nBuild output flood: ${(fc / 1e6).toFixed(0)} MB in 4 KiB writes`)
const short = fl.slice(0, 1000)
let p2 = ""
const f1 = ms(() => { for (const s of short) p2 = applyChunk(p2, s) })
const x2 = new XtermArm(lib, 120, 36), f2 = ms(() => { for (const s of fl) x2.write(s, 0) })
const r2 = new Reel(module, 120, 36, { capBytes: 1 << 30 }), f3 = ms(() => { for (const s of fl) r2.write(s, 0) })
row("throughput, no painting (MB/s)", (short.length * 4.15 / f1).toFixed(0), (fc / 1e3 / f2).toFixed(0), (fc / 1e3 / f3).toFixed(0))
const lines = fl.join("").match(/\[\d{7}\]/g)!, probe = lines.filter((_, i) => i % Math.floor(lines.length / 200) === 0)
const heldX = probe.filter((l) => xt && x2.search(l).length).length, heldR = probe.filter((l) => r2.search(l, 1).hits.length).length
row(`sampled lines still findable (of ${probe.length})`, probe.filter((l) => p2.includes(l)).length + " *", heldX, heldR)
row("history memory (MB)", "0", "not measured", (r2.bytes / 1e6).toFixed(1))
const burst = Array.from({ length: 101 }, (_, i) => `\r\x1b[Kstep ${i}% of 101`).join("")
const x3 = new XtermArm(lib, 120, 36), r3 = new Reel(module, 120, 36)
x3.write(burst, 0); r3.write(burst, 0)
const steps = Array.from({ length: 101 }, (_, i) => `step ${i}% of`)
row("progress values findable from one 2 KB write", `${steps.filter((q) => applyChunk("", burst).includes(q)).length}/101 **`, `${steps.filter((q) => x3.search(q).length).length}/101`, `${steps.filter((q) => r3.search(q).hits.length).length}/101`)
const capped = new Reel(module, 120, 36)
for (const s of fl) capped.write(s, 0)
row("default 64 MiB cap keeps the last (MB of output)", "0.066 (fixed)", "-", ((capped.end - capped.start) / 1e6).toFixed(0))
console.log("* shipped surface was given only the first 4 MB; it keeps the last 65,536 characters by design")
console.log("** it ignores the carriage returns, so every value stays on screen as one run-together line")
