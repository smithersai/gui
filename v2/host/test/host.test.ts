/** The whole host as its own process, seen only through the socket, MCP and the file system. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { TestClient } from "./client.ts"
import { type Fakes, installFakes } from "./fake/install.ts"
import { project, sh, temp } from "./rig.ts"

let fakes: Fakes
beforeAll(() => { fakes = installFakes() }); afterAll(() => fakes.remove())

/** `HOST_PROGRAM` runs these tests on the program that `build.sh` makes. */
const program = process.env.HOST_PROGRAM ? [process.env.HOST_PROGRAM] : [process.execPath, join(import.meta.dir, "../src/main.ts")]

type Up = { url: string; data: string; folder: string; token: string; process: Bun.Subprocess; ready: number }
async function up(data = temp("host-"), folder = project(), args: string[] = []): Promise<Up> {
  const p = Bun.spawn([...program, "--data", data, "--open", folder, "--web", join(data, "no-page"), "--tied", ...args], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env })
  const reader = p.stdout.getReader(); let line = ""
  while (!line.includes("\n")) { const r = await reader.read(); if (r.done) throw new Error("the host ended"); line += Buffer.from(r.value).toString() }
  const m = JSON.parse(line); reader.releaseLock()
  return { url: m.url, data, folder, token: readFileSync(join(data, "token"), "utf8"), process: p, ready: m.ready }
}
async function scene(work: (c: TestClient, h: Up, space: string) => Promise<void>): Promise<void> {
  const h = await up(), c = await new TestClient(h.url, h.token).open()
  try {
    const space = c.table("space")[0]![0]; c.send({ t: "watch", scope: space, limit: 200 })
    await c.until(() => c.table("agent").filter(([, a]) => a.state === "ready").length === 5, "agents")
    await work(c, h, space); expect(c.faults).toEqual([])
  } finally { c.close(); h.process.kill("SIGTERM"); await h.process.exited; Bun.spawnSync(["pkill", "-f", `(termd.ts|--shells) ${h.data}`]); for (const d of [h.data, h.folder]) rmSync(d, { recursive: true, force: true }) }
}
/** Bun's `expect(promise).rejects` stops the event loop, and then no socket can answer. */
const code = (p: Promise<unknown>): Promise<string> => p.then(() => "fine", (e) => e.code)
const last = (c: TestClient, kind: string) => c.scope(c.table("space")[0]![0]).filter((i) => i.kind === kind).at(-1)

describe.concurrent("a host", () => {
  test("from a sentence to changed files, a report and an undo", () => scene(async (c, h, space) => {
    await c.op("say", { text: `@op delegate {"title":"Add c","task":"@write c.txt hello\\n@say I added c.txt."}\n@say I started it.` })
    await c.until(() => c.talk().includes("say: I added c.txt."), "the report")
    expect(c.talk().filter((t) => !t.startsWith("you:"))).toEqual(["run: Add c", "say: I started it.", "say: I added c.txt."].sort((a, b) => c.talk().indexOf(a) - c.talk().indexOf(b)))
    const [run, row] = c.table("run")[0]!; expect(row).toMatchObject({ title: "Add c", state: "done", space }); expect(readFileSync(join(h.folder, "c.txt"), "utf8")).toBe("hello\n")
    c.send({ t: "watch", scope: `${run}/work`, limit: 200 }); await c.until(() => c.scope(`${run}/work`).some((i) => i.kind === "tool"), "the log"); expect(c.scope(`${run}/work`).map((i) => i.kind)).toEqual(["you", "tool", "say"])
    expect(await c.op("diff", { run })).toEqual({ files: [{ path: "c.txt", kind: "added", add: 1, del: 0, binary: false, step: "work" }], undone: false }); expect((await c.op("diff", { run, path: "c.txt" })).patch).toContain("+hello")
    await c.op("say", { text: "Show me the changes." }); await c.until(() => c.table("view").find(([, v]) => v.place === "side"), "the diff"); await c.op("say", { text: "undo that" }); await c.until(() => !existsSync(join(h.folder, "c.txt")), "undo"); await c.until(() => last(c, "say")!.text === 'Took back "Add c".', "the words")
    expect((await c.op("usage", {})).map((u: any) => u.role).sort()).toEqual(["build", "talk"])
  }), 25_000)

  test("words said before the first agent is found get an answer", async () => {
    const h = await up(), c = await new TestClient(h.url, h.token).open()
    try { c.send({ t: "watch", scope: c.table("space")[0]![0], limit: 200 }); await c.op("say", { text: "hello" }); await c.until(() => c.talk().includes("say: ok: hello"), "the answer"); expect(c.talk()).toEqual(["you: hello", "say: ok: hello"]) }
    finally { c.close(); h.process.kill("SIGTERM"); await h.process.exited; for (const d of [h.data, h.folder]) rmSync(d, { recursive: true, force: true }) }
  }, 25_000)

  test("a person in a terminal gets a page that is signed in, also when a host runs already", async () => {
    const data = temp("host-"), folder = project(), other = project(), pages = join(data, "pages"), browser = join(data, "browser")
    writeFileSync(browser, `#!/bin/sh\ncat "$1" >> '${pages}'\n`, { mode: 0o755 })
    const start = async (args: string[], until: string) => {
      let seen = ""; const p = Bun.spawn([...program, "--data", data, "--web", join(data, "no-page"), ...args], { cwd: folder, env: { ...process.env, BROWSER: browser }, terminal: { cols: 200, rows: 40, data: (_, b) => { seen += Buffer.from(b).toString() } } })
      for (const end = Date.now() + 15_000; Date.now() < end && !seen.includes(until);) await Bun.sleep(20)
      return { p, seen }
    }
    const one = await start([], "Ctrl+C"), token = readFileSync(join(data, "token"), "utf8"), link = /http:\S+#\S+/.exec(one.seen)?.[0] ?? ""
    try {
      expect(one.seen).toContain("Smithers runs at http://127.0.0.1:"); expect(link).toEndWith(`/#${token}`)
      const c = await new TestClient(link.split("/#")[0]!, token).open(); expect(c.table("space").map(([, s]) => s.folder)).toEqual([folder])
      const two = await start([other], "signs you in"); await two.p.exited; expect(two.seen).toContain("Smithers already runs at"); expect(two.p.exitCode).toBe(0)
      await c.until(() => c.table("space").some(([, s]) => s.folder === other), "the other folder"); c.close()
      const bad = await start([join(data, "nothing")], "\n"); await bad.p.exited; expect(bad.p.exitCode).toBe(1); expect(bad.seen).not.toContain(" at "); expect(bad.seen.trim().split("\n").length).toBe(1)
      expect(readFileSync(pages, "utf8").split(link).length - 1).toBe(2); expect(statSync(join(data, "open.html")).mode & 0o777).toBe(0o600)
    } finally { one.p.kill("SIGINT"); await one.p.exited; for (const d of [data, folder, other]) rmSync(d, { recursive: true, force: true }) }
  }, 40_000)

  test("a plan with a decision ends in one answer", () => scene(async (c) => {
    const { run } = await c.op("plan", { title: "Two parts", steps: [{ id: "a", title: "A", task: "@write a.txt A\n@say A is done." }, { id: "b", title: "B", task: "@write new.txt B\n@say B is done." }, { id: "ok", title: "Go on?", question: "Both parts are ready.", needs: ["a", "b"] }, { id: "r", title: "Review", role: "review", task: "@recall", needs: ["ok"] }] })
    const [ask, q] = await c.until(() => c.table("ask").find(([, a]) => a.state === "open"), "the question"); expect(q.does).toBeUndefined()
    expect(await code(c.op("answer", { ask, choice: "yes", subject: q.subject }))).toBe("soon"); await c.op("seen", { ask, subject: q.subject }); await Bun.sleep(420); await c.op("answer", { ask, choice: "yes", subject: q.subject })
    await c.until(() => c.table("run").find(([id, r]) => id === run && r.state === "done"), "the end"); await c.until(() => c.talk().at(-1)!.startsWith("say: ok:"), "the summary")
  }), 25_000)

  test("asking twice with one id does the work once", () => scene(async (c, h) => {
    const args = { command: `echo x >> ${h.folder}/n.txt` }, [a, b] = await Promise.all([c.op("check", args, "same"), c.op("check", args, "same")]); expect(a).toEqual(b)
    await c.until(() => c.table("run").every(([, r]) => r.state === "done"), "the command"); c.close(); await c.open(true); expect(await c.op("check", args, "same")).toEqual(a); expect(c.table("run").length).toBe(1); expect(readFileSync(join(h.folder, "n.txt"), "utf8")).toBe("x\n")
  }), 25_000)

  test("a client that was away gets only what it missed", () => scene(async (c, _, space) => {
    c.close(); const other = await new TestClient(c.url, c.token).open(); await other.op("say", { text: "/check command=true" }); await other.until(() => other.table("run")[0]?.[1].state === "done", "the run"); other.close()
    const before = c.full; await c.open(true); await c.until(() => c.table("run")[0]?.[1].state === "done", "the missed rows"); expect(c.full).toBe(before); c.send({ t: "watch", scope: space, limit: 200 }); await c.until(() => c.talk().length === 2, "the page")
    c.epoch = "other"; c.close(); await c.open(true); expect(c.full).toBe(before + 1)
  }), 25_000)

  test("another agent can work through MCP but cannot decide", () => scene(async (c, h) => {
    const token = readFileSync(join(h.data, "mcp-token"), "utf8"), call = async (method: string, params: object = {}, t = token) => { const r = await fetch(`${h.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); const s = await r.text(); return { status: r.status, body: s.startsWith(":") ? JSON.parse(s.split("data: ")[1]!) : s.startsWith("{") ? JSON.parse(s) : s } }
    expect((await call("initialize", {}, "wrong")).status).toBe(401); expect((await call("initialize", { protocolVersion: "2025-06-18" })).body.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "smithers" } })
    const names = (await call("tools/list")).body.result.tools.map((t: any) => t.name); expect(names).toContain("delegate"); expect(names).toContain("space_open"); for (const n of ["answer", "seen", "route_set", "term_attach", "place"]) expect(names).not.toContain(n)
    expect((await call("tools/call", { name: "check", arguments: { command: "true", wrong: 1 } })).body.result).toMatchObject({ isError: true, content: [{ text: "The request does not know wrong." }] })
    const asking = call("tools/call", { name: "ask", arguments: { question: "Which one?", choices: ["Red", "Blue"] } }), [ask, q] = await c.until(() => c.table("ask").find(([, a]) => a.state === "open"), "the question")
    await call("tools/call", { name: "say", arguments: { text: "yes" } }); await Bun.sleep(1200); expect(c.table("ask")[0]![1].state).toBe("open"); await c.op("seen", { ask, subject: q.subject }); await Bun.sleep(420); await c.op("answer", { ask, choice: "c1", subject: q.subject }); expect((await asking).body.result.structuredContent).toEqual({ answer: "Blue" })
  }), 25_000)

  test("a terminal keeps running while the host restarts", async () => {
    const h = await up(), c = await new TestClient(h.url, h.token).open(), typed = (id: number, s: string) => { const b = new TextEncoder().encode(s), f = new Uint8Array(5 + b.length); f[0] = 1; new DataView(f.buffer).setUint32(1, id, true); f.set(b, 5); return f }
    const { view } = await c.op("open", { kind: "term" }), t = await c.op("term.attach", { view, cols: 90, rows: 20 }), seen = (id = t.terminal) => c.bytes.get(id)?.data.toString() ?? ""
    c.ws.send(typed(t.terminal, "X=kept; stty size; echo a-$((40+2))\r")); await c.until(() => seen().includes("a-42") && seen().includes("20 90"), "the shell"); const from = t.from + c.bytes.get(t.terminal)!.data.length
    h.process.kill("SIGKILL"); await h.process.exited; const h2 = await up(h.data, h.folder), d = await new TestClient(h2.url, h2.token).open()
    const again = await d.op("term.attach", { view, cols: 90, rows: 20, terminal: t.terminal, from }); expect(again).toMatchObject({ terminal: t.terminal, from }); d.ws.send(typed(t.terminal, "echo b-$X\r")); await d.until(() => d.bytes.get(t.terminal)?.data.toString().includes("b-kept"), "the same shell"); expect(d.faults).toEqual([])
    await d.op("term.close", { view }); d.close(); h2.process.kill("SIGTERM"); await h2.process.exited; Bun.spawnSync(["pkill", "-f", `(termd.ts|--shells) ${h.data}`])
  }, 25_000)

  test("work goes on after the host is killed, and each step ends once", async () => {
    const h = await up(), c = await new TestClient(h.url, h.token).open(), mark = join(h.data, "marks"); await c.until(() => c.table("agent").filter(([, a]) => a.state === "ready").length === 5, "agents")
    const { run } = await c.op("plan", { title: "Long", steps: [{ id: "first", title: "first", command: `echo first >> ${mark}.f || true; echo first >> ${h.folder}/marks.txt` }, { id: "slow", title: "slow", task: "@write slow.txt 1\n@wait 60000\n@say never", needs: ["first"] }, { id: "end", title: "end", command: `echo end >> ${h.folder}/marks.txt`, needs: ["slow"] }] })
    await c.until(() => existsSync(join(h.folder, "slow.txt")), "the slow step"); const agent = fakes.starts().findLast((s) => s.cwd === h.folder && s.vendor === "claude")!; h.process.kill("SIGKILL"); await h.process.exited
    const h2 = await up(h.data, h.folder); await Bun.sleep(50); expect(() => process.kill(agent.pid, 0)).toThrow()
    const d = await new TestClient(h2.url, h2.token).open(), done = await d.until(() => { const r = d.table("run").find(([id]) => id === run)?.[1]; return r?.state === "done" && r }, "the end"); expect(done.steps.map((s: any) => s.state)).toEqual(["done", "done", "done"]); expect(readFileSync(join(h.folder, "marks.txt"), "utf8")).toBe("first\nend\n")
    d.send({ t: "watch", scope: `${run}/slow`, limit: 200 }); await d.until(() => d.scope(`${run}/slow`).some((i) => i.text.includes("The computer restarted while you worked")), "the second turn")
    d.close(); h2.process.kill("SIGTERM"); await h2.process.exited
  }, 25_000)

  test("finds folders and keeps a dropped file where an agent can read it", () => scene(async (c, h) => {
    sh(h.folder, "mkdir -p sub/.git plain .hidden"); expect((await c.op("folders", { in: h.folder })).folders.map((f: any) => [f.name, f.repo])).toEqual([["plain", false], ["sub", true]]); expect(await code(c.op("folders", { in: "/no/such/folder" }))).toBe("missing"); expect((await c.op("folders")).folders.every((f: any) => f.repo)).toBe(true)
    const put = (name: string, body: string, token = h.token) => fetch(`${h.url}/file?name=${encodeURIComponent(name)}`, { method: "POST", body, headers: { authorization: `Bearer ${token}` } })
    const { path } = await (await put("../../.ssh/a shot.png", "pixels")).json() as { path: string }; expect(path.startsWith(join(h.data, "files"))).toBe(true); expect(path.endsWith("/a shot.png")).toBe(true); expect(readFileSync(path, "utf8")).toBe("pixels"); expect(statSync(path).mode & 0o77).toBe(0)
    expect((await put("..", "x")).status).toBe(200); expect((await put("a", "")).status).toBe(400); expect((await put("a", "x", "wrong")).status).toBe(401); expect((await put("a", "x", readFileSync(join(h.data, "mcp-token"), "utf8"))).status).toBe(401)
  }), 25_000)
  test("shuts the door on strangers", () => scene(async (c, h) => {
    const bad = await new TestClient(h.url, "wrong").open(); expect(bad.closed).toMatchObject({ code: 4401 }); const rude = new TestClient(h.url, h.token); await rude.open(); rude.ws.send("{}"); await rude.until(() => rude.closed, "the close"); expect(rude.closed!.code).toBe(4400)
    const get = (headers: Record<string, string>, path = "/health") => fetch(h.url + path, { headers }).then((r) => r.status); expect(await get({})).toBe(200); expect(await get({ host: "evil.example" })).toBe(421); expect(await get({ origin: "https://evil.example" })).toBe(403); expect(await get({}, "/%2e%2e/%2e%2e/package.json")).toBe(404)
    for (const f of ["token", "mcp-token", "host.db", "host.json"]) expect([f, (statSync(join(h.data, f)).mode & 0o77)]).toEqual([f, 0]); expect(statSync(h.data).mode & 0o77).toBe(0)
    expect(await code(c.op("open", { kind: "file", path: "../../etc/passwd" }))).toBe("denied"); expect(await code(c.op("nope"))).toBe("unknown"); expect(await code(c.op("space.open", { folder: "~" }))).toBe("args")
    const second = Bun.spawn([...program, "--data", h.data], { stdout: "pipe" }); expect(JSON.parse(await new Response(second.stdout).text())).toMatchObject({ already: true, url: h.url }); expect(sh(h.folder, "git status --porcelain")).toBe("")
  }), 25_000)
})
