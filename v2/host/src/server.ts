/** The socket, the web page and the MCP door of a host. Everything comes through one port. */
import type { Server, ServerWebSocket } from "bun"
import { createHash, timingSafeEqual } from "node:crypto"
import { mkdirSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { basename, join, normalize } from "node:path"
import type { Mcp } from "./mcp.ts"
import type { Ops } from "./ops.ts"
import type { Batch, Store } from "./store.ts"
import type { Link, Terminals } from "./terminals.ts"
import { MIC, type Voice, type VoiceLink } from "./voice.ts"
import { type Actor, type Args, type Ask, type HostFrame, type Json, MAX_FRAME, parseClientFrame, parseTermIn, type Put, Refusal } from "./wire.ts"

type Client = { ready: boolean; id: string; scopes: Set<string>; hello?: Timer; link?: Link; voice?: VoiceLink }
type Socket = ServerWebSocket<Client>
export type ServerOptions = {
  store: Store; ops: Ops; mcp: Mcp; terminals: Terminals; voice: Voice
  /** The secret of the person who owns this host. */
  token: string
  who: (token: string) => Actor | undefined
  port: number; hostname: string
  /** Names under which a browser may reach the host. This stops a web page that points its own name at this computer. */
  names: readonly string[]
  /** Where dropped files are kept. */
  files: string
  web: string; version: string; cloud: boolean; name: string
  unit?: (name: string, ms: number, ok: boolean) => void
}
const same = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest())
const STAY = 16 * 1024 * 1024

/** A picture or a file that a person drops. The words that they send name its path, so every agent can read it. */
async function keepFile(folder: string, name: string, request: Request): Promise<Response> {
  const clean = basename(name.normalize("NFC")).replace(/[\x00-\x1f\x7f/\\:]/g, "").replace(/^\.+/, "").slice(-120) || "file"
  const bytes = await request.bytes()
  if (bytes.length === 0) return new Response("The file is empty.", { status: 400 })
  const into = join(folder, Bun.hash(bytes).toString(36)), path = join(into, clean)
  // Bun.write ignores the mode on Linux.
  mkdirSync(into, { recursive: true, mode: 0o700 }); await writeFile(path, bytes, { mode: 0o600 })
  return Response.json({ path })
}

const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", wasm: "application/wasm", svg: "image/svg+xml", png: "image/png", woff2: "font/woff2", json: "application/json", webmanifest: "application/manifest+json", ico: "image/x-icon" }

/** What a client may see of a row. The operation behind a question stays here. */
const show = (p: Put): Put => p[0] === "ask" && (p[3] as Ask).does ? [p[0], p[1], p[2], (({ does: _, ...rest }) => rest)(p[3] as Ask)] : p

export function serve(o: ServerOptions): { url: string; port: number; stop(): Promise<void>; clients(): number } {
  const { store, ops } = o, sockets = new Set<Socket>(), working = new Map<string, Promise<HostFrame>>()
  const send = (ws: Socket, f: HostFrame): void => { ws.send(JSON.stringify(f)) }
  // One change goes to many clients, and most of them see the same rows. The text is made once.
  const deaf = store.listen({
    batch(b: Batch) {
      const rows = b.put.filter((p) => p[0] !== "item").map(show), items = b.put.filter((p) => p[0] === "item"), plain = JSON.stringify({ t: "rows", cursor: b.cursor, full: false, put: rows, del: b.del } satisfies HostFrame)
      for (const ws of sockets) if (ws.data.ready) {
        const mine = items.filter((p) => ws.data.scopes.has((p[3] as { scope: string }).scope))
        ws.send(mine.length === 0 ? plain : JSON.stringify({ t: "rows", cursor: b.cursor, full: false, put: [...rows, ...mine], del: b.del } satisfies HostFrame))
      }
    },
    text(item, scope, at, s) {
      let frame: string | undefined
      for (const ws of sockets) if (ws.data.scopes.has(scope)) ws.send(frame ??= JSON.stringify({ t: "text", item, at, s } satisfies HostFrame))
    }
  })

  /** Does an operation once for each id. A client that asks again after a cut gets the first reply. */
  async function perform(id: string, name: string, args: Args, client: string): Promise<HostFrame> {
    const key = `${client} ${id}`, kept = store.reply(key)
    if (kept !== undefined) return kept as unknown as HostFrame
    const running = working.get(key)
    if (running) return running
    const at = performance.now()
    const work = ops.perform(name, args, { kind: "person", client }, id).then((value): HostFrame => ({ t: "done", id, ok: true, value }), (e): HostFrame => {
      if (e instanceof Refusal) return { t: "done", id, ok: false, code: e.code, text: e.message }
      console.error(`operation ${name} failed:`, e)
      return { t: "done", id, ok: false, code: "broken", text: "Something went wrong in the host. Its log says what." }
    }).then((frame) => {
      o.unit?.(name, performance.now() - at, frame.t === "done" && frame.ok)
      if (!ops.all.get(name)?.reads && !(frame.t === "done" && !frame.ok && frame.code === "broken")) store.saveReply(key, frame as unknown as Json)
      return frame
    }).finally(() => working.delete(key))
    working.set(key, work)
    return work
  }

  function hear(ws: Socket, raw: string): void {
    const f = parseClientFrame(raw), c = ws.data
    if (!f) return ws.close(4400, "bad frame")
    if (!c.ready) {
      if (f.t !== "hello") return ws.close(4401, "say hello first")
      if (!same(f.token, o.token)) return ws.close(4401, "bad token")
      if (f.v !== 1) return ws.close(4426, "other version")
      clearTimeout(c.hello); c.ready = true; c.id = f.client; sockets.add(ws)
      o.terminals.join(c.id, c.link = { send: (b) => { ws.send(b) }, waiting: () => ws.getBufferedAmount() })
      o.voice.join(c.id, c.voice = { frame: (f) => send(ws, f), sound: (b) => { ws.send(b) } })
      const missed = f.resume && store.since(f.resume.epoch, f.resume.cursor)
      send(ws, { t: "welcome", v: 1, epoch: store.epoch, cursor: missed ? f.resume!.cursor : store.cursor, host: { name: o.name, version: o.version, cloud: o.cloud }, ops: ops.for("person").map((x) => ({ name: x.name, title: x.title, about: x.about, args: x.args, reads: x.reads === true })) })
      // Items of a missed change are left out. The client watches its scopes again and gets them in pages.
      if (missed) for (const b of missed) send(ws, { t: "rows", cursor: b.cursor, full: false, put: b.put.filter((p) => p[0] !== "item").map(show), del: b.del })
      else send(ws, { t: "rows", cursor: store.cursor, full: true, put: store.image().map(show), del: [] })
      return
    }
    switch (f.t) {
      case "hello": return ws.close(4400, "hello twice")
      case "op": void perform(f.id, f.name, f.args, c.id).then((r) => send(ws, r)); return
      case "watch": {
        if (c.scopes.size >= 64 && !c.scopes.has(f.scope)) return ws.close(4400, "too many scopes")
        c.scopes.add(f.scope)
        const { items, more } = store.page(f.scope, f.before, f.limit)
        send(ws, { t: "page", scope: f.scope, items, more }); return
      }
      case "unwatch": c.scopes.delete(f.scope); return
      case "need": {
        const text = Buffer.from(store.text(f.item))
        // Pieces of 48 KiB let a key press pass between them on a slow line. None ends inside a letter.
        for (let at = f.at; at < text.length;) { let end = Math.min(at + 48 * 1024, text.length); while (end < text.length && (text[end]! & 0xc0) === 0x80) end--; send(ws, { t: "text", item: f.item, at, s: text.subarray(at, end).toString("utf8") }); at = end }
        return
      }
      case "played": o.voice.played(c.id, f); return
      case "ping": return send(ws, { t: "pong", n: f.n })
    }
  }

  const server: Server<Client> = Bun.serve<Client>({
    port: o.port, hostname: o.hostname, idleTimeout: 0, maxRequestBodySize: 32 * 1024 * 1024,
    async fetch(request, server) {
      const url = new URL(request.url), host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase()
      if (!o.names.includes(host)) return new Response("Unknown host name.", { status: 421 })
      const origin = request.headers.get("origin")
      if (origin !== null && (!URL.canParse(origin) || new URL(origin).host !== request.headers.get("host"))) return new Response("Another site cannot use this host.", { status: 403 })
      if (url.pathname === "/ws") return server.upgrade(request, { data: { ready: false, id: "", scopes: new Set<string>() } }) ? undefined : new Response("Expected a socket.", { status: 426 })
      if (url.pathname === "/health") return Response.json({ ok: true, version: o.version, epoch: store.epoch })
      if (url.pathname === "/mcp") {
        const actor = o.who((request.headers.get("authorization") ?? "").replace(/^Bearer /i, ""))
        return actor ? o.mcp.handle(request, actor) : new Response("Wrong token.", { status: 401, headers: { "www-authenticate": "Bearer" } })
      }
      if (url.pathname === "/file" && request.method === "POST") {
        if (!same((request.headers.get("authorization") ?? "").replace(/^Bearer /i, ""), o.token)) return new Response("Wrong token.", { status: 401 })
        return keepFile(o.files, url.searchParams.get("name") ?? "", request)
      }
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 })
      const path = normalize(decodeURIComponent(url.pathname)), file = Bun.file(join(o.web, path === "/" ? "index.html" : path)), found = path.startsWith("/") && !path.includes("..") && await file.exists()
      const page = found ? file : Bun.file(join(o.web, "index.html"))
      if (!found && !await page.exists()) return new Response("The web page is not built. Use the app, or build ui/.", { status: 404 })
      const kind = found ? path === "/" ? "html" : path.split(".").pop()! : "html"
      return new Response(page, { headers: {
        "content-type": TYPES[kind] ?? "application/octet-stream", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
        "cache-control": /-[a-z0-9]{8,}\.\w+$/i.test(path) ? "public, max-age=31536000, immutable" : "no-cache",
        ...(kind === "html" ? { "content-security-policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' ws: wss:; frame-src 'self' blob: data: http: https:; object-src 'none'; base-uri 'none'; form-action 'none'" } : {})
      } })
    },
    websocket: {
      maxPayloadLength: MAX_FRAME, backpressureLimit: STAY, closeOnBackpressureLimit: true, idleTimeout: 60, sendPings: true, perMessageDeflate: o.cloud,
      open(ws) { ws.data.hello = setTimeout(() => { if (!ws.data.ready) ws.close(4401, "no hello") }, 5000) },
      message(ws, m) {
        if (typeof m === "string") return hear(ws, m)
        if (ws.data.ready && m[0] === MIC) { if (!o.voice.sound(ws.data.id, m)) ws.close(4400, "bad frame"); return }
        const input = ws.data.ready ? parseTermIn(m) : null
        if (!input) return ws.close(4400, "bad frame")
        o.terminals.write(ws.data.id, input.terminal, input.bytes)
      },
      drain(ws) { if (ws.data.ready) o.terminals.drain(ws.data.id) },
      close(ws) { clearTimeout(ws.data.hello); sockets.delete(ws); if (ws.data.link) o.terminals.leave(ws.data.id, ws.data.link); if (ws.data.voice) o.voice.leave(ws.data.id, ws.data.voice) }
    }
  })
  // A proxy closes a socket that is silent for a minute. The beat also finds a client that is gone.
  const beat = setInterval(() => { for (const ws of sockets) ws.ping() }, 20_000)
  return {
    port: server.port!, url: `http://${o.hostname.includes(":") ? `[${o.hostname}]` : o.hostname}:${server.port}`, clients: () => sockets.size,
    stop: async () => { deaf(); clearInterval(beat); for (const ws of sockets) ws.close(1012, "restart"); await server.stop(true) }
  }
}
