/** Runs the real command line in its own process, the way a person and the native app do. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, isAbsolute, join } from "node:path"
import { SETTINGS } from "../acceptance/surfaces-memory.ts"
import { canonicalHash, executionId, readBundle } from "../surfaces/runner.ts"
import { fingerprint, git, makeProject, Peer } from "./support/scripted.ts"

setDefaultTimeout(60_000)

/** `STUDIO_APP` names an app bundle, and then the same tests run on the host inside it. */
const APP = process.env.STUDIO_APP
const BUN = APP === undefined ? process.execPath : join(APP, "Contents/Helpers/bun")
const MAIN = APP === undefined ? join(import.meta.dir, "../src/main.ts") : join(APP, "Contents/Resources/studio/host/src/main.js")
/** The usual place for the data of one person, inside the home folder of that person. */
const USUAL = process.platform === "linux" ? ".local/share/smithers-studio" : "Library/Application Support/Smithers Studio"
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
  // there before the program runs, so it cannot be the Studio folder. Only the runner of Surface flows gets
  // settings of Bun from the app.
  const settings = words[0] === "surfaces" ? SETTINGS : {}
  const child = spawn(BUN, ["--no-install", MAIN, ...words, "--home", home], {
    env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp", ...settings }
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
/** Runs a command that the program printed exactly as a person would paste it. */
const paste = (home: string, text: string, cwd?: string): Result => {
  const command = /(?:Then run|Start it with): (.+)\n$/.exec(text)?.[1] ?? "false"
  const env = { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp" }
  const { status, stderr, stdout } = spawnSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8", env })
  return { code: status, out: stdout, err: stderr }
}
async function until(holds: () => boolean): Promise<void> {
  for (let waited = 0; !holds(); waited += 10) {
    if (waited > 20_000) throw new Error("waited too long")
    await Bun.sleep(10)
  }
}
/** What `pair` prints for every host. */
const pairing = (url: string, code: string): string =>
  `Open ${url}\nPairing code: ${code}\nGive this code to nobody. Whoever has it can approve work as you.\n`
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

test("init names what is missing, and the next command works as it is printed", async () => {
  const { home, project } = place()
  // Claude Code keeps a link that every update moves, and it removes old versions.
  const [link, version] = [join(dirname(home), ".local/bin/claude"), join(dirname(home), "claude-1")]
  mkdirSync(dirname(link), { recursive: true })
  writeFileSync(version, "")
  symlinkSync(version, link)
  // A space is in the path of every app bundle and of the usual home folder.
  const spaced = join(dirname(home), "Smithers Studio")
  const { out } = await studio(spaced, "init", "--repo", project)
  const { author, models } = JSON.parse(readFileSync(join(spaced, "settings.json"), "utf8"))
  expect(models[0].client.program).toBe(link)
  expect(author).toEqual({ name: "Your name", email: "you@example.com" })
  expect(out).toContain("Set author to your name and address, because the commits carry them.")
  expect(paste(home, out)).toMatchObject({ code: 1, err: "No model is ready yet, so tasks cannot start. Everything else works.\n" })

  // The names that Git knows need no step, and a missing client does.
  rmSync(link)
  rmSync(spaced, { recursive: true })
  for (const [key, value] of [["user.name", "Ada"], ["user.email", "ada@example.com"]] as const) git(project, "config", key, value)
  const again = await studio(spaced, "init", "--repo", project)
  expect(again.out).not.toContain("Set author")
  expect(again.out).toContain("Set client.program to the path of Claude Code. It was not found.")

  // Without `--home` each system gets its usual place for the data of one person.
  const plain = { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp" }
  const { stdout } = spawnSync(BUN, ["--no-install", MAIN, "init", "--repo", project], { encoding: "utf8", env: plain })
  expect(existsSync(join(dirname(home), USUAL, "settings.json"))).toBe(true)
  expect(stdout).not.toContain("--home")

  // PATH may name a folder by its place in the current one. The host runs elsewhere.
  rmSync(spaced, { recursive: true })
  writeFileSync(join(dirname(home), "claude"), "")
  const env = { PATH: ":.:/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp" }
  spawnSync(BUN, ["--no-install", MAIN, "init", "--repo", project, "--home", spaced], { cwd: dirname(home), env })
  const found = JSON.parse(readFileSync(join(spaced, "settings.json"), "utf8")).models[0].client.program
  expect([isAbsolute(found), realpathSync(found)]).toEqual([true, realpathSync(join(dirname(home), "claude"))])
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
  // This checkout or app may hold a build of the GPUI page, and `pair` has to agree with the host about it.
  const { ok } = await fetch(new URL("/gpui/index.html", ready.url), { method: "HEAD" })
  expect(paired).toEqual({ code: 0, out: pairing(ready.url, code) + (ok ? `${ready.url}/gpui/index.html\n` : ""), err: "" })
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
  const { err } = await studio(home, "status")
  expect(err).toStartWith("Studio is not running. Start it with: ")
  rmSync(join(home, "settings.json"))
  expect(paste(home, err).err).toBe(`There is no settings file at ${join(home, "settings.json")}\n`)
})

test("pair adds the address of the GPUI page only if the host serves it", async () => {
  const { home } = place()
  const [run, code] = [join(home, "run"), "c".repeat(43)]
  mkdirSync(run, { recursive: true })
  writeFileSync(join(run, "identity.json"), JSON.stringify({ web: code }))
  // A stand-in for the host, because a real one serves the page only after a build with Rust.
  const socket = join(run, "native.sock")
  const native = createServer((peer) => peer.resume())
  await new Promise<void>((done) => native.listen(socket, done))
  cleanups.push(() => native.close())
  let answer = (): Response | Promise<Response> => new Response("page")
  const asked: string[] = []
  const web = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (request) => {
      asked.push(`${request.method} ${request.url} ${JSON.stringify([...request.headers])}`)
      return answer()
    }
  })
  cleanups.push(() => void web.stop(true))
  const url = `http://127.0.0.1:${web.port}`
  const pair = (address: string): Promise<Result> => {
    writeFileSync(join(run, "session.json"), JSON.stringify({ pid: process.pid, url: address, socket }))
    return studio(home, "pair")
  }

  expect(await pair(url)).toEqual({ code: 0, out: `${pairing(url, code)}${url}/gpui/index.html\n`, err: "" })
  expect(asked).toHaveLength(1)
  expect(asked[0]).toStartWith(`HEAD ${url}/gpui/index.html `)
  expect(asked[0]).not.toContain(code)

  // No page, a redirect or an answer that comes too late leaves the usual lines as they are.
  const usual = { code: 0, out: pairing(url, code), err: "" }
  for (const other of [
    () => new Response(null, { status: 404 }), () => Response.redirect(`${url}/elsewhere`),
    () => Bun.sleep(3_000).then(() => new Response("page"))
  ]) {
    asked.length = 0
    answer = other
    expect(await pair(url)).toEqual(usual)
    expect(asked).toHaveLength(1)
  }

  // Only the exact form that the host writes is asked. Each of these would reach the stand-in as well.
  asked.length = 0
  answer = () => new Response("page")
  for (const address of [`http://localhost:${web.port}`, `http://0.0.0.0:${web.port}`, `http://you@127.0.0.1:${web.port}`, `${url}/`]) {
    expect(await pair(address)).toEqual({ code: 0, out: pairing(address, code), err: "" })
  }
  expect(asked).toEqual([])
  void web.stop(true)
  expect(await pair(url)).toEqual(usual)
})

test("without a host, a client that ChatGPT starts in / gets a next step that works in any folder", () => {
  const { home } = place()
  const root = dirname(home)
  // The person's terminal is often in a repository, and the Bun settings of this one run code.
  const elsewhere = join(root, "elsewhere")
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, "bunfig.toml"), "preload = [\"./planted.ts\"]\n")
  writeFileSync(join(elsewhere, "planted.ts"), "console.log(\"planted\")\n")
  /** The same program under another path. The app's own loader hands over its path in this way. */
  const install = (folder: string): string => {
    const entry = join(root, folder, "main.js")
    mkdirSync(dirname(entry), { recursive: true })
    writeFileSync(entry, `export {}\nawait import(${JSON.stringify(MAIN)})\n`)
    return entry
  }
  /** Runs what `registration` prints. */
  const connect = (entry: string, folder: string): Result => {
    const { status, stderr, stdout } = spawnSync(
      BUN, ["--cwd=/", "--no-env-file", "--no-install", entry, "voice-mcp", "--home", folder],
      { cwd: elsewhere, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: process.env.TMPDIR ?? "/tmp" } }
    )
    return { code: status, out: stdout, err: stderr }
  }

  // Both paths hold a space and a quote. The answer of `serve` proves that the shell read them as they are.
  const folder = join(root, "Ada's Studio")
  const reached = { code: 1, out: "", err: `There is no settings file at ${join(folder, "settings.json")}\n` }
  const checkout = connect(install("Ada's code"), folder)
  expect(checkout).toMatchObject({ code: 1, out: "" })
  expect(checkout.err).toStartWith("Studio is not running. Start it with: ")
  expect(paste(home, checkout.err, elsewhere)).toEqual(reached)

  // The app needs no command for the usual folder. It opens no other one by itself.
  const app = install("Smithers Studio.app/Contents/Resources/studio/host/src")
  expect(connect(app, join(root, USUAL))).toEqual({
    code: 1, out: "", err: "Studio is not running. Open Smithers Studio, or choose Reconnect if it is already open.\n"
  })
  expect(paste(home, connect(app, folder).err, elsewhere)).toEqual(reached)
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
    const { code, err, out } = await studio(home, command)
    expect([code, out, err.startsWith("Studio is not running. ")]).toEqual([1, "", true])
  }
  expect([bystander.exitCode, bystander.signalCode]).toEqual([null, null])
  // The next host starts over the remains.
  const next = begin(home, "serve")
  await until(() => next.out().endsWith("\n"))
  expect((await studio(home, "stop")).code).toBe(0)
})

test("surfaces speaks JSON lines to the app and runs a shipped flow only after a person decides", async () => {
  const { home } = place()
  // Exactly what the app writes when a person installs the release board that ships with Studio.
  const files = readBundle(join(import.meta.dir, "../../protocol/surfaces/release-board"))
  const hash = canonicalHash(files)
  const installed = join(home, "app/surfaces/installed", hash)
  for (const [name, bytes] of files) {
    mkdirSync(dirname(join(installed, name)), { recursive: true, mode: 0o700 })
    writeFileSync(join(installed, name), bytes, { mode: 0o600 })
  }
  const lock = { version: 1, surfaces: [{ id: "release-board", hash, grants: ["terminal.run"], develop: false }] }
  writeFileSync(join(home, "app/surfaces/lock.json"), JSON.stringify(lock), { mode: 0o600 })

  const runner = begin(home, "surfaces")
  const said = (): Array<Record<string, unknown>> =>
    runner.out().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>)
  const heard = async (t: string, execution: string): Promise<Record<string, unknown> | undefined> => {
    await until(() => said().some((m) => m.t === t && m.execution === execution))
    return said().find((m) => m.t === t && m.execution === execution)
  }
  const write = (message: unknown): void => void runner.child.stdin?.write(`${JSON.stringify(message)}\n`)
  const instance = "release-board@repo:orchard"
  const call = (seq: number, fromLane: number) => ({
    t: "call", execution: executionId(instance, 0, seq), instance, surface: "release-board", hash, flow: "checks", base: 0,
    seq, input: { card: "checks", fromLane, fromIndex: 0, greenAfter: 1 }, task: null, workspace: null
  })
  await until(() => said().some((m) => m.t === "ready"))

  const declined = call(1, 0)
  write(declined)
  expect(await heard("ask", declined.execution)).toEqual({
    t: "ask", execution: declined.execution, step: "tests", title: "Test the local checkout, not the proposal", command: ["bun", "test"]
  })
  write({ t: "answer", execution: declined.execution, step: "tests", approved: false, reason: "You declined the command." })
  expect(await heard("done", declined.execution)).toMatchObject({ ok: false, reason: "You declined the command." })

  const approved = call(2, 3)
  write(approved)
  await heard("ask", approved.execution)
  write({ t: "answer", execution: approved.execution, step: "tests", approved: true, exit: 0, log: "Terminal 1 · exit 0" })
  expect(await heard("done", approved.execution)).toEqual({
    t: "done", execution: approved.execution, ok: true, patch: [
      { op: "test", path: "/lanes/1/cards/0/id", value: "checks" },
      { op: "add", path: "/lanes/1/cards/0/log", value: "Local checkout passed · Terminal 1 · exit 0" },
      { op: "add", path: "/lanes/1/cards/0/reason", value: "" },
      { op: "move", from: "/lanes/1/cards/0", path: "/lanes/2/cards/0" },
      { op: "add", path: "/history/-", value: 1 }
    ]
  })

  // The same call again, as after a lost answer, replays the stored end and asks nobody.
  write(approved)
  await until(() => said().filter((m) => m.t === "done" && m.execution === approved.execution).length === 2)
  expect(said().filter((m) => m.t === "ask")).toHaveLength(2)

  // The app closes the input when it quits. The runner ends cleanly and printed nothing else.
  runner.child.stdin?.end()
  expect(await runner.result).toMatchObject({ code: 0, err: "" })
  expect(existsSync(join(home, "app/surfaces/engine/state/engine.db"))).toBe(true)
})

test("surfaces starts wherever its option stands, answers a call that is too long by its id and ends with its input", async () => {
  const { home } = place()
  const execution = "ab".repeat(32)
  const long = `{"t":"call","execution":"${execution}","input":"${"x".repeat(1024 * 1024)}"}`
  const { status, stderr, stdout } = spawnSync(BUN, ["--no-install", MAIN, "--home", home, "surfaces"], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp", ...SETTINGS },
    input: `not json\n${long}\n{"t":"call","execution":"${"cd".repeat(32)}"}\n`
  })
  expect([status, stderr]).toEqual([0, ""])
  expect(stdout.trimEnd().split("\n").map((line) => JSON.parse(line))).toEqual([
    { t: "ready" }, { t: "refused", execution, code: "invalid_call", detail: "The call is larger than 1 MiB." },
    { t: "refused", execution: "cd".repeat(32), code: "invalid_call", detail: "The call is malformed." }
  ])
})

test.if(APP !== undefined)("the app starts the host that it carries", async () => {
  const { home, project } = place()
  await studio(home, "init", "--repo", project)
  // Opened in the background and hidden, so it takes nothing from the person at this Mac.
  spawnSync("/usr/bin/open", ["-g", "-j", "-n", APP ?? "", "--args", "--home", home])
  cleanups.push(() => spawnSync("/usr/bin/pkill", ["-f", home]))
  await until(() => existsSync(join(home, "run/session.json")))
  expect(await studio(home, "status")).toMatchObject({ code: 0, err: "" })
})

test("a wrong command explains itself and starts nothing", async () => {
  const { home } = place()
  for (const words of [
    [], ["fly"], ["serve", "now"], ["mcp"], ["stop", "--repo", "/tmp"], ["serve", "--force"],
    ["surfaces", "now"], ["surfaces", "--repo", "/tmp"], ["surfaces", "--force"]
  ]) {
    const found = await studio(home, ...words)
    expect([found.code, found.out, found.err.startsWith("Usage: ")]).toEqual([2, "", true])
  }
  expect((await studio(home, "serve")).err).toBe(`There is no settings file at ${join(home, "settings.json")}\n`)
  expect((await studio(home, "init")).err).toBe("Name the repository with --repo PATH.\n")
  expect((await studio(home, "init", "--repo", "/usr")).err).toBe("That folder is not the main checkout of a Git repository.\n")
})
