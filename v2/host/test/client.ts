/** A client that follows docs/PROTOCOL.md to the letter and fails when the host breaks a rule. */
import type { Args, HostFrame, Item, Json, Table } from "../src/wire.ts"

export class TestClient {
  readonly rows = new Map<string, { rev: number; row: any }>()
  readonly items = new Map<string, { rev: number; row: Item; text: Buffer }>()
  readonly faults: string[] = []
  readonly bytes = new Map<number, { from: number; data: Buffer }>()
  readonly id = crypto.randomUUID()
  ws!: WebSocket; epoch = ""; cursor = -1; ops: any[] = []; closed: { code: number; reason: string } | undefined; full = 0
  readonly #waiting = new Map<string, ((f: any) => void)[]>()
  readonly #watch = new Set<() => void>()
  #n = 0
  constructor(readonly url: string, readonly token: string) {}

  async open(resume = false): Promise<this> {
    this.closed = undefined
    const ws = this.ws = new WebSocket(`${this.url.replace("http", "ws")}/ws`)
    ws.binaryType = "arraybuffer"
    await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("no socket")) })
    let first = true
    const welcomed = new Promise<void>((ok) => {
      ws.onmessage = (m) => {
        if (typeof m.data !== "string") return this.#terminal(new Uint8Array(m.data as ArrayBuffer))
        const f = JSON.parse(m.data) as HostFrame
        if (first && f.t !== "welcome") this.faults.push(`${f.t} before welcome`)
        // A resume is accepted when the host answers with the client's own cursor. Otherwise every row follows.
        const mine = resume && f.t === "welcome" && f.epoch === this.epoch && f.cursor === this.cursor
        first = false; this.#on(f); if (mine || f.t === "rows") ok()
        for (const w of [...this.#watch]) w()
      }
      ws.onclose = (e) => { this.closed = { code: e.code, reason: e.reason }; ok(); for (const w of [...this.#watch]) w() }
    })
    this.send({ t: "hello", v: 1, client: this.id, token: this.token, ...(resume ? { resume: { epoch: this.epoch, cursor: this.cursor } } : {}) })
    await welcomed
    return this
  }
  send(f: object): void { this.ws.send(JSON.stringify(f)) }
  #terminal(b: Uint8Array): void {
    const v = new DataView(b.buffer, b.byteOffset); if (b[0] !== 2) this.faults.push("odd binary frame")
    const id = v.getUint32(1, true), at = Number(v.getBigUint64(5, true)), data = Buffer.from(b.subarray(13)), t = this.bytes.get(id)
    if (!t) this.bytes.set(id, { from: at, data }); else { if (at !== t.from + t.data.length) this.faults.push(`terminal gap at ${at}`); t.data = Buffer.concat([t.data, data]) }
    for (const w of [...this.#watch]) w()
  }
  #on(f: HostFrame): void {
    switch (f.t) {
      case "welcome": this.epoch = f.epoch; this.cursor = f.cursor; this.ops = [...f.ops]; return
      case "rows":
        if (f.full) { this.rows.clear(); this.full++ } else if (f.cursor !== this.cursor + 1) this.faults.push(`cursor ${f.cursor} after ${this.cursor}`)
        this.cursor = f.cursor
        for (const [table, id, rev, row] of f.put) {
          if (table === "item") { const old = this.items.get(id); if (!old || rev > old.rev) this.items.set(id, { rev, row: row as Item, text: old?.text ?? Buffer.alloc(0) }) } else { const old = this.rows.get(`${table} ${id}`); if (!old || rev > old.rev) this.rows.set(`${table} ${id}`, { rev, row }) }
        }
        for (const [table, id] of f.del) this.rows.delete(`${table} ${id}`)
        return
      case "page": for (const [id, rev, row, s] of f.items) this.items.set(id, { rev, row, text: Buffer.from(s) }); return
      case "text": {
        const i = this.items.get(f.item), b = Buffer.from(f.s)
        if (!i) return void this.faults.push(`text for unknown ${f.item}`)
        if (f.at > i.text.length) return void this.faults.push(`text gap in ${f.item}: ${f.at} after ${i.text.length}`)
        i.text = Buffer.concat([i.text, b.subarray(i.text.length - f.at)]); return
      }
      case "done": for (const w of this.#waiting.get(f.id) ?? []) w(f); this.#waiting.delete(f.id)
    }
  }
  async op(name: string, args: Args = {}, id = `c${++this.#n}`): Promise<any> {
    const f = await new Promise<any>((ok) => { this.#waiting.set(id, [...(this.#waiting.get(id) ?? []), ok]); this.send({ t: "op", id, name, args }) })
    if (!f.ok) throw Object.assign(new Error(f.text), { code: f.code })
    return f.value as Json
  }
  async until<T>(f: () => T | undefined | false | null, what = "it", ms = 9_000): Promise<T> {
    const end = Date.now() + ms
    for (;;) {
      const x = f(); if (x !== undefined && x !== false && x !== null) return x
      if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}. Faults: ${this.faults.join("; ")}. Talk: ${JSON.stringify(this.talk())}. Runs: ${JSON.stringify(this.table("run").map(([, r]) => r.steps.map((s: any) => [s.id, s.state, s.note])))}`)
      await new Promise<void>((ok) => { const done = () => { this.#watch.delete(done); clearTimeout(t); ok() }, t = setTimeout(done, 250); this.#watch.add(done) })
    }
  }
  table(t: Table): [string, any][] { return [...this.rows].filter(([k]) => k.startsWith(`${t} `)).map(([k, v]) => [k.slice(t.length + 1), v.row]) }
  scope(s: string): { id: string; kind: string; text: string; row: Item }[] { return [...this.items].filter(([, i]) => i.row.scope === s).sort((a, b) => a[1].row.n - b[1].row.n).map(([id, i]) => ({ id, kind: i.row.kind, text: i.text.toString("utf8"), row: i.row })) }
  /** The conversation as "who: words". */
  talk(): string[] { const s = this.table("space")[0]?.[0]; return s ? this.scope(s).map((i) => `${i.kind}: ${i.text}`) : [] }
  close(): void { this.ws.close() }
}
