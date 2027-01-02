/** Opens voice access the way a person does and uses it the way ChatGPT does. No real account takes part. */
import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync
} from "node:fs"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Readable, Writable } from "node:stream"
import { openStudio, type Studio } from "../src/app.ts"
import type { FrameClient, SubmitFrame } from "../src/catalog.ts"
import type { Delegation } from "../src/cloud-delegation.ts"
import { type Task, type TaskRow, taskRow } from "../src/domain.ts"
import { openMonitor } from "../src/monitor.ts"
import { workspaceFile } from "../src/store.ts"
import { askVoice, registration } from "../src/voice-client.ts"
import {
  MAX_CONTROL_BYTES, openVoice, VOICE_CONTROL, VOICE_MS, VOICE_PROBLEMS, VOICE_SOCKET, type VoiceOptions
} from "../src/voice-session.ts"
import type { JsonObject, Subject } from "../src/wire.ts"
import { WorkerError } from "../src/worker.ts"
import { SCHEDULE_PENDING } from "../src/workspace.ts"
import { launch, makePlace } from "./support/hosts.ts"
import { build, git, judge, makeProject, makeSettings, Peer, type Scripted, scripted } from "./support/scripted.ts"

setDefaultTimeout(90_000)

/** `STUDIO_APP` names an app bundle, and then its own runtime and program answer the commands. */
const APP = process.env.STUDIO_APP
const BUN = APP === undefined ? process.execPath : join(APP, "Contents/Helpers/bun")
const MAIN = APP === undefined ? join(import.meta.dir, "../src/main.ts") : join(APP, "Contents/Resources/studio/host/src/main.js")
const PAGE = new Map([["/index.html", "<!doctype html>"]])
const REQUEST = "append src/slug.ts export const limit = 40"
const CLOSED = { active: false, repository: null, model: null, base: null, expiresAt: null } as const

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function until(holds: () => boolean): Promise<void> {
  for (let waited = 0; !holds(); waited += 10) {
    if (waited > 30_000) throw new Error("waited too long")
    await Bun.sleep(10)
  }
}

function begin(program: string, args: readonly string[], folder: string, cwd?: string) {
  const child = spawn(program, args, { cwd, env: { PATH: "/usr/bin:/bin", HOME: folder, TMPDIR: process.env.TMPDIR ?? "/tmp" } })
  let out = ""
  let err = ""
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString() })
  child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString() })
  child.stdin.on("error", () => {}) // The program may end before it reads anything.
  const result = new Promise<{ code: number | null; out: string; err: string }>((done) =>
    child.once("close", (code) => done({ code, out, err })))
  cleanups.push(async () => {
    child.kill("SIGKILL")
    await result
  })
  return { child, result }
}
/** One whole command, as the native app runs it. */
function cli(home: string, ...words: string[]): ReturnType<typeof begin>["result"] {
  const { child, result } = begin(BUN, ["--no-install", MAIN, ...words, "--home", home], dirname(home))
  child.stdin.end()
  return result
}

/** An MCP client on any pair of pipes. */
function speak(input: Writable, output: Readable) {
  const answers: Array<Record<string, any>> = []
  let heard = ""
  let read = 0
  output.on("data", (chunk: Buffer) => {
    heard += chunk.toString()
    for (let end = heard.indexOf("\n", read); end !== -1; end = heard.indexOf("\n", read)) {
      answers.push(JSON.parse(heard.slice(read, end)))
      read = end + 1
    }
  })
  let next = 0
  const send = (message: object): void => void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  const ask = async (method: string, params: object = {}): Promise<Record<string, any>> => {
    const id = ++next
    send({ id, method, params })
    await until(() => answers.some((answer) => answer.id === id))
    const found = answers.find((answer) => answer.id === id)
    return found?.result ?? found?.error
  }
  const tool = async (name: string, args: object = {}): Promise<Record<string, any>> => {
    const answer = await ask("tools/call", { name, arguments: args })
    return answer.structuredContent ?? answer
  }
  /** Returns the instructions of the host. */
  const greet = async (name = "test"): Promise<string> => {
    const { instructions } = await ask("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" }
    })
    send({ method: "notifications/initialized" })
    return instructions
  }
  return { ask, greet, heard: () => heard, send, tool }
}

/** A greeted client on the real socket, without a process between them. Another agent has a socket of its own. */
async function attach(home: string, path = join(home, "run", VOICE_SOCKET), name?: string) {
  const socket = connect(path)
  cleanups.push(() => socket.destroy())
  let closed = false
  socket.on("error", () => {})
  socket.on("close", () => { closed = true })
  const client = speak(socket, socket)
  const instructions = await client.greet(name)
  return { ...client, instructions, socket, isClosed: () => closed }
}

/** Sends these bytes and returns everything that came back until the host hung up. */
const raw = (path: string, text: string): Promise<string> => new Promise((done) => {
  let heard = ""
  const socket = connect(path)
  socket.on("connect", () => socket.write(text))
  socket.on("data", (chunk: Buffer) => { heard += chunk.toString() })
  socket.on("error", () => {})
  socket.on("close", () => done(heard))
})

const voiceLines = (home: string): Array<Record<string, unknown>> => readFileSync(join(home, "logs/host.jsonl"), "utf8")
  .trimEnd().split("\n").map((line): Record<string, unknown> => JSON.parse(line))
  .filter(({ event }) => String(event).startsWith("voice."))
  .map(({ at: _at, ...line }) => line)

/**
 * A whole host in this process. Its builder has an approved alternate that is always ready. The project at `grove`
 * becomes a second repository, and work of both can then run at the same time.
 */
async function desk(
  name = "home", now: () => number = Date.now, agents: readonly object[] = [], delegation?: Delegation,
  onReceiptPending?: () => void, grove?: string
) {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, name)
  const usual = makeSettings(project, { agents })
  const settings = {
    ...usual,
    repositories: usual.repositories.flatMap((item) =>
      (grove === undefined ? [item] : [item, { ...item, id: "grove", name: "Grove", path: grove }])),
    models: usual.models.flatMap((model) => (model.route.id !== "builder" ? [model] : [
      { ...model, alternates: ["backup"] },
      { ...model, name: "Backup", route: { ...model.route, id: "backup", model: "backup-1" } }
    ]))
  }
  const models = new Map<string, Scripted>()
  /** An early one returns as soon as the host has started, while it may still check its models. */
  const open = async (isEarly = false): Promise<Studio> => {
    const studio = await openStudio({
      home, settings, assets: PAGE, now,
      ...(delegation === undefined ? {} : { delegation }),
      ...(onReceiptPending === undefined ? {} : { onReceiptPending }),
      ...(grove === undefined ? {} : { concurrency: 3 }),
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "second" ? judge : build)
        models.set(route.id, known)
        return known
      }
    })
    cleanups.push(() => studio.close())
    if (!isEarly) await studio.idle()
    return studio
  }
  const model = (id: string): Scripted => {
    const found = models.get(id)
    if (found === undefined) throw new Error("no such model")
    return found
  }
  return { base, home, model, open, project, root }
}

/** Sends a command from the person's own window and returns the task. Its work may still go on. */
async function submit(studio: Studio, name: string, payload: JsonObject, seen?: Subject): Promise<string> {
  const answer = await studio.workspace.service.submit({
    via: "web", client: "window", req: randomUUID(), tag: `task.${name}`, payload, expect: seen
  })
  if (!answer.ok) throw new Error(answer.code)
  return answer.run
}
/** The same, and waits until the work has ended. */
async function act(studio: Studio, name: string, payload: JsonObject, seen?: Subject): Promise<string> {
  const task = await submit(studio, name, payload, seen)
  await studio.idle()
  return task
}
const begins = (studio: Studio, base: string, route = "builder", text = REQUEST): Promise<string> =>
  act(studio, "start", { text, repo: "orchard", base, route, branch: "smithers/auto" })
const rowOf = (studio: Studio, task: string) =>
  studio.workspace.service.view().rows.find(({ id, table }) => table === "task" && id === task)?.row
/** Damages one sealed text in the only workspace of this folder. No host may run. */
function damage(home: string, digest: string): void {
  const [id = ""] = readdirSync(join(home, "workspaces"))
  const db = new Database(join(home, "workspaces", id, "state", workspaceFile(id)), { readwrite: true, strict: true })
  try {
    expect(db.run("UPDATE evidence_blob SET body = CAST('changed' AS BLOB) WHERE digest = ?", [digest]).changes).toBe(1)
  } finally {
    db.close()
  }
}

test("the registration keeps Bun out of the current folder and quotes only what a shell would change", () => {
  expect(registration("/opt/bun-1.3/bun", "/app/src/main.ts", "/Users/ada/studio_1")).toBe(
    "codex mcp add smithers-studio -- /opt/bun-1.3/bun --cwd=/ --no-env-file --no-install /app/src/main.ts voice-mcp --home /Users/ada/studio_1")
  // The native app expects these exact quotes.
  expect(registration("/Ada's Studio/bun", "/Ada's Studio/main.js", "/Studio home")).toBe(
    String.raw`codex mcp add smithers-studio -- '/Ada'\''s Studio/bun' --cwd=/ --no-env-file --no-install '/Ada'\''s Studio/main.js' voice-mcp --home '/Studio home'`)
  for (const home of ["/a;b", "/a$b", "/a`b", "/a\\b", "/~a", "/é"]) expect(registration("/bun", "/main.js", home)).toEndWith(` '${home}'`)
})

test("the printed command connects ChatGPT with its own few tools, and a close drops it", async () => {
  // The usual folder has a space in its name. A quote is the hardest character for a shell.
  const f = await desk("a b'c")
  const studio = await f.open()
  const run = (...words: string[]) => cli(f.home, ...words)

  const before = await run("voice-status")
  const { connect: command } = JSON.parse(before.out)
  expect(before).toEqual({ code: 0, out: `${JSON.stringify({ ...CLOSED, connect: command })}\n`, err: "" })
  // A real shell reads the command. The stand-in for `codex` only lists the words that it got.
  const bin = join(f.root, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o700 })
  const words = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } })
    .trimEnd().split("\n")
  expect(words).toEqual([
    "mcp", "add", "smithers-studio", "--", BUN, "--cwd=/", "--no-env-file", "--no-install", MAIN, "voice-mcp", "--home", f.home
  ])
  const [program = "", ...args] = words.slice(4)
  // ChatGPT starts it in a repository whose Bun settings run code. One line of that output would break MCP.
  const elsewhere = join(f.root, "elsewhere")
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, "bunfig.toml"), "preload = [\"./planted.ts\"]\n")
  writeFileSync(join(elsewhere, "planted.ts"), "console.log(\"planted\")\n")
  const chatgpt = () => begin(program, args, f.root, elsewhere)

  // Being registered allows nothing, and a refused request says why without repeating it.
  expect(await run("voice-mcp")).toEqual({ code: 1, out: "", err: "Voice access is not open. Open it in Studio first.\n" })
  const invalid = "Name a repository, a model and the full base commit exactly as Studio lists them.\n"
  const refusals: Array<[scope: string[], err: string]> = [
    [["nowhere", "builder", f.base], "That repository is not ready in Studio.\n"],
    [["orchard", "nobody", f.base], "That model is not ready in Studio.\n"],
    [["orchard", "second", f.base], "That model is not ready in Studio.\n"],
    [["orchard", "builder", "0".repeat(40)],
      "That is not the current commit of the repository. Look again before you open voice access.\n"],
    [["orchard", "builder", "main"], invalid], [["orchard", "x".repeat(2_000), f.base], invalid]
  ]
  for (const [scope, err] of refusals) expect(await run("voice-open", ...scope)).toEqual({ code: 1, out: "", err })
  expect(await run("voice-open", "orchard")).toMatchObject({ code: 2, out: "" })

  // A link to the folder can be longer than a socket path may be.
  const alias = join(f.root, "x".repeat(90))
  symlinkSync(f.home, alias)
  const opened = await cli(alias, "voice-open", "orchard", "builder", f.base)
  const { expiresAt, ...shown } = JSON.parse(opened.out)
  expect(shown).toEqual({ active: true, repository: "orchard", model: "builder", base: f.base, connect: command })
  expect(Math.abs(expiresAt - Date.now() - VOICE_MS)).toBeLessThan(60_000)
  expect(await run("voice-status")).toEqual(opened)
  expect(await run("voice-open", "orchard", "backup", f.base))
    .toEqual({ code: 1, out: "", err: "Voice access is already open. Close it before you open it again.\n" })
  expect(await run("voice-status")).toEqual(opened)
  for (const name of [VOICE_CONTROL, VOICE_SOCKET]) expect(statSync(join(f.home, "run", name)).mode & 0o777).toBe(0o600)
  expect(readdirSync(join(f.home, "run")).sort())
    .toEqual(["identity.json", "native.sock", "session.json", VOICE_CONTROL, VOICE_SOCKET])

  const chat = chatgpt()
  const client = speak(chat.child.stdin, chat.child.stdout)
  await client.greet()
  const { tools } = await client.ask("tools/list")
  expect(tools.map(({ name }: { name: string }) => name).sort())
    .toEqual(["task__followup", "task__queue", "task__start", "task__status", "task__stop", "task__unqueue", "task__wait"])
  for (const name of ["text", "revise", "recheck", "propose", "press", "approve", "grant", "suggest_view"]) {
    expect(await client.tool(`task__${name}`)).toMatchObject({ message: "Unknown tool" })
  }
  const started = await client.tool("task__start", { key: "voice-key-1", text: REQUEST })
  expect(started.outcome).toBe("accepted")
  expect(await client.tool("task__start", { key: "voice-key-1", text: REQUEST })).toEqual(started)
  expect(await client.tool("task__wait", { task: started.task })).toMatchObject({ tasks: [{ phase: "review" }] })
  for (const secret of ["limit = 40", studio.tokens.web, studio.tokens.native]) expect(client.heard()).not.toContain(secret)

  expect(await run("voice-close")).toEqual(before)
  expect(await chat.result).toMatchObject({ code: 1, err: "Voice access has ended. Open it in Studio again.\n" })
  expect((await run("voice-mcp")).code).toBe(1)
  // The work that was accepted stays.
  const tasks = studio.workspace.service.view().rows.filter(({ table }) => table === "task")
  expect(tasks.map(({ row }) => row)).toMatchObject([{ text: REQUEST, phase: "review" }])

  // A client that leaves by itself is no problem, and access stays open for the next one.
  await run("voice-open", "orchard", "builder", f.base)
  const short = chatgpt()
  await speak(short.child.stdin, short.child.stdout).greet()
  short.child.stdin.end()
  expect(await short.result).toMatchObject({ code: 0, err: "" })
  expect(JSON.parse((await run("voice-status")).out).active).toBe(true)
  expect(voiceLines(f.home)).toEqual([
    { event: "voice.opened" }, { event: "voice.connected" }, { event: "voice.ended", code: "closed" },
    { event: "voice.disconnected", code: "revoked" },
    { event: "voice.opened" }, { event: "voice.connected" }, { event: "voice.disconnected", code: "closed" }
  ])
})

test("a change of the commit, the model or the time ends a live connection for good", async () => {
  let skipped = 0
  const f = await desk("home", () => Date.now() + skipped)
  const studio = await f.open()
  const open = () => askVoice(f.home, "open", "orchard", "builder", f.base)
  const status = () => askVoice(f.home, "status")

  // The person commits while ChatGPT waits for a task.
  f.model("builder").reply = (_prompt, signal) =>
    new Promise((_, fail) => signal.addEventListener("abort", () => fail(new Error("cut off"))))
  await open()
  const first = await attach(f.home)
  const { task } = await first.tool("task__start", { key: "voice-key-1", text: REQUEST })
  first.send({ id: "wait", method: "tools/call", params: { name: "task__wait", arguments: { task } } })
  git(f.project, "commit", "--quiet", "--message", "mine")
  await until(first.isClosed)
  expect(await status()).toEqual(CLOSED)
  await expect(open()).rejects.toThrow("That is not the current commit of the repository.")
  // The commit comes back, and the access does not.
  git(f.project, "reset", "--quiet", "--soft", f.base)
  await studio.refresh()
  expect(await status()).toEqual(CLOSED)

  await open()
  const second = await attach(f.home)
  f.model("builder").inspect = async () => { throw new WorkerError("client_unavailable") }
  await studio.refresh()
  await until(second.isClosed)
  // The page still offers this route, because its alternate would do the work. Voice was given one exact model.
  const { rows } = studio.workspace.service.view()
  expect(rows.find(({ id, table }) => table === "route" && id === "builder")?.row).toMatchObject({ ready: true })
  await expect(open()).rejects.toThrow("That model is not ready in Studio.")
  f.model("builder").inspect = async () => {}
  await studio.refresh()

  await open()
  const third = await attach(f.home)
  expect(await third.ask("ping")).toEqual({})
  skipped = VOICE_MS
  expect(await third.ask("ping")).toMatchObject({ code: -32001 })
  await until(third.isClosed)
  expect(await status()).toEqual(CLOSED)

  const lines = voiceLines(f.home)
  expect(lines.filter(({ event }) => event === "voice.ended").map(({ code }) => code))
    .toEqual(["head_moved", "model_unavailable", "expired"])
  expect(JSON.stringify(lines)).not.toMatch(/orchard|builder|[0-9a-f]{40}/)
})

test("the person can choose less than an hour, the host keeps to it, and no spelling gives more", async () => {
  let skipped = 0
  const f = await desk("home", () => Date.now() + skipped)
  const studio = await f.open()
  const task = await begins(studio, f.base)
  const scope = (time: string) => ["orchard", "builder", `${f.base}${time}`]
  const minutes = (count: number, { expiresAt }: { expiresAt: number | null }): void => {
    const left = (expiresAt ?? 0) - Date.now() - skipped
    expect(left).toBeLessThanOrEqual(count * 60_000)
    expect(left).toBeGreaterThan((count - 1) * 60_000)
  }

  // The real command line hands the time on as a part of the commit, and every answer names the commit alone.
  const opened = await cli(f.home, "voice-open", ...scope("+15m"))
  expect(opened).toMatchObject({ code: 0, err: "" })
  const shown = JSON.parse(opened.out)
  expect(shown).toMatchObject({ active: true, repository: "orchard", model: "builder", base: f.base })
  minutes(15, shown)
  expect(await cli(f.home, "voice-status")).toEqual(opened)
  // A longer time needs a close first, so nothing extends access that is open.
  await expect(askVoice(f.home, "open", ...scope(""))).rejects.toThrow(VOICE_PROBLEMS.already_open)

  const live = await attach(f.home)
  skipped = 10 * 60_000
  expect(await live.tool("task__status")).toMatchObject({ tasks: [{ task: `${task}@1` }] })
  skipped = 15 * 60_000
  expect(await live.ask("ping")).toMatchObject({ code: -32001 })
  await until(live.isClosed)
  expect(await askVoice(f.home, "status")).toEqual(CLOSED)

  const focused = await cli(f.home, "voice-focus", ...scope("+30m"), task, "1")
  expect(JSON.parse(focused.out)).toMatchObject({ base: f.base, focus: { task, revision: 1 } })
  minutes(30, JSON.parse(focused.out))
  await askVoice(f.home, "close")
  for (const [time, count] of [["+1m", 1], ["+60m", 60], ["", 60]] as const) {
    minutes(count, await askVoice(f.home, "open", ...scope(time)))
    await askVoice(f.home, "close")
  }

  const times = [
    "+", "+m", "+0m", "+00m", "+015m", "+61m", "+100m", "+15", "+15s", "+15M", "+1.5m", "+-5m", "+1e1m", " +15m", "+ 15m",
    "+15m ", "+15m+15m", "15m", "-15m"
  ]
  for (const time of times) {
    for (const words of [["open", ...scope(time)], ["focus", ...scope(time), task, "1"]]) {
      expect([time, await control(f.home, ...words)]).toEqual([time, { ok: false, code: "invalid" }])
    }
  }
  expect(await askVoice(f.home, "status")).toEqual(CLOSED)
  expect(voiceLines(f.home).filter(({ event }) => event === "voice.ended").map(({ code }) => code))
    .toEqual(["expired", "closed", "closed", "closed", "closed"])
})

test("a focus reaches one task through all its revisions while another on the same scope is out of reach", async () => {
  const f = await desk()
  const studio = await f.open()
  const run = (...words: string[]) => cli(f.home, ...words)
  const scope = ["orchard", "builder", f.base]
  const mine = await begins(studio, f.base)
  const other = await begins(studio, f.base, "builder", "append src/slug.ts export const hidden = 1")
  const untouched = rowOf(studio, other)

  const opened = await run("voice-focus", ...scope, mine, "1")
  const { connect: command, expiresAt, ...shown } = JSON.parse(opened.out)
  expect(shown).toEqual({
    active: true, repository: "orchard", model: "builder", base: f.base, focus: { task: mine, revision: 1 }
  })
  expect(Math.abs(expiresAt - Date.now() - VOICE_MS)).toBeLessThan(60_000)

  const chat = begin(BUN, ["--no-install", MAIN, "voice-mcp", "--home", f.home], f.root)
  const client = speak(chat.child.stdin, chat.child.stdout)
  await client.greet()
  const { tools } = await client.ask("tools/list")
  expect(tools.map(({ name }: { name: string }) => name).sort()).toEqual([
    "task__followup", "task__queue", "task__status", "task__stop", "task__suggest_view", "task__unqueue", "task__wait"
  ])
  for (const name of ["start", "text", "revise", "recheck", "propose", "press", "focus", "layout", "suggest"]) {
    expect(await client.tool(`task__${name}`, { key: "voice-key-1", text: REQUEST })).toMatchObject({ message: "Unknown tool" })
  }
  expect(await client.tool("task__status")).toMatchObject({ next: null, tasks: [{ task: `${mine}@1`, phase: "review" }] })

  // Named exactly, the other task still looks like one that does not exist.
  for (const [name, more] of [
    ["status", {}], ["wait", {}], ["followup", { key: "voice-key-2", text: REQUEST }], ["stop", { key: "voice-key-3" }],
    ["queue", { key: "voice-key-8", text: REQUEST }], ["unqueue", { key: "voice-key-9", ticket: "ticket-1" }],
    ["queue", { key: "voice-key-11", text: REQUEST, ticket: "ticket-1" }],
    ["suggest_view", { key: "voice-key-10", blocks: "proofs,changes" }]
  ] as const) {
    const answer = await client.tool(`task__${name}`, { task: `${other}@1`, ...more })
    expect(answer).toMatchObject({ code: "not_found" })
    expect(await client.tool(`task__${name}`, { task: "elsewhere@1", ...more })).toEqual(answer)
  }

  // ChatGPT and the person both change the task. Access stays with it, and what was opened stays as it was.
  const follow = (key: string, revision: number) =>
    client.tool("task__followup", { key, task: `${mine}@${revision}`, text: `append src/slug.ts export const more${revision} = 1` })
  const second = await follow("voice-key-4", 1)
  expect(second).toEqual({ outcome: "accepted", task: `${mine}@2` })
  expect(await client.tool("task__wait", { task: second.task })).toMatchObject({ tasks: [{ task: second.task, phase: "review" }] })
  await act(studio, "revise", { text: REQUEST, route: "builder" }, { task: mine, revision: 2 })
  expect(await run("voice-status")).toEqual(opened)
  expect(await follow("voice-key-5", 2)).toMatchObject({ code: "stale_subject" })

  const builder = f.model("builder")
  // The client proves that it stopped before the prompt left. After any other error the run is unknown at first.
  builder.reply = (_prompt, signal) => new Promise((_, fail) =>
    signal.addEventListener("abort", () => fail(new WorkerError("cancelled", "admitted"))))
  const asked = builder.prompts.length
  const fourth = await follow("voice-key-6", 3)
  expect(fourth).toEqual({ outcome: "accepted", task: `${mine}@4` })
  await until(() => builder.prompts.length > asked)
  expect(await client.tool("task__stop", { key: "voice-key-7", task: fourth.task })).toEqual(fourth)
  expect(await client.tool("task__wait", { task: fourth.task })).toMatchObject({ tasks: [{ task: fourth.task, phase: "stopped" }] })

  expect(rowOf(studio, other)).toEqual(untouched)
  expect(studio.workspace.service.view().rows.filter(({ table }) => table === "task")).toHaveLength(2)
  for (const secret of [other, "limit = 40", "hidden = 1", studio.tokens.web, studio.tokens.native]) {
    expect(client.heard()).not.toContain(secret)
  }

  // Only the person moves access to another task, and only by closing it first.
  const busy = { code: 1, out: "", err: `${VOICE_PROBLEMS.already_open}\n` }
  expect(await run("voice-focus", ...scope, other, "1")).toEqual(busy)
  expect(await run("voice-open", ...scope)).toEqual(busy)
  expect(await run("voice-status")).toEqual(opened)
  expect(await run("voice-close")).toEqual({ code: 0, out: `${JSON.stringify({ ...CLOSED, connect: command })}\n`, err: "" })
  expect(await chat.result).toMatchObject({ code: 1, err: `${VOICE_PROBLEMS.ended}\n` })
  expect(JSON.parse((await run("voice-focus", ...scope, other, "1")).out).focus).toEqual({ task: other, revision: 1 })
  const next = await attach(f.home)
  expect(await next.tool("task__status")).toMatchObject({ tasks: [{ task: `${other}@1` }] })
  expect(await next.tool("task__status", { task: `${mine}@4` })).toMatchObject({ code: "not_found" })
})

test("a queued message outlives the conversation that sent it, and its words never come back to ChatGPT", async () => {
  const f = await desk()
  const studio = await f.open()
  const builder = f.model("builder")
  const gate = Promise.withResolvers<void>()
  builder.reply = async (prompt) => {
    await gate.promise
    return build(prompt)
  }
  const scope = ["orchard", "builder", f.base]
  await askVoice(f.home, "open", ...scope)
  const first = await attach(f.home)
  const { task } = await first.tool("task__start", { key: "voice-key-1", text: REQUEST })
  await until(() => builder.prompts.length === 1)
  const [id = ""] = String(task).split("@")

  const message = { key: "voice-key-2", task, text: "append src/slug.ts export const later = 1" }
  const accepted = { outcome: "accepted", task }
  const queued = await first.tool("task__queue", message)
  const seen = (await first.tool("task__status", { task })).tasks[0]
  // Plain values only. Bun 1.4.1 writes an `expect.any` into the object it checks, and from there into the live row.
  const ticket = seen.queued.id
  expect(ticket).toBeString()
  expect(ticket).not.toBe("")
  // The answer names the message, and so does the answer to a repeat.
  expect(queued).toEqual({ ...accepted, ticket })
  expect(await first.tool("task__queue", message)).toEqual(queued)
  expect(seen).toMatchObject({ task, queued: { id: ticket, held: false } })
  expect(seen).not.toHaveProperty("lastQueue")
  await askVoice(f.home, "close")
  await until(first.isClosed)
  expect(rowOf(studio, id)).toMatchObject({ revision: 1, queued: { id: ticket, text: message.text, held: false } })

  // New access to this one task finds the message, cannot add another and may discard exactly this one.
  await askVoice(f.home, "focus", ...scope, id, "1")
  const second = await attach(f.home)
  expect((await second.tool("task__status")).tasks).toMatchObject([{ task, queued: { id: ticket, held: false } }])
  const refused = await second.tool("task__queue", message)
  expect(refused).toMatchObject({ code: "queue_pending", outcome: "refused" })
  expect(refused).not.toHaveProperty("ticket")
  const discard = { key: "voice-key-3", task, ticket }
  // A discard queues nothing, so its answer has no ticket.
  expect(await second.tool("task__unqueue", discard)).toEqual(accepted)
  const [cleared] = (await second.tool("task__status")).tasks
  expect(cleared).not.toHaveProperty("queued")
  expect(cleared.lastQueue).toEqual({ id: ticket, outcome: "discarded", revision: 1 })
  const repeated = { ...message, key: "voice-key-4" }
  const again = await second.tool("task__queue", repeated)
  const [waiting] = (await second.tool("task__status")).tasks
  expect(waiting.queued.id).toBeString()
  expect(waiting.queued.id).not.toBe(ticket)
  expect(again).toEqual({ ...accepted, ticket: waiting.queued.id })
  expect(await second.tool("task__queue", repeated)).toEqual(again)
  expect(waiting.lastQueue).toEqual(cleared.lastQueue)
  expect(await second.tool("task__unqueue", { ...discard, key: "voice-key-5" })).toMatchObject({ code: "stale_subject" })
  expect(builder.prompts).toHaveLength(1)

  // Nobody is connected when the first change passes its checks, and the message still starts once.
  await askVoice(f.home, "close")
  await until(second.isClosed)
  gate.resolve()
  await studio.idle()
  expect(rowOf(studio, id)).toMatchObject({ revision: 2, phase: "review", blocked: null })
  expect(rowOf(studio, id)).not.toHaveProperty("queued")
  expect(builder.prompts).toHaveLength(2)

  await askVoice(f.home, "focus", ...scope, id, "2")
  const third = await attach(f.home)
  const { tasks: [done] } = await third.tool("task__wait", { task })
  expect(done).toMatchObject({ task: `${id}@2`, phase: "review" })
  expect(done).not.toHaveProperty("queued")
  // This conversation never knew the message and still learns that exactly this one has started.
  expect(done.lastQueue).toEqual({ id: again.ticket, outcome: "advanced", revision: 1 })
  for (const { heard } of [first, second, third]) expect(heard()).not.toContain("later = 1")
  expect(readFileSync(join(f.home, "logs/host.jsonl"), "utf8")).not.toContain("later = 1")
})

test("ChatGPT replaces the next step in one call through both kinds of access, and only the last words are built", async () => {
  const f = await desk()
  const studio = await f.open()
  const builder = f.model("builder")
  const gate = Promise.withResolvers<void>()
  builder.reply = async (prompt) => {
    await gate.promise
    return build(prompt)
  }
  const scope = ["orchard", "builder", f.base]
  const line = (name: string): string => `append src/slug.ts export const ${name} = 1`
  type Client = Awaited<ReturnType<typeof attach>>
  /** Seven tools as before. Only the two of the queue know a ticket, and only the discard needs one. */
  const offers = async (client: Client): Promise<void> => {
    const tools: any[] = (await client.ask("tools/list")).tools
    expect(tools).toHaveLength(7)
    const ticketed = tools.filter(({ inputSchema }) => Object.hasOwn(inputSchema.properties, "ticket"))
    expect(ticketed.map(({ inputSchema, name }) => [name, inputSchema.required]))
      .toEqual([["task__queue", ["key", "task", "text"]], ["task__unqueue", ["key", "task", "ticket"]]])
  }

  await askVoice(f.home, "open", ...scope)
  const wide = await attach(f.home)
  await offers(wide)
  const { task } = await wide.tool("task__start", { key: "voice-key-1", text: REQUEST })
  await until(() => builder.prompts.length === 1)
  const [id = ""] = String(task).split("@")
  const accepted = { outcome: "accepted", task }
  const seen = async (client: Client) => (await client.tool("task__status", { task })).tasks[0]
  const dropped = await wide.tool("task__queue", { key: "voice-key-2", task, text: line("dropped") })
  const before = await seen(wide)
  expect(before.queued.id).toBeString()
  expect(dropped).toEqual({ ...accepted, ticket: before.queued.id })
  expect(before).not.toHaveProperty("lastQueue")
  expect(before.nextStep).toContain("explicitly asks to replace it, call task__queue with queued.id as ticket")

  // "Actually, replace that next step." The model still works on the first turn and notices nothing.
  const change = { key: "voice-key-3", task, text: line("swapped"), ticket: before.queued.id }
  const swapped = await wide.tool("task__queue", change)
  const after = await seen(wide)
  const ticket = after.queued.id
  expect(ticket).toBeString()
  expect(["", change.ticket]).not.toContain(ticket)
  // Both answers name the new message and never the one that it replaced.
  for (const answer of [swapped, await wide.tool("task__queue", change)]) expect(answer).toEqual({ ...accepted, ticket })
  expect(after).toEqual({
    ...before, queued: { id: ticket, held: false }, lastQueue: { id: change.ticket, outcome: "replaced", revision: 1 }
  })
  expect(rowOf(studio, id)).toMatchObject({ revision: 1, queued: { id: ticket, text: change.text, held: false } })

  // Without a ticket a second message is refused as before. With one that is too long, the old message stays as well.
  expect(await wide.tool("task__queue", { key: "voice-key-4", task, text: line("extra") }))
    .toMatchObject({ code: "queue_pending", operation: "queue", outcome: "refused" })
  expect(await wide.tool("task__queue", { key: "voice-key-5", task, text: "x".repeat(16_380), ticket }))
    .toMatchObject({ code: "invalid_payload", operation: "queue", outcome: "refused" })
  expect(await seen(wide)).toEqual(after)
  await askVoice(f.home, "close")
  await until(wide.isClosed)

  // New access knows no key from before, so only the old ticket keeps the same call from acting a second time.
  await askVoice(f.home, "focus", ...scope, id, "1")
  const focused = await attach(f.home)
  await offers(focused)
  const stale = await focused.tool("task__queue", change)
  expect(stale).toMatchObject({ code: "stale_subject", operation: "queue", outcome: "refused" })
  expect(stale).not.toHaveProperty("ticket")
  // The status says why. The message that this call wanted to replace was already replaced.
  expect(await seen(focused)).toEqual(after)
  const chosen = await focused.tool("task__queue", { key: "voice-key-6", task, text: line("chosen"), ticket })
  const last = await seen(focused)
  expect(last.queued.id).toBeString()
  expect([change.ticket, ticket]).not.toContain(last.queued.id)
  expect(chosen).toEqual({ ...accepted, ticket: last.queued.id })
  expect(last.lastQueue).toEqual({ id: ticket, outcome: "replaced", revision: 1 })
  expect(rowOf(studio, id)).toMatchObject({ revision: 1, queued: { id: chosen.ticket, text: line("chosen"), held: false } })
  expect(builder.prompts).toHaveLength(1)

  // The person hangs up, and the work goes on with exactly the last message.
  await askVoice(f.home, "close")
  await until(focused.isClosed)
  gate.resolve()
  await studio.idle()
  const done = rowOf(studio, id) as unknown as TaskRow
  expect(done).toMatchObject({
    revision: 2, phase: "review", blocked: null, text: `${REQUEST}\n\nFollow-up:\n${line("chosen")}`
  })
  expect(done).not.toHaveProperty("queued")
  expect(builder.prompts).toHaveLength(2)
  const source = git(f.project, "cat-file", "blob", `${done.candidate?.tree}:src/slug.ts`)
  expect(source).toEndWith("export const limit = 40\nexport const chosen = 1")

  const told = [wide.heard(), focused.heard(), readFileSync(join(f.home, "logs/host.jsonl"), "utf8")]
  for (const text of [...told, ...builder.prompts, source]) expect(text).not.toMatch(/const (?:dropped|swapped|extra) = 1/)
  for (const text of told) expect(text).not.toContain("const chosen")
})

test("both kinds of voice access wait only on request, and an agent that calls itself ChatGPT is told what it always was", async () => {
  const agent = { id: "helper", name: "ChatGPT", repository: "orchard", model: "builder", may: ["start", "followup"] }
  const f = await desk("home", Date.now, [agent])
  const studio = await f.open()
  const builder = f.model("builder")
  const gate = Promise.withResolvers<void>()
  builder.reply = async (prompt) => {
    await gate.promise
    return build(prompt)
  }
  const scope = ["orchard", "builder", f.base]
  const dial = (path?: string) => attach(f.home, path, "ChatGPT")
  await askVoice(f.home, "open", ...scope)
  const wide = await dial()
  const { task } = await wide.tool("task__start", { key: "voice-key-1", text: REQUEST })
  await until(() => builder.prompts.length === 1)

  const spoken = "Answer in one or two short plain sentences without Markdown. Wait only if explicitly asked. " +
    "Leave out task names, ids, keys, tickets and digests unless asked, but never a failure or warning."
  const onRequest = [
    spoken,
    "Call task__wait only when the person explicitly asks you to wait, also in words like tell me when it is done.",
    "For a question about progress or a result, call task__status once and answer now with what is known.",
    "Never change something with another tool instead unless they explicitly agree to exactly that.",
    "For a question about progress or a result, call it once and answer now with what is known",
    "Call it only when the person explicitly asks you to wait, also in words like tell me when it is done.",
    "The model is working. Call task__wait only if the person explicitly asked you to wait and still wants it. " +
      "Otherwise answer now."
  ]
  const always = [
    "not that the work is done. Call task__wait to follow it.",
    "The nextStep of a task says what can happen now. Follow it.",
    "Call it again while nextStep says so.",
    "The model is working. Call task__wait."
  ]
  /** The instructions, both reading tools and the live status have to agree. */
  const hears = async (client: typeof wide, told: readonly string[], untold: readonly string[]): Promise<void> => {
    const tools: Array<{ name: string; description: string }> = (await client.ask("tools/list")).tools
    // Every voice tool says once how to speak. An action also explains how to repeat it safely.
    for (const { description } of tools) expect(description.split(spoken)).toHaveLength(told.includes(spoken) ? 2 : 1)
    const readers = tools.filter(({ name }) => name === "task__status" || name === "task__wait")
    const { tasks: [shown] } = await client.tool("task__status", { task })
    const text = [client.instructions, ...readers.map(({ description }) => description), shown.nextStep].join("\n")
    for (const words of told) expect(text).toContain(words)
    for (const words of untold) expect(text).not.toContain(words)
  }
  await hears(wide, onRequest, always)
  await hears(await dial(studio.agents.get("helper")), always, onRequest)
  await askVoice(f.home, "close")
  await until(wide.isClosed)

  const [id = ""] = String(task).split("@")
  await askVoice(f.home, "focus", ...scope, id, "1")
  const focused = await dial()
  await hears(focused, onRequest, always)
  // A wait that the person does want still brings the result.
  const waiting = focused.tool("task__wait", { task })
  gate.resolve()
  expect(await waiting).toMatchObject({ tasks: [{ task, phase: "review" }] })
})

test("a focus tells how many files the whole change touches, after a restart too, and wider access never does", async () => {
  const agent = { id: "helper", name: "Helper", repository: "orchard", model: "builder", may: ["start"] }
  const f = await desk("home", Date.now, [agent])
  const studio = await f.open()
  const scope = ["orchard", "builder", f.base]
  const mine = await begins(studio, f.base, "builder", "append src/extra.ts export const hidden = 1")
  const other = await begins(studio, f.base)
  type Client = Awaited<ReturnType<typeof attach>>
  const clients: Client[] = []
  const dial = async (path?: string): Promise<Client> => {
    const client = await attach(f.home, path)
    clients.push(client)
    return client
  }
  const [first, second] = [{ task: `${mine}@1` }, { task: `${mine}@2` }] as const

  await askVoice(f.home, "open", ...scope)
  const wide = await dial()
  for (const client of [wide, await dial(studio.agents.get("helper"))]) {
    expect((await client.tool("task__status")).tasks).toHaveLength(2)
    for (const args of [{}, first]) expect(await client.tool("task__status", args)).toMatchObject({ next: null })
    expect(await client.tool("task__wait", first)).toMatchObject({ tasks: [{ phase: "review" }] })
    expect(client.heard()).not.toContain("changedFiles")
  }
  await askVoice(f.home, "close")
  await until(wide.isClosed)

  await askVoice(f.home, "focus", ...scope, mine, "1")
  const live = await dial()
  // A new conversation knows no task name yet, so it asks without one.
  const one = { total: 1, added: 1, modified: 0, deleted: 0 }
  const [ready] = (await live.tool("task__status")).tasks
  expect(ready.changedFiles).toEqual(one)
  for (const name of ["task__status", "task__wait"]) expect((await live.tool(name, first)).tasks).toEqual([ready])
  expect(await live.tool("task__status", { task: `${other}@1` })).toMatchObject({ code: "not_found" })

  // While the next revision has no change of its own, the count of the one before is not shown for it.
  const gate = Promise.withResolvers<void>()
  f.model("builder").reply = async (prompt) => {
    await gate.promise
    return build(prompt)
  }
  expect(await live.tool("task__followup", { key: "voice-key-1", ...first, text: REQUEST })).toEqual({ outcome: "accepted", ...second })
  const [working] = (await live.tool("task__status")).tasks
  expect(working).toMatchObject({ ...second, candidate: null })
  expect(working).not.toHaveProperty("changedFiles")
  const waiting = live.tool("task__wait", second)
  gate.resolve()
  // The follow-up changed one more file. Both count, because the numbers belong to the whole change.
  const two = { total: 2, added: 1, modified: 1, deleted: 0 }
  const [done] = (await waiting).tasks
  expect(done).toMatchObject({ ...second, phase: "review", changedFiles: two })
  // This call still names the revision before.
  const { tasks: [late] } = await live.tool("task__status", first)
  expect(late).toMatchObject({ ...second, phase: "review" })
  expect(late).not.toHaveProperty("changedFiles")

  // The next host has only what was sealed, and its answer is the same to the last field.
  await studio.idle()
  const files = (rowOf(studio, mine) as unknown as TaskRow).candidate?.files ?? ""
  expect(await studio.close()).toBe(true)
  const next = await f.open()
  await askVoice(f.home, "focus", ...scope, mine, "2")
  expect((await (await dial()).tool("task__status")).tasks).toEqual([done])
  expect(await next.close()).toBe(true)
  const log = (): string => readFileSync(join(f.home, "logs/host.jsonl"), "utf8")
  expect(log()).not.toContain("attachment/evidence")

  // The sealed list is damaged while no host runs. The status loses only its count, and the log names no value.
  damage(f.home, files)
  await f.open()
  await askVoice(f.home, "focus", ...scope, mine, "2")
  const hurt = await dial()
  const { changedFiles: _changedFiles, ...rest } = done
  for (const [name, args] of [["task__status", {}], ["task__wait", second]] as const) {
    expect((await hurt.tool(name, args)).tasks).toEqual([rest])
  }
  expect(log().split("attachment/evidence")).toHaveLength(3)

  // Only numbers ever left. No path, no text and no digest of the list came with them.
  for (const text of [...clients.map(({ heard }) => heard()), log()]) expect(text).not.toMatch(/src\/|extra|slug|hidden/)
  for (const { heard } of clients) expect(heard()).not.toContain(files)
})

test("a focus still tells of the last finished change while later turns fail, run or are cut off, until one has its own", async () => {
  const agent = { id: "helper", name: "Helper", repository: "orchard", model: "builder", may: ["start", "followup"] }
  const f = await desk("home", Date.now, [agent])
  let studio = await f.open()
  const builder = f.model("builder")
  const id = await begins(studio, f.base, "builder", `${REQUEST}\nappend src/extra.ts export const extra = 1`)
  const at = (revision: number): string => `${id}@${revision}`
  const sealed = () => {
    const { candidate } = rowOf(studio, id) as unknown as TaskRow
    if (candidate === null) throw new Error("this revision has no change")
    return candidate
  }
  type Client = Awaited<ReturnType<typeof attach>>
  const clients: Client[] = []
  /** A new conversation under new access. */
  const dial = async (kind: "open" | "focus", ...more: string[]): Promise<Client> => {
    await askVoice(f.home, "close")
    await askVoice(f.home, kind, "orchard", "builder", f.base, ...more)
    const client = await attach(f.home)
    clients.push(client)
    return client
  }
  const follow = async (client: Client, revision: number, text: string): Promise<void> => {
    const answer = await client.tool("task__followup", { key: `voice-key-${revision}`, task: at(revision), text })
    expect(answer).toEqual({ outcome: "accepted", task: at(revision + 1) })
  }
  /** Waits for the end of the current turn. A status with its name or without one then says the same. */
  const ended = async (client: Client, revision: number): Promise<Record<string, any>> => {
    const { tasks: [found] } = await client.tool("task__wait", { task: at(revision) })
    expect(found.task).toBe(at(revision))
    for (const args of [{}, { task: at(revision) }]) expect((await client.tool("task__status", args)).tasks).toEqual([found])
    return found
  }
  /** The revision has no change of its own, and the earlier one is told as exactly that. */
  const keeps = (found: Record<string, any>, priorChange: object): void => {
    expect(found.priorChange).toEqual(priorChange)
    expect(found.candidate).toBeNull()
    expect(found).not.toHaveProperty("changedFiles")
    expect(found.nextStep).not.toContain("There is no change.")
  }
  const fail = () => { throw new WorkerError("timeout", "admitted") }

  const first = sealed()
  const prior = { revision: 1, changedFiles: { total: 2, added: 1, modified: 1, deleted: 0 } }
  const live = await dial("focus", id, "1")
  const ready = await ended(live, 1)
  expect(ready).toMatchObject({ phase: "review", changedFiles: prior.changedFiles })
  expect(ready).not.toHaveProperty("priorChange")

  // The follow-up asks for one more file and fails. Everything that revision 1 finished is still there.
  builder.reply = fail
  await follow(live, 1, "append src/later.ts export const later = 1")
  const failed = await ended(live, 2)
  expect(failed).toMatchObject({ phase: "failed", problem: "timeout" })
  keeps(failed, prior)
  // This call still names the revision before.
  const { tasks: [late] } = await live.tool("task__status", { task: at(1) })
  expect(late.task).toBe(at(2))
  expect(late).not.toHaveProperty("priorChange")

  // Wider access and an agent see the same failed task, and neither its status nor any tool speaks of the field.
  for (const other of [await dial("open"), await attach(f.home, studio.agents.get("helper"))]) {
    await other.ask("tools/list")
    const { tasks: [seen] } = await other.tool("task__status", { task: at(2) })
    expect(seen).toMatchObject({ task: at(2), phase: "failed" })
    expect(seen.nextStep).not.toContain("There is no change.")
    expect(other.heard()).not.toContain("priorChange")
  }

  // The next turn is two revisions ahead of the change, and Studio quits while the model works on it.
  builder.reply = (_prompt, signal) => new Promise((_, stop) =>
    signal.addEventListener("abort", () => stop(new WorkerError("cancelled", "admitted"))))
  const second = await dial("focus", id, "2")
  await follow(second, 2, "Please try again.")
  await until(() => builder.prompts.length === 3)
  const [working] = (await second.tool("task__status")).tasks
  expect(working.task).toBe(at(3))
  keeps(working, prior)
  expect(await studio.close()).toBe(true)
  studio = await f.open()
  const back = await dial("focus", id, "3")
  const cut = await ended(back, 3)
  expect(cut.phase).toBe("failed")
  keeps(cut, prior)
  // One prompt for each message. Neither a failure nor the restart tried again by itself.
  expect(builder.prompts).toHaveLength(3)

  // This turn ends well. Its change is the first one with the new file beside it, and only that is counted.
  builder.reply = build
  await follow(back, 3, "Once more, please.")
  const done = await ended(back, 4)
  const last = sealed()
  expect(done).toMatchObject({ phase: "review", candidate: last.digest })
  expect(done.changedFiles).toEqual({ total: 3, added: 2, modified: 1, deleted: 0 })
  expect(done).not.toHaveProperty("priorChange")
  expect(git(f.project, "diff", "--name-only", first.tree, last.tree)).toBe("src/later.ts")

  // From now on it is the one that a failure keeps. Once its sealed list is damaged, nothing older stands in for it.
  builder.reply = fail
  await follow(back, 4, "Now document it.")
  keeps(await ended(back, 5), { revision: 4, changedFiles: done.changedFiles })
  expect(await studio.close()).toBe(true)
  damage(f.home, last.files)
  studio = await f.open()
  const hurt = await ended(await dial("focus", id, "5"), 5)
  expect(hurt).toMatchObject({ phase: "failed", candidate: null })
  for (const field of ["priorChange", "changedFiles"]) expect(hurt).not.toHaveProperty(field)
  expect(hurt.nextStep).not.toContain("There is no change.")

  const log = readFileSync(join(f.home, "logs/host.jsonl"), "utf8")
  for (const text of [...clients.map(({ heard }) => heard()), log]) expect(text).not.toMatch(/src\/|export const/)
})

test("a focus opens only on the task exactly as it is now and never on the whole repository instead", async () => {
  const f = await desk()
  const studio = await f.open()
  const mine = await begins(studio, f.base)
  const elsewhere = await begins(studio, f.base, "backup")
  await act(studio, "revise", { text: REQUEST, route: "builder" }, { task: mine, revision: 1 })

  const scope = ["orchard", "builder", f.base]
  const { invalid_task: invalid, task_changed: changed, task_unavailable: gone } = VOICE_PROBLEMS
  const refusals: Array<[words: string[], problem: string]> = [
    // The person looked at revision 1. A later one than the current is no better.
    [[...scope, mine, "1"], changed], [[...scope, mine, "3"], changed],
    [[...scope, elsewhere, "1"], gone], [[...scope, "nobody", "1"], gone], [[...scope, "orchard", "1"], gone],
    [["orchard", "backup", f.base, mine, "2"], gone],
    [["orchard", "second", f.base, mine, "2"], VOICE_PROBLEMS.model_unavailable],
    [["nowhere", "builder", f.base, mine, "2"], VOICE_PROBLEMS.repository_unavailable],
    [["orchard", "builder", "0".repeat(40), mine, "2"], VOICE_PROBLEMS.head_moved],
    [[...scope, `${mine}@2`, "2"], invalid], [[...scope, "", "2"], invalid],
    ...["", "0", "02", "2.0", "2e0", " 2", "0x2", "-2", "9007199254740992"]
      .map((revision): [string[], string] => [[...scope, mine, revision], invalid])
  ]
  for (const [words, problem] of refusals) {
    const answer = await askVoice(f.home, "focus", ...words).then(() => "opened", (error: unknown) => String(error))
    expect([words, answer]).toEqual([words, `VoiceError: ${problem}`])
  }
  expect(await cli(f.home, "voice-focus", ...scope, mine)).toMatchObject({ code: 2, out: "" })
  expect(await cli(f.home, "voice-focus", ...scope, mine, "1")).toEqual({ code: 1, out: "", err: `${changed}\n` })
  expect(await askVoice(f.home, "status")).toEqual(CLOSED)
  expect(await askVoice(f.home, "focus", ...scope, mine, "2")).toMatchObject({ active: true, focus: { task: mine, revision: 2 } })
})

test("a focus ends for good with its task, its time or its commit and leaves nothing else open", async () => {
  let skipped = 0
  const f = await desk("home", () => Date.now() + skipped)
  const studio = await f.open()
  const mine = await begins(studio, f.base)
  // It stays on the same repository, commit and model, so wider access would show it.
  await begins(studio, f.base)
  const focus = (revision: number) => askVoice(f.home, "focus", "orchard", "builder", f.base, mine, String(revision))
  const move = (route: string, revision: number) => act(studio, "revise", { text: REQUEST, route }, { task: mine, revision })
  const isOver = async (live: Awaited<ReturnType<typeof attach>>): Promise<void> => {
    await until(live.isClosed)
    expect(await askVoice(f.home, "status")).toEqual(CLOSED)
    expect(await raw(join(f.home, "run", VOICE_SOCKET), `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`)).toBe("")
  }

  await focus(1)
  const first = await attach(f.home)
  await move("backup", 1)
  await isOver(first)
  await expect(focus(2)).rejects.toThrow(VOICE_PROBLEMS.task_unavailable)
  // The task comes back, and the access does not.
  await move("builder", 2)
  expect(await askVoice(f.home, "status")).toEqual(CLOSED)

  await focus(3)
  const second = await attach(f.home)
  // The greeting ends with a notification. If time ran out before the host read it, the host would hang up
  // without a reply to the next call. This answer proves that it was read.
  expect(await second.tool("task__status")).toMatchObject({ tasks: [{ task: `${mine}@3` }] })
  skipped = VOICE_MS
  expect(await second.tool("task__followup", { key: "voice-key-1", task: `${mine}@3`, text: "Too late" }))
    .toMatchObject({ code: -32001 })
  await isOver(second)
  expect(rowOf(studio, mine)).toMatchObject({ revision: 3, text: REQUEST })

  await focus(3)
  const third = await attach(f.home)
  git(f.project, "commit", "--quiet", "--message", "mine")
  await isOver(third)

  const lines = voiceLines(f.home)
  expect(lines.filter(({ event }) => event === "voice.ended").map(({ code }) => code))
    .toEqual(["task_unavailable", "expired", "head_moved"])
  expect(JSON.stringify(lines)).not.toContain(mine)
})

test("inspect tells whether a task status was read through this access, and voice-status stays as it was", async () => {
  const agent = { id: "helper", name: "Helper", repository: "orchard", model: "builder", may: ["start"] }
  const f = await desk("home", Date.now, [agent])
  const studio = await f.open()
  const run = (...words: string[]) => cli(f.home, ...words)
  const scope = ["orchard", "builder", f.base]
  const id = await begins(studio, f.base)
  const task = `${id}@1`

  // Without access there is nothing to tell, so both commands print the same line.
  const closed = await run("voice-status")
  expect(JSON.parse(closed.out)).toMatchObject(CLOSED)
  expect(closed.out).not.toContain("statusChecked")
  expect(await run("voice-inspect")).toEqual(closed)
  expect(await run("voice-inspect", "now")).toMatchObject({ code: 2, out: "" })

  const opened = await run("voice-open", ...scope)
  const shown = JSON.parse(opened.out)
  expect(shown).not.toHaveProperty("statusChecked")
  // Exactly the line of `voice-status` with one more field at its end.
  const inspected = (statusChecked: boolean) =>
    ({ code: 0, out: `${JSON.stringify({ ...shown, statusChecked })}\n`, err: "" })
  expect(await run("voice-inspect")).toEqual(inspected(false))

  // A connection, its list of tools, a wait and every refused call are no status. Neither is what others read.
  const client = await attach(f.home)
  expect(await client.ask("ping")).toEqual({})
  expect((await client.ask("tools/list")).tools).toHaveLength(7)
  const quiet: Array<[name: string, args: object, answer: object]> = [
    ["wait", { task }, { tasks: [{ task, phase: "review" }] }],
    ["wait", { task: "elsewhere@1" }, { code: "not_found" }],
    ["status", { task: "elsewhere@1" }, { code: "not_found" }],
    ["status", { task, after: "a" }, { code: "invalid_payload" }],
    ["status", { page: "2" }, { code: "invalid_payload" }],
    ["text", { task }, { message: "Unknown tool" }]
  ]
  for (const [name, args, answer] of quiet) expect(await client.tool(`task__${name}`, args)).toMatchObject(answer)
  const helper = await attach(f.home, studio.agents.get("helper"))
  expect(await helper.tool("task__status")).toMatchObject({ tasks: [{ task }] })
  expect(await run("voice-status")).toEqual(opened)
  expect(await run("voice-inspect")).toEqual(inspected(false))

  expect(await client.tool("task__status")).toMatchObject({ tasks: [{ task, phase: "review" }] })
  expect(await run("voice-inspect")).toEqual(inspected(true))
  // It is no second hour, and the older command knows nothing of it.
  expect(await run("voice-status")).toEqual(opened)
  // The client leaves. What happened during this access stays true, so it says nothing about a live connection.
  client.socket.destroy()
  await until(() => voiceLines(f.home).some(({ event }) => event === "voice.disconnected"))
  expect(await run("voice-inspect")).toEqual(inspected(true))

  // The next access starts over, and so does the one after it.
  expect(await run("voice-close")).toEqual(closed)
  expect(await run("voice-inspect")).toEqual(closed)
  const focused = JSON.parse((await run("voice-focus", ...scope, id, "1")).out)
  expect(focused).not.toHaveProperty("statusChecked")
  const inspect = async () => JSON.parse((await run("voice-inspect")).out)
  expect(await inspect()).toEqual({ ...focused, statusChecked: false })
  const second = await attach(f.home)
  expect(await second.tool("task__status", { task })).toMatchObject({ tasks: [{ task }] })
  expect(await inspect()).toEqual({ ...focused, statusChecked: true })
  await run("voice-close")
  await run("voice-open", ...scope)
  expect(await inspect()).toMatchObject({ active: true, statusChecked: false })

  // Nothing of it reaches the client or the log.
  for (const text of [client.heard(), second.heard(), readFileSync(join(f.home, "logs/host.jsonl"), "utf8")]) {
    expect(text).not.toContain("statusChecked")
  }
  expect(new Set(voiceLines(f.home).map(({ event }) => event)))
    .toEqual(new Set(["voice.opened", "voice.connected", "voice.disconnected", "voice.ended"]))
})

test("access never outlives its host, however the host ends", async () => {
  const f = await desk()
  const studio = await f.open()
  await askVoice(f.home, "open", "orchard", "builder", f.base)
  const live = await attach(f.home)
  expect(await studio.close()).toBe(true)
  await until(live.isClosed)
  expect(readdirSync(join(f.home, "run"))).toEqual(["identity.json"])
  const stopped = await cli(f.home, "voice-status")
  expect([stopped.code, stopped.out, stopped.err.startsWith("Studio is not running. ")]).toEqual([1, "", true])
  await f.open()
  expect(await askVoice(f.home, "status")).toEqual(CLOSED)

  // A killed host leaves its sockets behind, and the next one starts over them.
  const place = makePlace()
  cleanups.push(place.remove)
  const killed = await launch(place.home, place.project, 0)
  cleanups.push(killed.kill)
  const page = await Peer.native(killed.socket, killed.tokens.native)
  await page.until(() => page.row("route", "builder")?.ready === true && page.row("repo", "orchard")?.ready === true)
  expect(await askVoice(place.home, "open", "orchard", "builder", place.base)).toMatchObject({ active: true })
  await killed.kill()
  expect(readdirSync(join(place.home, "run"))).toContain(VOICE_SOCKET)
  const next = await launch(place.home, place.project, 0)
  cleanups.push(next.kill)
  expect(await askVoice(place.home, "status")).toEqual(CLOSED)
})

test("nothing that ChatGPT sends can open, change or close access", async () => {
  const f = await desk()
  await f.open()
  const [control, socket] = [join(f.home, "run", VOICE_CONTROL), join(f.home, "run", VOICE_SOCKET)]
  const line = (words: unknown): string => `${JSON.stringify(words)}\n`
  expect(await raw(socket, line(["open", "orchard", "builder", f.base]))).toBe("")
  expect(await askVoice(f.home, "status")).toEqual(CLOSED)

  const opened = await askVoice(f.home, "open", "orchard", "builder", f.base)
  expect(opened).toMatchObject({ active: true, model: "builder" })
  const live = await attach(f.home)
  const focus = ["focus", "orchard", "builder", f.base, "task-1"]
  for (const words of [["close"], ["open", "orchard", "backup", f.base], [...focus, "1"]]) live.socket.write(line(words))
  await until(() => live.heard().split("Invalid request").length === 4)
  expect(await askVoice(f.home, "status")).toEqual(opened)

  // The control socket takes only its own commands and never more than one line.
  for (const words of [
    null, "status", {}, { 0: "status" }, [], ["open"], ["status", "now"], ["inspect", "now"], ["close", 1], ["toString"],
    ["focus"], focus, [...focus, 1], [...focus, "1", "now"], ["open", ...focus.slice(1), "1"]
  ]) {
    expect(JSON.parse(await raw(control, line(words)))).toEqual({ ok: false, code: "invalid" })
  }
  expect(JSON.parse(await raw(control, "{\n"))).toEqual({ ok: false, code: "invalid" })
  expect(JSON.parse(await raw(control, line(["status"]) + line(["close"])))).toEqual({ ok: false, code: "invalid" })
  expect(await raw(control, "x".repeat(MAX_CONTROL_BYTES + 1))).toBe("")
  expect(await askVoice(f.home, "status")).toEqual(opened)
  expect(live.isClosed()).toBe(false)
})

/** Starts the host of a desk again. The builder's first check ends when the test says so, or with the host. */
async function restart(f: Awaited<ReturnType<typeof desk>>, running: Studio) {
  await running.close()
  const probe = Promise.withResolvers<void>()
  let checks = 0
  f.model("builder").inspect = (signal) => {
    checks += 1
    signal.addEventListener("abort", () => probe.reject(new WorkerError("cancelled")))
    return probe.promise
  }
  return { checks: () => checks, probe, studio: await f.open(true) }
}
/** The host's own answer to one command. A refusal is a value too, so a test can look at it later. */
const control = async (home: string, ...words: string[]) =>
  JSON.parse(await raw(join(home, "run", VOICE_CONTROL), `${JSON.stringify(words)}\n`))
/** True if there is still no answer after far more time than a read of the repository takes. */
const isWaiting = (answer: Promise<unknown>): Promise<boolean> =>
  Promise.race([answer.then(() => false), Bun.sleep(500).then(() => true)])

test("access asked for right after the start waits for the first check of its model, and only one attempt opens", async () => {
  const f = await desk()
  let studio = await f.open()
  const task = await begins(studio, f.base)
  const sent = f.model("builder").prompts.length
  const scope = ["orchard", "builder", f.base]
  const shown = { active: true, repository: "orchard", model: "builder", base: f.base }
  const attempts: Array<[words: string[], state: object]> = [
    [["open", ...scope], shown], [["focus", ...scope, task, "1"], { ...shown, focus: { task, revision: 1 } }]
  ]
  for (const [words, state] of attempts) {
    const held = await restart(f, studio)
    studio = held.studio
    const both = [control(f.home, ...words), control(f.home, ...words)]
    expect(await isWaiting(Promise.race(both))).toBe(true)
    expect(await control(f.home, "status")).toEqual({ ok: true, state: CLOSED })

    held.probe.resolve()
    const answers = await Promise.all(both)
    const opened = answers.find(({ ok }) => ok)
    expect(opened).toMatchObject({ state })
    expect(answers).toContainEqual({ ok: false, code: "already_open" })
    expect(await control(f.home, "status")).toEqual(opened)
    expect(held.checks()).toBe(1)
  }
  expect(f.model("builder").prompts).toHaveLength(sent)
})

test("access that waits for a model check is refused after a failed check, a close or a new commit", async () => {
  const f = await desk()
  let studio = await f.open()
  type Held = Awaited<ReturnType<typeof restart>>
  const endings: Array<[code: string, finish: (held: Held) => unknown]> = [
    // Its alternate is ready and still does not count.
    ["model_unavailable", ({ probe }) => probe.reject(new WorkerError("client_unavailable"))],
    ["unavailable", async ({ probe }) => {
      expect(await control(f.home, "close")).toEqual({ ok: true, state: CLOSED })
      probe.resolve()
    }],
    // The host gets no chance to notice the commit by itself. Only a read after the check can find it.
    ["head_moved", ({ probe }) => {
      git(f.project, "commit", "--quiet", "--message", "mine")
      probe.resolve()
    }]
  ]
  for (const [code, finish] of endings) {
    const held = await restart(f, studio)
    studio = held.studio
    const waiting = control(f.home, "open", "orchard", "builder", f.base)
    expect(await isWaiting(waiting)).toBe(true)
    await finish(held)
    expect(await waiting).toEqual({ ok: false, code })
    expect(await control(f.home, "status")).toEqual({ ok: true, state: CLOSED })
    expect(held.checks()).toBe(1)
  }
})

test("a model check that takes too long refuses only the access that needs it, and its late end opens nothing", async () => {
  const f = await desk()
  const { checks, probe, studio } = await restart(f, await f.open())
  const open = (model: string) => control(f.home, "open", "orchard", model, f.base)
  const slow = open("builder")
  expect(await isWaiting(slow)).toBe(true)
  const other = await open("backup")
  expect(other).toMatchObject({ ok: true, state: { active: true, model: "backup" } })
  expect(await isWaiting(slow)).toBe(true)

  // The host answers by itself while the check still runs. This takes its whole limit of 15 seconds.
  expect(await slow).toEqual({ ok: false, code: "unavailable" })
  expect(await control(f.home, "status")).toEqual(other)
  await control(f.home, "close")
  probe.resolve()
  await studio.idle()
  expect(await control(f.home, "status")).toEqual({ ok: true, state: CLOSED })
  expect(await open("builder")).toMatchObject({ ok: true, state: { active: true, model: "builder" } })
  expect(checks()).toBe(1)
})

/** The two sockets alone, with a repository that is read only when the test says so. */
async function bench(
  lifetimeMs?: number, view: VoiceOptions["view"] = () => ({ rows: [] }),
  submit: FrameClient["submit"] = () => Promise.reject(new Error("not used")),
  cloudExit?: VoiceOptions["cloudExit"], now: VoiceOptions["now"] = Date.now,
  cloudPaused?: VoiceOptions["cloudPaused"]
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-voice-")))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "run"), { mode: 0o700 })
  const gate = Promise.withResolvers<void>()
  /** The id of the grant behind every connection. Only the host itself knows it. */
  const grants: string[] = []
  let reads = 0
  const voice = await openVoice({
    control: join(home, "run", VOICE_CONTROL), socket: join(home, "run", VOICE_SOCKET), now,
    monitor: openMonitor(join(home, "logs")), lifetimeMs,
    refresh: () => {
      reads += 1
      return gate.promise
    },
    problem: () => null, view, cloudExit, ...(cloudPaused === undefined ? {} : { cloudPaused }),
    frame: (grant) => {
      grants.push(grant)
      return { submit }
    }
  })
  cleanups.push(() => voice.close())
  return { gate, grants, home, reads: () => reads }
}
const SCOPE = ["open", "orchard", "builder", "a".repeat(40)] as const
/** A task in this scope that has no work and no change yet. */
const TASK: Task = {
  id: "task-1", rev: 1, at: 0, revision: 1, updated: 0, text: "Private words", branch: "smithers/task-1",
  plan: { repo: SCOPE[1], base: SCOPE[3], route: { id: SCOPE[2], provider: "anthropic" }, requirements: [] },
  seed: null, stopRequested: false, problem: null, note: null, runs: [], candidate: null, proofs: [],
  decision: null, applied: null
}

test("a close wins over an open that is still in progress, and only one open succeeds", async () => {
  const { gate, home, reads } = await bench()
  const first = askVoice(home, ...SCOPE)
  // Kept as a value, because it is refused long before the test looks at it.
  const refused = first.then(() => "opened", (error: unknown) => String(error))
  await until(() => reads() === 1)
  expect(await askVoice(home, "close")).toEqual(CLOSED)
  // This caller leaves, so nobody would learn that access is open.
  const gone = connect(join(home, "run", VOICE_CONTROL))
  gone.on("error", () => {})
  gone.write(`${JSON.stringify(SCOPE)}\n`)
  await until(() => reads() === 2)
  gone.destroy()
  await Bun.sleep(100)

  gate.resolve()
  expect(await refused).toBe("VoiceError: Studio did not confirm this. Check voice-status before you try again.")
  expect(await askVoice(home, "status")).toEqual(CLOSED)

  const both = await Promise.allSettled([askVoice(home, ...SCOPE), askVoice(home, ...SCOPE)])
  expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"])
  expect(voiceLines(home)).toEqual([{ event: "voice.opened" }])
})

test("a focus is compared once the repository was read, and a workspace that cannot be read ends it", async () => {
  const task = TASK
  let revision = 1
  let isReadable = true
  const { gate, home, reads } = await bench(undefined, () => {
    if (!isReadable) throw new Error("Private words")
    return { rows: [{ table: "task", id: task.id, rev: 1, row: taskRow({ ...task, revision }) }] }
  })
  const focus = (seen: string) => askVoice(home, "focus", ...SCOPE.slice(1), task.id, seen)
  const early = focus("1").then(() => "opened", (error: unknown) => String(error))
  await until(() => reads() === 1)
  revision = 2
  gate.resolve()
  expect(await early).toBe(`VoiceError: ${VOICE_PROBLEMS.task_changed}`)
  expect(await askVoice(home, "status")).toEqual(CLOSED)

  expect(await focus("2")).toMatchObject({ active: true, focus: { task: task.id, revision: 2 } })
  const live = await attach(home)
  revision = 3
  expect(await live.tool("task__status")).toMatchObject({ tasks: [{ task: "task-1@3" }] })
  isReadable = false
  expect(await askVoice(home, "status")).toEqual(CLOSED)
  await until(live.isClosed)
  await expect(focus("3")).rejects.toThrow(VOICE_PROBLEMS.task_unavailable)
  isReadable = true
  expect(await askVoice(home, "status")).toEqual(CLOSED)
  expect(readFileSync(join(home, "logs/host.jsonl"), "utf8")).not.toContain("Private")
})

test("an empty list is a status too, and a call that finds its access gone marks no grant", async () => {
  let route: string | null = null
  const { gate, home } = await bench(undefined, () => ({
    rows: route === null ? [] : [{
      table: "task", id: TASK.id, rev: 1,
      row: taskRow({ ...TASK, plan: { ...TASK.plan, route: { ...TASK.plan.route, id: route } } })
    }]
  }))
  gate.resolve()
  const inspect = () => askVoice(home, "inspect")
  const opened = await askVoice(home, ...SCOPE)
  if (!opened.active) throw new Error("access did not open")
  const first = await attach(home)
  expect(await inspect()).toEqual({ ...opened, statusChecked: false })
  expect(await first.tool("task__status")).toMatchObject({ tasks: [], next: null })
  expect(await inspect()).toEqual({ ...opened, statusChecked: true })
  expect(await askVoice(home, "status")).toEqual(opened)
  await askVoice(home, "close")
  await until(first.isClosed)

  route = SCOPE[2]
  const focus = () => askVoice(home, "focus", ...SCOPE.slice(1), TASK.id, "1")
  await focus()
  const second = await attach(home)
  expect(await second.ask("ping")).toEqual({})
  const heardBefore = second.heard()
  // The task leaves the scope and nobody has told the session yet. Only the read of this call finds out.
  route = "backup"
  second.send({ id: "late", method: "tools/call", params: { name: "task__status", arguments: {} } })
  await until(second.isClosed)
  expect(second.heard()).toBe(heardBefore)
  expect(await inspect()).toEqual(CLOSED)
  route = SCOPE[2]
  const renewed = await focus()
  if (!renewed.active) throw new Error("access did not open again")
  expect(await inspect()).toEqual({ ...renewed, statusChecked: false })
})

test("a host from before inspect gives its own exit code, and voice-status still works there", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-voice-")))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "run"), { mode: 0o700 })
  const path = join(home, "run", VOICE_CONTROL)
  const asked: string[] = []
  // It answers as that host does. The command line first looks whether a host runs, and this socket stands in for both.
  const older = createServer((peer) => {
    peer.on("error", () => {})
    peer.on("data", (chunk: Buffer) => {
      const [action = ""] = JSON.parse(chunk.toString())
      asked.push(action)
      peer.end(`${JSON.stringify(action === "status" ? { ok: true, state: CLOSED } : { ok: false, code: "invalid" })}\n`)
    })
  })
  cleanups.push(() => void older.close())
  await new Promise<void>((done) => void older.listen(path, done))
  writeFileSync(join(home, "run/session.json"), JSON.stringify({ socket: path }))

  expect(await cli(home, "voice-inspect")).toEqual({ code: 2, out: "", err: `${VOICE_PROBLEMS.not_inspectable}\n` })
  // Nothing was tried again or answered from something else. The caller decides whether to ask the older question.
  expect(asked).toEqual(["inspect"])
  const { code, out } = await cli(home, "voice-status")
  expect([code, JSON.parse(out).active]).toEqual([0, false])
  // Another refusal keeps its own words.
  await expect(askVoice(home, "close")).rejects.toThrow(VOICE_PROBLEMS.invalid)
})

test("only a focus can suggest a view, and only of its own task as it is now", async () => {
  let revision = 1
  let route: string = SCOPE[2]
  let isWaiting = false
  const sent: SubmitFrame[] = []
  const first = new Map<string, string>()
  // The catalog keeps suggestions and has its own tests. This one judges them as the contract says and records nothing else.
  const submit: FrameClient["submit"] = async (frame) => {
    sent.push(frame)
    const { expect: seen, payload, req } = frame
    const accepted = { t: "accepted", req, run: TASK.id, seq: 1 } as const
    if (first.get(req) === JSON.stringify([payload, seen])) return accepted
    if (seen?.revision !== revision) return { t: "refused", req, code: "stale_subject", detail: "The task changed." }
    if (isWaiting) return { t: "refused", req, code: "busy", detail: "Current work must end first." }
    isWaiting = true
    first.set(req, JSON.stringify([payload, seen]))
    return accepted
  }
  const saved = "activity,branch"
  const { gate, home } = await bench(undefined, () => ({
    rows: [
      // The person's own view has the id of the task. It must never reach ChatGPT.
      { table: "layouts", id: TASK.id, rev: 3, row: { id: TASK.id, rev: 3, blocks: saved, previous: "", suggestion: null } },
      { table: "task", id: "task-2", rev: 1, row: taskRow({ ...TASK, id: "task-2" }) },
      {
        table: "task", id: TASK.id, rev: 1,
        row: taskRow({ ...TASK, revision, plan: { ...TASK.plan, route: { ...TASK.plan.route, id: route } } })
      }
    ]
  }), submit)
  gate.resolve()
  const change = { key: "voice-key-1", task: `${TASK.id}@1`, blocks: "proofs,changes" }

  // Wider access sees the same task and has no such tool.
  await askVoice(home, ...SCOPE)
  const wide = await attach(home)
  expect((await wide.tool("task__status")).tasks).toHaveLength(2)
  expect(JSON.stringify(await wide.ask("tools/list"))).not.toContain("suggest_view")
  expect(await wide.tool("task__suggest_view", change)).toMatchObject({ message: "Unknown tool" })
  await askVoice(home, "close")
  await until(wide.isClosed)

  await askVoice(home, "focus", ...SCOPE.slice(1), TASK.id, "1")
  const live = await attach(home)
  const suggest = (more: object = {}) => live.tool("task__suggest_view", { ...change, ...more })
  for (const task of ["task-2@1", "elsewhere@1"]) expect(await suggest({ task })).toMatchObject({ code: "not_found" })
  for (const blocks of ["", "checks,changes", "proofs, changes", "proofs,proofs"]) {
    expect(await suggest({ blocks })).toMatchObject({ code: "invalid_payload", outcome: "refused" })
  }
  expect(sent).toEqual([])

  const accepted = { outcome: "accepted", task: change.task }
  expect(await suggest()).toEqual(accepted)
  expect(sent.map(({ req, ...frame }) => [/^mcp-[0-9a-f]{64}$/.test(req), frame])).toEqual([[true, {
    t: "submit", tag: "task.suggest", payload: { blocks: change.blocks }, expect: { task: TASK.id, revision: 1 }
  }]])
  const busy = await suggest({ key: "voice-key-2", blocks: "changes" })
  expect(busy).toMatchObject({ code: "busy", operation: "suggest_view", outcome: "refused" })
  expect(busy.detail).toContain("choose Use view or Dismiss")

  // The person dismisses it and corrects the task. The name from before is old then, and a repeat keeps its answer.
  isWaiting = false
  revision = 2
  expect(await suggest()).toEqual(accepted)
  expect(await suggest({ key: "voice-key-3" })).toMatchObject({ code: "stale_subject", outcome: "refused" })
  expect(sent.at(-1)?.expect).toEqual({ task: TASK.id, revision: 1 })
  expect(isWaiting).toBe(false)
  expect((await live.tool("task__status")).tasks).toMatchObject([{ task: `${TASK.id}@2` }])
  expect(await suggest({ key: "voice-key-4", task: `${TASK.id}@2` })).toEqual({ ...accepted, task: `${TASK.id}@2` })
  expect(new Set(sent.map(({ tag }) => tag))).toEqual(new Set(["task.suggest"]))
  for (const secret of [saved, "layouts", TASK.text]) expect(live.heard()).not.toContain(secret)
  expect(readFileSync(join(home, "logs/host.jsonl"), "utf8")).not.toContain(change.blocks)

  // The task leaves the scope and nobody has told the session yet. The call finds out by itself and sends nothing.
  const before = sent.length
  route = "backup"
  live.send({
    id: "late", method: "tools/call",
    params: { name: "task__suggest_view", arguments: { ...change, key: "voice-key-5", task: `${TASK.id}@2` } }
  })
  await until(live.isClosed)
  expect(sent).toHaveLength(before)
  expect(await askVoice(home, "status")).toEqual(CLOSED)
})

test("a shared cloud result is gone for good once its task has another change, even if the old one returns", async () => {
  // A real row, so only the field that a case changes is different.
  const f = await desk()
  const studio = await f.open()
  const id = await begins(studio, f.base)
  const row = structuredClone(rowOf(studio, id)) as JsonObject
  const candidate = row.candidate as JsonObject
  const confirmation = "c".repeat(64)
  let shown: JsonObject = row
  let verify: () => number | null = () => 7
  const { gate, home } = await bench(
    undefined, () => ({ rows: [{ table: "task", id, rev: 1, row: shown }] }), undefined, () => verify()
  )
  gate.resolve()
  const { expiresAt } = await askVoice(home, "focus", "orchard", "builder", f.base, id, "1")
  const live = await attach(home)
  const status = async () => (await live.tool("task__status")).tasks[0]
  const seen = [id, "1", confirmation, String(expiresAt)]
  const look = () => control(home, "preview-cloud", ...seen)
  // One look is enough for every share here. Its ticket stands for this result on this access and not for a moment.
  const { preview: { ticket } } = await look()
  const share = () => control(home, "share-cloud", ...seen, ticket)
  const refusal = { ok: false, code: "cloud_unavailable" }

  // A record that cannot be verified is refused, and the reason stays here.
  for (const failing of [() => null, () => { throw new Error("Private words") }]) {
    verify = failing
    expect([await look(), await share()]).toEqual([refusal, refusal])
  }
  verify = () => 7
  expect(await status()).not.toHaveProperty("manualCloud")

  const others: JsonObject[] = [
    { ...row, revision: 2 },
    { ...row, candidate: { ...candidate, digest: "d".repeat(64) } },
    { ...row, candidate: { ...candidate, tree: "e".repeat(40) } }
  ]
  for (const other of others) {
    expect(await share()).toEqual(await control(home, "status"))
    expect((await status()).manualCloud).toEqual({ revision: 1, historical: true, code: 7 })
    shown = other
    expect(await status()).not.toHaveProperty("manualCloud")
    // The verifier would accept it again, but the person has not.
    shown = row
    expect(await status()).not.toHaveProperty("manualCloud")
  }

  // The task can also change during the read. The code then belongs to the change before, so it goes nowhere.
  const during = (next: JsonObject) => (): number => {
    shown = next
    return 7
  }
  const [moved = row] = others
  verify = during(moved)
  for (const ask of [look, share]) {
    expect(await ask()).toEqual(refusal)
    expect(shown).toBe(moved)
    shown = row
  }
  expect(await status()).not.toHaveProperty("manualCloud")
  verify = () => 7
  expect(await share()).toMatchObject({ ok: true })
  verify = during(moved)
  expect(await status()).not.toHaveProperty("manualCloud")
  expect(shown).toBe(moved)
  shown = row
  verify = () => 7
  expect(await status()).not.toHaveProperty("manualCloud")

  // The record is asked on every status, so a result that is lost later is not told from memory.
  expect(await share()).toMatchObject({ ok: true })
  verify = () => null
  expect(await status()).not.toHaveProperty("manualCloud")
  expect(live.isClosed()).toBe(false)

  // Access that ends during the read is no success either.
  verify = during({ ...row, plan: { ...(row.plan as JsonObject), repo: "elsewhere" } })
  expect(await share()).toEqual({ ok: false, code: "cloud_unavailable" })
  expect(await control(home, "status")).toEqual({ ok: true, state: CLOSED })
  for (const text of [live.heard(), readFileSync(join(home, "logs/host.jsonl"), "utf8")]) {
    for (const secret of [confirmation, ticket, "Private words"]) expect(text).not.toContain(secret)
  }
})

test("a ticket stands for one cloud result on one grant, even if the next grant ends at the very same moment", async () => {
  const f = await desk()
  const studio = await f.open()
  const id = await begins(studio, f.base)
  const row = structuredClone(rowOf(studio, id)) as JsonObject
  const { digest, tree } = row.candidate as JsonObject
  const confirmation = "c".repeat(64)
  let shown: JsonObject = row
  let verify: () => number | null = () => 7
  // This clock stands still, so every grant of an hour ends at the same millisecond.
  const at = Date.now()
  const { gate, grants, home } = await bench(
    undefined, () => ({ rows: [{ table: "task", id, rev: 1, row: shown }] }), undefined, () => verify(), () => at
  )
  gate.resolve()
  const focus = () => askVoice(home, "focus", "orchard", "builder", f.base, id, "1")
  const opened = await focus()
  const seen = [id, "1", confirmation, String(opened.expiresAt)]
  const look = () => control(home, "preview-cloud", ...seen)
  const share = (ticket: string) => control(home, "share-cloud", ...seen, ticket)
  /** Made as the host makes it for the newest connection, so a case can also name a ticket that no look gives out. */
  const ticketOf = (code: number): string => createHash("sha256").update(JSON.stringify([
    "cloud-preview-v1", grants.at(-1), opened.expiresAt,
    JSON.stringify(["orchard", id, 1, f.base, digest, tree]), confirmation, code
  ])).digest("hex")
  /** What a status tells of the cloud result, or undefined. */
  const told = async ({ tool }: Awaited<ReturnType<typeof attach>>): Promise<unknown> =>
    (await tool("task__status")).tasks[0].manualCloud
  const log = (): string => readFileSync(join(home, "logs/host.jsonl"), "utf8")
  const shared = { ok: true, state: opened }
  const refusal = { ok: false, code: "cloud_unavailable" }
  const first = await attach(home)

  // A look answers with the usual state and two more values. It leaves no line in the log and counts as no status.
  const before = log()
  const ticket = ticketOf(7)
  for (let repeat = 0; repeat < 2; repeat++) expect(await look()).toEqual({ ...shared, preview: { ticket, code: 7 } })
  expect(await control(home, "inspect")).toEqual({ ok: true, state: { ...opened, statusChecked: false } })
  expect(log()).toBe(before)
  expect(await told(first)).toBeUndefined()
  for (const words of [
    ["preview-cloud"], ["preview-cloud", ...seen.slice(0, -1)], ["preview-cloud", ...seen, ticket],
    // The first one is the share from before there were tickets.
    ["share-cloud", ...seen], ["share-cloud", ...seen, ticket, ticket]
  ]) {
    expect([words, await control(home, ...words)]).toEqual([words, refusal])
  }

  expect(await share(ticket)).toEqual(shared)
  expect(await told(first)).toEqual({ revision: 1, historical: true, code: 7 })
  // The record reads another code now. The person has not seen that one, so ChatGPT learns neither.
  verify = () => 8
  expect(await told(first)).toBeUndefined()
  expect(await share(ticket)).toEqual(refusal)
  const changed = ticketOf(8)
  expect(await look()).toEqual({ ...shared, preview: { ticket: changed, code: 8 } })
  expect(await told(first)).toBeUndefined()
  expect(await share(changed)).toEqual(shared)
  expect(await told(first)).toEqual({ revision: 1, historical: true, code: 8 })

  // These are no exit codes of a finished command, so not even their exact tickets share them.
  for (const code of [124, 255, -1]) {
    verify = () => code
    expect([code, await look(), await share(ticketOf(code))]).toEqual([code, refusal, refusal])
  }
  expect(await told(first)).toBeUndefined()

  // Another command replaces the access. Nothing that the person can see differs, and only the ticket tells them apart.
  verify = () => 7
  await askVoice(home, "close")
  await until(first.isClosed)
  expect(await focus()).toEqual(opened)
  expect(await share(ticket)).toEqual(refusal)
  const second = await attach(home)
  expect(await told(second)).toBeUndefined()
  const renewed = ticketOf(7)
  expect(renewed).not.toBe(ticket)
  expect(await look()).toEqual({ ...shared, preview: { ticket: renewed, code: 7 } })
  expect(await share(renewed)).toEqual(shared)
  expect(await told(second)).toEqual({ revision: 1, historical: true, code: 7 })

  // Access that ends during the read shows nothing to the person either.
  verify = () => {
    shown = { ...row, plan: { ...(row.plan as JsonObject), repo: "elsewhere" } }
    return 7
  }
  expect(await look()).toEqual(refusal)
  expect(await control(home, "status")).toEqual({ ok: true, state: CLOSED })
  expect(grants).toHaveLength(2)
  for (const text of [first.heard(), second.heard(), log()]) {
    for (const secret of [confirmation, ticket, changed, renewed, ...grants]) expect(text).not.toContain(secret)
  }
})

/** Chooses as the real sandbox does. The least busy task goes first and then the older job. */
function fair(queue: readonly number[], slots: number, busy: (task: number) => number): number[] {
  const turns = queue.map((task, place) =>
    busy(task) + queue.slice(0, place).filter((earlier) => earlier === task).length)
  return [...queue.keys()].sort((a, b) => (turns[a] ?? 0) - (turns[b] ?? 0)).slice(0, slots)
}

test("a result that the cloud has not confirmed is told for its own task alone, and a retry never builds it again", async () => {
  /** What the sandbox got for attempts. It begins every run and loses a confirmation only when the test says so. */
  const attempts: Array<[run: string, receipt: string | undefined]> = []
  let isLost = false
  /** How many jobs the sandbox chose and how many of them it began. */
  let chosen = 0
  let begun = 0
  const delegation: Delegation = {
    sandbox: "sb-0a1b2c3d", location: "cloud",
    schedule: async ({ busy, queue, slots }) => {
      const choice = fair(queue, slots, (task) => busy[task] ?? 0)
      chosen += choice.length
      return choice
    },
    dispatch: async (kind, run, receipt) => {
      if (receipt === undefined) begun += 1
      if (kind !== "attempt") return true
      attempts.push([run, receipt])
      return receipt === undefined || !isLost
    }
  }
  const agent = { id: "helper", name: "Helper", repository: "orchard", model: "builder", may: ["start"] }
  const f = await desk("home", Date.now, [agent], delegation)
  const studio = await f.open()
  const other = await begins(studio, f.base)
  attempts.length = 0
  chosen = 0
  begun = 0
  isLost = true

  const [builder, second] = [f.model("builder"), f.model("second")]
  const [builds, reviews] = [builder.prompts.length, second.prompts.length]
  const built = Promise.withResolvers<void>()
  const judged = Promise.withResolvers<void>()
  builder.reply = async (prompt) => {
    await built.promise
    return build(prompt)
  }
  second.reply = async (prompt) => {
    await judged.promise
    return judge(prompt)
  }
  const scope = ["orchard", "builder", f.base]
  await askVoice(f.home, "open", ...scope)
  const wide = await attach(f.home)
  const { task } = await wide.tool("task__start", { key: "voice-key-1", text: REQUEST })
  const [id = ""] = String(task).split("@")
  /** The task keeps its real phase and shows no change. Only the advice is another one. */
  const warns = (found: Record<string, any>): void => {
    expect(found).toMatchObject({ task, phase: rowOf(studio, id)?.phase, candidate: null })
    expect(found.cloudPaused).toBe(true)
    expect(found.nextStep).toContain("RETRY")
    expect(found.nextStep).not.toMatch(/The model is working|Call task__wait/)
    expect(found).not.toHaveProperty("manualCloud")
  }

  // The model still works, so there is nothing to confirm yet. The pause then ends a wait that is already open.
  await until(() => builder.prompts.length > builds)
  expect((await wide.tool("task__status", { task })).tasks[0]).not.toHaveProperty("cloudPaused")
  const waiting = wide.tool("task__wait", { task })
  built.resolve()
  warns((await waiting).tasks[0])
  const asked = performance.now()
  warns((await wide.tool("task__wait", { task })).tasks[0])
  expect(performance.now() - asked).toBeLessThan(5_000)

  // Both kinds of client see two tasks, and only one of them is paused.
  const helper = await attach(f.home, studio.agents.get("helper"))
  for (const client of [wide, helper]) {
    const all: any[] = (await client.tool("task__status")).tasks
    expect(all).toHaveLength(2)
    const paused = all.filter((found) => "cloudPaused" in found)
    expect(paused).toHaveLength(1)
    warns(paused[0])
  }

  // Access to the other task alone learns nothing of it.
  await askVoice(f.home, "close")
  await askVoice(f.home, "focus", ...scope, other, "1")
  const elsewhere = await attach(f.home)
  expect((await elsewhere.tool("task__status")).tasks).toMatchObject([{ task: `${other}@1`, phase: "review" }])
  expect(await elsewhere.tool("task__status", { task })).toMatchObject({ code: "not_found" })
  expect(elsewhere.heard()).not.toMatch(/cloudPaused|RETRY/)

  await askVoice(f.home, "close")
  await askVoice(f.home, "focus", ...scope, id, "1")
  const live = await attach(f.home)
  warns((await live.tool("task__status")).tasks[0])
  // No question from a client sent anything to the sandbox.
  const run = attempts[0]?.[0] ?? ""
  const receipt = attempts[1]?.[1] ?? ""
  expect(attempts).toEqual([[run, undefined], [run, receipt]])
  expect([chosen, begun]).toEqual([1, 1])

  // The person retries. The review is held, so the field has to go while the task is still at work.
  isLost = false
  let retried = 0
  for (let tries = 0; retried === 0 && tries < 200; tries += 1) {
    retried = await studio.retryReceipts()
    if (retried === 0) await Bun.sleep(20)
  }
  expect(retried).toBe(1)
  await until(() => second.prompts.length > reviews &&
    !JSON.stringify(studio.workspace.service.view().rows).includes("Cloud paused"))
  const [resumed] = (await live.tool("task__status")).tasks
  expect(resumed.task).toBe(task)
  expect(resumed).not.toHaveProperty("cloudPaused")
  expect(resumed.nextStep).not.toContain("RETRY")
  judged.resolve()
  const { tasks: [done] } = await live.tool("task__wait", { task })
  expect(done).toMatchObject({ task, phase: "review" })
  expect(done).not.toHaveProperty("cloudPaused")

  // The same receipt was confirmed, and the model worked once.
  expect(attempts).toEqual([[run, undefined], [run, receipt], [run, receipt]])
  // Every choice began a new job, so the retry never put the old one back in the queue.
  expect(chosen).toBe(begun)
  expect(builder.prompts).toHaveLength(builds + 1)
  for (const { heard } of [wide, helper, elsewhere, live]) {
    for (const secret of [run, receipt, delegation.sandbox, "limit = 40"]) expect(heard()).not.toContain(secret)
  }
})

test("work that the cloud did not choose never begins before a retry, and one retry also sends a lost receipt", async () => {
  /** Everything that the sandbox was asked to begin or to confirm. */
  const sent: Array<[kind: string, run: string, receipt: string | undefined]> = []
  let isDown = false
  let isLost = false
  /** How often the sandbox was asked what can run next. */
  let asked = 0
  /** How often the person was told that work waits for them. */
  let told = 0
  const delegation: Delegation = {
    sandbox: "sb-0a1b2c3d", location: "cloud",
    schedule: async ({ busy, queue, slots }) => {
      asked += 1
      if (isDown) throw new Error("Private words")
      return fair(queue, slots, (task) => busy[task] ?? 0)
    },
    dispatch: async (kind, run, receipt) => {
      sent.push([kind, run, receipt])
      return kind !== "attempt" || receipt === undefined || !isLost
    }
  }
  const f = await desk("home", Date.now, [], delegation, () => { told += 1 })
  const studio = await f.open()
  await begins(studio, f.base)
  const builder = f.model("builder")
  const builds = builder.prompts.length
  const log = (): string => readFileSync(join(f.home, "logs/host.jsonl"), "utf8")
  const launches = (): number => log().split("launch.started").length
  const launched = launches()
  const isShown = (): boolean => JSON.stringify(studio.workspace.service.view().rows).includes("Cloud paused")
  expect([told, isShown()]).toEqual([0, false])
  sent.length = 0
  isDown = true

  await askVoice(f.home, "open", "orchard", "builder", f.base)
  const live = await attach(f.home)
  const start = async (key: string): Promise<string> =>
    String((await live.tool("task__start", { key, text: REQUEST })).task)
  const seen = async (task: string): Promise<Record<string, any>> =>
    (await live.tool("task__status", { task })).tasks[0]
  /** A wait ends early with the pause. Returns its advice, which has to hold for both causes. */
  const pauses = async (task: string): Promise<string> => {
    const from = performance.now()
    const { tasks: [found] } = await live.tool("task__wait", { task })
    expect(performance.now() - from).toBeLessThan(10_000)
    expect(found).toMatchObject({ task, cloudPaused: true, candidate: null })
    expect(found.nextStep).toContain("type RETRY and press Return")
    expect(found.nextStep).toContain("RETRY can start work that has not begun")
    expect(found.nextStep).not.toMatch(/task__|is saved|The model is working/)
    return found.nextStep
  }

  // A stop takes its pause along.
  const dropped = await start("voice-key-1")
  await pauses(dropped)
  await until(isShown)
  expect(await live.tool("task__stop", { key: "voice-key-2", task: dropped })).toMatchObject({ outcome: "accepted" })
  const [droppedId = ""] = dropped.split("@")
  await until(() => rowOf(studio, droppedId)?.phase === "stopped" && !isShown())
  expect(await seen(dropped)).not.toHaveProperty("cloudPaused")

  // Only the task that waits is marked, and nobody asks the sandbox again by themselves.
  const task = await start("voice-key-3")
  const advice = await pauses(task)
  const listed: any[] = (await live.tool("task__status")).tasks
  expect(listed).toHaveLength(3)
  expect(listed.filter((found) => "cloudPaused" in found).map((found) => found.task)).toEqual([task])
  const before = asked
  await Bun.sleep(500)
  expect(asked).toBe(before)
  expect(told).toBeGreaterThan(0)

  // The sandbox is still down, so one retry asks once, tells the person again and begins nothing.
  const toldBefore = told
  expect(studio.retryReceipts()).toBe(1)
  await until(() => told > toldBefore)
  expect(await pauses(task)).toBe(advice)
  expect(asked).toBe(before + 1)
  expect(sent).toEqual([])
  expect(launches()).toBe(launched)
  expect(builder.prompts).toHaveLength(builds)

  // The next retry releases it, and the pause is gone while the model still works.
  const gate = Promise.withResolvers<void>()
  builder.reply = async (prompt) => {
    await gate.promise
    return build(prompt)
  }
  isDown = false
  expect(studio.retryReceipts()).toBe(1)
  await until(() => builder.prompts.length > builds && !isShown())
  const resumed = await seen(task)
  expect(resumed.task).toBe(task)
  expect(resumed).not.toHaveProperty("cloudPaused")
  expect(resumed.nextStep).not.toContain("RETRY")
  expect(studio.retryReceipts()).toBe(0)

  // Its receipt gets lost, and the next task is not chosen. Both look the same from here.
  isDown = true
  isLost = true
  gate.resolve()
  expect(await pauses(task)).toBe(advice)
  const next = await start("voice-key-4")
  expect(await pauses(next)).toBe(advice)
  isDown = false
  isLost = false
  let retried = 0
  await until(() => {
    retried += studio.retryReceipts()
    return retried > 1
  })
  expect(retried).toBe(2)
  await until(() => !isShown())
  for (const name of [task, next]) {
    const { tasks: [done] } = await live.tool("task__wait", { task: name })
    expect(done).toMatchObject({ task: name, phase: "review" })
    expect(done).not.toHaveProperty("cloudPaused")
  }

  // Each task began once and was built once. The lost receipt was sent again as it was.
  const attempts = sent.filter(([kind]) => kind === "attempt")
  const runs = [...new Set(attempts.map(([, run]) => run))]
  expect(runs).toHaveLength(2)
  const [mine = "", last = ""] = runs
  const receiptsOf = (wanted: string) => attempts.filter(([, run]) => run === wanted).map(([, , receipt]) => receipt)
  const [, receipt] = receiptsOf(mine)
  expect(receipt).toBeString()
  expect(receiptsOf(mine)).toEqual([undefined, receipt, receipt])
  const [begun, ...confirmed] = receiptsOf(last)
  expect(begun).toBeUndefined()
  expect(confirmed).toHaveLength(1)
  expect(builder.prompts).toHaveLength(builds + 2)
  for (const secret of [SCHEDULE_PENDING, "Private words", delegation.sandbox, mine, last, "limit = 40"]) {
    expect(live.heard()).not.toContain(secret)
  }
  expect(log()).not.toContain("Private words")
})

test("a cloud that chooses nothing pauses every repository, and a result it has not confirmed pauses only its own", async () => {
  let isDown = false
  let isLost = false
  const delegation: Delegation = {
    sandbox: "sb-0a1b2c3d", location: "cloud",
    schedule: async ({ busy, queue, slots }) => {
      if (isDown) throw new Error("Private words")
      return fair(queue, slots, (task) => busy[task] ?? 0)
    },
    dispatch: async (kind, _run, receipt) => kind !== "attempt" || receipt === undefined || !isLost
  }
  const grove = makeProject()
  cleanups.push(() => rmSync(grove.root, { recursive: true, force: true }))
  const f = await desk("home", Date.now, [], delegation, undefined, grove.project)
  const studio = await f.open()
  const [builder, backup] = [f.model("builder"), f.model("backup")]
  const usual = "This Mac · Cloud flows"
  const paused = "This Mac · Cloud paused"
  const whereOf = (repo: string): unknown =>
    studio.workspace.service.view().rows.find(({ id, table }) => table === "repo" && id === repo)?.row?.where
  /** Waits until both repositories show exactly this. */
  const shows = (inOrchard: string, inGrove: string): Promise<void> =>
    until(() => whereOf("orchard") === inOrchard && whereOf("grove") === inGrove)
  const start = (repo: string, base: string, route: string): Promise<string> =>
    submit(studio, "start", { text: REQUEST, repo, base, route, branch: "smithers/auto" })
  /** The only task that voice sees with access to this repository and model. */
  const look = async (repo: string, base: string, model: string): Promise<Record<string, any>> => {
    await askVoice(f.home, "open", repo, model, base)
    const { tasks } = await (await attach(f.home)).tool("task__status")
    await askVoice(f.home, "close")
    expect(tasks).toHaveLength(1)
    return tasks[0]
  }
  await shows(usual, usual)

  // Work in the second repository began before the sandbox went away, and it goes on during the whole test.
  const gate = Promise.withResolvers<void>()
  backup.reply = async (prompt) => {
    await gate.promise
    return build(prompt)
  }
  const running = await start("grove", grove.base, "backup")
  await until(() => backup.prompts.length === 1)

  // Only the first repository has a job that waits. New work could begin in neither, so both say so.
  isDown = true
  const parked = await start("orchard", f.base, "builder")
  await shows(paused, paused)
  // The task at work is not the one that waits, so voice hears of no pause there.
  const busy = await look("grove", grove.base, "backup")
  expect(busy).toMatchObject({ task: `${running}@1`, candidate: null })
  expect(busy).not.toHaveProperty("cloudPaused")
  expect(busy.nextStep).toContain("The model is working")
  expect(await look("orchard", f.base, "builder")).toMatchObject({ task: `${parked}@1`, cloudPaused: true })
  expect(builder.prompts).toHaveLength(0)

  // The sandbox chooses again and then loses a confirmation, which concerns the first repository alone.
  isDown = false
  isLost = true
  expect(studio.retryReceipts()).toBe(1)
  await shows(paused, usual)
  expect(builder.prompts).toHaveLength(1)

  // With both causes every repository pauses again. Stopping the job that waits leaves only the lost confirmation.
  isDown = true
  const dropped = await start("orchard", f.base, "builder")
  await shows(paused, paused)
  await askVoice(f.home, "open", "orchard", "builder", f.base)
  const live = await attach(f.home)
  expect(await live.tool("task__stop", { key: "voice-key-1", task: `${dropped}@1` })).toMatchObject({ outcome: "accepted" })
  await shows(paused, usual)

  isDown = false
  isLost = false
  await until(() => studio.retryReceipts() > 0)
  await shows(usual, usual)
  gate.resolve()
  await until(() => [parked, running].every((task) => rowOf(studio, task)?.phase === "review"))
  await shows(usual, usual)
  expect(rowOf(studio, dropped)).toMatchObject({ phase: "stopped" })
  // Each task that began was built once, and the one that was stopped never began.
  expect([builder.prompts.length, backup.prompts.length]).toEqual([1, 1])
})

test("only a plain yes for a task at work, exactly as it is now, tells of a cloud pause", async () => {
  // A real row of a task at work, so only the field that a case changes is different.
  const f = await desk()
  const studio = await f.open()
  const builder = f.model("builder")
  builder.reply = (_prompt, signal) => new Promise((_, fail) =>
    signal.addEventListener("abort", () => fail(new WorkerError("cancelled", "admitted"))))
  await askVoice(f.home, "open", "orchard", "builder", f.base)
  const { task } = await (await attach(f.home)).tool("task__start", { key: "voice-key-1", text: REQUEST })
  await until(() => builder.prompts.length === 1)
  const [id = ""] = String(task).split("@")
  const row = structuredClone(rowOf(studio, id)) as JsonObject

  let shown: JsonObject = row
  let answer: () => unknown = () => true
  const { gate, home } = await bench(undefined, () => ({
    rows: [
      { table: "task", id, rev: 1, row: shown },
      { table: "task", id: "task-2", rev: 1, row: { ...row, id: "task-2" } }
    ]
  }), undefined, undefined, undefined, (seen) => (seen.id === id && seen.revision === 1 && answer()) as boolean)
  gate.resolve()
  await askVoice(home, "open", "orchard", "builder", f.base)
  const live = await attach(home)
  /** Both tasks, which are always listed. */
  const listed = async (): Promise<any[]> => {
    const all: any[] = (await live.tool("task__status")).tasks
    expect(all).toHaveLength(2)
    return all
  }
  /** The names of the tasks that have the field. */
  const paused = async (): Promise<string[]> =>
    (await listed()).filter((found) => "cloudPaused" in found).map((found) => found.task)
  expect(await paused()).toEqual([task])

  const others: Array<() => unknown> = [
    () => false, () => 1, () => "yes", () => { throw new Error("Private words") }
  ]
  for (const other of others) {
    answer = other
    expect(await paused()).toEqual([])
  }
  // The record still says yes for revision 1, but the task has moved on.
  answer = () => true
  shown = { ...row, revision: 2 }
  expect((await listed()).map((found) => found.task)).toContain(`${id}@2`)
  expect(await paused()).toEqual([])
  // It is at revision 1 again, but it has stopped. Its phase is derived from these fields.
  shown = { ...row, runs: [], stopRequested: true }
  const stopped = (await listed()).find((found) => found.task === task)
  expect(stopped?.phase).toBe("stopped")
  expect(await paused()).toEqual([])
  // A phase that is only written on the row of a task at work hides nothing.
  shown = { ...row, phase: "stopped" }
  expect(await paused()).toEqual([task])
  shown = row
  expect(await paused()).toEqual([task])
  expect(live.heard()).not.toContain("Private words")
})

test("access whose host keeps no tickets answers as before and takes none from the message that waits", async () => {
  const queued = { id: "ticket-1", text: "Private words", held: false }
  const { gate, home } = await bench(undefined, () => ({
    rows: [{ table: "task", id: TASK.id, rev: 1, row: taskRow({ ...TASK, queued }) }]
  }), async ({ req }) => ({ t: "accepted", req, run: TASK.id, seq: 1 }))
  gate.resolve()
  await askVoice(home, ...SCOPE)
  const live = await attach(home)
  const change = { key: "voice-key-1", task: `${TASK.id}@1`, text: "More private words" }
  for (const more of [{}, { ticket: queued.id }]) {
    expect(await live.tool("task__queue", { ...change, ...more })).toEqual({ outcome: "accepted", task: change.task })
  }
  const { tasks: [shown] } = await live.tool("task__status")
  expect(shown.queued).toEqual({ id: queued.id, held: false })
  expect(shown).not.toHaveProperty("lastQueue")
  expect(live.heard()).not.toContain("rivate words")
})

test("a client that leaves ends nothing, one close ends it for all, and the old time never ends new access", async () => {
  const lifetime = 6_000
  const { gate, home } = await bench(lifetime)
  gate.resolve()
  const opened = await askVoice(home, ...SCOPE)
  const left = await attach(home)
  left.socket.destroy()
  await until(() => voiceLines(home).some(({ event }) => event === "voice.disconnected"))
  // Studio sees only that a client left. The person may still talk, so access stays with its time as it was.
  expect(await askVoice(home, "status")).toEqual(opened)

  const clients = [await attach(home), await attach(home)]
  expect(await askVoice(home, "close")).toEqual(CLOSED)
  for (const client of clients) await until(client.isClosed)
  // Nobody comes back by connecting again, and a second close is safe.
  expect(await raw(join(home, "run", VOICE_SOCKET), `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`)).toBe("")
  expect(await askVoice(home, "close")).toEqual(CLOSED)

  await askVoice(home, ...SCOPE)
  await Bun.sleep(lifetime / 2)
  await askVoice(home, "close")
  const renewed = await askVoice(home, ...SCOPE)
  // Past the end of the access before and well before the end of this one.
  await Bun.sleep(lifetime / 2 + 500)
  expect(await askVoice(home, "status")).toEqual(renewed)
  await until(() => voiceLines(home).some(({ code }) => code === "expired"))
  expect(await askVoice(home, "status")).toEqual(CLOSED)
})

test("the self-check in CHATGPT.md reaches Studio as it is written, without ChatGPT or a microphone", async () => {
  const f = await desk()
  const studio = await f.open()
  const task = await begins(studio, f.base)
  const page = readFileSync(new URL("../CHATGPT.md", import.meta.url), "utf8")
  const block = page.split("```sh\n").map((part) => part.split("```")[0] ?? "").find((part) => part.includes("self-check"))
  if (block === undefined) throw new Error("the page has no self-check")
  const quoted = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`
  const written = "bun --no-install src/main.ts voice-mcp"
  expect(block.split(written)).toHaveLength(2)
  const script = block.replace(written, () => [BUN, "--no-install", MAIN, "voice-mcp", "--home", f.home].map(quoted).join(" "))
  const run = () => {
    const { child, result } = begin("/bin/sh", ["-c", script], f.root)
    child.stdin.end()
    return result
  }

  // Without access it says so and reaches nothing.
  expect(await run()).toMatchObject({ code: 1, out: "", err: `${VOICE_PROBLEMS.not_open}\n` })
  await askVoice(f.home, "open", "orchard", "builder", `${f.base}+15m`)
  expect(await askVoice(f.home, "inspect")).toMatchObject({ active: true, statusChecked: false })
  const { code, err, out } = await run()
  expect([code, err]).toEqual([0, ""])
  const answers = out.trimEnd().split("\n").map((line): Record<string, any> => JSON.parse(line))
  expect(answers.map(({ id }) => id)).toEqual([1, 2])
  expect(answers[1]?.result.structuredContent).toMatchObject({ tasks: [{ task: `${task}@1`, phase: "review" }] })
  expect(await askVoice(f.home, "inspect")).toMatchObject({ active: true, statusChecked: true })

  // The live check starts over after a close, so this run can never pass for a spoken request.
  await askVoice(f.home, "close")
  await askVoice(f.home, "open", "orchard", "builder", `${f.base}+15m`)
  expect(await askVoice(f.home, "inspect")).toMatchObject({ statusChecked: false })
})

test("an idle connection ends when its time is over", async () => {
  const { gate, home } = await bench(1_500)
  gate.resolve()
  await askVoice(home, ...SCOPE)
  // It resolves only because the host hangs up. The client says one thing and then nothing more.
  const heard = await raw(join(home, "run", VOICE_SOCKET), `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`)
  expect(JSON.parse(heard)).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
  expect(await askVoice(home, "status")).toEqual(CLOSED)
  expect(voiceLines(home)).toEqual([
    { event: "voice.opened" }, { event: "voice.connected" }, { event: "voice.ended", code: "expired" },
    { event: "voice.disconnected", code: "revoked" }
  ])
})
