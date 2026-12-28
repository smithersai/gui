#!/usr/bin/env bun
/**
 * smithers-host [--data FOLDER] [--port N] [--listen ADDRESS] [--name HOST]... [--cloud] [--tied] [--open FOLDER]
 *
 * --tied ends the host when its standard input closes, so that it cannot outlive the program that started it.
 *
 * --mcp speaks MCP on standard input and output for an agent that a person already uses. See attach.ts.
 *
 * Runs one host. The first line on stdout is JSON with the address. The token stays in FOLDER/token.
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { attach } from "./attach.ts"
import { pipe } from "./elsewhere.ts"
import { InUse, openHost } from "./host.ts"
import { listenAt } from "./termd.ts"

// A host elsewhere is reached through this end of a line.
if (process.argv[2] === "--pipe") { await pipe(Number(process.argv[3])); process.exit(0) }
// The shells live in a process of their own, which is this same program.
if (process.argv[2] === "--shells") { listenAt(process.argv[3]!, Number(process.argv[4] ?? 0)); await new Promise(() => {}) }

const { values: v } = parseArgs({ options: { data: { type: "string" }, port: { type: "string" }, listen: { type: "string" }, name: { type: "string", multiple: true }, cloud: { type: "boolean" }, tied: { type: "boolean" }, open: { type: "string" }, web: { type: "string" }, programs: { type: "string" }, mcp: { type: "boolean" } } })
const data = resolve(v.data ?? (process.platform === "darwin" ? join(homedir(), "Library/Application Support/Smithers/host") : join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "smithers")))
if (v.mcp) { await attach(data, process.cwd(), Bun.stdin.stream(), (line) => { process.stdout.write(`${line}\n`) }); process.exit(0) }
try {
  const host = await openHost({ data, ...(v.port ? { port: Number(v.port) } : {}), ...(v.listen ? { hostname: v.listen } : {}), ...(v.name ? { names: v.name.map((n) => n.toLowerCase()) } : {}), ...(v.cloud ? { cloud: true } : {}), ...(v.web ? { web: resolve(v.web) } : {}), ...(v.programs ? { programs: resolve(v.programs) } : {}) })
  if (v.open) await host.ops.perform("space.open", { folder: resolve(v.open) }, { kind: "person", client: "main" })
  console.log(JSON.stringify({ url: host.url, data, pid: process.pid, ready: Math.round(host.ready) }))
  const stop = () => { void host.close().finally(() => process.exit(0)) }
  process.on("SIGTERM", stop); process.on("SIGINT", stop)
  if (v.tied) void (async () => { for await (const _ of Bun.stdin.stream()) { /* nothing is read */ } stop() })()
} catch (e) {
  if (!(e instanceof InUse)) throw e
  // The app starts a host each time. When one runs already, it gets that one.
  console.log(JSON.stringify({ ...JSON.parse(readFileSync(join(data, "host.json"), "utf8")), data, already: true }))
}
