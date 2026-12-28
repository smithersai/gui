// The real host with fake agents, and this core through the wrapper of the browser app. The simulated
// host in host.zig is a model, and this shows whether the model is right. It needs no login.
// Run `zig build wasm && bun test/live.ts`.
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { installFakes } from "../../host/test/fake/install.ts"
import { project, temp } from "../../host/test/rig.ts"
import { Core } from "../../ui/src/core.ts"
const fakes = installFakes(), data = temp("core-live-"), folder = project(), here = import.meta.dir
const host = Bun.spawn([process.execPath, join(here, "../../host/src/main.ts"), "--data", data, "--open", folder, "--tied"], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env })
const reader = host.stdout.getReader(); let line = ""
while (!line.includes("\n")) { const r = await reader.read(); if (r.done) throw new Error("the host ended"); line += Buffer.from(r.value).toString() }
const { url } = JSON.parse(line), token = readFileSync(join(data, "token"), "utf8")
const bytes = readFileSync(join(here, "../zig-out/lib/smithers_core.wasm"))
let faults = 0, closes: string[] = []
class Client {
  ws!: WebSocket; core!: Core; frames = 0
  static async make() { const c = new Client(); c.core = await (Core as any).load(bytes, crypto.getRandomValues(new Uint8Array(16))); await c.open(); return c }
  flush() { for (let f = this.core.next(); f !== undefined; f = this.core.next()) this.ws.send(f) }
  async open() {
    const ws = this.ws = new WebSocket(`${url.replace("http", "ws")}/ws`)
    await new Promise<void>((ok) => { ws.onopen = () => ok() })
    ws.onmessage = (m) => { if (typeof m.data !== "string" || ws !== this.ws) return; this.frames++; try { this.core.ingest(m.data) } catch (e) { faults++; console.log("REFUSED", String(e), m.data.slice(0, 300)) } this.flush() }
    ws.onclose = (e) => { if (ws === this.ws) closes.push(`${e.code} ${e.reason}`) }
    this.core.opened(token); this.flush()
  }
  async cut(ms = 0) { const old = this.ws; this.ws = undefined as any; old.close(); this.core.closed(Date.now(), 1); await Bun.sleep(ms); await this.open() }
}
const until = async <T>(what: string, f: () => T | undefined | false | null): Promise<T> => { for (const end = Date.now() + 12_000; Date.now() < end; await Bun.sleep(5)) { const x = f(); if (x) return x } throw new Error("waited for " + what) }
const draw = (t: any) => Array.from({ length: t.count }, (_, i) => { const r = t.row(i)!; return `${r.kind}/${r.flags & 63}:${t.text(r)}` })
const ok = (name: string, x: boolean) => { console.log(x ? "ok  " : "FAIL", name); if (!x) process.exitCode = 1 }
try {
  const c = await Client.make()
  await until("agents", () => c.core.table("agent" as any).filter(([, a]) => a.state === "ready").length === 5)
  const space = c.core.table("space" as any)[0]![0], talk = c.core.timeline(space); c.flush()
  const op = c.core.say(talk.handle, `@op delegate {"title":"Add c","task":"@write c.txt hello\\n@say I added **c.txt**."}\n@say I started it.`, "text")
  ok("a message is drawn before the host answers", talk.count === 1 && (talk.row(0)!.flags & 2) === 2); c.flush()
  await until("the done frame", () => c.core.result(op)); await until("the run", () => c.core.table("run" as any).length === 1); await until("the report", () => draw(talk).some((x) => !x.startsWith("1/") && x.includes("I added")))
  ok("the host's row took its place", draw(talk).filter((x) => x.startsWith("1/")).length === 1 && (talk.row(0)!.flags & 2) === 0)
  const run = c.core.table("run" as any)[0]![0]; await until("the run's end", () => c.core.table("run" as any)[0]![1].state === "done")
  const log = c.core.timeline(`${run}/work`); c.flush(); await until("the log", () => log.count > 0)
  // Words to an agent that has ended, with a cut before the answer: both rows with one cid come in pages.
  const again = c.core.say(log.handle, "@say Going on.", "text"); c.flush(); await c.cut(300)
  await until("the second answer", () => c.core.result(again)); await until("the second run", () => c.core.table("run" as any).length === 2 && c.core.table("run" as any).every(([, r]) => r.state === "done"))
  const failed = c.core.say(c.core.timeline("s_none").handle, "nobody hears this", "text"); c.flush()
  ok("a refused message fails and keeps its words", (await until("the refusal", () => c.core.result(failed))).ok === false && draw(c.core.timeline("s_none"))[0] === "1/28:nobody hears this")
  // Messages and cuts mixed.
  const many: number[] = []
  for (let i = 0; i < 12; i++) { many.push(c.core.say(talk.handle, `@say answer ${i}`, "text")); c.flush(); if (i % 3 === 2) await c.cut(i * 4); else await Bun.sleep(15) }
  await until("every answer", () => many.every((o) => c.core.result(o)?.ok)); await until("quiet", () => draw(talk).filter((x) => x.includes("answer 11")).length >= 1 && !draw(talk).some((x) => /^\d+\/(\d+)/.exec(x) && (Number(/\/(\d+)/.exec(x)![1]) & 3)))
  await Bun.sleep(500)
  const fresh = await Client.make(), t2 = fresh.core.timeline(space), l2 = fresh.core.timeline(`${run}/work`); fresh.flush()
  await until("the fresh client", () => t2.count > 0 && l2.count > 0); await Bun.sleep(300)
  ok(`after 5 cuts the conversation equals a fresh client (${talk.count} rows)`, JSON.stringify(draw(talk)) === JSON.stringify(draw(t2)))
  ok(`so does the log (${log.count} rows)`, JSON.stringify(draw(log)) === JSON.stringify(draw(l2)))
  for (const table of ["space", "run", "view", "ask", "agent", "route", "plugin"]) ok(`table ${table} (${c.core.table(table as any).length})`, JSON.stringify(c.core.table(table as any)) === JSON.stringify(fresh.core.table(table as any)))
  // The host closes a socket at the 65th scope, so the core stops at 64.
  const handles = Array.from({ length: 70 }, (_, i) => c.core.timeline(`x_${i}`).handle); c.flush(); await Bun.sleep(300)
  ok("the core stops at 64 scopes and the socket stays open", handles.filter((h) => h === 0).length === 70 - 61 && c.ws.readyState === 1)
  ok(`no frame was refused, no socket closed by the host (${c.frames} frames)`, faults === 0 && closes.length === 0)
  if (closes.length) console.log(closes)
} catch (e) { console.log("FAIL", e); process.exitCode = 1 }
finally { host.kill("SIGTERM"); await host.exited; Bun.spawnSync(["pkill", "-f", `termd.ts ${data}`]); fakes.remove(); process.exit() }
