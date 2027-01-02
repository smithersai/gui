/**
 * A manual check of one live Studio proposal in the user's own scratch sandbox on Smithers Cloud.
 *
 *   bun --no-env-file --no-install src/cloud-check.ts \
 *     HOME TASK REVISION SANDBOX ATTEMPT [--flow] FILE [FILE...] [--send SHA256]
 *   bun --no-env-file --no-install src/cloud-check.ts HOME --status SHA256
 *
 * - Without --send it only prints what would be sent, and the confirmation of exactly that.
 * - With --send it derives everything again, and sends only if the confirmation still matches.
 * - One confirmation is one launch with its own ledger and engine in HOME/cloud-checks. While that
 *   ledger is intact, the same confirmation does not send again.
 * - Changed bytes or a new ATTEMPT give a new confirmation, which can send. A new ATTEMPT can run
 *   the same bytes again.
 * - With --flow the sandbox runs the tests as one action of its own Smithers Flow. A second process there opens the
 *   same ledger and must return the same exit code without running the tests again. That ledger is deleted before
 *   the command ends, so only the ledger in HOME/cloud-checks lasts. The confirmation covers the flow, so a
 *   confirmation from a preview without --flow does not send one.
 * - With --status it only reads the saved result of an earlier confirmation. It sends and creates
 *   nothing, and it does not look at the current proposal.
 * - The result is independent evidence. It never reaches the Studio workspace, its checks or a branch.
 *   Only `voice-share-cloud` lets ChatGPT read its exit code, and only for exactly the change that was sent.
 *
 * Exit codes: 0 for a preview or a command that exited with 0, 1 for another exit code, 2 otherwise.
 */
import { Database, constants } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import {
  CLOUD_ORIGIN, TEST_ARGUMENTS, TEST_TIMEOUT, execute, prepare, readyToSend, type Outcome
} from "./cloud-exec.ts"
import { CLOUD_FLOW } from "./cloud-flow.ts"
import { MovedError, requireHome, snapshot, stillCurrent } from "./cloud-snapshot.ts"
import { isReport, type TaskRow } from "./domain.ts"
import { openFlows, type Enact, type FlowResult, type TerminalReport } from "./flows.ts"
import { digestInput, Operations } from "./operations.ts"
import { MINIMUM_SQLITE } from "./store.ts"

type Check = Extract<Parameters<Enact>[0], { flow: "check" }>
/** The part of a launch that its report repeats. */
type Launched = Pick<Check, "candidate" | "run" | "task">

interface Selection {
  readonly home: string
  readonly task: string
  readonly revision: number
  readonly sandbox: string
  readonly attempt: number
  /** Runs the tests inside a Smithers Flow in the sandbox, and not directly. */
  readonly flow: boolean
  readonly files: readonly string[]
  readonly confirm: string | undefined
}

interface Answer {
  exit: number
  result: Record<string, unknown>
}

const TEST = `bun ${TEST_ARGUMENTS}`
const TIME_LIMIT = 10 * 60_000
const UNKNOWN: Outcome = { status: "unknown" }
/** A higher exit code can come from a time limit, the shell or a signal, so a saved one is no evidence. */
const MAX_EXIT = 123
const WARNING = "Sending copies these files into an existing scratch sandbox. Use a dedicated, trusted and " +
  "empty one. Studio does not verify this. Code there can use the network. The only result is the exit " +
  "status of the test command. It is not a Studio approval and not a count of project tests."

/** The Smithers release in the sandbox image that the remote flow is written for. */
const FLOW_ENGINE = "1.0.0-rc.31"
/** Follows `WARNING` in a manifest with a flow. */
const FLOW_WARNING = "With --flow the sandbox runs the test command as one action of a Smithers Flow with its " +
  "own ledger. The remote run verifies replay by opening that ledger twice. The second process must return " +
  "the same exit status without running the tests again, or the result is unknown. The ledger is deleted with " +
  "the files, and no remote state is kept after the command ends. This does not host Studio or an agent there."

const LOST_REPLY = " If an earlier reply was lost, use HOME --status with its confirmation."

/** For --status, which never describes the current proposal. */
const HISTORICAL = {
  saved: "This is only the saved result of an earlier submission. The current proposal was not checked. " +
    "It is not a Studio check or an approval. Look in the sandbox before a new attempt.",
  unknown: "No usable result is saved for this confirmation. The command may still have run. The current " +
    "proposal was not checked. Look in the sandbox before you send again."
} as const

const GUIDANCE = {
  invalid: "The arguments must be HOME TASK REVISION SANDBOX ATTEMPT [--flow] FILE [FILE...] [--send SHA256] " +
    "or HOME --status SHA256",
  sqlite_unsupported: "SQLite is older than the minimum version or could not be checked. This call sent " +
    "nothing. Run this command with the SQLite from the Studio app bundle.",
  refused: "The proposal, files or sandbox name could not be used. This call sent nothing." + LOST_REPLY,
  preview: "Nothing was sent. Sending uploads the files and uses compute in the sandbox. Studio does not " +
    "reserve the sandbox. Read the manifest, then repeat this call with --send and the confirmation.",
  mismatch: "The confirmation is not for this exact manifest. This call sent nothing. Preview again.",
  signed_out: "SMITHERS_TOKEN is not set. This call sent nothing." + LOST_REPLY,
  not_ready: "SMITHERS_TOKEN has an unusable format, or the environment overrides TLS, sets a proxy or " +
    "turns on verbose fetch. Correct that first. This call sent nothing." + LOST_REPLY,
  moved: "The proposal was not current or was being applied, so no result applies to it. An attempt may " +
    "still have run. Look in the sandbox before you preview the current revision with a new attempt." + LOST_REPLY,
  unavailable: "The sandbox could not be used and the command was not sent. Preview with a new attempt to try again.",
  unknown: "The command may have run. The same confirmation does not send it again while its ledger is intact. " +
    "A new attempt can run the same files again, so look in the sandbox first.",
  exited: "This is only the exit status of the test command in the sandbox. It is not a Studio check, " +
    "an approval or a count of tests."
} as const

const reply = (exit: number, status: keyof typeof GUIDANCE, more: Record<string, unknown> = {}): Answer =>
  ({ exit, result: { status, ...more, guidance: GUIDANCE[status] } })

const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex")

const isDigest = (text: string | undefined): text is string => text !== undefined && /^[0-9a-f]{64}$/.test(text)

/** An exact positive decimal, or 0. */
const positive = (text = ""): number =>
  /^[1-9][0-9]*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : 0

function parse(args: readonly string[]): Selection | null {
  const sending = args.at(-2) === "--send"
  const [home, task, revisionText, sandbox, attemptText, ...rest] = sending ? args.slice(0, -2) : args
  const confirm = sending ? args.at(-1) : undefined
  // --flow has one place, right after ATTEMPT. A second one counts as a file and is refused below.
  const flow = rest[0] === "--flow"
  const files = flow ? rest.slice(1) : rest
  const revision = positive(revisionText)
  const attempt = positive(attemptText)
  if (!home || !task || !sandbox || revision === 0 || attempt === 0 || files.length === 0) return null
  if ([home, task, sandbox].includes("--flow")) return null
  // A leading dash is refused, so a misplaced option is never taken for a file.
  if (new Set(files).size !== files.length || files.some((file) => file === "" || file.startsWith("-"))) return null
  if (confirm !== undefined && !isDigest(confirm)) return null
  return { home, task, revision, sandbox, attempt, flow, files: files.sort(), confirm }
}

/** The one launch of a confirmation. The ledger keeps its digest, so a saved result can be held to every field. */
const launchOf = (
  confirmation: string,
  sealed: Pick<Check, "base" | "candidate" | "repo" | "revision" | "task" | "tree">
): Check => ({ flow: "check", run: confirmation, ...sealed, requirement: "cloud-bun", spec: confirmation })

/** Derives the command, its manifest and the launch from the sealed candidate. It uses no network. */
async function derive(selection: Selection) {
  const { attempt, flow, sandbox } = selection
  const home = realpathSync(selection.home)
  const { files, proposal } = await snapshot(home, selection.task, selection.revision, selection.files)
  const { task, repo, revision, base, candidate, tree } = proposal
  if (task !== selection.task || revision !== selection.revision) throw new Error("wrong_proposal")
  const sealed = { task, repo, revision, base, candidate, tree }
  const digests = files.map(({ content, path }) => ({ path, bytes: content.byteLength, sha256: sha256(content) }))
  // Ties the remote flow to exactly this proposal, sandbox, attempt and these files.
  const run = flow
    ? sha256(JSON.stringify({ flow: CLOUD_FLOW, proposal: sealed, sandbox, attempt, files: digests }))
    : undefined
  const command = prepare(sandbox, files, run)
  const manifest = {
    version: 1,
    origin: CLOUD_ORIGIN,
    // A moved or copied home has another path, so an earlier confirmation does not match there.
    homeSha256: sha256(home),
    sandbox,
    attempt,
    proposal: sealed,
    files: digests,
    test: TEST,
    timeout: TEST_TIMEOUT,
    commandSha256: sha256(command),
    // Without --flow the manifest has no such key, so its text and its confirmation stay as they always were.
    ...(run === undefined ? {} : { flow: { name: CLOUD_FLOW, run, engine: FLOW_ENGINE, replay: true } }),
    warning: run === undefined ? WARNING : `${WARNING} ${FLOW_WARNING}`
  }
  const confirmation = sha256(JSON.stringify(manifest))
  const launch = launchOf(confirmation, sealed)
  const current = (): boolean => {
    try {
      return stillCurrent(home, proposal)
    } catch {
      return false
    }
  }
  return { command, confirmation, current, home, launch, manifest }
}

/** The private record of an outcome. It holds only names, codes and hashes. */
function toReport(launch: Launched, outcome: Outcome): TerminalReport {
  const { candidate, run, task } = launch
  const code = outcome.status === "exited" ? `exit_${outcome.code}` : outcome.status
  if (code === "exit_0") {
    const log = sha256(JSON.stringify({ confirmation: run, status: "exited", code: 0 }))
    return { t: "proved", task, run, candidate, verdict: "consistent", log }
  }
  const ended = /^(?:moved|unavailable|exit_[1-9][0-9]{0,2})$/.test(code)
  return { t: "settled", task, run, outcome: ended ? "ended" : "unknown", code: ended ? code : "unknown" }
}

/** Reads an answer back. A report counts only if this launch would have written exactly the same one. */
function toOutcome(launch: Launched, answer: FlowResult | undefined): Outcome {
  if (answer?.kind === "withheld" && answer.reason === "withdrawn") return { status: "moved" }
  if (answer?.kind !== "reported") return UNKNOWN
  const { report } = answer
  const code = report.t === "proved" ? "exit_0" : report.t === "settled" ? report.code : "unknown"
  const exit = /^exit_([0-9]+)$/.exec(code)?.[1]
  const outcome: Outcome = exit !== undefined
    ? { status: "exited", code: Number(exit) }
    : code === "moved" || code === "unavailable" ? { status: code } : UNKNOWN
  return isDeepStrictEqual(report, toReport(launch, outcome)) ? outcome : UNKNOWN
}

function create(make: () => void): void {
  try {
    make()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
}

function guard(path: string, kind: "directory" | "file"): void {
  const found = lstatSync(path)
  const right = kind === "directory" ? found.isDirectory() : found.isFile() && found.nlink === 1
  if (!right || found.uid !== process.getuid?.() || (found.mode & 0o077) !== 0) throw new Error("unsafe_record")
}

/** Checks a database and its side files without opening them. Returns the endings of the side files that exist. */
function guardDatabase(path: string): string[] {
  guard(path, "file")
  const sides = ["-wal", "-shm", "-journal"].filter((side) => lstatSync(path + side, { throwIfNoEntry: false }))
  for (const side of sides) guard(path + side, "file")
  return sides
}

/** Never opens an existing file directly, because closing it again would drop SQLite's locks on it. */
function openPrivate(path: string): Database {
  create(() => closeSync(openSync(path, "wx", 0o600)))
  guardDatabase(path)
  return new Database(path, { readwrite: true, strict: true })
}

/**
 * Opens an existing database only to read it. SQLite creates a missing log and index even for a reader, so a
 * database without them is read as immutable. An existing index stays as it is. Any other set of side files is
 * refused.
 */
function openSaved(path: string): Database {
  const sides = guardDatabase(path).join("")
  if (sides !== "" && sides !== "-wal-shm") throw new Error("unsafe_record")
  const option = sides === "" ? "immutable=1" : "readonly_shm=1"
  const flags = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI
  return new Database(`${pathToFileURL(path).href}?${option}`, flags)
}

/** Offers the launch to its own engine. A rejection does not tell whether an earlier call sent it. */
async function dispatch(
  home: string,
  launch: Check,
  current: () => boolean,
  enter: (signal: AbortSignal) => Promise<Outcome>
): Promise<FlowResult> {
  const root = join(home, "cloud-checks")
  const directory = join(root, launch.run)
  // The engine would follow a link, so its two directories are checked first. Empty ones still count as unused.
  for (const path of [root, directory, join(directory, "flow-state"), join(directory, "flow-workspace")]) {
    create(() => mkdirSync(path, { mode: 0o700 }))
    guard(path, "directory")
  }
  const lock = openPrivate(join(directory, "lock.db"))
  try {
    // Only one process at a time may use this engine. The lock ends with the process, even in a crash.
    lock.run("BEGIN EXCLUSIVE")
    const db = openPrivate(join(directory, "ledger.db"))
    try {
      db.run("PRAGMA journal_mode = WAL")
      db.run("PRAGMA synchronous = FULL")
      new Operations(db).install()
      const exact = (offered: unknown): boolean => isDeepStrictEqual(offered, launch)
      const flows = await openFlows({
        directory,
        db,
        incarnation: randomUUID(),
        isCurrent: (offered) => exact(offered) && current(),
        enact: async (entered, signal) =>
          toReport(launch, exact(entered) ? await enter(signal) : { status: "moved" })
      })
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), TIME_LIMIT)
      try {
        return await flows.run(launch, abort.signal)
      } finally {
        clearTimeout(timer)
        await flows.close()
      }
    } finally {
      db.close()
    }
  } finally {
    lock.close()
  }
}

/** Studio refuses an older SQLite, because its WAL mode is not safe. A failed check counts as too old. */
function sqliteSupported(): boolean {
  try {
    const db = new Database(":memory:")
    try {
      const found = db.query<{ version: string }, []>("SELECT sqlite_version() AS version").get()
      return found !== null && Bun.semver.order(found.version, MINIMUM_SQLITE) >= 0
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

/**
 * Reads the outcome of an earlier launch. Only a report that such a launch could have saved counts. With `expected`,
 * the ledger must also hold exactly that launch.
 */
function readSaved(home: string, run: string, expected?: Check): Outcome {
  const root = join(requireHome(home), "cloud-checks")
  const directory = join(root, run)
  guard(root, "directory")
  guard(directory, "directory")
  const db = openSaved(join(directory, "ledger.db"))
  try {
    const operation = new Operations(db).get(run)
    if (operation === null || operation.id !== run || operation.effect !== `check/${run}`) return UNKNOWN
    if (expected !== undefined) {
      if (operation.task !== expected.task || operation.revision !== expected.revision) return UNKNOWN
      if (operation.inputDigest !== digestInput(expected)) return UNKNOWN
    }
    if (operation.settledAt === null) return UNKNOWN
    const saved = db.query<{ report: string; receipt: string }, [string]>(
      "SELECT report, receipt FROM studio_flow_report WHERE run = ?"
    ).get(run)
    if (saved === null || saved.receipt !== operation.receipt) return UNKNOWN
    if (saved.receipt !== `report:${sha256(saved.report)}`) return UNKNOWN
    const report: unknown = JSON.parse(saved.report)
    if (!isReport(report) || (report.t !== "proved" && report.t !== "settled")) return UNKNOWN
    if (operation.state !== (report.t === "proved" ? "succeeded" : "failed")) return UNKNOWN
    // The ledger keeps only a digest of the launch, so without `expected` the candidate comes from the report itself.
    const launch: Launched = expected ??
      { task: operation.task, run, candidate: report.t === "proved" ? report.candidate : "" }
    const outcome = toOutcome(launch, { kind: "reported", report, receipt: saved.receipt })
    return outcome.status === "exited" && outcome.code > MAX_EXIT ? UNKNOWN : outcome
  } finally {
    db.close()
  }
}

/**
 * The exit code that an earlier confirmation saved for exactly the sealed change of this row, or null. It only reads the
 * private ledger of that confirmation. It needs no token, sends nothing and starts nothing. Any doubt counts as null.
 */
export function savedCloudExit(home: string, row: TaskRow, confirmation: string): number | null {
  const { candidate, id: task, plan: { base, repo }, revision } = row
  if (candidate === null || !isDigest(confirmation) || !sqliteSupported()) return null
  const { digest, tree } = candidate
  try {
    const expected = launchOf(confirmation, { task, repo, revision, base, candidate: digest, tree })
    const outcome = readSaved(home, confirmation, expected)
    return outcome.status === "exited" ? outcome.code : null
  } catch {
    // A record that is missing, busy or damaged is no evidence.
    return null
  }
}

/** Answers HOME --status SHA256 from the private ledger alone. It needs no token and no proposal. */
function lookUp(args: readonly string[]): Answer {
  const [home, , confirmation] = args
  if (!home || !isDigest(confirmation) || args.length !== 3) return reply(2, "invalid")
  if (!sqliteSupported()) return reply(2, "sqlite_unsupported", { confirmation, minimum: MINIMUM_SQLITE })
  let outcome: Outcome = UNKNOWN
  try {
    outcome = readSaved(home, confirmation)
  } catch {
    // A record that is missing, busy or damaged is no evidence, so the outcome stays unknown.
  }
  const isKnown = outcome.status !== "unknown"
  return {
    exit: outcome.status !== "exited" ? 2 : outcome.code === 0 ? 0 : 1,
    result: {
      ...outcome,
      confirmation,
      source: isKnown ? "saved_report" : "none",
      historical: true,
      guidance: isKnown ? HISTORICAL.saved : HISTORICAL.unknown
    }
  }
}

export async function cloudCheck(
  args: readonly string[],
  token: string | undefined,
  send: typeof execute = execute
): Promise<Answer> {
  if (args[1] === "--status") return lookUp(args)
  const selection = parse(args)
  if (selection === null) return reply(2, "invalid")
  const { confirm } = selection
  // Every answer to --send names the confirmation it was given, so it can be paired with its preview.
  const respond: typeof reply = (exit, status, more = {}) =>
    reply(exit, status, confirm === undefined ? more : { confirmation: confirm, ...more })
  if (!sqliteSupported()) return respond(2, "sqlite_unsupported", { minimum: MINIMUM_SQLITE })
  const plan = await derive(selection).catch((error: unknown) =>
    error instanceof MovedError ? "moved" as const : "refused" as const)
  if (typeof plan === "string") return respond(2, plan)
  const { command, confirmation, current, home, launch, manifest } = plan
  if (!current()) return respond(2, "moved")
  if (confirm === undefined) return respond(0, "preview", { manifest, confirmation })
  if (confirm !== confirmation) return respond(2, "mismatch")
  if (token === undefined || token.trim() === "") return respond(2, "signed_out")
  if (!readyToSend(token)) return respond(2, "not_ready")

  let attempted = false
  const enter = async (signal: AbortSignal): Promise<Outcome> => {
    attempted = true
    try {
      return await send(selection.sandbox, command, token, current, signal)
    } catch {
      return UNKNOWN
    }
  }
  const answer = await dispatch(home, launch, current, enter).catch(() => undefined)
  const outcome = toOutcome(launch, answer)
  const source = attempted ? "this_call" : answer?.kind === "reported" ? "saved_report" : "none"
  // An unknown outcome stays unknown, because "moved" would hide that the command may have run.
  if (outcome.status === "unknown") return respond(2, "unknown", { source })
  if (!current()) return respond(2, "moved", { source })
  if (outcome.status !== "exited") return respond(2, outcome.status, { source })
  return respond(outcome.code === 0 ? 0 : 1, "exited", { code: outcome.code, source })
}

if (import.meta.main) {
  const token = process.env.SMITHERS_TOKEN
  // Nothing that this process starts may inherit the token.
  delete process.env.SMITHERS_TOKEN
  const { exit, result } = await cloudCheck(process.argv.slice(2), token)
  console.log(JSON.stringify(result))
  process.exitCode = exit
}
