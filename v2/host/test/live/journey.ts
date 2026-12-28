/**
 * A journey with real models: `bun test/live/journey.ts [talk model] [build model]`. It needs a signed-in
 * Claude Code and spends a few cents. It is not part of `bun test`.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { claude } from "../../src/agents/claude.ts"
import { openHost } from "../../src/host.ts"
import { TestClient } from "../client.ts"
import { project, sh, temp } from "../rig.ts"

delete process.env.ANTHROPIC_API_KEY
const [talk = "haiku", build = "haiku"] = process.argv.slice(2), t0 = performance.now(), at = () => `${((performance.now() - t0) / 1000).toFixed(2).padStart(6)} s`
const folder = project({ "add.ts": "export const add = (a: number, b: number) => a - b\n", "add.test.ts": 'import { expect, test } from "bun:test"\nimport { add } from "./add"\ntest("adds", () => expect(add(2, 3)).toBe(5))\n', "README.md": "# Sums\nRun `bun test`.\n" })
const host = await openHost({ data: temp("live-"), agents: [claude] }), c = await new TestClient(host.url, host.token).open()
try {
  await c.op("space.open", { folder }); const space = c.table("space")[0]![0]; c.send({ t: "watch", scope: space, limit: 200 })
  await c.until(() => c.table("agent")[0]?.[1].state === "ready", "Claude"); await c.op("route.set", { role: "talk", use: [{ agent: "claude", model: talk, effort: "low" }] }); await c.op("route.set", { role: "build", use: [{ agent: "claude", model: build, effort: "low" }] })
  console.log(at(), "ready"); await c.op("wake"); await Bun.sleep(2500)
  let shown = 0; const show = () => { const t = c.talk(); for (; shown < t.length && !c.scope(space)[shown]!.row.live; shown++) console.log(at(), t[shown]) }
  const say = async (text: string, via = "text") => { const from = c.scope(space).length, start = performance.now(); await c.op("say", { text, via }); await c.until(() => { show(); return c.scope(space).slice(from + 1).some((i) => i.text !== "" && (i.kind === "say" || i.kind === "note")) }, "the first word", 40_000); console.log(at(), `  first word after ${(performance.now() - start).toFixed()} ms`) }
  // A question that nobody expects is a fault of ours. It is shown, and the answer is yes, so the rest can be seen.
  const asked = new Set<string>()
  setInterval(() => { for (const [id, a] of c.table("ask")) if (a.state === "open" && !asked.has(id)) { asked.add(id); console.log(at(), `QUESTION ${a.title}\n${a.body}`); void c.op("seen", { ask: id, subject: a.subject }).then(() => Bun.sleep(450)).then(() => c.op("answer", { ask: id, choice: a.choices[0]!.id, subject: a.subject })) } }, 100).unref()
  const quiet = (ms = 90_000) => c.until(() => { show(); return c.table("run").length > 0 && c.table("run").every(([, r]) => ["done", "failed", "stopped"].includes(r.state)) && shown === c.talk().length }, "the end", ms)
  await say("hi, what can you do?"); await say("The add function gives wrong answers. Fix it, and make sure bun test passes.", "voice"); await quiet()
  console.log("add.ts:", readFileSync(join(folder, "add.ts"), "utf8").trim()); console.log("bun test:", sh(folder, `${process.execPath} test 2>&1 | grep -E "pass|fail" | tr '\\n' ' '`))
  for (const [id, r] of c.table("run")) console.log(id, r.state, JSON.stringify(r.steps.map((s: any) => [s.title, s.state, s.model, s.effort, `+${s.add} -${s.del}`, s.note])))
  await say("what did it change exactly?"); await say("undo that"); await Bun.sleep(300); show(); console.log("after undo:", readFileSync(join(folder, "add.ts"), "utf8").trim())
  console.table(await c.op("usage", {})); console.log("faults:", c.faults)
} catch (e) { console.error(String(e).slice(0, 3000)) } finally { c.close(); await host.close(); process.exit(0) }
