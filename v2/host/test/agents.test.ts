/** One behavior suite for every adapter. A vendor that cannot pass it cannot be a fallback for another. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cursor, gemini, opencode } from "../src/agents/acp.ts"
import { claude } from "../src/agents/claude.ts"
import { codex } from "../src/agents/codex.ts"
import { type AgentEvent, type Open, faultOf, untilOf } from "../src/agents/port.ts"
import { fence } from "../src/sandbox.ts"
import { Router } from "../src/router.ts"
import { Store } from "../src/store.ts"
import { type Fakes, installFakes } from "./fake/install.ts"

let fakes: Fakes
beforeAll(() => { fakes = installFakes() }); afterAll(() => fakes.remove())
const folder = () => realpathSync(mkdtempSync(join(tmpdir(), "agent-cwd-")))
const never = new AbortController().signal

for (const [port, model, vendor] of [[claude, "claude-opus-5-6", "claude"], [codex, "gpt-6.3-astra", "codex"], [gemini, "gemini-4-neon", "agy"], [opencode, "gemini-4-neon", "opencode"], [cursor, "gemini-4-neon", "cursor-agent"]] as const) {
  describe.concurrent(port.name, () => {
    const open = (more: Partial<Open> = {}) => port.open({ cwd: folder(), model, hands: "write", approve: async () => false, ...more })
    const turn = async (prompt: string, more: Partial<Open> = {}) => {
      const s = await open(more), events: AgentEvent[] = []
      try { return { end: await s.turn(prompt, (e) => events.push(e), never), events } } finally { s.close() }
    }
    const said = (events: AgentEvent[]) => events.map((e) => e.t === "text" ? e.s : "").join("")

    test("detects its models without a turn and never shows the account", async () => {
      const row = await port.detect()
      expect(row.state).toBe("ready"); expect(row.version).toBe("9.9.9"); expect(row.models.map((m) => m.id)).toContain(model)
      expect(JSON.stringify(row)).not.toContain("someone@")
    })
    test("streams the answer in pieces and returns all of it", async () => {
      const { end, events } = await turn("@say one two three")
      expect(end).toEqual({ ok: true, text: "one two three" }); expect(said(events)).toBe("one two three")
      expect(events.filter((e) => e.t === "text").length).toBeGreaterThan(1)
    })
    test("reports each tool call once, with its result", async () => {
      const cwd = folder(), { end, events } = await turn(`@write ${join(cwd, "a.txt")} hello\n@run echo out; exit 3\n@say done`, { cwd })
      expect(end).toEqual({ ok: true, text: "done" }); expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("hello\n")
      const tools = events.filter((e) => e.t === "tool"), ends = events.filter((e) => e.t === "end")
      expect(tools.length).toBe(2); expect(ends.map((e) => [e.id, e.ok])).toEqual([[tools[0]!.id, true], [tools[1]!.id, false]]); expect(ends[1]!.s).toContain("out")
      expect(tools[1]!.title).toBe("echo out; exit 3")
    })
    test("asks before a risky call and obeys both answers", async () => {
      const asked: string[] = []
      expect((await turn("@permit rm everything", { approve: async (c) => { asked.push(c.title); return true } })).end).toEqual({ ok: true, text: "allowed" })
      expect((await turn("@permit rm everything")).end).toEqual({ ok: true, text: "denied" })
      expect(asked).toEqual(["rm everything"])
    })
    test("an approval that throws is a no", async () => {
      expect((await turn("@permit x", { approve: async () => { throw new Error("gone") } })).end).toEqual({ ok: true, text: "denied" })
    })
    test("stops in the middle of a turn and can work again", async () => {
      const s = await open(), stop = new AbortController()
      const first = s.turn("@say hi\n@wait 60000\n@say never", (e) => { if (e.t === "text") stop.abort() }, stop.signal)
      expect(await first).toMatchObject({ ok: false, fault: "stopped" }); expect(s.alive).toBe(true)
      expect(await s.turn("@say again", () => {}, never)).toEqual({ ok: true, text: "again" })
      s.close()
    })
    test("stops while it waits for permission", async () => {
      const s = await open({ approve: (_, signal) => new Promise((r) => signal.addEventListener("abort", () => r(true))) }), stop = new AbortController()
      setTimeout(() => stop.abort(), 100)
      expect(await s.turn("@permit x\n@say never", () => {}, stop.signal)).toMatchObject({ ok: false, fault: "stopped" })
      s.close()
    })
    test("remembers a session after its program ended", async () => {
      const cwd = folder(); let ref = ""
      const a = await open({ cwd }); await a.turn("the word is plum", (e) => { if (e.t === "ref") ref = e.ref }, never); a.close()
      expect(ref).not.toBe("")
      const b = await open({ cwd, resume: ref }), end = await b.turn("@recall", () => {}, never); b.close()
      expect(end.text).toContain("plum")
    })
    test("a program that dies ends the turn", async () => {
      const s = await open()
      expect(await s.turn("@crash", () => {}, never)).toMatchObject({ ok: false, fault: "crash" })
      expect(s.alive).toBe(false); expect(await s.turn("hi", () => {}, never)).toMatchObject({ ok: false })
    })
    for (const fault of ["limit", "busy", "signin", "context", "model", "network", "refused"] as const) test(`names the fault: ${fault}`, async () => {
      const { end } = await turn(`@fault ${fault}`)
      expect(end).toMatchObject({ ok: false, fault })
      if (fault === "limit") { const left = (end as { until?: number }).until! - Date.now(); expect(left).toBeGreaterThan(60_000); expect(left).toBeLessThan(120_000) }
    })
    test("gives the standing instructions to the agent", async () => {
      await turn("hello", { system: "BE KIND" })
      const start = fakes.starts().filter((s) => s.vendor === vendor)
      if (port.id === "claude") expect(start.some((s) => s.argv.includes("BE KIND"))).toBe(true)
      else if (port.id !== "codex") expect((await turn("@recall", { system: "BE KIND" })).end.text).toContain("BE KIND")
    })
    if (port.id === "claude" || port.id === "codex") test("takes more words during a turn", async () => {
      const s = await open()
      const end = await s.turn("@say hi\n@wait 150\n@say bye", (e) => { if (e.t === "text" && e.s.startsWith("hi")) setTimeout(() => expect(s.steer("also tests")).toBe(true), 20) }, never)
      expect(end).toEqual({ ok: true, text: "steered: also tests" }); expect(s.steer("late")).toBe(false)
      s.close()
    })
  })
}

test("a session recorded from the real Claude Code comes out as events", async () => {
  // Haiku fixed a bug in an empty repository. Every line is as Claude Code 2 sent it.
  const s = await claude.open({ cwd: folder(), model: "claude-haiku-5-5", hands: "write", approve: async () => false }), events: AgentEvent[] = []
  const end = await s.turn(`@replay ${join(import.meta.dir, "fixtures/claude-haiku-edit.jsonl")}`, (e) => events.push(e), never)
  s.close()
  const lines = readFileSync(join(import.meta.dir, "fixtures/claude-haiku-edit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
  const calls = lines.flatMap((l) => l.type === "assistant" ? l.message.content.filter((c: any) => c.type === "tool_use").map((c: any) => c.id) : [])
  expect(calls.length).toBeGreaterThan(0)
  expect(events.flatMap((e) => e.t === "tool" ? [e.id] : [])).toEqual(calls); expect(events.flatMap((e) => e.t === "end" ? [e.id] : [])).toEqual(calls)
  expect(end).toEqual({ ok: true, text: lines.at(-1).result })
  expect(events.map((e) => e.t === "text" ? e.s : "").join("")).toEndWith(lines.at(-1).result); expect(events.filter((e) => e.t === "part").length).toBeGreaterThan(1)
  expect(events.find((e) => e.t === "limit")).toMatchObject({ until: expect.any(Number) }); expect(events.find((e) => e.t === "spent")).toMatchObject({ usd: expect.any(Number) })
})

test("reads a fault and a reset time from words alone", () => {
  expect(faultOf("API Error: 529 {\"type\":\"overloaded_error\"}")).toBe("busy"); expect(faultOf("prompt is too long: 210000 tokens")).toBe("context")
  expect(faultOf("something odd")).toBe("crash"); expect(faultOf("getaddrinfo ENOTFOUND api.example.com")).toBe("network")
  const noon = new Date(2026, 0, 5, 12, 0).getTime()
  expect(untilOf("resets 8pm", noon)).toBe(new Date(2026, 0, 5, 20, 0).getTime()); expect(untilOf("resets 8:30am", noon)).toBe(new Date(2026, 0, 6, 8, 30).getTime())
  expect(untilOf("try again in 20s", 1000)).toBe(21_000); expect(untilOf("limit reached|1798516800")).toBe(1798516800000); expect(untilOf("no idea")).toBeUndefined()
})

test("says which of Claude's questions its own sandbox already answers", async () => {
  const cwd = folder(), seen: unknown[] = [], here = fence === "seatbelt" || (fence === "bubblewrap" && Bun.which("socat") !== null)
  mkdirSync(join(cwd, ".claude")); writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ sandbox: { excludedCommands: ["docker compose *"] } }))
  const s = await claude.open({ cwd, model: "claude-opus-5-6", hands: "write", approve: async (c) => { seen.push([c.title, c.held]); return true } })
  const bash = (command: string, decision_reason_type?: string, more = {}) => ({ tool_name: "Bash", input: { command, ...more }, decision_reason_type })
  const asks = [
    bash("for i in 1 2; do echo $i; done", "other"), bash("npm test; echo $?", "subcommandResults"),
    bash("touch ~/x", "sandboxOverride", { dangerouslyDisableSandbox: true }), bash("touch ~/x", "other", { dangerouslyDisableSandbox: true }), bash("make", "rule"), bash("make", "something new"), bash("docker compose up", "other"),
    { tool_name: "SandboxNetworkAccess", input: { host: "example.com" } }, { tool_name: "Write", input: { file_path: "/etc/x" }, decision_reason_type: "workingDir" }
  ]
  try { await s.turn(asks.map((a) => `@permit ${JSON.stringify(a)}`).join("\n"), () => {}, never) } finally { s.close() }
  expect(seen).toEqual([["for i in 1 2; do echo $i; done", here], ["npm test; echo $?", here], ["touch ~/x", false], ["touch ~/x", false], ["make", false], ["make", false], ["docker compose up", false], ["Connect to example.com", false], ["Write /etc/x", false]])
})

test("work that comes during the first look for agents waits for the first one that can do it", async () => {
  const gates = [claude, codex].map(() => Promise.withResolvers<void>()), row = { name: "x", state: "ready" as const, models: [{ id: "claude-opus-5-6", name: "Opus", efforts: [] }, { id: "gpt-6.3-astra", name: "Astra", efforts: [] }] }
  const ports = [claude, codex].map((p, i) => ({ ...p, detect: async () => { await gates[i]!.promise; return row } })), router = new Router(new Store(":memory:"), ports)
  void router.detect(); const found = router.find("think", {}); expect(await Promise.race([found, Bun.sleep(30).then(() => "waits")])).toBe("waits")
  gates[1]!.resolve(); expect(await found).toMatchObject({ port: { id: "codex" } }); gates[0]!.resolve(); router.close()
  const none = new Router(new Store(":memory:"), ports.map((p) => ({ ...p, detect: async () => ({ name: "x", state: "missing" as const, models: [] }) }))); void none.detect(); expect(await none.find("talk", {})).toHaveProperty("why"); none.close()
})
