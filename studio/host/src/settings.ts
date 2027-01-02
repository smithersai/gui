/**
 * The settings file of one person. It is the only place where repositories, models and agents get
 * permission. The host never reads permission from a repository, a client or a model.
 *
 *   const settings = readSettings("/Users/me/Library/Application Support/Smithers Studio/settings.json")
 *
 *   {
 *     "version": 1,
 *     "author": { "name": "Ada", "email": "ada@example.com" },
 *     "repositories": [
 *       {
 *         "id": "orchard", "name": "Orchard", "path": "/Users/ada/orchard", "folders": ["src/"],
 *         "checks": [
 *           {
 *             "id": "tests", "runner": "/Users/ada/tools/cfbox", "run": ["bun", "--no-install", "test"],
 *             "files": ["src/slug.ts", "tests/slug.test.ts"], "minutes": 5,
 *             "confirmed": "send-listed-files-to-cloudflare"
 *           }
 *         ]
 *       }
 *     ],
 *     "models": [
 *       {
 *         "id": "opus", "name": "Claude Opus", "role": "build", "family": "opus",
 *         "model": "claude-opus-5-6", "effort": "xhigh", "account": "Personal Max",
 *         "client": { "kind": "claude-max", "program": "/Users/ada/.local/bin/claude", "login": "ada@example.com" },
 *         "confirmed": ["account-names-login", "plan-covers-use", "extra-usage-off", "single-profile"]
 *       }
 *     ],
 *     "checks": ["merge-markers"],
 *     "reviewer": null,
 *     "agents": []
 *   }
 *
 * The checks of a repository are optional, and nothing suggests or adds one. Each entry is the person's
 * consent to send exactly its listed files to Cloudflare through a cfbox that is already installed.
 * There is no setting for a folder, a pattern, a variable, a credential or a cache.
 *
 * A check may also name build files that are not source, each with the SHA-256 of its committed bytes:
 *
 *   "inputs": [{ "path": "tsconfig.json", "sha256": "<64 lowercase hex digits>" }]
 *
 * This permits only that upload. No model can read or change such a file because of it.
 *
 * A gemini-neon client can only review, and only when "reviewer" names it:
 *
 *   {
 *     "id": "neon", "name": "Gemini Neon", "role": "review", "family": "neon",
 *     "model": "gemini-4-neon-xhigh", "effort": "xhigh", "account": "Personal Google",
 *     "client": { "kind": "gemini-neon", "program": "/Users/ada/.local/bin/agy", "login": "ada@example.com" },
 *     "confirmed": ["account-names-login", "plan-covers-use", "extra-usage-off", "trusted-review-only"]
 *   }
 *
 * Its model is the full id of the newest Neon at xhigh that the client lists. An alias is refused.
 *
 * With "trusted-review-only" the person approves this personal client for reviews and nothing else, and agrees
 * that every request, attachment and diff under review, from all listed repositories, is sent to Google. The
 * client can keep its own history of them.
 *
 * Every problem names the field and says what it must hold, so a person can fix the file without
 * reading this code. Unknown fields are refused, because a typo must not silently drop a limit.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { basename, isAbsolute, sep } from "node:path"
import { PERMISSIONS, type Permission } from "./attachment.ts"
import { isFolder, isSourcePath } from "./changes.ts"
import type { CheckCommand } from "./checks.ts"
import { type CheckInput, collide, INPUT_NAMES, isDigest, isDirect, isInputPath, MAX_INPUTS } from "./inputs.ts"
import { NEON_ROUTE } from "./neon.ts"
import { ADDRESS, CLAUDE_MAX_ROUTE, sharesBoundary, type WorkerRoute } from "./worker.ts"

export const MAX_SETTINGS_BYTES = 256 * 1024
const MAX_ENTRIES = 32
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/
/** Agents wait at most this long before a person has to approve them again. */
export const MAX_AGENT_HOURS = 24 * 7
export const CHECK_LIMITS = { entries: 6, words: 32, wordBytes: 200, files: 512, usualMinutes: 5, mostMinutes: 30 } as const
/** The words with which a person agrees that the listed files leave this computer. */
export const CHECK_CONSENT = "send-listed-files-to-cloudflare"
/** The only program that may carry a check to Cloudflare. */
const RUNNER = "cfbox"
/** Names of requirements that Studio defines itself. */
const OWN_CHECKS = ["merge-markers", "model-review"] as const
/** Characters without a meaning in any shell, so a word stays one word however it is passed on. */
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/
/** A listed file is one exact name. These would look like a pattern or an option. */
const NOT_EXACT = /[*?[\]{}!]|^-/

/** The full id of a Gemini Neon model at xhigh, in the form that its worker accepts. */
const NEON_MODEL = /^gemini-[1-9]\d{0,2}(?:\.(?:0|[1-9]\d{0,2}))?-neon-xhigh$/

/** What the operator confirms about each client, because no program can prove it. */
export const CONFIRMATIONS = {
  "claude-max": ["account-names-login", "plan-covers-use", "extra-usage-off", "single-profile"],
  "codex-chatgpt": [
    "account-names-login", "plan-covers-use", "extra-usage-off", "profile-locked", "no-local-extensions",
    "no-auto-update"
  ],
  "gemini-neon": ["account-names-login", "plan-covers-use", "extra-usage-off", "trusted-review-only"]
} as const
export type ClientKind = keyof typeof CONFIRMATIONS

export type ClientSettings =
  | { readonly kind: "claude-max"; readonly program: string; readonly login: string; readonly profile?: string }
  | { readonly kind: "codex-chatgpt"; readonly program: string; readonly profile: string }
  | { readonly kind: "gemini-neon"; readonly program: string; readonly login: string }

export interface RepositorySettings {
  readonly id: string
  readonly name: string
  /** Canonical path of the main checkout. */
  readonly path: string
  readonly folders: readonly string[]
  readonly files: readonly string[]
  readonly create: readonly string[]
  /** Commands that must pass on every change to this repository. They run on Cloudflare and never here. */
  readonly checks: ReadonlyArray<{ readonly id: string; readonly command: CheckCommand }>
}

export interface ModelSettings {
  readonly name: string
  readonly role: "build" | "ui" | "review"
  readonly route: WorkerRoute
  readonly client: ClientSettings
  /** Confirmations that are still missing. The model stays unavailable until this is empty. */
  readonly unconfirmed: readonly string[]
  /** Models that may do the work when this one is unavailable before a prompt is sent, in order. */
  readonly alternates: readonly string[]
}

export interface AgentSettings {
  readonly id: string
  readonly name: string
  readonly repository: string
  readonly model: string
  readonly may: readonly Permission[]
  readonly hours: number
}

export interface Settings {
  readonly author: { readonly name: string; readonly email: string }
  readonly repositories: readonly RepositorySettings[]
  readonly models: readonly ModelSettings[]
  readonly checks: ReadonlyArray<"merge-markers">
  /** Id of the review model that must pass every change, or null. */
  readonly reviewer: string | null
  readonly agents: readonly AgentSettings[]
  /** Fixed browser port, or null to keep the port that the host picked first. */
  readonly port: number | null
}

/** The message names a field and never repeats its value, so it is safe to log. */
export class SettingsError extends Error {
  override readonly name = "SettingsError"
}

function refuse(field: string, need: string): never {
  throw new SettingsError(`${field} ${need}`)
}

type Fields = Readonly<Record<string, unknown>>

function fields(value: unknown, at: string, required: readonly string[], optional: readonly string[] = []): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse(at, "must be an object")
  const known = new Set([...required, ...optional])
  for (const name of Object.keys(value)) if (!known.has(name)) refuse(`${at}.${name}`, "is not a known setting")
  for (const name of required) if (!Object.hasOwn(value, name)) refuse(`${at}.${name}`, "is missing")
  return value as Fields
}

function list(value: unknown, at: string, most = MAX_ENTRIES): readonly unknown[] {
  if (!Array.isArray(value) || value.length > most) refuse(at, `must be a list of at most ${most} entries`)
  return value
}

function text(value: unknown, at: string, most = 200): string {
  if (
    typeof value !== "string" || value.trim() === "" || value !== value.trim() || Buffer.byteLength(value) > most ||
    /[\p{Cc}\p{Cs}]/u.test(value)
  ) {
    refuse(at, `must be plain text of at most ${most} bytes`)
  }
  return value
}

function identifier(value: unknown, at: string): string {
  if (typeof value !== "string" || !ID.test(value)) {
    refuse(at, "must hold 1 to 40 lowercase letters, digits or hyphens")
  }
  return value
}

function choice<T extends string>(value: unknown, at: string, known: readonly T[]): T {
  const found = known.find((item) => item === value)
  if (found === undefined) refuse(at, `must be one of ${known.join(", ")}`)
  return found
}

function path(value: unknown, at: string): string {
  if (typeof value !== "string" || !isAbsolute(value)) refuse(at, "must be an absolute path")
  return value
}

function canonical(value: unknown, at: string): string {
  try {
    return realpathSync(path(value, at))
  } catch (error) {
    if (error instanceof SettingsError) throw error
    refuse(at, "does not exist or cannot be opened")
  }
}

function unique<T>(items: readonly T[], key: (item: T) => string, at: string): readonly T[] {
  if (new Set(items.map(key)).size !== items.length) refuse(at, "must not repeat an entry")
  return items
}

/** Returns the real file, so a link that moves later cannot put another program under this permission. */
function runner(value: unknown, at: string): string {
  const program = canonical(value, at)
  const info = lstatSync(program, { throwIfNoEntry: false })
  const isTrusted = info !== undefined && info.isFile() && (info.uid === 0 || info.uid === process.getuid?.()) &&
    (info.mode & 0o022) === 0 && (info.mode & 0o111) !== 0
  if (basename(program) !== RUNNER || !isTrusted) {
    refuse(at, `must be the installed ${RUNNER} program, as a file that only you or the system can change`)
  }
  return program
}

/** Reads the optional build files of a check. An empty list means the same as none. */
function inputsOf(value: unknown, at: string, files: readonly string[], run: readonly string[]): readonly CheckInput[] {
  const inputs = list(value, `${at}.inputs`, MAX_INPUTS).map((entry, index): CheckInput => {
    const place = `${at}.inputs[${index}]`
    const { path: name, sha256 } = fields(entry, place, ["path", "sha256"])
    if (typeof name !== "string" || !isInputPath(name)) {
      refuse(`${place}.path`, `must be the exact relative path of a file named ${INPUT_NAMES.join(", ")}`)
    }
    if (!isDigest(sha256)) refuse(`${place}.sha256`, "must be the SHA-256 of the committed file in 64 lowercase hex digits")
    return { path: name, sha256 }
  })
  if (inputs.length === 0) return inputs
  if (files.length + inputs.length > CHECK_LIMITS.files) {
    refuse(`${at}.inputs`, `must leave at most ${CHECK_LIMITS.files} files together with files`)
  }
  if (collide([...files, ...inputs.map((input) => input.path)])) {
    refuse(`${at}.inputs`, "must not share a name with another listed file or folder")
  }
  if (!isDirect(run)) {
    refuse(`${at}.run`, "must not install packages or start a package script when inputs are listed, as CHECKS.md explains")
  }
  return inputs
}

/** One entry is the whole consent for one command, so nothing in it is guessed except the usual time limit. */
function check(value: unknown, at: string): RepositorySettings["checks"][number] {
  const item = fields(value, at, ["id", "runner", "run", "files", "confirmed"], ["inputs", "minutes"])
  const id = identifier(item.id, `${at}.id`)
  if (OWN_CHECKS.some((name) => name === id)) refuse(`${at}.id`, "is a name that Studio uses itself")
  const run = list(item.run, `${at}.run`, CHECK_LIMITS.words).map((entry, index) => {
    if (typeof entry !== "string" || entry.length > CHECK_LIMITS.wordBytes || !PLAIN_WORD.test(entry)) {
      refuse(`${at}.run[${index}]`, "must be one plain word without spaces or shell characters")
    }
    // An option would steer the runner, and a shell reads NAME=value as a variable.
    if (index === 0 && /^-|=/.test(entry)) refuse(`${at}.run[0]`, "must name a program")
    return entry
  })
  if (run.length === 0) refuse(`${at}.run`, "must hold a program and then its arguments")
  const files = list(item.files, `${at}.files`, CHECK_LIMITS.files).map((entry, index) => {
    if (typeof entry !== "string" || !isSourcePath(entry) || NOT_EXACT.test(entry)) {
      refuse(`${at}.files[${index}]`, "must be the exact relative path of one source file")
    }
    return entry
  })
  if (files.length === 0) refuse(`${at}.files`, "must list every file that the command needs")
  // Two spellings of one name would overwrite each other where the case of a letter does not count.
  unique(files, (entry) => entry.normalize("NFKC").toLowerCase(), `${at}.files`)
  const inputs = item.inputs === undefined ? [] : inputsOf(item.inputs, at, files, run)
  const minutes = item.minutes === undefined ? CHECK_LIMITS.usualMinutes : item.minutes
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > CHECK_LIMITS.mostMinutes) {
    refuse(`${at}.minutes`, `must be a whole number from 1 to ${CHECK_LIMITS.mostMinutes}`)
  }
  const confirmed = choice(item.confirmed, `${at}.confirmed`, [CHECK_CONSENT] as const)
  return {
    id,
    command: {
      runner: runner(item.runner, `${at}.runner`), run, files, ...(inputs.length === 0 ? {} : { inputs }), minutes, confirmed
    }
  }
}

function repository(value: unknown, at: string): RepositorySettings {
  const item = fields(value, at, ["id", "name", "path"], ["folders", "files", "create", "checks"])
  const paths = (name: "create" | "files"): string[] =>
    list(item[name] ?? [], `${at}.${name}`, 256).map((entry, index) => {
      if (typeof entry !== "string" || !isSourcePath(entry)) {
        refuse(`${at}.${name}[${index}]`, "must be a relative path to a source file")
      }
      return entry
    })
  const folders = list(item.folders ?? [], `${at}.folders`).map((entry, index) => {
    if (typeof entry !== "string" || !isFolder(entry)) {
      refuse(`${at}.folders[${index}]`, 'must be a relative folder that ends in a slash, such as "src/", or "./" for all')
    }
    return entry
  })
  const files = paths("files")
  const create = paths("create")
  if (folders.length + files.length + create.length === 0) {
    refuse(at, "must allow at least one folder or file, or no model can work in it")
  }
  const id = identifier(item.id, `${at}.id`)
  const name = text(item.name, `${at}.name`)
  const project = canonical(item.path, `${at}.path`)
  return {
    id, name, path: project, folders, files, create,
    checks: unique(
      list(item.checks ?? [], `${at}.checks`, CHECK_LIMITS.entries).map((entry, index) => check(entry, `${at}.checks[${index}]`)),
      (entry) => entry.id, `${at}.checks`)
  }
}

function client(value: unknown, at: string): ClientSettings {
  const kind = choice((fields(value, at, ["kind"], ["login", "profile", "program"])).kind, `${at}.kind`,
    Object.keys(CONFIRMATIONS) as ClientKind[])
  if (kind === "claude-max") {
    const { login, profile, program } = fields(value, at, ["kind", "program", "login"], ["profile"])
    return {
      kind, program: path(program, `${at}.program`), login: text(login, `${at}.login`),
      ...(profile === undefined ? {} : { profile: path(profile, `${at}.profile`) })
    }
  }
  if (kind === "gemini-neon") {
    const { login, program } = fields(value, at, ["kind", "program", "login"])
    return { kind, program: path(program, `${at}.program`), login: text(login, `${at}.login`) }
  }
  const { profile, program } = fields(value, at, ["kind", "program", "profile"])
  return { kind, program: path(program, `${at}.program`), profile: path(profile, `${at}.profile`) }
}

/**
 * Refuses every use of a gemini-neon client except a review by Gemini Neon at xhigh. The host asks again before it
 * connects. Only the worker can tell whether the model is the newest one, because it reads the live catalog.
 */
export function requireNeonReview({ alternates, client: run, role, route }: ModelSettings, at: string): void {
  if (role !== "review") refuse(`${at}.role`, "must be review for a gemini-neon client")
  if (alternates.length > 0) refuse(`${at}.alternates`, "is not available for a gemini-neon client")
  for (const field of ["provider", "family", "payer", "destination"] as const) {
    if (route[field] !== NEON_ROUTE[field]) refuse(`${at}.${field}`, `must be ${NEON_ROUTE[field]} for a gemini-neon client`)
  }
  if (run.kind === "gemini-neon" && !ADDRESS.test(run.login)) {
    refuse(`${at}.client.login`, "must be one email address for a gemini-neon client")
  }
  if (route.effort !== "xhigh") refuse(`${at}.effort`, "must be xhigh for a gemini-neon client")
  if (!NEON_MODEL.test(route.model)) {
    refuse(`${at}.model`, "must name a Gemini Neon model by its full id, such as gemini-4-neon-xhigh")
  }
}

function model(value: unknown, at: string): ModelSettings {
  const item = fields(value, at, ["id", "name", "role", "family", "model", "effort", "account", "client", "confirmed"],
    ["alternates"])
  const role = choice(item.role, `${at}.role`, ["build", "ui", "review"])
  const alternates = unique(
    list(item.alternates ?? [], `${at}.alternates`, 4).map((entry, index) => identifier(entry, `${at}.alternates[${index}]`)),
    (entry) => entry, `${at}.alternates`)
  // A review names the exact model that a person asked for, so nobody else can stand in.
  if (role === "review" && alternates.length > 0) refuse(`${at}.alternates`, "is not available for a review model")
  const run = client(item.client, `${at}.client`)
  const needed: readonly string[] = CONFIRMATIONS[run.kind]
  const confirmed = list(item.confirmed, `${at}.confirmed`).map((entry, index) =>
    choice(entry, `${at}.confirmed[${index}]`, needed))
  const service = run.kind === "claude-max"
    ? { provider: CLAUDE_MAX_ROUTE.provider, payer: CLAUDE_MAX_ROUTE.payer, destination: CLAUDE_MAX_ROUTE.destination }
    : run.kind === "gemini-neon"
    ? { provider: NEON_ROUTE.provider, payer: NEON_ROUTE.payer, destination: NEON_ROUTE.destination }
    : { provider: "openai", payer: "chatgpt-subscription", destination: "openai" }
  const found: ModelSettings = {
    name: text(item.name, `${at}.name`),
    role, alternates,
    client: run,
    unconfirmed: needed.filter((name) => !confirmed.includes(name)),
    route: {
      id: identifier(item.id, `${at}.id`),
      ...service,
      family: text(item.family, `${at}.family`, 40),
      account: text(item.account, `${at}.account`),
      model: text(item.model, `${at}.model`),
      effort: text(item.effort, `${at}.effort`, 40)
    }
  }
  if (run.kind === "gemini-neon") requireNeonReview(found, at)
  return found
}

function agent(value: unknown, at: string, settings: Pick<Settings, "models" | "repositories">): AgentSettings {
  const item = fields(value, at, ["id", "name", "repository", "model", "may"], ["hours"])
  const repositoryId = identifier(item.repository, `${at}.repository`)
  const modelId = identifier(item.model, `${at}.model`)
  if (!settings.repositories.some(({ id }) => id === repositoryId)) refuse(`${at}.repository`, "is not listed in repositories")
  if (!settings.models.some(({ role, route }) => role !== "review" && route.id === modelId)) {
    refuse(`${at}.model`, "is not a build or ui model in models")
  }
  const hours = item.hours ?? 8
  if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > MAX_AGENT_HOURS) {
    refuse(`${at}.hours`, `must be a whole number from 1 to ${MAX_AGENT_HOURS}`)
  }
  const may = list(item.may, `${at}.may`).map((entry, index) => choice(entry, `${at}.may[${index}]`, PERMISSIONS))
  return {
    id: identifier(item.id, `${at}.id`), name: text(item.name, `${at}.name`), repository: repositoryId, model: modelId,
    may: unique(may, (entry) => entry, `${at}.may`), hours
  }
}

/** Reads settings that were already parsed. Paths are resolved here, so they must exist. */
export function parseSettings(value: unknown): Settings {
  const root = fields(value, "settings", ["version", "author", "repositories", "models"],
    ["checks", "reviewer", "agents", "port"])
  if (root.version !== 1) refuse("settings.version", "must be 1")
  const by = fields(root.author, "settings.author", ["name", "email"])
  const author = { name: text(by.name, "settings.author.name"), email: text(by.email, "settings.author.email") }
  if (/[<>]/.test(author.name + author.email)) refuse("settings.author", "must not contain < or >")
  const repositories = list(root.repositories, "settings.repositories").map((item, index) =>
    repository(item, `settings.repositories[${index}]`))
  const models = list(root.models, "settings.models").map((item, index) => model(item, `settings.models[${index}]`))
  unique(repositories, ({ id }) => id, "settings.repositories")
  unique(repositories, (item) => item.path, "settings.repositories")
  for (const [index, { checks }] of repositories.entries()) {
    for (const [place, { command }] of checks.entries()) {
      // A model can change files of any listed repository, and none of them may become the runner.
      if (repositories.some((item) => command.runner.startsWith(item.path.endsWith(sep) ? item.path : item.path + sep))) {
        refuse(`settings.repositories[${index}].checks[${place}].runner`, "must be outside every repository")
      }
    }
  }
  unique(models, ({ route }) => route.id, "settings.models")
  for (const [index, { alternates, route }] of models.entries()) {
    for (const [place, id] of alternates.entries()) {
      const other = models.find((item) => item.role !== "review" && item.route.id === id)
      const at = `settings.models[${index}].alternates[${place}]`
      if (other === undefined || id === route.id) refuse(at, "must name another build or ui model in models")
      if (!sharesBoundary(route, other.route)) refuse(at, "must use the same provider, account, payer and destination")
    }
  }
  const checks = unique(
    list(root.checks ?? [], "settings.checks").map((item, index) =>
      choice(item, `settings.checks[${index}]`, ["merge-markers"] as const)),
    (item) => item, "settings.checks")
  const reviewer = root.reviewer === undefined || root.reviewer === null ? null
    : identifier(root.reviewer, "settings.reviewer")
  if (reviewer !== null && !models.some(({ role, route }) => role === "review" && route.id === reviewer)) {
    refuse("settings.reviewer", "must name a model whose role is review")
  }
  const agents = unique(
    list(root.agents ?? [], "settings.agents").map((item, index) =>
      agent(item, `settings.agents[${index}]`, { models, repositories })),
    ({ id }) => id, "settings.agents")
  const port = root.port ?? null
  if (port !== null && (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65_535)) {
    refuse("settings.port", "must be a whole number from 1024 to 65535")
  }
  return { author, repositories, models, checks, reviewer, agents, port }
}

/** Reads the file only when no other user can have written it. */
export function readSettings(file: string): Settings {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info === undefined) throw new SettingsError(`There is no settings file at ${file}`)
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
    throw new SettingsError("The settings file must be a regular file that only you can change")
  }
  if (info.size > MAX_SETTINGS_BYTES) throw new SettingsError("The settings file is too large")
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new SettingsError("The settings file is not valid JSON")
  }
  return parseSettings(value)
}
