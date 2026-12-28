#!/usr/bin/env bun
/**
 * smithers-host [FOLDER] [--data FOLDER] [--port N] [--listen ADDRESS] [--name HOST]... [--cloud] [--tied] [--open FOLDER]
 *
 * FOLDER is the project to open. A person who names none gets the one that the terminal is in.
 *
 * --tied ends the host when its standard input closes, so that it cannot outlive the program that started it.
 *
 * --mcp speaks MCP on standard input and output for an agent that a person already uses. See attach.ts.
 *
 * Runs one host. In a terminal it opens the page of the host. For a program, the first line on stdout is
 * JSON with the address, and the token stays in FOLDER/token.
 */
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { attach } from "./attach.ts"
import { pipe } from "./elsewhere.ts"
import { greet, openIn } from "./greet.ts"
import { InUse, openHost } from "./host.ts"
import { Refusal } from "./wire.ts"
import { listenAt } from "./termd.ts"

// A host elsewhere is reached through this end of a line.
if (process.argv[2] === "--pipe") { await pipe(Number(process.argv[3])); process.exit(0) }
// The shells live in a process of their own, which is this same program.
if (process.argv[2] === "--shells") { listenAt(process.argv[3]!, Number(process.argv[4] ?? 0)); await new Promise(() => {}) }

const { values: v, positionals: [named] } = parseArgs({ allowPositionals: true, options: { data: { type: "string" }, port: { type: "string" }, listen: { type: "string" }, name: { type: "string", multiple: true }, cloud: { type: "boolean" }, tied: { type: "boolean" }, open: { type: "string" }, web: { type: "string" }, programs: { type: "string" }, mcp: { type: "boolean" } } })
const data = resolve(v.data ?? (process.platform === "darwin" ? join(homedir(), "Library/Application Support/Smithers/host") : join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "smithers")))
const person = process.stdout.isTTY === true && !v.tied
const folder = v.open ?? named ?? (person && existsSync(".git") ? "." : undefined)
if (v.mcp) { await attach(data, process.cwd(), Bun.stdin.stream(), (line) => { process.stdout.write(`${line}\n`) }); process.exit(0) }
const refuse = (e: Error): never => { console.error(e.message); process.exit(1) }
try {
  const host = await openHost({ data, ...(v.port ? { port: Number(v.port) } : {}), ...(v.listen ? { hostname: v.listen } : {}), ...(v.name ? { names: v.name.map((n) => n.toLowerCase()) } : {}), ...(v.cloud ? { cloud: true } : {}), ...(v.web ? { web: resolve(v.web) } : {}), ...(v.programs ? { programs: resolve(v.programs) } : {}) })
  if (folder !== undefined) await host.ops.perform("space.open", { folder: resolve(folder) }, { kind: "person", client: "main" }).catch(async (e) => { await host.close(); throw e })
  console.log(person ? greet(host.url, data, false) : JSON.stringify({ url: host.url, data, pid: process.pid, ready: Math.round(host.ready) }))
  const stop = () => { void host.close().finally(() => process.exit(0)) }
  process.on("SIGTERM", stop); process.on("SIGINT", stop)
  if (v.tied) void (async () => { for await (const _ of Bun.stdin.stream()) { /* nothing is read */ } stop() })()
} catch (e) {
  if (e instanceof Refusal) refuse(e)
  if (!(e instanceof InUse)) throw e
  // The app starts a host each time. When one runs already, it gets that one.
  const one = JSON.parse(readFileSync(join(data, "host.json"), "utf8")) as { url: string }
  if (folder !== undefined) await openIn(one.url, data, resolve(folder)).catch(refuse)
  console.log(person ? greet(one.url, data, true) : JSON.stringify({ ...one, data, already: true }))
}
