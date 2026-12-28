/** Runs the real command line in its own process, the way a person and the native app do. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fingerprint, makeProject, Peer } from "./support/scripted.ts"

setDefaultTimeout(60_000)

/** `STUDIO_APP` names an app bundle, and then the same tests run on the host inside it. */
const APP = process.env.STUDIO_APP
const BUN = APP === undefined ? process.execPath : join(APP, "Contents/Helpers/bun")
const MAIN = APP === undefined ? join(import.meta.dir, "../src/main.ts") : join(APP, "Contents/Resources/studio/host/src/main.js")
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Result {
  readonly code: number | null
  readonly out: string
  readonly err: string
}
function begin(home: string, ...words: string[]): { readonly child: ChildProcess; readonly result: Promise<Result>; readonly out: () => string } {
  // HOME is a folder of the fixture, so no command can find this computer's own accounts. Bun writes its cache
  // there before the program runs, so it cannot be the Studio folder.
  const child = spawn(BUN, ["--no-install", MAIN, ...words, "--home", home], {
    env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp" }
  })
  let out = ""
  let err = ""
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString() })
  child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString() })
  const result = new Promise<Result>((done) => child.once("close", (code) => done({ code, out, err })))
  cleanups.push(async () => {
    child.kill("SIGKILL")
    await result
  })
  return { child, result, out: () => out }
}
const studio = (home: string, ...words: string[]): Promise<Result> => {
  const { child, result } = begin(home, ...words)
  child.stdin?.end()
  return result
}
async function until(holds: () => boolean): Promise<void> {
  for (let waited = 0; !holds(); waited += 10) {
    if (waited > 20_000) throw new Error("waited too long")
    await Bun.sleep(10)
  }
}
function place() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { base, project, home: join(root, "home") }
}

test("init writes private settings that allow nothing until a person confirms it", async () => {
  const { home, project } = place()
  const before = fingerprint(project)
  expect(await studio(home, "init", "--repo", project)).toMatchObject({ code: 0, err: "" })
  const file = join(home, "settings.json")
  expect([statSync(home).mode & 0o777, statSync(file).mode & 0o777]).toEqual([0o700, 0o600])
  const written = JSON.parse(readFileSync(file, "utf8"))
  expect(written.repositories).toMatchObject([{ path: project, folders: ["src/"] }])
  expect(written.models).toMatchObject([{ confirmed: [], client: { login: "you@example.com" } }])

  // The unedited file is valid and honest about what is missing.
  const checked = await studio(home, "check")
  expect(checked.code).toBe(1)
  expect(checked.out).toContain("not ready: confirm account-names-login, plan-covers-use, extra-usage-off, single-profile")
  expect(checked.err).toBe("No model is ready yet, so tasks cannot start. Everything else works.\n")

  // A second init never replaces what the person wrote.
  const text = readFileSync(file, "utf8")
  const again = await studio(home, "init", "--repo", project)
  expect(again).toMatchObject({ code: 1, out: "" })
  expect(again.err).toStartWith("Settings already exist at ")
  expect(readFileSync(file, "utf8")).toBe(text)
  expect(fingerprint(project)).toEqual(before)
})

test("serve prints one line, serves both surfaces and ends on request", async () => {
  const { home, project } = place()
  await studio(home, "init", "--repo", project)
  const file = join(home, "settings.json")
  const settings = JSON.parse(readFileSync(file, "utf8"))
  const agent = { id: "helper", name: "Helper", repository: settings.repositories[0].id, model: "opus", may: ["start"] }
  writeFileSync(file, JSON.stringify({ ...settings, agents: [agent] }))

  const host = begin(home, "serve")
  await until(() => host.out().endsWith("\n"))
  const ready = JSON.parse(host.out())
  expect(Object.keys(ready)).toEqual(["ready", "url", "socket"])

  const paired = await studio(home, "pair")
  const code = /^Pairing code: (\S+)$/m.exec(paired.out)?.[1] ?? ""
  expect(paired.out).toContain(`Open ${ready.url}`)
  const page = await fetch(ready.url)
  expect([page.status, (await page.text()).includes("main.mjs")]).toEqual([200, true])
  expect((await fetch(new URL("/paper/Geist.woff2", ready.url))).status).toBe(200)
  const web = await Peer.web(ready.url, code)
  await web.until(() => web.row("repo", agent.repository)?.ready === true)
  expect(web.row("route", "opus")).toMatchObject({ ready: false })
  web.close()

  // An agent speaks MCP over its standard input and output.
  const client = begin(home, "mcp", "helper")
  client.child.stdin?.write(`${JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  })}\n`)
  await until(() => client.out().includes("\n"))
  expect(JSON.parse(client.out())).toMatchObject({ jsonrpc: "2.0", id: 1, result: { serverInfo: {} } })
  client.child.stdin?.end()
  expect((await client.result).code).toBe(0)
  expect(await studio(home, "mcp", "stranger")).toMatchObject({ code: 1, err: "Settings do not list this agent.\n" })

  // One folder has one host, and the second one leaves the first alone.
  expect(await studio(home, "serve")).toMatchObject({ code: 1, out: "" })
  const state = await studio(home, "status")
  expect(state).toMatchObject({ code: 0, err: "" })
  expect(state.out).toStartWith(`Studio runs at ${ready.url} (process ${host.child.pid})\n`)
  expect(state.out + readFileSync(join(home, "logs/host.jsonl"), "utf8")).not.toContain(code)

  expect(await studio(home, "stop")).toMatchObject({ code: 0, err: "" })
  // Nothing but the ready line was ever printed, so the native app can read it safely.
  expect(await host.result).toEqual({ code: 0, out: `${JSON.stringify(ready)}\n`, err: "" })
  expect((await studio(home, "status")).err).toBe("Studio is not running. Start it with: studio serve\n")
})

test("stop never ends a program that got the process id of a dead host", async () => {
  const { home, project } = place()
  await studio(home, "init", "--repo", project)
  const host = begin(home, "serve")
  await until(() => host.out().endsWith("\n"))
  host.child.kill("SIGKILL")
  await host.result
  const session = join(home, "run/session.json")
  expect(existsSync(session)).toBe(true)

  const bystander = spawn("/bin/sleep", ["60"])
  cleanups.push(() => bystander.kill("SIGKILL"))
  writeFileSync(session, JSON.stringify({ ...JSON.parse(readFileSync(session, "utf8")), pid: bystander.pid }))
  for (const command of ["stop", "status", "pair"]) {
    expect(await studio(home, command)).toEqual({ code: 1, out: "", err: "Studio is not running. Start it with: studio serve\n" })
  }
  expect([bystander.exitCode, bystander.signalCode]).toEqual([null, null])
  // The next host starts over the remains.
  const next = begin(home, "serve")
  await until(() => next.out().endsWith("\n"))
  expect((await studio(home, "stop")).code).toBe(0)
})

test("a wrong command explains itself and starts nothing", async () => {
  const { home } = place()
  for (const words of [[], ["fly"], ["serve", "now"], ["mcp"], ["stop", "--repo", "/tmp"], ["serve", "--force"]]) {
    const found = await studio(home, ...words)
    expect([found.code, found.out, found.err.startsWith("Usage: studio ")]).toEqual([2, "", true])
  }
  expect((await studio(home, "serve")).err).toBe(`There is no settings file at ${join(home, "settings.json")}\n`)
  expect((await studio(home, "init")).err).toBe("Name the repository with --repo PATH.\n")
  expect((await studio(home, "init", "--repo", "/usr")).err).toBe("That folder is not the main checkout of a Git repository.\n")
})
