/**
 * Runs one check that a person listed in their private settings. The command never runs on this machine.
 * An installed cfbox sends exactly the listed files of the sealed change to Cloudflare and runs it there.
 *
 *   const command: CheckCommand = {
 *     runner: "/opt/homebrew/bin/cfbox", run: ["bun", "--no-install", "test"],
 *     files: ["src/slug.ts", "tests/slug.test.ts"], minutes: 5, confirmed: "send-listed-files-to-cloudflare"
 *   }
 *   const spec = commandSpec(command)               // the digest that the person approves
 *   const { lines, verdict } = await runCheck({ command, git, project, tree, stateDir, signal })
 *   const weaker = verdict === "passed" && redefines(changedFiles, command.run)
 *
 * Rules for the host
 * - Take a command from the private settings only, never from a repository, a model or a client.
 * - Settle "check_unknown" as unknown. The job may still run and cost money. `error.job` names it.
 * - Never run a check again by itself. Each run is a new upload and a new job.
 * - `project` is the only repository known here. Refuse a runner inside any other one in the settings.
 * - `inputs` may add build files such as tsconfig.json, each with the digest of its approved bytes. Show them
 *   wherever the listed files are shown. See inputs.ts.
 *
 * CHECKS.md tells a person what is sent, what it can cost and what a pass does not prove.
 */
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import type { Readable } from "node:stream"
import { isSourcePath } from "./changes.ts"
import type { GitWorkspaces } from "./git.ts"
import { areInputs, type CheckInput, digestOf, isApproved } from "./inputs.ts"

export interface CheckCommand {
  /** Absolute path of the installed cfbox. It is the only program that starts on this machine. */
  readonly runner: string
  /** Program and arguments for the remote box. */
  readonly run: readonly string[]
  /** Every source file that is sent, by its exact path. */
  readonly files: readonly string[]
  /** Build files that are sent too, each only as the exact bytes that the person approved. */
  readonly inputs?: readonly CheckInput[]
  /** Limit for the whole check, including the upload and the wait for a box. */
  readonly minutes: number
  readonly confirmed: "send-listed-files-to-cloudflare"
}

export type CheckErrorCode =
  /** The check did not start, or cfbox could not set it up. */
  | "check_unavailable"
  /** A listed file is not in the change, differs from its approved digest, or cannot be sent safely. */
  | "check_input_missing"
  /** Nobody saw the end of the job, so it may still run. */
  | "check_unknown"
  /** Stopped on request. Either nothing was sent or cfbox reported the stop. */
  | "cancelled"

/** The message holds the code and at most the job id. It never repeats a path or any output. */
export class CheckError extends Error {
  override readonly name = "CheckError"
  readonly code: CheckErrorCode
  /** The cfbox job that was started, or null when none was. */
  readonly job: string | null

  constructor(code: CheckErrorCode, job: string | null = null) {
    super(job === null ? code : `${code} (job ${job})`)
    this.code = code
    this.job = job
  }
}

export interface CheckOptions {
  readonly command: CheckCommand
  readonly git: Pick<GitWorkspaces, "export">
  /** Canonical path of the repository that holds the tree. */
  readonly project: string
  readonly tree: string
  /** The folder that was given to GitWorkspaces.open. */
  readonly stateDir: string
  readonly signal: AbortSignal
}

/** Raise this when the same settings start to send, run or judge something else. */
const RULES_VERSION = 1
const IMAGE = "node"
const CPUS = "1"
const CONFIRMED = "send-listed-files-to-cloudflare"
const MAX_FILES = 512
const MAX_WORDS = 32
const MAX_MINUTES = 30
const UPLOAD_BYTES = 8 * 1024 * 1024
/** These characters mean nothing to a shell. Quotes, spaces, variables and patterns are left out. */
const WORD = /^[A-Za-z0-9@%+=:,./_-]{1,200}$/
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/

const SETUP_FAILED = 125
const STREAM_LOST = 255
const STOP_MS = 30_000
/** Time between a polite and a forced end of the local client. */
const GRACE_MS = 2_000
const PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

/** Names every setting and these rules. Any difference is another permission. */
export function commandSpec({ confirmed, files, inputs = [], minutes, run, runner }: CheckCommand): string {
  const facts = [
    "studio-cfbox-check", RULES_VERSION, IMAGE, CPUS, runner, run, files, minutes, confirmed,
    // Without inputs this is the older form, so a check that was approved before keeps its permission.
    ...(inputs.length === 0 ? [] : [inputs.map(({ path, sha256 }) => [path, sha256])])
  ]
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex")
}

const JUDGING_FOLDER =
  /^(?:__[a-z]+__|benches|benchmarks?|build|ci|configs?|e2e|fixtures?|mocks?|scripts?|snapshots?|specs?|testdata|testing|tests?)$/i
const JUDGING_NAME = /(?:^|[._-])(?:bench|e2e|fixtures?|mocks?|snap|specs?|tests?)[._-]|^build\./i
/** Names such as SlugTests.swift. The capital letter tells them from words such as latest. */
const JUDGING_SUFFIX = /(?:Tests?|Specs?)\.[a-z]+$/

/**
 * True when a change also edits what decides the verdict. That covers a file that the command names, tests,
 * scripts and everything that is not ordinary source, such as config. A pass then proves less.
 */
export function redefines(files: readonly { readonly path: string }[], run: readonly string[]): boolean {
  const named = new Set(run.map((word) => word.replace(/^(?:-[^=]*=)?(?:\.\/)?/, "")))
  return files.some(({ path }) => {
    const folders = path.split("/")
    const leaf = folders.pop() ?? ""
    return named.has(path) || !isSourcePath(path) || folders.some((name) => JUDGING_FOLDER.test(name)) ||
      JUDGING_NAME.test(leaf) || JUDGING_SUFFIX.test(leaf)
  })
}

/** The changed files that a check with this command does not get. */
export function unsentFiles(
  changed: readonly { readonly path: string }[],
  { files, inputs = [] }: Pick<CheckCommand, "files" | "inputs">
): string[] {
  const sent = new Set([...files, ...inputs.map(({ path }) => path)])
  return changed.map(({ path }) => path).filter((path) => !sent.has(path))
}

/** Why a pass proves less. With neither reason it is a full pass. */
export interface CheckLimits {
  /** The check got a changed file that also decides its verdict. */
  readonly edited: boolean
  /** The check did not get every changed file. */
  readonly partial: boolean
}

/**
 * The same rule in words that hold for this one check. A changed test that was not sent counts only as left out,
 * because the check cannot have used it.
 */
export function limitsOf(changed: readonly { readonly path: string }[], command: CheckCommand): CheckLimits {
  const unsent = new Set(unsentFiles(changed, command))
  return { edited: redefines(changed.filter(({ path }) => !unsent.has(path)), command.run), partial: unsent.size > 0 }
}

/** Runs the check once. It resolves only when the end of the job is known. */
export async function runCheck(
  options: CheckOptions
): Promise<{ verdict: "passed" | "failed"; lines: readonly string[] }> {
  const { command, git, project, signal, stateDir, tree } = options
  requireActive(signal)
  if (!isCommand(command)) throw new CheckError("check_unavailable")
  const program = await guard("check_unavailable", trustedRunner(command.runner, [project, stateDir]))
  const folder = await guard("check_unavailable", mkdtemp(join(stateDir, "scratch", "check-")))
  try {
    const at = (name: string): string => join(folder, name)
    for (const name of ["tree", "upload", "cwd", "tmp"]) await guard("check_unavailable", mkdir(at(name), { mode: 0o700 }))
    await git.export(project, tree, at("tree"))
    const { bytes, digests } = await guard("check_input_missing", collect(at("tree"), at("upload"), command))
    await guard("check_unavailable", requireCopy(at("upload"), digests))
    requireActive(signal)

    // This is the whole environment. cfbox finds its own sign-in through HOME, and Studio never reads it.
    // It packs the upload in TMPDIR, so that copy also stays private and is removed below.
    const client: Client = { program, cwd: at("cwd"), env: { HOME: homedir(), PATH, TMPDIR: at("tmp") } }
    const hide = localPaths([folder, stateDir, project, program, command.runner, homedir()])
    return await judge(client, command, at("upload"), bytes, hide, signal)
  } finally {
    // A leftover stays inside the private state folder, so it does not change the outcome.
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

async function judge(
  client: Client,
  { files, inputs = [], minutes, run }: CheckCommand,
  upload: string,
  bytes: number,
  hide: RegExp,
  signal: AbortSignal
): Promise<{ verdict: "passed" | "failed"; lines: readonly string[] }> {
  const job = randomBytes(12).toString("hex")
  // cfbox hands one string to a shell in the box. No word can hold a quote, so each one stays literal.
  const remote = run.map((word) => `'${word}'`).join(" ")
  const args = ["run", "--cpu", CPUS, "--image", IMAGE, "--job-id", job, upload, "--", remote]
  const ended = await guard("check_unavailable", launch(client, args, minutes * 60_000, signal))
  if (ended.why === "unstarted") throw new CheckError("check_unavailable")

  const limit = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
  let end = `exit code ${ended.code}`
  let passed = ended.code === 0
  if (ended.why !== "exited" || ended.code === null || ended.code === STREAM_LOST) {
    // The local client is gone, so it cannot submit the job after this request.
    const stop = await launch(client, ["stop", job], STOP_MS).catch(() => null)
    const reported = stop?.why === "exited" && stop.code === 0
    // After a lost stream the command may have finished either way, so even a clean stop gives no verdict.
    if (!reported || ended.why === "exited") throw new CheckError("check_unknown", job)
    if (ended.why === "cancelled") throw new CheckError("cancelled", job)
    end = `not finished after ${limit}, and cfbox reported that it stopped the job`
    passed = false
  } else if (ended.code === SETUP_FAILED) {
    throw new CheckError("check_unavailable", job)
  }

  const output = ended.streams.flatMap((lines) => (lines.length === 0 ? [] : ["", ...lines]))
  const sent = [...files, ...inputs.map(({ path }) => path)]
  return {
    verdict: passed ? "passed" : "failed",
    lines: [
      `cfbox with image ${IMAGE}, ${CPUS} CPU and a limit of ${limit}`,
      `job ${job}`,
      `command ${run.join(" ")}`,
      `sent ${sent.length} ${sent.length === 1 ? "file" : "files"} with ${bytes} bytes: ${sent.join(", ")}`,
      // Each has its own line, because a long list above is cut.
      ...inputs.map(({ path, sha256 }) => `build input ${path} with sha256 ${sha256}`),
      end,
      ...(output.length === 0 ? ["", "no output"] : output)
    ].map((line) => readable(line, hide))
  }
}

/** Settings are checked elsewhere too. This check stands alone, because a mistake here would send files. */
function isCommand({ confirmed, files, inputs, minutes, run, runner }: CheckCommand): boolean {
  return confirmed === CONFIRMED &&
    isAbsolute(runner) && resolve(runner) === runner && basename(runner) === "cfbox" &&
    run.length >= 1 && run.length <= MAX_WORDS && run.every((word) => WORD.test(word)) &&
    files.length >= 1 && files.length + (inputs?.length ?? 0) <= MAX_FILES && new Set(files).size === files.length &&
    // Brackets stay legal, because names such as [slug].tsx are real files. No name is ever expanded.
    files.every((path) => isSourcePath(path) && !/[*?]/.test(path)) && areInputs(inputs, files, run) &&
    Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES
}

/** Resolves a link once, so that an update cannot swap the program between the run and its stop. */
async function trustedRunner(runner: string, closed: readonly string[]): Promise<string> {
  const program = await realpath(runner)
  const info = await lstat(program)
  const owned = info.uid === 0 || info.uid === process.getuid?.()
  const safe = info.isFile() && owned && (info.mode & 0o022) === 0 && (info.mode & 0o111) !== 0
  const inside = closed.some((folder) => [runner, program].some((path) => path.startsWith(`${folder}/`)))
  if (!safe || inside) throw new CheckError("check_unavailable")
  return program
}

interface Collected {
  /** Size of all files together. */
  readonly bytes: number
  /** SHA-256 of what was read, by path. */
  readonly digests: ReadonlyMap<string, string>
}

/** Copies exactly the listed files and build inputs. The bytes that were checked are the bytes written. */
async function collect(tree: string, upload: string, { files, inputs = [] }: CheckCommand): Promise<Collected> {
  const approved = new Map(inputs.map(({ path, sha256 }) => [path, sha256] as const))
  const digests = new Map<string, string>()
  let bytes = 0
  for (const path of [...files, ...approved.keys()]) {
    const from = join(tree, path)
    const info = await lstat(from)
    // A link in any part of the path resolves elsewhere. macOS may report the name in another normal form.
    const plain = info.isFile() && info.nlink === 1 && (await realpath(from)).normalize("NFC") === from.normalize("NFC")
    bytes += info.size
    if (!plain || bytes > UPLOAD_BYTES) throw new CheckError("check_input_missing")
    const content = await readFile(from)
    const approval = approved.get(path)
    if (
      content.length !== info.size || PRIVATE_KEY.test(content.toString("latin1")) ||
      (approval !== undefined && !isApproved(content, approval))
    ) {
      throw new CheckError("check_input_missing")
    }
    const to = join(upload, path)
    // An approval covers bytes and not a mode, so a build input never arrives as a program.
    const mode = approval === undefined ? info.mode & 0o755 : 0o644
    await guard("check_unavailable", mkdir(dirname(to), { recursive: true, mode: 0o700 }))
    await guard("check_unavailable", writeFile(to, content, { flag: "wx", mode }))
    digests.set(path, digestOf(content))
  }
  return { bytes, digests }
}

/** Reads the copy back just before it is handed over. It must hold the collected bytes and no other file. */
async function requireCopy(upload: string, digests: ReadonlyMap<string, string>): Promise<void> {
  let found = 0
  for (const path of await readdir(upload, { recursive: true })) {
    const from = join(upload, path)
    const info = await lstat(from)
    if (info.isDirectory()) continue
    const digest = digests.get(path.normalize("NFC"))
    if (!info.isFile() || digest === undefined || digestOf(await readFile(from)) !== digest) {
      throw new CheckError("check_unavailable")
    }
    found += 1
  }
  if (found !== digests.size) throw new CheckError("check_unavailable")
}

interface Client {
  readonly program: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

interface Ended {
  readonly why: "exited" | "unstarted" | "timeout" | "cancelled"
  /** Null when a signal ended the client. */
  readonly code: number | null
  /** The last lines of standard output and of standard error. */
  readonly streams: ReadonlyArray<readonly string[]>
}

/** Process groups of clients that have not ended. A group leaves before its number can be reused. */
const live = new Set<number>()

process.on("exit", () => {
  for (const pid of live) signalGroup(pid, "SIGKILL")
})

function signalGroup(pid: number, name: NodeJS.Signals): void {
  if (!live.has(pid)) return
  try {
    process.kill(-pid, name)
  } catch {
    // The group has already ended.
  }
}

/** Starts cfbox once without a shell and waits until its whole process group has ended. */
function launch({ cwd, env, program }: Client, args: readonly string[], ms: number, signal?: AbortSignal): Promise<Ended> {
  return new Promise((done) => {
    const child = spawn(program, [...args], { cwd, env: { ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    const { pid } = child
    let why: Ended["why"] = "exited"
    let code: number | null = null
    let exited = false
    let streams: ReadonlyArray<() => string[]> = []
    const timers: Array<ReturnType<typeof setTimeout>> = []

    const settle = (): void => {
      for (const timer of timers) clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      if (pid !== undefined) {
        signalGroup(pid, "SIGKILL")
        live.delete(pid)
        child.stdout.destroy()
        child.stderr.destroy()
      }
      done({ why, code, streams: streams.map((read) => read()) })
    }
    const stop = (reason: "timeout" | "cancelled"): void => {
      if (exited || pid === undefined || why !== "exited") return
      why = reason
      signalGroup(pid, "SIGTERM")
      timers.push(setTimeout(() => signalGroup(pid, "SIGKILL"), GRACE_MS), setTimeout(settle, GRACE_MS * 2))
    }
    const cancel = (): void => stop("cancelled")

    child.on("error", () => {
      if (pid !== undefined) return
      why = "unstarted"
      settle()
    })
    // Without a process there are no streams, and the error event above reports the failure.
    if (pid === undefined) return
    live.add(pid)
    streams = [tail(child.stdout), tail(child.stderr)]
    signal?.addEventListener("abort", cancel, { once: true })
    timers.push(setTimeout(() => stop("timeout"), ms))
    child.on("exit", (status) => {
      exited = true
      code = status
      signalGroup(pid, "SIGKILL")
      live.delete(pid)
      // A process that left the group could hold the pipes open forever.
      timers.push(setTimeout(settle, GRACE_MS))
    })
    child.on("close", settle)
  })
}

const STREAM_BYTES = 128 * 1024
const STREAM_LINES = 400
const LINE_LENGTH = 500
/** Longer lines are cut before they are searched, which bounds the time that this takes. */
const SEARCHED_LENGTH = 2_000
const LEFT_OUT = "[earlier output left out]"
const WITHHELD = "[line withheld]"
const LOCAL_PATH = "[local path]"

const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu
/** Lines that may name an account or hold a secret. These patterns cannot find every one. */
const SENSITIVE = new RegExp([
  String.raw`[^\s@/]{1,64}@[^\s@/]{1,200}\.[a-z]{2,}`,
  String.raw`(?:authorization|cookie|credential|passw(?:or)?d|secret|signature|token|(?:access|api|private)[-_ ]?key|account(?:[-_ ]?(?:id|name))?)s?["']?\s*[:=]`,
  String.raw`\bbearer\s+\S{16,}`,
  String.raw`\b(?:signed|logged) in (?:as|to)\b`,
  String.raw`\b(?:sk|pk|rk)[-_][\w-]{12,}`,
  String.raw`\b(?:gh[opsur]_|github_pat_|xox[a-z]-|AKIA|eyJ)[\w-]{12,}`,
  // Signed links carry their permission in the query.
  String.raw`https?://[^\s?]*\?\S`,
  // Cloudflare account ids have this form.
  String.raw`\b[0-9a-f]{32}\b`,
  "PRIVATE KEY-----",
  String.raw`^\s*[a-z0-9+/]{60,}={0,2}\s*$`
].join("|"), "i")

/** Keeps the end of a stream, because a test run says last what failed. */
function tail(stream: Readable): () => string[] {
  let held: Buffer = Buffer.alloc(0)
  let cut = false
  stream.on("data", (chunk: Buffer) => {
    held = Buffer.concat([held, chunk])
    if (held.length <= STREAM_BYTES) return
    held = held.subarray(-STREAM_BYTES)
    cut = true
  })
  stream.on("error", () => {})
  return () => {
    const lines = new TextDecoder().decode(held).split(/\r?\n|\r/)
    // The start of this line is gone, and with it the word that could mark a secret.
    if (cut) lines.shift()
    if (lines.at(-1) === "") lines.pop()
    const shown = lines.slice(-STREAM_LINES)
    return cut || shown.length < lines.length ? [LEFT_OUT, ...shown] : shown
  }
}

function readable(line: string, hide: RegExp): string {
  const plain = line.replace(ESCAPES, "").replaceAll("\t", "  ").replace(HIDDEN, "").slice(0, SEARCHED_LENGTH)
  if (SENSITIVE.test(plain)) return WITHHELD
  const safe = plain.replace(hide, LOCAL_PATH)
  return (safe.length <= LINE_LENGTH ? safe : `${safe.slice(0, LINE_LENGTH)}…`).toWellFormed()
}

/** Matches the given folders, other private folders of a Mac and whatever follows up to a space. */
function localPaths(folders: readonly string[]): RegExp {
  const known = folders.filter((folder) => folder.length > 1).sort((a, b) => b.length - a.length)
    .map((folder) => folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  const start = [...known, "(?:/private)?/(?:Users|Volumes|var/folders)/"].join("|")
  return new RegExp(`(?:${start})[^\\s'"<>()|,;]*`, "g")
}

function requireActive(signal: AbortSignal): void {
  if (signal.aborted) throw new CheckError("cancelled")
}

/** File system errors carry private paths, so they are replaced. */
async function guard<T>(code: CheckErrorCode, work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    throw error instanceof CheckError ? error : new CheckError(code)
  }
}
