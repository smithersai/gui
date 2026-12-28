import { expect, test } from "bun:test"
import { type Engine, onDemand } from "../src/engine.ts"

/** Counts how often an engine opens and how many are open. The real one is tested with the runs. */
function counted(work: (run: string) => Promise<void> = async () => {}) {
  const c = { opened: 0, open: 0, most: 0, ran: [] as string[] }
  const open = async (): Promise<Engine> => {
    await Bun.sleep(1); c.opened++; c.open++; c.most = Math.max(c.most, c.open)
    return { run: async (r) => { c.ran.push(r); await work(r) }, stop: async () => {}, close: async () => { await Bun.sleep(2); c.open-- } }
  }
  return { c, open }
}
const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return "" } catch (e) { return (e as Error).message } }

test("the engine closes when no run is left and opens for the next one", async () => {
  const { c, open } = counted(), e = onDemand(open, 5)
  await Promise.all([e.run("a", []), e.run("b", [])]); expect([c.opened, c.open]).toEqual([1, 1]); await Bun.sleep(20); expect(c.open).toBe(0)
  await e.run("c", []); expect([c.opened, c.most]).toEqual([2, 1]); await e.close(); expect(c.open).toBe(0); expect(c.ran).toEqual(["a", "b", "c"])
})
test("a long run keeps it open", async () => {
  let end = () => {}
  const { c, open } = counted((r) => r === "long" ? new Promise<void>((ok) => { end = ok }) : Promise.resolve()), e = onDemand(open, 1), long = e.run("long", [])
  await e.run("short", []); await Bun.sleep(15); expect(c.open).toBe(1); end(); await long; await Bun.sleep(15); expect(c.open).toBe(0)
})
test("a run that starts while it closes waits, so two are never open", async () => {
  const { c, open } = counted(), e = onDemand(open, 0)
  for (let i = 0; i < 30; i++) { await e.run(String(i), []); if (i % 3 !== 0) await Bun.sleep(i % 3) }
  expect(c.most).toBe(1); expect(c.ran.length).toBe(30); await e.close()
})
test("one that could not open is tried again, and a run that fails says so", async () => {
  let bad = true
  const { c, open } = counted(async (r) => { if (r === "x") throw new Error("broken run") }), e = onDemand(async () => { if (bad) throw new Error("disk full"); return open() }, 1)
  expect(await code(e.run("a", []))).toBe("disk full"); bad = false; await e.run("a", []); expect(await code(e.run("x", []))).toBe("broken run"); await e.run("b", []); expect(c.ran).toEqual(["a", "x", "b"]); await e.close()
})
