/**
 * Runs acceptance/check-login.ts in its own process, as a person does, against stand-ins for both clients. No vendor
 * program runs, nothing uses the network and no account of this computer is within reach.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { type LoginClient, type LoginReport, VERIFIED } from "../acceptance/check-login.ts"
import { HOME } from "../src/arguments.ts"
import { CODEX_VERSION } from "../src/codex.ts"
import { CONFIRMATIONS } from "../src/settings.ts"
import { writeProgram } from "./support/program.ts"

setDefaultTimeout(60_000)

const TOOL = join(import.meta.dir, "../acceptance/check-login.ts")
const LOGIN = "person@example.test"
const SECRET = "nobody-may-read-or-print-this"
const OPUS = "claude-opus-5-10"
const ASTRA = "gpt-6.3-astra"
const NEON = "gemini-4-neon-xhigh"
const EFFORT = "xhigh"
const INITIALIZE = '{"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}}\n'
const CREDENTIALS = [".credentials.json", "auth.json"]
/** Settings of a person who has confirmed nothing. */
const UNCONFIRMED = `${JSON.stringify({ version: 1, models: [{ id: "opus", confirmed: [] }] })}\n`

/** Notes each start beside itself and answers by its first argument. Without an answer for it, it fails. */
const CLIENT = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const args = process.argv.slice(2)
const input = await Bun.stdin.text()
const profile = process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME ?? null
const leaked = Object.keys(process.env).filter((name) => /KEY|TOKEN/.test(name))
appendFileSync(join(import.meta.dir, "starts.jsonl"), JSON.stringify({ args, input, profile, leaked, pid: process.pid }) + "\\n")
const reply = JSON.parse(readFileSync(join(import.meta.dir, "replies.json"), "utf8"))[args[0]]
if (reply.hangs) {
  setInterval(() => {}, 1_000)
  await new Promise(() => {})
}
if (reply.cache) {
  const file = { fetched_at: new Date().toISOString(), ...reply.cache }
  writeFileSync(join(process.env.CODEX_HOME, "models_cache.json"), JSON.stringify(file))
}
process.stdout.write(reply.out ?? "")
process.stderr.write(reply.err ?? "")
`

interface Reply {
  readonly out?: string
  readonly err?: string
  readonly cache?: object
  readonly hangs?: boolean
}
type Replies = Readonly<Record<string, Reply>>

interface Start {
  readonly args: readonly string[]
  readonly input: string
  readonly profile: string | null
  readonly leaked: readonly string[]
  readonly pid: number
}

const status = (change: object = {}): Reply =>
  ({ out: JSON.stringify({ loggedIn: true, email: LOGIN, subscriptionType: "max", orgName: SECRET, ...change }) })
const opus = (...models: ReadonlyArray<readonly [id: string, ...efforts: string[]]>): Reply => ({
  out: `${JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success", request_id: "catalog",
      response: { models: models.map(([resolvedModel, ...supportedEffortLevels]) => ({ resolvedModel, supportedEffortLevels })) }
    }
  })}\n`
})
const astra = (...slugs: readonly string[]): Reply => {
  const models = slugs.map((slug) => ({ slug, supported_reasoning_levels: [{ effort: EFFORT }] }))
  return { out: JSON.stringify({ models }), cache: { client_version: CODEX_VERSION, models } }
}

const READY: Readonly<Record<LoginClient, { readonly model: string; readonly replies: Replies; readonly starts: ReadonlyArray<readonly [string, string]> }>> = {
  "claude-max": {
    model: OPUS, replies: { auth: status(), "-p": opus([OPUS, "high", EFFORT]) },
    starts: [["auth status --json", ""], [
      '-p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config ' +
      '--tools  --setting-sources  --settings {"disableAllHooks":true}', INITIALIZE
    ]]
  },
  "codex-chatgpt": {
    model: ASTRA,
    replies: {
      "--version": { out: `codex-cli ${CODEX_VERSION}\n` }, login: { err: "Logged in using ChatGPT\n" }, debug: astra(ASTRA)
    },
    starts: [["--version", ""], ["login status", ""], ["debug models", ""]]
  }
}
const CLIENTS = Object.keys(READY) as LoginClient[]

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function desk(client: LoginClient, change: Replies = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "check-login-test-")))
  folders.push(root)
  const at = (...names: string[]): string => join(root, ...names)
  for (const name of ["bin", "home", "profile", "tmp"]) mkdirSync(at(name), { mode: 0o700 })
  writeProgram(at("bin/client"), CLIENT)
  writeFileSync(at("bin/replies.json"), JSON.stringify({ ...READY[client].replies, ...change }))
  // Nobody can open these, so a check that tried to would fail.
  for (const name of CREDENTIALS) writeFileSync(at("profile", name), SECRET, { mode: 0o000 })
  const settings = at("home", relative(homedir(), HOME), "settings.json")
  mkdirSync(dirname(settings), { recursive: true, mode: 0o700 })
  writeFileSync(settings, UNCONFIRMED, { mode: 0o600 })

  const begin = (words: readonly string[]) => {
    const child = spawn(process.execPath, ["--no-install", "--no-env-file", TOOL, ...words], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin", HOME: at("home"), TMPDIR: at("tmp"), ANTHROPIC_API_KEY: SECRET, OPENAI_API_KEY: SECRET,
        CLAUDE_CONFIG_DIR: at("elsewhere"), CODEX_HOME: at("elsewhere")
      }
    })
    let [out, err] = ["", ""]
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString() })
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString() })
    const result = new Promise<{ code: number | null; out: string; err: string }>((done) =>
      child.once("close", (code) => done({ code, out, err })))
    return { child, result }
  }
  /** The words of a complete request. Undefined leaves an option out. */
  const words = (values: Readonly<Record<string, string | undefined>> = {}): string[] => {
    const usual = {
      program: at("bin/client"), profile: at("profile"), model: READY[client].model, effort: EFFORT,
      login: client === "claude-max" ? LOGIN : undefined
    }
    return [client, ...Object.entries({ ...usual, ...values }).flatMap(([name, value]) => value === undefined ? [] : [`--${name}`, value])]
  }
  const starts = (): Start[] => {
    const file = at("bin/starts.jsonl")
    return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Start) : []
  }
  /** The starts noted while a client may still be writing. What follows the last newline is not a record yet. */
  const startsSoFar = (): Start[] => {
    const file = at("bin/starts.jsonl")
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as Start) : []
  }
  /** What must hold after every run, whatever it found. */
  const expectNothingKept = (): void => {
    expect(readFileSync(settings, "utf8")).toBe(UNCONFIRMED)
    expect(readdirSync(dirname(settings))).toEqual(["settings.json"])
    expect(readdirSync(at("tmp")).filter((name) => name.startsWith("studio-"))).toEqual([])
  }
  return { at, begin, expectNothingKept, starts, startsSoFar, words }
}

/** The whole output. Comparing all of it proves that nothing private is in it. */
const printed = (code: string, client: LoginClient, model: string | null, effort: string | null = EFFORT) => {
  const report: LoginReport = { code, client, model, effort }
  return { code: code === VERIFIED[client] ? 0 : 1, out: `${JSON.stringify(report)}\n`, err: "" }
}

for (const client of CLIENTS) {
  test(`${client} is proven without a prompt, a confirmation or a look at its credentials`, async () => {
    const { at, begin, expectNothingKept, starts, words } = desk(client)
    const { model, starts: expected } = READY[client]
    expect(await begin(words()).result).toEqual(printed(VERIFIED[client], client, model))

    expect(starts().map(({ args, input }) => [args.join(" "), input])).toEqual(expected.map((start) => [...start]))
    for (const { leaked, profile } of starts()) expect({ leaked, profile }).toEqual({ leaked: [], profile: at("profile") })
    // Codex itself refreshes the cache of its catalog. Nothing else in a profile may appear or go away.
    const cache = client === "codex-chatgpt" ? ["models_cache.json"] : []
    expect(readdirSync(at("profile")).sort()).toEqual([...CREDENTIALS, ...cache])
    expectNothingKept()
  })
}

test("the default profile of Claude Code is used only when none is named", async () => {
  const { begin, expectNothingKept, starts, words } = desk("claude-max")
  expect(await begin(words({ profile: undefined })).result).toEqual(printed(VERIFIED["claude-max"], "claude-max", OPUS))
  // The variable of the surrounding shell names another one, and it does not count.
  expect(starts().map(({ profile }) => profile)).toEqual([null, null])
  expectNothingKept()
})

const refusals: ReadonlyArray<readonly [string, LoginClient, Replies, code: string, starts: number]> = [
  ["a signed out client", "claude-max", { auth: status({ loggedIn: false }) }, "login_unverified", 1],
  ["another login", "claude-max", { auth: status({ email: "other@example.test" }) }, "login_mismatch", 1],
  ["another plan", "claude-max", { auth: status({ subscriptionType: "pro" }) }, "payer_mismatch", 1],
  ["an API key", "claude-max", { auth: status({ apiKeySource: "user" }) }, "payer_mismatch", 1],
  ["a newer Opus", "claude-max", { "-p": opus([OPUS, EFFORT], ["claude-opus-6-0", EFFORT]) }, "model_not_newest", 2],
  ["a missing effort", "claude-max", { "-p": opus([OPUS, "high"]) }, "effort_unsupported", 2],
  ["another release", "codex-chatgpt", { "--version": { out: "codex-cli 0.170.0\n" } }, "client_unsupported", 1],
  ["an API key", "codex-chatgpt", { login: { err: "Logged in using an API key\n" } }, "account_unavailable", 2],
  ["a newer model", "codex-chatgpt", { debug: astra(ASTRA, "gpt-6.10-astra") }, "model_superseded", 3]
]
for (const [name, client, change, code, count] of refusals) {
  test(`${client} with ${name} ends with a fixed code and no further start`, async () => {
    const { begin, expectNothingKept, starts, words } = desk(client, change)
    expect(await begin(words()).result).toEqual(printed(code, client, READY[client].model))
    expect(starts()).toHaveLength(count)
    expectNothingKept()
  })
}

test("unsafe places start no client, and a value in the wrong place is never repeated", async () => {
  const claude = desk("claude-max")
  for (const change of [{ model: LOGIN }, { effort: LOGIN }, { login: "person" }, { program: "client" }, { profile: "profile" }]) {
    expect(await claude.begin(claude.words(change)).result).toEqual(printed("invalid_config", "claude-max", null, null))
  }
  expect(await claude.begin(claude.words({ profile: claude.at("absent") })).result).toEqual(printed("unsafe_profile", "claude-max", OPUS))
  expect(await claude.begin(claude.words({ program: claude.at("absent") })).result).toEqual(printed("client_unavailable", "claude-max", OPUS))
  expect(claude.starts()).toEqual([])
  claude.expectNothingKept()

  const codex = desk("codex-chatgpt")
  expect(await codex.begin(codex.words({ model: LOGIN })).result).toEqual(printed("config_invalid", "codex-chatgpt", null, null))
  writeFileSync(codex.at("profile/config.toml"), "")
  expect(await codex.begin(codex.words()).result).toEqual(printed("profile_unsafe", "codex-chatgpt", ASTRA))
  expect(codex.starts()).toEqual([])
  codex.expectNothingKept()
})

test("an incomplete or unknown request explains the command, repeats nothing and starts nothing", async () => {
  const claude = desk("claude-max")
  const codex = desk("codex-chatgpt")
  const requests: ReadonlyArray<readonly [typeof claude, readonly string[]]> = [
    [claude, []], [claude, [SECRET]], [claude, [...claude.words(), SECRET]], [claude, [...claude.words(), "--prompt", SECRET]],
    ...["program", "login", "model", "effort"].map((name) => [claude, claude.words({ [name]: undefined })] as const),
    ...["program", "profile", "model", "effort"].map((name) => [codex, codex.words({ [name]: undefined })] as const),
    // Codex cannot prove an address, so it is not taken.
    [codex, codex.words({ login: LOGIN })]
  ]
  for (const [{ begin }, words] of requests) {
    const { code, err, out } = await begin(words).result
    expect([code, out, err.startsWith("Usage: ")]).toEqual([2, "", true])
    for (const hidden of [SECRET, LOGIN]) expect(err).not.toContain(hidden)
  }
  for (const { expectNothingKept, starts } of [claude, codex]) {
    expect(starts()).toEqual([])
    expectNothingKept()
  }
})

test("a client that can only review is unknown here, and its options never choose another client", async () => {
  expect(Object.keys(VERIFIED)).toEqual(["claude-max", "codex-chatgpt"])
  const others = Object.keys(CONFIRMATIONS).filter((kind) => !Object.hasOwn(VERIFIED, kind))
  expect(others).toEqual(["gemini-neon"])
  for (const client of CLIENTS) {
    const { begin, expectNothingKept, starts, words } = desk(client)
    for (const other of others) {
      // The first is complete for the supported client. The last holds exactly what settings keep for a reviewer.
      for (const change of [{ model: READY[client].model }, { model: NEON }, { model: NEON, login: LOGIN, profile: undefined }]) {
        const { code, err, out } = await begin([other, ...words(change).slice(1)]).result
        expect([code, out, err.startsWith("Usage: ")]).toEqual([2, "", true])
        for (const hidden of [LOGIN, NEON, other]) expect(err).not.toContain(hidden)
      }
    }
    expect(starts()).toEqual([])
    expectNothingKept()
  }
})

test("a poll counts only complete starts, and a malformed one still fails it", () => {
  const { at, starts, startsSoFar } = desk("claude-max")
  const start: Start = { args: ["auth"], input: "", profile: null, leaked: [], pid: 1 }
  const line = JSON.stringify(start)
  const note = (text: string): void => writeFileSync(at("bin/starts.jsonl"), text)

  expect(startsSoFar()).toEqual([])
  for (const tail of ["", line.slice(0, 1), line.slice(0, -1), line]) {
    note(tail)
    expect(startsSoFar()).toEqual([])
    note(`${line}\n${tail}`)
    expect(startsSoFar()).toEqual([start])
  }
  note(`${line}\n${line}\n`)
  expect(startsSoFar()).toEqual([start, start])
  expect(starts()).toEqual([start, start])

  // A newline makes it a record, so neither reader may pass over it.
  for (const malformed of ["\n", `${line.slice(0, -1)}\n`, `${line.slice(0, -1)}\n${line}\n`]) {
    note(malformed)
    expect(startsSoFar).toThrow(SyntaxError)
    expect(starts).toThrow(SyntaxError)
  }
  // Once the client has ended, an empty file or an unfinished record is a failure too.
  for (const unfinished of ["", `${line}\n${line.slice(0, -1)}`]) {
    note(unfinished)
    expect(starts).toThrow(SyntaxError)
  }
})

test("a stopped check ends its client and says so", async () => {
  const { begin, expectNothingKept, starts, startsSoFar, words } = desk("claude-max", { "-p": { hangs: true } })
  const { child, result } = begin(words())
  for (let waited = 0; startsSoFar().length < 2; waited += 20) {
    if (waited > 20_000) throw new Error("the client never started")
    await Bun.sleep(20)
  }
  child.kill("SIGTERM")
  expect(await result).toEqual(printed("cancelled", "claude-max", OPUS))
  for (const { pid } of starts()) expect(() => process.kill(pid, 0)).toThrow()
  expectNothingKept()
})

test("no command, page or agent of the host reaches these checks", () => {
  const source = join(import.meta.dir, "../src")
  const users = readdirSync(source).filter((name) =>
    name.endsWith(".ts") && /create(?:ClaudeMax|Codex)LoginCheck/.test(readFileSync(join(source, name), "utf8")))
  expect(users.sort()).toEqual(["codex.ts", "worker.ts"])
})
