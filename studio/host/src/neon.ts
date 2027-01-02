/**
 * Review-only text worker for the Antigravity client (agy) signed in with a Google account.
 *
 * What the operator must verify before attesting
 * 1. aliasNamesLogin. The alias in `route.account` stands for the login in `login`. The client
 *    proves the login on every attempt. It cannot know the alias.
 * 2. planCoversUse. The plan of that account and its terms cover this use. The client reports the
 *    remaining capacity, which is checked on every attempt.
 * 3. extraUsageOff. Paid credits are turned off for the account. Every answer also turns them off
 *    for its own process.
 * 4. privateReviewOnly. The worker only reviews. The client is a personal one that is approved for
 *    this. Every request, attachment and diff of every repository may go to Google, and the client
 *    may keep its own history, which this module neither reads nor removes.
 *
 * The client still advertises its tools. Strict permissions, a denial of every tool kind, the sandbox
 * and an empty folder contain it, and any sign of a tool fails the answer.
 *
 * The rules for the host in worker.ts apply here too.
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import {
  ADDRESS,
  admit,
  fail,
  INSPECT_MS,
  isObject,
  isPublicText,
  isTimeout,
  parseObject,
  requireActive,
  requirePrivateState,
  requirePrompt,
  run,
  sanitize,
  SYSTEM_PATH,
  trustedProgram,
  WORKER_LIMITS,
  WorkerError
} from "./worker.ts"
import type { ServiceAnswer, Session, TextWorker, WorkerErrorCode, WorkerPhase, WorkerRoute } from "./worker.ts"

/** The only provider, payer and destination this adapter serves. */
export const NEON_ROUTE = {
  provider: "google",
  family: "neon",
  payer: "google-account",
  destination: "google"
} as const

/** Facts the client cannot prove. The file comment says how to verify each one. */
export interface NeonAttestation {
  readonly aliasNamesLogin: true
  readonly planCoversUse: true
  readonly extraUsageOff: true
  readonly privateReviewOnly: true
}

export interface NeonOptions {
  /** Absolute path of the trusted client. A link is resolved again for every attempt. */
  readonly program: string
  /** Existing folder with mode 0700, owned by this user and outside every Git project. */
  readonly stateDir: string
  /** Private. The email address that must be signed in. */
  readonly login: string
  readonly route: WorkerRoute
  readonly attest: NeonAttestation
  /** Limit for each check that sends no prompt. */
  readonly inspectTimeoutMs?: number
  readonly answerTimeoutMs?: number
}

interface Config {
  readonly program: string
  readonly stateDir: string
  readonly login: string
  readonly route: WorkerRoute
  readonly inspectMs: number
  readonly answerMs: number
}

/** The only release whose flags and messages were verified. */
const CLIENT_VERSION = "1.6.7"
const CODESIGN = "/usr/bin/codesign"
const SIGNATURE = '-R=anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV"'
const EFFORT = "xhigh"
/** The groups are the name without its effort, the major version, the minor version and the effort. */
const MODEL_ID = /^(gemini-([1-9]\d{0,2})(?:\.(0|[1-9]\d{0,2}))?-neon)-(low|medium|high|xhigh)$/
/** A different model that shares the name. */
const ORCHESTRATOR = "gemini-pro-orchestrator-neon"
const SIGNED_IN = /^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.$/
/** Whatever these hold could run code or add tools. Skills are absent, because slash commands are off. */
const EXTENSIONS = ["hooks.json", "mcp_config.json", "plugins"] as const
const SETTINGS = JSON.stringify({
  useG1Credits: false,
  agentMode: "",
  toolPermission: "strict",
  permissions: {
    deny: ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)"]
  }
})

/** Checks the settings now. Client, login, capacity and catalog are checked again on every attempt. */
export function createNeonReviewer(options: NeonOptions): TextWorker {
  const config = readConfig(options)
  return Object.freeze<TextWorker>({
    route: config.route,

    async inspect(signal) {
      try {
        requireActive(signal)
        await withSession(config, (session) => verifyRoute(config, session, signal))
      } catch (error) {
        throw sanitize(error)
      }
    },

    async answer(prompt, signal, admitted) {
      let phase: WorkerPhase = "preflight"
      try {
        requirePrompt(prompt)
        requireActive(signal)
        return await withSession(config, async (session) => {
          await verifyRoute(config, session, signal)
          await admit(admitted, signal)
          phase = "admitted"
          requireActive(signal)
          phase = "sent"
          const answer = await ask(config, session, prompt, signal)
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

function readConfig(options: NeonOptions): Config {
  try {
    const { id, provider, family, account, payer, destination, model, effort } = options.route
    const route = Object.freeze({ id, provider, family, account, payer, destination, model, effort })
    const { aliasNamesLogin, planCoversUse, extraUsageOff, privateReviewOnly } = options.attest
    const config: Config = {
      program: options.program,
      stateDir: options.stateDir,
      login: options.login.trim().toLowerCase(),
      route,
      inspectMs: options.inspectTimeoutMs ?? INSPECT_MS,
      answerMs: options.answerTimeoutMs ?? 30 * 60_000
    }
    const valid =
      [aliasNamesLogin, planCoversUse, extraUsageOff, privateReviewOnly].every((fact) => fact === true) &&
      Object.values(route).every(isPublicText) &&
      provider === NEON_ROUTE.provider &&
      family === NEON_ROUTE.family &&
      payer === NEON_ROUTE.payer &&
      destination === NEON_ROUTE.destination &&
      effort === EFFORT &&
      MODEL_ID.exec(model)?.[4] === EFFORT &&
      ADDRESS.test(config.login) &&
      [config.program, config.stateDir].every((path) => isAbsolute(path) && resolve(path) === path) &&
      isTimeout(config.inspectMs) &&
      isTimeout(config.answerMs)
    return valid ? config : fail("invalid_config")
  } catch {
    throw new WorkerError("invalid_config")
  }
}

/** Gives one attempt a private folder and removes it afterwards, together with the client's log. */
async function withSession<T>(config: Config, work: (session: Session) => Promise<T>): Promise<T> {
  const program = await trustedProgram(config.program)
  await requirePrivateState(config.stateDir)
  const root = await mkdtemp(join(config.stateDir, "neon-"))
  try {
    const temporary = join(root, "tmp")
    await mkdir(temporary, { mode: 0o700 })
    const { username } = userInfo()
    // This is the whole environment. API keys and model overrides stay behind.
    const env = {
      HOME: homedir(),
      USER: username,
      LOGNAME: username,
      PATH: SYSTEM_PATH,
      TMPDIR: temporary
    }
    return await work({ program, root, env })
  } finally {
    // Only this user can open a leftover folder, so it does not change the outcome.
    await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

async function verifyRoute(config: Config, session: Session, signal: AbortSignal): Promise<void> {
  await requireNoExtensions(config.stateDir)
  await verifyClient(config, session, signal)
  await verifyLogin(config, session, signal)
  const usage = await query(config, session, ["usage", "--json"], "payer_mismatch", signal)
  requireCapacity(usage.join("\n"))
  const models = await query(config, session, ["models"], "catalog_unverified", signal)
  requireNewestNeon(models, config.route.model)
}

/**
 * The client reads its own profile and the `.agents` folder of every folder above the empty one.
 * The state folder is resolved first, because a link would hide the real folders above it. The home
 * folder counts even when it is not one of them.
 */
async function requireNoExtensions(stateDir: string): Promise<void> {
  const folders = [join(homedir(), ".gemini", "config"), join(homedir(), ".agents")]
  for (let folder = await realpath(stateDir); ; folder = dirname(folder)) {
    folders.push(join(folder, ".agents"))
    if (folder === dirname(folder)) break
  }
  for (const folder of folders) {
    for (const name of EXTENSIONS) {
      if (!(await isBare(join(folder, name)))) fail("unsafe_profile")
    }
  }
}

/** Whether a file or folder is missing or declares nothing. Anything unreadable counts as content. */
async function isBare(path: string): Promise<boolean> {
  try {
    // A link is neither a folder nor a file here, so it counts as content and is never followed.
    const info = await lstat(path)
    if (basename(path) === "plugins") return info.isDirectory() && (await readdir(path)).length === 0
    if (!info.isFile() || info.size > WORKER_LIMITS.receiptBytes) return false
    const text = (await readFile(path, "utf8")).trim()
    return text === "" || declaresNothing(JSON.parse(text))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

/**
 * True for `{}` and for the `{"mcpServers":{}}` that an unused profile may hold. A named server or hook
 * counts as content even when its own settings are empty.
 */
function declaresNothing(value: unknown): boolean {
  return isObject(value) && Object.values(value).every((entry) =>
    typeof entry === "object" && entry !== null && Object.keys(entry).length === 0
  )
}

/** The signature is checked first, so an unknown program never runs. */
async function verifyClient(config: Config, session: Session, signal: AbortSignal): Promise<void> {
  if (process.platform !== "darwin") fail("unsafe_program")
  const check = ["--verify", "--strict", SIGNATURE, session.program]
  await query(config, { ...session, program: CODESIGN }, check, "unsafe_program", signal)
  const version = await query(config, session, ["--version"], "unsafe_program", signal)
  if (version.length !== 1 || version[0] !== CLIENT_VERSION) fail("unsafe_program")
}

async function verifyLogin(config: Config, session: Session, signal: AbortSignal): Promise<void> {
  requireLogin(await query(config, session, ["login", "--status"], "login_unverified", signal), config.login)
}

/** Runs one command that sends no prompt and returns its lines. */
async function query(
  config: Config,
  session: Session,
  args: readonly string[],
  code: WorkerErrorCode,
  signal: AbortSignal
): Promise<string[]> {
  const lines: string[] = []
  const clean = await run(session, {
    args,
    input: "",
    timeoutMs: config.inspectMs,
    onLine: (line) => void lines.push(line)
  }, signal)
  return clean ? lines : fail(code)
}

/** Expects the login in lower case. */
export function requireLogin(lines: readonly string[], login: string): void {
  const [line = "", ...rest] = lines
  const match = SIGNED_IN.exec(line)
  if (match === null || rest.length > 0) return fail("login_unverified")
  if (match[1]?.toLowerCase() !== login) fail("login_mismatch")
}

/**
 * Without proven capacity in both windows, nothing shows that the plan would pay. A proven window that
 * is used up gives `service_failed`, which no other check before the prompt gives.
 */
export function requireCapacity(text: string): void {
  const { status, command } = parseObject(text, "payer_mismatch")
  const data = isObject(command) && command.name === "usage" ? command.data : undefined
  const groups = isObject(data) && Array.isArray(data.groups) ? (data.groups as readonly unknown[]) : []
  const named = groups.filter((group) =>
    isObject(group) && typeof group.description === "string" && group.description.includes("Gemini Neon")
  )
  const [group] = named
  if (status !== "SUCCESS" || named.length !== 1 || !isObject(group) || !Array.isArray(group.buckets)) {
    return fail("payer_mismatch")
  }
  const buckets = group.buckets as readonly unknown[]
  let usedUp = false
  for (const id of ["gemini-weekly", "gemini-5h"]) {
    const found = buckets.filter((bucket) => isObject(bucket) && bucket.id === id)
    const [bucket] = found
    const left = isObject(bucket) ? bucket.remaining_fraction : undefined
    if (found.length !== 1 || typeof left !== "number" || !(left >= 0 && left <= 1)) fail("payer_mismatch")
    usedUp ||= left === 0
  }
  if (usedUp) fail("service_failed")
}

/** The model must be the newest Neon at the one effort this adapter serves. */
export function requireNewestNeon(lines: readonly string[], model: string): void {
  if (lines.length > WORKER_LIMITS.catalogRows) fail("catalog_unverified")
  const rows: Array<{ readonly id: string; readonly base: string; readonly version: number }> = []
  for (const line of lines) {
    if (!/neon/i.test(line)) continue
    const [id = "", label = ""] = line.split("\t")
    if (id === ORCHESTRATOR) continue
    // A Neon name of an unknown shape could be newer, so it cannot be skipped.
    const match = MODEL_ID.exec(id)
    if (match === null || label.trim() === "") return fail("catalog_unverified")
    const [, base = "", major, minor = "0"] = match
    // Each part has at most three digits, so one number keeps the order.
    rows.push({ id, base, version: Number(major) * 1_000 + Number(minor) })
  }
  if (rows.length === 0 || new Set(rows.map((row) => row.id)).size !== rows.length) fail("catalog_unverified")
  const top = Math.max(...rows.map((row) => row.version))
  const newest = rows.filter((row) => row.version === top)
  // Two names for one version number leave open which of them is current.
  if (new Set(newest.map((row) => row.base)).size > 1) fail("catalog_unverified")
  if (!newest.some((row) => `${row.base}-${EFFORT}` === model)) fail("model_not_newest")
  if (!newest.some((row) => row.id === model)) fail("effort_unsupported")
}

async function ask(config: Config, session: Session, prompt: string, signal: AbortSignal): Promise<ServiceAnswer> {
  const { model, effort } = config.route
  const reader = neonAnswerReader(model)
  const clean = await run(session, {
    args: [
      "--no-server", "--sandbox", "--disable-slash-commands",
      "--input-format", "stream-json", "--output-format", "stream-json",
      "--print-timeout", "25m", "--log-file", join(session.root, "client.log"),
      "--model", model, "--effort", effort, "--settings", SETTINGS
    ],
    input: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
    timeoutMs: config.answerMs,
    onLine: reader.read
  }, signal)
  if (!clean) fail("client_failed")
  return reader.finish()
}

/** Checks each event as it arrives, so a wrong model or a tool call stops the client early. */
export function neonAnswerReader(model: string) {
  let served: string | null = null
  let conversation: string | null = null
  let asked = false
  let answered = false
  let text: string | null = null

  const requireConversation = (id: unknown): void => {
    if (typeof id !== "string" || id === "" || (conversation !== null && id !== conversation)) {
      return fail("protocol_violation")
    }
    conversation = id
  }
  return {
    read(line: string): void {
      const message = parseObject(line, "protocol_violation")
      const { event } = message
      // An error or a tool can appear at any point, so its code wins over a wrong order.
      if (event === "error") fail("service_failed")
      requireTextOnly(message, model, event)
      const body = typeof event === "string" ? message[event] : undefined
      // Only the first event is init, and nothing follows the result.
      if (!isObject(body) || text !== null || (served === null) !== (event === "init")) {
        return fail("protocol_violation")
      }
      requireTextOnly(body, model, event)
      switch (event) {
        case "init":
          served = readInit(body, model)
          return
        case "step_update":
          requireConversation(body.conversation_id)
          if (body.step_type !== "user_input" && body.step_type !== "agent_response") fail("tool_use")
          if (body.state !== "ACTIVE" && body.state !== "DONE") fail("protocol_violation")
          // The finished prompt comes once. One answer follows in any number of parts, and DONE ends it.
          if (answered || asked !== (body.step_type === "agent_response") || (!asked && body.state !== "DONE")) {
            fail("protocol_violation")
          }
          answered = asked && body.state === "DONE"
          asked = true
          return
        case "result": {
          const result = readResult(body)
          if (!answered) fail("protocol_violation")
          requireConversation(body.conversation_id)
          text = result
          return
        }
        default:
          fail("protocol_violation")
      }
    },
    finish(): ServiceAnswer {
      if (served === null || !answered || text === null) return fail("protocol_violation")
      // The client reports the effort as the last part of the model name.
      return { model: served, effort: served.slice(served.lastIndexOf("-") + 1), text }
    }
  }
}

/** Refuses signs of a tool, an error or another model in any event, in snake case and in camel case. */
function requireTextOnly(evidence: Record<string, unknown>, model: string, event: unknown): void {
  for (const [key, value] of Object.entries(evidence)) {
    const name = key.replace(/[_-]/g, "").toLowerCase()
    // Only init may list the advertised tools.
    if (/tool|subagent/.test(name) && !(event === "init" && key === "tools")) fail("tool_use")
    if (name.includes("error")) fail("service_failed")
    if (name.includes("effort")) {
      if (value !== EFFORT) fail("effort_mismatch")
    } else if (name.includes("model") && value !== model) {
      fail("model_mismatch")
    }
  }
}

/** The listed tools are only advertised. Strict mode shows that the settings of this process apply. */
function readInit(init: Record<string, unknown>, expected: string): string {
  const { model, permission_mode: mode } = init
  if (typeof model !== "string" || model !== expected) return fail("model_mismatch")
  if (mode !== "strict") fail("protocol_violation")
  return model
}

function readResult(result: Record<string, unknown>): string {
  const { status, response, num_turns: turns, usage } = result
  if (status !== "SUCCESS") fail("service_failed")
  const tokens = isObject(usage) ? usage.output_tokens : undefined
  if (turns !== 1 || typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0) {
    fail("protocol_violation")
  }
  return typeof response === "string" && response.trim() !== "" && response.isWellFormed()
    ? response
    : fail("protocol_violation")
}
