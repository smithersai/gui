/**
 * The host as an MCP server.
 *
 * The talking agent, the workers and any agent that a person already uses connect here. Each token
 * belongs to one caller, so a caller sees and may use only the operations that are meant for it.
 */
import type { Ops } from "./ops.ts"
import { type Actor, type Args, type Json, Refusal } from "./wire.ts"

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"]
/** Models accept only these letters in the name of a tool. */
const outName = (op: string): string => op.replaceAll(".", "_")
const GUIDE = "Smithers runs coding work as durable flows. Use delegate for one task, plan for several, check for a command. Work goes on after your call ends, and runs or read tells you how it went."

export class Mcp {
  constructor(readonly ops: Ops, readonly version: string) {}

  tools(actor: Actor): Json {
    return this.ops.for(actor.kind).map((o) => ({ name: outName(o.name), title: o.title, description: o.about, inputSchema: o.args as unknown as Json, annotations: { readOnlyHint: o.reads === true }, ...(o.ui ? { _meta: { ui: { resourceUri: o.ui } } } : {}) }))
  }

  async handle(request: Request, actor: Actor): Promise<Response> {
    if (request.method === "GET") return new Response(null, { status: 405, headers: { allow: "POST" } })
    if (request.method === "DELETE") return new Response(null, { status: 204 })
    let m: any
    try { m = await request.json() } catch { return rpc(null, undefined, { code: -32700, message: "That is not JSON." }) }
    if (Array.isArray(m) || typeof m !== "object" || m === null) return rpc(null, undefined, { code: -32600, message: "Send one message at a time." })
    if (m.id === undefined) return new Response(null, { status: 202 })
    switch (m.method) {
      case "initialize": return rpc(m.id, { protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[0]!, capabilities: { tools: {} }, serverInfo: { name: "smithers", title: "Smithers", version: this.version }, instructions: GUIDE })
      case "ping": return rpc(m.id, {})
      case "tools/list": return rpc(m.id, { tools: this.tools(actor) })
      case "tools/call": return this.#call(m, actor, request)
      default: return rpc(m.id, undefined, { code: -32601, message: `There is no method ${m.method}.` })
    }
  }

  async #call(m: any, actor: Actor, request: Request): Promise<Response> {
    const op = this.ops.for(actor.kind).find((o) => outName(o.name) === m.params?.name)
    if (!op) return rpc(m.id, undefined, { code: -32602, message: `There is no tool ${m.params?.name}.` })
    // Ids of one connection repeat after a restart of the agent, so they do not name the operation.
    const result = this.ops.perform(op.name, (m.params.arguments ?? {}) as Args, actor, undefined, request.signal).then(
      (value): Json => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(typeof value === "object" && value !== null && !Array.isArray(value) ? { structuredContent: value } : {}) }),
      (e): Json => ({ isError: true, content: [{ type: "text", text: e instanceof Refusal ? e.message : `Something went wrong: ${String(e?.message ?? e).slice(0, 300)}` }] }))
    const quick = await Promise.race([result, Bun.sleep(1000).then(() => undefined)])
    if (quick !== undefined || !request.headers.get("accept")?.includes("text/event-stream")) return rpc(m.id, quick ?? await result)
    // A person can take an hour to answer. Clients drop a reply whose headers take minutes, so these go now.
    let beat: Timer
    return new Response(new ReadableStream({
      start(c) {
        const say = (s: string) => { try { c.enqueue(new TextEncoder().encode(s)) } catch { clearInterval(beat) } }
        say(": wait\n\n"); beat = setInterval(() => say(": wait\n\n"), 15_000)
        void result.then((r) => { clearInterval(beat); say(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: r })}\n\n`); try { c.close() } catch { /* the caller left */ } })
      },
      cancel() { clearInterval(beat) }
    }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } })
  }
}
const rpc = (id: Json, result?: Json, error?: { code: number; message: string }): Response => Response.json({ jsonrpc: "2.0", id, ...(error ? { error } : { result: result ?? {} }) }, { status: error?.code === -32700 ? 400 : 200, headers: { "cache-control": "no-store" } })
