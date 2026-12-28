/** The socket and the clock around the core. It connects, feeds frames in, sends frames out and tries again. */
import { type Core, CoreError } from "./core.ts"

export type LinkOptions = { url: string; token: string; core: Core; changed: () => void; bytes: (terminal: number, offset: number, data: Uint8Array) => void; sound?: (frame: Uint8Array) => void; voice?: (frame: any) => void; refused: (why: "token" | "version") => void; socket?: (url: string) => WebSocket }
/** A host that says nothing for this long is gone, even when the socket looks open. */
const SILENT = 45_000, PING = 15_000

export class Link {
  #ws: WebSocket | undefined
  #retry: ReturnType<typeof setTimeout> | undefined
  #beat: ReturnType<typeof setInterval> | undefined
  #heard = 0
  #n = 0
  #over = false
  constructor(readonly o: LinkOptions) {}

  open(): void {
    clearTimeout(this.#retry)
    if (this.#over || this.#ws) return
    const ws = this.#ws = this.o.socket ? this.o.socket(this.o.url) : new WebSocket(this.o.url)
    ws.binaryType = "arraybuffer"
    ws.onopen = () => { this.#heard = Date.now(); this.o.core.opened(this.o.token); this.flush(); this.o.changed() }
    ws.onmessage = (m) => {
      if (this.#ws !== ws) return
      this.#heard = Date.now()
      if (typeof m.data === "string") {
        // Voice belongs to this moment and this socket. The core keeps what is true after it.
        if (m.data.startsWith('{"t":"voice"') || m.data.startsWith('{"t":"speak"')) return this.o.voice?.(JSON.parse(m.data))
        try { this.o.core.ingest(m.data) } catch (e) { if (!(e instanceof CoreError)) throw e; console.warn(e.message); ws.close(); return }
        this.flush(); this.o.changed()
      } else this.#binary(new Uint8Array(m.data as ArrayBuffer))
    }
    ws.onclose = (e) => {
      if (this.#ws !== ws) return
      this.#ws = undefined; clearInterval(this.#beat)
      const now = Date.now()
      this.o.core.closed(now, (Math.random() * 2 ** 32) >>> 0); this.o.changed()
      if (e.code === 4401 || e.code === 4426) { this.#over = true; this.o.refused(e.code === 4401 ? "token" : "version"); return }
      this.#retry = setTimeout(() => this.open(), Math.max(this.o.core.retryAt - now, 0))
    }
    this.#beat = setInterval(() => { if (Date.now() - this.#heard > SILENT) ws.close(); else if (ws.readyState === 1) ws.send(JSON.stringify({ t: "ping", n: ++this.#n })) }, PING)
  }
  #binary(f: Uint8Array): void {
    if (f[0] === 4) return this.o.sound?.(f)
    if (f[0] !== 2) return
    const d = new DataView(f.buffer, f.byteOffset)
    this.o.bytes(d.getUint32(1, true), Number(d.getBigUint64(5, true)), f.subarray(13))
  }
  /** Sends everything that the core has ready. */
  flush(): void { const ws = this.#ws; if (ws?.readyState !== 1) return; for (let f = this.o.core.next(); f !== undefined; f = this.o.core.next()) ws.send(f) }
  send(frame: Uint8Array | string): boolean { if (this.#ws?.readyState !== 1) return false; this.#ws.send(frame as Uint8Array<ArrayBuffer>); return true }
  /** The network or the page came back. Do not wait for the timer. */
  now(): void { if (!this.#ws) this.open(); else if (Date.now() - this.#heard > PING * 2) this.#ws.close() }
  close(): void { this.#over = true; clearTimeout(this.#retry); clearInterval(this.#beat); this.#ws?.close(); this.#ws = undefined }
}
