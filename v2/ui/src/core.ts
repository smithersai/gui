/**
 * The client core in the browser.
 *
 * The core is Zig, compiled to WebAssembly. It holds every table and every row of text in flat memory,
 * and this file reads that memory without copying it. Only what is on screen becomes a JavaScript
 * object. `core/include/smithers_core.h` describes each function.
 */
type Pointer = number
type Exports = {
  memory: WebAssembly.Memory; sm_alloc(n: number): Pointer; sm_dealloc(p: Pointer, n: number): void; sm_abi(): number
  sm_new(client: Pointer): Pointer; sm_opened(c: Pointer, t: Pointer, n: number): number; sm_closed(c: Pointer, now: bigint, random: number): void
  sm_ingest(c: Pointer, f: Pointer, n: number): number; sm_next_out(c: Pointer, out: Pointer): number; sm_retry_at(c: Pointer): bigint; sm_link(c: Pointer): number
  sm_op(c: Pointer, n: Pointer, nn: number, a: Pointer, an: number): number; sm_say(c: Pointer, t: number, s: Pointer, n: number, v: Pointer, vn: number): number
  sm_op_result(c: Pointer, op: number, out: Pointer): number; sm_op_forget(c: Pointer, op: number): void
  sm_rev(c: Pointer): bigint; sm_table_rev(c: Pointer, t: number): bigint; sm_count(c: Pointer, t: number): number
  sm_row_at(c: Pointer, t: number, i: number, id: Pointer, json: Pointer, rev: Pointer): number; sm_welcome(out: Pointer, c: Pointer): void
  sm_timeline(c: Pointer, s: Pointer, n: number): number; sm_timeline_close(c: Pointer, t: number): void; sm_timeline_more(c: Pointer, t: number): number
  sm_rows(c: Pointer, t: number, count: Pointer): Pointer; sm_measured(c: Pointer, t: number, key: bigint, h: number): void; sm_width_changed(c: Pointer, t: number): void
  sm_height(c: Pointer, t: number): number; sm_row_y(c: Pointer, t: number, i: number): number; sm_row_at_y(c: Pointer, t: number, y: number): number; sm_row_index(c: Pointer, t: number, key: bigint): bigint
  sm_item_text(out: Pointer, c: Pointer, item: number): void; sm_item_json(out: Pointer, c: Pointer, item: number): void; sm_spans(c: Pointer, item: number, off: number, len: number, out: Pointer, cap: number): number
}

export const TABLES = ["space", "run", "view", "ask", "agent", "route", "plugin"] as const
export type TableName = (typeof TABLES)[number]
export const Kind = { you: 1, text: 10, heading: 11, bullet: 12, number: 13, code: 14, quote: 15, rule: 16, table: 17, run: 30, view: 31, ask: 32, note: 33, tool: 34 } as const
export const Flag = { live: 1, pending: 2, failed: 4, first: 8, last: 16, open: 32, measured: 64 } as const
export const Style = { bold: 1, italic: 2, code: 4, link: 8, strike: 16 } as const
/** One drawable row. `key` stays the same for the life of the row, and `version` grows when it changes. */
export type Row = { key: bigint; item: number; off: number; len: number; auxOff: number; auxLen: number; version: number; height: number; kind: number; flags: number; level: number; ordinal: number }
export type Span = { text: string; style: number; url?: string }

const ROW = 48, SPAN = 20, SPANS = 512, ABI = 1
const encoder = new TextEncoder(), decoder = new TextDecoder()
export class CoreError extends Error { constructor(readonly code: number) { super(`the core refused a frame: ${code}`) } }

export class Core {
  /** `sm_str` results, counts and spans are written here. It is allocated once. */
  readonly #out: Pointer
  readonly #x: Exports
  readonly #c: Pointer
  #view: DataView
  readonly #tables = new Map<TableName, { rev: bigint; rows: readonly (readonly [string, any])[] }>()
  readonly #items = new Map<number, { rev: bigint; row: any }>()

  static async load(source: Response | Promise<Response> | BufferSource, client: Uint8Array): Promise<Core> {
    const { instance } = source instanceof Response || source instanceof Promise ? await WebAssembly.instantiateStreaming(source, {}) : await WebAssembly.instantiate(source, {})
    return new Core(instance.exports as unknown as Exports, client)
  }
  private constructor(x: Exports, client: Uint8Array) {
    if (x.sm_abi() !== ABI) throw new Error("the page and its core are from different builds")
    this.#x = x; this.#out = x.sm_alloc(32 + SPAN * SPANS); this.#view = new DataView(x.memory.buffer)
    const p = x.sm_alloc(16); new Uint8Array(x.memory.buffer, p, 16).set(client.subarray(0, 16)); this.#c = x.sm_new(p); x.sm_dealloc(p, 16)
  }

  /** Memory that grew has another buffer, and a view of the old one reads nothing. */
  get #d(): DataView { return this.#view.buffer === this.#x.memory.buffer ? this.#view : this.#view = new DataView(this.#x.memory.buffer) }
  #give<T>(s: string, use: (p: Pointer, n: number) => T): T {
    // UTF-8 needs at most three bytes for each unit of a JavaScript string.
    const room = s.length * 3 || 1, p = this.#x.sm_alloc(room)
    if (p === 0) throw new Error("out of memory")
    const n = encoder.encodeInto(s, new Uint8Array(this.#x.memory.buffer, p, room)).written
    try { return use(p, n) } finally { this.#x.sm_dealloc(p, room) }
  }
  #text(p: Pointer, n: number): string { return n === 0 ? "" : decoder.decode(new Uint8Array(this.#x.memory.buffer, p, n)) }
  #str(at = this.#out): string { return this.#text(this.#d.getUint32(at, true), this.#d.getUint32(at + 4, true)) }

  opened(token: string): void { this.#give(token, (p, n) => this.#x.sm_opened(this.#c, p, n)) }
  closed(now: number, random: number): void { this.#x.sm_closed(this.#c, BigInt(Math.floor(now)), random) }
  ingest(frame: string): void { const code = this.#give(frame, (p, n) => this.#x.sm_ingest(this.#c, p, n)); if (code < 0) throw new CoreError(code) }
  /** The next frame to send. Call it until it gives nothing. */
  next(): string | undefined { const n = this.#x.sm_next_out(this.#c, this.#out); return n === 0 ? undefined : this.#text(this.#d.getUint32(this.#out, true), n) }
  get retryAt(): number { return Number(this.#x.sm_retry_at(this.#c)) }
  get link(): "closed" | "opening" | "live" { return (["closed", "opening", "live"] as const)[this.#x.sm_link(this.#c)]! }

  op(name: string, args: object): number { return this.#give(name, (p, n) => this.#give(JSON.stringify(args), (a, an) => this.#x.sm_op(this.#c, p, n, a, an))) }
  say(timeline: number, words: string, via: "text" | "voice"): number { return this.#give(words, (p, n) => this.#give(via, (v, vn) => this.#x.sm_say(this.#c, timeline, p, n, v, vn))) }
  /** The `done` frame of an operation, once it is there. */
  result(op: number): any | undefined { return this.#x.sm_op_result(this.#c, op, this.#out) === 1 ? JSON.parse(this.#str()) : undefined }
  forget(op: number): void { this.#x.sm_op_forget(this.#c, op) }

  get rev(): bigint { return this.#x.sm_rev(this.#c) }
  get welcome(): any { this.#x.sm_welcome(this.#out, this.#c); const s = this.#str(); return s === "" ? undefined : JSON.parse(s) }
  /** All rows of a table, newest first. The same array comes back until the table changes. */
  table(name: TableName): readonly (readonly [string, any])[] {
    const t = TABLES.indexOf(name), rev = this.#x.sm_table_rev(this.#c, t), held = this.#tables.get(name)
    if (held?.rev === rev) return held.rows
    const before = new Map(held?.rows.map((r) => [r[0], r])), n = this.#x.sm_count(this.#c, t), rows: (readonly [string, any])[] = []
    for (let i = 0; i < n; i++) {
      if (this.#x.sm_row_at(this.#c, t, i, this.#out, this.#out + 8, this.#out + 16) < 0) continue
      const id = this.#str(), at = Number(this.#d.getBigUint64(this.#out + 16, true)), old = before.get(id)
      // A row that did not change keeps its object, so a surface can compare it by identity.
      rows.push(old && old[1].$rev === at ? old : [id, Object.defineProperty(JSON.parse(this.#str(this.#out + 8)), "$rev", { value: at })])
    }
    this.#tables.set(name, { rev, rows })
    return rows
  }

  timeline(scope: string): Timeline { return new Timeline(this, this.#give(scope, (p, n) => this.#x.sm_timeline(this.#c, p, n)), scope) }
  /** @internal */ count(t: number): number { this.#x.sm_rows(this.#c, t, this.#out); return this.#d.getUint32(this.#out, true) }
  /** @internal */ row(t: number, i: number): Row | undefined {
    const base = this.#x.sm_rows(this.#c, t, this.#out)
    if (i < 0 || i >= this.#d.getUint32(this.#out, true)) return undefined
    const d = this.#d, p = base + i * ROW
    return { key: d.getBigUint64(p, true), item: d.getUint32(p + 8, true), off: d.getUint32(p + 12, true), len: d.getUint32(p + 16, true), auxOff: d.getUint32(p + 20, true), version: d.getUint32(p + 24, true), height: d.getFloat32(p + 28, true), auxLen: d.getUint16(p + 32, true), kind: d.getUint16(p + 34, true), flags: d.getUint16(p + 36, true), level: d.getUint16(p + 38, true), ordinal: d.getUint16(p + 40, true) }
  }
  /** @internal */ slice(item: number, off: number, len: number): string { this.#x.sm_item_text(this.#out, this.#c, item); const p = this.#d.getUint32(this.#out, true), n = this.#d.getUint32(this.#out + 4, true); return off >= n ? "" : this.#text(p + off, Math.min(len, n - off)) }
  /** @internal */ item(item: number): any { const rev = this.rev, held = this.#items.get(item); if (held?.rev === rev) return held.row; this.#x.sm_item_json(this.#out, this.#c, item); const s = this.#str(), row = s === "" ? undefined : JSON.parse(s); if (this.#items.size > 2000) this.#items.clear(); this.#items.set(item, { rev, row }); return row }
  /** @internal */ spans(row: Row): Span[] {
    // Few rows have more than 512 styles. One that has gets room of its own.
    let from = this.#out + 32, room = SPANS, n = this.#x.sm_spans(this.#c, row.item, row.off, row.len, from, room)
    while (n >= room) { if (room > SPANS) this.#x.sm_dealloc(from, room * SPAN); room *= 4; from = this.#x.sm_alloc(room * SPAN); if (from === 0) throw new Error("out of memory"); n = this.#x.sm_spans(this.#c, row.item, row.off, row.len, from, room) }
    const d = this.#d, found: Span[] = []
    const at = Array.from({ length: n }, (_, i) => { const p = from + i * SPAN; return [d.getUint32(p, true), d.getUint32(p + 4, true), d.getUint32(p + 8, true), d.getUint32(p + 12, true), d.getUint32(p + 16, true)] as const })
    if (room > SPANS) this.#x.sm_dealloc(from, room * SPAN)
    for (const [off, len, url, urlLen, style] of at) found.push({ text: this.slice(row.item, off, len), style, ...(urlLen > 0 ? { url: this.slice(row.item, url, urlLen) } : {}) })
    return found
  }
  /** @internal */ get raw(): { x: Exports; c: Pointer } { return { x: this.#x, c: this.#c } }
}

/** One scope: a conversation or the log of a step. */
export class Timeline {
  constructor(readonly core: Core, readonly handle: number, readonly scope: string) {}
  get count(): number { return this.core.count(this.handle) }
  get height(): number { const { x, c } = this.core.raw; return x.sm_height(c, this.handle) }
  row(i: number): Row | undefined { return this.core.row(this.handle, i) }
  y(i: number): number { const { x, c } = this.core.raw; return x.sm_row_y(c, this.handle, i) }
  at(y: number): number { const { x, c } = this.core.raw; return x.sm_row_at_y(c, this.handle, y) }
  index(key: bigint): number { const { x, c } = this.core.raw; return Number(x.sm_row_index(c, this.handle, key)) }
  measured(key: bigint, height: number): void { const { x, c } = this.core.raw; x.sm_measured(c, this.handle, key, height) }
  widthChanged(): void { const { x, c } = this.core.raw; x.sm_width_changed(c, this.handle) }
  /** Asks for older rows. True when more were asked for. */
  more(): boolean { const { x, c } = this.core.raw; return x.sm_timeline_more(c, this.handle) === 1 }
  close(): void { const { x, c } = this.core.raw; x.sm_timeline_close(c, this.handle) }
  /** The words of a row without the Markdown mark. */
  text(row: Row): string { return this.core.slice(row.item, row.off, row.len) }
  /** The language of a code block. */
  aux(row: Row): string { return this.core.slice(row.item, row.auxOff, row.auxLen) }
  spans(row: Row): Span[] { return this.core.spans(row) }
  /** The item of a row: `kind`, `ref`, `via`, `meta`. */
  item(row: Row): any { return this.core.item(row.item) }
}
