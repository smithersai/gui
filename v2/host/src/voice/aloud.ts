/**
 * What a system voice reads aloud, and in which pieces.
 *
 * An answer is written for the eye. Read out as it stands, it is minutes of paths, symbols and code. So a
 * table says how much of each kind of item is worth hearing, and the text is cut into sentences while it
 * still streams. The first sentence can be heard before the second one is written.
 *
 * The pieces depend only on the text, never on how it arrived. Nothing here knows about time.
 */
import type { Store } from "../store.ts"
import type { Item } from "../wire.ts"

/** The first line that fits decides how many sentences are read. The rest is on the screen. */
const RULES: readonly { what: string; is: (i: Item) => boolean; read: number }[] = [
  { what: "a report of an agent that worked", is: (i) => i.kind === "say" && i.meta?.from !== undefined, read: 2 },
  { what: "an answer", is: (i) => i.kind === "say", read: 12 },
  { what: "a question that waits for the person", is: (i) => i.kind === "ask", read: 3 },
  { what: "something went wrong, or voice changed", is: (i) => i.kind === "note" && (i.meta?.why === "fault" || i.meta?.why === "voice"), read: 2 },
  { what: "everything else: runs, views, tools, notes and the person's own words", is: () => true, read: 0 }
]
export const sentences = (i: Item): number => RULES.find((r) => r.is(i))!.read

/** A sentence longer than this is cut at a word, so that the voice starts soon. */
const LONGEST = 220
/** A dot after these ends no sentence. The first is the number of a list. */
const SHORT = /^\s*\d+\.$|(?:^|[\s(])(?:e\.g|i\.e|vs|approx|mr|mrs|ms|dr)\.$/i

export class Pieces {
  #rest = ""; #start = true; #code = false; #left: number
  constructor(most: number) { this.#left = most }
  get over(): boolean { return this.#left <= 0 }

  feed(s: string): string[] { this.#rest += s; return this.#cut(false) }
  end(): string[] { const all = this.#cut(true); this.#rest = ""; this.#left = 0; return all }

  #cut(whole: boolean): string[] {
    const out: string[] = []
    while (this.#rest !== "" && this.#left > 0) {
      const line = this.#rest.indexOf("\n")
      if (this.#start) {
        // The first letters say what the line is. Until they are here, nothing is decided.
        const begin = this.#rest.trimStart()
        if (line < 0 && begin.length < 4 && !whole) break
        const fence = /^[ \t]*(```|~~~)/.test(this.#rest)
        if (fence || this.#code || /^[ \t]*(\||[-*_=]{3,}[ \t]*(\n|$))/.test(this.#rest)) {
          if (line < 0 && !whole) break
          if (fence) this.#code = !this.#code
          this.#rest = line < 0 ? "" : this.#rest.slice(line + 1); continue
        }
        this.#start = false
      }
      const end = this.#sentence(line < 0 ? this.#rest.length : line, whole || line >= 0)
      if (end < 0) break
      const said = clean(this.#rest.slice(0, end))
      if (end === line) { this.#rest = this.#rest.slice(end + 1); this.#start = true } else this.#rest = this.#rest.slice(end).replace(/^[ \t]+/, "")
      if (said !== "") { out.push(said); this.#left-- }
    }
    return out
  }
  /** Where the next piece ends, or -1 when that is not known yet. `sure` says that nothing follows on this line. */
  #sentence(length: number, sure: boolean): number {
    const s = this.#rest
    for (const m of s.slice(0, length).matchAll(/[.!?]+["')\]*_`]*(?=\s|$)/g)) {
      const end = m.index + m[0].length, before = s.slice(0, end)
      if (end > LONGEST) break
      if (end === length && !sure) return -1
      // A dot inside of code belongs to the code.
      if (SHORT.test(before) || (before.split("`").length % 2 === 0)) continue
      return end
    }
    if (length > LONGEST) { const word = s.lastIndexOf(" ", LONGEST), part = s.lastIndexOf(", ", LONGEST); return part > LONGEST / 2 ? part + 1 : word > 0 ? word : LONGEST }
    return sure ? length : -1
  }
}

const letters = /[\p{L}\p{N}]/u
const file = (path: string): string => path.replace(/(:\d+)+$/, "").split("/").filter(Boolean).at(-1) ?? ""
const PATH = /(^|[\s("'])((?:~|\.{1,2})?\/[\w.@~+-][\w.@~+/-]*(?::\d+)*|(?:[\w.@+-]+\/){2,}[\w.@+-]*(?::\d+)*|[\w.@+-]+\/[\w@+-]*\.\w+(?::\d+)*|[\w.@+-]+\/(?=[\s,.;)]|$))/g
/** The words of a sentence as a person would say them. Gives "" when nothing is left to say. */
export function clean(s: string): string {
  const said = s
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]*)`+/g, (_, code: string) => { const c = code.trim(); return /^[\w.@~+/:-]{1,120}$/.test(c) && letters.test(c) ? c : /^[\w. -]{1,30}(\(\))?$/.test(c) ? c.replace("()", "") : "some code" })
    .replace(/<?\bhttps?:\/\/([^\s/<>)"']*[^\s/<>)"'.,;:!?])(?:[^\s<>)"']*[^\s<>)"'.,;:!?])?>?/gi, (_, host: string) => host.replace(/^www\.|:\d+$/g, ""))
    .replace(PATH, (_, before: string, path: string) => before + file(path))
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ").replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, " ").replace(/\b[a-z]{1,2}_[a-z0-9]{8,}\b/g, " ")
    .replace(/[\p{Extended_Pictographic}\u200d\ufe0f\u20e3]/gu, " ")
    .replace(/\s*[→⇒]\s*/g, " to ").replace(/\s*[—–]\s*/g, ", ").replace(/[*_~`#|<>{}[\]\\/=^]+/g, " ")
    .replace(/\(\s*\)/g, " ").replace(/\s+/g, " ").replace(/ ([.,!?;:)])/g, "$1").trim()
  return letters.test(said) ? said : ""
}

/** A short text as one piece, for a voice that takes it whole. */
export function aloud(text: string, most = 12): string { const p = new Pieces(most); return [...p.feed(text), ...p.end()].map((s) => /[.!?]$/.test(s) ? s : `${s}.`).join(" ") }

/** Follows one conversation and gives its sentences as they are written. */
export class Reader {
  readonly #items = new Map<string, { pieces: Pieces; got: number }>()
  readonly #deaf: () => void
  /** `skip` leaves an item out. `say` gets every sentence, and `over` hears that an item is complete. */
  constructor(store: Store, space: string, readonly say: (item: string, s: string) => void, readonly skip: (id: string) => boolean = () => false, readonly over: (id: string, item: Item) => void = () => {}) {
    this.#deaf = store.listen({
      batch: (b) => { for (const [table, id, rev, row] of b.put) if (table === "item" && (row as Item).scope === space) this.#row(id, rev, row as Item) },
      text: (id, _, __, s) => { const i = this.#items.get(id); if (i) { i.got += Buffer.byteLength(s); this.#out(id, i.pieces.feed(s)); this.#end(id) } }
    })
  }
  readonly #ended = new Map<string, Item>()
  #row(id: string, rev: number, row: Item): void {
    if (rev === 1 && !this.skip(id)) this.#items.set(id, { pieces: new Pieces(sentences(row)), got: 0 })
    if (this.#items.has(id) && !row.live) { this.#ended.set(id, row); this.#end(id) }
  }
  /** A row says how long its text is, and the text can come after it. */
  #end(id: string): void {
    const i = this.#items.get(id), row = this.#ended.get(id)
    if (!i || !row || i.got < row.len) return
    this.#items.delete(id); this.#ended.delete(id)
    this.#out(id, i.pieces.end()); this.over(id, row)
  }
  #out(id: string, all: string[]): void { for (const s of all) this.say(id, s) }
  /** Nothing more is read of what is being written now. */
  hush(): void { for (const i of this.#items.values()) i.pieces = new Pieces(0) }
  close(): void { this.#deaf() }
}
