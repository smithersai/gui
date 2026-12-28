/**
 * Everything the host knows, in one SQLite file and one memory image.
 *
 * `change` is the only way to write a row. It commits first and publishes after, as one batch with
 * one cursor, so no client ever sees something that a crash could take back. Streamed text is the
 * exception: `append` publishes at once and saves within FLUSH_MS, because a word that is lost in a
 * crash is written again by the step that resumes.
 */
import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { type Del, type Item, type Json, type Put, type Table, type Tables, PAGE } from "./wire.ts"

const FLUSH_MS = 100
/** A page ends early when its text is longer than this, so that one frame never blocks a slow line for long. */
const PAGE_BYTES = 512 * 1024
/** How many batches a client can miss and still resume without a full copy. */
const KEPT_BATCHES = 2048
/** The rows of these tables fit in memory. Items do not, so they are read by page. */
const HELD: readonly Table[] = ["space", "run", "view", "ask", "agent", "route", "plugin"]
/** Finished runs, closed views and settled asks beyond this many are not sent to a new client. */
const KEPT_SETTLED = 200

export type Batch = { cursor: number; put: Put[]; del: Del[] }
export type Listener = { batch(batch: Batch): void; text(item: string, scope: string, at: number, s: string): void }
export interface Tx {
  put<T extends Table>(table: T, id: string, row: Tables[T]): void
  edit<T extends Table>(table: T, id: string, change: Partial<Tables[T]>): void
  del(table: Table, id: string): void
}

type Held = { rev: number; row: unknown }
type Live = { scope: string; len: number; saved: number; tail: string; surrogate: string }

let lastId = 0
/** Ids sort by time and are unique in one process. The random part separates processes. */
export function newId(prefix: string): string {
  lastId = Math.max(lastId + 1, Date.now() * 1024)
  return `${prefix}_${lastId.toString(36)}${Math.floor(Math.random() * 46656).toString(36).padStart(3, "0")}`
}

export class Store {
  readonly db: Database
  readonly epoch: string
  #cursor: number
  readonly #held = new Map<Table, Map<string, Held>>(HELD.map((t) => [t, new Map()]))
  readonly #live = new Map<string, Live>()
  readonly #batches: Batch[] = []
  readonly #listeners = new Set<Listener>()
  #flush: Timer | undefined
  #open: { put: Put[]; del: Del[]; text: { id: string; scope: string; s: string }[] } | undefined
  readonly #n = new Map<string, number>()

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path, { create: true, strict: true })
    if (path !== ":memory:") chmodSync(path, 0o600)
    this.db.run("PRAGMA journal_mode = WAL"); this.db.run("PRAGMA synchronous = NORMAL"); this.db.run("PRAGMA busy_timeout = 5000")
    this.db.run(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT, WITHOUT ROWID`)
    this.db.run(`CREATE TABLE IF NOT EXISTS row (tbl TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (tbl, id)) STRICT, WITHOUT ROWID`)
    this.db.run(`CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, scope TEXT NOT NULL, n INTEGER NOT NULL, rev INTEGER NOT NULL, json TEXT NOT NULL, UNIQUE (scope, n)) STRICT, WITHOUT ROWID`)
    this.db.run(`CREATE TABLE IF NOT EXISTS body (item TEXT NOT NULL, at INTEGER NOT NULL, s TEXT NOT NULL, PRIMARY KEY (item, at)) STRICT, WITHOUT ROWID`)
    this.db.run(`CREATE TABLE IF NOT EXISTS reply (id TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL) STRICT, WITHOUT ROWID`)
    // A new epoch for each start: batches live in memory, so an older cursor cannot be resumed.
    this.epoch = crypto.randomUUID()
    this.#cursor = 0
    for (const { tbl, id, rev, json } of this.db.query<{ tbl: Table; id: string; rev: number; json: string }, []>("SELECT * FROM row").all()) {
      this.#held.get(tbl)?.set(id, { rev, row: JSON.parse(json) })
    }
    this.#settleText()
  }

  /** Text that was still streaming when the last host ended is complete now, at the length that was saved. */
  #settleText(): void {
    const open = this.db.query<{ id: string; scope: string; json: string }, []>(`SELECT id, scope, json FROM item WHERE json_extract(json, '$.live') = 1`).all()
    for (const { id, json } of open) {
      const item = JSON.parse(json) as Item
      const len = this.db.query<{ n: number }, [string]>("SELECT coalesce(max(at + length(CAST(s AS BLOB))), 0) n FROM body WHERE item = ?").get(id)!.n
      this.change((tx) => tx.put("item", id, { ...item, live: false, len }))
    }
  }

  get cursor(): number { return this.#cursor }

  get<T extends Exclude<Table, "item">>(table: T, id: string): Tables[T] | undefined {
    return this.#held.get(table)!.get(id)?.row as Tables[T] | undefined
  }
  all<T extends Exclude<Table, "item">>(table: T): [string, Tables[T]][] {
    return [...this.#held.get(table)!].map(([id, h]) => [id, h.row as Tables[T]])
  }
  item(id: string): Item | undefined {
    const found = this.db.query<{ json: string }, [string]>("SELECT json FROM item WHERE id = ?").get(id)
    if (!found) return undefined
    const item = JSON.parse(found.json) as Item, live = this.#live.get(id)
    return live ? { ...item, len: live.len } : item
  }

  /** The next place in a scope. Numbers grow by one and are never reused. */
  next(scope: string): number {
    const last = this.#n.get(scope) ?? this.db.query<{ n: number | null }, [string]>("SELECT max(n) n FROM item WHERE scope = ?").get(scope)?.n ?? 0
    this.#n.set(scope, last + 1)
    return last + 1
  }

  /** Runs `work` as one transaction and one published batch. A nested call joins the outer one. */
  change<R>(work: (tx: Tx) => R): R {
    if (this.#open) return work(this.#tx)
    const open = this.#open = { put: [] as Put[], del: [] as Del[], text: [] as { id: string; scope: string; s: string }[] }
    const undo: [Table, string, Held | undefined][] = []
    this.#undo = undo
    let result: R
    try {
      result = this.db.transaction(() => work(this.#tx)).immediate()
    } catch (error) {
      for (const [table, id, before] of undo.reverse()) {
        const rows = this.#held.get(table)!
        before ? rows.set(id, before) : rows.delete(id)
      }
      throw error
    } finally { this.#open = undefined }
    if (open.put.length + open.del.length > 0) {
      // The last version of a row in one batch is the only one that a client needs.
      const last = new Map(open.put.map((p) => [`${p[0]} ${p[1]}`, p]))
      const batch: Batch = { cursor: ++this.#cursor, put: [...last.values()], del: open.del }
      this.#batches.push(batch)
      if (this.#batches.length > KEPT_BATCHES) this.#batches.shift()
      for (const l of this.#listeners) l.batch(batch)
      // A row says how long its text is. The words follow it.
      for (const t of open.text) for (const l of this.#listeners) l.text(t.id, t.scope, 0, t.s)
    }
    return result
  }
  #undo: [Table, string, Held | undefined][] = []

  readonly #tx: Tx = {
    put: (table, id, row) => {
      const json = JSON.stringify(row)
      if (table === "item") {
        const item = row as Item
        const rev = (this.db.query<{ rev: number }, [string]>("SELECT rev FROM item WHERE id = ?").get(id)?.rev ?? 0) + 1
        this.db.query("INSERT INTO item (id, scope, n, rev, json) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET rev = excluded.rev, json = excluded.json").run(id, item.scope, item.n, rev, json)
        this.#open!.put.push([table, id, rev, row])
        return
      }
      const rows = this.#held.get(table)!, before = rows.get(id), rev = (before?.rev ?? 0) + 1
      this.#undo.push([table, id, before])
      rows.set(id, { rev, row })
      this.db.query("INSERT INTO row (tbl, id, rev, json) VALUES (?, ?, ?, ?) ON CONFLICT (tbl, id) DO UPDATE SET rev = excluded.rev, json = excluded.json").run(table, id, rev, json)
      this.#open!.put.push([table, id, rev, row])
    },
    edit: (table, id, change) => {
      const row = table === "item" ? this.item(id) : this.#held.get(table)!.get(id)?.row
      if (row === undefined) throw new Error(`no ${table} ${id}`)
      this.#tx.put(table, id, { ...(row as object), ...change } as never)
    },
    del: (table, id) => {
      if (table === "item") throw new Error("items are never deleted")
      const rows = this.#held.get(table)!, before = rows.get(id)
      if (!before) return
      this.#undo.push([table, id, before])
      rows.delete(id)
      this.db.query("DELETE FROM row WHERE tbl = ? AND id = ?").run(table, id)
      this.#open!.del.push([table, id])
    }
  }

  /** Adds an item at the end of a scope. Text given here is complete unless `live` is true. */
  add(tx: Tx, item: Omit<Item, "n" | "len" | "live" | "at"> & { live?: boolean }, words = ""): string {
    const id = newId("i"), text = words.toWellFormed(), len = Buffer.byteLength(text), live = item.live === true
    tx.put("item", id, { ...item, n: this.next(item.scope), len, live, at: Date.now() })
    if (len > 0) { this.db.query("INSERT INTO body (item, at, s) VALUES (?, 0, ?)").run(id, text); this.#open!.text.push({ id, scope: item.scope, s: text }) }
    if (live) this.#live.set(id, { scope: item.scope, len, saved: len, tail: "", surrogate: "" })
    return id
  }

  /** Streams more text into a live item. Clients see it before it is saved. */
  append(id: string, s: string): void {
    const live = this.#live.get(id)
    if (!live) throw new Error(`item ${id} is not live`)
    // A model can split an emoji between two pieces. Half of one has no UTF-8 form, so it waits.
    let text = live.surrogate + s
    live.surrogate = ""
    const last = text.charCodeAt(text.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) { live.surrogate = text.slice(-1); text = text.slice(0, -1) }
    if (text === "") return
    text = text.toWellFormed()
    const at = live.len
    live.tail += text; live.len += Buffer.byteLength(text)
    for (const l of this.#listeners) l.text(id, live.scope, at, text)
    this.#flush ??= setTimeout(() => this.flush(), FLUSH_MS)
  }

  /** Saves all streamed text. */
  flush(): void {
    clearTimeout(this.#flush); this.#flush = undefined
    const waiting = [...this.#live].filter(([, l]) => l.tail !== "")
    if (waiting.length === 0) return
    this.db.transaction(() => {
      for (const [id, l] of waiting) this.db.query("INSERT INTO body (item, at, s) VALUES (?, ?, ?)").run(id, l.saved, l.tail)
    }).immediate()
    for (const [, l] of waiting) { l.saved = l.len; l.tail = "" }
  }

  /** Ends the text of a live item and joins its pieces into one. */
  finish(tx: Tx, id: string, change: Partial<Item> = {}): void {
    const live = this.#live.get(id)
    if (!live) return
    if (live.tail !== "") this.db.query("INSERT INTO body (item, at, s) VALUES (?, ?, ?)").run(id, live.saved, live.tail)
    const text = this.#body(id)
    this.db.query("DELETE FROM body WHERE item = ?").run(id)
    if (text !== "") this.db.query("INSERT INTO body (item, at, s) VALUES (?, 0, ?)").run(id, text)
    const item = this.item(id)!
    tx.put("item", id, { ...item, ...change, live: false, len: live.len })
    this.#live.delete(id)
  }

  #body(id: string): string {
    return this.db.query<{ s: string }, [string]>("SELECT s FROM body WHERE item = ? ORDER BY at").all(id).map((r) => r.s).join("")
  }
  text(id: string): string { return this.#body(id) + (this.#live.get(id)?.tail ?? "") }

  /** The newest items of a scope before a place, oldest first, with their text. */
  page(scope: string, before = Number.MAX_SAFE_INTEGER, limit = PAGE): { items: (readonly [string, number, Item, string])[]; more: boolean } {
    const rows = this.db.query<{ id: string; rev: number; json: string }, [string, number, number]>(
      "SELECT id, rev, json FROM item WHERE scope = ? AND n < ? ORDER BY n DESC LIMIT ?").all(scope, before, limit + 1)
    const items: (readonly [string, number, Item, string])[] = []
    let room = PAGE_BYTES
    for (const { id, rev, json } of rows.slice(0, limit)) {
      const s = this.text(id), len = Buffer.byteLength(s)
      if (items.length > 0 && (room -= len) < 0) break
      items.push([id, rev, { ...(JSON.parse(json) as Item), len }, s])
    }
    return { items: items.reverse(), more: rows.length > items.length }
  }

  /** Every row that a new client needs. Old settled rows are left out and can be read by id. */
  image(): Put[] {
    const out: Put[] = []
    for (const table of HELD) {
      let rows = [...this.#held.get(table)!].map(([id, h]) => [table, id, h.rev, h.row] as Put)
      if ((table === "run" || table === "ask" || table === "view") && rows.length > KEPT_SETTLED) {
        const settled = (r: Put) => { const x = r[3] as { state?: string; place?: string }; return table === "view" ? x.place === "hidden" : !["queued", "working", "waiting", "open"].includes(x.state!) }
        const old = rows.filter(settled).sort((a, b) => (b[3] as { at: number }).at - (a[3] as { at: number }).at).slice(0, KEPT_SETTLED)
        rows = [...rows.filter((r) => !settled(r)), ...old]
      }
      out.push(...rows)
    }
    return out
  }

  /** The batches after a cursor, or null when some of them are gone. */
  since(epoch: string, cursor: number): Batch[] | null {
    if (epoch !== this.epoch || cursor > this.#cursor) return null
    if (cursor === this.#cursor) return []
    const first = this.#batches[0]
    return first && first.cursor <= cursor + 1 ? this.#batches.filter((b) => b.cursor > cursor) : null
  }

  listen(listener: Listener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  reply(id: string): Json | undefined {
    const found = this.db.query<{ json: string }, [string]>("SELECT json FROM reply WHERE id = ?").get(id)
    return found ? JSON.parse(found.json) as Json : undefined
  }
  saveReply(id: string, reply: Json): void {
    this.db.query("INSERT OR IGNORE INTO reply (id, json, at) VALUES (?, ?, ?)").run(id, JSON.stringify(reply), Date.now())
  }

  meta(key: string): string | undefined { return this.db.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get(key)?.v }
  setMeta(key: string, value: string): void { this.db.query("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(key, value) }

  close(): void { this.flush(); this.db.close() }
}
