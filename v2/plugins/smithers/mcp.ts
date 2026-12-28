/**
 * The part of the Model Context Protocol that this plugin needs, over standard input and output.
 *
 * Calls run at the same time and a call can be cancelled. When the host goes away, its end of the pipe
 * closes. Then every call is stopped first, so no command of this plugin outlives it.
 */
export type Answer = {
  /** What an agent reads and a client without pages shows. */
  text: string
  /** What the page draws. */
  data?: object
  /** The work was done and its outcome is bad. A step of a flow fails on it. */
  failed?: boolean
}
export type Context = { signal: AbortSignal; /** Shows what is known so far. */ grow(data: object): void }
export type Tool = {
  name: string; title: string; description: string
  input: Record<string, object>; required?: string[]
  hints: { readOnlyHint: boolean; destructiveHint?: boolean; openWorldHint?: boolean }
  /** The page that draws the result. */
  page?: string
  /** Who sees it, as MCP Apps defines it. Both when it is left out. */
  visibility?: ("model" | "app")[]
  /** What only our host reads: see `_meta.smithers` in the README. */
  smithers?: { key?: string[]; long?: boolean; before?: string; ask?: Record<string, unknown[]> }
  run(args: any, context: Context): Promise<Answer>
}
/** A reason that a person can read. */
export class No extends Error { override readonly name = "No" }

const PAGE = "text/html;profile=mcp-app"
const send = (m: object): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`) }

export async function serve(info: { name: string; title: string; version: string }, tools: readonly Tool[], page: (name: string) => Promise<string | undefined>): Promise<void> {
  const working = new Map<unknown, AbortController>()
  const listed = tools.map((t) => ({
    name: t.name, title: t.title, description: t.description, annotations: { title: t.title, ...t.hints },
    inputSchema: { type: "object", properties: t.input, required: t.required ?? [], additionalProperties: false },
    _meta: { ...(t.page || t.visibility ? { ui: { ...(t.page ? { resourceUri: `ui://${info.name}/${t.page}` } : {}), ...(t.visibility ? { visibility: t.visibility } : {}) } } : {}), ...(t.smithers ? { smithers: t.smithers } : {}) }
  }))
  const pages = [...new Set(tools.flatMap((t) => t.page ?? []))]

  async function call(id: unknown, params: any): Promise<void> {
    const tool = tools.find((t) => t.name === params?.name), token = params?._meta?.progressToken
    if (!tool) return send({ id, error: { code: -32602, message: `There is no tool ${params?.name}.` } })
    const stop = new AbortController()
    working.set(id, stop)
    let n = 0
    const grow = (data: object) => { if (token !== undefined && !stop.signal.aborted) send({ method: "notifications/progress", params: { progressToken: token, progress: ++n, _meta: { smithers: { partial: data } } } }) }
    try {
      const { text, data, failed } = await tool.run(params.arguments ?? {}, { signal: stop.signal, grow })
      send({ id, result: { content: [{ type: "text", text }], ...(data ? { structuredContent: data } : {}), ...(failed ? { isError: true } : {}) } })
    } catch (e) {
      if (!(e instanceof No)) console.error(e)
      send({ id, result: { isError: true, content: [{ type: "text", text: e instanceof No ? e.message : `Something went wrong: ${String((e as Error)?.message ?? e).slice(0, 300)}` }] } })
    } finally { working.delete(id) }
  }
  async function hear(m: any): Promise<void> {
    if (m?.method === "notifications/cancelled") return working.get(m.params?.requestId)?.abort()
    if (m?.id === undefined || typeof m.method !== "string") return
    switch (m.method) {
      case "initialize": return send({ id: m.id, result: { protocolVersion: ["2025-11-25", "2025-06-18", "2025-03-26"].includes(m.params?.protocolVersion) ? m.params.protocolVersion : "2025-11-25", capabilities: { tools: {}, resources: {} }, serverInfo: info } })
      case "ping": return send({ id: m.id, result: {} })
      case "tools/list": return send({ id: m.id, result: { tools: listed } })
      case "tools/call": return call(m.id, m.params)
      case "resources/list": return send({ id: m.id, result: { resources: pages.map((p) => ({ uri: `ui://${info.name}/${p}`, name: p, mimeType: PAGE })) } })
      case "resources/read": {
        const uri = String(m.params?.uri), name = pages.find((p) => uri === `ui://${info.name}/${p}`), html = name && await page(name)
        // The pages need nothing from outside, so they declare nothing.
        return send(html ? { id: m.id, result: { contents: [{ uri, mimeType: PAGE, text: html, _meta: { ui: { prefersBorder: false } } }] } } : { id: m.id, error: { code: -32002, message: `There is no page ${uri}.` } })
      }
      default: return send({ id: m.id, error: { code: -32601, message: `There is no method ${m.method}.` } })
    }
  }
  let ending = false
  const end = async () => {
    if (ending) return
    ending = true
    for (const w of working.values()) w.abort()
    for (let i = 0; i < 40 && working.size > 0; i++) await Bun.sleep(20)
    process.exit(0)
  }
  process.on("SIGTERM", end); process.on("SIGINT", end)
  const decoder = new TextDecoder()
  let rest = ""
  for await (const bytes of Bun.stdin.stream()) {
    rest += decoder.decode(bytes, { stream: true })
    const lines = rest.split("\n"); rest = lines.pop()!
    for (const l of lines) {
      let m: unknown
      try { m = JSON.parse(l) } catch { continue }
      void hear(m)
    }
  }
  await end()
}
