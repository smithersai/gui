import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { Times, Watch } from "../src/watch.ts"
import { type Fakes, installFakes } from "./fake/install.ts"
import { agent, withRig } from "./rig.ts"

let fakes: Fakes
beforeAll(() => { fakes = installFakes() }); afterAll(() => fakes.remove())

test("times are at most 19 % too high and never too low", () => {
  let x = 7
  const all = Array.from({ length: 5000 }, () => { x = (x * 48271) % 2147483647; return 0.02 * Math.exp((x / 2147483647) * 12) }), t = new Times()
  for (const ms of all) t.add(ms)
  all.sort((a, b) => a - b)
  for (const part of [0.01, 0.5, 0.9, 0.99, 1]) { const real = all[Math.ceil(all.length * part) - 1]!, got = t.at(part); expect(got).toBeGreaterThanOrEqual(real * 0.99); expect(got).toBeLessThanOrEqual(real * 1.2) }
  expect(new Times().at(0.5)).toBe(0); t.add(-5); t.add(Infinity); t.add(1e12, false); expect([t.count, t.failed]).toEqual([5003, 1])
})
test("a trace puts turns, tools and questions of a run on one clock", withRig(async (r) => {
  const w = new Watch({ store: r.store, meter: r.meter, file: join(r.data, "host.db"), version: "t", clients: () => 1 })
  const id = r.start(agent("a", "@write a.txt A\n@run sleep 0.05\n@say done"), { id: "q", title: "Ship?", kind: "ask", needs: ["a"] }, { id: "bad", title: "Check", kind: "command", command: "exit 4", needs: ["q"] })
  const [ask] = await r.question(); expect((w.report(1) as any).waiting).toMatchObject([{ ask, title: "Ship?", run: id }]); expect((w.report(1) as any).now).toMatchObject([{ run: id, done: 1, steps: 3 }]); await Bun.sleep(30); r.answer(ask, "yes"); const run = await r.over(id)
  const t = w.trace(id, run) as any, [a, q, bad] = t.steps
  expect(a.turns.length).toBe(1); expect(a.turns[0]).toMatchObject({ agent: run.steps[0]!.agent }); expect(a.tools.length).toBeGreaterThan(0)
  for (const s of t.steps) { expect(s.from).toBeGreaterThanOrEqual(0); expect(s.to).toBeGreaterThanOrEqual(s.from); expect(s.to).toBeLessThanOrEqual(t.ms); for (const x of [...s.turns, ...s.tools, ...s.asks]) { expect(x.to).toBeGreaterThanOrEqual(x.from); expect(x.from).toBeGreaterThanOrEqual(s.from - 5) } }
  expect(q.asks[0]).toMatchObject({ title: "Ship?", answer: "yes" }); expect(q.asks[0].to - q.asks[0].from).toBeGreaterThanOrEqual(25); expect(q.from).toBeGreaterThanOrEqual(a.to); expect(bad).toMatchObject({ state: "failed", note: "It ended with code 4." })
  const all = w.report(1) as any; expect(all.runs).toMatchObject({ done: 0, failed: 1 }); expect(all.failures).toMatchObject([{ run: id, step: "Check", why: "It ended with code 4." }]); expect(all.turns.length).toBeGreaterThan(0); expect(all.host.memory).toBeGreaterThan(1e6); expect(all.now).toEqual([]); w.close()
}))
