/** A host's parts with fake agents, a real store, a real engine and a real repository. */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gemini } from "../src/agents/acp.ts"
import { claude } from "../src/agents/claude.ts"
import { codex } from "../src/agents/codex.ts"
import { Asks } from "../src/asks.ts"
import { type Engine, openEngine } from "../src/engine.ts"
import { Meter } from "../src/meter.ts"
import { Router } from "../src/router.ts"
import { type Job, Runs, type RunsOptions } from "../src/runs.ts"
import { Store } from "../src/store.ts"
import type { AgentRow, Args, Ask, Run } from "../src/wire.ts"
import { isOver } from "../src/wire.ts"

let seen: Promise<[string, AgentRow][]> | undefined
async function look(): Promise<[string, AgentRow][]> {
  const store = new Store(":memory:"), router = new Router(store, [claude, codex, gemini])
  await router.detect(); router.close()
  return store.all("agent")
}
export const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), name)))
export const sh = (cwd: string, command: string) => { const p = Bun.spawnSync(["sh", "-ec", command], { cwd }); if (p.exitCode !== 0) throw new Error(p.stderr.toString() + p.stdout.toString()); return p.stdout.toString().trim() }
export function project(files: Record<string, string> = { "a.txt": "1\n2\n3\n4\n5\n6\n7\n8\n", "b.txt": "b\n" }): string {
  const d = temp("project-")
  sh(d, "git init -q -b main; git config user.email t@t; git config user.name t")
  for (const [f, s] of Object.entries(files)) Bun.spawnSync(["sh", "-c", `mkdir -p "$(dirname "$1")" && cat > "$1"`, "sh", join(d, f)], { stdin: Buffer.from(s) })
  sh(d, "git add -A; git commit -qm one")
  return d
}
export type Rig = { store: Store; asks: Asks; router: Router; runs: Runs; meter: Meter; folder: string; data: string; space: string; ended: string[]; warnings: string[]; over(run: string, ms?: number): Promise<Run>; answer(ask: string, choice: string): void; question(ms?: number): Promise<[string, Ask]>; read(file: string): string; notes(scope: string): string[]; start(...steps: Job[]): string; until<T>(f: () => T | undefined | false, ms?: number): Promise<T>; close(): Promise<void> }

export const agent = (id: string, brief: string, more: Partial<Job> = {}): Job => ({ id, title: id, kind: "agent", brief, ...more })
export const states = (run: { steps: { id: string; state: string }[] }) => Object.fromEntries(run.steps.map((s) => [s.id, s.state]))
/** A test with a rig of its own, so that tests can run at the same time. */
export const withRig = (work: (r: Rig) => Promise<void>, more: Parameters<typeof rig>[0] = {}) => async () => { const r = await rig(more); try { await work(r) } finally { await r.close() } }
export async function rig(more: Partial<RunsOptions> & { folder?: string; data?: string } = {}): Promise<Rig> {
  // Without the fakes this would find the real agents of this computer, and a test would spend real money.
  if (process.env.FAKE_AGENTS === undefined) throw new Error("Call installFakes() before the first rig.")
  const { folder = project(), data = temp("host-"), ...options } = more
  const store = new Store(join(data, "host.db")), asks = new Asks(store), meter = new Meter(store), router = new Router(store, [claude, codex, gemini]), ended: string[] = [], warnings: string[] = []
  // Every rig starts from one look at the fake agents. Looking is tested with the adapters.
  const known = await (seen ??= look())
  store.change((tx) => { for (const [id, row] of known) if (store.get("agent", id)?.state === "checking") tx.put("agent", id, row) })
  let engine: Promise<Engine> | undefined
  const runs: Runs = new Runs({
    store, router, asks, meter, data, door: () => undefined, ended: (r) => ended.push(r), perform: async (op, args: Args) => { if (op === "boom") throw new Error("boom"); return { op, args } },
    engine: () => engine ??= openEngine(join(data, "engine"), (r, s, signal) => runs.enter(r, s, signal), (w) => warnings.push(w)), ...options
  })
  const space = store.all("space")[0]?.[0] ?? "s_1"
  if (!store.get("space", space)) store.change((tx) => tx.put("space", space, { name: "p", folder, branch: "main", at: 1 }))
  const until = async <T>(f: () => T | undefined | false, ms = 10_000): Promise<T> => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) { const x = f(); if (x !== undefined && x !== false) return x }
    throw new Error(`waited ${ms} ms: ${JSON.stringify(store.all("run").map(([, r]) => r.steps.map((s) => [s.id, s.state, s.note])))} ${warnings.join("\n")}`)
  }
  return {
    store, asks, router, runs, meter, folder, data, space, ended, warnings, until,
    over: (id, ms) => until(() => { const r = store.get("run", id)!; return isOver(r.state) && ended.includes(id) && r }, ms),
    read: (f) => readFileSync(join(folder, f), "utf8"), start: (...steps) => runs.start({ space, title: "T", steps }),
    notes: (scope) => store.page(scope).items.filter((i) => i[2].kind === "note").map((i) => i[3]),
    answer: (id, choice) => { const a = store.get("ask", id)!; if (a.state === "open") store.change((tx) => tx.edit("ask", id, { seen: 1 })); asks.answer(id, choice, a.subject) },
    question: (ms) => until(() => store.all("ask").find(([, a]) => a.state === "open"), ms),
    close: async () => { const over = runs.close(); router.close(); await (await engine)?.close(); await over; store.close(); if (!more.data) rmSync(data, { recursive: true, force: true }); if (!more.folder) rmSync(folder, { recursive: true, force: true }) }
  }
}
