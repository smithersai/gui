/** Host side of the engine: a bounded, seekable, searchable recording of one terminal. */

export const Flag = { bold: 1, dim: 2, italic: 4, underline: 8, blink: 16, inverse: 32, hidden: 64, strike: 128, wide: 256, spacer: 512 } as const
export const Mode = { cursor: 8, appCursor: 16, paste: 32, alt: 64, sync: 128 } as const
const CELL_WORDS = 5

interface Exports {
  memory: WebAssembly.Memory
  init(cols: number, rows: number): void
  set_index(on: number): void
  input(): number
  input_cap(): number
  feed(from: number, n: number): number
  settle(at: number, all: number): void
  entries(): number
  entry_ptr(): number
  text_ptr(): number
  drain(): void
  cols(): number
  rows(): number
  cursor_x(): number
  cursor_y(): number
  modes(): number
  row_ptr(y: number): number
  row_version(y: number): number
  snapshot_ptr(): number
  snapshot(): number
  restore(len: number): number
}

const decoder = new TextDecoder()
const encoder = new TextEncoder()

/** One wasm instance: a screen plus its parser. */
export class Screen {
  readonly x: Exports
  readonly #in: number
  readonly #cap: number
  constructor(module: WebAssembly.Module, cols: number, rows: number, index: boolean) {
    this.x = new WebAssembly.Instance(module, {}).exports as unknown as Exports
    this.#in = this.x.input()
    this.#cap = this.x.input_cap()
    this.x.init(cols, rows)
    this.x.set_index(index ? 1 : 0)
  }
  get cols() { return this.x.cols() }
  get rows() { return this.x.rows() }
  get cursor() { return { x: this.x.cursor_x(), y: this.x.cursor_y() } }
  get modes() { return this.x.modes() }
  /** `drain(base)` runs whenever index entries are ready; entry positions are relative to `base`. */
  feed(data: Uint8Array, drain?: (base: number) => void): void {
    for (let at = 0; at < data.length; at += this.#cap) {
      const part = data.subarray(at, at + this.#cap)
      new Uint8Array(this.x.memory.buffer, this.#in, part.length).set(part)
      for (let i = 0; (i = this.x.feed(i, part.length)) < part.length;) drain?.(at)
      if (drain && this.x.entries()) drain(at)
    }
  }
  /** The row's cells as [codepoint, combining, fg, bg, flags] words. Valid until the next call. */
  cells(y: number): Uint32Array {
    return new Uint32Array(this.x.memory.buffer, this.x.row_ptr(y), this.cols * CELL_WORDS)
  }
  text(y: number): string {
    const c = this.cells(y)
    let s = ""
    for (let i = 0; i < c.length; i += CELL_WORDS) {
      if (c[i + 4]! & Flag.spacer) continue
      s += c[i] ? String.fromCodePoint(c[i]!) : " "
      if (c[i + 1]) s += String.fromCodePoint(c[i + 1]!)
    }
    return s.replace(/ +$/, "")
  }
  lines(): string[] { return Array.from({ length: this.rows }, (_, y) => this.text(y)) }
  snapshot(): Uint8Array { const n = this.x.snapshot(); return new Uint8Array(this.x.memory.buffer, this.x.snapshot_ptr(), n).slice() }
  restore(key: Uint8Array): void {
    new Uint8Array(this.x.memory.buffer, this.x.snapshot_ptr(), key.length).set(key)
    if (!this.x.restore(key.length)) throw new Error("Corrupt keyframe")
  }
}

interface Segment {
  start: number
  key: Uint8Array
  data: Uint8Array
  used: number
  /** Index: row texts joined by "\n", with where each begins in `text`, its stream position and row. */
  text: string
  textAt: number[]
  pos: number[]
  row: number[]
}

export interface Hit {
  /** Show this position to see `text` on screen at `row`. */
  readonly pos: number
  readonly row: number
  readonly text: string
  readonly time: number
}
export interface ReelOptions {
  /** Oldest history is dropped beyond this many bytes, index and keyframes included. */
  readonly capBytes?: number
  /** Bytes between keyframes: the most a seek ever has to replay (plus one write). */
  readonly keyEvery?: number
}

export class Reel {
  readonly live: Screen
  readonly #module: WebAssembly.Module
  readonly #cap: number
  readonly #every: number
  #past: Screen | undefined
  #pastAt = -1
  #segments: Segment[] = []
  #end = 0
  #writePos: number[] = []
  #writeTime: number[] = []
  #bytes = 0
  /** Called with each row text as it is indexed (used for spoken output). */
  onText: ((text: string) => void) | undefined

  constructor(module: WebAssembly.Module, cols: number, rows: number, options: ReelOptions = {}) {
    this.#module = module
    this.#cap = options.capBytes ?? 64 << 20
    this.#every = options.keyEvery ?? 256 << 10
    this.live = new Screen(module, cols, rows, true)
    this.#roll()
  }
  get start() { return this.#segments[0]!.start }
  get end() { return this.#end }
  get bytes() { return this.#bytes }
  get keyframes() { return this.#segments.length }

  write(data: string | Uint8Array, time = Date.now()): void {
    let bytes = typeof data === "string" ? encoder.encode(data) : data
    if (typeof data !== "string" && bytes.includes(0xff)) bytes = bytes.map((b) => (b === 0xff ? 0xfe : b))
    this.#append(bytes, time)
  }
  resize(cols: number, rows: number, time = Date.now()): void {
    if (cols === this.live.cols && rows === this.live.rows) return
    this.#append(Uint8Array.of(0xff, 1, cols >> 7, cols & 127, rows >> 7, rows & 127), time)
  }
  /** A new attachment. Earlier screens stay reachable; nothing is known about the gap between them. */
  attach(time = Date.now()): void { this.#append(Uint8Array.of(0xff, 2), time) }

  #append(bytes: Uint8Array, time: number): void {
    if (!bytes.length) return
    if (this.#segments.at(-1)!.used >= this.#every) this.#roll()
    const seg = this.#segments.at(-1)!
    const need = seg.used + bytes.length
    if (need > seg.data.length) {
      const grown = new Uint8Array(Math.max(need, Math.min(seg.data.length * 2 || 4096, this.#every + 4096)))
      grown.set(seg.data.subarray(0, seg.used))
      this.#bytes += grown.length - seg.data.length
      seg.data = grown
    }
    seg.data.set(bytes, seg.used)
    seg.used = need
    const from = this.#end
    this.#end += bytes.length
    this.#writePos.push(this.#end)
    this.#writeTime.push(time)
    this.#bytes += 16
    this.live.feed(bytes, (base) => this.#drain(seg, from + base))
    this.live.x.settle(0, 0)
    this.#drain(seg, this.#end)
    this.#evict()
  }
  #drain(seg: Segment, base: number): void {
    const n = this.live.x.entries()
    if (!n) return
    const { buffer } = this.live.x.memory
    const meta = new Uint32Array(buffer, this.live.x.entry_ptr(), n * 4)
    const size = meta[n * 4 - 3]! + meta[n * 4 - 2]! + 1
    // One decode for the whole batch; each row's text is followed by "\n", which no cell can hold.
    const text = decoder.decode(new Uint8Array(buffer, this.live.x.text_ptr(), size))
    const ascii = text.length === size, at = seg.text.length
    for (let i = 0, from = 0; i < n * 4; i += 4) {
      const next = ascii ? meta[i + 1]! + meta[i + 2]! + 1 : text.indexOf("\n", from) + 1
      seg.pos.push(base + meta[i]!)
      seg.row.push(meta[i + 3]!)
      seg.textAt.push(at + from)
      this.onText?.(text.slice(from, next - 1))
      from = next
    }
    this.live.x.drain()
    this.#bytes += text.length + n * 12
    seg.text += text
  }
  #roll(): void {
    const key = this.live.snapshot()
    this.#bytes += key.length
    this.#segments.push({ start: this.#end, key, data: new Uint8Array(0), used: 0, text: "", textAt: [], pos: [], row: [] })
  }
  #evict(): void {
    let gone = 0
    while (this.#bytes > this.#cap && this.#segments.length - gone > 1) {
      const s = this.#segments[gone++]!
      this.#bytes -= s.key.length + s.data.length + s.text.length + s.pos.length * 12
    }
    if (!gone) return
    this.#segments.splice(0, gone)
    const keep = lowerBound(this.#writePos, this.start + 1)
    this.#writePos.splice(0, keep)
    this.#bytes -= keep * 16
    this.#writeTime.splice(0, keep)
  }

  /** The exact screen after the first `pos` bytes. Valid until the next `at` call. */
  at(pos: number): Screen {
    pos = Math.max(this.start, Math.min(this.#end, Math.trunc(pos)))
    let i = this.#segments.length - 1
    for (let lo = 0, hi = i; lo <= hi;) {
      const m = (lo + hi) >> 1
      if (this.#segments[m]!.start <= pos) { i = m; lo = m + 1 } else hi = m - 1
    }
    const seg = this.#segments[i]!
    const past = (this.#past ??= new Screen(this.#module, 1, 1, false))
    if (this.#pastAt < seg.start || this.#pastAt > pos) { past.restore(seg.key); this.#pastAt = seg.start }
    past.feed(seg.data.subarray(this.#pastAt - seg.start, pos - seg.start))
    this.#pastAt = pos
    return past
  }
  timeAt(pos: number): number {
    if (!this.#writePos.length) return 0
    return this.#writeTime[Math.min(lowerBound(this.#writePos, pos), this.#writeTime.length - 1)]!
  }
  /** End of the last write at or before `time`. */
  posAt(time: number): number {
    const i = lowerBound(this.#writeTime, time + 1) - 1
    return i < 0 ? this.start : this.#writePos[i]!
  }
  /** End of the first write past `pos`: stepping through these replays what a viewer saw. */
  nextWrite(pos: number): number { return this.#writePos[lowerBound(this.#writePos, pos + 1)] ?? this.#end }

  /** The position `n` changes later (or earlier, if negative). For plain output one change is one line, so this scrolls. */
  step(pos: number, n: number): number {
    let i = this.#segments.findLastIndex((s) => s.start <= pos)
    if (i < 0) return this.start
    const dir = Math.sign(n)
    let k = dir > 0 ? lowerBound(this.#segments[i]!.pos, pos + 1) : lowerBound(this.#segments[i]!.pos, pos) - 1
    for (let left = Math.abs(n); left > 0;) {
      const next = this.#segments[i]!.pos[k]
      if (next === undefined) {
        i += dir
        if (!this.#segments[i]) return dir > 0 ? this.#end : this.start
        k = dir > 0 ? 0 : this.#segments[i]!.pos.length - 1
        continue
      }
      if (next !== pos) { pos = next; left-- }
      k += dir
    }
    return pos
  }

  /** Every row text ever shown that contains `query`, oldest first. Smart case, as in vim. */
  search(query: string, limit = 1000): { hits: Hit[]; more: boolean } {
    const hits: Hit[] = []
    if (!query || query.includes("\n")) return { hits, more: false }
    this.live.x.settle(0, 1) // include the row still being typed
    this.#drain(this.#segments.at(-1)!, this.#end)
    const exact = query !== query.toLowerCase()
    const re = exact ? undefined : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu")
    for (const seg of this.#segments) {
      for (let from = 0; ;) {
        let found: number
        if (re) { re.lastIndex = from; found = re.exec(seg.text)?.index ?? -1 } else found = seg.text.indexOf(query, from)
        if (found < 0) break
        const n = lowerBound(seg.textAt, found + 1) - 1
        const end = seg.textAt[n + 1] ?? seg.text.length
        if (hits.length === limit) return { hits, more: true }
        hits.push({ pos: seg.pos[n]!, row: seg.row[n]!, text: seg.text.slice(seg.textAt[n], end - 1), time: this.timeAt(seg.pos[n]!) })
        from = end
      }
    }
    return { hits, more: false }
  }
}

/** First index whose value is >= target. */
const lowerBound = (a: readonly number[], target: number): number => {
  let lo = 0, hi = a.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m]! < target) lo = m + 1; else hi = m }
  return lo
}
