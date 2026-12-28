#!/usr/bin/env bun
/**
 * smithers-host [--data FOLDER] [--port N] [--listen ADDRESS] [--name HOST]... [--cloud] [--tied] [--open FOLDER]
 *
 * --tied ends the host when its standard input closes, so that it cannot outlive the program that started it.
 *
 * Runs one host. The first line on stdout is JSON with the address. The token stays in FOLDER/token.
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { InUse, openHost } from "./host.ts"

const { values: v } = parseArgs({ options: { data: { type: "string" }, port: { type: "string" }, listen: { type: "string" }, name: { type: "string", multiple: true }, cloud: { type: "boolean" }, tied: { type: "boolean" }, open: { type: "string" }, web: { type: "string" } } })
const data = resolve(v.data ?? (process.platform === "darwin" ? join(homedir(), "Library/Application Support/Smithers/host") : join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "smithers")))
try {
  const host = await openHost({ data, ...(v.port ? { port: Number(v.port) } : {}), ...(v.listen ? { hostname: v.listen } : {}), ...(v.name ? { names: v.name.map((n) => n.toLowerCase()) } : {}), ...(v.cloud ? { cloud: true } : {}), ...(v.web ? { web: resolve(v.web) } : {}) })
  if (v.open) await host.ops.perform("space.open", { folder: resolve(v.open) }, { kind: "person", client: "main" })
  console.log(JSON.stringify({ url: host.url, data, ready: Math.round(host.ready) }))
  const stop = () => { void host.close().finally(() => process.exit(0)) }
  process.on("SIGTERM", stop); process.on("SIGINT", stop)
  if (v.tied) void (async () => { for await (const _ of Bun.stdin.stream()) { /* nothing is read */ } stop() })()
} catch (e) {
  if (!(e instanceof InUse)) throw e
  // The app starts a host each time. When one runs already, it gets that one.
  console.log(JSON.stringify({ ...JSON.parse(readFileSync(join(data, "host.json"), "utf8")), data, already: true }))
}
