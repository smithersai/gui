/**
 * Replays traces from the Lean model through the production operation ledger.
 *
 *   bun --no-install formal/check-operation.ts [--depth 4]
 *
 * Lean proves properties of its model and prints what the model does in every bounded situation.
 * This program makes the same calls on the real Operations class, then compares each answer and
 * the stored row. It stops at the first disagreement and prints the calls that lead to it.
 */
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type * as Production from "../host/src/operations.ts"

const STUDIO = fileURLToPath(new URL("..", import.meta.url))
const SOURCE = "host/src/operations.ts"
const MODEL = "formal/Operation.lean"

/** Change this only after reviewing the model against the new source. */
const REVIEWED_SHA256 = "cc60d895194b88b339a062c0a624ebf7e957b3e4b2420b15b1bdcc6c6b0b6394"

const TOOLCHAIN = "leanprover/lean4:v4.35.0"
const LEAN_VERSION = "4.35.0"
const LEAN_TIMEOUT_MS = 180_000
const LEAN_OUTPUT_BYTES = 64 * 1024 * 1024
/** Nothing listens here, so elan cannot download a toolchain that is missing. */
const CLOSED_PROXY = "http://127.0.0.1:1"

const QUICK_DEPTH = 4
const MAX_DEPTH = 7
const MEMORY = ":memory:"

const THEOREMS = [
  "grant_once",
  "delivery_follows_settlement",
  "stale_refused",
  "fenced_forever",
  "settlement_final",
  "unknown_needs_evidence",
  "silence_is_ambiguous",
  "progress_witness",
  "lost_acknowledgement_witness",
  "repeated_recovery_witness"
]
const STANDARD_AXIOMS = new Set(["propext", "Quot.sound", "Classical.choice"])
/** These could make the compiled oracle differ from the definitions that the proofs cover. */
const ESCAPES = /\b(?:sorry|axiom|unsafe|partial|opaque|implemented_by|extern|csimp|native_decide)\b/

/** Production must show each of these at least once, or the run proves too little. */
const REQUIRED: Record<string, readonly string[]> = {
  prepare: ["created", "repeated", "equivalent"],
  admit: ["granted", "settled", "unknown", "refused:scope_conflict"],
  accept: ["recorded", "refused:stale_owner", "refused:reference_conflict", "refused:settlement_conflict"],
  settle: ["recorded", "refused:stale_owner", "refused:wrong_claim", "refused:settlement_conflict"],
  recover: ["claimed", "settled", "refused:not_admitted"],
  reconcile: ["recorded", "refused:stale_owner", "refused:wrong_claim", "refused:settlement_conflict"],
  deliver: ["recorded", "refused:not_settled"],
  lost: ["granted", "claimed", "recorded"],
  rolled_back: ["granted", "claimed", "recorded"],
  state: ["prepared", "dispatching", "unknown", "succeeded", "failed", "absent"]
}

const ID = "call-1"
const SCOPE = { task: "task-1", revision: 3 }
const INTENT: Production.Intent = { id: ID, ...SCOPE, effect: "apply-branch", input: { branch: "slug" } }

type Fate = "returned" | "lost" | "rolled_back"

type Call =
  | [kind: "prepare", sameId: boolean]
  | [kind: "admit", inScope: boolean, owner: string]
  | [kind: "accept", owner: string, fence: number, ref: string]
  | [kind: "settle", owner: string, fence: number, outcome: "succeeded" | "failed", receipt: string]
  | [kind: "recover", owner: string]
  | [
      kind: "reconcile",
      owner: string,
      fence: number,
      outcome: "succeeded" | "failed" | "absent",
      receipt: string | null,
      evidence: string
    ]
  | [kind: "deliver"]

interface World {
  readonly state: string
  readonly owner: string | null
  readonly fence: number
  readonly providerRef: string | null
  readonly receipt: string | null
  readonly evidence: string | null
  readonly delivered: boolean
  /** Grants that committed since the operation was prepared. */
  readonly grants: number
}

interface View extends World {
  /** What the caller heard. */
  readonly answer: string
  /** Whether any stored column changed, including the timestamps that the model leaves out. */
  readonly changed: boolean
  /** Whether the operation in the answer equals the stored one. */
  readonly echoed: boolean
}

const FIELDS = [
  "answer", "changed", "echoed", "state", "owner", "fence",
  "providerRef", "receipt", "evidence", "delivered", "grants"
] as const satisfies readonly (keyof View)[]

interface Step {
  readonly call: Call
  readonly fate: Fate
  readonly expected: View
}

type Trace = readonly Step[]

interface Oracle {
  readonly witnesses: ReadonlyMap<string, Trace>
  /** Shortest paths come first, so the first disagreement is also a short one. */
  readonly traces: readonly Trace[]
  readonly worlds: number
}

interface Disagreement {
  readonly trace: Trace
  readonly index: number
  readonly problems: readonly string[]
}

interface Answer {
  readonly answer: string
  readonly operation: Production.Operation | null
}

interface StoredRow {
  readonly state: string
  readonly owner: string | null
  readonly fence: number
  readonly provider_ref: string | null
  readonly receipt: string | null
  readonly evidence: string | null
  readonly delivered_at: number | null
}

interface Store {
  readonly file: string
  db: Database
  ops: Production.Operations
}

type Coverage = Map<string, number>

class CheckFailure extends Error {}

function fail(message: string): never {
  throw new CheckFailure(message)
}

/** Loaded only after its hash has been checked. */
let production: typeof Production

function chosenDepth(args: readonly string[]): number {
  if (args.length === 0) return QUICK_DEPTH
  const depth = args.length === 2 && args[0] === "--depth" ? Number(args[1]) : Number.NaN
  if (!Number.isInteger(depth) || depth < QUICK_DEPTH || depth > MAX_DEPTH) {
    fail(`Usage is bun --no-install formal/check-operation.ts [--depth ${QUICK_DEPTH}..${MAX_DEPTH}]`)
  }
  return depth
}

function reviewSources(): void {
  const found = createHash("sha256").update(readFileSync(join(STUDIO, SOURCE))).digest("hex")
  if (found !== REVIEWED_SHA256) {
    fail(`${SOURCE} changed since the model was reviewed
  reviewed ${REVIEWED_SHA256}
  found    ${found}
Compare ${MODEL} with the change, then update REVIEWED_SHA256.`)
  }
  const escape = ESCAPES.exec(readFileSync(join(STUDIO, MODEL), "utf8"))
  if (escape !== null) fail(`${MODEL} uses "${escape[0]}", which this check does not accept`)
}

function runLean(depth: number): { stdout: string; stderr: string } {
  const env: Record<string, string> = {}
  for (const key of ["PATH", "HOME", "ELAN_HOME", "TMPDIR"]) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  for (const key of ["http_proxy", "https_proxy", "all_proxy"]) {
    env[key] = CLOSED_PROXY
    env[key.toUpperCase()] = CLOSED_PROXY
  }
  const result = spawnSync("lean", [`+${TOOLCHAIN}`, "--run", MODEL, String(depth)], {
    cwd: STUDIO,
    env,
    encoding: "utf8",
    timeout: LEAN_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: LEAN_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"]
  })
  const stdout = result.stdout ?? ""
  const stderr = result.stderr ?? ""
  if (result.error || result.signal || result.status !== 0) {
    const reason = result.error?.message ??
      (result.signal ? `signal ${result.signal}` : `exit code ${result.status}`)
    const messages = `${stdout}\n${stderr}`.split("\n").filter((line) => line !== "" && !line.startsWith("[\""))
    fail([`Lean did not finish (${reason})`, ...messages.slice(0, 60)].join("\n"))
  }
  return { stdout, stderr }
}

/** Reads the `#print axioms` reports. An unfinished proof would show up here as sorryAx. */
function auditAxioms(output: string): string[] {
  const reports = new Map<string, string[]>()
  const report = /Operation\.(\w+)\W? (?:does not depend on any axioms|depends on axioms:\s*\[([^\]]*)\])/g
  for (const [, theorem = "", axioms = ""] of output.matchAll(report)) {
    reports.set(theorem, axioms.split(",").map((axiom) => axiom.trim()).filter((axiom) => axiom !== ""))
  }
  const used = new Set<string>()
  for (const theorem of THEOREMS) {
    const axioms = reports.get(theorem) ?? fail(`Lean did not report the axioms behind ${theorem}`)
    for (const axiom of axioms) {
      if (!STANDARD_AXIOMS.has(axiom)) fail(`${theorem} depends on the unexpected axiom ${axiom}`)
      used.add(axiom)
    }
  }
  return [...used].sort()
}

type RawWorld = [
  state: string,
  owner: string | null,
  fence: number,
  providerRef: string | null,
  receipt: string | null,
  evidence: string | null,
  delivered: boolean,
  grants: number
]
type RawStep = [call: Call, fate: Fate, answer: string, changed: boolean, world: RawWorld]

function decodeWorld(raw: RawWorld): World {
  const [state, owner, fence, providerRef, receipt, evidence, delivered, grants] = raw
  return { state, owner, fence, providerRef, receipt, evidence, delivered, grants }
}

function decodeStep([call, fate, answer, changed, world]: RawStep): Step {
  return { call, fate, expected: { answer, changed, echoed: true, ...decodeWorld(world) } }
}

/** Reads the oracle's lines and skips Lean's own messages. The closing line must match the counts. */
function readOracle(stdout: string): Oracle {
  const witnesses = new Map<string, Trace>()
  const traces: Trace[] = []
  let worlds = 0
  let prepared: Step | undefined
  let prefix: Trace | undefined
  let ended = false
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("[\"")) continue
    if (ended) fail("Lean printed more data after its closing line")
    const [kind, ...data] = JSON.parse(line)
    if (kind === "lean") {
      if (data[0] !== LEAN_VERSION) fail(`Lean ${LEAN_VERSION} is required and ${data[0]} answered`)
      const expected = { answer: "created", changed: true, echoed: true, ...decodeWorld(data[1]) }
      prepared = { call: ["prepare", true], fate: "returned", expected }
    } else if (prepared === undefined) {
      fail("Lean printed a trace before its version")
    } else if (kind === "witness") {
      witnesses.set(data[0], [prepared, ...data[1].map(decodeStep)])
    } else if (kind === "prefix") {
      prefix = [prepared, ...data[0].map(decodeStep)]
      worlds++
    } else if (kind === "last" && prefix !== undefined) {
      traces.push([...prefix, decodeStep(data[0])])
    } else if (kind === "end") {
      const counts = [witnesses.size, worlds, traces.length]
      if (counts.some((count, index) => count === 0 || count !== data[index])) {
        fail(`Lean announced ${data.join(", ")} items and ${counts.join(", ")} arrived`)
      }
      ended = true
    } else {
      fail(`Lean printed an unexpected ${String(kind)} line`)
    }
  }
  if (!ended) fail("Lean stopped before its closing line")
  return { witnesses, traces, worlds }
}

/** Never repeats a value, so any write that touches a timestamp becomes visible. */
let clock = 0

function connect(file: string): Store {
  const db = new Database(file, { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA synchronous = FULL")
  const ops = new production.Operations(db, () => ++clock)
  ops.install()
  return { file, db, ops }
}

/** Closes a file database and reads it back through a new connection. */
function reopen(store: Store): void {
  if (store.file === MEMORY) return
  store.db.close()
  const { db, ops } = connect(store.file)
  store.db = db
  store.ops = ops
}

function decision(result: Production.Admission | Production.Recovery): Answer {
  if (!("claim" in result)) return { answer: result.kind, operation: result.operation }
  const { id, owner, fence } = result.claim
  if (id !== ID) throw new Error("the claim names another operation")
  return { answer: `${result.kind}:${owner}:${fence}`, operation: result.operation }
}

/** Makes one real call and describes its answer in the model's words. */
function perform(ops: Production.Operations, call: Call): Answer {
  try {
    switch (call[0]) {
      case "prepare": {
        const { outcome, operation } = ops.prepare(call[1] ? INTENT : { ...INTENT, id: "call-2" })
        return { answer: outcome, operation }
      }
      case "admit": {
        const [, inScope, owner] = call
        return decision(ops.admit(ID, inScope ? SCOPE : { ...SCOPE, revision: SCOPE.revision + 1 }, owner))
      }
      case "accept": {
        const [, owner, fence, ref] = call
        return { answer: "recorded", operation: ops.accept({ id: ID, owner, fence }, ref) }
      }
      case "settle": {
        const [, owner, fence, outcome, receipt] = call
        return { answer: "recorded", operation: ops.settle({ id: ID, owner, fence }, { outcome, receipt }) }
      }
      case "recover":
        return decision(ops.recover(ID, call[1]))
      case "reconcile": {
        const [, owner, fence, outcome, receipt, evidence] = call
        const finding: Production.Finding = outcome === "absent"
          ? { outcome, evidence }
          : { outcome, evidence, receipt: receipt ?? fail("Lean printed a result without a receipt") }
        return { answer: "recorded", operation: ops.reconcile({ id: ID, owner, fence }, finding) }
      }
      case "deliver":
        return { answer: "recorded", operation: ops.deliver(ID) }
      default:
        return fail(`Lean printed an unknown call ${JSON.stringify(call)}`)
    }
  } catch (error) {
    if (error instanceof production.OperationError) return { answer: `refused:${error.code}`, operation: null }
    throw error
  }
}

/** Runs a call to its end and then rolls back the transaction around it. */
function rollBack(db: Database, work: () => Answer): Answer {
  const interruption = new Error("interrupted before commit")
  const answers: Answer[] = []
  try {
    db.transaction(() => {
      answers.push(work())
      throw interruption
    })()
  } catch (error) {
    if (error !== interruption) throw error
  }
  const [answer] = answers
  if (answer === undefined) throw new Error("the interrupted call never ran")
  return answer
}

/** Reads the table directly, because the public API does not show the fence. */
function storedRow(db: Database): StoredRow {
  const [row, ...others] = db.query<StoredRow, []>("SELECT * FROM studio_op").all()
  if (row === undefined || others.length > 0) {
    throw new Error(`expected one stored operation and found ${others.length + (row === undefined ? 0 : 1)}`)
  }
  return row
}

function count(coverage: Coverage, key: string): void {
  coverage.set(key, (coverage.get(key) ?? 0) + 1)
}

/** Runs one trace from an empty table and returns the first step where the two sides differ. */
function replay(trace: Trace, store: Store, coverage: Coverage): Disagreement | null {
  let index = 0
  try {
    store.db.query("DELETE FROM studio_op").run()
    let before = ""
    let grants = 0
    for (const { call, fate, expected } of trace) {
      const work = (): Answer => perform(store.ops, call)
      const { answer, operation } = fate === "rolled_back" ? rollBack(store.db, work) : work()
      if (fate !== "rolled_back" && answer.startsWith("granted")) grants++
      reopen(store)

      const row = storedRow(store.db)
      const after = JSON.stringify(row)
      const heard = fate === "returned"
      const actual: View = {
        answer: heard ? answer : "no answer",
        changed: after !== before,
        echoed: !heard || operation === null || Bun.deepEquals(operation, store.ops.get(ID)),
        state: row.state,
        owner: row.owner,
        fence: row.fence,
        providerRef: row.provider_ref,
        receipt: row.receipt,
        evidence: row.evidence,
        delivered: row.delivered_at !== null,
        grants
      }
      const problems = FIELDS.filter((field) => actual[field] !== expected[field]).map((field) =>
        `${field} was ${JSON.stringify(actual[field])} and the model says ${JSON.stringify(expected[field])}`)
      if (problems.length > 0) return { trace, index, problems }

      const word = answer.replace(/^(granted|claimed):.*$/, "$1")
      count(coverage, `${call[0]} ${word}`)
      count(coverage, `${fate} ${word}`)
      count(coverage, `state ${row.state}`)
      before = after
      index++
    }
    return null
  } catch (error) {
    return { trace, index, problems: [`threw ${error instanceof Error ? error.message : String(error)}`] }
  }
}

function describe({ trace, index, problems }: Disagreement, place: string): string {
  const steps = trace.slice(0, index + 1)
  return [
    `Production and the model disagree ${place}`,
    ...steps.map(({ call, fate, expected }, n) =>
      `  ${n}  ${JSON.stringify(call)} ${fate}, model answers ${expected.answer}`),
    ...problems.map((problem) => `     ${problem}`),
    "Counterexample as JSON",
    JSON.stringify(steps.map(({ call, fate }) => [call, fate]))
  ].join("\n")
}

function requireAgreement(trace: Trace, store: Store, coverage: Coverage, place: string): void {
  const found = replay(trace, store, coverage)
  if (found !== null) fail(describe(found, place))
}

function replayWitnessesOnDisk(witnesses: Oracle["witnesses"], coverage: Coverage): void {
  const directory = mkdtempSync(join(tmpdir(), "studio-formal-"))
  try {
    for (const [name, trace] of witnesses) {
      const store = connect(join(directory, `${name}.db`))
      try {
        requireAgreement(trace, store, coverage, `in the ${name} witness on disk`)
      } finally {
        store.db.close()
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Alters one expected field at a time. The comparison must name exactly that field and step. */
function requireDetection(trace: Trace, store: Store): void {
  const last = trace.length - 1
  for (const field of FIELDS) {
    const altered = trace.map((step, index) =>
      index === last ? { ...step, expected: { ...step.expected, [field]: "altered" } } : step)
    const found = replay(altered, store, new Map())
    const exact = found?.index === last && found.problems.length === 1 &&
      found.problems[0]?.startsWith(`${field} was `)
    if (!exact) fail(`A wrong expectation for ${field} went unnoticed`)
  }
}

function requireCoverage(coverage: Coverage): void {
  const missing = Object.entries(REQUIRED)
    .flatMap(([group, words]) => words.map((word) => `${group} ${word}`))
    .filter((key) => !coverage.has(key))
  if (missing.length > 0) fail(["These cases never ran", ...missing.map((key) => `  ${key}`)].join("\n"))
}

async function main(): Promise<void> {
  const depth = chosenDepth(process.argv.slice(2))
  reviewSources()
  const { stdout, stderr } = runLean(depth)
  const axioms = auditAxioms(`${stdout}\n${stderr}`)
  const oracle = readOracle(stdout)
  production = await import("../host/src/operations.ts")

  const coverage: Coverage = new Map()
  replayWitnessesOnDisk(oracle.witnesses, coverage)
  const memory = connect(MEMORY)
  try {
    for (const trace of oracle.traces) requireAgreement(trace, memory, coverage, "in memory")
    const sample = oracle.witnesses.get("lost-acknowledgement") ??
      fail("Lean did not print the lost-acknowledgement witness")
    requireDetection(sample, memory)
  } finally {
    memory.db.close()
  }
  requireCoverage(coverage)

  const steps = oracle.traces.reduce((sum, trace) => sum + trace.length, 0)
  console.log(`Lean ${LEAN_VERSION} accepted ${THEOREMS.length} theorems (axioms ${axioms.join(", ") || "none"})`)
  console.log(`Source ${REVIEWED_SHA256.slice(0, 12)} matches the reviewed revision`)
  console.log(`${oracle.witnesses.size} witnesses agree on disk with a reopen after every call`)
  console.log(`${oracle.traces.length} traces agree to depth ${depth} from ${oracle.worlds} worlds (${steps} calls)`)
  console.log(`${FIELDS.length} of ${FIELDS.length} altered expectations were detected`)
  for (const [group, words] of Object.entries(REQUIRED)) {
    console.log(`  ${group}  ${words.map((word) => `${word} ${coverage.get(`${group} ${word}`)}`).join(", ")}`)
  }
  console.log("PASS")
}

try {
  await main()
} catch (error) {
  if (!(error instanceof CheckFailure)) throw error
  console.error(error.message)
  console.error("FAIL")
  process.exitCode = 1
}
