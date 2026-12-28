/**
 * Durable verification of one trusted Studio checkout.
 *
 * A run proves one group of fixed stages, one after another. Each stage is one Smithers execution
 * named `<run>-<attempt>-<stage>`. The engine stores its receipt, so a repeated command replays
 * finished stages, and a retry starts new executions only for stages that have no pass.
 *
 *   const report = await verify({ studio, state, group: "host", run: "r1", env, runner }, signal)
 *
 * What a pass means
 * - Every stage of the group ended by itself with exit code 0 and showed proof of its work.
 * - The inputs were identical before and after each stage, and they are still identical now.
 *
 * What decides whether a program may start
 * - The log file of a stage is created just before its program starts. A stage that has a log but
 *   no receipt was interrupted. It is reported and never repeated without a new retry id.
 * - An execution that the engine recovers waits until its own run asks for it again.
 *
 * The engine store holds ids, digests, counts and status words. Program output goes only to the
 * private log. Paths, environment values and source text never enter a payload or a receipt.
 */
import { Action, Flow, Interpreter } from "@smthrs/flows"
import { BunRuntime } from "@smthrs/platform-bun"
import { Database } from "bun:sqlite"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync, writeSync
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ENGINE_HOST = "studio-verification"
const INITIAL = "initial"
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const OUTPUT_LIMIT = 16 * 1024 * 1024
const MAX_FILES = 20_000
const MAX_BYTES = 256 * 1024 * 1024
const GRACE_MS = 3_000

export const GROUPS = ["host", "web", "rust", "formal"] as const
export type Group = (typeof GROUPS)[number]
export const isGroup = (value: string): value is Group => GROUPS.some((group) => group === value)

// Every id has exactly two words, which keeps `<run>-<attempt>-<stage>` unambiguous.
const STAGES = [
  "host-typecheck", "host-test", "web-typecheck", "web-test", "web-bundle", "rust-format", "rust-test",
  "rust-clippy", "rust-wasm", "formal-operation"
] as const
export type StageId = (typeof STAGES)[number]

const STATUSES = [
  "passed", "failed", "unverified", "drifted", "interrupted", "timed_out", "output_limit", "unavailable", "faulted"
] as const
export type Status = (typeof STATUSES)[number]

const ReceiptSchema = Schema.Struct({
  stage: Schema.Literals(STAGES),
  status: Schema.Literals(STATUSES),
  exitCode: Schema.NullOr(Schema.Number),
  tests: Schema.Number,
  skipped: Schema.Number,
  millis: Schema.Number,
  /** Names the private log, which exists once a program was about to start. */
  log: Schema.String
})
export type Receipt = typeof ReceiptSchema.Type

// These definitions are pinned. A change to a name, payload, receipt or body needs a new version
// beside the old one, or a new state directory.
const payload = { execution: Schema.String, stage: Schema.Literals(STAGES), identity: Schema.String }
const RunStageV1 = Action.make("studio/RunVerificationStageV1", { payload, success: ReceiptSchema })
const VerifyStageV1 = Flow.make("studio/VerifyStageV1", {
  payload,
  success: ReceiptSchema,
  body: (input) => RunStageV1.call(input)
})

export interface Command {
  readonly stage: StageId
  readonly program: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
  readonly outputLimit: number
}

export interface Outcome {
  readonly end: "exited" | Extract<Status, "interrupted" | "timed_out" | "output_limit" | "unavailable" | "faulted">
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}

export interface Sink {
  /** Reports the process group before any output, so a later run can tell whether it survived. */
  readonly started: (pid: number) => void
  readonly write: (chunk: Uint8Array) => void
}

/** Starts one program, waits for its whole process group and never retries. */
export type Runner = (command: Command, sink: Sink, signal: AbortSignal) => Promise<Outcome>

export interface VerifyOptions {
  readonly studio: string
  readonly state: string
  readonly group: Group
  readonly run: string
  /** Approves a repeat of the stage that stopped the run. The same id never approves twice. */
  readonly retry?: string | undefined
  readonly depth?: number | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly runner: Runner
  readonly notify?: (stage: StageId, status: "running" | Status) => void
}

export type StageReport = Receipt & { readonly reused: boolean }

export interface Report {
  readonly run: string
  readonly group: Group
  readonly identity: string
  readonly attempts: readonly string[]
  readonly passed: boolean
  /** The stage that stopped the run, or null after a pass. */
  readonly stopped: StageId | null
  readonly stages: readonly StageReport[]
  /** Receipts without a pass that a retry has followed. A later pass does not erase them. */
  readonly earlier: readonly Receipt[]
}

export type ErrorCode =
  | "invalid_input"
  | "unsafe_state"
  | "state_locked"
  | "state_failed"
  | "input_missing"
  | "unsafe_input"
  | "input_too_large"
  | "unknown_run"
  | "run_conflict"
  | "inputs_changed"
  | "stage_running"
  | "interrupted"
  | "engine_failed"

export class VerificationError extends Error {
  override readonly name = "VerificationError"
  readonly code: ErrorCode
  /** A path relative to Studio. It is meant for the operator's terminal only. */
  readonly detail: string | undefined

  constructor(code: ErrorCode, detail?: string, options?: ErrorOptions) {
    super(code, options)
    this.code = code
    this.detail = detail
  }
}

interface Stage {
  readonly id: StageId
  readonly program: "bun" | "cargo"
  readonly cwd: "." | "host"
  readonly args: readonly string[]
  readonly minutes: number
  readonly proof: "exit" | "bun-tests" | "bundle" | "cargo-tests" | "cargo-finish"
}

/** Stands for a temporary directory that exists only while the stage runs. */
const SCRATCH = "{scratch}"
const TSC = "node_modules/typescript/lib/tsc.js"

/** The closed list of commands. Nothing a caller passes becomes part of one except the depth. */
function stagesOf(group: Group, depth: number, studio: string): readonly Stage[] {
  const bun = (id: StageId, minutes: number, proof: Stage["proof"], ...args: string[]): Stage =>
    ({ id, program: "bun", cwd: group === "host" ? "host" : ".", args, minutes, proof })
  const cargo = (id: StageId, minutes: number, proof: Stage["proof"], ...args: string[]): Stage =>
    ({ id, program: "cargo", cwd: ".", args, minutes, proof })
  switch (group) {
    case "host":
      return [
        bun("host-typecheck", 10, "exit", "--no-install", `./${TSC}`, "--project", "tsconfig.json"),
        bun("host-test", 30, "bun-tests", "test", "--no-install", "./test")
      ]
    case "web": {
      // The same top-level modules that web/tsconfig.json includes.
      const entries = readdirSync(join(studio, "web"))
        .filter((name) => /^[^.].*\.ts$/.test(name) && !/\.(?:d|test)\.ts$/.test(name))
        .sort()
        .map((name) => `./web/${name}`)
      return [
        bun("web-typecheck", 10, "exit", "--no-install", `./host/${TSC}`, "--project", "web/tsconfig.json"),
        bun("web-test", 30, "bun-tests", "test", "--no-install", "./web/test"),
        // The host serves this JSON beside the page, from `protocol`.
        bun("web-bundle", 5, "bundle", "build", "--target=browser", "--external=*.json", "--outdir", SCRATCH, ...entries)
      ]
    }
    case "rust":
      return [
        cargo("rust-format", 5, "exit", "fmt", "--all", "--", "--check"),
        cargo("rust-test", 90, "cargo-tests", "test", "--locked", "--workspace"),
        cargo("rust-clippy", 60, "cargo-finish",
          "clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"),
        cargo("rust-wasm", 60, "cargo-finish",
          "check", "--locked", "--workspace", "--target", "wasm32-unknown-unknown")
      ]
    case "formal":
      return [
        bun("formal-operation", 60, "exit",
          "--no-install", "formal/check-operation.ts", "--depth", String(depth))
      ]
  }
}

/** What a host needs to serve the page. The host tests open it, and the native tests start a host. */
const PAGE = ["web", "protocol", "../site/paper"]
/** Paths relative to Studio. An absent optional path is part of the identity too. */
const INPUTS: Record<Group, { readonly required: readonly string[]; readonly optional: readonly string[] }> = {
  host: { required: ["host", ...PAGE], optional: ["package.json", "bun.lock", "bunfig.toml"] },
  web: {
    required: ["web", "host/src", "host/package.json"],
    optional: ["host/bun.lock", "package.json", "bun.lock", "bunfig.toml"]
  },
  rust: {
    required: ["Cargo.toml", "Cargo.lock", "crates", "host", ...PAGE],
    optional: [
      "rust-toolchain.toml", "rust-toolchain", "rustfmt.toml", ".rustfmt.toml", "clippy.toml", ".clippy.toml",
      ".cargo/config.toml"
    ]
  },
  formal: { required: ["formal", "host/src", "host/package.json"], optional: ["host/bun.lock", "bunfig.toml"] }
}
const SKIPPED = new Set(["node_modules", "target", ".git", ".jj", ".DS_Store"])

/** Variables that programs receive. Everything else is dropped, including every credential. */
const PASSED = new RegExp(
  "^(?:PATH|HOME|USER|LOGNAME|TMPDIR|LANG|LC_[A-Z]+|SDKROOT|DEVELOPER_DIR|MACOSX_DEPLOYMENT_TARGET|ELAN_HOME" +
    "|LDFLAGS|(?:CC|CXX|AR|CFLAGS|CXXFLAGS)(?:_[A-Za-z0-9_]+)?|(?:CARGO|RUST|SCCACHE)[A-Z0-9_]*)$"
)
const WITHHELD = /TOKEN|SECRET|PASSWORD|CREDENTIAL|_KEY/
/** Variables that can change a verdict. Locations, caches and job counts are left out. */
const MEANINGFUL =
  /^(?:RUSTUP_TOOLCHAIN|(?:CARGO_(?:ENCODED|BUILD)_)?RUST(?:DOC)?FLAGS|CARGO_BUILD_TARGET|SDKROOT|DEVELOPER_DIR|MACOSX_DEPLOYMENT_TARGET|LDFLAGS|(?:CC|CXX|AR|CFLAGS|CXXFLAGS)(?:_\w+)?)$/

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

/** The code that is running, so a change to these rules invalidates every older verdict. */
const SOURCE = sha256(readFileSync(fileURLToPath(import.meta.url)))

function environmentOf(source: VerifyOptions["env"]): Record<string, string> {
  const kept = Object.entries(source).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && PASSED.test(entry[0]) && !WITHHELD.test(entry[0])
  )
  return {
    // A check installs nothing unless the caller's own settings allow it.
    CARGO_NET_OFFLINE: "true",
    RUSTUP_AUTO_INSTALL: "0",
    ...Object.fromEntries(kept),
    // The proofs read plain text.
    CARGO_TERM_COLOR: "never",
    CARGO_TERM_QUIET: "false",
    NO_COLOR: "1"
  }
}

/** Digests the declared inputs of one group and nothing outside them. */
function measure(studio: string, group: Group): string {
  const hash = createHash("sha256")
  let files = 0
  let bytes = 0
  const visit = (path: string, required: boolean): void => {
    const full = join(studio, path)
    const found = lstatSync(full, { throwIfNoEntry: false })
    if (found === undefined) {
      if (required) throw new VerificationError("input_missing", path)
      hash.update(`absent ${JSON.stringify(path)}\0`)
      return
    }
    if (found.isDirectory()) {
      for (const name of readdirSync(full).sort()) if (!SKIPPED.has(name)) visit(`${path}/${name}`, true)
      return
    }
    // The content behind a link could change without a trace in this digest.
    if (!found.isFile()) throw new VerificationError("unsafe_input", path)
    files += 1
    bytes += found.size
    if (files > MAX_FILES || bytes > MAX_BYTES) throw new VerificationError("input_too_large", path)
    const content = readFileSync(full)
    hash.update(`file ${JSON.stringify(path)} ${content.length}\0`)
    hash.update(content)
  }
  for (const path of INPUTS[group].required) visit(path, true)
  for (const path of INPUTS[group].optional) visit(path, false)
  return hash.digest("hex")
}

type Evidence = Pick<Receipt, "tests" | "skipped">

/** Looks for proof that a program with exit code 0 did its work. Null means there is none. */
function evidenceOf(stage: Stage, { stderr, stdout }: Outcome, scratch: string): Evidence | null {
  const nothingCounted: Evidence = { tests: 0, skipped: 0 }
  switch (stage.proof) {
    case "exit":
      return nothingCounted
    case "cargo-finish":
      return /^ *Finished /m.test(stderr) ? nothingCounted : null
    case "bun-tests": {
      const count = (label: string): number =>
        Number([...stderr.matchAll(new RegExp(`^ *(\\d+) ${label}$`, "gm"))].at(-1)?.[1] ?? Number.NaN)
      const tests = count("pass")
      const complete = /^Ran \d+ tests? across \d+ files?\./m.test(stderr) && count("fail") === 0
      return complete && tests > 0 ? { tests, skipped: (count("skip") || 0) + (count("todo") || 0) } : null
    }
    case "cargo-tests": {
      const results = [
        ...stdout.matchAll(/^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored;/gm)
      ]
      const sum = (field: number): number => results.reduce((total, result) => total + Number(result[field]), 0)
      const complete = results.every((result) => result[1] === "ok") && sum(3) === 0
      return complete && sum(2) > 0 ? { tests: sum(2), skipped: sum(4) } : null
    }
    case "bundle": {
      const sizes = stage.args.filter((argument) => argument.startsWith("./web/")).map((entry) =>
        statSync(join(scratch, `${basename(entry, ".ts")}.js`), { throwIfNoEntry: false })?.size ?? -1
      )
      return sizes.every((size) => size >= 0) && sizes.some((size) => size > 0) ? nothingCounted : null
    }
  }
}

/** The production runner. The program leads its own process group, which never outlives the stage. */
export const runProgram: Runner = (command, sink, signal) =>
  new Promise((done) => {
    const child = spawn(command.program, command.args, {
      cwd: command.cwd, env: { ...command.env }, detached: true, stdio: ["ignore", "pipe", "pipe"]
    })
    const { pid } = child
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let end: Outcome["end"] = "exited"
    let exitCode: number | null = null
    let room = command.outputLimit
    let escalation: ReturnType<typeof setTimeout> | undefined
    let drain: ReturnType<typeof setTimeout> | undefined

    const strike = (name: "SIGTERM" | "SIGKILL"): void => {
      try {
        if (pid !== undefined) process.kill(-pid, name)
      } catch {
        // The group is already gone.
      }
    }
    const stop = (reason: Outcome["end"]): void => {
      if (end !== "exited") return
      end = reason
      strike("SIGTERM")
      escalation = setTimeout(() => strike("SIGKILL"), GRACE_MS)
    }
    const cancel = (): void => stop("interrupted")
    const deadline = setTimeout(() => stop("timed_out"), command.timeoutMs)
    const finish = (): void => {
      for (const timer of [deadline, escalation, drain]) clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
      done({
        end, exitCode, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8")
      })
    }
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      const kept = chunk.subarray(0, room)
      room -= kept.length
      into.push(kept)
      try {
        sink.write(kept)
      } catch {
        stop("faulted")
      }
      if (kept.length < chunk.length) stop("output_limit")
    }

    child.on("error", () => {
      if (pid !== undefined) return
      end = "unavailable"
      finish()
    })
    child.once("exit", (code) => {
      exitCode = code
      clearTimeout(deadline)
      signal.removeEventListener("abort", cancel)
      strike("SIGKILL")
      // A process that left the group may still hold the pipes open.
      drain = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        finish()
      }, GRACE_MS)
    })
    child.once("close", finish)
    try {
      if (pid !== undefined) sink.started(pid)
    } catch {
      stop("faulted")
    }
    child.stdout.on("data", collect(stdout))
    child.stderr.on("data", collect(stderr))
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
  })

const logFile = (state: string, execution: string): string => join(state, "logs", `${execution}.log`)

function contains(parent: string, path: string): boolean {
  const way = relative(parent, path)
  return way !== ".." && !way.startsWith("../") && !isAbsolute(way)
}

/** Accepts only a private directory that shares nothing with the checkout. */
function openState(path: string, studio: string): string {
  if (!isAbsolute(path) || contains(studio, resolve(path))) throw new VerificationError("unsafe_state")
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    const state = realpathSync(path)
    const found = lstatSync(state)
    const owned = found.isDirectory() && found.uid === process.getuid?.() && (found.mode & 0o077) === 0
    if (!owned || contains(studio, state) || contains(state, studio)) throw new VerificationError("unsafe_state")
    for (const name of ["engine", "workspace", "logs", "runs"]) {
      mkdirSync(join(state, name), { recursive: true, mode: 0o700 })
    }
    return state
  } catch (error) {
    throw error instanceof VerificationError ? error : new VerificationError("unsafe_state", undefined, { cause: error })
  }
}

/** Holds an SQLite file lock. The system releases it when the process ends for any reason. */
function takeLock(state: string): () => void {
  const db = new Database(join(state, "lock.db"), { create: true, readwrite: true })
  try {
    db.run("PRAGMA busy_timeout = 0")
    db.run("BEGIN EXCLUSIVE")
  } catch (error) {
    db.close()
    throw new VerificationError("state_locked", undefined, { cause: error })
  }
  return () => {
    db.run("ROLLBACK")
    db.close()
  }
}

/** Keeps the private detail behind a short code. A full disk must not replace that code. */
function keepDetail(state: string, error: unknown): void {
  try {
    writeFileSync(join(state, "failure.log"), `${Bun.inspect(error)}\n`, { mode: 0o600 })
  } catch {
    // The code still reaches the operator.
  }
}

/** Binds a run to its scope and identity for good, and returns its attempts in order. */
function recordRun(
  state: string, run: string, retry: string | undefined, scope: string, identity: string
): readonly string[] {
  const directory = join(state, "runs", run)
  const plan = join(directory, "plan")
  if (!existsSync(plan)) {
    if (retry !== undefined) throw new VerificationError("unknown_run")
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(`${plan}.new`, `${scope}\n${identity}\n`, { mode: 0o600 })
    renameSync(`${plan}.new`, plan)
  }
  const [savedScope, savedIdentity] = readFileSync(plan, "utf8").split("\n")
  if (savedScope !== scope) throw new VerificationError("run_conflict")
  if (savedIdentity !== identity) throw new VerificationError("inputs_changed")
  const attempts = readdirSync(directory)
    .filter((name) => /^\d+-/.test(name))
    .sort((left, right) => parseInt(left, 10) - parseInt(right, 10))
    .map((name) => name.slice(name.indexOf("-") + 1))
  for (const id of [INITIAL, retry]) {
    if (id === undefined || attempts.includes(id)) continue
    writeFileSync(join(directory, `${attempts.length}-${id}`), "", { flag: "wx", mode: 0o600 })
    attempts.push(id)
  }
  return attempts
}

/** True while the process group that a lost invocation started is still there. */
function stillRunning(log: string): boolean {
  const pid = Number(/^pid (\d+)\n/.exec(readFileSync(log, "utf8"))?.[1])
  if (!(pid > 1)) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

const receiptOf = (log: string, stage: StageId, status: Status, known: Partial<Receipt> = {}): Receipt =>
  ({ stage, exitCode: null, tests: 0, skipped: 0, millis: 0, ...known, status, log })

type Perform = (execution: string, stage: Stage, signal: AbortSignal) => Promise<Receipt>

/** Opens the engine. Recovered executions wait here until `settle` asks for them. */
async function openEngine(state: string, perform: Perform) {
  const offers = new Map<string, PromiseWithResolvers<Stage>>()
  const closing = new AbortController()
  let active: Promise<unknown> = Promise.resolve()

  const offer = (execution: string): PromiseWithResolvers<Stage> => {
    const slot = offers.get(execution) ?? Promise.withResolvers<Stage>()
    offers.set(execution, slot)
    return slot
  }

  /** The action body. It always answers with a receipt, so every ending is stored and replayed. */
  const enter = async (execution: string, id: StageId, interrupted: AbortSignal): Promise<Receipt> => {
    // This process holds the lock, so a program that has a log but no receipt was lost.
    if (existsSync(logFile(state, execution))) return receiptOf(execution, id, "interrupted")
    const stage = await offer(execution).promise
    if (interrupted.aborted) return receiptOf(execution, id, "interrupted")
    const work = perform(execution, stage, AbortSignal.any([interrupted, closing.signal]))
      .catch((error: unknown) => {
        keepDetail(state, error)
        return receiptOf(execution, id, "faulted")
      })
    active = work
    return work
  }

  const register = Interpreter.layer(VerifyStageV1).pipe(
    Layer.provideMerge(
      RunStageV1.toLayer(({ execution, stage }) =>
        Effect.promise((interrupted) => enter(execution, stage, interrupted))
      )
    ),
    Layer.provideMerge(Action.layerImplementations)
  )
  const runtime = ManagedRuntime.make(
    BunRuntime.layerHost({
      filename: join(state, "engine", "engine.db"),
      workspaceRoot: join(state, "workspace"),
      owner: { hostId: ENGINE_HOST }
    }, register).pipe(
      // Engine log lines would mix with the report on standard output.
      Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None"))
    )
  )
  try {
    await runtime.runPromise(Effect.void)
  } catch (error) {
    await runtime.dispose()
    keepDetail(state, error)
    throw new VerificationError("engine_failed", undefined, { cause: error })
  }

  const settle = async (execution: string, stage: Stage, identity: string): Promise<Receipt> => {
    offer(execution).resolve(stage)
    const receipt = await runtime.runPromise(Effect.scoped(
      VerifyStageV1.execute({ execution, stage: stage.id, identity }, { executionId: execution })
    ))
    if (receipt.stage !== stage.id) throw new Error("The stored receipt names another stage")
    return receipt
  }
  const close = async (): Promise<void> => {
    closing.abort()
    await active
    await runtime.dispose()
  }
  return { settle, close }
}

/** Runs or replays one group. It resolves for every verdict and rejects when it gives none. */
export async function verify(options: VerifyOptions, signal: AbortSignal): Promise<Report> {
  const { group, notify = () => {}, retry, run, runner } = options
  const depth = options.depth ?? (group === "formal" ? 4 : 0)
  const depthFits = group === "formal" ? Number.isInteger(depth) && depth >= 4 && depth <= 7 : depth === 0
  const retryFits = retry === undefined || (NAME.test(retry) && retry !== run && retry !== INITIAL)
  if (!NAME.test(run) || !retryFits || !depthFits) throw new VerificationError("invalid_input")

  const studio = realpathSync(options.studio)
  const state = openState(options.state, studio)
  const release = takeLock(state)
  try {
    const files = measure(studio, group)
    const stages = stagesOf(group, depth, studio)
    const env = environmentOf(options.env)
    const settings = Object.entries(env).filter(([name]) => MEANINGFUL.test(name)).sort()
    const identity = sha256(
      JSON.stringify([SOURCE, Bun.version, process.platform, process.arch, stages, settings, files])
    )
    const attempts = recordRun(state, run, retry, `${group} ${depth}`, identity)
    const performed = new Set<string>()

    const unchanged = (): boolean => {
      try {
        return measure(studio, group) === files
      } catch {
        return false
      }
    }

    const perform: Perform = async (execution, stage, stopped) => {
      if (!unchanged()) return receiptOf(execution, stage.id, "drifted")
      notify(stage.id, "running")
      const scratch = mkdtempSync(join(tmpdir(), "studio-verify-"))
      try {
        // From here on the stage counts as started, even if this process dies.
        const log = openSync(logFile(state, execution), "wx", 0o600)
        performed.add(execution)
        try {
          const began = performance.now()
          const outcome = await runner(
            {
              stage: stage.id,
              program: stage.program === "bun" ? process.execPath : stage.program,
              args: stage.args.map((argument) => argument === SCRATCH ? scratch : argument),
              cwd: join(studio, stage.cwd),
              env,
              timeoutMs: stage.minutes * 60_000,
              outputLimit: OUTPUT_LIMIT
            },
            {
              started: (pid) => writeSync(log, `pid ${pid}\n`),
              write: (chunk) => writeSync(log, chunk)
            },
            AbortSignal.any([signal, stopped])
          )
          const { end, exitCode } = outcome
          const known = { exitCode, millis: Math.round(performance.now() - began) }
          if (end !== "exited") return receiptOf(execution, stage.id, end, known)
          const evidence = exitCode === 0 ? evidenceOf(stage, outcome, scratch) : null
          // Neither a pass nor a failure says anything about inputs that moved underneath it.
          if (!unchanged()) return receiptOf(execution, stage.id, "drifted", known)
          if (exitCode !== 0) return receiptOf(execution, stage.id, "failed", known)
          if (evidence === null) return receiptOf(execution, stage.id, "unverified", known)
          return receiptOf(execution, stage.id, "passed", { ...known, ...evidence })
        } finally {
          closeSync(log)
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    }

    const engine = await openEngine(state, perform)
    try {
      const earlier: Receipt[] = []
      /** Uses the first pass of any attempt. Only the newest attempt can start a program. */
      const decide = async (stage: Stage): Promise<StageReport> => {
        for (let attempt = 0; ; attempt += 1) {
          const execution = `${run}-${attempt}-${stage.id}`
          const log = logFile(state, execution)
          const newest = attempt === attempts.length - 1
          if (!newest && !existsSync(log)) continue
          if (signal.aborted) throw new VerificationError("interrupted")
          const receipt = await engine.settle(execution, stage, identity).catch((error: unknown): never => {
            if (signal.aborted) throw new VerificationError("interrupted", undefined, { cause: error })
            keepDetail(state, error)
            throw new VerificationError("engine_failed", undefined, { cause: error })
          })
          if (newest || receipt.status === "passed") return { ...receipt, reused: !performed.has(execution) }
          if (receipt.status === "interrupted" && stillRunning(log)) throw new VerificationError("stage_running")
          earlier.push(receipt)
        }
      }

      const results: StageReport[] = []
      for (const stage of stages) {
        const result = await decide(stage)
        results.push(result)
        notify(stage.id, result.status)
        if (result.status !== "passed") break
      }
      const passed = results.length === stages.length && results.every((result) => result.status === "passed")
      const stopped = passed ? null : results.at(-1)?.stage ?? null
      return { run, group, identity, attempts, passed, stopped, stages: results, earlier }
    } finally {
      await engine.close()
    }
  } catch (error) {
    if (error instanceof VerificationError) throw error
    keepDetail(state, error)
    throw new VerificationError("state_failed", undefined, { cause: error })
  } finally {
    release()
  }
}
