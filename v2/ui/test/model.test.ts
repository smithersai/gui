/** The browser's whole client against a real host: socket, WebAssembly core and model. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { type Host, openHost } from "../../host/src/host.ts"
import { Ptys } from "../../host/src/pty.ts"
import { type Fakes, installFakes } from "../../host/test/fake/install.ts"
import { project, temp } from "../../host/test/rig.ts"
import { Flag, Kind } from "../src/core.ts"
import { Model, Refused } from "../src/model.ts"
import { testPlatform } from "./platform.ts"

const wasm = readFileSync(join(import.meta.dir, "../../core/zig-out/lib/smithers_core.wasm"))
let fakes: Fakes
beforeAll(() => { fakes = installFakes() }); afterAll(() => fakes.remove())
type Scene = { m: Model; host: Host; folder: string; space: string; until<T>(f: () => T | undefined | false, what: string): Promise<T>; talk(scope?: string): string[]; sockets: WebSocket[] }
const scene = (work: (s: Scene) => Promise<void>) => async () => {
  const folder = project(), host = await openHost({ data: temp("ui-"), terminals: async () => new Ptys(), log: () => {} }), sockets: WebSocket[] = []
  const { space } = await host.ops.perform("space.open", { folder }, { kind: "person", client: "t" }) as { space: string }
  const m = await Model.open({ platform: testPlatform(), wasm, url: `${host.url.replace("http", "ws")}/ws`, token: host.token, socket: (u) => { const w = new WebSocket(u); sockets.push(w); return w } })
  const until = async <T>(f: () => T | undefined | false, what: string): Promise<T> => { for (const end = Date.now() + 9000; Date.now() < end; await Bun.sleep(4)) { const x = f(); if (x !== undefined && x !== false) return x } throw new Error(`waited for ${what}: ${JSON.stringify(talk())}`) }
  const talk = (scope = space): string[] => { const t = m.timeline(scope); return Array.from({ length: t.count }, (_, i) => { const r = t.row(i)!; return `${Object.entries(Kind).find(([, k]) => k === r.kind)?.[0]}: ${t.text(r)}` }) }
  try { await until(() => m.connection === "live" && m.table("agent").filter(([, a]) => a.state === "ready").length === 5, "agents"); await work({ m, host, folder, space, until, talk, sockets }) } finally { m.close(); await host.close() }
}

describe.concurrent("the client", () => {
  test("shows words at once, then the answer and the run", scene(async ({ m, space, until, talk, folder }) => {
    let draws = 0; const stop = m.watch(() => { draws++ })
    const sent = m.say(space, '@op delegate {"title":"Add c","task":"@write c.txt hello\\n@say **Added** `c.txt`."}\n@say I started it.'); expect(talk().length).toBe(1); expect(m.timeline(space).row(0)!.flags & Flag.pending).toBeTruthy(); await sent
    await until(() => m.table("run")[0]?.[1].state === "done" && talk().some((t) => t.startsWith("text: **Added")), "the report"); expect(talk().filter((t) => t.startsWith("you")).length).toBe(1); expect(existsSync(join(folder, "c.txt"))).toBe(true)
    const t = m.timeline(space), i = Array.from({ length: t.count }, (_, n) => n).find((n) => t.text(t.row(n)!).startsWith("**Added"))!, row = t.row(i)!; expect(t.spans(row).map((s) => [s.text, s.style])).toEqual([["Added", 1], [" ", 0], ["c.txt", 4], [".", 0]]); expect(t.item(row).meta.by).toBe("claude"); expect(row.flags & Flag.pending).toBe(0)
    const run = m.table("run")[0]!; expect(m.table("run")[0]).toBe(run); expect(draws).toBeGreaterThan(2); stop(); expect(await m.op("diff", { run: run[0] })).toMatchObject({ files: [{ path: "c.txt", add: 1 }] })
  }))
  test("a cut socket loses nothing", scene(async ({ m, space, until, talk, sockets }) => {
    await m.op("check", { command: "for i in 1 2 3 4 5 6 7 8; do echo line $i; sleep 0.05; done" }); const run = await until(() => m.table("run")[0]?.[0], "the run"), scope = `${run}/command`; m.timeline(scope); await until(() => talk(scope).length > 0, "the log"); sockets.at(-1)!.close(); await until(() => m.connection !== "live", "the cut")
    const later = m.say(space, "@say after the cut"); await until(() => sockets.length > 1 && m.connection === "live", "the new socket"); await later; await until(() => talk().includes("text: after the cut"), "the answer"); await until(() => m.get("run", run)!.state === "done", "the end")
    const t = m.timeline(scope), tool = Array.from({ length: t.count }, (_, i) => t.row(i)!).find((r) => r.kind === Kind.tool)!; await until(() => t.text(t.row(t.index(tool.key))!).trim() === Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n"), "every line once"); expect(talk().filter((x) => x === "text: after the cut").length).toBe(1)
  }))
  test("a refusal is a sentence", scene(async ({ m }) => { const e = await m.op("open", { kind: "file", path: "../../etc/passwd" }).then(() => undefined, (e) => e); expect(e).toBeInstanceOf(Refused); expect(e.message).toBe("That file is outside the folder.") }))
  test("a question is seen, then answered", scene(async ({ m, space, until }) => {
    await m.op("plan", { title: "Q", steps: [{ id: "q", title: "Ship it?", question: "v2" }] }); const [id] = await until(() => m.attention(space).asks[0], "the ask"); expect(await m.answer(id, "yes").then(() => "", (e) => e.code)).toBe("soon"); m.seen(id); await until(() => m.get("ask", id)?.seen !== undefined, "seen"); await Bun.sleep(410); await m.answer(id, "yes"); await until(() => m.get("run", m.table("run")[0]![0])?.state === "done", "the end"); expect(m.attention(space).asks).toEqual([])
  }))
  test("a terminal goes on after a cut", scene(async ({ m, until, sockets }) => {
    const { view } = await m.op("open", { kind: "term" }); let screen = "", resets = 0; const stop = m.attach(view, { write: (b) => { screen += new TextDecoder().decode(b) }, reset: () => { resets++; screen = "" } }, 80, 24), type = (s: string) => m.type(view, new TextEncoder().encode(s))
    await until(() => m.get("view", view)?.data.terminal !== undefined, "the shell"); await Bun.sleep(50); type("Y=here; echo one-$((1+1))\r"); await until(() => screen.includes("one-2"), "the echo"); const before = resets; sockets.at(-1)!.close(); await until(() => m.connection !== "live", "the cut"); await until(() => m.connection === "live", "the link"); await Bun.sleep(80); type("echo two-$Y\r"); await until(() => screen.includes("two-here"), "the second echo"); expect(resets).toBe(before); expect(screen.split("one-2").length).toBe(2); stop()
  }))
})
