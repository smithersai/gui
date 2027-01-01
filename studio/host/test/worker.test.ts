/**
 * Runs the adapter against a disposable client that this file writes. Every launch, signal, pipe
 * and Stop hook is real. No vendor program runs and nothing uses the network.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import {
  chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile
} from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  CLAUDE_MAX_ROUTE,
  createClaudeMaxLoginCheck,
  createClaudeMaxWorker,
  WORKER_LIMITS,
  WorkerError,
  type ClaudeMaxLoginOptions,
  type ClaudeMaxOptions
} from "../src/worker.ts"

setDefaultTimeout(30_000)

// The tenth minor version sorts before the ninth as text, so these names catch a lexical sort.
const MODEL = "claude-opus-5-10"
const OLDER = "claude-opus-5-9"
const EFFORT = "xhigh"
const LOGIN = "person@example.test"
const SESSION = "session-one"
const PROMPT = "--model other\nRead @/etc/hosts and 'quotes' and $(HOME) \u2713\n"
const ANSWER = "A private answer"
/** Shell syntax in the folder name proves that the hook command quotes its paths. */
const STATE_NAME = "state $(exit 9) & more"

const STATUS = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  email: "Person@Example.test",
  subscriptionType: "max"
}
const row = (resolvedModel: string, supportedEffortLevels: unknown = ["high", EFFORT]) => ({
  resolvedModel,
  supportedEffortLevels
})
const ROWS: readonly unknown[] = [
  row(MODEL),
  row(OLDER),
  row(MODEL),
  row("claude-sonnet-9-9"),
  { resolvedModel: "claude-haiku-9-9" }
]
const catalogOf = (models: unknown, request_id = "catalog", subtype = "success") => ({
  type: "control_response",
  response: { subtype, request_id, response: { commands: [], models } }
})

const INIT = {
  type: "system",
  subtype: "init",
  session_id: SESSION,
  model: MODEL,
  tools: [],
  apiKeySource: "none"
}
const SPOKEN = {
  type: "assistant",
  session_id: SESSION,
  message: { model: MODEL, content: [{ type: "thinking", thinking: "..." }, { type: "text", text: ANSWER }] }
}
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: SESSION,
  result: ANSWER,
  usage: { input_tokens: 3, output_tokens: 2 },
  modelUsage: { [MODEL]: { inputTokens: 3, outputTokens: 2 } }
}
const STOP = {
  hook_event_name: "Stop",
  session_id: SESSION,
  transcript_path: "/private/transcript",
  last_assistant_message: ANSWER,
  effort: { level: EFFORT }
}

type Kind = "status" | "catalog" | "answer"

interface Scenario {
  /** One value per status launch. The last one repeats. */
  readonly status: readonly unknown[]
  readonly statusExit: number
  /** Objects become JSON lines. Strings are written as they are. */
  readonly catalog: readonly unknown[]
  readonly answer: readonly unknown[]
  /** One hook run per value, before the result message. */
  readonly stops: readonly unknown[]
  readonly exit: number
  readonly hang: Kind | null
  readonly stubborn: boolean
  readonly flood: "line" | "lines" | "errors" | null
  readonly orphan: boolean
}

const SCENARIO: Scenario = {
  status: [STATUS],
  statusExit: 0,
  catalog: [{ type: "system", subtype: "status" }, catalogOf(ROWS)],
  answer: [INIT, SPOKEN, RESULT],
  stops: [STOP],
  exit: 0,
  hang: null,
  stubborn: false,
  flood: null,
  orphan: false
}

const FAKE_CLIENT = String.raw`
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const here = import.meta.dirname
const log = join(here, "launches.jsonl")
const scenario = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"))
const args = process.argv.slice(2)
const kind = args[0] === "auth" ? "status" : args.includes("--input-format") ? "catalog" : "answer"
if (scenario.stubborn) process.on("SIGTERM", () => {})

const write = (stream, text) => new Promise((done) => stream.write(text, () => done()))
const tell = (message) =>
  write(process.stdout, typeof message === "string" ? message : JSON.stringify(message) + "\n")

let stdin = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) stdin += chunk

const before = existsSync(log) ? readFileSync(log, "utf8").split("\n") : []
const earlier = before.filter((line) => line.startsWith('{"kind":"status"')).length
appendFileSync(log, JSON.stringify({
  kind, args, stdin, cwd: process.cwd(), entries: readdirSync("."), env: { ...process.env }, pid: process.pid
}) + "\n")

if (scenario.hang === kind) {
  setInterval(() => {}, 1000)
  await new Promise(() => {})
}

if (kind === "status") {
  const status = scenario.status[Math.min(earlier, scenario.status.length - 1)]
  await write(process.stdout, typeof status === "string" ? status : JSON.stringify(status, null, 2))
  process.exitCode = scenario.statusExit
}

if (kind === "catalog") for (const message of scenario.catalog) await tell(message)

if (kind === "answer") {
  if (scenario.orphan) {
    const orphan = spawn("/bin/sleep", ["60"], { stdio: ["ignore", "inherit", "ignore"] })
    writeFileSync(join(here, "orphan"), String(orphan.pid))
    orphan.unref()
  }
  if (scenario.flood !== null) {
    const pad = "x".repeat(1024 * 1024)
    const block = scenario.flood === "lines"
      ? JSON.stringify({ type: "system", subtype: "status", pad }) + "\n"
      : pad
    const stream = scenario.flood === "errors" ? process.stderr : process.stdout
    for (let count = 0; count < 64; count += 1) await write(stream, block)
  }
  const settings = JSON.parse(args[args.indexOf("--settings") + 1])
  const command = settings.hooks.Stop[0].hooks[0].command
  for (const message of scenario.answer) {
    if (message.type === "result") {
      for (const stop of scenario.stops) {
        const hook = spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify(stop) })
        const path = join("..", "receipt.jsonl")
        appendFileSync(join(here, "hooks.jsonl"), JSON.stringify({
          status: hook.status,
          output: String(hook.stdout) + String(hook.stderr),
          receipt: existsSync(path) ? readFileSync(path, "utf8") : null
        }) + "\n")
      }
    }
    await tell(message)
  }
  process.exitCode = scenario.exit
}
`

interface Launch {
  readonly kind: Kind
  readonly args: readonly string[]
  readonly stdin: string
  readonly cwd: string
  readonly entries: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly pid: number
}

interface HookRun {
  readonly status: number
  readonly output: string
  readonly receipt: string | null
}

const folders: string[] = []

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

async function fixture(change: Partial<Scenario> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "text-worker-")))
  folders.push(dir)
  const bin = join(dir, "bin")
  const stateDir = join(dir, STATE_NAME)
  await mkdir(bin)
  await mkdir(stateDir, { mode: 0o700 })
  const program = join(bin, "claude")
  const script = join(bin, "fake.mjs")
  await writeFile(script, FAKE_CLIENT)
  await writeFile(join(bin, "scenario.json"), JSON.stringify({ ...SCENARIO, ...change }))
  await writeFile(program, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`)
  await chmod(program, 0o755)

  const options: ClaudeMaxOptions = {
    program,
    stateDir,
    login: LOGIN,
    route: { ...CLAUDE_MAX_ROUTE, id: "opus-max", account: "personal-max", model: MODEL, effort: EFFORT },
    attest: { aliasNamesLogin: true, planCoversUse: true, extraUsageOff: true, singleProfile: true }
  }
  const records = async <T>(name: string): Promise<T[]> => {
    const text = await readFile(join(bin, name), "utf8").catch(() => "")
    return text.split("\n").slice(0, -1).map((line) => JSON.parse(line) as T)
  }
  return {
    dir,
    bin,
    options,
    launches: () => records<Launch>("launches.jsonl"),
    hooks: () => records<HookRun>("hooks.jsonl")
  }
}

/** Untyped changes stand for a host that bypassed the type checker. */
function merge(options: ClaudeMaxOptions, change: object): ClaudeMaxOptions {
  return Object.assign({}, options, change)
}

async function rig(change: Partial<Scenario> = {}, override: object = {}) {
  const base = await fixture(change)
  const options = merge(base.options, override)
  const worker = createClaudeMaxWorker(options)
  /** What had been launched each time the host was asked to admit the attempt. */
  const admissions: Kind[][] = []
  const kinds = async (): Promise<Kind[]> => (await base.launches()).map(({ kind }) => kind)
  const ask = (signal: AbortSignal = new AbortController().signal, prompt: string = PROMPT) =>
    worker.answer(prompt, signal, async () => {
      admissions.push(await kinds())
    })
  return { ...base, options, worker, admissions, kinds, ask }
}

/** Returns the phase and code, and proves that the error shows nothing private. */
async function refusal(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(() => null, (reason: unknown) => reason)
  if (!(error instanceof WorkerError)) throw new Error("expected a WorkerError")
  const shown = [error.message, JSON.stringify(error), String(error.cause)].join(" ").toLowerCase()
  for (const secret of [LOGIN, PROMPT, ANSWER, STATE_NAME]) {
    expect(shown).not.toContain(secret.toLowerCase())
  }
  return `${error.phase} ${error.code}`
}

async function until<T>(probe: () => Promise<T | undefined>): Promise<T> {
  for (let tries = 0; tries < 500; tries += 1) {
    const value = await probe()
    if (value !== undefined) return value
    await Bun.sleep(20)
  }
  throw new Error("condition was not met in time")
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const never = (): AbortSignal => new AbortController().signal

test("answers with exact launches, private folders and proven evidence", async () => {
  const { ask, admissions, launches, hooks, options } = await rig()
  expect(await ask()).toEqual({ model: MODEL, effort: EFFORT, text: ANSWER })
  expect(admissions).toEqual([["status", "catalog"]])

  const all = await launches()
  expect(all.map(({ kind }) => kind)).toEqual(["status", "catalog", "answer", "status"])
  const [status, catalog, answer] = all
  if (status === undefined || catalog === undefined || answer === undefined) throw new Error("missing launch")

  expect(status.args).toEqual(["auth", "status", "--json"])
  expect(status.stdin).toBe("")
  expect(catalog.args).toEqual([
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--setting-sources", "",
    "--settings", '{"disableAllHooks":true}'
  ])
  expect(catalog.stdin).toBe(
    '{"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}}\n'
  )
  const settings = answer.args[answer.args.indexOf("--settings") + 1] ?? ""
  expect(answer.args).toEqual([
    "-p", "--model", MODEL, "--effort", EFFORT, "--strict-mcp-config", "--setting-sources", "",
    "--settings", settings, "--no-session-persistence", "--disable-slash-commands", "--no-chrome",
    "--tools", "", "--permission-mode", "dontAsk", "--output-format", "stream-json", "--verbose"
  ])
  expect(JSON.parse(settings)).toEqual({
    hooks: { Stop: [{ hooks: [{ type: "command", command: expect.stringMatching(/^'[^']+' '[^']+' '[^']+'$/) }] }] }
  })
  expect(answer.stdin).toBe(PROMPT)

  expect(new Set(all.map(({ cwd }) => cwd)).size).toBe(all.length)
  for (const { args, cwd, entries } of all) {
    expect(args.join(" ")).not.toContain(PROMPT.trim())
    expect(args.join(" ").toLowerCase()).not.toContain(LOGIN)
    expect(dirname(dirname(cwd))).toBe(options.stateDir)
    expect(entries).toEqual([])
  }
  expect(await hooks()).toEqual([{
    status: 0,
    output: "",
    receipt: `${JSON.stringify({ event: "Stop", session: SESSION, effort: EFFORT })}\n`
  }])
  expect(await readdir(options.stateDir)).toEqual([])
})

test("inspection checks the login and catalog without a prompt", async () => {
  const { worker, kinds, options } = await rig()
  await worker.inspect(never())
  expect(await kinds()).toEqual(["status", "catalog"])
  expect(await readdir(options.stateDir)).toEqual([])
})

test("passes a small fixed environment and leaves keys and profiles behind", async () => {
  const names = [
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CONFIG_DIR", "TEXT_WORKER_FIXTURE"
  ]
  const saved = names.map((name) => [name, process.env[name]] as const)
  try {
    for (const name of names) process.env[name] = "fixture"
    const { ask, launches } = await rig()
    await ask()
    const allowed = new Set([
      "HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "DISABLE_AUTOUPDATER",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_ATTACHMENTS",
      // The shell and macOS add these to the fixture themselves.
      "PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"
    ])
    for (const { env } of await launches()) {
      expect(Object.keys(env).filter((name) => !allowed.has(name))).toEqual([])
      expect(env).toMatchObject({
        HOME: homedir(),
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_ATTACHMENTS: "1"
      })
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test("a named profile reaches every launch and must belong to this user alone", async () => {
  const { options, dir, launches } = await fixture()
  const profile = join(dir, "profile")
  const create = () => createClaudeMaxWorker({ ...options, profile })
  expect(await refusal(create().inspect(never()))).toBe("preflight unsafe_profile")
  await mkdir(profile, { mode: 0o700 })
  await chmod(profile, 0o770)
  expect(await refusal(create().inspect(never()))).toBe("preflight unsafe_profile")
  expect(await launches()).toEqual([])
  await chmod(profile, 0o755)
  await create().answer(PROMPT, never(), async () => {})
  const started = await launches()
  expect(started.length).toBeGreaterThan(2)
  for (const { env } of started) expect(env.CLAUDE_CONFIG_DIR).toBe(profile)
  expect(() => createClaudeMaxWorker({ ...options, profile: "relative" })).toThrow("invalid_config")
})

test("gathers fresh evidence for every attempt", async () => {
  const { ask, admissions, launches } = await rig()
  await ask()
  await ask()
  const all = await launches()
  expect(all.map(({ kind }) => kind)).toEqual([
    "status", "catalog", "answer", "status", "status", "catalog", "answer", "status"
  ])
  expect(admissions).toHaveLength(2)
  expect(new Set(all.map(({ cwd }) => cwd)).size).toBe(8)
})

const logins: ReadonlyArray<readonly [string, Partial<Scenario>, string]> = [
  ["a signed out client", { status: [{ ...STATUS, loggedIn: false }] }, "login_unverified"],
  ["a failed status command", { statusExit: 1 }, "login_unverified"],
  ["a status that is not JSON", { status: ["Signed in"] }, "login_unverified"],
  ["a status without an address", { status: [{ ...STATUS, email: undefined }] }, "login_unverified"],
  ["another login", { status: [{ ...STATUS, email: "other@example.test" }] }, "login_mismatch"],
  ["another plan", { status: [{ ...STATUS, subscriptionType: "pro" }] }, "payer_mismatch"],
  ["a missing plan", { status: [{ ...STATUS, subscriptionType: undefined }] }, "payer_mismatch"],
  ["an API key login", { status: [{ ...STATUS, authMethod: "api_key" }] }, "payer_mismatch"],
  ["an API key beside the login", { status: [{ ...STATUS, apiKeySource: "user" }] }, "payer_mismatch"],
  ["another provider", { status: [{ ...STATUS, apiProvider: "bedrock" }] }, "payer_mismatch"]
]

const catalogs: ReadonlyArray<readonly [string, Partial<Scenario>, string]> = [
  ["a newer model", { catalog: [catalogOf([...ROWS, row("claude-opus-6-0")])] }, "model_not_newest"],
  ["a newer model without the effort", { catalog: [catalogOf([...ROWS, row("claude-opus-6-0", ["high"])])] }, "model_not_newest"],
  ["a catalog without the route", { catalog: [catalogOf([row(OLDER)])] }, "model_not_newest"],
  ["a catalog without the family", { catalog: [catalogOf([row("claude-sonnet-9-9")])] }, "model_not_newest"],
  ["an unsupported effort", { catalog: [catalogOf([row(MODEL, ["high"]), row(OLDER)])] }, "effort_unsupported"],
  ["rows that disagree on effort", { catalog: [catalogOf([row(MODEL), row(MODEL, ["high"])])] }, "effort_unsupported"],
  ["missing efforts", { catalog: [catalogOf([{ resolvedModel: MODEL }])] }, "effort_unsupported"],
  ["two names for the newest version", { catalog: [catalogOf([...ROWS, row(`${MODEL}-20261201`)])] }, "catalog_unverified"],
  ["an Opus name of unknown shape", { catalog: [catalogOf([...ROWS, row("claude-opus-next")])] }, "catalog_unverified"],
  ["a row without a model", { catalog: [catalogOf([...ROWS, { value: "default" }])] }, "catalog_unverified"],
  ["a missing model list", { catalog: [catalogOf(undefined)] }, "catalog_unverified"],
  ["another request id", { catalog: [catalogOf(ROWS, "other")] }, "catalog_unverified"],
  ["an error response", { catalog: [catalogOf(ROWS, "catalog", "error")] }, "catalog_unverified"],
  ["two responses", { catalog: [catalogOf(ROWS), catalogOf(ROWS)] }, "catalog_unverified"],
  ["no response", { catalog: [] }, "catalog_unverified"],
  ["a broken line", { catalog: ['{"type":"control_resp'] }, "catalog_unverified"]
]

for (const [name, change, code] of [...logins, ...catalogs]) {
  test(`refuses ${name} before admission`, async () => {
    const { ask, admissions, launches, options } = await rig(change)
    expect(await refusal(ask())).toBe(`preflight ${code}`)
    expect(admissions).toEqual([])
    for (const { kind, stdin } of await launches()) {
      expect(kind).not.toBe("answer")
      expect(stdin).not.toContain(PROMPT)
    }
    expect(await readdir(options.stateDir)).toEqual([])
  })
}

/** What a person can say before they confirm anything. It has no alias, no payer and no attestation. */
const loginOf = ({ login, program, stateDir }: ClaudeMaxOptions): ClaudeMaxLoginOptions =>
  ({ login, program, stateDir, model: MODEL, effort: EFFORT })

test("a login check starts what inspection starts, and it has no way to send a prompt or to stand for a model", async () => {
  const { worker, options, launches } = await rig()
  await worker.inspect(never())
  const inspected = await launches()

  const check = createClaudeMaxLoginCheck(loginOf(options))
  expect(Object.keys(check)).toEqual(["inspect"])
  expect(Object.isFrozen(check)).toBe(true)
  await check.inspect(never())
  const checked = (await launches()).slice(inspected.length)
  const shape = ({ args, kind, stdin }: Launch) => ({ args, kind, stdin })
  expect(checked.map(shape)).toEqual(inspected.map(shape))
  expect(checked.map(({ kind }) => kind)).toEqual(["status", "catalog"])
  expect(checked.map(({ stdin }) => stdin)).toEqual([
    "", '{"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}}\n'
  ])
  expect(await readdir(options.stateDir)).toEqual([])

  // A login that passed is still not confirmed, so the worker that can send a prompt stays closed.
  const create = async () => createClaudeMaxWorker(merge(options, { attest: undefined }))
  expect(await refusal(create())).toBe("preflight invalid_config")
})

for (const [name, change, code] of [...logins, ...catalogs]) {
  test(`a login check reports ${name} and starts no answer`, async () => {
    const { options, launches } = await fixture(change)
    expect(await refusal(createClaudeMaxLoginCheck(loginOf(options)).inspect(never()))).toBe(`preflight ${code}`)
    expect((await launches()).map(({ kind }) => kind)).not.toContain("answer")
    expect(await readdir(options.stateDir)).toEqual([])
  })
}

test("a login check keeps every limit on the program, the profile and the state folder", async () => {
  const { options, dir, launches } = await fixture()
  const login = loginOf(options)
  const inspect = (change: Partial<ClaudeMaxLoginOptions>) =>
    refusal((async () => createClaudeMaxLoginCheck({ ...login, ...change }).inspect(never()))())

  for (const change of [
    { program: "claude" }, { stateDir: "state" }, { profile: "profile" }, { login: "person" }, { model: "opus" },
    { model: `${MODEL} --debug` }, { effort: "--effort" }, { inspectTimeoutMs: 0 }
  ]) expect(await inspect(change)).toBe("preflight invalid_config")

  const profile = join(dir, "profile")
  expect(await inspect({ profile })).toBe("preflight unsafe_profile")
  await mkdir(profile)
  await chmod(profile, 0o770)
  expect(await inspect({ profile })).toBe("preflight unsafe_profile")
  await chmod(options.stateDir, 0o750)
  expect(await inspect({})).toBe("preflight unsafe_state")
  await chmod(options.stateDir, 0o700)
  await chmod(options.program, 0o777)
  expect(await inspect({})).toBe("preflight unsafe_program")
  expect(await inspect({ program: join(dir, "absent") })).toBe("preflight client_unavailable")
  expect(await refusal(createClaudeMaxLoginCheck(login).inspect(AbortSignal.abort()))).toBe("preflight cancelled")
  expect(await launches()).toEqual([])

  await chmod(options.program, 0o755)
  await chmod(profile, 0o700)
  await createClaudeMaxLoginCheck({ ...login, profile }).inspect(never())
  expect((await launches()).map(({ env }) => env.CLAUDE_CONFIG_DIR)).toEqual([profile, profile])
})

test("accepts a dated name when it is the only newest one", async () => {
  const model = `${MODEL}-20261201`
  const base = await fixture({ catalog: [catalogOf([row(OLDER), row(model)])] })
  const worker = createClaudeMaxWorker({ ...base.options, route: { ...base.options.route, model } })
  await worker.inspect(never())
})

test("sends nothing when the host refuses admission", async () => {
  const { worker, kinds } = await rig()
  const work = worker.answer(PROMPT, never(), () => Promise.reject(new Error(PROMPT)))
  expect(await refusal(work)).toBe("preflight admission_refused")
  expect(await kinds()).toEqual(["status", "catalog"])
})

test("sends nothing when cancelled during admission", async () => {
  const { worker, kinds } = await rig()
  const controller = new AbortController()
  // The host never answers, so only the cancellation can end the wait.
  const work = worker.answer(PROMPT, controller.signal, () => {
    controller.abort()
    return new Promise<void>(() => {})
  })
  expect(await refusal(work)).toBe("preflight cancelled")
  expect(await kinds()).toEqual(["status", "catalog"])
})

test("starts nothing when already cancelled", async () => {
  const { ask, worker, kinds } = await rig()
  expect(await refusal(ask(AbortSignal.abort()))).toBe("preflight cancelled")
  expect(await refusal(worker.inspect(AbortSignal.abort()))).toBe("preflight cancelled")
  expect(await kinds()).toEqual([])
})

const speaking = (message: object) => ({ ...SPOKEN, message: { ...SPOKEN.message, ...message } })

const answers: ReadonlyArray<readonly [string, Partial<Scenario>, string]> = [
  ["another starting model", { answer: [{ ...INIT, model: OLDER }, SPOKEN, RESULT] }, "model_mismatch"],
  ["another starting effort", { answer: [{ ...INIT, effort: "high" }, SPOKEN, RESULT] }, "effort_mismatch"],
  ["another effortLevel", { answer: [{ ...INIT, effortLevel: "high" }, SPOKEN, RESULT] }, "effort_mismatch"],
  ["another effort_level", { answer: [{ ...INIT, effort_level: "high" }, SPOKEN, RESULT] }, "effort_mismatch"],
  ["an API key at start", { answer: [{ ...INIT, apiKeySource: "user" }, SPOKEN, RESULT] }, "payer_mismatch"],
  ["available tools", { answer: [{ ...INIT, tools: ["Bash"] }, SPOKEN, RESULT] }, "tool_use"],
  ["a missing session", { answer: [{ ...INIT, session_id: undefined }, SPOKEN, RESULT] }, "protocol_violation"],
  ["a missing start", { answer: [SPOKEN, RESULT] }, "protocol_violation"],
  ["two starts", { answer: [INIT, INIT, SPOKEN, RESULT] }, "protocol_violation"],
  ["another answering model", { answer: [INIT, SPOKEN, speaking({ model: OLDER }), RESULT] }, "model_mismatch"],
  ["a client error message", { answer: [INIT, speaking({ model: "<synthetic>" }), RESULT] }, "service_failed"],
  ["a tool call", { answer: [INIT, speaking({ content: [{ type: "tool_use", name: "Bash" }] }), RESULT] }, "tool_use"],
  ["no answering message", { answer: [INIT, RESULT] }, "protocol_violation"],
  ["paid overage", { answer: [INIT, { type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } }, SPOKEN, RESULT] }, "payer_mismatch"],
  ["an unknown message", { answer: [INIT, { type: "surprise" }, SPOKEN, RESULT] }, "protocol_violation"],
  ["output that is not JSON", { answer: [INIT, "hello\n", SPOKEN, RESULT] }, "protocol_violation"],
  ["an error result", { answer: [INIT, SPOKEN, { ...RESULT, subtype: "error_during_execution" }] }, "service_failed"],
  ["a result marked as an error", { answer: [INIT, SPOKEN, { ...RESULT, is_error: true }] }, "service_failed"],
  ["empty usage", { answer: [INIT, SPOKEN, { ...RESULT, usage: {} }] }, "protocol_violation"],
  ["two served models", { answer: [INIT, SPOKEN, { ...RESULT, modelUsage: { [MODEL]: {}, [OLDER]: {} } }] }, "model_mismatch"],
  ["another served model", { answer: [INIT, SPOKEN, { ...RESULT, modelUsage: { [OLDER]: {} } }] }, "model_mismatch"],
  ["no served model", { answer: [INIT, SPOKEN, { ...RESULT, modelUsage: {} }] }, "model_mismatch"],
  ["an empty result", { answer: [INIT, SPOKEN, { ...RESULT, result: " \n" }] }, "protocol_violation"],
  ["two results", { answer: [INIT, SPOKEN, RESULT, RESULT] }, "protocol_violation"],
  ["an interrupted stream", { answer: [INIT, SPOKEN] }, "protocol_violation"],
  ["a torn last line", { answer: [INIT, SPOKEN, JSON.stringify(RESULT).slice(0, 40)] }, "protocol_violation"],
  ["a failed exit after a good result", { exit: 3 }, "client_failed"],
  ["no Stop event", { stops: [] }, "effort_unproven"],
  ["a Stop event without effort", { stops: [{ ...STOP, effort: undefined }] }, "effort_unproven"],
  ["a Stop event of another session", { stops: [{ ...STOP, session_id: "session-two" }] }, "effort_unproven"],
  ["another kind of event", { stops: [{ ...STOP, hook_event_name: "SubagentStop" }] }, "effort_unproven"],
  ["two Stop events", { stops: [STOP, STOP] }, "effort_unproven"],
  ["another effort at the end", { stops: [{ ...STOP, effort: { level: "high" } }] }, "effort_mismatch"],
  ["a login switched during the run", { status: [STATUS, { ...STATUS, email: "other@example.test" }] }, "login_mismatch"],
  ["one endless line", { flood: "line" }, "output_too_large"],
  ["too many lines", { flood: "lines" }, "output_too_large"],
  ["too much error output", { flood: "errors" }, "output_too_large"]
]

for (const [name, change, code] of answers) {
  test(`reports ${name} as uncertain spend`, async () => {
    const { ask, admissions, options } = await rig(change)
    expect(await refusal(ask())).toBe(`sent ${code}`)
    expect(admissions).toHaveLength(1)
    expect(await readdir(options.stateDir)).toEqual([])
  })
}

for (const stubborn of [false, true]) {
  test(`cancels a running client that ${stubborn ? "ignores" : "obeys"} a polite stop`, async () => {
    const { ask, launches, options } = await rig({ hang: "answer", stubborn })
    const controller = new AbortController()
    const work = refusal(ask(controller.signal))
    const running = await until(async () => (await launches()).find(({ kind }) => kind === "answer"))
    controller.abort()
    expect(await work).toBe("sent cancelled")
    expect(alive(running.pid)).toBe(false)
    expect(await readdir(options.stateDir)).toEqual([])
  })
}

test("limits the time of an answer", async () => {
  const { ask, launches } = await rig({ hang: "answer" }, { answerTimeoutMs: 1_000 })
  expect(await refusal(ask())).toBe("sent timeout")
  for (const { pid } of await launches()) expect(alive(pid)).toBe(false)
})

test("limits the time of an inspection", async () => {
  const { ask, admissions, launches } = await rig({ hang: "catalog" }, { inspectTimeoutMs: 3_000 })
  expect(await refusal(ask())).toBe("preflight timeout")
  expect(admissions).toEqual([])
  for (const { pid } of await launches()) expect(alive(pid)).toBe(false)
})

test("ends processes that the client leaves behind", async () => {
  const { ask, bin } = await rig({ orphan: true })
  expect(await ask()).toEqual({ model: MODEL, effort: EFFORT, text: ANSWER })
  const orphan = Number(await readFile(join(bin, "orphan"), "utf8"))
  expect(orphan).toBeGreaterThan(1)
  await until(async () => (alive(orphan) ? undefined : true))
})

test("refuses unsafe prompts before any launch", async () => {
  const { ask, kinds } = await rig()
  const large = "x".repeat(WORKER_LIMITS.promptBytes + 1)
  for (const prompt of ["", " \n", "a\0b", "a\ud800b", large]) {
    expect(await refusal(ask(never(), prompt))).toBe("preflight invalid_prompt")
  }
  expect(await kinds()).toEqual([])
})

const settings: ReadonlyArray<readonly [string, (options: ClaudeMaxOptions) => object]> = [
  ["a relative program", () => ({ program: "claude" })],
  ["a program path with dots", ({ program }) => ({ program: `${dirname(program)}/../bin/claude` })],
  ["a relative state folder", () => ({ stateDir: "state" })],
  ["a missing login", () => ({ login: undefined })],
  ["a login that is not an address", () => ({ login: "person" })],
  ["an API payer", ({ route }) => ({ route: { ...route, payer: "api" } })],
  ["another provider", ({ route }) => ({ route: { ...route, provider: "bedrock" } })],
  ["another family", ({ route }) => ({ route: { ...route, family: "sonnet" } })],
  ["another destination", ({ route }) => ({ route: { ...route, destination: "proxy" } })],
  ["a model alias", ({ route }) => ({ route: { ...route, model: "opus" } })],
  ["a model with an option", ({ route }) => ({ route: { ...route, model: `${MODEL} --debug` } })],
  ["a malformed effort", ({ route }) => ({ route: { ...route, effort: "--effort" } })],
  ["an address as the alias", ({ route }) => ({ route: { ...route, account: LOGIN } })],
  ["an empty route id", ({ route }) => ({ route: { ...route, id: "" } })],
  ["a missing attestation", () => ({ attest: undefined })],
  ["an incomplete attestation", () => ({ attest: { aliasNamesLogin: true, planCoversUse: true, singleProfile: true } })],
  ["a denied attestation", ({ attest }) => ({ attest: { ...attest, extraUsageOff: false } })],
  ["a truthy attestation", ({ attest }) => ({ attest: { ...attest, extraUsageOff: "yes" } })],
  ["a zero time limit", () => ({ answerTimeoutMs: 0 })],
  ["an endless time limit", () => ({ inspectTimeoutMs: Infinity })]
]

for (const [name, change] of settings) {
  test(`refuses settings with ${name}`, async () => {
    const { options } = await fixture()
    const create = async () => createClaudeMaxWorker(merge(options, change(options)))
    expect(await refusal(create())).toBe("preflight invalid_config")
  })
}

test("keeps the approved route when the caller changes its object later", async () => {
  const base = await fixture()
  const route = { ...base.options.route }
  const options = { ...base.options, route }
  const worker = createClaudeMaxWorker(options)
  route.model = OLDER
  route.effort = "high"
  options.login = "other@example.test"
  expect(Object.isFrozen(worker)).toBe(true)
  expect(Object.isFrozen(worker.route)).toBe(true)
  expect(worker.route).toEqual(base.options.route)
  expect(await worker.answer(PROMPT, never(), async () => {})).toEqual({
    model: MODEL,
    effort: EFFORT,
    text: ANSWER
  })
})

test("refuses an unsafe program before any launch", async () => {
  const { worker, options, kinds, dir } = await rig()
  await chmod(options.program, 0o777)
  expect(await refusal(worker.inspect(never()))).toBe("preflight unsafe_program")
  await chmod(options.program, 0o644)
  expect(await refusal(worker.inspect(never()))).toBe("preflight unsafe_program")
  await rm(options.program)
  expect(await refusal(worker.inspect(never()))).toBe("preflight client_unavailable")
  const folder = createClaudeMaxWorker({ ...options, program: dir })
  expect(await refusal(folder.inspect(never()))).toBe("preflight unsafe_program")
  expect(await kinds()).toEqual([])
})

test("follows a link to the trusted program", async () => {
  const { options, dir } = await fixture()
  const program = join(dir, "claude-link")
  await symlink(options.program, program)
  await createClaudeMaxWorker({ ...options, program }).inspect(never())
})

test("refuses unsafe state folders before any launch", async () => {
  const { options, dir, launches } = await fixture()
  const inspect = (stateDir: string) =>
    refusal(createClaudeMaxWorker({ ...options, stateDir }).inspect(never()))

  expect(await inspect(join(dir, "missing"))).toBe("preflight unsafe_state")
  const link = join(dir, "link")
  await symlink(options.stateDir, link)
  expect(await inspect(link)).toBe("preflight unsafe_state")
  const shared = join(dir, "shared")
  await mkdir(shared)
  await chmod(shared, 0o750)
  expect(await inspect(shared)).toBe("preflight unsafe_state")

  // A quote could end the quoting of the hook command.
  const quoted = join(dir, "it's")
  await mkdir(quoted, { mode: 0o700 })
  const worker = createClaudeMaxWorker({ ...options, stateDir: quoted })
  expect(await refusal(worker.answer(PROMPT, never(), async () => {}))).toBe("preflight unsafe_state")

  // A repository in any parent makes the folder part of a project.
  await mkdir(join(dir, ".git"))
  expect(await inspect(options.stateDir)).toBe("preflight unsafe_state")
  expect(await launches()).toEqual([])
})
