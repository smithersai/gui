/**
 * Durable dispatch for Studio launches.
 *
 * One launch is one Smithers execution, and `launch.run` is its execution id. The engine decides
 * when the action is entered. The operation ledger decides whether that entry may act. A crash
 * can make the engine enter the action again, and the work still happens at most once.
 *
 *   const store = StateStore.open({ directory, outside, workspace, owner })
 *   new Operations(store.db).install()
 *   const incarnation = randomUUID()
 *   const flows = await openFlows({ directory, db: store.db, incarnation, isCurrent, enact })
 *   const result = await flows.run(launch, controller.signal)
 *   await flows.close()
 *   store.close()
 *
 * After a restart, open again with a new incarnation and offer every launch that is still in the
 * outbox. A finished launch returns its stored report. A launch that was never admitted resumes
 * the same execution. A launch that was admitted by a lost host is never enacted again.
 *
 * When the engine starts
 * - An engine costs processor time even with nothing to do. In a folder that no engine has ever
 *   used there is nothing to recover, so it starts with the first launch that needs it.
 * - In every other case, and whenever the folder is unclear, it starts and recovers in `openFlows`.
 * - Either way it starts once. If that fails, `openFlows` or every launch that needs the engine
 *   rejects with "engine_failed". Nothing was granted, so close, open again and offer them again.
 *
 * What the host does with each result
 * - "reported" is final and stored. Publish it, then acknowledge the outbox.
 * - "withheld" as "withdrawn" is final and nothing ran. Report the run as ended.
 * - "withheld" as "cancelled" is not final. Offer the launch again to learn its state.
 * - "held" means another call or incarnation has the only grant and may still be working. Never
 *   publish for it. Once that owner is proven gone, use `Operations.recover` with `launch.run`,
 *   inspect the outside world and `reconcile`.
 * - "unknown" means the work may have happened. Report it as unknown and investigate as above.
 * - "unknown" as "cloud_receipt_pending" is the exception. The work has ended and its result is staged
 *   here until the sandbox confirms it. Never recover or reconcile it. Offer it again from the next host.
 * - "reconciled" returns what the host recorded. The host builds the report from its finding.
 * - A rejection means that this call started no work.
 *
 * With a delegation
 * - Every launch except an apply also has a run in a sandbox. That run is parked before `enact` is called
 *   and resumed with a digest of the result afterwards. If it cannot be parked, nothing starts here.
 *   The launch then ends as "cloud_not_started", or as "aborted" when it was stopped first.
 * - The result is staged before the second command and released only after a clear yes. A later host
 *   repeats that command, which is idempotent, and never the work.
 * - The sandbox learns the kind of the launch and two digests. Everything else stays on this host.
 * - `dispatch` returns soon after an abort, like `enact`.
 * - An offer with an aborted signal still checks a staged result and never asks the sandbox about it.
 *
 * What the host guarantees
 * - `directory` is private and lies outside every worktree. Use the one StateStore accepted.
 * - `incarnation` is new for every open. `db` stays open until `close` has finished.
 * - `isCurrent` is synchronous and reads the task through `db`. It runs in the transaction that
 *   grants the work, so a withdrawal is either seen or comes after the grant.
 * - `enact` returns "ended" only with evidence that nothing is running. A throw is always
 *   unknown. Its errors are dropped here because they may hold private text, so it logs its own.
 * - `enact` returns soon after an abort. `close` waits for it and has no time limit.
 *
 * The engine store holds the run id, the launch digest and one status word. Prompts, repository
 * content and credentials stay in memory and never reach it.
 */
import { CauseReceipt } from "@smthrs/app-core"
import { Action, Flow, Interpreter } from "@smthrs/flows"
import { BunRuntime } from "@smthrs/platform-bun"
import type { Database } from "bun:sqlite"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { createHash } from "node:crypto"
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import type { Delegation } from "./cloud-delegation.ts"
import { isLaunch, isReport, type Launch, type Report } from "./domain.ts"
import {
  type Admission,
  type Claim,
  type Operation,
  OperationError,
  Operations,
  type Settlement
} from "./operations.ts"

/** Stable across restarts. The engine tells live owners from dead ones by process. */
const ENGINE_HOST = "studio"

/** The code of a launch whose result is staged here and not yet confirmed by its sandbox. */
export const RECEIPT_PENDING = "cloud_receipt_pending"

const SCHEMA = [
  // A stage counts only while its launch is unsettled. It is never a released result.
  `CREATE TABLE IF NOT EXISTS studio_flow_stage (
    run TEXT PRIMARY KEY, report TEXT NOT NULL, receipt TEXT NOT NULL) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS studio_flow_stage_update BEFORE UPDATE ON studio_flow_stage
    BEGIN SELECT RAISE(ABORT, 'immutable stage'); END`,
  `CREATE TRIGGER IF NOT EXISTS studio_flow_stage_delete BEFORE DELETE ON studio_flow_stage
    BEGIN SELECT RAISE(ABORT, 'immutable stage'); END`,
  `CREATE TABLE IF NOT EXISTS studio_flow_report (
    run TEXT PRIMARY KEY, report TEXT NOT NULL, receipt TEXT NOT NULL) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS studio_flow_report_update BEFORE UPDATE ON studio_flow_report
    BEGIN SELECT RAISE(ABORT, 'immutable report'); END`,
  `CREATE TRIGGER IF NOT EXISTS studio_flow_report_delete BEFORE DELETE ON studio_flow_report
    BEGIN SELECT RAISE(ABORT, 'immutable report'); END`
]

// These definitions are pinned. A change to a name, payload or body needs a new version beside
// the old one, which stays registered until its executions have ended.
const payload = { run: Schema.String, launch: Schema.String }
const EnactV1 = Action.make("studio/EnactV1", { payload, success: Schema.String })
const LaunchV1 = Flow.make("studio/LaunchV1", {
  payload,
  success: Schema.String,
  body: (input) => EnactV1.call(input)
})

export type TerminalReport = Extract<Report, { t: "candidate" | "proved" | "applied" | "settled" }>

/**
 * Performs the work of one launch after the grant is durable. `accept` records the provider's own
 * reference, or a planned commit, as soon as it is known. It can be set once. Return a `settled`
 * report with outcome "unknown", or throw, when the outcome cannot be told.
 */
export type Enact = (
  launch: Launch,
  signal: AbortSignal,
  accept: (providerRef: string) => void
) => Promise<TerminalReport>

export interface FlowOptions {
  readonly directory: string
  readonly db: Database
  readonly incarnation: string
  readonly isCurrent: (launch: Launch) => boolean
  readonly enact: Enact
  /** Gates every launch except an apply on a durable run in a sandbox. Always reopen with the same one. */
  readonly delegation?: Delegation
  /**
   * Receives warnings of the engine as fixed words, and "disk_full", "archive_damaged" or
   * "settlement_failed" when a delegated result cannot be stored. Nothing is ever printed.
   * It must not throw.
   */
  readonly onWarning?: (code: string) => void
}

export type FlowResult =
  | { readonly kind: "reported"; readonly report: TerminalReport; readonly receipt: string }
  | { readonly kind: "reconciled"; readonly operation: Operation }
  | { readonly kind: "withheld"; readonly reason: "withdrawn" | "cancelled" }
  | { readonly kind: "held"; readonly owner: string }
  /** `code` is a valid code for a `settled` report. */
  | { readonly kind: "unknown"; readonly code: string }

/** Keeps only the words of the engine's own message, so an identifier or a value cannot follow them. */
function warnings(report: FlowOptions["onWarning"]): Logger.Logger<unknown, void> {
  return Logger.make(({ message }) => {
    const [first] = Array.isArray(message) ? message : [message]
    const words = String(first).split(/[;{(=]/, 1)[0]?.match(/[A-Za-z-]+/g) ?? []
    report?.(words.join("_").toLowerCase().slice(0, 64) || "engine_warning")
  })
}

export interface StudioFlows {
  /** Safe to repeat with the same launch at any time, including after a crash. */
  readonly run: (launch: Launch, signal: AbortSignal) => Promise<FlowResult>
  /** Aborts active work, waits for it to return, then stops the engine. */
  readonly close: () => Promise<void>
}

export type FlowErrorCode =
  | "invalid_input"
  | "unsafe_directory"
  | "launch_conflict"
  | "nested_transaction"
  | "admission_failed"
  | "archive_damaged"
  | "store_failed"
  | "engine_failed"
  | "closed"

export class FlowError extends Error {
  override readonly name = "FlowError"
  readonly code: FlowErrorCode

  constructor(code: FlowErrorCode, options?: ErrorOptions) {
    super(code, options)
    this.code = code
  }
}

type Trace = "settled" | "unresolved" | "withdrawn"

/** The remote half of one launch. */
interface Remote {
  /** A digest of the launch and its sandbox. It is the only name the sandbox ever learns. */
  readonly run: string
  /** Parks the remote run, or resumes it with a receipt. Only a clear yes gives true. It never rejects. */
  readonly send: (receipt: string | undefined, signal: AbortSignal) => Promise<boolean>
}

/** A known result that nobody outside this module may see before the sandbox confirms its receipt. */
interface Staged {
  readonly remote: Remote
  readonly report: TerminalReport
  readonly receipt: string
}

interface Call {
  readonly launch: Launch
  readonly digest: string
  /** Null when the launch stays on this host. */
  readonly remote: Remote | null
  readonly signal: AbortSignal
  readonly answer: PromiseWithResolvers<FlowResult>
  phase: "offered" | "admitted" | "gone"
}

const WITHDRAWN: FlowResult = { kind: "withheld", reason: "withdrawn" }
const CANCELLED: FlowResult = { kind: "withheld", reason: "cancelled" }
const unresolved = (code: string): FlowResult => ({ kind: "unknown", code })

/** The work has ended and only its confirmation is missing. */
const WAITING: FlowResult = unresolved(RECEIPT_PENDING)

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const receiptOf = (text: string): string => `report:${sha256(text)}`

/** What the sandbox confirms. It binds the report to the remote run, and so to the launch and the sandbox. */
const commitmentOf = (remote: Remote, report: TerminalReport): string =>
  sha256(CauseReceipt.canonical([remote.run, report]))

/**
 * Names the logical effect in the ledger, whose operation id is always the run. The domain gives
 * every check, review and deliberate retry a new run, so the run separates several checks in one
 * revision and a recheck from the check before it. A branch is named by its decision instead,
 * because one approval must never create two branches even if two runs carried it.
 */
const effectOf = (launch: Launch): string =>
  launch.flow === "apply" ? `apply/${launch.decision}` : `${launch.flow}/${launch.run}`

/** True when the report is a possible end of exactly this launch. */
function answers(launch: Launch, report: Report): report is TerminalReport {
  if (report.task !== launch.task || !("run" in report) || report.run !== launch.run) return false
  switch (report.t) {
    case "settled":
      return true
    case "candidate":
      return launch.flow === "attempt" && report.revision === launch.revision
    case "proved":
      return (launch.flow === "check" || (launch.flow === "review" && report.verdict !== "consistent")) &&
        report.candidate === launch.candidate
    case "applied":
      return launch.flow === "apply"
    default:
      return false
  }
}

function flowError(error: unknown): FlowError {
  if (error instanceof FlowError) return error
  const conflict = error instanceof OperationError &&
    (error.code === "identity_conflict" || error.code === "intent_conflict")
  return new FlowError(conflict ? "launch_conflict" : "store_failed", { cause: error })
}

/** Names a local failure for `onWarning`. The error is dropped here because it may hold private text. */
function faultOf(error: unknown): "archive_damaged" | "disk_full" | "settlement_failed" {
  if (error instanceof FlowError && error.code === "archive_damaged") return "archive_damaged"
  const full = [error, error instanceof Error ? error.cause : undefined].some((one) =>
    one instanceof Error && "code" in one && one.code === "SQLITE_FULL")
  return full ? "disk_full" : "settlement_failed"
}

/**
 * True only for a real, usable and completely empty folder. A database, a sidecar, a link, an
 * abandoned first start or a denial all give false, so the engine itself judges them at once.
 */
function untouched(path: string): boolean {
  try {
    if (!lstatSync(path).isDirectory()) return false
    accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK)
    return readdirSync(path).length === 0
  } catch {
    return false
  }
}

/** Keeps the engine's store and the workspace it guards apart, both inside the private directory. */
function engineLocation(directory: string): { filename: string; workspaceRoot: string; unused: boolean } {
  const found = isAbsolute(directory) ? lstatSync(directory, { throwIfNoEntry: false }) : undefined
  if (!found?.isDirectory() || found.uid !== process.getuid?.() || (found.mode & 0o077) !== 0) {
    throw new FlowError("unsafe_directory")
  }
  const root = realpathSync(directory)
  const state = join(root, "flow-state")
  const workspaceRoot = join(root, "flow-workspace")
  for (const path of [state, workspaceRoot]) mkdirSync(path, { recursive: true, mode: 0o700 })
  return { filename: join(state, "engine.db"), workspaceRoot, unused: untouched(state) && untouched(workspaceRoot) }
}

/**
 * Prepares the engine, and starts it when there may be something to recover. Recovered work waits
 * until its launch is offered again.
 */
export async function openFlows(options: FlowOptions): Promise<StudioFlows> {
  const { db, delegation, enact, incarnation, isCurrent } = options
  if (incarnation === "") throw new FlowError("invalid_input")
  const { unused, ...location } = engineLocation(options.directory)
  const operations = new Operations(db)
  const closing = new AbortController()
  const active = new Map<string, Promise<FlowResult>>()
  const executions = new Map<string, Promise<string>>()
  const offers = new Map<string, PromiseWithResolvers<Call>>()

  /** Inside a caller's transaction a grant could still vanish after the work began. */
  const atomic = <T>(work: () => T): T => {
    if (db.inTransaction) throw new FlowError("nested_transaction")
    return db.transaction(work).immediate()
  }

  // The engine may enter the action before or after the host offers the launch. Both sides meet here.
  const offer = (run: string): PromiseWithResolvers<Call> => {
    const slot = offers.get(run) ?? Promise.withResolvers<Call>()
    offers.set(run, slot)
    return slot
  }
  const retire = (run: string, slot: PromiseWithResolvers<Call>): void => {
    if (offers.get(run) === slot) offers.delete(run)
  }

  /** What the ledger already says about a launch, or null while nothing was admitted. */
  const known = (launch: Launch): FlowResult | null => {
    const operation = operations.get(launch.run)
    if (operation === null || operation.state === "prepared") return null
    if (operation.settledAt === null) {
      const { owner, state } = operation
      return state === "dispatching" && owner !== null && owner !== incarnation
        ? { kind: "held", owner }
        : unresolved("unreconciled")
    }
    const saved = db.query<{ report: string; receipt: string }, [string]>(
      "SELECT report, receipt FROM studio_flow_report WHERE run = ?"
    ).get(launch.run)
    if (saved === null) return { kind: "reconciled", operation }
    const report: unknown = JSON.parse(saved.report)
    const intact = saved.receipt === operation.receipt && saved.receipt === receiptOf(saved.report)
    if (!intact || !isReport(report) || !answers(launch, report)) throw new FlowError("archive_damaged")
    return { kind: "reported", report, receipt: saved.receipt }
  }

  /** Null without a delegation and for every apply, which never leaves this host. */
  const remoteOf = (launch: Launch): Remote | null => {
    const { flow } = launch
    if (delegation === undefined || flow === "apply") return null
    const { location, sandbox } = delegation
    const run = sha256(CauseReceipt.canonical(["studio/DelegateV1", location, sandbox, launch]))
    return {
      run,
      send: async (receipt, signal) => {
        if (signal.aborted) return false
        try {
          // A yes that arrives after an abort does not count, so stopped work cannot succeed here.
          return await delegation.dispatch(flow, run, receipt, signal) === true && !signal.aborted
        } catch {
          return false
        }
      }
    }
  }

  /** The result that still waits for its confirmation, or null. */
  const stagedFor = (launch: Launch, remote: Remote | null): Staged | null => {
    if (operations.get(launch.run)?.settledAt !== null) return null
    const saved = db.query<{ report: string; receipt: string }, [string]>(
      "SELECT report, receipt FROM studio_flow_stage WHERE run = ?"
    ).get(launch.run)
    if (saved === null) return null
    const report: unknown = JSON.parse(saved.report)
    // The receipt covers the report, the launch and the sandbox. A host that was opened without the
    // delegation, or with another sandbox, is refused here and cannot release the result.
    if (
      remote === null || !isReport(report) || !answers(launch, report) ||
      saved.receipt !== commitmentOf(remote, report)
    ) {
      throw new FlowError("archive_damaged")
    }
    return { remote, report, receipt: saved.receipt }
  }

  /** Makes a known result durable before the sandbox is asked, and returns it as it was stored. */
  const stage = (launch: Launch, remote: Remote, report: TerminalReport, claim: Claim): Staged | null => {
    atomic(() => {
      // A recovery leaves "dispatching" for good, so this holds only for the admitted claim.
      const held = operations.get(launch.run)
      if (held?.state !== "dispatching" || held.owner !== claim.owner) throw new OperationError("stale_owner")
      db.query<unknown, [string, string, string]>(
        "INSERT INTO studio_flow_stage (run, report, receipt) VALUES (?, ?, ?)"
      ).run(launch.run, CauseReceipt.canonical(report), commitmentOf(remote, report))
    })
    return stagedFor(launch, remote)
  }

  /** Stores a final report. A refused settlement throws and stores nothing. */
  const archive = (
    launch: Launch,
    report: TerminalReport,
    settle: (settlement: Settlement) => Operation
  ): FlowResult => {
    const text = CauseReceipt.canonical(report)
    const receipt = receiptOf(text)
    // The settlement and the report commit together, so neither can exist without the other.
    atomic(() => {
      settle({ outcome: report.t === "settled" ? "failed" : "succeeded", receipt })
      db.query<unknown, [string, string, string]>(
        "INSERT INTO studio_flow_report (run, report, receipt) VALUES (?, ?, ?)"
      ).run(launch.run, text, receipt)
    })
    return known(launch) ?? unresolved("settlement_failed")
  }

  /**
   * Asks the sandbox once to confirm a staged result and settles the launch only after a clear yes. It
   * never enacts and never rejects. Whatever fails, the stage stays and a later offer can ask again.
   * A failure of the local store is also named in a warning.
   */
  const release = async (launch: Launch, staged: Staged, signal: AbortSignal): Promise<FlowResult> => {
    const { receipt, remote, report } = staged
    try {
      // The ledger wants its evidence after a recovery. This also ends the claim of a lost host.
      const recovery = operations.recover(launch.run, incarnation)
      if (recovery.kind === "settled") return known(launch) ?? WAITING
      if (!(await remote.send(receipt, signal)) || signal.aborted) return WAITING
      const evidence = `sandbox:${receipt}`
      return archive(launch, report, (settlement) =>
        operations.reconcile(recovery.claim, { ...settlement, evidence }))
    } catch (error) {
      options.onWarning?.(faultOf(error))
      return WAITING
    }
  }

  /** Runs the granted work once. It never rejects, because the work may already have happened. */
  const perform = async ({ launch, remote }: Call, claim: Claim, signal: AbortSignal): Promise<FlowResult> => {
    const settle = (report: TerminalReport): FlowResult => {
      try {
        // A claim that was recovered in the meantime is refused here and stores nothing.
        return archive(launch, report, (settlement) => operations.settle(claim, settlement))
      } catch {
        return unresolved("settlement_failed")
      }
    }
    // The grant is single, so the sandbox is asked once. Without its yes no local work ever starts.
    if (remote !== null) {
      const parked = await remote.send(undefined, signal)
      // A stop can still arrive after the yes, so the signal is read again before any work.
      if (signal.aborted || !parked) {
        const { run, task } = launch
        const code = signal.aborted ? "aborted" : "cloud_not_started"
        return settle({ t: "settled", task, run, outcome: "ended", code })
      }
    }
    let answer: unknown
    try {
      answer = await enact(launch, signal, (providerRef) => {
        operations.accept(claim, providerRef)
      })
    } catch {
      return unresolved(signal.aborted ? "aborted" : "enact_failed")
    }
    try {
      if (!isReport(answer) || !answers(launch, answer)) return unresolved("report_refused")
      const report = answer
      if (report.t === "settled" && report.outcome === "unknown") return unresolved(report.code)
      if (remote === null) return settle(report)
      const staged = stage(launch, remote, report, claim)
      return staged === null ? unresolved("settlement_failed") : await release(launch, staged, signal)
    } catch (error) {
      options.onWarning?.(faultOf(error))
      return unresolved("settlement_failed")
    }
  }

  /** Decides one offered call. Null leaves the execution open for another offer. */
  const decide = async (call: Call, interrupted: AbortSignal): Promise<Trace | null> => {
    const { answer, launch, signal } = call
    let admission: Admission | "withdrawn" | "cancelled"
    try {
      admission = atomic((): Admission | "withdrawn" | "cancelled" => {
        if (operations.get(launch.run)?.state === "prepared") {
          if (isCurrent(launch) !== true) return "withdrawn"
          if (signal.aborted || call.phase !== "offered") return "cancelled"
        }
        return operations.admit(launch.run, launch, incarnation)
      })
    } catch {
      answer.reject(new FlowError("admission_failed"))
      return null
    }
    if (admission === "withdrawn") {
      answer.resolve(WITHDRAWN)
      return "withdrawn"
    }
    if (admission === "cancelled") {
      answer.resolve(CANCELLED)
      return null
    }
    // Another owner was admitted first. The next look at the ledger ends this entry.
    if (admission.kind !== "granted") return null
    call.phase = "admitted"
    const result = await perform(call, admission.claim, AbortSignal.any([signal, interrupted]))
    answer.resolve(result)
    return result.kind === "reported" ? "settled" : "unresolved"
  }

  /** The action body. The engine may enter it more than once for the same run. */
  const enter = async (run: string, digest: string, interrupted: AbortSignal): Promise<Trace> => {
    for (;;) {
      const operation = operations.get(run)
      if (operation !== null && operation.state !== "prepared") {
        return operation.settledAt === null ? "unresolved" : "settled"
      }
      const slot = offer(run)
      const call = await slot.promise
      // The engine has left this entry, so the offer belongs to a later one.
      if (interrupted.aborted) return "unresolved"
      retire(run, slot)
      if (call.digest !== digest) {
        call.answer.reject(new FlowError("launch_conflict"))
        continue
      }
      const trace = await decide(call, interrupted)
      if (trace !== null) return trace
    }
  }

  const register = Interpreter.layer(LaunchV1).pipe(
    Layer.provideMerge(
      EnactV1.toLayer(({ launch, run }) => Effect.promise((interrupted) => enter(run, launch, interrupted)))
    ),
    Layer.provideMerge(Action.layerImplementations)
  )

  /** One engine call per open execution. A later offer joins the call that is still waiting. */
  const execute = ({ digest, launch: { run } }: Call): Promise<string> => {
    const execution = ignite()
      .then(() =>
        runtime.runPromise(Effect.scoped(LaunchV1.execute({ run, launch: digest }, { executionId: run })))
      )
      .catch((error: unknown): never => {
        throw new FlowError("engine_failed", { cause: error })
      })
      .finally(() => executions.delete(run))
    executions.set(run, execution)
    return execution
  }

  /** The execution ended without entering this call, for example because it had already finished. */
  const replay = (launch: Launch, trace: string): FlowResult =>
    known(launch) ?? (trace === "withdrawn" ? WITHDRAWN : unresolved("ledger_behind"))

  const serve = async (call: Call): Promise<FlowResult> => {
    const { answer, launch, signal } = call
    const slot = offer(launch.run)
    const cancel = (): void => {
      if (call.phase === "offered") answer.resolve(CANCELLED)
    }
    signal.addEventListener("abort", cancel, { once: true })
    slot.resolve(call)
    const execution = executions.get(launch.run) ?? execute(call)
    // Once the work is admitted only its own answer counts, even if the engine fails first.
    const ended = execution.then(
      (trace) => call.phase === "admitted" ? answer.promise : replay(launch, trace),
      (error: unknown) => call.phase === "admitted" ? answer.promise : Promise.reject(error)
    )
    try {
      const result = await Promise.race([answer.promise, ended])
      // Let the engine record a final answer before close can interrupt it.
      if (result !== CANCELLED) await execution.catch(() => undefined)
      return result
    } finally {
      signal.removeEventListener("abort", cancel)
      if (call.phase === "offered") call.phase = "gone"
      retire(launch.run, slot)
    }
  }

  const run = async (input: Launch, signal: AbortSignal): Promise<FlowResult> => {
    if (closing.signal.aborted) throw new FlowError("closed")
    if (!isLaunch(input)) throw new FlowError("invalid_input")
    const launch: Launch = Object.freeze(structuredClone(input))
    const { revision, run: id, task } = launch
    let digest: string
    let remote: Remote | null
    let waiting: Staged | null
    try {
      // This comes first, so a changed launch is refused in every state.
      const intent = { id, task, revision, effect: effectOf(launch), input: launch }
      digest = atomic(() => operations.prepare(intent)).operation.inputDigest
      if (active.has(id)) return { kind: "held", owner: incarnation }
      remote = remoteOf(launch)
      // This comes before the ledger, which would call a staged launch held or unknown.
      waiting = stagedFor(launch, remote)
      const found = waiting === null ? known(launch) : null
      if (found !== null) return found
    } catch (error) {
      throw flowError(error)
    }
    const either = AbortSignal.any([signal, closing.signal])
    if (waiting === null && either.aborted) return CANCELLED
    const answer = Promise.withResolvers<FlowResult>()
    // A staged launch needs no engine, because only its confirmation is missing.
    const work = (waiting === null
      ? serve({ launch, digest, remote, signal: either, answer, phase: "offered" })
      : release(launch, waiting, either))
      .finally(() => active.delete(id))
    active.set(id, work)
    return work
  }

  try {
    atomic(() => {
      for (const statement of SCHEMA) db.run(statement)
    })
  } catch (error) {
    throw flowError(error)
  }
  const runtime = ManagedRuntime.make(
    BunRuntime.layerHost({ ...location, owner: { hostId: ENGINE_HOST } }, register).pipe(
      Layer.provideMerge(Logger.layer([warnings(options.onWarning)])),
      Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Warn"))
    )
  )
  let engine: Promise<void> | undefined
  /** Starts the engine once for all callers. A failed start first releases whatever it had opened. */
  const ignite = (): Promise<void> =>
    engine ??= runtime.runPromise(Effect.void).catch(async (error: unknown) => {
      await runtime.dispose()
      throw error
    })
  if (!unused) {
    try {
      await ignite()
    } catch (error) {
      throw new FlowError("engine_failed", { cause: error })
    }
  }

  let closed: Promise<void> | undefined
  const shutdown = async (): Promise<void> => {
    closing.abort()
    await Promise.allSettled(active.values())
    await runtime.dispose()
  }
  return { run, close: () => closed ??= shutdown() }
}
