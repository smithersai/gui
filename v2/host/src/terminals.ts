/**
 * Terminals as people see them.
 *
 * The host copies the output of each shell into a ring. Each client reads from the ring at its own
 * speed: when its socket is full, the host stops, and goes on when the socket has room again. A slow
 * phone never slows a fast shell, never fills the host's memory and never loses the end of the output.
 */
import type { Op } from "./ops.ts"
import { type Backend, Ring } from "./pty.ts"
import { fields, text } from "./schema.ts"
import type { Store } from "./store.ts"
import { type Actor, Refusal, termOut } from "./wire.ts"

/** The socket of one client. */
export type Link = { send(frame: Uint8Array): void; waiting(): number }
const FULL = 512 * 1024, PIECE = 64 * 1024

export class Terminals {
  readonly #rings = new Map<number, Ring>()
  readonly #links = new Map<string, Link>()
  readonly #reads = new Map<string, Map<number, number>>()
  #closed = false
  readonly #views = new Map<string, number>()
  readonly #opening = new Map<string, Promise<number>>()
  #backend: Backend | undefined
  #starting: Promise<Backend> | undefined
  constructor(readonly store: Store, readonly start: () => Promise<Backend>) {}

  /** Finds the shells that outlived the last host. */
  async ready(): Promise<Backend> {
    return this.#starting ??= (async () => {
      const backend = await this.start()
      const early: [number, number, Uint8Array][] = []
      let copied = false
      backend.listen({
        data: (id, offset, bytes) => { copied ? this.#data(id, offset, bytes) : early.push([id, offset, bytes]) },
        exit: (id, code) => this.#exit(id, code)
      })
      for (const s of await backend.list()) {
        const ring = new Ring(), old = await backend.read(s.id, 0)
        ring.total = old.from; ring.push(old.bytes); this.#rings.set(s.id, ring); this.#views.set(s.tag, s.id)
        if (s.code !== undefined) this.#exit(s.id, s.code)
      }
      copied = true
      for (const e of early) this.#data(...e)
      return this.#backend = backend
    })()
  }

  #data(id: number, offset: number, bytes: Uint8Array): void {
    let ring = this.#rings.get(id)
    if (!ring) this.#rings.set(id, ring = new Ring())
    if (offset + bytes.length <= ring.total) return
    if (offset > ring.total) { ring.total = offset }
    ring.push(bytes.subarray(ring.total - offset))
    for (const [client, reads] of this.#reads) if (reads.has(id)) this.#pump(client, id)
  }
  #exit(id: number, code: number): void {
    // The shells outlive the host, so one can end while the host closes.
    if (this.#closed) return
    const view = [...this.#views].find(([, t]) => t === id)?.[0]
    if (view && this.store.get("view", view)) this.store.change((tx) => { const v = this.store.get("view", view)!; tx.edit("view", view, { data: { ...v.data, exit: code }, rev: v.rev + 1 }) })
  }
  /** Sends what the client has not seen, as long as its socket takes it. */
  #pump(client: string, id: number): void {
    const link = this.#links.get(client), reads = this.#reads.get(client), ring = this.#rings.get(id)
    if (!link || !reads || !ring) return
    let at = reads.get(id)!
    while (at < ring.total && link.waiting() < FULL) { const from = Math.max(at, ring.start), bytes = ring.read(from, PIECE); link.send(termOut(id, from, bytes)); at = from + bytes.length }
    reads.set(id, at)
  }

  join(client: string, link: Link): void { this.#links.set(client, link); this.#reads.set(client, new Map()) }
  leave(client: string, link: Link): void { if (this.#links.get(client) === link) { this.#links.delete(client); this.#reads.delete(client) } }
  drain(client: string): void { for (const id of this.#reads.get(client)?.keys() ?? []) this.#pump(client, id) }
  write(client: string, id: number, bytes: Uint8Array): void { if (this.#reads.get(client)?.has(id)) this.#backend?.write(id, bytes) }

  async #shell(view: string, cols: number, rows: number): Promise<number> {
    const backend = await this.ready(), known = this.#views.get(view)
    if (known !== undefined) return known
    let opening = this.#opening.get(view)
    if (!opening) {
      const v = this.store.get("view", view)!, folder = this.store.get("space", v.space)!.folder
      opening = backend.open({ tag: view, cwd: folder, cols, rows, ...(typeof v.data.command === "string" ? { command: v.data.command } : {}) }).then((s) => {
        this.#views.set(view, s.id)
        if (!this.#rings.has(s.id)) this.#rings.set(s.id, new Ring())
        const { exit: _, ...data } = v.data
        this.store.change((tx) => tx.edit("view", view, { data: { ...data, terminal: s.id }, rev: v.rev + 1 }))
        return s.id
      }).finally(() => this.#opening.delete(view))
      this.#opening.set(view, opening)
    }
    return opening
  }
  /** The last lines of a terminal without colors, for an agent that is asked about them. */
  tail(view: string, lines: number): string {
    const ring = this.#rings.get(this.#views.get(view) ?? -1)
    if (!ring) return ""
    // eslint-disable-next-line no-control-regex
    return new TextDecoder().decode(ring.read(Math.max(ring.start, ring.total - 200 * lines))).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]|\r(?=\n)|[\x00-\x08\x0b-\x1a]/g, "").replace(/[^\n]*\r/g, "").split("\n").slice(-lines).join("\n")
  }

  ops(): Op[] {
    const terminal = (id: string) => { const v = this.store.get("view", id); if (v?.kind !== "term") throw new Refusal("missing", "That terminal does not exist."); return v }
    const size = { cols: { type: "integer" as const, minimum: 2, maximum: 1000 }, rows: { type: "integer" as const, minimum: 1, maximum: 1000 } }, view = text("The view.")
    return [
      {
        name: "term.attach", title: "Read a terminal", about: "Starts the output of a terminal on this socket.", who: ["person"], reads: true,
        args: fields({ view, ...size, terminal: { type: "integer", minimum: 0 }, from: { type: "integer", minimum: 0 } }, ["view", "cols", "rows"]),
        run: async (a, actor: Actor) => {
          terminal(a.view)
          const id = await this.#shell(a.view, a.cols, a.rows), ring = this.#rings.get(id)!, client = (actor as { client: string }).client, reads = this.#reads.get(client)
          if (!reads) throw new Refusal("closed", "The socket closed.")
          const from = a.terminal === id && a.from !== undefined && a.from >= ring.start && a.from <= ring.total ? a.from : ring.oldest()
          this.#backend!.resize(id, a.cols, a.rows); reads.set(id, from)
          // The reply goes first. The client needs the number to know whose bytes follow.
          setTimeout(() => { if (reads.has(id)) this.#pump(client, id) }, 0)
          return { terminal: id, from, cols: a.cols, rows: a.rows }
        }
      },
      { name: "term.detach", title: "Stop reading a terminal", about: "Stops the output on this socket. The shell goes on.", who: ["person"], reads: true, args: fields({ view }, ["view"]), run: (a, actor: Actor) => { const id = this.#views.get(a.view); if (id !== undefined) this.#reads.get((actor as { client: string }).client)?.delete(id); return null } },
      { name: "term.resize", title: "Resize a terminal", about: "Tells the shell its size.", who: ["person"], reads: true, args: fields({ view, ...size }, ["view", "cols", "rows"]), run: (a) => { terminal(a.view); const id = this.#views.get(a.view); if (id !== undefined) this.#backend?.resize(id, a.cols, a.rows); return null } },
      {
        name: "term.close", title: "End a terminal", about: "Ends the shell and everything in it.", who: ["person"], args: fields({ view }, ["view"]),
        run: async (a) => { const v = terminal(a.view), id = this.#views.get(a.view); if (id !== undefined) { (await this.ready()).close(id); this.#views.delete(a.view); this.#rings.delete(id); for (const r of this.#reads.values()) r.delete(id) } const { terminal: _, ...data } = v.data; this.store.change((tx) => tx.edit("view", a.view, { place: "hidden", data, rev: v.rev + 1 })); return null }
      },
      { name: "term.read", title: "Read the end of a terminal", about: "Reads the last lines of a terminal that is open, when the person asks about something in it.", who: ["talk", "outside", "step"], reads: true, args: fields({ space: text("The space. Leave it out for the current one."), lines: { type: "integer", minimum: 1, maximum: 400 } }), run: ({ space, lines = 60 }) => { const v = this.store.all("view").filter(([, x]) => x.kind === "term" && x.space === space).sort((x, y) => y[1].at - x[1].at)[0]; return v ? { text: this.tail(v[0], lines) } : { text: "", note: "No terminal is open." } } }
    ]
  }
  async close(): Promise<void> { this.#closed = true; await this.#backend?.end() }
}
