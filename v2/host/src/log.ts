/** Turns what an agent reports into items of one scope. The same code writes a conversation and a step's log. */
import type { AgentEvent } from "./agents/port.ts"
import type { Store } from "./store.ts"

/** A tool can print without end. A log keeps this many characters of the start and of the end. */
const KEEP = 16_000

export class Log {
  #say: string | undefined
  #think: string | undefined
  readonly #tools = new Map<string, { item: string; size: number; streamed: boolean; rest: string }>()
  constructor(readonly store: Store, readonly scope: string, readonly options: { quiet?: boolean; meta?: Record<string, string> } = {}) {}

  /** The item that holds the words that stream now, or the last ones. */
  last: string | undefined

  on(e: AgentEvent): void {
    switch (e.t) {
      case "part": return this.#endSay()
      case "text":
        this.#endThink()
        if (this.#say === undefined) { if (e.s.trim() === "") return; this.#say = this.last = this.#open("say") }
        return this.store.append(this.#say, e.s)
      case "think":
        if (this.options.quiet) return
        this.#endSay()
        this.#think ??= this.#open("note", { think: true })
        return this.store.append(this.#think, e.s)
      case "tool": {
        if (this.options.quiet) { this.#endSay(); return }
        this.close(false)
        this.#tools.set(e.id, { item: this.#open("tool", { name: e.name, title: e.title }), size: 0, streamed: false, rest: "" })
        return
      }
      case "out": { const t = this.#tools.get(e.id); if (t) { t.streamed = true; this.#print(t, e.s) } return }
      case "end": {
        const t = this.#tools.get(e.id)
        if (!t) return
        this.#tools.delete(e.id)
        if (!t.streamed) this.#print(t, e.s)
        if (t.rest !== "") this.store.append(t.item, `${t.size > 2 * KEEP ? `\n… ${t.size - 2 * KEEP} characters are not shown …\n` : ""}${t.rest}`)
        this.store.change((tx) => { const item = this.store.item(t.item)!; this.store.finish(tx, t.item, { meta: { ...item.meta, ok: e.ok, ms: Date.now() - item.at } }) })
      }
    }
  }
  #print(t: { item: string; size: number; rest: string }, s: string): void {
    const room = Math.max(KEEP - t.size, 0)
    t.size += s.length
    if (room > 0 && s !== "") this.store.append(t.item, s.slice(0, room))
    if (s.length > room) t.rest = (t.rest + s.slice(room)).slice(-KEEP)
  }
  #open(kind: "say" | "note" | "tool", meta?: Record<string, string | boolean>): string {
    return this.store.change((tx) => this.store.add(tx, { scope: this.scope, kind, live: true, ...(meta || this.options.meta ? { meta: { ...this.options.meta, ...meta } } : {}) }))
  }
  #endSay(): void { const id = this.#say; if (id !== undefined) { this.#say = undefined; this.store.change((tx) => this.store.finish(tx, id)) } }
  #endThink(): void { const id = this.#think; if (id !== undefined) { this.#think = undefined; this.store.change((tx) => this.store.finish(tx, id)) } }
  note(text: string, meta: Record<string, string> = {}): void { this.close(false); this.store.change((tx) => this.store.add(tx, { scope: this.scope, kind: "note", meta }, text)) }
  /** Ends what is open. Tools that never answered are marked as not finished. */
  close(all = true): void {
    this.#endSay(); this.#endThink()
    if (all) for (const id of [...this.#tools.keys()]) this.on({ t: "end", id, ok: false, s: "" })
  }
}
