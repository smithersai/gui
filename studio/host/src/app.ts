/**
 * The running host of one person. It joins settings, private state, models, repositories, the
 * workspace, the browser and native servers and the agent sockets. It adds no rules of its own.
 *
 *   const studio = await openStudio({ home, settings: readSettings(join(home, "settings.json")), assets })
 *   studio.url                       // open it in a browser and enter studio.tokens.web
 *   await studio.close()
 *
 * What lives in `home`, which only this user can open
 * - `settings.json`   written by the person and only read here
 * - `lease.db`        locked while a host runs, so a second host refuses to start
 * - `run/`            sockets, the pairing tokens and `session.json` for the native app and the CLI
 * - `workspaces/<id>` journal, evidence and checkouts of one exact permission
 * - `logs/`           see monitor.ts
 * - `apps/`           optional views that the person installed, only read here. See apps.ts
 *
 * Permission and state
 * - A workspace belongs to one set of repositories, scopes, models, checks and author. Changing any of
 *   them opens another workspace. The earlier folder stays as it is and opens again with the earlier
 *   settings. A person's own commit is no such change.
 * - The journal keeps the last requests of each task for the person alone. See history.ts.
 * - It also keeps how the person wants to see a task, beside the task and never in it. See layout.ts.
 * - Access for ChatGPT voice is opened by the person while the host runs and never outlives it. See
 *   voice-session.ts.
 *
 * Recovery
 * - `kill -9` at any point loses no accepted command. The next host reports work that was cut off as
 *   unknown and then looks for evidence. An Apply is settled by its branch. An attempt or a review is
 *   settled once no process of its workspace is left. Nothing is ever sent twice.
 * - A follow-up that waits for the current work survives a restart. It goes out by itself only when that work
 *   completes cleanly. Work that was cut off holds it until a person removes it. See protocol/FOLLOWUP.md.
 * - A check that runs on Cloudflare can outlive every process here. When its end is not confirmed it stays
 *   unknown, also after a restart, and its task creates no branch.
 */
import { Principal } from "@smthrs/app-core"
import { Database } from "bun:sqlite"
import { execFile, spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import {
  type FSWatcher, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync,
  unlinkSync, watch, writeFileSync
} from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { isAbsolute, join } from "node:path"
import { openApps } from "./apps.ts"
import { openAttachment, scopedTasks } from "./attachment.ts"
import { FOLLOWUP_CAPABILITY, type FrameCredential, QUEUE_CAPABILITY } from "./catalog.ts"
import { commandSpec } from "./checks.ts"
import { CODEX_PROVIDER, createCodexWorker } from "./codex.ts"
import type { Launch } from "./domain.ts"
import {
  clientCode, envelopeOf, type Grant, MERGE_MARKERS, openEnactment, type RequirementGrant, reviewSpec, UNAVAILABLE
} from "./enact.ts"
import { type Apply, EvidenceStore } from "./evidence.ts"
import { GitError, GitWorkspaces } from "./git.ts"
import { openHistory } from "./history.ts"
import { LAYOUT_CAPABILITY } from "./layout.ts"
import { type Monitor, openMonitor } from "./monitor.ts"
import { StudioServer, type Transport } from "./server.ts"
import type { ModelSettings, RepositorySettings, Settings } from "./settings.ts"
import { openSource } from "./source.ts"
import { StateStore } from "./store.ts"
import { openVoice, VOICE_ACTOR, VOICE_CONTROL, VOICE_SOCKET } from "./voice-session.ts"
import type { Row } from "./wire.ts"
import { createClaudeMaxWorker, type TextWorker } from "./worker.ts"
import { openWorkspace, type Workspace } from "./workspace.ts"

/** Apple's launcher. It finds the real program again on every call, which more than doubles the time. */
export const GIT = "/usr/bin/git"
export const SESSION_FILE = "session.json"
const OWNER = "owner"
const PERSON_ACTOR = "you"
const THIS_COMPUTER = "This Mac"
const NO_COMMIT = "0".repeat(40)
/** A commit and its checkout touch several files, so one refresh waits for all of them. */
const SETTLE_MS = 120
/** How often an unknown launch is looked at while its evidence is still missing. */
const INSPECT_MS = 2_000
const INSPECT_LIMIT = 150

export interface StudioOptions {
  /** Canonical absolute path. Created with mode 0700 when its parent exists. */
  readonly home: string
  readonly settings: Settings
  readonly assets: ReadonlyMap<string, string | Uint8Array>
  /** Replaces the clients from settings. Tests use this and the product never does. */
  readonly connect?: (model: ModelSettings, stateDir: string) => TextWorker
  readonly now?: () => number
  readonly concurrency?: number
}

export interface Studio {
  readonly url: string
  readonly socket: string
  readonly tokens: Readonly<Record<Transport, string>>
  readonly workspace: Workspace
  readonly monitor: Monitor
  /** Paths of the agent sockets by agent id. */
  readonly agents: ReadonlyMap<string, string>
  /** Reads repositories and models again. It also runs by itself when a repository moves. */
  readonly refresh: () => Promise<void>
  /** Resolves when no command, launch, inspection or refresh is in progress. */
  readonly idle: () => Promise<void>
  /** False when some work ignored its stop. The next host then reports that work as unknown. */
  readonly close: () => Promise<boolean>
}

export type AppErrorCode = "already_running" | "disk_full" | "git_missing" | "port_in_use" | "system_too_old" | "unsafe_home"
const APP_ERRORS: Record<AppErrorCode, string> = {
  already_running: "Studio is already running for this folder.",
  unsafe_home: "The Studio folder must be a private directory that belongs to you.",
  port_in_use: "The browser port is in use by another program. Set another port in settings.json.",
  disk_full: "This disk is full, so Studio cannot record work safely. Free some space and start it again.",
  git_missing: "Studio needs Git 2.32 or later. Run xcode-select --install and start it again.",
  system_too_old: "This macOS has a database version that can lose data. Update to macOS 27 and start Studio again."
}
const CAUSES: Readonly<Record<string, AppErrorCode>> = {
  ENOSPC: "disk_full", SQLITE_FULL: "disk_full", git_unavailable: "git_missing", sqlite_unsupported: "system_too_old"
}

export class AppError extends Error {
  override readonly name = "AppError"
  readonly code: AppErrorCode
  constructor(code: AppErrorCode, options?: ErrorOptions) {
    super(APP_ERRORS[code], options)
    this.code = code
  }
}

function privateFolder(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new AppError("unsafe_home")
  return path
}

/** Replaces a private file as a whole, so a reader never sees half of it. */
function publish(path: string, content: string): void {
  const draft = `${path}.${randomUUID()}`
  writeFileSync(draft, content, { mode: 0o600, flag: "wx" })
  renameSync(draft, path)
}

/** SQLite drops this lock when the process ends in any way, so a crash never blocks the next start. */
function takeLease(home: string): Database {
  const db = new Database(join(home, "lease.db"), { create: true, readwrite: true })
  try {
    chmodSync(join(home, "lease.db"), 0o600)
    db.run("PRAGMA busy_timeout = 0")
    db.run("BEGIN EXCLUSIVE")
    return db
  } catch {
    db.close()
    throw new AppError("already_running")
  }
}

/** The tokens and the port stay the same across restarts, so open pages reconnect and keep their drafts. */
function readIdentity(run: string): { tokens: Record<Transport, string>; port: number | null } {
  const path = join(run, "identity.json")
  if (existsSync(path)) {
    const found: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof found === "object" && found !== null && "web" in found && "native" in found && "port" in found) {
      const { native, port, web } = found
      if (typeof web === "string" && typeof native === "string" && (port === null || typeof port === "number")) {
        return { tokens: { web, native }, port }
      }
    }
  }
  const token = (): string => randomBytes(24).toString("base64url")
  return { tokens: { web: token(), native: token() }, port: null }
}

/** Removes a socket that a crashed host left behind. The lease proves that nobody listens on it. */
function clearSocket(path: string): string {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info?.isSocket() === true && info.uid === process.getuid?.()) unlinkSync(path)
  return path
}

/** Connects the client that the settings name. Its missing confirmations keep it closed. */
export function connectClient({ client, route }: ModelSettings, stateDir: string): TextWorker {
  if (client.kind === "claude-max") {
    return createClaudeMaxWorker({
      program: client.program, stateDir, login: client.login, route,
      ...(client.profile === undefined ? {} : { profile: client.profile }),
      attest: { aliasNamesLogin: true, planCoversUse: true, extraUsageOff: true, singleProfile: true }
    })
  }
  return createCodexWorker({
    route: { ...route, provider: CODEX_PROVIDER }, executable: client.program, profile: client.profile,
    attestation: {
      account: route.account, payer: route.payer, destination: route.destination,
      noExtraUsage: true, profileLocked: true, noLocalExtensions: true, noAutoUpdate: true
    }
  })
}

const MODEL_REASONS: Readonly<Record<string, string>> = {
  unsafe_program: "Another user can change the client program.",
  unsafe_profile: "The client profile folder is missing or another user can change it.",
  client_unavailable: "The client program is missing or could not start.",
  client_unsafe: "The client program is not a regular program file, or another user can change it.",
  client_failed: "The client program stopped with an error.",
  client_unsupported: "This client version is not supported.",
  login_unverified: "The client is signed out. Sign in, then check again.",
  account_unavailable: "The client is signed out. Sign in, then check again.",
  login_mismatch: "The client is signed in to another account than the one in settings.",
  payer_mismatch: "The account no longer has the subscription named in settings.",
  catalog_unverified: "The client did not list its models.",
  model_not_newest: "A newer model of this family exists. Approve it in settings.",
  model_superseded: "A newer model of this family exists. Approve it in settings.",
  model_missing: "The account does not offer this model.",
  effort_unsupported: "The model does not offer this effort.",
  timeout: "The client did not answer in time."
}
const REPOSITORY_REASONS: Readonly<Record<string, string>> = {
  unsupported: "This repository uses a Git feature that Studio cannot handle safely yet.",
  unsafe_path: "This folder is not the main checkout of a repository.",
  not_found: "There is no repository in this folder.",
  git_unavailable: "Git 2.32 or later is required.",
  timed_out: "Git did not answer in time."
}

const CHECKING = "Checking this account."

const codeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "unexpected"

function grantOf({ author, checks, models, repositories, reviewer }: Settings): Grant {
  const requirements: RequirementGrant[] = checks.map((id) => ({ kind: "check", id, spec: MERGE_MARKERS.spec }))
  for (const { checks: own, id: repo } of repositories) {
    for (const { command, id } of own) requirements.push({ kind: "command", id, repo, command, spec: commandSpec(command) })
  }
  const review = models.find(({ route }) => route.id === reviewer)
  if (review !== undefined) {
    requirements.push({ kind: "review", id: "model-review", spec: reviewSpec(review.route), route: review.route.id })
  }
  return {
    author, requirements,
    repos: repositories.map(({ create, files, folders, id, path }) => ({ id, project: path, files, create, folders })),
    routes: models.map(({ alternates, role, route }) => ({ role, route, alternates }))
  }
}

/** The program behind Apple's launcher, or the launcher itself when there is no safe answer. */
export async function findGit(): Promise<string> {
  const found = await new Promise<string>((done) => {
    execFile("/usr/bin/xcrun", ["--find", "git"], { timeout: 10_000, encoding: "utf8" }, (error, out) =>
      done(error === null ? out.trim() : ""))
  })
  try {
    const path = realpathSync(found)
    const { mode, uid } = statSync(path)
    // Only a program that this user cannot replace stands in for the system's own.
    return uid === 0 && (mode & 0o022) === 0 && (mode & 0o111) !== 0 ? path : GIT
  } catch {
    return GIT
  }
}

/**
 * True while a process of an earlier host still works in the folder. Children of this host do not count,
 * because their launches are still tracked here and every client waits for its own process to end.
 */
export async function isHeldByOrphan(folder: string): Promise<boolean> {
  const { promise, reject, resolve } = Promise.withResolvers<string>()
  // A client can hide the folder from its arguments but not from its environment, which each system lists its own way.
  const every = process.platform === "linux" ? "axwwe" : "-axwwE"
  const child = spawn("/bin/ps", [every, "-o", "pid=,ppid=,command="], { stdio: ["ignore", "pipe", "ignore"] })
  const chunks: Buffer[] = []
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
  child.on("error", reject)
  child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString()) : reject(new Error("ps failed"))))
  const parents = new Map<number, number>()
  const found: number[] = []
  for (const line of (await promise).split("\n")) {
    const [, pid, parent, command = ""] = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line) ?? []
    if (pid === undefined) continue
    parents.set(Number(pid), Number(parent))
    if (command.includes(folder)) found.push(Number(pid))
  }
  const isOurs = (pid: number): boolean => {
    for (let at: number | undefined = pid; at !== undefined && at > 1; at = parents.get(at)) if (at === process.pid) return true
    return false
  }
  return found.some((pid) => !isOurs(pid))
}

export async function openStudio(options: StudioOptions): Promise<Studio> {
  const { settings } = options
  if (!isAbsolute(options.home)) throw new AppError("unsafe_home")
  const home = realpathSync(privateFolder(options.home))
  const lease = takeLease(home)
  const undo: Array<() => unknown> = [() => lease.close()]
  try {
    return await assemble(home, settings, options, undo, lease)
  } catch (error) {
    for (const step of undo.reverse()) await step()
    throw startProblem(error)
  }
}

/** Turns a cause that a person can remove into the sentence that says how. Others stay as they are. */
export function startProblem(error: unknown): unknown {
  for (let at = error, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth += 1) {
    const known = "code" in at && typeof at.code === "string" ? CAUSES[at.code] : undefined
    if (known !== undefined) return new AppError(known, { cause: error })
  }
  return error
}

async function assemble(
  home: string,
  settings: Settings,
  options: StudioOptions,
  undo: Array<() => unknown>,
  lease: Database
): Promise<Studio> {
  const now = options.now ?? Date.now
  const run = privateFolder(join(home, "run"))
  const monitor = openMonitor(join(home, "logs"), now)
  const grant = grantOf(settings)
  const workspaceId = `studio-${envelopeOf(grant).slice(0, 32)}`
  privateFolder(join(home, "workspaces"))
  const root = privateFolder(join(home, "workspaces", workspaceId))
  const directory = join(root, "state")
  const stateDir = privateFolder(join(root, "git"))
  const clientDir = privateFolder(join(root, "clients"))
  const projects = settings.repositories.map(({ path }) => path)

  const store = StateStore.open({ directory, outside: projects, workspace: workspaceId, owner: OWNER })
  undo.push(() => store.close())
  const history = openHistory(store.db)
  const evidence = new EvidenceStore(store.db)
  const program = await findGit()
  const git = await GitWorkspaces.open({ git: program, stateDir })

  // Models. One that is not confirmed gets no client at all, so nothing can start it by mistake.
  const connect = options.connect ?? connectClient
  type Seat = {
    readonly model: ModelSettings; readonly worker: TextWorker | null; reason: string | null; code: string | null
    /** Resolves when the first inspection ends in any way. Without a worker there is none. */
    readonly checked: PromiseWithResolvers<void>
  }
  const seats = settings.models.map((model): Seat => {
    const dir = privateFolder(join(clientDir, model.route.id))
    let reason: string | null = CHECKING
    let worker: TextWorker | null = null
    if (model.unconfirmed.length > 0) reason = `Add to "confirmed" in settings.json what is true, then restart the host: ${model.unconfirmed.join(", ")}.`
    else {
      try {
        worker = connect(model, dir)
      } catch (error) {
        monitor.fault(`model/${model.route.id}`, codeOf(error))
        reason = "The client settings are not valid."
      }
    }
    return { model, worker, reason, code: worker === null ? "route_unavailable" : null, checked: Promise.withResolvers<void>() }
  })

  /** The alternate that would do the work now. The page promises one only when a run would really ask it. */
  const standIn = ({ code, model }: Seat): Seat | undefined =>
    code === null || !UNAVAILABLE.has(code) ? undefined : model.alternates
      .map((id) => seats.find((seat) => seat.model.route.id === id)).find((seat) => seat?.reason === null)

  // Repositories
  type Place = { readonly settings: RepositorySettings; head: string | null; branch: string | null; excluded: number; reason: string | null }
  const places: Place[] = settings.repositories.map((item) =>
    ({ settings: item, head: null, branch: null, excluded: 0, reason: "Reading this repository." }))

  const rows = (): Row[] => [
    ...places.map(({ branch, excluded, head, reason, settings: { id, name } }): Row => ({
      table: "repo", id, rev: 1,
      row: {
        id, name, base: head ?? NO_COMMIT, branch, excluded, where: THIS_COMPUTER,
        ready: head !== null && reason === null, reason
      }
    })),
    ...seats.map((seat): Row => {
      const { model: { name, role, route }, reason } = seat
      const other = standIn(seat)
      return {
        table: "route", id: route.id, rev: 1,
        row: {
          id: route.id, name: other === undefined ? name : `${name} (now ${other.model.name})`,
          provider: route.provider, model: route.model, effort: route.effort, account: route.account,
          payer: route.payer, destination: route.destination, role, ready: reason === null || other !== undefined,
          reason: other === undefined ? reason : null
        }
      }
    })
  ]

  async function readPlace(place: Place): Promise<void> {
    try {
      const { branch, excluded, head } = await git.inspect(place.settings.path)
      Object.assign(place, {
        head, branch, excluded: Object.entries(excluded).reduce((sum, [kind, count]) => sum + (kind === "ignored" ? 0 : count), 0),
        reason: null
      })
    } catch (error) {
      const code = error instanceof GitError ? error.code : "unexpected"
      monitor.fault(`repository/${place.settings.id}`, code)
      Object.assign(place, { reason: REPOSITORY_REASONS[code] ?? "Git could not read this repository." })
    }
  }

  const sessions: Record<string, Principal.Grant> = {}
  const secret = (): string => randomBytes(24).toString("base64url")
  const person = { session: secret(), actor: PERSON_ACTOR }
  sessions[person.session] = { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] }
  const frames = new Map<string, FrameCredential>()
  for (const { id } of settings.agents) {
    const credential = { session: secret(), plugin: id, actor: `agent-${id}` }
    frames.set(id, credential)
    sessions[credential.session] = {
      kind: "gui", door: "frame", plugin: id, subject: OWNER, session: `agent-${id}`, capabilities: []
    }
  }
  // Voice has a frame of its own. It is new for every host, never leaves it and does nothing without a grant.
  // This name alone may suggest a view. An agent acts as `agent-<id>`, also one whose id in settings is "voice".
  const voiceFrame: FrameCredential = { session: secret(), plugin: VOICE_ACTOR, actor: VOICE_ACTOR }
  sessions[voiceFrame.session] = {
    kind: "gui", door: "frame", plugin: VOICE_ACTOR, subject: OWNER, session: VOICE_ACTOR, capabilities: []
  }

  const { enact, limits, resolve } = await openEnactment({
    grant, git, stateDir, evidence, now, onRequest: monitor.request,
    workers: seats.flatMap(({ worker }) => (worker === null ? [] : [worker])),
    baseOf: (repo) => places.find(({ settings: { id } }) => id === repo)?.head ?? null
  })

  const pending = new Set<Promise<unknown>>()
  /** An agent may stay connected for hours, so only `close` waits for its connection. */
  const connected = new Set<Promise<unknown>>()
  const track = <T>(work: Promise<T>, group = pending): Promise<T> => {
    group.add(work)
    const forget = (): void => void group.delete(work)
    work.then(forget, forget)
    return work
  }

  const workspace = await openWorkspace({
    store, directory, person, rows: rows(), resolve, now,
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    credentials: Principal.make({
      verify: Principal.sessions(sessions, Object.fromEntries([VOICE_ACTOR, ...frames.keys()].map((id) => [id, []])))
    }),
    readBlob: (digest) => evidence.read(digest),
    enact: async (launch, signal, accept, channel) => {
      const { flow, run: id, task } = launch
      const started = performance.now()
      monitor.record("launch.started", { flow, run: id, task })
      const report = await enact(launch, signal, accept, channel)
      const code = report.t === "settled" ? report.code : report.t
      const outcome = report.t === "settled" ? report.outcome : "finished"
      monitor.record("launch.ended", { flow, run: id, task, outcome, code, ms: Math.round(performance.now() - started) })
      return report
    },
    onFault: (where, code) => {
      monitor.fault(where, code)
      if (where === "unresolved") investigate()
    }
  })
  undo.push(() => workspace.close())

  // Evidence for unknown outcomes

  let looking: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let looks = 0
  let closed = false

  async function branchOf(launch: Apply): Promise<string | null | undefined> {
    const planned = evidence.planned(launch)
    // The commit is journaled before the branch, so without it no branch was ever asked for.
    if (planned === null) return null
    const place = settings.repositories.find(({ id }) => id === launch.repo)
    if (place === undefined) return undefined
    return (await git.branch(place.path, { ...launch, commit: planned })).holds ? planned : null
  }

  /** True for a check that a person sent to Cloudflare. Nothing on this computer shows whether it still runs there. */
  const isElsewhere = (launch: Launch): boolean => launch.flow === "check" &&
    settings.repositories.some(({ checks, id }) => id === launch.repo && checks.some((item) => item.id === launch.requirement))
  /** What a look at this computer can settle. A failed delivery is only offered again, so it always counts. */
  const inspectable = () => workspace.unresolved().filter(({ launch, reconcilable }) => !reconcilable || !isElsewhere(launch))

  async function inspectUnknown(): Promise<void> {
    const open = inspectable()
    if (open.length === 0) return
    // A child of the crashed host may still finish, so nothing is settled while one is alive.
    const held = await isHeldByOrphan(root).catch(() => true)
    for (const { flow, launch, reconcilable, run: id, task } of open) {
      try {
        if (!reconcilable) {
          workspace.retry(id)
          continue
        }
        if (held) continue
        const commit = launch.flow === "apply" ? await branchOf(launch) : null
        if (commit === undefined) continue
        workspace.reconcile(id, { commit, evidence: launch.flow === "apply" ? "branch-inspected" : "no-process-left" })
        monitor.record("launch.reconciled", { flow, run: id, task, found: commit !== null })
      } catch (error) {
        monitor.fault("inspect", codeOf(error))
      }
    }
  }

  /** Looks at once and then at intervals, but only while a look can still settle something. */
  function investigate(): void {
    if (closed || looking !== null || timer !== undefined || looks > INSPECT_LIMIT) return
    timer = setTimeout(() => {
      timer = undefined
      looks += 1
      looking = track(inspectUnknown().catch((error: unknown) => monitor.fault("inspect", codeOf(error))))
      void looking.finally(() => {
        looking = null
        if (inspectable().length === 0) looks = 0
        else investigate()
      })
    }, looks === 0 ? SETTLE_MS : INSPECT_MS)
  }

  // Live status of repositories and models

  let refreshing: Promise<void> | null = null
  let again = false
  async function readAll(): Promise<void> {
    do {
      again = false
      await Promise.all(places.map(readPlace))
      if (!closed) workspace.configure(rows())
    } while (again)
  }
  const readRepositories = (): Promise<void> => {
    again = true
    refreshing ??= track(readAll()).finally(() => {
      refreshing = null
    })
    return refreshing
  }
  const stopping = new AbortController()
  const readModels = (): Promise<void> => track((async () => {
    await Promise.all(seats.map(async (seat) => {
      if (seat.worker === null) return
      try {
        await seat.worker.inspect(stopping.signal)
        Object.assign(seat, { reason: null, code: null })
      } catch (error) {
        if (stopping.signal.aborted) return
        const code = codeOf(error)
        monitor.fault(`model/${seat.model.route.id}`, code)
        // The person reads the client's own reason. Only the code that a run would act on can promise an alternate.
        Object.assign(seat, { reason: MODEL_REASONS[code] ?? "This account could not be checked.", code: clientCode(error) })
      } finally {
        seat.checked.resolve()
      }
      if (!closed) workspace.configure(rows())
    }))
  })())

  const watchers: FSWatcher[] = []
  let settle: ReturnType<typeof setTimeout> | undefined
  const moved = (): void => {
    clearTimeout(settle)
    settle = setTimeout(() => void readRepositories(), SETTLE_MS)
  }
  for (const { settings: { id, path } } of places) {
    for (const part of ["", "logs", "refs/heads"]) {
      try {
        const watcher = watch(join(path, ".git", part), { persistent: false }, (_event, name) => {
          // Lock files come and go with every Git command and say nothing.
          if (name === null || !name.endsWith(".lock")) moved()
        })
        watcher.on("error", () => watcher.close())
        watchers.push(watcher)
      } catch {
        if (part === "") monitor.fault(`repository/${id}`, "not_watched")
      }
    }
  }

  // Servers

  const identity = readIdentity(run)
  const socket = clearSocket(join(run, "native.sock"))
  const { service } = workspace
  const timed = async <T extends { ok: boolean; code?: string }>(event: string, work: () => T | Promise<T>): Promise<T> => {
    const started = performance.now()
    const outcome = await work()
    monitor.record(event, { ok: outcome.ok, code: outcome.ok ? undefined : outcome.code, ms: Math.round(performance.now() - started) })
    return outcome
  }
  const source = openSource({
    git: program, home: stateDir, repositories: settings.repositories, signal: stopping.signal,
    baseOf: (repo) => places.find(({ reason, settings: { id } }) => id === repo && reason === null)?.head ?? null
  })
  // Null without an installed app, and then no client is told about apps at all.
  const apps = await openApps(join(home, "apps"), monitor.fault)
  const start = (port: number): Promise<StudioServer> => StudioServer.start({
    tokens: identity.tokens, socket, port, assets: options.assets,
    // The server announces the capability of its reader. The history and the apps answer through the same one.
    capabilities: [
      FOLLOWUP_CAPABILITY, QUEUE_CAPABILITY, LAYOUT_CAPABILITY, history.capability, ...(apps === null ? [] : [apps.capability])
    ].map((id) => ({ id, state: "proven" as const })),
    reader: {
      capability: source.capability,
      read: async (request, signal) =>
        (await history.read(request, signal)) ?? (await apps?.read(request, signal)) ?? source.read(request, signal)
    },
    service: {
      ...service,
      submit: (command) => timed(`command.${command.tag}`, () => service.submit(command)),
      press: (command) => timed("command.press", () => service.press(command))
    },
    onFault: (where, error) => monitor.fault(`server/${where}`, codeOf(error))
  })
  const wanted = settings.port ?? identity.port
  let server: StudioServer
  try {
    server = await start(wanted ?? 0)
  } catch (error) {
    if (codeOf(error) === "EADDRINUSE") throw new AppError("port_in_use")
    throw error
  }
  undo.push(() => server.stop())
  const url = server.url
  publish(join(run, "identity.json"), JSON.stringify({ ...identity.tokens, port: Number(new URL(url).port) }))
  const unlisten = workspace.onCommit(() => {
    try {
      server.publish()
    } catch (error) {
      monitor.fault("server/publish", codeOf(error))
    }
  })

  // Agents. The socket sits in a folder only this user can open, which is what authenticates the peer.

  const revoked = new AbortController()
  const agents = new Map<string, string>()
  const listeners: Server[] = []
  for (const agent of settings.agents) {
    const credential = frames.get(agent.id)
    if (credential === undefined) continue
    const expiresAt = now() + agent.hours * 3_600_000
    // The grant changes with its limits, so a key from an earlier permission never answers a new one.
    const grantId = `agent-${createHash("sha256").update(JSON.stringify([workspaceId, agent])).digest("hex").slice(0, 32)}`
    const path = clearSocket(join(run, `agent-${agent.id}.sock`))
    const listener = createServer((peer: Socket) => {
      const base = places.find(({ settings: { id } }) => id === agent.repository)?.head ?? null
      if (base === null) return void peer.destroy()
      const scope = { repo: agent.repository, base, route: agent.model }
      const attachment = openAttachment({
        grant: { id: grantId, caller: credential.actor, ...scope, may: agent.may, expiresAt },
        client: workspace.frame(credential, grantId),
        tasks: scopedTasks(() => service.view(), scope), limits,
        signal: revoked.signal, now,
        onFault: (where) => monitor.fault(where, "agent")
      })
      monitor.record("agent.connected", { agent: agent.id })
      void track(
        attachment.serve(peer, peer).then((end) => monitor.record("agent.ended", { agent: agent.id, code: end })),
        connected
      )
    })
    listener.maxConnections = 4
    await new Promise<void>((done, fail) => {
      listener.once("error", fail)
      listener.listen(path, done)
    })
    chmodSync(path, 0o600)
    listeners.push(listener)
    agents.set(agent.id, path)
    undo.push(() => listener.close())
  }

  /** The person named exactly this model, so an alternate that stands in for it does not count here. */
  const voiceSeat = (id: string): Seat | undefined =>
    seats.find(({ model: { role, route } }) => route.id === id && role !== "review")
  const voice = await openVoice({
    control: clearSocket(join(run, VOICE_CONTROL)), socket: clearSocket(join(run, VOICE_SOCKET)), now, monitor,
    refresh: async ({ model }) => {
      const seat = voiceSeat(model)
      if (seat?.reason === CHECKING) await seat.checked.promise
      // Only after that wait, so a commit made during it is seen.
      if (!closed) await readRepositories()
    },
    problem: ({ base, model, repository }) => {
      const place = places.find(({ settings: { id } }) => id === repository)
      if (place === undefined || place.head === null || place.reason !== null) return "repository_unavailable"
      if (place.head !== base) return "head_moved"
      return voiceSeat(model)?.reason === null ? null : "model_unavailable"
    },
    frame: (client) => workspace.frame(voiceFrame, client), view: () => service.view(), limits
  })
  undo.push(() => voice.close())
  // Also called when a repository or a model changes, so a connection that says nothing ends as well.
  workspace.onCommit(voice.check)

  publish(join(run, SESSION_FILE), JSON.stringify({ version: 1, pid: process.pid, url, socket, workspace: workspaceId, startedAt: now() }))
  monitor.record("host.started", { workspace: workspaceId, repositories: places.length, models: seats.length })
  workspace.start()
  void readRepositories()
  void readModels()

  let closing: Promise<boolean> | undefined
  return {
    url, socket, workspace, monitor, agents,
    tokens: identity.tokens,
    refresh: async () => {
      looks = 0
      if (inspectable().length > 0) investigate()
      await Promise.all([readRepositories(), readModels()])
    },
    idle: async () => {
      for (;;) {
        await workspace.idle()
        if (pending.size === 0 && timer === undefined) return
        await Promise.allSettled([...pending, new Promise((done) => setTimeout(done, 5))])
      }
    },
    close: () => (closing ??= (async () => {
      closed = true
      clearTimeout(timer)
      clearTimeout(settle)
      timer = undefined
      stopping.abort()
      revoked.abort()
      for (const watcher of watchers) watcher.close()
      unlisten()
      for (const listener of listeners) listener.close()
      await voice.close()
      await server.stop()
      const ended = await workspace.close()
      await Promise.allSettled([...pending, ...connected])
      monitor.record("host.stopped", { clean: ended })
      for (const path of [join(run, SESSION_FILE), ...agents.values()]) {
        if (existsSync(path)) unlinkSync(path)
      }
      if (ended) store.close()
      lease.close()
      return ended
    })())
  }
}
