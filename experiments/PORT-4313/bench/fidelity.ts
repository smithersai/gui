/** Which rows does each design show correctly? tmux is the referee; pyte is reported beside it.
 *  bun bench/fidelity.ts RECDIR GUI_ROOT CMP_DIR   (CMP_DIR/node_modules holds @xterm/headless) */
import { readdirSync, readFileSync } from "node:fs"
import { Screen } from "../src/reel.ts"
import { originalApplyChunk } from "./original.ts"

const [dir, gui, cmp] = process.argv.slice(2) as [string, string, string]
const module = new WebAssembly.Module(readFileSync(new URL("../build/reel.wasm", import.meta.url)))
const { Terminal } = require(`${cmp}/node_modules/@xterm/headless`)
const applyChunk = originalApplyChunk(gui)
const trim = (rows: string[]) => rows.map((r) => r.replace(/\s+$/, ""))
const total: Record<string, [number, number, number]> = {}
const miss: string[] = []

for (const file of readdirSync(dir).filter((f) => f.endsWith(".oracle.json")).sort()) {
  const name = file.replace(".oracle.json", "")
  const data = new Uint8Array(readFileSync(`${dir}/${name}.rec`))
  const { cols, rows, marks } = JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8")) as { cols: number; rows: number; marks: [number, number][] }
  const line: Record<string, [number, number, number]> = {}
  for (const { cut, tmux, pyte } of JSON.parse(readFileSync(`${dir}/${file}`, "utf8")) as { cut: number; tmux: string[]; pyte: string[] | null }[]) {
    const reel = new Screen(module, cols, rows, false)
    reel.feed(data.subarray(0, cut))
    const x = new Terminal({ cols, rows, allowProposedApi: true })
    await new Promise<void>((r) => x.write(data.subarray(0, cut), r))
    const buf = x.buffer.active
    let pre = "", at = 0
    const dec = new TextDecoder()
    for (const [, end] of marks) { if (end > cut) break; pre = applyChunk(pre, dec.decode(data.subarray(at, end), { stream: true })); at = end }
    const shown: Record<string, string[]> = {
      reel: reel.lines(),
      xterm: Array.from({ length: rows }, (_, y) => buf.getLine(buf.baseY + y)?.translateToString(true) ?? ""),
      pyte: pyte ?? [],
      original: pre.split("\n").slice(-rows),
    }
    for (const [who, got] of Object.entries(shown)) {
      const g = trim(got), want = trim(tmux)
      const nonblank = want.map((w, y) => [w, g[y] ?? ""] as const).filter(([w, h]) => w || h)
      const ok = nonblank.filter(([w, h]) => w === h).length
      for (const t of [(line[who] ??= [0, 0, 0]), (total[who] ??= [0, 0, 0])]) { t[0] += ok; t[1] += nonblank.length; t[2] += ok === nonblank.length ? 1 : 0 }
      if (who === "reel" && ok < nonblank.length) want.forEach((w, y) => { if (w !== (g[y] ?? "")) miss.push(`${name}@${cut} row ${y}\n  tmux ${JSON.stringify(w)}\n  reel ${JSON.stringify(g[y])}\n  xterm ${JSON.stringify(trim(shown.xterm!)[y])}`) })
    }
  }
  console.log(name.padEnd(8), Object.entries(line).map(([w, [a, b, c]]) => `${w} ${a}/${b} rows, ${c} exact screens`).join(" | "))
}
console.log("TOTAL   ", Object.entries(total).map(([w, [a, b, c]]) => `${w} ${a}/${b} rows (${(100 * a / b).toFixed(1)}%), ${c} exact screens`).join(" | "))
if (miss.length) console.log(`reel differs from tmux on ${miss.length} rows; first few:\n${miss.slice(0, 6).join("\n")}`)
