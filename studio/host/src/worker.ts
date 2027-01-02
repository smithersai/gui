/**
 * Text workers. Each one answers a single in-memory prompt on one approved route.
 *
 * This file has three parts. The first is the provider-neutral contract. The second runs one
 * bounded process. The third is an adapter for Claude Code signed in to a Max subscription, and
 * only that part knows the client's flags and messages.
 *
 *   const worker = createClaudeMaxWorker({
 *     program: "/absolute/path/to/claude",
 *     stateDir: "/absolute/private/folder",       // exists, mode 0700, outside every project
 *     login: loginFromPrivateSettings,            // the email address of the expected login
 *     route: {
 *       ...CLAUDE_MAX_ROUTE,
 *       id: "opus-max",
 *       account: "personal-max",                  // a public alias, never the address
 *       model: "claude-opus-5-6",
 *       effort: "xhigh"
 *     },
 *     attest: { aliasNamesLogin: true, planCoversUse: true, extraUsageOff: true, singleProfile: true }
 *   })
 *   await worker.inspect(signal)
 *   const { text } = await worker.answer(prompt, signal, recordAdmission)
 *
 * What the operator must verify before attesting
 * 1. aliasNamesLogin. The alias in `route.account` stands for the login in `login`. The client
 *    proves the login on every attempt. It cannot know the alias.
 * 2. planCoversUse. The Max plan and its terms cover this use, and its limits are acceptable.
 * 3. extraUsageOff. Extra usage is turned off in the account's usage settings. The client does
 *    not report this setting before a prompt is sent. A reported overage fails the answer, but
 *    by then the spend has happened.
 * 4. singleProfile. Claude Code is a native install that is already signed in, either with its default
 *    profile in the home folder or with the one that `profile` names. The login check proves which. No managed policy adds hooks, an API key helper or another model.
 *
 * Before anyone attests, `createClaudeMaxLoginCheck` runs the same login and catalog checks. It returns
 * an object that can only inspect, so it cannot send a prompt and it approves nothing for the host. A
 * managed policy of this computer stays outside what it can see, as in point 4.
 *
 * Rules for the host
 * - Run on Bun itself. A compiled single-file app cannot run the effort helper.
 * - Never retry an error whose phase is "sent". The prompt may have left and spend is uncertain.
 * - Errors carry a code and a phase only. Prompts, answers, addresses and paths are never logged.
 * - This module never signs in, signs out, updates the client or opens its account files.
 */
import { spawn } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

// The provider-neutral contract

export interface WorkerRoute {
  readonly id: string
  readonly provider: string
  readonly family: string
  readonly account: string
  readonly payer: string
  readonly destination: string
  readonly model: string
  readonly effort: string
}
/** Another model may take over only when the same account pays and the data goes to the same place. */
export const sharesBoundary = (one: WorkerRoute, other: WorkerRoute): boolean =>
  (["provider", "account", "payer", "destination"] as const).every((field) => one[field] === other[field])

export interface ServiceAnswer {
  readonly model: string
  readonly effort: string
  readonly text: string
}
export interface TextWorker {
  readonly route: WorkerRoute
  /** Fresh login and catalog evidence. Throws on unavailable, missing, ambiguous or changed. */
  inspect(signal: AbortSignal): Promise<void>
  /** The worker checks again on every launch, including after reconnect and retry.
   * Await admitted once after revalidation, before sending source to the provider.
   * Rejection or cancellation means no provider prompt may be sent.
   * Never assign an invented provider reference. An offline or opaque harness cannot return a ServiceAnswer.
   */
  answer(prompt: string, signal: AbortSignal, admitted: () => Promise<void>): Promise<ServiceAnswer>
}
/**
 * The `inspect` of a worker and nothing else, for a login that nobody has confirmed yet. It has no
 * route, so the host cannot use it as a model, and no `answer`, so it cannot send a prompt.
 */
export type LoginCheck = Pick<TextWorker, "inspect">

export const WORKER_LIMITS = {
  promptBytes: 2 * 1024 * 1024,
  /** One line of client output. */
  lineBytes: 8 * 1024 * 1024,
  /** All client output of one process. */
  outputBytes: 16 * 1024 * 1024,
  errorBytes: 1024 * 1024,
  receiptBytes: 4096,
  catalogRows: 256,
  textLength: 256,
  timeoutMs: 2 ** 31 - 1,
  /** Time between a polite stop and a forced one. */
  graceMs: 2_000
} as const

export type WorkerErrorCode =
  | "invalid_config"
  | "invalid_prompt"
  | "unsafe_program"
  | "unsafe_profile"
  | "unsafe_state"
  | "local_failure"
  | "client_unavailable"
  | "client_failed"
  | "login_unverified"
  | "login_mismatch"
  | "payer_mismatch"
  | "catalog_unverified"
  | "model_not_newest"
  | "effort_unsupported"
  | "admission_refused"
  | "cancelled"
  | "timeout"
  | "output_too_large"
  | "protocol_violation"
  | "service_failed"
  | "model_mismatch"
  | "effort_mismatch"
  | "effort_unproven"
  | "tool_use"

/**
 * "preflight" means admission never completed and nothing was sent.
 * "admitted" means admission completed and nothing was sent.
 * "sent" means a process was given the prompt, so spend is uncertain.
 */
export type WorkerPhase = "preflight" | "admitted" | "sent"

/** Holds fixed words only. It never repeats client output, an address, a path or a prompt. */
export class WorkerError extends Error {
  override readonly name = "WorkerError"
  readonly code: WorkerErrorCode
  readonly phase: WorkerPhase

  constructor(code: WorkerErrorCode, phase: WorkerPhase = "preflight") {
    super(`${code} (${phase})`)
    this.code = code
    this.phase = phase
  }
}

export function fail(code: WorkerErrorCode): never {
  throw new WorkerError(code)
}

/** Drops the original error, because system errors carry private paths. */
export function sanitize(error: unknown, phase: WorkerPhase = "preflight"): WorkerError {
  return new WorkerError(error instanceof WorkerError ? error.code : "local_failure", phase)
}

export function requireActive(signal: AbortSignal): void {
  if (signal.aborted) fail("cancelled")
}

export function requirePrompt(prompt: string): void {
  if (
    typeof prompt !== "string" || prompt.trim() === "" || !prompt.isWellFormed() ||
    prompt.includes("\0") || Buffer.byteLength(prompt) > WORKER_LIMITS.promptBytes
  ) {
    fail("invalid_prompt")
  }
}

/** Waits for the host once. Cancelling ends the wait even if the host never answers. */
export async function admit(admitted: () => Promise<void>, signal: AbortSignal): Promise<void> {
  requireActive(signal)
  let onAbort = (): void => {}
  const cancelled = new Promise<never>((_, refuse) => {
    onAbort = () => refuse(new WorkerError("cancelled"))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  const accepted = Promise.resolve().then(admitted).catch(() => fail("admission_refused"))
  try {
    await Promise.race([accepted, cancelled])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function parseObject(text: string, code: WorkerErrorCode): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    fail(code)
  }
  return isObject(value) ? value : fail(code)
}

// One bounded process

export interface Session {
  /** Resolved once per attempt, so an update between two launches cannot swap the program. */
  readonly program: string
  readonly root: string
  readonly env: Readonly<Record<string, string>>
}

interface Launch {
  readonly args: readonly string[]
  readonly input: string
  readonly timeoutMs: number
  /** Receives each line that is not blank. Throwing stops the process. */
  readonly onLine: (line: string) => void
}

/** Process groups that have not ended. A group leaves the set before its number can be reused. */
const liveGroups = new Set<number>()

process.on("exit", () => {
  for (const pid of liveGroups) signalGroup(pid, "SIGKILL")
})

function signalGroup(pid: number, name: NodeJS.Signals): void {
  if (!liveGroups.has(pid)) return
  try {
    process.kill(-pid, name)
  } catch {
    // The group has already ended.
  }
}

/**
 * Runs the program in its own process group and a new empty folder. Resolves to whether it exited
 * with success, after its output was read and its whole group ended. A stop is polite at first,
 * because killing a client while it renews its login could sign the person out.
 */
export async function run(session: Session, launch: Launch, signal: AbortSignal): Promise<boolean> {
  const cwd = await mkdtemp(join(session.root, "cwd-"))
  requireActive(signal)
  return new Promise<boolean>((done, refuse) => {
    const child = spawn(session.program, launch.args, { cwd, env: session.env, detached: true })
    const { pid } = child
    const lines = lineReader(launch.onLine)
    const timers: Array<ReturnType<typeof setTimeout>> = []
    let failure: WorkerError | null = null
    let errorBytes = 0
    let clean = false

    const later = (ms: number, work: () => void): void => {
      timers.push(setTimeout(work, ms))
    }
    const settle = (): void => {
      for (const timer of timers) clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
      if (pid !== undefined) {
        signalGroup(pid, "SIGKILL")
        liveGroups.delete(pid)
        child.stdout.destroy()
        child.stderr.destroy()
      }
      if (failure === null) done(clean)
      else refuse(failure)
    }
    const stop = (error: unknown): void => {
      if (failure !== null) return
      failure = sanitize(error)
      if (pid === undefined) return settle()
      signalGroup(pid, "SIGTERM")
      later(WORKER_LIMITS.graceMs, () => signalGroup(pid, "SIGKILL"))
      later(WORKER_LIMITS.graceMs * 2, settle)
    }
    const read = (work: () => void): void => {
      if (failure !== null) return
      try {
        work()
      } catch (error) {
        stop(error)
      }
    }
    const cancel = (): void => stop(new WorkerError("cancelled"))

    child.on("error", () => {
      if (pid === undefined) stop(new WorkerError("client_unavailable"))
    })
    signal.addEventListener("abort", cancel, { once: true })
    later(launch.timeoutMs, () => stop(new WorkerError("timeout")))
    // Without a process there are no streams, and the error event above reports the failure.
    if (pid === undefined) return
    liveGroups.add(pid)

    child.stdout.on("data", (chunk: Buffer) => read(() => lines.push(chunk)))
    child.stderr.on("data", (chunk: Buffer) => {
      errorBytes += chunk.length
      if (errorBytes > WORKER_LIMITS.errorBytes) stop(new WorkerError("output_too_large"))
    })
    child.on("exit", (code, killer) => {
      clean = code === 0 && killer === null
      signalGroup(pid, "SIGKILL")
      liveGroups.delete(pid)
      // A process that escaped the group could hold the pipes open forever.
      later(WORKER_LIMITS.graceMs, () => {
        failure ??= new WorkerError("client_failed")
        settle()
      })
    })
    child.on("close", () => {
      read(lines.end)
      settle()
    })
    // A client that closes its input early is judged by its output and exit.
    child.stdin.on("error", () => {})
    child.stdin.end(launch.input)
  })
}

function lineReader(onLine: (line: string) => void) {
  let parts: Buffer[] = []
  let held = 0
  let total = 0

  const hold = (part: Buffer): void => {
    held += part.length
    if (held > WORKER_LIMITS.lineBytes) fail("output_too_large")
    if (part.length > 0) parts.push(part)
  }
  const flush = (): void => {
    const bytes = Buffer.concat(parts)
    parts = []
    held = 0
    let line = ""
    try {
      line = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      fail("protocol_violation")
    }
    if (line.trim() !== "") onLine(line)
  }
  return {
    push(chunk: Buffer): void {
      total += chunk.length
      if (total > WORKER_LIMITS.outputBytes) fail("output_too_large")
      let from = 0
      for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
        hold(chunk.subarray(from, at))
        flush()
        from = at + 1
      }
      hold(chunk.subarray(from))
    },
    end: flush
  }
}

// Claude Code signed in to a Max subscription

/** The only provider, payer and destination this adapter serves. API accounts are refused. */
export const CLAUDE_MAX_ROUTE = {
  provider: "anthropic",
  family: "opus",
  payer: "claude-max-subscription",
  destination: "anthropic"
} as const

/** Facts the client cannot prove. The file comment says how to verify each one. */
export interface ClaudeMaxAttestation {
  readonly aliasNamesLogin: true
  readonly planCoversUse: true
  readonly extraUsageOff: true
  readonly singleProfile: true
}

export interface ClaudeMaxOptions {
  /** Absolute path of the trusted client. A link is resolved again for every attempt. */
  readonly program: string
  /** Existing folder with mode 0700, owned by this user and outside every Git project. */
  readonly stateDir: string
  /** Private. The email address that must be signed in. */
  readonly login: string
  /** Absolute path of the client's own settings folder, for people with more than one login. */
  readonly profile?: string
  readonly route: WorkerRoute
  readonly attest: ClaudeMaxAttestation
  /** Limit for each login or catalog check. */
  readonly inspectTimeoutMs?: number
  readonly answerTimeoutMs?: number
}

/** What the client proves by itself. It names no account or payer, so it needs no attestation. */
export type ClaudeMaxLoginOptions =
  & Pick<ClaudeMaxOptions, "program" | "stateDir" | "login" | "profile" | "inspectTimeoutMs">
  & Pick<WorkerRoute, "model" | "effort">

/** All that the login and catalog checks read. `ask` needs a whole Config, so a Target cannot reach it. */
interface Target {
  readonly program: string
  readonly stateDir: string
  readonly login: string
  readonly profile: string | null
  readonly route: Pick<WorkerRoute, "model" | "effort">
  readonly inspectMs: number
}

/** Only `readConfig` makes one, and only with every attestation. */
interface Config extends Target {
  readonly route: WorkerRoute
  readonly answerMs: number
}

export const INSPECT_MS = 60_000
const MODEL_ID = /^claude-opus-(\d{1,3})-(\d{1,3})(?:-\d{8})?$/
const EFFORT = /^[a-z]{1,16}$/
export const ADDRESS = /^[^\s@]+@[^\s@]+$/
export const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
const RECEIPT = "receipt.jsonl"
const CATALOG_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: "catalog",
  request: { subtype: "initialize" }
})}\n`
/** Values that mean the subscription login is in use and no API key is. */
const NO_API_KEY = new Set<unknown>([undefined, null, "none", "oauth"])
const ANSWER_BLOCKS = new Set<unknown>(["text", "thinking", "redacted_thinking"])

/**
 * Reads the Stop event and keeps three short values. It appends, so a second Stop is visible as a
 * second line. It prints nothing and never exits with 2, because either could steer the client.
 */
const RECEIPT_HELPER = String.raw`import { appendFileSync } from "node:fs"
try {
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) {
    text += chunk
    if (text.length > 16777216) process.exit(0)
  }
  const input = JSON.parse(text)
  const receipt = { event: input.hook_event_name, session: input.session_id, effort: input.effort?.level }
  const short = Object.values(receipt).every((value) => typeof value === "string" && value.length <= 128)
  if (short) appendFileSync(process.argv[2], JSON.stringify(receipt) + "\n", { mode: 0o600 })
} catch {}
`

/** Checks the settings now. Files, login and catalog are checked again on every attempt. */
export function createClaudeMaxWorker(options: ClaudeMaxOptions): TextWorker {
  const config = readConfig(options)
  return Object.freeze<TextWorker>({
    route: config.route,
    inspect: inspectionOf(config),

    async answer(prompt, signal, admitted) {
      let phase: WorkerPhase = "preflight"
      try {
        requirePrompt(prompt)
        requireActive(signal)
        return await withSession(config, async (session) => {
          const settings = await installHelper(session)
          await verifyRoute(config, session, signal)
          await admit(admitted, signal)
          phase = "admitted"
          requireActive(signal)
          phase = "sent"
          const answer = await ask(config, session, settings, prompt, signal)
          // A login switched during the run would mean that another account paid.
          await verifyLogin(config, session, signal)
          return answer
        })
      } catch (error) {
        throw sanitize(error, phase)
      }
    }
  })
}

/**
 * Checks a login before anybody confirms anything. It runs exactly what `inspect` of the worker runs, with
 * the same limits on the program, the profile and the state folder.
 */
export function createClaudeMaxLoginCheck(options: ClaudeMaxLoginOptions): LoginCheck {
  return Object.freeze<LoginCheck>({ inspect: inspectionOf(readTarget(options)) })
}

const inspectionOf = (target: Target): LoginCheck["inspect"] => async (signal) => {
  try {
    requireActive(signal)
    await withSession(target, (session) => verifyRoute(target, session, signal))
  } catch (error) {
    throw sanitize(error)
  }
}

function readTarget(options: ClaudeMaxLoginOptions): Target {
  try {
    const target: Target = {
      program: options.program,
      stateDir: options.stateDir,
      login: options.login.trim().toLowerCase(),
      profile: options.profile ?? null,
      route: Object.freeze({ model: options.model, effort: options.effort }),
      inspectMs: options.inspectTimeoutMs ?? INSPECT_MS
    }
    return isTarget(target) ? target : fail("invalid_config")
  } catch {
    throw new WorkerError("invalid_config")
  }
}

function isTarget({ inspectMs, login, profile, program, route, stateDir }: Target): boolean {
  return [route.model, route.effort].every(isPublicText) &&
    MODEL_ID.test(route.model) &&
    EFFORT.test(route.effort) &&
    ADDRESS.test(login) &&
    [program, stateDir, profile ?? "/"].every((path) => isAbsolute(path) && resolve(path) === path) &&
    isTimeout(inspectMs) &&
    /^\.?bun(?:$|-)/.test(basename(process.execPath))
}

function readConfig(options: ClaudeMaxOptions): Config {
  try {
    const { id, provider, family, account, payer, destination, model, effort } = options.route
    const route = Object.freeze({ id, provider, family, account, payer, destination, model, effort })
    const { aliasNamesLogin, planCoversUse, extraUsageOff, singleProfile } = options.attest
    const config: Config = {
      program: options.program,
      stateDir: options.stateDir,
      login: options.login.trim().toLowerCase(),
      profile: options.profile ?? null,
      route,
      inspectMs: options.inspectTimeoutMs ?? INSPECT_MS,
      answerMs: options.answerTimeoutMs ?? 30 * 60_000
    }
    const valid =
      [aliasNamesLogin, planCoversUse, extraUsageOff, singleProfile].every((fact) => fact === true) &&
      Object.values(route).every(isPublicText) &&
      provider === CLAUDE_MAX_ROUTE.provider &&
      family === CLAUDE_MAX_ROUTE.family &&
      payer === CLAUDE_MAX_ROUTE.payer &&
      destination === CLAUDE_MAX_ROUTE.destination &&
      isTarget(config) &&
      isTimeout(config.answerMs)
    return valid ? config : fail("invalid_config")
  } catch {
    throw new WorkerError("invalid_config")
  }
}

/** Route values are shown to people, so an address is refused in every one of them. */
export function isPublicText(value: string): boolean {
  return value.length > 0 && value.length <= WORKER_LIMITS.textLength && value.trim() === value &&
    !/[@\p{Cc}]/u.test(value)
}

export function isTimeout(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= WORKER_LIMITS.timeoutMs
}

/** Gives one attempt a private folder and removes it afterwards. */
async function withSession<T>(config: Target, work: (session: Session) => Promise<T>): Promise<T> {
  const program = await trustedProgram(config.program)
  await requirePrivateState(config.stateDir)
  if (config.profile !== null) await requireOwnFolder(config.profile)
  const root = await mkdtemp(join(config.stateDir, "claude-"))
  try {
    const temporary = join(root, "tmp")
    await mkdir(temporary, { mode: 0o700 })
    const { username } = userInfo()
    // This is the whole environment. API keys, other profiles and model overrides stay behind.
    const env = {
      HOME: homedir(),
      USER: username,
      LOGNAME: username,
      PATH: SYSTEM_PATH,
      TMPDIR: temporary,
      ...(config.profile === null ? {} : { CLAUDE_CONFIG_DIR: config.profile }),
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // Keeps an @ path inside the prompt as plain text, so the client reads no file for it.
      CLAUDE_CODE_DISABLE_ATTACHMENTS: "1"
    }
    return await work({ program, root, env })
  } finally {
    // A leftover folder holds no prompt, answer or address, so it does not change the outcome.
    await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

export async function trustedProgram(path: string): Promise<string> {
  // A program that is gone is only unavailable. One that others can change is a danger, so nothing stands in for it.
  const missing = (error: NodeJS.ErrnoException): never =>
    fail(error.code === "ENOENT" ? "client_unavailable" : "unsafe_program")
  const program = await realpath(path).catch(missing)
  const info = await lstat(program).catch(missing)
  const owned = info.uid === 0 || info.uid === process.getuid?.()
  if (!info.isFile() || !owned || (info.mode & 0o022) !== 0 || (info.mode & 0o111) === 0) {
    fail("unsafe_program")
  }
  return program
}

/** Whoever can write to a profile could sign it in to another account or add a hook. */
async function requireOwnFolder(path: string): Promise<void> {
  const info = await lstat(path).catch(() => fail("unsafe_profile"))
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) fail("unsafe_profile")
}

export async function requirePrivateState(path: string): Promise<void> {
  const info = await lstat(path).catch(() => fail("unsafe_state"))
  const own = info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0
  if (!own || (await realpath(path)) !== path) fail("unsafe_state")
  for (let folder = path; ; folder = dirname(folder)) {
    const project = await lstat(join(folder, ".git")).then(() => true, () => false)
    if (project) fail("unsafe_state")
    if (folder === dirname(folder)) return
  }
}

/** Returns settings for one process. Shared settings files are neither read nor changed. */
async function installHelper(session: Session): Promise<string> {
  const helper = join(session.root, "receipt.mjs")
  const command = [process.execPath, helper, join(session.root, RECEIPT)].map(quote).join(" ")
  await writeFile(helper, RECEIPT_HELPER, { flag: "wx", mode: 0o400 })
  return JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } })
}

/** Single quotes make every other character literal in a shell, so only the quote is refused. */
function quote(path: string): string {
  return /['\p{Cc}]/u.test(path) ? fail("unsafe_state") : `'${path}'`
}

async function verifyRoute(config: Target,session: Session, signal: AbortSignal): Promise<void> {
  await verifyLogin(config, session, signal)
  await verifyCatalog(config, session, signal)
}

async function verifyLogin(config: Target,session: Session, signal: AbortSignal): Promise<void> {
  const lines: string[] = []
  const clean = await run(session, {
    args: ["auth", "status", "--json"],
    input: "",
    timeoutMs: config.inspectMs,
    onLine: (line) => void lines.push(line)
  }, signal)
  if (!clean) fail("login_unverified")
  const status = parseObject(lines.join("\n"), "login_unverified")
  if (status.loggedIn !== true) fail("login_unverified")
  // The client may omit these three. When it reports them, they must name the subscription login.
  const { authMethod = "claude.ai", apiProvider = "firstParty", apiKeySource } = status
  if (authMethod !== "claude.ai" || apiProvider !== "firstParty" || !NO_API_KEY.has(apiKeySource)) {
    fail("payer_mismatch")
  }
  if (status.subscriptionType !== "max") fail("payer_mismatch")
  const email = status.email
  if (typeof email !== "string" || email.trim() === "") return fail("login_unverified")
  if (email.trim().toLowerCase() !== config.login) fail("login_mismatch")
}

async function verifyCatalog(config: Target,session: Session, signal: AbortSignal): Promise<void> {
  const answers: unknown[] = []
  const clean = await run(session, {
    args: [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--setting-sources", "",
      "--settings", '{"disableAllHooks":true}'
    ],
    input: CATALOG_REQUEST,
    timeoutMs: config.inspectMs,
    onLine: (line) => {
      const message = parseObject(line, "catalog_unverified")
      if (message.type === "control_response") answers.push(message.response)
    }
  }, signal)
  const [answer] = answers
  if (!clean || answers.length !== 1 || !isObject(answer)) return fail("catalog_unverified")
  const catalog = answer.response
  if (answer.subtype !== "success" || answer.request_id !== "catalog" || !isObject(catalog)) {
    return fail("catalog_unverified")
  }
  requireNewest(catalog.models, config.route)
}

interface CatalogModel {
  readonly id: string
  readonly version: readonly [major: number, minor: number]
  readonly efforts: readonly unknown[]
}

/** The route must name the newest Opus, and every row for that model must offer the effort. */
function requireNewest(rows: unknown, route: Target["route"]): void {
  if (!Array.isArray(rows) || rows.length > WORKER_LIMITS.catalogRows) return fail("catalog_unverified")
  const models: CatalogModel[] = []
  for (const row of rows as readonly unknown[]) {
    const id = isObject(row) ? row.resolvedModel : undefined
    if (!isObject(row) || typeof id !== "string") return fail("catalog_unverified")
    if (!/opus/i.test(id)) continue
    // An Opus name of an unknown shape could be newer, so it cannot be skipped.
    const match = MODEL_ID.exec(id)
    if (match === null) return fail("catalog_unverified")
    const efforts = row.supportedEffortLevels
    models.push({
      id,
      version: [Number(match[1]), Number(match[2])],
      efforts: Array.isArray(efforts) ? efforts : []
    })
  }
  const [first] = models
  if (first === undefined) return fail("model_not_newest")
  const top = models.reduce((best, model) => (compareVersions(model, best) > 0 ? model : best), first)
  const newest = models.filter((model) => compareVersions(model, top) === 0)
  // Two names for one version number leave open which of them is current.
  if (newest.some((model) => model.id !== top.id)) fail("catalog_unverified")
  if (top.id !== route.model) fail("model_not_newest")
  if (!newest.every((model) => model.efforts.includes(route.effort))) fail("effort_unsupported")
}

function compareVersions(left: CatalogModel, right: CatalogModel): number {
  return left.version[0] - right.version[0] || left.version[1] - right.version[1]
}

async function ask(
  config: Config,
  session: Session,
  settings: string,
  prompt: string,
  signal: AbortSignal
): Promise<ServiceAnswer> {
  const { route } = config
  const reader = answerReader(route)
  const clean = await run(session, {
    args: [
      "-p", "--model", route.model, "--effort", route.effort, "--strict-mcp-config",
      "--setting-sources", "", "--settings", settings, "--no-session-persistence",
      "--disable-slash-commands", "--no-chrome", "--tools", "", "--permission-mode", "dontAsk",
      "--output-format", "stream-json", "--verbose"
    ],
    input: prompt,
    timeoutMs: config.answerMs,
    onLine: reader.read
  }, signal)
  if (!clean) fail("client_failed")
  const { conversation, model, text } = reader.finish()
  const effort = await readReceipt(join(session.root, RECEIPT), conversation, route.effort)
  return { model, effort, text }
}

/** Checks each message as it arrives, so a wrong model or a tool call stops the client early. */
function answerReader(route: WorkerRoute) {
  let conversation: string | null = null
  let model: string | null = null
  let text: string | null = null
  return {
    read(line: string): void {
      const message = parseObject(line, "protocol_violation")
      switch (message.type) {
        case "system":
          if (message.subtype !== "init") return
          if (conversation !== null) fail("protocol_violation")
          conversation = readInit(message, route)
          return
        case "rate_limit_event": {
          const info = message.rate_limit_info
          if (isObject(info) && info.isUsingOverage === true) fail("payer_mismatch")
          return
        }
        case "assistant":
          if (conversation === null || text !== null) fail("protocol_violation")
          model = readAssistant(message.message, route)
          return
        case "result": {
          const result = readResult(message, route)
          if (model === null || text !== null) fail("protocol_violation")
          text = result
          return
        }
        default:
          fail("protocol_violation")
      }
    },
    finish(): { readonly conversation: string; readonly model: string; readonly text: string } {
      if (conversation === null || model === null || text === null) return fail("protocol_violation")
      return { conversation, model, text }
    }
  }
}

function readInit(message: Record<string, unknown>, route: WorkerRoute): string {
  if (message.model !== route.model) fail("model_mismatch")
  for (const name of ["effort", "effortLevel", "effort_level"]) {
    if (message[name] !== undefined && message[name] !== route.effort) fail("effort_mismatch")
  }
  if (!NO_API_KEY.has(message.apiKeySource)) fail("payer_mismatch")
  if (Array.isArray(message.tools) && message.tools.length > 0) fail("tool_use")
  const id = message.session_id
  return typeof id === "string" && id !== "" ? id : fail("protocol_violation")
}

function readAssistant(value: unknown, route: WorkerRoute): string {
  if (!isObject(value)) return fail("protocol_violation")
  const { model, content } = value
  // The client writes this name on messages it makes itself to report a service error.
  if (model === "<synthetic>") fail("service_failed")
  if (typeof model !== "string" || model !== route.model) return fail("model_mismatch")
  if (!Array.isArray(content)) return fail("protocol_violation")
  for (const block of content as readonly unknown[]) {
    if (!isObject(block) || !ANSWER_BLOCKS.has(block.type)) fail("tool_use")
  }
  return model
}

function readResult(message: Record<string, unknown>, route: WorkerRoute): string {
  const { subtype, is_error: failed = false, usage, modelUsage, result } = message
  if (subtype !== "success" || failed !== false) fail("service_failed")
  const served = isObject(modelUsage) ? Object.keys(modelUsage) : []
  if (served.length !== 1 || served[0] !== route.model) fail("model_mismatch")
  const counts = isObject(usage) ? Object.values(usage) : []
  if (!counts.some((count) => typeof count === "number" && count > 0)) fail("protocol_violation")
  return typeof result === "string" && result.trim() !== "" ? result : fail("protocol_violation")
}

/** The effort comes from the client's own Stop event. The requested effort is never proof. */
async function readReceipt(path: string, conversation: string, expected: string): Promise<string> {
  const info = await lstat(path).catch(() => fail("effort_unproven"))
  if (!info.isFile() || info.size > WORKER_LIMITS.receiptBytes) fail("effort_unproven")
  const [line = "", rest, ...more] = (await readFile(path, "utf8")).split("\n")
  // One complete line leaves exactly one empty item after its line break.
  if (rest !== "" || more.length > 0) fail("effort_unproven")
  const { event, session, effort } = parseObject(line, "effort_unproven")
  if (event !== "Stop" || session !== conversation || typeof effort !== "string") {
    return fail("effort_unproven")
  }
  return effort === expected ? effort : fail("effort_mismatch")
}
