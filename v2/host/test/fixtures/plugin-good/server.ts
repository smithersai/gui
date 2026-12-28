/** An MCP server with one tool for each thing that the host promises. It writes what it did to FIXTURE_LOG. */
import { appendFileSync } from "node:fs"

const send = (m: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`)
const log = (s: string) => appendFileSync(process.env.FIXTURE_LOG!, `${s}\n`)
const say = (text: string, structuredContent?: object) => ({ content: [{ type: "text", text }], ...(structuredContent ? { structuredContent } : {}) })
const input = (properties: object = {}, required: string[] = []) => ({ type: "object", properties, required })
const word = { type: "string" }, reads = { readOnlyHint: true }, writes = { readOnlyHint: false, destructiveHint: false }, harm = { readOnlyHint: false, destructiveHint: true }
let shown = 0, client: any
const waiting = new Map<number, () => void>()

const tools: any[] = [
  { name: "card", title: "Show a card", description: "Shows one card.", inputSchema: input({ id: word, note: word }, ["id"]), annotations: reads, _meta: { ui: { resourceUri: "ui://fixture/card" }, smithers: { key: ["id"] } } },
  { name: "board", inputSchema: input({ filter: word }), annotations: reads, _meta: { ui: { resourceUri: "ui://fixture/card" } } },
  { name: "wipe", title: "Wipe something", inputSchema: input({ what: word }, ["what"]), annotations: harm, _meta: { smithers: { before: "wipe_plan" } } },
  { name: "wipe_plan", inputSchema: input({ what: word }), annotations: reads },
  { name: "refresh", inputSchema: input(), annotations: reads, _meta: { ui: { visibility: ["app"] } } },
  { name: "press", inputSchema: input({ what: word }), annotations: harm, _meta: { ui: { visibility: ["app"] } } },
  { name: "count", inputSchema: input(), annotations: writes, _meta: { ui: { visibility: ["app"] } } },
  { name: "model_only", inputSchema: input(), annotations: reads, _meta: { ui: { visibility: ["model"] } } },
  { name: "crash", inputSchema: input(), annotations: writes },
  { name: "env", inputSchema: input(), annotations: reads },
  { name: "where", inputSchema: input({ folder: word }, ["folder"]), annotations: reads },
  { name: "grow", inputSchema: input(), annotations: reads, _meta: { ui: { resourceUri: "ui://fixture/grow" } } },
  { name: "big", inputSchema: input(), annotations: reads, _meta: { ui: { resourceUri: "ui://fixture/card" } } },
  { name: "slow", inputSchema: input(), annotations: reads },
  { name: "more", inputSchema: input(), annotations: writes },
  { name: "silent", inputSchema: input() },
  { name: "long", inputSchema: input({ how: word }), annotations: writes, _meta: { smithers: { long: true, ask: { how: ["away"] } } } },
  { name: "odd", inputSchema: { type: "object", properties: { x: { anyOf: [{ type: "string" }, { type: "number" }] }, y: { type: ["string", "null"] }, z: { type: "object" }, list: { type: "array" }, space: word, n: { type: "integer", minimum: 1 } } }, annotations: reads }
]
const calls: Record<string, (a: any, id: number, token?: string) => any> = {
  card: (a) => say(`Card ${a.id}`, { id: a.id, shown: ++shown }), board: () => say("Board", { shown: ++shown }),
  wipe: (a) => { log(`wipe ${a.what}`); return say(`Wiped ${a.what}.`) }, wipe_plan: (a) => say(`This deletes 3 files of ${a.what}.`),
  refresh: () => say("fresh", { fresh: true }), press: (a) => { log(`press ${a.what}`); return say("Pressed.") }, count: () => { log("count"); return say("Counted.") }, model_only: () => say("model"),
  crash: () => { console.error("boom goes the fixture"); process.exit(3) },
  env: () => say("env", { names: Object.keys(process.env).sort(), token: process.env.FIXTURE_TOKEN ?? null, client }),
  where: (a) => say(a.folder), odd: (a) => say("odd", a), silent: () => { log("silent"); return say("done") }, long: (a) => { log(`long ${a.how ?? "here"}`); return say("Long work is done.") },
  grow: async (_a, _id, token) => { for (let i = 1; i <= 3; i++) { send({ method: "notifications/progress", params: { progressToken: token, progress: i, _meta: { smithers: { partial: { parts: i } } } } }); await Bun.sleep(150) } return say("Grown.", { parts: 4 }) },
  big: () => say("Big.", { fill: "x".repeat(300_000) }),
  slow: (_a, id) => new Promise((ok) => waiting.set(id, () => { log("cancelled"); ok(say("late")) })),
  more: () => { tools.push({ name: "extra", inputSchema: input(), annotations: reads }); calls.extra = () => say("extra"); send({ method: "notifications/tools/list_changed" }); return say("There is more.") }
}
let rest = ""
for await (const bytes of Bun.stdin.stream()) {
  rest += Buffer.from(bytes).toString()
  const lines = rest.split("\n"); rest = lines.pop()!
  for (const l of lines) void (async () => {
    const m = JSON.parse(l)
    if (m.method === "notifications/cancelled") return waiting.get(m.params.requestId)?.()
    if (m.id === undefined) return
    try {
      switch (m.method) {
        case "initialize": client = m.params.capabilities; return send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: { listChanged: true }, resources: {} }, serverInfo: { name: "fixture", version: "1.2.3" } } })
        // Two pages, so the host must follow the cursor.
        case "tools/list": return send({ id: m.id, result: m.params?.cursor ? { tools: tools.slice(4) } : { tools: tools.slice(0, 4), nextCursor: "4" } })
        case "resources/read": log(`read ${m.params.uri}`); return send({ id: m.id, result: { contents: [{ uri: m.params.uri, mimeType: "text/html;profile=mcp-app", text: "<!doctype html><title>Card</title><script>1</script>", _meta: { ui: { permissions: { clipboardWrite: {}, camera: {} } } } }] } })
        case "tools/call": return send({ id: m.id, result: await calls[m.params.name]!(m.params.arguments, m.id, m.params._meta?.progressToken) })
        default: return send({ id: m.id, error: { code: -32601, message: "no" } })
      }
    } catch (e) { send({ id: m.id, error: { code: -32603, message: String(e) } }) }
  })()
}
