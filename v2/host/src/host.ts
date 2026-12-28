/** Puts the parts of one host together. Every part that touches the computer comes in from outside. */
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { hostname as computer } from "node:os"
import { join } from "node:path"
import { cursor, gemini, opencode } from "./agents/acp.ts"
import { adopt } from "./agents/child.ts"
import { claude } from "./agents/claude.ts"
import { codex } from "./agents/codex.ts"
import type { AgentPort } from "./agents/port.ts"
import { Asks } from "./asks.ts"
import { Coordinator } from "./coordinator.ts"
import { onDemand, openEngine } from "./engine.ts"
import { Mcp } from "./mcp.ts"
import { attachOp } from "./attach.ts"
import { Elsewhere } from "./elsewhere.ts"
import { Meter } from "./meter.ts"
import { beside } from "./place.ts"
import { Ops } from "./ops.ts"
import { Plugins, type PluginsOptions } from "./plugins.ts"
import type { Backend } from "./pty.ts"
import { Router } from "./router.ts"
import { Runs, type RunsOptions } from "./runs.ts"
import { serve } from "./server.ts"
import { ownMachine } from "./sandbox.ts"
import { Store } from "./store.ts"
import { Termd } from "./termd.ts"
import { Terminals } from "./terminals.ts"
import { type Actor, Refusal } from "./wire.ts"
import { Views } from "./views.ts"
import { Voice } from "./voice.ts"
import { Watch } from "./watch.ts"

export const VERSION = "2.0.0-dev"
export type HostOptions = {
  data: string; port?: number; hostname?: string; names?: string[]; web?: string; cloud?: boolean; name?: string
  /** The host program for other kinds of computers, one folder for each. */
  programs?: string
  agents?: readonly AgentPort[]; terminals?: () => Promise<Backend>; worktree?: RunsOptions["worktree"]; plugins?: Partial<PluginsOptions>; log?: (text: string) => void
}
export type Host = { url: string; token: string; mcpToken: string; store: Store; ops: Ops; runs: Runs; router: Router; coordinator: Coordinator; meter: Meter; plugins: Plugins; /** Milliseconds from the call to an open socket. */ ready: number; close(): Promise<void> }

export class InUse extends Error { constructor(readonly data: string) { super(`Another host already uses ${data}.`) } }

/** Two hosts with one folder would each undo the other's work. The system drops this lock when the process ends in any way. */
function lock(data: string): Database {
  const db = new Database(join(data, "lock.db"), { create: true })
  try { db.run("PRAGMA busy_timeout = 0"); db.run("PRAGMA locking_mode = EXCLUSIVE"); db.run("BEGIN EXCLUSIVE"); return db } catch { db.close(); throw new InUse(data) }
}
/** A secret in a file that only its owner can read. */
function secret(data: string, name: string): string {
  const file = join(data, name)
  if (existsSync(file)) { chmodSync(file, 0o600); const s = readFileSync(file, "utf8").trim(); if (s.length >= 32) return s }
  const made = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
  writeFileSync(`${file}.new`, made, { mode: 0o600 }); renameSync(`${file}.new`, file)
  return made
}

export async function openHost(o: HostOptions): Promise<Host> {
  const at = performance.now(), log = o.log ?? ((t) => console.error(t))
  if (o.cloud) ownMachine()
  mkdirSync(o.data, { recursive: true, mode: 0o700 }); chmodSync(o.data, 0o700)
  const held = lock(o.data), orphans = adopt(join(o.data, "children"))
  if (orphans > 0) log(`ended ${orphans} programs of a host that was killed`)
  const store = new Store(join(o.data, "host.db")), token = secret(o.data, "token"), mcpToken = secret(o.data, "mcp-token")
  const router = new Router(store, o.agents ?? [claude, codex, gemini, opencode, cursor]), asks = new Asks(store), meter = new Meter(store), views = new Views(store)

  // A token names one caller. A caller that is gone takes its token with it when the host ends.
  const callers = new Map<string, Actor>([[mcpToken, { kind: "outside", name: "mcp" }]]), doors = new Map<string, string>()
  let address = ""
  const door = (actor: Actor) => {
    const key = JSON.stringify(actor)
    let t = doors.get(key)
    if (!t) { t = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url"); doors.set(key, t); callers.set(t, actor) }
    return { url: `${address}/mcp`, token: t }
  }

  const engine = onDemand(() => openEngine(join(o.data, "engine"), (r, s, signal) => runs.enter(r, s, signal), (w) => log(`engine: ${w}`)))
  const runs: Runs = new Runs({
    store, router, asks, meter, data: o.data, door,
    worktree: o.worktree ?? ((repo, folder, at) => plugins.worktree(repo, folder, at)), drop: (repo, folder) => plugins.dropWorktree(repo, folder),
    perform: (op, args, actor, signal) => ops.perform(op, args, actor, undefined, signal), ended: (run) => voice.ended(run),
    engine: async () => engine
  })
  const ops: Ops = new Ops({ store, runs, asks, views, router, meter, data: o.data, say: (space, item, words, via) => voice.hear(space, item, words, via), wake: (space) => coordinator.wake(space) })
  const coordinator: Coordinator = new Coordinator({ store, router, runs, asks, meter, ops, door })
  const voice: Voice = new Voice({ store, ops, meter, runs, talk: coordinator, data: o.data, log })
  for (const op of voice.ops()) ops.add(op)
  const terminals = new Terminals(store, o.terminals ?? (() => Termd.connect(o.data)))
  for (const op of terminals.ops()) ops.add(op)
  const elsewhere = new Elsewhere({ data: o.data, version: VERSION, programs: o.programs ?? beside("programs", "../../programs"), log })
  for (const op of [...elsewhere.ops(), attachOp]) ops.add(op)
  const watch = new Watch({ store, meter, file: join(o.data, "host.db"), version: VERSION, clients: () => server.clients() })
  for (const op of watch.ops((id) => { const r = store.get("run", id); if (!r) throw new Refusal("missing", "That run does not exist."); return r })) ops.add(op)
  const plugins: Plugins = new Plugins(ops, { data: o.data, version: VERSION, log, ...o.plugins })
  for (const op of plugins.ops()) ops.add(op)

  const hostname = o.hostname ?? "127.0.0.1"
  const server = serve({
    unit: (name, ms, ok) => watch.op(name, ms, ok),
    store, ops, mcp: new Mcp(ops, VERSION), terminals, voice, token, who: (t) => callers.get(t), port: o.port ?? 0, hostname, names: ["127.0.0.1", "localhost", "[::1]", ...(o.names ?? [])],
    files: join(o.data, "files"), web: o.web ?? beside("web", "../../ui/dist"), version: VERSION, cloud: o.cloud ?? false, name: o.name ?? computer().replace(/\.local$/, "")
  })
  address = `http://127.0.0.1:${server.port}`
  // Apps on this computer find the host here.
  writeFileSync(join(o.data, "host.json"), JSON.stringify({ url: server.url, pid: process.pid, version: VERSION }), { mode: 0o600 })

  // The look for agents begins first, so that work which continues can wait for it.
  void router.detect().catch((e) => log(`agents: ${e}`))
  runs.resume(); coordinator.resume()
  void plugins.load().catch((e) => log(`plugins: ${e}`))
  const ready = performance.now() - at

  let closing: Promise<void> | undefined
  return {
    url: server.url, token, mcpToken, store, ops, runs, router, coordinator, meter, plugins, ready,
    close: () => closing ??= (async () => {
      watch.close(); elsewhere.close(); voice.close(); coordinator.close(); const over = runs.close()
      await server.stop(); await engine.close(); await over; await plugins.close()
      await terminals.close(); router.close(); store.close(); held.close()
    })()
  }
}
