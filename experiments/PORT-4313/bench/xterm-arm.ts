/** The strongest version of the current plan I could write: bundle xterm.js, log every write, checkpoint with its
 *  serialize addon, and index rows by diffing the screen after each write. Long writes are cut every
 *  rows-1 newlines so that no scrolled line is skipped. */
export const loadXterm = (cmp: string) => ({
  Terminal: require(`${cmp}/node_modules/@xterm/headless`).Terminal,
  SerializeAddon: require(`${cmp}/node_modules/@xterm/addon-serialize`).SerializeAddon,
})
interface Seg { start: number; key: string; parts: string[]; used: number; pos: number[]; row: number[]; text: string[] }
export class XtermArm {
  term: any; past: any; ser: any
  segs: Seg[] = []; end = 0; prev: string[] = []; times: number[] = []; ends: number[] = []; base = 0
  constructor(readonly lib: ReturnType<typeof loadXterm>, readonly cols: number, readonly rows: number, readonly every = 256 << 10) {
    const make = () => new lib.Terminal({ cols, rows, allowProposedApi: true, scrollback: 1000, logLevel: "off" })
    this.term = make(); this.past = make()
    this.ser = new lib.SerializeAddon(); this.term.loadAddon(this.ser)
    this.roll()
  }
  roll() { this.segs.push({ start: this.end, key: this.ser.serialize({ scrollback: 0 }), parts: [], used: 0, pos: [], row: [], text: [] }) }
  write(data: string, t: number) {
    let from = 0, lines = 0
    for (let i = data.indexOf("\n"); i >= 0; i = data.indexOf("\n", i + 1)) if (++lines === this.rows - 1) { this.part(data.slice(from, i + 1), t); from = i + 1; lines = 0 }
    if (from < data.length) this.part(data.slice(from), t)
  }
  part(data: string, t: number) {
    if (this.segs.at(-1)!.used >= this.every) this.roll()
    const s = this.segs.at(-1)!
    s.parts.push(data); s.used += data.length; this.end += data.length; this.times.push(t); this.ends.push(this.end)
    this.term._core.writeSync(data)
    const b = this.term.buffer.active
    for (let y = 0; y < this.rows; y++) {
      const text = b.getLine(b.baseY + y)?.translateToString(true) ?? ""
      if (text && text !== this.prev[y]) { s.pos.push(this.end); s.row.push(y); s.text.push(text) }
      this.prev[y] = text
    }
  }
  search(q: string) {
    const hits: { pos: number; row: number; text: string }[] = []
    for (const s of this.segs) s.text.forEach((t, i) => { if (t.includes(q)) hits.push({ pos: s.pos[i]!, row: s.row[i]!, text: t }) })
    return hits
  }
  at(pos: number): string[] {
    const s = this.segs.findLast((x) => x.start <= pos)!
    this.past.reset()
    this.past._core.writeSync(s.key)
    let left = pos - s.start
    let feed = ""
    for (const p of s.parts) { if (left <= 0) break; feed += p.length <= left ? p : p.slice(0, left); left -= p.length }
    this.past._core.writeSync(feed)
    const b = this.past.buffer.active
    return Array.from({ length: this.rows }, (_, y) => b.getLine(b.baseY + y)?.translateToString(true) ?? "")
  }
}
