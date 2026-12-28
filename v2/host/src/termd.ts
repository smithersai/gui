/**
 * A small program that owns the shells, so that they outlive the host.
 *
 * The host can crash, update or restart, and a build that runs in a terminal goes on. This program does
 * almost nothing, so it almost never changes. It ends by itself when it has no shell and no host.
 *
 *   frame: u32 length | u8 kind | u32 terminal | bytes      little endian
 *   kinds: 1 JSON, 2 output (u64 offset first), 3 input
 */
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Socket } from "bun"
import { packed } from "./place.ts"
import { childEnv } from "./agents/child.ts"
import { type Backend, type Hears, Ptys, type Shell, type Spec } from "./pty.ts"

const JSON_FRAME = 1, OUTPUT = 2, INPUT = 3, HEAD = 9, LINGER = 60_000
export function frame(kind: number, terminal: number, body: Uint8Array): Uint8Array {
  const f = new Uint8Array(HEAD + body.length), v = new DataView(f.buffer)
  v.setUint32(0, 5 + body.length, true); v.setUint8(4, kind); v.setUint32(5, terminal, true); f.set(body, HEAD)
  return f
}
const json = (x: unknown): Uint8Array => frame(JSON_FRAME, 0, new TextEncoder().encode(JSON.stringify(x)))

/** Joins the pieces of a stream into frames. */
export class Frames {
  #rest = new Uint8Array(0)
  push(chunk: Uint8Array, on: (kind: number, terminal: number, body: Uint8Array) => void): void {
    let b = chunk
    if (this.#rest.length > 0) { b = new Uint8Array(this.#rest.length + chunk.length); b.set(this.#rest); b.set(chunk, this.#rest.length) }
    let at = 0
    while (b.length - at >= HEAD) {
      const v = new DataView(b.buffer, b.byteOffset + at), size = v.getUint32(0, true)
      if (size < 5 || size > 16 * 1024 * 1024) throw new Error("bad frame")
      if (b.length - at < 4 + size) break
      on(v.getUint8(4), v.getUint32(5, true), b.subarray(at + HEAD, at + 4 + size))
      at += 4 + size
    }
    this.#rest = b.slice(at)
  }
}
/** A socket that keeps what the other side cannot take yet. */
class Pipe {
  #waiting: Uint8Array[] = []
  constructor(readonly socket: Socket<any>) {}
  send(b: Uint8Array): void { if (this.#waiting.length > 0) { this.#waiting.push(b); return } const n = Math.max(this.socket.write(b), 0); if (n < b.length) this.#waiting.push(b.subarray(n)) }
  drain(): void { while (this.#waiting.length > 0) { const b = this.#waiting[0]!, n = Math.max(this.socket.write(b), 0); if (n < b.length) { this.#waiting[0] = b.subarray(n); return } this.#waiting.shift() } }
}

export function listenAt(path: string, first: number): void {
  const ptys = new Ptys(first), hosts = new Set<Pipe>()
  let quiet: Timer | undefined
  const rest = () => { clearTimeout(quiet); if (hosts.size === 0) quiet = setTimeout(() => { if (hosts.size === 0 && ptys.size === 0) { rmSync(path, { force: true }); process.exit(0) } else rest() }, LINGER) }
  ptys.listen({
    data: (id, offset, bytes) => { const body = new Uint8Array(8 + bytes.length); new DataView(body.buffer).setBigUint64(0, BigInt(offset), true); body.set(bytes, 8); const f = frame(OUTPUT, id, body); for (const h of hosts) h.send(f) },
    exit: (id, code) => { for (const h of hosts) h.send(json({ exit: id, code })) }
  })
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  Bun.listen<{ pipe: Pipe; frames: Frames }>({
    unix: path,
    socket: {
      open(s) { s.data = { pipe: new Pipe(s), frames: new Frames() }; hosts.add(s.data.pipe); clearTimeout(quiet) },
      drain(s) { s.data.pipe.drain() },
      close(s) { hosts.delete(s.data.pipe); rest() }, error(s) { hosts.delete(s.data.pipe); rest() },
      data(s, chunk) {
        try {
          s.data.frames.push(chunk, (kind, id, body) => {
            if (kind === INPUT) return ptys.write(id, body)
            const m = JSON.parse(new TextDecoder().decode(body)), reply = (value: unknown) => s.data.pipe.send(json({ re: m.n, value }))
            switch (m.do) {
              case "list": void ptys.list().then(reply); return
              case "open": ptys.open(m.spec as Spec).then(reply, (e) => s.data.pipe.send(json({ re: m.n, error: String(e?.message ?? e) }))); return
              case "resize": return ptys.resize(m.id, m.cols, m.rows)
              case "close": return ptys.close(m.id)
              case "read": void ptys.read(m.id, m.from).then((r) => reply({ from: r.from, bytes: Buffer.from(r.bytes).toString("base64") })); return
              case "end": void ptys.end().then(() => setTimeout(() => { rmSync(path, { force: true }); process.exit(0) }, 1600)); return
            }
          })
        } catch { s.end() }
      }
    }
  })
  chmodSync(path, 0o600)
  rest()
}

/** The host's side of the socket. */
export class Termd implements Backend {
  #hears: Hears = { data() {}, exit() {} }
  readonly #waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  #n = 0
  private constructor(readonly pipe: Pipe, readonly socket: Socket<any>) {}

  /** Connects to the program of an earlier host, or starts one. */
  static async connect(folder: string): Promise<Termd> {
    // A socket path has room for about 100 bytes. A long folder name gets a short path in its place.
    const wished = join(folder, "term-1.sock"), path = Buffer.byteLength(wished) < 100 ? wished : join("/tmp", `smithers-${process.getuid?.() ?? 0}`, `${Bun.hash(folder).toString(36)}.sock`)
    const open = async (): Promise<Termd | undefined> => {
      if (!existsSync(path)) return undefined
      let me: Termd | undefined
      const frames = new Frames()
      try {
        const socket = await Bun.connect({ unix: path, socket: {
          data: (_, chunk) => frames.push(chunk, (kind, id, body) => me!.#on(kind, id, body)), drain: () => me?.pipe.drain(),
          close: () => { if (me) me.#gone() }, error() {}
        } })
        me = new Termd(new Pipe(socket), socket)
        return me
      } catch { rmSync(path, { force: true }); return undefined }
    }
    const old = await open()
    if (old) return old
    // Numbers never repeat, so a client cannot take a new shell for one that it knew.
    const p = Bun.spawn([process.execPath, ...(packed ? ["--shells"] : [import.meta.path]), path, String(Math.floor(Date.now() / 1000) % 1_000_000_000)], { stdio: ["ignore", "ignore", "ignore"], detached: true, env: childEnv() })
    p.unref()
    for (let i = 0; i < 400; i++) { const t = await open(); if (t) return t; await Bun.sleep(10) }
    throw new Error("The terminal program did not start.")
  }
  #gone(): void { for (const w of this.#waiting.values()) w.reject(new Error("The terminals are gone.")); this.#waiting.clear() }
  #on(kind: number, id: number, body: Uint8Array): void {
    if (kind === OUTPUT) return this.#hears.data(id, Number(new DataView(body.buffer, body.byteOffset).getBigUint64(0, true)), body.slice(8))
    const m = JSON.parse(new TextDecoder().decode(body))
    if (m.exit !== undefined) return this.#hears.exit(m.exit, m.code)
    const w = this.#waiting.get(m.re)
    this.#waiting.delete(m.re)
    m.error === undefined ? w?.resolve(m.value) : w?.reject(new Error(m.error))
  }
  #call<T>(m: object): Promise<T> { const n = ++this.#n; return new Promise((resolve, reject) => { this.#waiting.set(n, { resolve, reject }); this.pipe.send(json({ ...m, n })) }) }
  list(): Promise<Shell[]> { return this.#call({ do: "list" }) }
  open(spec: Spec): Promise<Shell> { return this.#call({ do: "open", spec }) }
  write(id: number, bytes: Uint8Array): void { this.pipe.send(frame(INPUT, id, bytes)) }
  resize(id: number, cols: number, rows: number): void { this.pipe.send(json({ do: "resize", id, cols, rows })) }
  close(id: number): void { this.pipe.send(json({ do: "close", id })) }
  async read(id: number, from: number): Promise<{ from: number; bytes: Uint8Array }> { const r = await this.#call<{ from: number; bytes: string }>({ do: "read", id, from }); return { from: r.from, bytes: new Uint8Array(Buffer.from(r.bytes, "base64")) } }
  listen(hears: Hears): void { this.#hears = hears }
  /** Leaves the shells running. */
  async end(): Promise<void> { this.socket.end() }
  /** Ends every shell and the program. */
  stop(): void { this.pipe.send(json({ do: "end" })) }
}
if (import.meta.main && !packed) listenAt(process.argv[2]!, Number(process.argv[3] ?? 0))
