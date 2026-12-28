/** An agent that a person already uses, connected with one command. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { type Fakes, installFakes } from "./fake/install.ts"
import { project, temp } from "./rig.ts"

let fakes: Fakes
beforeAll(() => { fakes = installFakes() }); afterAll(() => fakes.remove())
const program = process.env.HOST_PROGRAM ? [process.env.HOST_PROGRAM] : [process.execPath, join(import.meta.dir, "../src/main.ts")]

function agent(data: string, folder: string) {
  const p = Bun.spawn([...program, "--mcp", "--data", data], { cwd: folder, stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env }), waiting = new Map<unknown, (m: any) => void>()
  let n = 0
  void (async () => { let rest = ""; for await (const c of p.stdout) { const lines = (rest + Buffer.from(c).toString()).split("\n"); rest = lines.pop()!; for (const l of lines) { const m = JSON.parse(l); waiting.get(m.id)?.(m) } } })()
  const send = (m: object) => { p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`); void p.stdin.flush() }
  const call = (method: string, params: object = {}): Promise<any> => { const id = ++n; return new Promise((ok) => { waiting.set(id, ok); send({ id, method, params }) }) }
  return { p, send, call, tool: async (name: string, args: object = {}) => (await call("tools/call", { name, arguments: args })).result, left: () => n }
}
const pid = (data: string) => JSON.parse(readFileSync(join(data, "host.json"), "utf8")).pid as number
const gone = async (id: number) => { for (let i = 0; i < 400; i++) { try { process.kill(id, 0) } catch { return } await Bun.sleep(20) } throw new Error("still there") }

test("one command starts the host, opens the agent's project and survives a restart of the host", async () => {
  const data = temp("attach-"), folder = project(), a = agent(data, folder)
  try {
    expect((await a.call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } })).result.serverInfo.name).toBe("smithers"); a.send({ method: "notifications/initialized" })
    const names = (await a.call("tools/list")).result.tools.map((t: any) => t.name); expect(names).toContain("delegate"); expect(names).not.toContain("answer"); expect(names).not.toContain("elsewhere_open")
    const { run } = (await a.tool("check", { command: "echo hi > made.txt" })).structuredContent
    for (let i = 0; i < 300 && !existsSync(join(folder, "made.txt")); i++) await Bun.sleep(20)
    expect(readFileSync(join(folder, "made.txt"), "utf8")).toBe("hi\n"); expect(typeof run).toBe("string")
    // Someone restarts the host. The agent does not see it.
    const first = pid(data); process.kill(first); await gone(first); expect((await a.tool("runs", { all: true })).content[0].text).toContain(run); expect(pid(data)).not.toBe(first)
    const [x, y] = await Promise.all([a.tool("runs"), a.tool("nope")]); expect(x.isError).toBeUndefined(); expect(y).toBeUndefined()
    a.p.stdin.end(); expect(await a.p.exited).toBe(0); expect(() => process.kill(pid(data), 0)).not.toThrow()
  } finally { a.p.kill(); try { process.kill(pid(data)) } catch { /* It ended. */ } await Bun.sleep(300); for (const d of [data, folder]) rmSync(d, { recursive: true, force: true }) }
}, 60_000)
