/**
 * Runs the tests of one sealed proposal on this Mac, in a disposable copy inside a process sandbox.
 *
 *   bun --no-install --no-env-file main.ts test-proposal --home PATH     one JSON line in, one JSON line out
 *
 * Only the native app starts it, after the person confirmed this one run. The host never does, and no page, model,
 * agent or plugin can ask for it. The answer is extra local evidence. It changes no task, no required check and no
 * approval. ../../protocol/PROPOSAL-TESTS.md holds the contract and the limits for people.
 *
 * What is tested
 * - The request names a repository, a task, its revision, base, candidate and tree. All of them must equal what the
 *   host's journal holds for that task now. They are compared again after the run, so a result never lands on a
 *   proposal that moved.
 * - No test begins while the host creates the branch of the same proposal. The app saves that a test started before it
 *   starts this program, and the host looks for that right before it creates a branch. See proposal-hold.ts.
 * - `GitWorkspaces.export` writes the sealed tree into an empty folder and proves that it holds exactly that tree.
 *   Nothing is read from the person's checkout, and the copy has no link to the repository.
 * - Nothing runs when the tests clearly need a package that the project lists. No such run can pass, and a test that
 *   fails beside the missing package would hold the branch. The text of the copy decides that. See proposal-packages.ts.
 *
 * What the tests can reach
 * - The sandbox starts from "deny". The tests read the copy, Bun and the system's own libraries. They write only to a
 *   scratch folder. There is no network, no other program, no second process and no system service.
 * - Without the sandbox nothing runs. The guard tries to read a closed file before any project code is loaded, and it
 *   ends the run if that works.
 * - The guard runs inside Bun before the project, so a project with its own `bunfig.toml` is refused. That file could
 *   load code before the guard.
 *
 * What counts as a pass
 * - Project code shares a process with Bun's test runner, so it can exit with 0 at any time and print what it likes.
 *   Output therefore never counts towards a pass. A pass needs all of these at once.
 *   1. Bun exited with 0. The guard turns every exit that project code asks for into another code.
 *   2. The guard proved that its hook after the last test ran. The proof needs a secret that it took out of the
 *      environment before the project was loaded.
 *   3. Bun's own JUnit report is whole, agrees with itself, and holds a passed test and no failed one.
 * - This stops early exits and forged reports. It cannot stop code that changes Bun's memory through `bun:ffi`, and a
 *   test that asserts nothing still passes.
 *
 * What counts as a failure
 * - A failed test in Bun's own report is a failure, whatever was printed and whatever the exit code is. The report does
 *   not say why a test failed, so a test that only met the sandbox counts too. The summary then names that possibility.
 * - Bun writes its report last, so a run that ends early has none. Bun marks a failed test in its error output as soon as
 *   that test ends, and there the mark is a failure too, however the run ended. A signal, an early exit, a limit or a
 *   missing report never takes it back. The project can print the same mark, and then it only holds its own branch.
 *   Without such a sign a run that ended early has no verdict. See `showsFailure`.
 * - A file that Bun could not load has no test in the report. If Bun ended by itself, its error output decides, and it
 *   gives no verdict only if every problem that Bun counted is a missing package or a blocked operation. See `obstacleOf`.
 *   If the run ended early there is no count to compare with, so nothing excuses such a file.
 * - Bun describes a missing package once. When two files load one module that lacks it, the second file only gets a
 *   heading. A file whose own error prints nothing looks exactly the same, so the output cannot tell them apart. Each
 *   such file is therefore loaded once more, alone in a new process. It is excused only if Bun then repeats, word for
 *   word, an error that it described in the whole run. Anything else leaves the proposal failed. See `silentFiles`.
 * - The app saves a failure, and that record holds the branch. "unavailable" holds nothing by itself, so anything that
 *   could hide a failure must not end there.
 */
import { Database } from "bun:sqlite"
import { execFile, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { constants, lstatSync, mkdirSync, realpathSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative } from "node:path"
import { promisify } from "node:util"
import { grantOf, workspaceIdOf } from "./app.ts"
import { EXCLUDED } from "./changes.ts"
import { isLaunch, isTask, TASK_TABLE } from "./domain.ts"
import { GitError, GitWorkspaces } from "./git.ts"
import { findGit } from "./git-program.ts"
import { PackageCheck } from "./proposal-packages.ts"
import { readSettings, SettingsError } from "./settings.ts"
import { workspaceFile } from "./store.ts"

export interface ProposalRequest {
  readonly repo: string
  readonly task: string
  readonly revision: number
  readonly base: string
  /** The digest of the candidate that the task shows. */
  readonly candidate: string
  /** The sealed Git tree of that candidate. */
  readonly tree: string
}

export interface Verdict {
  readonly status: "passed" | "failed" | "unavailable"
  /** Fixed words and counts. It never repeats output, a name or a path of the project. */
  readonly summary: string
}

export const LIMITS = {
  /** For everything from reading the task to the end of the tests. The app itself waits 120 seconds. */
  ms: 90_000,
  memoryBytes: 2 * 1024 * 1024 * 1024,
  scratchBytes: 256 * 1024 * 1024
} as const
export type Limits = { readonly [K in keyof typeof LIMITS]: number }

const REQUEST_BYTES = 4 * 1024
const COPY_FILES = 50_000
const COPY_BYTES = 512 * 1024 * 1024
const SCRATCH_ENTRIES = 20_000
const REPORT_BYTES = 16 * 1024 * 1024
/** Room for what Bun says about every file of a large project that lacks its packages. Twice as much is held for a while. */
const ERROR_BYTES = 1024 * 1024
const GIT_MS = 30_000
const WATCH_MS = 500
/** How long a stopped run may take to end before its process group is killed as well. */
const GRACE_MS = 2_000
/** No run lasts this long, so an older folder was left behind by a crash. */
const STALE_MS = 10 * 60_000

const SANDBOX = "/usr/bin/sandbox-exec"
const SHELL = "/bin/bash"
/**
 * Bun lists every folder above the one it works in. Above this one are only folders whose names every user of the
 * Mac can read, so the tests learn nothing about the person's files. The folder of each run is private.
 */
const BASE = "/private/tmp"
export const RUN_PREFIX = "smithers-proposal-test-"
/**
 * How the folder of each run of one process starts. Several copies of Studio can test at the same time, and no two
 * living processes have the same id. The hyphen at the end keeps process 12 apart from process 123. The id only tells
 * runs apart. What may be removed is decided by owner and age alone, see `removeStale`.
 */
export const runPrefix = (pid: number): string => `${RUN_PREFIX}${pid}-`
/** Bun would take these from a folder above the copy. */
const INHERITED = ["package.json", "tsconfig.json", "jsconfig.json", "node_modules"] as const
const COMMAND = ["--no-install", "--no-env-file", "--no-addons", "test"] as const
const REPORT = "report.xml"

/** Exit codes of the guard. Bun itself ends with 0 or 1. */
const EARLY = 86
const UNCONFINED = 87

const late = (ms: number): string => `The tests did not finish within ${Math.round(ms / 1_000)} seconds, so there is no result.`
const REASONS = {
  platform: "Isolated proposal tests need macOS. Nothing was run.",
  sandbox: "The macOS sandbox is not available, so nothing was run.",
  home: "The Studio folder is not private, so nothing was run.",
  settings: "Studio's settings cannot be read. Check settings.json, then test again. Nothing was run.",
  moved: "This proposal is no longer the current one. Open the task and test its latest change. Nothing was run.",
  movedSince: "The proposal changed while its tests ran, so this result does not count. Test the latest change.",
  applying: "Studio is creating the branch of this proposal or cannot tell yet whether it did. Nothing was run.",
  copy: "Git could not write an exact copy of this proposal, so nothing was run.",
  large: "This project is too large for an isolated local test. Nothing was run.",
  link: "This project contains links or special files, which an isolated local test does not support. Nothing was run.",
  excluded: "This project names software that Studio never runs on this computer. Nothing was run.",
  bunfig: "This project has its own bunfig.toml, which isolated local tests do not support yet. Nothing was run.",
  only: "A test file uses .only, so most tests would be left out. Remove it, then test again. Nothing was run.",
  none: "This proposal has no Bun test files, so nothing was tested.",
  listed: "The tests import a package that package.json lists. Studio never installs packages, so nothing was run. Use your project's own tests for this change.",
  prepare: "The isolated test run could not be prepared, so nothing was run.",
  start: "The isolated test run could not start, so nothing was tested.",
  stopped: "The test run was stopped, so there is no result.",
  memory: "The tests used more memory than an isolated run allows, so there is no result.",
  disk: "The tests wrote more data than an isolated run allows, so there is no result.",
  watch: "Studio could not watch the limits of the test run, so it stopped the run. There is no result.",
  early: "Project code ended Bun before all tests finished, so there is no result.",
  broken: "Bun stopped before all tests finished, so there is no result.",
  record: "Bun's own record of this run is missing or incomplete, so it does not count as a pass.",
  skipped: "Every test was skipped, so nothing was tested.",
  ran: "Bun found test files but ran no test, so nothing was tested.",
  packages: "The tests need packages that are not part of the proposal. Studio never installs them, so this is no verdict.",
  denied: "A test needs something that isolation blocks, such as another program or a file outside the project. This is no verdict.",
  outside: "Bun could not load or finish every test file.",
  silent: "Bun could not load or finish every test file, and it gave no clear reason for at least one of them.",
  unrecorded: "Bun counted a failed test, but its own record of this run is missing or incomplete.",
  shown: "Bun's output shows a failure, but the run ended before Bun finished its own record."
} as const
const EXACT = "Bun tested an isolated copy of this exact proposal."
/** Added to a failure. They explain it and never change it. */
const HINTS = {
  packages: "The output also names a missing package, which Studio never installs, so that may have caused a failure.",
  denied: "The output also names something that isolation blocks, so that may have caused a failure."
} as const

/** A run without a verdict. The message is one of the fixed reasons. */
class Unavailable extends Error {}

/** The request itself is not valid, so no answer can repeat it. */
export class ProposalTestError extends Error {
  override readonly name = "ProposalTestError"
  constructor() {
    super("The test request is not valid.")
  }
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const proofOf = (seal: string, step: "done" | "ready"): string => sha256(`${seal} ${step}`)
const isOwn = (uid: number): boolean => uid === process.getuid?.()

/** Reads exactly one line with exactly the six fields. Null means that it is not a request. */
export function parseRequest(text: string): ProposalRequest | null {
  if (Buffer.byteLength(text) > REQUEST_BYTES || !/^[^\r\n]+\n?$/.test(text)) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== 6) return null
  const { base, candidate, repo, revision, task, tree } = value as Record<string, unknown>
  // A launch has the same fields, so the rules of the domain judge each one.
  const launch: unknown = {
    flow: "check", run: task, requirement: task, spec: candidate, task, revision, repo, base, candidate, tree
  }
  if (!isLaunch(launch) || launch.flow !== "check" || launch.base.length !== launch.tree.length) return null
  return {
    repo: launch.repo, task: launch.task, revision: launch.revision,
    base: launch.base, candidate: launch.candidate, tree: launch.tree
  }
}

// What is tested

export interface Current {
  /** The candidate that the task shows now. */
  readonly proposal: ProposalRequest
  /** The repository of that proposal. */
  readonly project: string
  /** An approved branch of this task is not finished yet, or nobody knows how it ended. */
  readonly isApplying: boolean
}

/**
 * Reads the proposal that the host's journal shows for this task now, or null. The settings name the workspace, so a
 * permission that changed since the host started finds no journal. A given `repo` must still be in the settings.
 */
export function readCurrent(home: string, task: string, repo?: string): Current | null {
  const settings = readSettings(join(home, "settings.json"))
  const workspace = workspaceIdOf(grantOf(settings))
  const path = join(home, "workspaces", workspace, "state", workspaceFile(workspace))
  const info = lstatSync(path, { throwIfNoEntry: false })
  const projectOf = (name: string): string | undefined => settings.repositories.find(({ id }) => id === name)?.path
  if (repo !== undefined && projectOf(repo) === undefined) return null
  if (info === undefined || !info.isFile() || !isOwn(info.uid)) return null
  const db = new Database(path, { readonly: true })
  let body: string | null
  try {
    db.run("PRAGMA busy_timeout = 1000")
    body = db.query<{ body: string | null }, [string, string]>(
      "SELECT body FROM studio_row WHERE collection = ? AND name = ?"
    ).get(TASK_TABLE, task)?.body ?? null
  } finally {
    db.close()
  }
  const held: unknown = body === null ? null : JSON.parse(body)
  if (!isTask(held) || held.id !== task || !held.candidate) return null
  const project = projectOf(held.plan.repo)
  if (project === undefined) return null
  return {
    proposal: {
      repo: held.plan.repo, task, revision: held.revision,
      base: held.plan.base, candidate: held.candidate.digest, tree: held.candidate.tree
    },
    project,
    isApplying: held.runs.some(({ flow }) => flow === "apply")
  }
}

/** True when both name the same candidate of the same task. */
export function isSameProposal(a: ProposalRequest, b: ProposalRequest): boolean {
  return a.repo === b.repo && a.task === b.task && a.revision === b.revision &&
    a.base === b.base && a.candidate === b.candidate && a.tree === b.tree
}

/** Passes only if the host's journal shows exactly this proposal for its task now. */
function requireCurrent(home: string, request: ProposalRequest, reason: string): Current {
  const current = readCurrent(home, request.task, request.repo)
  if (current === null || !isSameProposal(current.proposal, request)) throw new Unavailable(reason)
  return current
}

/** True when the project names software that Studio never runs. */
export function isForbiddenProject(project: string, repo: string): boolean {
  // The name of the person's own home folder says nothing about a project in it.
  return EXCLUDED.test(relative(homedir(), project)) || EXCLUDED.test(repo)
}

const TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/
const ONLY = /\b(?:test|it|describe)(?:\.\w+)*\.only\b/

/** The same names that Bun looks for. It enters no hidden folder and no `node_modules`. */
export function isTestFile(path: string): boolean {
  const folders = path.split("/")
  const leaf = folders.pop() ?? ""
  return TEST_FILE.test(leaf) && !folders.some((name) => name.startsWith(".") || name === "node_modules")
}

/** Reads every file of the copy before any of it runs. Returns the paths of the test files. */
async function requireTestable(copy: string): Promise<readonly string[]> {
  let files = 0
  let bytes = 0
  const tests: string[] = []
  const packages = new PackageCheck()
  for (const entry of await readdir(copy, { recursive: true, withFileTypes: true })) {
    const full = join(entry.parentPath, entry.name)
    const path = relative(copy, full)
    if (EXCLUDED.test(path)) throw new Unavailable(REASONS.excluded)
    if (entry.isDirectory()) continue
    if (!entry.isFile()) throw new Unavailable(REASONS.link)
    files += 1
    bytes += (await lstat(full)).size
    if (files > COPY_FILES || bytes > COPY_BYTES) throw new Unavailable(REASONS.large)
    // Every byte becomes one character, so a file in any encoding is searched.
    const text = (await readFile(full)).toString("latin1")
    if (EXCLUDED.test(text)) throw new Unavailable(REASONS.excluded)
    // The disk ignores case, so Bun would read any spelling.
    if (path.toLowerCase() === "bunfig.toml") throw new Unavailable(REASONS.bunfig)
    packages.add(path, text)
    if (!isTestFile(path)) continue
    tests.push(path)
    if (ONLY.test(text)) throw new Unavailable(REASONS.only)
  }
  if (tests.length === 0) throw new Unavailable(REASONS.none)
  if (packages.needsPackage(tests)) throw new Unavailable(REASONS.listed)
  return tests
}

// How it is closed

/** A real file that only this user or the system can change. */
function requireProgram(path: string, reason: string): string {
  try {
    const program = realpathSync(path)
    const info = lstatSync(program)
    if (info.isFile() && (info.uid === 0 || isOwn(info.uid)) && (info.mode & 0o022) === 0 && (info.mode & 0o111) !== 0) return program
  } catch {
    // The refusal below covers a missing program too.
  }
  throw new Unavailable(reason)
}

/**
 * Later rules win over earlier ones. Apple's `system.sb` holds what every program needs to start on this version of
 * macOS. It also opens system services and preferences, so those are closed again right after it. Paths arrive as
 * parameters and never become part of this text. `parents` counts the folders above Bun, which may be looked up
 * and not listed.
 */
const profileOf = (parents: number): string => `(version 1)
(deny default)
(import "system.sb")
(deny network*)
(deny mach-lookup)
(deny mach-register)
(deny process-fork)
(deny process-exec*)
(deny signal)
(deny user-preference-read)
(deny user-preference-write)
(deny sysctl-read (sysctl-name-prefix "kern.proc"))
(deny file-write*)
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))
(allow file-read*
  (subpath "/System/Library") (subpath "/System/Cryptexes") (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/lib") (subpath "/usr/share") (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone"))
(allow file-map-executable
  (subpath "/System/Library") (subpath "/System/Cryptexes") (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/lib"))
(allow sysctl-read
  (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.cpu.") (sysctl-name-prefix "kern.os")
  (sysctl-name "kern.version") (sysctl-name "kern.argmax") (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.maxfilesperproc"))
(allow process-info* (target self))
(allow signal (target self))
(allow file-read* file-write-data (literal "/dev/null"))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read-metadata ${Array.from({ length: parents }, (_, index) => `(literal (param "PARENT_${index}"))`).join(" ")})
(allow process-exec (literal (param "BUN")))
(allow file-read* file-map-executable (literal (param "BUN")))
(allow file-read*
  (literal "/") (literal "/private") (literal "/private/tmp") (literal (param "RUN")) (literal (param "GUARD"))
  (subpath (param "COPY")) (subpath (param "SCRATCH")))
(allow file-write* (subpath (param "SCRATCH")))
(deny file-write-flags (subpath (param "SCRATCH")))
`

/**
 * Sets the limits that the sandbox lacks, starts the sandbox and waits for it. Studio holds the other end of the
 * input. When Studio stops the run, or is killed itself, that end closes and the tests are killed at once, also
 * when they block their own process. They are named by their process id, so they cannot leave by changing groups.
 */
const SUPERVISOR = `
ulimit -c 0 && ulimit -t 240 && ulimit -f 65536 && ulimit -n 2048 || exit 125
exec 3<&0
"$@" 3<&- </dev/null &
tests=$!
{ read -r gone <&3; kill -KILL "$tests"; } >/dev/null 2>&1 &
watch=$!
exec 3<&-
wait "$tests"
code=$?
kill -KILL "$watch" 2>/dev/null
exit "$code"
`

/**
 * Bun loads this before any file of the project. It keeps its own references, so later changes to shared objects do
 * not reach it, and it removes its settings from the environment.
 */
const GUARD = `import { afterAll } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"

const { STUDIO_TEST_OUTSIDE: outside, STUDIO_TEST_PROOF: proof, STUDIO_TEST_SEAL: seal } = process.env
for (const name of ["OUTSIDE", "PROOF", "SEAL"]) delete process.env["STUDIO_TEST_" + name]
const write = writeFileSync
// This one skips the listeners of the process, which could set another code.
const leave = (process.reallyExit ?? process.exit).bind(process)
const sign = (step) => createHash("sha256").update(seal + " " + step).digest("hex")
const done = sign("done")

let confined = false
try {
  readFileSync(outside)
} catch (error) {
  confined = error.code === "EPERM" || error.code === "EACCES"
}
if (!confined) leave(${UNCONFINED})

const early = () => leave(${EARLY})
for (const name of ["exit", "reallyExit", "execve"]) {
  if (name in process) Object.defineProperty(process, name, { value: early, configurable: true, enumerable: true, writable: true })
}
write(proof + "/ready", sign("ready"))
afterAll(() => write(proof + "/done", done))
`

/** What belongs to one process of Bun. No later process can read it or use its proof. */
interface Scratch {
  readonly scratch: string
  readonly proof: string
  readonly seal: string
}

interface Place extends Scratch {
  /** The private folder of this run. Only the folders and the guard below are open to the tests. */
  readonly root: string
  readonly copy: string
  readonly guard: string
  /** Exists so that the guard can prove that the sandbox closes it. */
  readonly outside: string
}

async function makeScratch(root: string, name: string): Promise<Scratch> {
  const scratch = join(root, name)
  const proof = join(scratch, "proof")
  for (const folder of [scratch, proof, join(scratch, "home"), join(scratch, "tmp")]) await mkdir(folder, { mode: 0o700 })
  return { scratch, proof, seal: randomBytes(32).toString("hex") }
}

async function makePlace(root: string): Promise<Place> {
  const place: Place = {
    root, copy: join(root, "project"), guard: join(root, "guard.mjs"), outside: join(root, "outside"),
    ...await makeScratch(root, "scratch")
  }
  await mkdir(place.copy, { mode: 0o700 })
  await writeFile(place.guard, GUARD, { flag: "wx", mode: 0o600 })
  await writeFile(place.outside, "closed\n", { flag: "wx", mode: 0o600 })
  return place
}

const execute = promisify(execFile)

/** Memory of the supervisor and its children. A child that changed its group still has the same parent. */
async function memoryOf(supervisor: number): Promise<number> {
  const { stdout } = await execute("/bin/ps", ["-axo", "ppid=,pgid=,rss="], { env: {}, maxBuffer: 8 * 1024 * 1024 })
  let total = 0
  for (const line of stdout.split("\n")) {
    const [parent, group, size] = line.trim().split(/\s+/).map(Number)
    if (parent === supervisor || group === supervisor) total += (size ?? 0) * 1024
  }
  return total
}

/** Adds up a folder while it may still change. Too many entries count as too much data. */
async function sizeOf(folder: string, most: number): Promise<number> {
  let bytes = 0
  let entries = 0
  const open = [folder]
  for (let at = open.pop(); at !== undefined && bytes <= most; at = open.pop()) {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      entries += 1
      if (entries > SCRATCH_ENTRIES) return Infinity
      const path = join(at, entry.name)
      if (entry.isDirectory()) open.push(path)
      else bytes += (await lstat(path).catch(() => null))?.size ?? 0
    }
  }
  return bytes
}

interface Ended {
  /** Null when the supervisor itself was killed. A signal to the tests arrives as a code above 128. */
  readonly code: number | null
  /** The end of Bun's error output, which the project can add to. It never makes a pass and never undoes a failed test. */
  readonly errors: string
  /** What spoke for a failure in the output before that, which was too long to keep. */
  readonly earlier: Signs
}

/** Studio had to stop the tests. What Bun wrote until then can still show a failure. */
class Halted extends Unavailable {
  constructor(reason: string, readonly ended: Ended) {
    super(reason)
  }
}

/**
 * Starts Bun once on these test files, or on all of them when none is named. It rejects with `Halted` when Studio had to
 * stop them. `why` names the reason of an aborted signal.
 */
function launch(
  bun: string, place: Place, files: readonly string[], limits: Limits, signal: AbortSignal, why: () => string
): Promise<Ended> {
  const parents: string[] = []
  for (let at = dirname(bun); at !== "/"; at = dirname(at)) parents.push(at)
  const parameters = {
    BUN: bun, RUN: place.root, GUARD: place.guard, COPY: place.copy, SCRATCH: place.scratch,
    ...Object.fromEntries(parents.map((path, index) => [`PARENT_${index}`, path]))
  }
  const args = [
    "-c", SUPERVISOR, "studio", SANDBOX, "-p", profileOf(parents.length),
    ...Object.entries(parameters).flatMap(([name, value]) => ["-D", `${name}=${value}`]),
    bun, ...COMMAND, "--preload", place.guard, "--reporter=junit", `--reporter-outfile=${join(place.proof, REPORT)}`,
    // The start makes each one a path. Without it Bun looks for the text in every path.
    ...files.map((path) => `./${path}`)
  ]
  return new Promise((done, fail) => {
    const child = spawn(SHELL, args, {
      cwd: place.copy, detached: true, stdio: ["pipe", "ignore", "pipe"],
      // This is the whole environment. CI makes Bun refuse new snapshots instead of accepting them.
      env: {
        PATH: "/usr/bin:/bin", HOME: join(place.scratch, "home"), TMPDIR: join(place.scratch, "tmp"), LANG: "en_US.UTF-8",
        CI: "true", NO_COLOR: "1", DO_NOT_TRACK: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        STUDIO_TEST_OUTSIDE: place.outside, STUDIO_TEST_PROOF: place.proof, STUDIO_TEST_SEAL: place.seal
      }
    })
    const { pid } = child
    child.on("error", () => {
      if (pid === undefined) fail(new Unavailable(REASONS.start))
    })
    if (pid === undefined) return

    let code: number | null = null
    let reason: string | null = null
    let exited = false
    let looking = false
    let held: Buffer = Buffer.alloc(0)
    let earlier = signsIn("")
    /** Keeps the end of the output. A run can end without a report, so what is dropped leaves its signs of a failure. */
    const trim = (): void => {
      if (held.length <= ERROR_BYTES) return
      const { any, marked } = signsIn(held.toString("latin1"))
      earlier = { any: earlier.any || any, marked: earlier.marked || marked }
      held = held.subarray(-ERROR_BYTES)
    }
    let forced: ReturnType<typeof setTimeout> | undefined
    const killGroup = (): void => {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        // The group has already ended.
      }
    }
    const settle = (): void => {
      clearTimeout(forced)
      clearInterval(watch)
      signal.removeEventListener("abort", abort)
      child.stderr.destroy()
      trim()
      const ended: Ended = { code, earlier, errors: held.toString("utf8") }
      if (reason === null) done(ended)
      else fail(new Halted(reason, ended))
    }
    const stop = (because: string): void => {
      if (exited || reason !== null) return
      reason = because
      child.stdin.end()
      forced = setTimeout(() => {
        killGroup()
        settle()
      }, GRACE_MS)
    }
    const abort = (): void => stop(why())
    const look = async (): Promise<void> => {
      const [memory, disk] = await Promise.all([memoryOf(pid), sizeOf(place.scratch, limits.scratchBytes)])
      if (memory > limits.memoryBytes) stop(REASONS.memory)
      else if (disk > limits.scratchBytes) stop(REASONS.disk)
    }
    const watch = setInterval(() => {
      if (looking) return
      looking = true
      void look().catch(() => stop(REASONS.watch)).finally(() => {
        looking = false
      })
    }, WATCH_MS)
    // The supervisor closes this when it ends first.
    child.stdin.on("error", () => {})
    child.stderr.on("error", () => {})
    child.stderr.on("data", (chunk: Buffer) => {
      held = Buffer.concat([held, chunk])
      // Not at every chunk, because each time all of it is searched.
      if (held.length > 2 * ERROR_BYTES) trim()
    })
    child.on("exit", (status) => {
      exited = true
      code = status
      killGroup()
      clearTimeout(forced)
      forced = setTimeout(settle, GRACE_MS)
    })
    child.on("close", settle)
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
  })
}

// What it proves

export interface Tally {
  readonly passed: number
  readonly failed: number
  readonly skipped: number
}

const ATTRIBUTES = String.raw`((?:\s+[\w:-]+="[^"<]*")*)\s*`
const REPORT_START = new RegExp(String.raw`^\s*<\?xml[^>]*\?>\s*<testsuites${ATTRIBUTES}>`)
const TEST_CASE = new RegExp(String.raw`<testcase${ATTRIBUTES}(/?)>`, "g")

/** Counts the cases of Bun's JUnit report. Null when it was cut short or its totals do not match its cases. */
export function readReport(text: string): Tally | null {
  const start = REPORT_START.exec(text)
  if (start === null || !/<\/testsuites>\s*$/.test(text)) return null
  const total = (name: string): number => Number(new RegExp(String.raw`\s${name}="(\d+)"`).exec(start[1] ?? "")?.[1] ?? NaN)
  const cases = [...text.matchAll(TEST_CASE)]
  // Only a passed case has nothing inside. A skipped and a failed one say so there.
  const passed = cases.filter(([, , closed]) => closed === "/").length
  const skipped = text.split("<skipped").length - 1
  const failed = cases.length - passed - skipped
  return failed >= 0 && total("tests") === cases.length && total("failures") === failed ? { passed, failed, skipped } : null
}

export interface Evidence extends Ended {
  /** The guard was loaded, and the sandbox was closed around it. */
  readonly ready: boolean
  /** The guard's hook after the last test ran. */
  readonly done: boolean
  /** Null when the report is not whole, and also when there is none. */
  readonly report: Tally | null
  /** Something is in the place of the report. Bun can end without one when no test ran. */
  readonly reported: boolean
}

/** Any trace of the two causes, wherever it was printed. That is enough for a hint and for nothing else. */
const TRACES = { packages: /Cannot find (?:package|module) ["'][^"'./]/, denied: /\bEPERM\b|operation not permitted/i } as const

// These stop at the end of a line. `\s` would cross lines and take very long on output full of empty ones.
/** A name that starts like a package. A missing file of the project starts with a dot or a slash. */
const MISSING_PACKAGE = /^[ \t]*(?:\w+: )?Cannot find (?:package|module) ["'][^"'./]/m
/** The first line of an error. An assertion that only mentions the code starts with other words. */
const BLOCKED = /^[ \t]*(?:\w+: )?EPERM: operation not permitted/m
/** Bun's own totals at the end. An error here is a problem outside the tests, such as a file that it cannot parse. */
const LOAD_ERRORS = /^[ \t]*([1-9]\d*) errors?[ \t]*$/gm
const FAILED_TESTS = /^[ \t]*[1-9]\d* fail[ \t]*$/m
/** Bun puts this line before each problem that it counts there, and a line of dashes around the problem. */
const PROBLEM = /^# Unhandled error between tests[ \t]*$/m
const DASHES = /^-{10,}[ \t]*$/m
/**
 * Bun writes this mark when a failed test ends, long before its totals and its report. A test or a hook may have left an
 * unfinished line in front of it. A test with another result can have the same text in its name, and that is no mark.
 */
const FAILED_MARK = /^(?!\((?:pass|skip|todo)\) ).*\(fail\) /m
/** How a failed assertion of Bun or Node starts. It stands there without the mark if the run ended between the two. */
const FAILED_ASSERTION = /^[ \t]*(?:(?:error: )?expect\(received\)|AssertionError: )/m

/** What speaks for a failure in Bun's error output. The project can print all of it, so it may hold and never excuse. */
export interface Signs {
  /** Bun's mark of a failed test. */
  readonly marked: boolean
  /** That mark, a failed assertion, a total with a failure, or a file that did not load for whatever reason. */
  readonly any: boolean
}

export function signsIn(errors: string): Signs {
  const marked = FAILED_MARK.test(errors)
  return { marked, any: marked || [FAILED_ASSERTION, FAILED_TESTS, PROBLEM].some((sign) => sign.test(errors)) }
}

const unavailable = (summary: string): Verdict => ({ status: "unavailable", summary })
const counts = ({ failed, passed, skipped }: Tally): string =>
  `${passed} passed, ${failed} failed${skipped === 0 ? "" : `, ${skipped} skipped`}.`

/** How many problems outside the tests Bun counted. Its totals come after everything that the tests print. */
const problemsIn = (errors: string): number => Number([...errors.matchAll(LOAD_ERRORS)].at(-1)?.[1] ?? 0)

/** Bun ended by itself and says that something went wrong. After any other end its totals may be missing. */
const isOwnFailure = (code: number | null): boolean => code !== null && code !== 0 && code !== EARLY && code <= 128

/**
 * Bun's error output speaks for a failure that its report does not hold. The report is the last thing that Bun writes, so
 * a run that ended early has none, and one that stands there may come from the project.
 */
function showsFailure({ code, done, earlier, errors, report }: Evidence): boolean {
  // This record is complete, and it alone decides. The project can print every sign in a test that passes.
  if (code === 0 && done && report !== null) return false
  const { any, marked } = signsIn(errors)
  if (earlier.marked || marked) return true
  // Here the report says that no test failed, or `judge` compares what Bun counted with what it described.
  if (isOwnFailure(code) && (report !== null || problemsIn(errors) > 0)) return false
  return earlier.any || any
}

/**
 * What Bun wrote about each problem that it counted outside the tests, in order. Empty text means that it counted one
 * and described nothing. Every problem must be there. Text that the project prints elsewhere is none, and one more
 * heading or a part that was cut off no longer matches the count. Null means that nothing can excuse this run.
 */
function descriptionsOf({ code, earlier, errors, ready, report, reported }: Evidence): readonly string[] | null {
  if (!ready || !isOwnFailure(code)) return null
  // A failed test is not excused by what went wrong beside it.
  if (earlier.marked || FAILED_MARK.test(errors)) return null
  // A report that cannot be read could hold a failed test.
  if (report === null ? reported : report.failed > 0) return null
  const problems = errors.split(PROBLEM).slice(1).map((text) => text.split(DASHES))
  // A description stands between two lines of dashes. Without the second one it is not known to be whole.
  const isWhole = problems.length > 0 && problems.length === problemsIn(errors) && problems.every((parts) => parts.length > 2)
  return isWhole ? problems.map((parts) => (parts[1] ?? "").trim()) : null
}

/** The described problems, if each one is a missing package or a blocked operation. One other problem leaves none. */
function excusesOf(evidence: Evidence): readonly string[] {
  const described = descriptionsOf(evidence)?.filter((text) => text !== "") ?? []
  return described.every((text) => MISSING_PACKAGE.test(text) || BLOCKED.test(text)) ? described : []
}

/**
 * The test files that Bun could not load without saying why, if nothing else speaks for a failure. Bun leaves out an
 * error that it has described before, and a real error can print nothing as well. Only a process that loads the file
 * alone can tell.
 *
 * Bun writes the path of a file on a line of its own before the first problem of that file. The project can print such
 * a line too, so a path that stands there twice names nothing. Then no file is returned and the proposal has failed.
 */
export function silentFiles(first: Evidence, tests: readonly string[]): readonly string[] {
  const descriptions = descriptionsOf(first)
  if (descriptions === null || excusesOf(first).length === 0) return []
  const names = new Set(tests.map((path) => `${path}:`))
  // The part with the same index ends right before the heading of that problem.
  const named = first.errors.split(PROBLEM).map((part) => part.split("\n").filter((line) => names.has(line)))
  const all = named.flat()
  const silent = descriptions.flatMap((text, index) => (text === "" ? [named[index]?.at(-1) ?? ""] : []))
  const isClear = silent.every((name) => name !== "" && all.indexOf(name) === all.lastIndexOf(name))
  return isClear ? silent.map((name) => name.slice(0, -1)) : []
}

/**
 * Loaded alone, this file met only problems that the whole run had described, word for word, and that excuse it. It must
 * have met at least one. A run that describes no problem, or leaves one of them blank, repeats nothing.
 */
function repeats(first: Evidence, file: Evidence): boolean {
  const excuses = excusesOf(first)
  const described = descriptionsOf(file) ?? []
  return described.length > 0 && described.every((text) => text.trim() !== "" && excuses.includes(text))
}

/**
 * Names what kept Bun from loading test files, if that is all that went wrong. `alone` holds one run for each problem
 * that Bun did not describe. Null means that a failure is possible.
 */
function obstacleOf(first: Evidence, alone: readonly Evidence[]): string | null {
  const excuses = excusesOf(first)
  const silent = (descriptionsOf(first)?.length ?? 0) - excuses.length
  if (excuses.length === 0 || silent !== alone.length || !alone.every((file) => repeats(first, file))) return null
  return excuses.some((text) => MISSING_PACKAGE.test(text)) ? REASONS.packages : REASONS.denied
}

/** A failure holds the branch. The hint only tells the person where else to look. */
function failure(summary: string, errors: string): Verdict {
  const hint = TRACES.packages.test(errors) ? HINTS.packages : TRACES.denied.test(errors) ? HINTS.denied : null
  return { status: "failed", summary: hint === null ? summary : `${summary} ${hint}` }
}

/**
 * A failed test comes first, in the report and then in Bun's error output. How the run ended is asked only after that.
 * Everything that is not a complete pass or a clear failure is "unavailable".
 * `alone` holds what happened to each of the `silentFiles` in a process of its own. It can only excuse such a file. It
 * never makes a pass, and its counts are not told.
 */
export function judge(first: Evidence, alone: readonly Evidence[] = []): Verdict {
  const { code, done, errors, ready, report } = first
  if (!ready) return unavailable(REASONS.start)
  const told = report === null ? "" : `${counts(report)} `
  // Bun gives every failed test the same mark. Nothing that it or the project printed proves that none was genuine.
  if (report !== null && report.failed > 0) return failure(`${told}${EXACT}`, errors)
  // The counts are not told here, because they lack this failure.
  if (showsFailure(first)) return failure(FAILED_TESTS.test(errors) ? REASONS.unrecorded : REASONS.shown, errors)
  if (code === EARLY) return unavailable(REASONS.early)
  if (code === null || code > 128) return unavailable(REASONS.broken)
  if (code !== 0) {
    const obstacle = obstacleOf(first, alone)
    if (obstacle !== null) return unavailable(`${told}${obstacle}`)
    const isSilent = descriptionsOf(first)?.includes("") ?? false
    if (problemsIn(errors) > 0) return failure(`${told}${isSilent ? REASONS.silent : REASONS.outside}`, errors)
    return unavailable(REASONS.broken)
  }
  if (!done || report === null) return unavailable(REASONS.record)
  if (report.passed === 0) return unavailable(report.skipped > 0 ? REASONS.skipped : REASONS.ran)
  return { status: "passed", summary: `${told}${EXACT}` }
}

/** Reads what the tests could have replaced. A link, a pipe or a file that is too large counts as missing. */
async function readProof(path: string, most: number): Promise<string | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      return info.isFile() && info.nlink === 1 && info.size <= most ? (await file.readFile()).toString("utf8") : null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}

async function collect({ proof, seal }: Place, ended: Ended): Promise<Evidence> {
  const holds = async (step: "done" | "ready"): Promise<boolean> => (await readProof(join(proof, step), 64)) === proofOf(seal, step)
  const path = join(proof, REPORT)
  const report = await readProof(path, REPORT_BYTES)
  // Only a missing file means that there is no report. One that cannot be looked at counts as there.
  const reported = await lstat(path).then(() => true, (error: { readonly code?: unknown }) => error.code !== "ENOENT")
  return {
    ...ended, ready: await holds("ready"), done: await holds("done"), report: report === null ? null : readReport(report), reported
  }
}

// The whole run

/** Opens folders that the tests closed for themselves. Only real folders are entered. */
async function reopen(folder: string): Promise<void> {
  await chmod(folder, 0o700)
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) await reopen(join(folder, entry.name))
  }
}

/** A leftover stays private and is removed by a later run, so it does not change the outcome. */
async function remove(folder: string): Promise<void> {
  const erase = (): Promise<void> => rm(folder, { recursive: true, force: true, maxRetries: 3 })
  await erase().catch(async () => {
    await reopen(folder)
    await erase()
  }).catch(() => {})
}

async function removeStale(): Promise<void> {
  for (const name of await readdir(BASE)) {
    if (!name.startsWith(RUN_PREFIX)) continue
    const info = await lstat(join(BASE, name)).catch(() => null)
    if (info?.isDirectory() === true && isOwn(info.uid) && Date.now() - info.mtimeMs > STALE_MS) await remove(join(BASE, name))
  }
}

export function requirePrivate(folder: string): string {
  const info = lstatSync(folder)
  if (!info.isDirectory() || !isOwn(info.uid) || (info.mode & 0o077) !== 0) throw new Unavailable(REASONS.home)
  return folder
}

/** Nothing above the copy may take part in the run, because it is not part of the proposal. */
function requireAlone(): void {
  for (const folder of ["/", "/private", BASE]) {
    for (const name of INHERITED) {
      const path = join(folder, name)
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue
      throw new Unavailable(`Bun would also use ${path}, which is not part of this proposal. Move it, then test again. Nothing was run.`)
    }
  }
}

/** Git cannot be interrupted here. It gets its own time limit and only ever writes to the private copy. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal, why: () => string): Promise<T> {
  return new Promise((done, fail) => {
    const abort = (): void => fail(new Unavailable(why()))
    if (signal.aborted) abort()
    signal.addEventListener("abort", abort, { once: true })
    work.then(done, fail).finally(() => signal.removeEventListener("abort", abort))
  })
}

/**
 * Loads each of these files in a process of its own, where Bun has described nothing yet. The time limit covers all of
 * them. A file that explains nothing ends this, and so does one that used up a limit. The answers are then too few or
 * do not fit, so `judge` keeps the failure. Only a person who stops the run gets no result.
 */
async function loadAlone(
  first: Evidence, files: readonly string[], place: Place,
  observe: (place: Place, files: readonly string[]) => Promise<Evidence>, isStopped: () => boolean
): Promise<readonly Evidence[]> {
  const alone: Evidence[] = []
  try {
    for (const path of files) {
      const own: Place = { ...place, ...await makeScratch(place.root, `scratch-${alone.length + 1}`) }
      const file = await observe(own, [path])
      alone.push(file)
      if (!repeats(first, file)) break
      await remove(own.scratch)
    }
  } catch (error) {
    if (isStopped()) throw error
  }
  return alone
}

/**
 * A limit ends the run before Bun writes its report, like a crash does. A failure that Bun had shown by then counts.
 * Without one the limit stays the reason, and a person who stops the run gets no result.
 */
async function judgeHalted(place: Place, error: unknown, isStopped: boolean): Promise<Verdict> {
  if (!(error instanceof Halted) || isStopped) throw error
  const verdict = judge(await collect(place, error.ended))
  if (verdict.status !== "failed") throw error
  return verdict
}

async function run(home: string, request: ProposalRequest, limits: Limits, signal: AbortSignal, why: () => string): Promise<Verdict> {
  if (process.platform !== "darwin") throw new Unavailable(REASONS.platform)
  const folder = requirePrivate(realpathSync(home))
  const { isApplying, project } = requireCurrent(folder, request, REASONS.moved)
  // An approval after this line finds the record that the app saved, so this is asked once and not after the run.
  if (isApplying) throw new Unavailable(REASONS.applying)
  if (isForbiddenProject(project, request.repo)) throw new Unavailable(REASONS.excluded)
  requireProgram(SANDBOX, REASONS.sandbox)
  const bun = requireProgram(process.execPath, REASONS.start)
  requireAlone()
  await removeStale()

  const state = join(folder, "proposal-tests")
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const git = await GitWorkspaces.open({ git: await findGit(), stateDir: requirePrivate(state), limits: { commandMs: GIT_MS } })
  const root = await mkdtemp(join(BASE, runPrefix(process.pid)))
  try {
    const place = await makePlace(root)
    await unlessAborted(git.export(project, request.tree, place.copy), signal, why)
    const tests = await unlessAborted(requireTestable(place.copy), signal, why)
    const observe = async (at: Place, files: readonly string[]): Promise<Evidence> => {
      const ended = await launch(bun, at, files, limits, signal, why)
      // For the developer at a terminal. The app passes no such variable and the answer never holds this text.
      if (process.env.STUDIO_DEBUG === "1") process.stderr.write(`exit ${ended.code}\n${ended.errors}\n`)
      return collect(at, ended)
    }
    const isStopped = (): boolean => signal.aborted && why() === REASONS.stopped
    const verdict = await observe(place, []).then(
      async (first) => judge(first, await loadAlone(first, silentFiles(first, tests), place, observe, isStopped)),
      (error: unknown) => judgeHalted(place, error, isStopped())
    )
    if (verdict.status !== "unavailable") requireCurrent(folder, request, REASONS.movedSince)
    return verdict
  } finally {
    await remove(root)
  }
}

/** Tests one proposal. It always answers, and anything that went wrong is "unavailable" and never a pass. */
export async function testProposal(
  home: string, request: ProposalRequest, signal: AbortSignal, changes: Partial<Limits> = {}
): Promise<Verdict> {
  const limits: Limits = { ...LIMITS, ...changes }
  const stopper = new AbortController()
  let isLate = false
  const timer = setTimeout(() => {
    isLate = true
    stopper.abort()
  }, limits.ms)
  const cancel = (): void => stopper.abort()
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    return await run(home, request, limits, stopper.signal, () => (isLate ? late(limits.ms) : REASONS.stopped))
  } catch (error) {
    if (error instanceof Unavailable) return unavailable(error.message)
    if (process.env.STUDIO_DEBUG === "1") console.error(error)
    if (error instanceof SettingsError) return unavailable(REASONS.settings)
    return unavailable(error instanceof GitError ? REASONS.copy : REASONS.prepare)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", cancel)
  }
}

async function readRequest(): Promise<ProposalRequest> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const bytes = chunk as Uint8Array
    size += bytes.length
    if (size > REQUEST_BYTES) throw new ProposalTestError()
    chunks.push(bytes)
  }
  const request = parseRequest(Buffer.concat(chunks).toString("utf8"))
  if (request === null) throw new ProposalTestError()
  return request
}

/** `main.ts test-proposal`: one request on standard input, one answer on standard output. */
export async function serveProposalTest(home: string): Promise<void> {
  const stopper = new AbortController()
  const cancel = (): void => {
    stopper.abort()
    // A caller that never closes the input must not keep this process alive.
    process.stdin.destroy()
  }
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, cancel)
  const request = await readRequest()
  const { status, summary } = await testProposal(home, request, stopper.signal)
  const answer = `${JSON.stringify({ ...request, status, summary })}\n`
  // The answer must reach the app before the process exits.
  await new Promise<void>((done) => process.stdout.write(answer, () => done()))
}
