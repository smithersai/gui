/** Shells and their output. One ring for each terminal keeps the newest bytes and knows their place in the whole. */
import { childEnv } from "./agents/child.ts"

export const RING = 2 * 1024 * 1024
export class Ring {
  #bytes = new Uint8Array(64 * 1024)
  /** How many bytes were ever written. */
  total = 0
  constructor(readonly max = RING) {}
  get start(): number { return Math.max(0, this.total - this.#kept) }
  #kept = 0
  push(chunk: Uint8Array): void {
    let b = chunk
    if (b.length > this.max) { this.total += b.length - this.max; this.#kept = 0; b = b.subarray(b.length - this.max) }
    const need = this.#kept + b.length
    if (need > this.#bytes.length && this.#bytes.length < this.max) {
      const kept = this.read(this.start), grown = new Uint8Array(Math.min(this.max, Math.max(need, this.#bytes.length * 2))), at = this.start % grown.length, head = Math.min(kept.length, grown.length - at)
      grown.set(kept.subarray(0, head), at); grown.set(kept.subarray(head), 0); this.#bytes = grown
    }
    const size = this.#bytes.length, at = this.total % size, head = Math.min(b.length, size - at)
    this.#bytes.set(b.subarray(0, head), at); this.#bytes.set(b.subarray(head), 0)
    this.total += b.length; this.#kept = Math.min(this.#kept + b.length, size)
  }
  /** The bytes from an offset, at most `max` of them. An offset that is gone gives the oldest ones. */
  read(from: number, max = Infinity): Uint8Array {
    const a = Math.min(Math.max(from, this.start), this.total), n = Math.min(this.total - a, max), size = this.#bytes.length, at = a % size, out = new Uint8Array(n), head = Math.min(n, size - at)
    out.set(this.#bytes.subarray(at, at + head), 0); out.set(this.#bytes.subarray(0, n - head), head)
    return out
  }
  /** Where a new reader starts. After a wrap the oldest bytes can be half of a sequence, so it starts at a new line. */
  oldest(): number {
    if (this.start === 0) return 0
    const line = this.read(this.start, 8192).indexOf(10)
    return line < 0 ? this.start : this.start + line + 1
  }
}

export type Shell = { id: number; tag: string; cols: number; rows: number; total: number; code?: number }
export type Spec = { tag: string; cwd: string; cols: number; rows: number; command?: string }
export type Hears = { data(id: number, offset: number, bytes: Uint8Array): void; exit(id: number, code: number): void }
/** Where shells live. In this process, or in a program of their own that outlives the host. */
export interface Backend {
  list(): Promise<Shell[]>
  open(spec: Spec): Promise<Shell>
  write(id: number, bytes: Uint8Array): void
  resize(id: number, cols: number, rows: number): void
  close(id: number): void
  read(id: number, from: number): Promise<{ from: number; bytes: Uint8Array }>
  listen(hears: Hears): void
  end(): Promise<void>
}

type Live = Shell & { ring: Ring; process: Bun.Subprocess; terminal: Bun.Terminal }
export class Ptys implements Backend {
  readonly #live = new Map<number, Live>()
  #hears: Hears = { data() {}, exit() {} }
  #last: number
  constructor(first = 0) { this.#last = first }
  get size(): number { return this.#live.size }
  async list(): Promise<Shell[]> { return [...this.#live.values()].map(shell) }

  async open(spec: Spec): Promise<Shell> {
    const id = ++this.#last, ring = new Ring(), size = { cols: bound(spec.cols, 2, 1000), rows: bound(spec.rows, 1, 1000) }
    const program = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/sh"
    const env = childEnv({ TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Smithers" })
    const child = Bun.spawn([program, "-l", ...(spec.command ? ["-c", spec.command] : [])], {
      cwd: spec.cwd, env,
      terminal: { ...size, data: (_, bytes) => { const at = ring.total; ring.push(bytes); this.#hears.data(id, at, bytes) } }
    })
    const live: Live = { id, tag: spec.tag, ...size, total: 0, ring, process: child, terminal: child.terminal! }
    this.#live.set(id, live)
    void child.exited.then(async (code) => {
      // The last words of a program can still be in the pipe when it is gone.
      for (let before = -1, i = 0; before !== ring.total && i < 25; i++) { before = ring.total; await Bun.sleep(10) }
      live.code = code; this.#hears.exit(id, code)
    })
    return shell(live)
  }
  write(id: number, bytes: Uint8Array): void { const t = this.#live.get(id); if (t && t.code === undefined) t.terminal.write(bytes) }
  resize(id: number, cols: number, rows: number): void {
    const t = this.#live.get(id)
    if (!t || t.code !== undefined) return
    t.cols = bound(cols, 2, 1000); t.rows = bound(rows, 1, 1000); t.terminal.resize(t.cols, t.rows)
  }
  close(id: number): void {
    const t = this.#live.get(id)
    if (!t) return
    this.#live.delete(id)
    if (t.code !== undefined) return
    // A shell gets a hangup, as when its window closes. What ignores that is ended.
    const signal = (s: NodeJS.Signals) => { try { process.kill(-t.process.pid, s) } catch { t.process.kill(s) } }
    signal("SIGHUP")
    setTimeout(() => { if (t.process.exitCode === null) signal("SIGTERM") }, 200).unref(); setTimeout(() => { if (t.process.exitCode === null) signal("SIGKILL") }, 1500).unref()
  }
  async read(id: number, from: number): Promise<{ from: number; bytes: Uint8Array }> { const r = this.#live.get(id)?.ring; if (!r) return { from: 0, bytes: new Uint8Array() }; const at = Math.max(from, r.start); return { from: at, bytes: r.read(at) } }
  listen(hears: Hears): void { this.#hears = hears }
  async end(): Promise<void> { for (const id of [...this.#live.keys()]) this.close(id) }
}
const bound = (n: number, a: number, b: number): number => Math.min(Math.max(Math.trunc(n) || a, a), b)
const shell = ({ id, tag, cols, rows, ring, code }: Live): Shell => ({ id, tag, cols, rows, total: ring.total, ...(code === undefined ? {} : { code }) })
