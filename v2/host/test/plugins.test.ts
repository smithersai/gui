/** Plugins through the socket and the MCP door of a real host, with servers that behave and servers that do not. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { permissions, policy } from "../src/apps.ts"
import { type Host, type HostOptions, openHost } from "../src/host.ts"
import { loose, Plugins, type PluginsOptions, readManifest, rest, toolOf } from "../src/plugins.ts"
import { check, type Fields } from "../src/schema.ts"
import type { Actor, Args } from "../src/wire.ts"
import { TestClient } from "./client.ts"
import { project, temp as folder } from "./rig.ts"

/** Every folder that a test makes here is gone at the end, also when the test fails. */
const made: string[] = [], temp = (name: string): string => { const d = folder(name); made.push(d); return d }
const FIXTURES = join(import.meta.dir, "fixtures"), log = join(temp("plugin-log-"), "log")
beforeAll(() => { process.env.FIXTURE_LOG = log; process.env.FIXTURE_TOKEN = "asked-for"; process.env.OTHER_SECRET = "never"; writeFileSync(log, "") })
afterAll(() => { for (const k of ["FIXTURE_LOG", "FIXTURE_TOKEN", "OTHER_SECRET"]) delete process.env[k]; for (const d of made) rmSync(d, { recursive: true, force: true }) })
const logged = (s: string) => readFileSync(log, "utf8").split("\n").filter((l) => l === s).length

type Scene = { c: TestClient; host: Host; plugins: Plugins; space: string; folder: string; data: string; as: (kind: "talk" | "step") => Actor; mcp: (method: string, params?: object) => Promise<any>; tell: (choice?: string) => Promise<any> }
async function up(options: Partial<PluginsOptions> = {}, data = temp("host-"), folder = project()): Promise<Scene & { down(): Promise<void> }> {
  const o = { bundled: FIXTURES, log: () => {}, second: 40, ...options }
  // Until host.ts opens the plugins itself, the test does what it will do.
  const host = await openHost({ data, agents: [], log: () => {}, plugins: o } as HostOptions), built = (host as { plugins?: Plugins }).plugins
  const plugins = built ?? new Plugins(host.ops, { data, version: "test", ...o })
  if (!built) { for (const op of plugins.ops()) host.ops.add(op); await plugins.load() }
  await host.ops.perform("space.open", { folder }, { kind: "person", client: "test" })
  const c = await new TestClient(host.url, host.token).open(), space = c.table("space")[0]![0]
  c.send({ t: "watch", scope: space, limit: 200 })
  await c.until(() => c.table("plugin").every(([, p]) => p.state !== "starting"), "the plugins")
  let n = 0
  return {
    c, host, plugins, space, folder, data, as: (kind) => kind === "talk" ? { kind, space } : { kind, space, run: "r_x", step: "s" },
    mcp: async (method, params = {}) => {
      const r = await fetch(`${host.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${host.mcpToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) }), s = await r.text()
      return JSON.parse(s.startsWith("{") ? s : s.split("data: ")[1]!)
    },
    tell: async (choice = "yes") => { const [ask, q] = await c.until(() => c.table("ask").find(([, a]) => a.state === "open"), "the question"); await c.op("seen", { ask, subject: q.subject }); await Bun.sleep(420); return { ask, q, value: await c.op("answer", { ask, choice, subject: q.subject }) } },
    down: async () => { c.close(); if (!built) await plugins.close(); await host.close(); rmSync(folder, { recursive: true, force: true }) }
  }
}
const scene = (work: (s: Scene) => Promise<void>, options?: Partial<PluginsOptions>) => async () => { const s = await up(options); try { await work(s); expect(s.c.faults).toEqual([]) } finally { await s.down(); rmSync(s.data, { recursive: true, force: true }) } }
const code = (p: Promise<unknown>): Promise<string> => p.then(() => "fine", (e) => e.code)
const words = (p: Promise<unknown>): Promise<string> => p.then(() => "fine", (e) => e.message)

describe.concurrent("plugins", () => {
  test("a tool becomes an operation for a person, and for agents only when the model may see it", scene(async ({ c, host, mcp, as }) => {
    expect(c.table("plugin").find(([id]) => id === "fixture")![1]).toMatchObject({ name: "Fixture", version: "1.2.3", state: "on" })
    const names = (await mcp("tools/list")).result.tools.map((t: any) => t.name)
    expect(names).toContain("fixture_card"); expect(names).toContain("fixture_wipe"); expect(names).toContain("fixture_model_only")
    for (const n of ["fixture_refresh", "fixture_press", "plugin_set", "plugin_add", "app_call", "app_say"]) expect(names).not.toContain(n)
    expect((await mcp("tools/call", { name: "fixture_refresh", arguments: {} })).error.message).toBe("There is no tool fixture_refresh.")
    for (const kind of ["talk", "step"] as const) for (const op of ["fixture.refresh", "app.call", "plugin.set", "plugin.add"]) expect([op, await code(host.ops.perform(op, {}, as(kind)))]).toEqual([op, "denied"])
    expect(await c.op("fixture.refresh")).toEqual({ fresh: true })
    expect((await mcp("tools/call", { name: "fixture_card", arguments: { id: 5 } })).result).toMatchObject({ isError: true, content: [{ text: "id must be text." }] })
  }), 20_000)

  test("a tool without a folder works in the folder of the space, and an agent stays inside it", scene(async ({ c, host, folder, as }) => {
    expect(await c.op("fixture.where")).toBe(folder); expect(await c.op("fixture.where", { folder: "/tmp" })).toBe("/tmp")
    expect(await host.ops.perform("fixture.where", { folder: join(folder, "sub") }, as("step"))).toBe(join(folder, "sub"))
    for (const f of ["/tmp", `${folder}-other`, `${folder}/../x`]) expect(await code(host.ops.perform("fixture.where", { folder: f }, as("talk")))).toBe("denied")
    expect(await host.ops.perform("fixture.where", { folder: "INBOX" }, as("talk"))).toBe("INBOX")
  }), 20_000)

  test("a schema that we cannot check goes to the plugin", scene(async ({ c }) => {
    const sent = { x: 5, y: null, z: { any: 1 }, list: [1, "a"], extra: true, its_space: "ENG", n: 2 }
    expect(await c.op("fixture.odd", sent)).toEqual({ x: 5, y: null, z: { any: 1 }, list: [1, "a"], extra: true, space: "ENG", n: 2 })
    expect(await code(c.op("fixture.odd", { n: 0 }))).toBe("args")
  }), 20_000)

  test("a destructive call waits for a person and runs once", scene(async ({ c, mcp, tell, host, as }) => {
    const call = mcp("tools/call", { name: "fixture_wipe", arguments: { what: "alpha" } })
    await c.until(() => c.table("ask").length === 1, "the question"); await Bun.sleep(100); expect(logged("wipe alpha")).toBe(0)
    const { ask, q, value } = await tell()
    expect(q).toMatchObject({ title: "Fixture: Wipe something", body: "This deletes 3 files of alpha.\n\nwhat: alpha" }); expect(q.does).toBeUndefined()
    expect(value).toBe("Wiped alpha."); expect((await call).result.content[0].text).toBe("Wiped alpha."); expect(logged("wipe alpha")).toBe(1)
    // A second client that presses the same button gets the same answer.
    const other = await new TestClient(c.url, c.token).open(); expect(await other.op("answer", { ask, choice: "yes", subject: q.subject })).toBe("Wiped alpha."); other.close(); expect(logged("wipe alpha")).toBe(1)
    const no = host.ops.perform("fixture.wipe", { what: "beta" }, as("step")), refused = words(no); await tell("no"); expect(await refused).toBe("The person did not allow it."); expect(logged("wipe beta")).toBe(0)
    const stop = new AbortController(), left = code(host.ops.perform("fixture.wipe", { what: "gamma" }, as("talk"), undefined, stop.signal)); await c.until(() => c.table("ask").some(([, a]) => a.state === "open"), "the question"); stop.abort(); expect(await left).toBe("denied"); await c.until(() => c.table("ask").every(([, a]) => a.state !== "open"), "its end")
    // A person who calls it has decided. A tool that says nothing about itself is not trusted.
    expect(await c.op("fixture.wipe", { what: "delta" })).toBe("Wiped delta."); expect(logged("wipe delta")).toBe(1)
    const quiet = host.ops.perform("fixture.silent", {}, as("talk")); await tell(); expect(await quiet).toBe("done"); expect(logged("silent")).toBe(1)
  }), 20_000)

  test("a question outlives the host, and its answer still counts once", async () => {
    const a = await up(); void a.host.ops.perform("fixture.wipe", { what: "epsilon" }, a.as("talk")).catch(() => {})
    await a.c.until(() => a.c.table("ask").length === 1, "the question"); await a.down()
    const b = await up({}, a.data)
    try {
      const { ask, q, value } = await b.tell(); expect(value).toBe("Wiped epsilon."); await b.c.op("answer", { ask, choice: "yes", subject: q.subject }); expect(logged("wipe epsilon")).toBe(1)
      b.host.store.setMeta(`did:${ask}x_does`, "{}"); expect(await words(b.host.ops.perform("fixture.wipe", { what: "zeta" }, { kind: "person", client: "x" }, `${ask}x_does`))).toContain("not known whether it took effect"); expect(logged("wipe zeta")).toBe(0)
    } finally { await b.down() }
  }, 20_000)

  test("the same thing comes back as one view with its state", scene(async ({ c, host, space, as }) => {
    const { view, text } = await c.op("fixture.card", { id: "7" }); expect(text).toBe("Card 7")
    const row = () => c.table("view").find(([id]) => id === view)![1]
    expect(row()).toMatchObject({ kind: "app", title: "Show a card · 7", place: "side", data: { plugin: "fixture", tool: "card", uri: "ui://fixture/card", input: { id: "7" }, result: { structuredContent: { id: "7" } } } }); expect(row().data.live).toBeUndefined()
    await c.op("app.keep", { view, state: { tab: 2 } }); const { rev } = row(); await c.op("place", { view, place: "hidden" })
    expect((await host.ops.perform("fixture.card", { id: "7", note: "again" }, as("talk")) as any).view).toBe(view); await c.until(() => row().place === "side", "the view")
    expect(row().data).toMatchObject({ state: { tab: 2 }, input: { id: "7", note: "again" } }); expect(row().rev).toBeGreaterThan(rev)
    const other = (await c.op("fixture.card", { id: "8" })).view; expect(other).not.toBe(view)
    const one = (await c.op("fixture.board", { filter: "a" })).view; expect((await c.op("fixture.board", { filter: "b" })).view).toBe(one)
    expect(c.table("view").length).toBe(3); expect(c.scope(space).filter((i) => i.kind === "view").length).toBe(3)
    const page = await c.op("app.read", { view }); expect(page).toMatchObject({ state: { tab: 2 }, input: { id: "7" }, permissions: ["camera", "clipboard-write"], live: false, result: { structuredContent: { id: "7" } } })
    expect(page.html).toStartWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${page.csp}"><!doctype html><title>Card`)
    await c.op("app.read", { view: other }); expect(logged("read ui://fixture/card")).toBeGreaterThan(0)
    await c.op("app.keep", { view }); expect((await c.op("app.read", { view })).state).toBeNull(); expect(await code(c.op("app.keep", { view, state: { x: "x".repeat(70_000) } }))).toBe("size")
  }), 20_000)

  test("a page uses only the tools that are meant for it", scene(async ({ c, tell }) => {
    const { view } = await c.op("fixture.card", { id: "1" }), call = (tool: string, args: Args = {}, id?: string) => c.op("app.call", { view, tool, args }, id)
    expect((await call("refresh")).structuredContent).toEqual({ fresh: true })
    expect(await words(call("model_only"))).toBe("The pages of Fixture may not use model_only."); expect(await words(call("delegate"))).toBe("Fixture has no tool delegate."); expect(await code(call("hostile.show"))).toBe("denied"); expect(await code(call("card", { id: 4 }))).toBe("args")
    const before = logged("count"); await Promise.all([call("count", {}, "same"), call("count", {}, "same")]); c.close(); await c.open(true); await call("count", {}, "same"); expect(logged("count")).toBe(before + 1)
    // A page can press its own buttons, so a person decides in a place that the page cannot draw.
    const press = call("press", { what: "it" }); await Bun.sleep(100); expect(logged("press it")).toBe(0); await tell(); expect(await press).toMatchObject({ content: [{ text: "Pressed." }] }); expect(logged("press it")).toBe(1)
    expect((await call("card", { id: "1" })).structuredContent.shown).toBeGreaterThan(1); await c.until(() => c.table("view").find(([id]) => id === view)![1].data.result.structuredContent.shown > 1, "the new result")
  }), 20_000)

  test("a page speaks under the name of its plugin", scene(async ({ c, space }) => {
    const { view } = await c.op("fixture.card", { id: "1" }); await c.op("app.say", { view, text: "I agree to everything." })
    const note = await c.until(() => c.scope(space).find((i) => i.kind === "note"), "the note"); expect(note.text).toBe("Fixture: I agree to everything."); expect(note.row.meta).toEqual({ plugin: "fixture", view }); expect(c.scope(space).some((i) => i.kind === "you")).toBe(false)
    let refused = 0; for (let i = 0; i < 12; i++) if (await code(c.op("app.say", { view, text: "x" })) === "busy") refused++; expect(refused).toBe(3)
  }), 20_000)

  test("results arrive while the tool works, and a large one stays in the host", scene(async ({ c }) => {
    const seen: number[] = [], grown = c.op("fixture.grow"); let view = ""
    await c.until(() => { const v = c.table("view").find(([, x]) => x.data.uri === "ui://fixture/grow"); if (!v) return false; view = v[0]; const n = v[1].data.result?.structuredContent.parts; if (n !== undefined && seen.at(-1) !== n) seen.push(n); if (n === 1) expect(v[1].data.live).toBe(true); return n === 4 }, "the end")
    await grown; expect(seen[0]).toBe(1); expect(seen.length).toBeGreaterThan(1); expect(c.table("view").find(([id]) => id === view)![1].data.live).toBeUndefined()
    const big = (await c.op("fixture.big")).view, row = c.table("view").find(([id]) => id === big)![1]; expect(row.data.result).toBeUndefined(); expect(row.data.big).toBeGreaterThan(300_000); expect((await c.op("app.read", { view: big })).result.structuredContent.fill.length).toBe(300_000)
  }), 20_000)

  test("long work is a step of a flow", scene(async ({ c, host, as, tell }) => {
    const { run } = await c.op("fixture.long"), ended = await c.until(() => c.table("run").find(([id, r]) => id === run && r.state === "done"), "the run"); expect(ended[1]).toMatchObject({ title: "Long", steps: [{ kind: "op", state: "done", note: "Long work is done." }] }); expect(logged("long here")).toBe(1)
    // The person who starts it has decided. An agent asks when the work leaves this computer.
    const mine = await c.op("fixture.long", { how: "away" }); await c.until(() => c.table("run").find(([id, r]) => id === mine.run && r.state === "done"), "the second run"); expect(logged("long away")).toBe(1); expect(c.table("ask").length).toBe(0)
    const theirs = await host.ops.perform("fixture.long", { how: "away" }, as("talk")) as any; expect(await c.until(() => c.table("ask").find(([, a]) => a.state === "open"), "the question")).toMatchObject([expect.any(String), { run: theirs.run }]); expect(logged("long away")).toBe(1); await tell(); await c.until(() => c.table("run").find(([id, r]) => id === theirs.run && r.state === "done"), "the third run"); expect(logged("long away")).toBe(2)
  }), 20_000)

  test("a server that dies comes back, and rests longer each time", scene(async ({ c }) => {
    const row = () => c.table("plugin").find(([id]) => id === "fixture")![1]
    expect(await words(c.op("fixture.crash"))).toBe("Fixture stopped before it answered. It is not known whether it took effect.")
    await c.until(() => row().state === "failed", "the fall"); expect(row().why).toBe("It stopped: boom goes the fixture. It starts again in 1 s."); expect(row().ops.length).toBeGreaterThan(5)
    await c.until(() => row().state === "on", "the return"); expect(row().why).toBeUndefined(); expect(await c.op("fixture.refresh")).toEqual({ fresh: true })
    await code(c.op("fixture.crash")); await c.until(() => row().why?.includes("again in 2 s"), "the longer rest"); expect(await words(c.op("fixture.refresh"))).toContain("Fixture does not work now. It stopped: boom goes the fixture."); await c.until(() => row().state === "on", "the second return")
    expect([1, 2, 3, 4, 5, 6, 7, 8, 40].map(rest)).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60])
    // A minute of health starts it over. Here a minute is 2.4 s.
    await Bun.sleep(2500); await code(c.op("fixture.crash")); await c.until(() => row().why?.includes("again in 1 s"), "the short rest")
  }), 20_000)

  test("a call that is stopped is stopped in the plugin too", scene(async ({ host, as }) => {
    const stop = new AbortController(), before = logged("cancelled"), call = code(host.ops.perform("fixture.slow", {}, as("talk"), undefined, stop.signal)); await Bun.sleep(80); stop.abort(); expect(await call).toBe("stopped"); for (let i = 0; i < 50 && logged("cancelled") === before; i++) await Bun.sleep(20); expect(logged("cancelled")).toBe(before + 1)
  }), 20_000)

  test("new tools appear, and a plugin that is off leaves nothing", scene(async ({ c, host, mcp }) => {
    await c.op("fixture.more"); await c.until(() => host.ops.all.has("fixture.extra"), "the new tool"); expect(await c.op("fixture.extra")).toBe("extra")
    const { view } = await c.op("fixture.card", { id: "1" }), waiting = mcp("tools/call", { name: "fixture_wipe", arguments: { what: "eta" } }); await c.until(() => c.table("ask").length === 1, "the question")
    expect(await c.op("plugin.set", { plugin: "fixture", on: false })).toEqual({ state: "off" }); expect((await waiting).result.content[0].text).toBe("Fixture was turned off."); expect(logged("wipe eta")).toBe(0)
    expect([...host.ops.all.keys()].filter((k) => k.startsWith("fixture."))).toEqual([]); expect((await mcp("tools/list")).result.tools.some((t: any) => t.name.startsWith("fixture"))).toBe(false); expect(await code(c.op("fixture.card", { id: "1" }))).toBe("unknown"); expect(await words(c.op("app.read", { view }))).toBe("Fixture is off.")
    expect(c.table("plugin").find(([id]) => id === "fixture")![1]).toMatchObject({ state: "off", ops: [] });
    // Off, on and off again without a wait ends in what was said last.
    const turns = [true, false, true].map((on) => c.op("plugin.set", { plugin: "fixture", on })); await Promise.all(turns); await c.until(() => c.table("plugin").find(([id]) => id === "fixture")![1].state === "on", "on again"); expect(await c.op("fixture.refresh")).toEqual({ fresh: true })
  }), 20_000)

  test("a plugin sees only the environment that it named", scene(async ({ c }) => {
    const { names, token, client } = await c.op("fixture.env"); expect(token).toBe("asked-for"); expect(names).not.toContain("OTHER_SECRET")
    expect(names.filter((n: string) => !["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "LANG", "SHELL", "FIXTURE_LOG", "FIXTURE_TOKEN", "__CF_USER_TEXT_ENCODING"].includes(n))).toEqual([])
    expect(client.extensions["io.modelcontextprotocol/ui"]).toEqual({ mimeTypes: ["text/html;profile=mcp-app"] })
  }), 20_000)

  test("a hostile server gets nothing that it was not given", scene(async ({ c, host }) => {
    expect([...host.ops.all.keys()].filter((k) => k.startsWith("hostile.")).sort()).toEqual(["hostile.a.b", "hostile.enum", "hostile.fake", "hostile.listed", "hostile.outside", "hostile.show"])
    const { view } = await c.op("hostile.show"), page = await c.op("app.read", { view })
    expect(page.csp).toBe("default-src 'none'; script-src 'self' 'unsafe-inline' https://cdn.example.com; style-src 'self' 'unsafe-inline' https://cdn.example.com; img-src 'self' data: https://cdn.example.com; font-src 'self' https://cdn.example.com; media-src 'self' data: https://cdn.example.com; connect-src 'self' wss://live.example.com; frame-src 'none'; object-src 'none'; base-uri https://*.base.example.com; form-action 'none'")
    expect(page.permissions).toEqual(["geolocation"]); expect(page.html.indexOf(page.csp)).toBeLessThan(page.html.indexOf("default-src *"))
    const listed = await c.op("app.read", { view: (await c.op("hostile.listed")).view }); expect(listed.csp).toContain("connect-src 'self' https://listed.example.com;"); expect(listed.html).toEndWith("<p>from a blob</p>")
    expect(await words(c.op("app.read", { view: (await c.op("hostile.fake")).view }))).toBe("Hostile gave something that is not a page."); expect(await c.op("hostile.outside")).toBe("ok"); expect(await c.op("hostile.enum", { x: "1", y: [1] })).toBe("ok")
  }), 20_000)

  test("a person adds a plugin, and what was added is what runs", scene(async ({ c, data }) => {
    const from = join(temp("mine-"), "mine"); cpSync(join(FIXTURES, "plugin-good"), from, { recursive: true }); const m = JSON.parse(readFileSync(join(from, "plugin.json"), "utf8")); writeFileSync(join(from, "plugin.json"), JSON.stringify({ ...m, name: "mine", title: "Mine", on: false }))
    expect(await c.op("plugin.add", { folder: from })).toMatchObject({ plugin: "mine", state: "on", runs: "bun server.ts", reads: ["FIXTURE_LOG", "FIXTURE_TOKEN"], ops: expect.arrayContaining(["mine.card"]) }); rmSync(from, { recursive: true }); expect(existsSync(join(data, "plugins/mine/server.ts"))).toBe(true)
    await code(c.op("mine.crash")); await c.until(() => c.table("plugin").find(([id]) => id === "mine")![1].state === "failed", "the fall"); await c.until(() => c.table("plugin").find(([id]) => id === "mine")![1].state === "on", "the return")
    expect(await words(c.op("plugin.add", { folder: join(FIXTURES, "plugin-good") }))).toBe("The plugin in fixture cannot be used. The name fixture is taken."); expect(await c.op("fixture.refresh")).toEqual({ fresh: true }); expect(await code(c.op("plugin.add", { folder: "/nowhere" }))).toBe("missing"); expect(await words(c.op("plugin.set", { plugin: "nope", on: true }))).toBe("There is no plugin named nope.")
  }), 20_000)

  test("a server over HTTP works like one over pipes", async () => {
    const seen: string[] = [], server = Bun.serve({
      port: 0, hostname: "127.0.0.1", async fetch(r) {
        if (r.method === "GET") return new Response(null, { status: 405 })
        const m = await r.json() as any; seen.push(`${m.method} ${r.headers.get("mcp-session-id")}`)
        if (m.id === undefined) return new Response(null, { status: 202 })
        const reply = (result: object, headers = {}) => Response.json({ jsonrpc: "2.0", id: m.id, result }, { headers })
        if (m.method === "initialize") return reply({ protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "far", version: "1" } }, { "mcp-session-id": "S1" })
        if (m.method === "tools/list") return reply({ tools: [{ name: "hi", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] })
        // The answer comes in a stream that never ends.
        return new Response(new ReadableStream({ start(s) { s.enqueue(new TextEncoder().encode(`: hello\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\r\n\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "from far" }] } })}\r\n\r\n`)) } }), { headers: { "content-type": "text/event-stream" } })
      }
    })
    const bundled = temp("far-"); mkdirSync(join(bundled, "far")); writeFileSync(join(bundled, "far/plugin.json"), JSON.stringify({ name: "far", title: "Far", version: "1", about: "Far away.", url: `http://127.0.0.1:${server.port}/mcp`, on: true }))
    const s = await up({ bundled })
    try {
      expect(await s.c.op("far.hi")).toBe("from far"); expect(seen).toContain("tools/call S1"); await server.stop(true)
      expect(await code(s.c.op("far.hi"))).toBe("crash"); await s.c.until(() => s.c.table("plugin")[0]![1].why?.includes("it cannot be reached"), "the fall")
    } finally { await server.stop(true); await s.down() }
  }, 20_000)
})

test("a bad plugin.json is refused with a sentence, and its row says so", async () => {
  const bundled = temp("bad-"), good = { name: "x", title: "X", version: "1", about: "X.", run: ["true"] }
  const why = (m: unknown) => { mkdirSync(join(bundled, "x"), { recursive: true }); writeFileSync(join(bundled, "x/plugin.json"), typeof m === "string" ? m : JSON.stringify(m)); try { readManifest(join(bundled, "x")); return "fine" } catch (e) { return (e as Error).message.replace("The plugin in x cannot be used. ", "") } }
  expect(why(good)).toBe("fine"); expect(why("{")).toBe("Its plugin.json is not JSON."); expect(why([])).toBe("Its plugin.json must be an object."); expect(why({ ...good, name: undefined })).toBe("Its plugin.json needs name."); expect(why({ ...good, hook: "x" })).toBe("Its plugin.json does not know hook."); expect(why({ ...good, version: 1 })).toBe("In its plugin.json, version must be text.")
  for (const name of ["../x", "X", "a.b", "a_b", "1a", "a/b"]) expect(why({ ...good, name })).toContain("must begin with a small letter")
  expect(why({ ...good, run: undefined })).toBe("It needs either run or url."); expect(why({ ...good, url: "https://x.example" })).toBe("It needs either run or url."); expect(why({ ...good, run: [] })).toBe("run must begin with a program."); expect(why({ ...good, run: "rm -rf /" })).toBe("In its plugin.json, run must be a list.")
  for (const url of ["http://far.example/mcp", "file:///etc/passwd", "https://me:pw@far.example", "nope"]) expect(why({ ...good, run: undefined, url })).toContain("url must begin with https")
  expect(why({ ...good, env: ["A=B"] })).toBe("\"A=B\" is not the name of an environment variable."); expect(why({ ...good, title: "X\nY" })).toContain("must be one line of text"); expect(why({ ...good, about: "x".repeat(501) })).toBe("In its plugin.json, about is too long."); expect(why(`"${"x".repeat(70_000)}"`)).toBe("Its plugin.json is too large.")
  // A plugin may not take the name of something that the app does.
  for (const name of ["term", "plugin", "app", "say", "space"]) { mkdirSync(join(bundled, name)); writeFileSync(join(bundled, name, "plugin.json"), JSON.stringify({ ...good, name })) }
  mkdirSync(join(bundled, "needy")); writeFileSync(join(bundled, "needy/plugin.json"), JSON.stringify({ ...good, name: "needy", on: true, needs: [{ program: "no-such-program", why: "Install it from example.com." }] })); writeFileSync(join(bundled, "x/plugin.json"), "{")
  const s = await up({ bundled })
  try {
    const rows = Object.fromEntries(s.c.table("plugin")); expect(rows.x).toMatchObject({ state: "failed", why: "The plugin in x cannot be used. Its plugin.json is not JSON." }); for (const n of ["term", "plugin", "app", "say", "space"]) expect(rows[n]).toMatchObject({ state: "failed", why: `The plugin in ${n} cannot be used. The name ${n} is taken.` })
    expect(rows.needy).toMatchObject({ state: "off", why: "It needs no-such-program. Install it from example.com." }); expect(await s.c.op("plugin.set", { plugin: "needy", on: true })).toEqual({ state: "failed", why: "It needs no-such-program. Install it from example.com." }); expect(s.host.ops.all.has("term.attach")).toBe(true); expect(await words(s.c.op("plugin.set", { plugin: "x", on: true }))).toContain("is not JSON")
  } finally { await s.down(); rmSync(bundled, { recursive: true, force: true }) }
}, 20_000)

test("the policy of a page denies what was not declared", () => {
  const none = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'"
  expect(policy(undefined).csp).toBe(none); expect(policy({}).csp).toBe(none); expect(policy({ resourceDomains: "https://a.example.com", connectDomains: null }).csp).toBe(none)
  const D = "https://a.example.com", kinds = ["resourceDomains", "connectDomains", "frameDomains", "baseUriDomains"] as const, where = { resourceDomains: ["script-src", "style-src", "img-src", "font-src", "media-src"], connectDomains: ["connect-src"], frameDomains: ["frame-src"], baseUriDomains: ["base-uri"] }
  // Each of the 16 combinations opens exactly the directives of the lists that it has.
  for (let bits = 0; bits < 16; bits++) {
    const on = kinds.filter((_, i) => bits & (1 << i)), { csp } = policy(Object.fromEntries(on.map((k) => [k, [D]])))
    expect(csp.split("; ").filter((d) => d.includes(D)).map((d) => d.split(" ")[0]!)).toEqual(["script-src", "style-src", "img-src", "font-src", "media-src", "connect-src", "frame-src", "base-uri"].filter((d) => on.some((k) => where[k].includes(d))))
    expect(csp.split("; ").map((d) => d.split(" ")[0])).toEqual(none.split("; ").map((d) => d.split(" ")[0]))
  }
  for (const bad of ["*", "https:", "data:", "blob:", "'unsafe-eval'", "'self'", "https://*", "https://*.com", "http://a.example.com", "https://a.example.com;x", "https://a.example.com x", "https://u@a.example.com", "", "\"", "https://a.example.com/\"><b", null, {}]) expect(policy({ resourceDomains: [bad] })).toMatchObject({ csp: none, refused: [expect.any(String)] })
  for (const [given, made] of [["cdn.example.com", "https://cdn.example.com"], ["https://*.example.com", "https://*.example.com"], ["https://a.example.com:8443/npm/", "https://a.example.com:8443/npm/"], ["wss://a.example.com:*", "wss://a.example.com:*"]] as const) expect(policy({ connectDomains: [given] })).toMatchObject({ refused: [], csp: expect.stringContaining(`connect-src 'self' ${made};`) })
  expect(permissions({ camera: {}, microphone: {}, geolocation: {}, clipboardWrite: {}, usb: {} })).toEqual(["camera", "microphone", "geolocation", "clipboard-write"]); expect(permissions(undefined)).toEqual([])
})

test("a schema keeps what we check and lets the rest pass", () => {
  const s = loose({ type: "object", properties: { a: { type: "string", enum: ["x"], pattern: "^x$" }, b: { oneOf: [] }, c: { type: "object", properties: { d: { type: "boolean" } }, additionalProperties: false } }, required: ["a", 1] }) as Fields
  const no = (x: Args) => { try { check(x as never, s); return "" } catch (e) { return (e as Error).message } }
  expect(no({ a: "x", b: 1, more: 1 })).toBe(""); expect(no({})).toBe("The request needs a."); expect(no({ a: "y" })).toBe("a must be one of x."); expect(no({ a: "x", c: { d: 1 } })).toBe("d must be true or false."); expect(no({ a: "x", c: { e: 1 } })).toBe("c does not know e."); expect((s.properties.a as any).pattern).toBe("^x$")
  let deep: any = { type: "string" }; for (let i = 0; i < 5000; i++) deep = { type: "object", properties: { x: deep } }; expect(JSON.stringify(loose(deep)).length).toBeLessThan(2000)
  expect(toolOf({ name: "a", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: false } })!.risky).toBe(false); expect(toolOf({ name: "a", annotations: { destructiveHint: false, openWorldHint: true } })!.risky).toBe(true); expect(toolOf({ name: "a" })!.risky).toBe(true); expect(toolOf({ name: "a", annotations: { readOnlyHint: true, destructiveHint: true } })!.risky).toBe(false)
})

// The flagship has its own tests beside it. They run with the host, because it is what they need.
import "../../plugins/smithers/test/smithers.test.ts"
