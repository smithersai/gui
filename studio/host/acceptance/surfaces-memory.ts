/**
 * Measures the peak memory of the Surface runner while hostile flows try to expand what they read.
 * It needs macOS. Run it from `studio/host`.
 *
 *   bun --no-install acceptance/surfaces-memory.ts [--rounds 20] [--limit-mib 256] [--case NAME]...
 *       [--bun PATH] [--entry PATH]
 *   bun --no-install acceptance/surfaces-memory.ts --delayed [--rounds 3] [--limit-mib 256]
 *       [--bun PATH] [--entry PATH]
 *
 * What is measured
 * - The real runner in its own process, started with the same words, folder and environment as the
 *   app starts it. `--bun` and `--entry` name the ones of an installed app instead of this checkout.
 * - Bun's just-in-time compiler is off in it, as in the app. `SETTINGS` says so, and the JSON line
 *   repeats it as `settings`.
 * - The two lifetime peaks that the kernel keeps and `/usr/bin/time -l` prints once the process has
 *   ended. Nothing is sampled, so no short spike is missed. `rss` counts every resident page, also
 *   those of Bun's own program file. `footprint` is what Activity Monitor calls Memory.
 * - The larger of both must stay below the limit.
 *
 * What runs
 * - Every case is an installed flow within the limits of a bundle and a call, near the largest that
 *   each allows. All cases of a round are sent at once, and the rounds share one process, so what a
 *   flow leaves behind adds up. Two runs with different `--rounds` show whether memory grows.
 * - Each flow must end with the sentence of the limit that it aims at. Any other end is a surprise and
 *   fails the run, because then the measurement says nothing about that limit.
 * - `control` is the same number of rounds of one small flow in a process of its own. The difference is
 *   the cost of the hostile flows.
 *
 * What `--delayed` runs instead
 * - In each round seven flows with the largest calls and declarations ask for a command and wait for longer
 *   than a flow may keep its turn. An eighth does not fit beside them and fails. All hostile cases end
 *   meanwhile. Then all seven questions are answered at once, and each flow must end with its own answer.
 * - After the rounds this script takes the write lock of the engine's store while three questions are open.
 *   The next flow cannot go on and keeps its turn. The runner must refuse it and end by itself with code 1.
 * - The lock is given back and a second runner gets every open call again. It must ask the same three
 *   questions, end every flow, and then run all hostile cases once more.
 * - This script stands in for the app and the person: it sends the lines, keeps the first answer to each
 *   question and starts the second runner. The runners, their store, its lock and all of the waiting are
 *   real, and no limit is shortened. Both peaks of both runners must stay below the limit.
 *
 * Standard output carries one JSON line. The exit code is 0 below the limit, 1 above it or after a
 * surprise, and 2 when nothing was measured. All files live in a temporary folder that is removed.
 */
import { Database } from "bun:sqlite"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { canonicalHash, CROWDED, executionId, type Out, SLOW } from "../surfaces/runner.ts"
import { HOLD_MS, STOP_MS } from "../surfaces/turns.ts"

const MIB = 1024 * 1024
export const LIMIT_MIB = 256
/**
 * Settings of Bun that the app gives the runner and no other process. They are the same as `SETTINGS` in
 * crates/app/src/surfaces/process.rs, and a test compares the two.
 */
export const SETTINGS: Readonly<Record<string, string>> = { BUN_JSC_useJIT: "false" }
const ENTRY = fileURLToPath(new URL("../src/main.ts", import.meta.url))
/** How long a runner may take to start and end, and for each round. */
const START_MS = 60_000
const ROUND_MS = 10_000
/** How long the person takes to answer. By then a flow that kept its turn would have been told to stop. */
export const DELAY_MS = HOLD_MS + 1_000
/** How long a runner may take to end by itself once its store stands still. */
export const STALL_MS = HOLD_MS + STOP_MS + 10_000
/** The largest file that a flow reads. Each quote takes two bytes once it is written as JSON. */
const NOTES = "\"".repeat(64 * 1024)

const LARGE = "The result is larger than 256 KiB."
const LONG_TEXT = "Joined text is longer than 64 KiB."
const NO_FUEL = "The patch ran out of fuel. Simplify the flow or its data."

export interface Case {
  readonly name: string
  readonly input: unknown
  readonly schema?: unknown
  readonly success: readonly unknown[]
  /** The sentence that the flow must fail with, or null when it must succeed. */
  readonly reason: string | null
  /** Whether it asks for a command once it has read the notes. */
  readonly asks?: boolean
  readonly failure?: readonly unknown[]
}

const times = <T>(count: number, value: T): readonly T[] => Array.from({ length: count }, () => value)
const add = (value: unknown, path = "/x"): readonly unknown[] => [{ op: "add", path, value }]
const ROWS = {
  type: "object",
  properties: { rows: { type: "array", items: { type: "object", properties: { a: { type: "integer" } } } } }
}
const TEXT = { type: "object", properties: { text: { type: "string", maxLength: 1_000_000 } } }

export const control: Case = { name: "control", input: {}, success: add({ $step: "/notes/bytes" }), reason: null }

export function hostile(): readonly Case[] {
  const read = { $step: "/notes/text" }
  // Each level writes its list as JSON, which doubles the backslashes. One becomes 49 KiB.
  let nested: unknown = "\\"
  for (let level = 0; level < 14; level++) nested = { $concat: [[nested]] }
  return [
    // 1.2 GiB if every read were copied, and the same as one text.
    { name: "copies", input: {}, success: add(times(20_000, read)), reason: LARGE },
    { name: "joined", input: {}, success: add({ $concat: times(20_000, read) }), reason: LONG_TEXT },
    // 47 MiB of text from 220 KiB, kept by the patch or passed into another text.
    { name: "expanded", input: {}, success: add(times(1_000, nested)), reason: LARGE },
    { name: "nested", input: {}, success: add({ $concat: [times(1_000, nested)] }), reason: NO_FUEL },
    { name: "paths", input: { x: "x" }, success: add(0, `/${"{input.x}".repeat(60_000)}`), reason: NO_FUEL },
    // Calls of almost 1 MiB: many small objects, and one text beyond Latin-1. Each is read 100 times.
    {
      name: "rows", input: { rows: times(120_000, { a: 0 }) }, schema: ROWS,
      success: add(times(100, { $input: "" })), reason: NO_FUEL
    },
    {
      name: "text", input: { text: "測".repeat(330_000) }, schema: TEXT,
      success: add(times(100, { $input: "/text" })), reason: LARGE
    },
    // A declaration of almost 1 MiB, the largest bundle.
    { name: "declaration", input: {}, success: times(64, add(times(1_800, { a: 0 }))).flat(), reason: NO_FUEL }
  ]
}

/**
 * Flows that wait for a person with about as much as a call and a bundle can hold. Each ends with what its own
 * answer said and `last` of its own input, so an answer or an input of another flow would show.
 */
export function asking(): readonly Case[] {
  const shared = { asks: true, success: add({ $concat: [{ $step: "/tests/log" }, " · ", { $input: "/last" }] }), reason: null }
  return [
    { ...shared, name: "asking-rows", input: { rows: times(120_000, { a: 0 }), last: "rows" }, schema: ROWS },
    { ...shared, name: "asking-text", input: { text: "測".repeat(330_000), last: "text" }, schema: TEXT },
    {
      ...shared, name: "asking-declaration", input: { last: "declaration" },
      failure: times(64, add(times(1_800, { a: 0 }))).flat()
    }
  ]
}

/** The lifetime peaks of one process, in bytes. */
export interface Peak {
  readonly rss: number
  readonly footprint: number
}

/** Reads the last lines of `/usr/bin/time -l`. Null when it printed no peaks, for example in a sandbox. */
export function peakOf(report: string): Peak | null {
  const last = (label: string): number =>
    Number([...report.matchAll(new RegExp(`^ *(\\d+) +${label}$`, "gm"))].at(-1)?.[1] ?? Number.NaN)
  const [rss, footprint] = [last("maximum resident set size"), last("peak memory footprint")]
  return rss > 0 && footprint > 0 ? { rss, footprint } : null
}

/** Installs each case as a layout of its own, as the app would after a person approved it. */
function install(home: string, cases: readonly Case[]): ReadonlyMap<string, string> {
  const surfaces = join(home, "app", "surfaces")
  const hashes = new Map<string, string>()
  for (const { asks, failure, name, schema, success } of cases) {
    const question = { id: "tests", run: "terminal.run", title: "Test the local checkout", command: ["bun", "test"] }
    const flow = {
      flow: 1, id: "checks", title: "Measure", ...(schema === undefined ? {} : { input: schema }),
      steps: [{ id: "notes", run: "files.read", title: "Read the notes", path: "NOTES.md" }, ...(asks === true ? [question] : [])],
      success, ...(failure === undefined ? {} : { failure })
    }
    // The runner hashes the manifest and never reads it.
    const files = new Map([["surface.json", Buffer.from("{}")], ["flows/checks.json", Buffer.from(JSON.stringify(flow))]])
    const hash = canonicalHash(files)
    mkdirSync(join(surfaces, "installed", hash, "flows"), { recursive: true, mode: 0o700 })
    for (const [path, bytes] of files) writeFileSync(join(surfaces, "installed", hash, path), bytes, { mode: 0o600 })
    hashes.set(name, hash)
  }
  const runs = new Set(cases.filter(({ asks }) => asks === true).map(({ name }) => name))
  const listed = [...hashes].map(([id, hash]) => ({
    id, hash, grants: runs.has(id) ? ["files.read", "terminal.run"] : ["files.read"], develop: false
  }))
  writeFileSync(join(surfaces, "lock.json"), JSON.stringify({ version: 1, surfaces: listed }), { mode: 0o600 })
  return hashes
}

/** A private folder of the app with these cases installed, and a checkout with the notes. */
function prepare(cases: readonly Case[]) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "studio-surfaces-memory-")))
  const [home, workspace] = [join(folder, "home"), join(folder, "checkout")]
  mkdirSync(workspace)
  writeFileSync(join(workspace, "NOTES.md"), NOTES)
  return { home, workspace, hashes: install(home, cases), clean: () => rmSync(folder, { recursive: true, force: true }) }
}

/** One runner process, and `time` around it on macOS. */
interface Started {
  readonly write: (line: unknown) => void
  /** Closes its input, so it ends by itself. */
  readonly finish: () => void
  /** Settles with its exit code. */
  readonly ended: Promise<number | null>
  /** Fails as soon as it has ended. */
  readonly lost: Promise<never>
  readonly kill: () => void
  /** What the runner and `time` wrote on standard error. */
  readonly errors: () => string
}

interface Launch {
  readonly bun: string
  readonly entry: string
  readonly home: string
  /** After this long it is killed. */
  readonly lastsMs: number
  readonly hear: (message: Out) => void
}

/** Starts a runner as the app starts it. */
function launch({ bun, entry, hear, home, lastsMs }: Launch): Started {
  const runner = [bun, "--no-install", "--no-env-file", entry, "surfaces", "--home", home]
  const [program = "", ...args] = process.platform === "darwin" ? ["/usr/bin/time", "-l", ...runner] : runner
  const passed = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG"].flatMap((name) => {
    const value = process.env[name]
    return value === undefined ? [] : [[name, value]]
  }))
  // `time` hands these on to the runner unchanged.
  const env = { ...passed, ...SETTINGS }
  // The runner is a child of `time`. Their own process group ends both of them.
  const child = spawn(program, args, { cwd: home, env, detached: true, stdio: ["pipe", "pipe", "pipe"] })
  let errors = ""
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    errors = `${errors}${text}`.slice(-16_384)
  })
  // A runner that is gone shows as an early end below.
  child.stdin.on("error", () => undefined)
  let running = true
  const ended = new Promise<number | null>((done) => {
    const finish = (code: number | null): void => {
      running = false
      done(code)
    }
    child.once("close", finish)
    child.once("error", () => finish(null))
  })
  const end = (): void => {
    try {
      if (running && child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
    } catch {
      // The group is already gone.
    }
  }
  const timer = setTimeout(end, lastsMs)
  const lost = ended.then((): never => {
    throw new Error(`The runner ended before its flows did.\n${errors}`)
  })
  lost.catch(() => undefined)
  createInterface({ input: child.stdout }).on("line", (line) => hear(JSON.parse(line) as Out))
  return {
    write: (line) => void child.stdin.write(`${JSON.stringify(line)}\n`),
    finish: () => void child.stdin.end(),
    ended, lost,
    kill: () => {
      clearTimeout(timer)
      end()
    },
    errors: () => errors
  }
}

export interface Options {
  readonly cases: readonly Case[]
  readonly rounds: number
  readonly bun?: string | undefined
  readonly entry?: string | undefined
}

export interface Report {
  readonly flows: number
  /** Null outside macOS, and when the system did not tell. */
  readonly peak: Peak | null
  /** Flows that did not end as their case says. */
  readonly surprises: readonly string[]
}

/** Runs every case `rounds` times in one runner process and waits for that process to end. */
export async function measure({ bun = process.execPath, cases, entry = ENTRY, rounds }: Options): Promise<Report> {
  const { clean, hashes, home, workspace } = prepare(cases)
  const waiting = new Map<string, (message: Out) => void>()
  const runner = launch({
    bun, entry, home, lastsMs: START_MS + rounds * ROUND_MS, hear: (message) => {
      if ("execution" in message) waiting.get(message.execution)?.(message)
    }
  })
  const surprises: string[] = []
  const send = ({ input, name, reason }: Case, seq: number): Promise<void> => {
    const instance = `${name}@global`
    const execution = executionId(instance, 0, seq)
    const answered = new Promise<void>((done) => waiting.set(execution, (message) => {
      waiting.delete(execution)
      const fair = message.t === "done" && (reason === null ? message.ok : !message.ok && message.reason === reason)
      if (!fair) surprises.push(`${name}: ${short(message)}`)
      done()
    }))
    runner.write({
      t: "call", execution, instance, surface: name, hash: hashes.get(name), flow: "checks", base: 0, seq, input, task: null,
      workspace
    })
    return answered
  }
  try {
    for (let seq = 1; seq <= rounds; seq++) {
      await Promise.race([Promise.all(cases.map((each) => send(each, seq))), runner.lost])
    }
    runner.finish()
    const code = await runner.ended
    if (code !== 0) throw new Error(`The runner ended with code ${code}.\n${runner.errors()}`)
    return { flows: rounds * cases.length, peak: peakOf(runner.errors()), surprises }
  } finally {
    runner.kill()
    clean()
  }
}

const short = (message: Out): string => JSON.stringify(message).slice(0, 300)

/**
 * Takes the write lock of the engine's store from outside the runner, as any other program of this user could.
 * It is SQLite's own lock, so the engine really waits for it. Returns what gives the lock back.
 */
export async function holdStore(home: string): Promise<() => void> {
  const file = join(home, "app", "surfaces", "engine", "state", "engine.db")
  const store = new Database(file, { create: false, readwrite: true })
  // Waiting inside SQLite would stop this process, and a test runs the engine in the same one.
  store.run("PRAGMA busy_timeout = 0")
  for (let tries = 1;; tries++) {
    try {
      store.run("BEGIN IMMEDIATE")
      break
    } catch (error) {
      if (tries === 1_000) {
        store.close()
        throw error
      }
      await Bun.sleep(5)
    }
  }
  let held = true
  return () => {
    if (!held) return
    held = false
    store.run("ROLLBACK")
    store.close()
  }
}

/** What the app remembers of a call that no runner has ended: who asked last, and the person's first answer. */
interface Pending {
  readonly each: Case
  readonly line: { readonly execution: string } & Readonly<Record<string, unknown>>
  readonly ended: PromiseWithResolvers<Out>
  asked: PromiseWithResolvers<void>
  /** The number of the runner that asked last, or 0. */
  askedBy: number
  answer: { readonly log: string } & Readonly<Record<string, unknown>> | null
}

export interface DelayedReport {
  readonly flows: number
  /** How many commands the person let run. Each question counts once, however many runners asked it. */
  readonly commands: number
  /** The shortest time that the questions of a round were open before the person answered. */
  readonly waitedMs: number
  /** How long the first runner lived on after its store stood still. */
  readonly stalledMs: number
  /** The runner whose store stood still, and the one that took over. */
  readonly runners: ReadonlyArray<{ readonly code: number | null; readonly peak: Peak | null }>
  readonly surprises: readonly string[]
}

/** Lets flows wait for a person and for the engine, and a second runner take over. The top of this file has the steps. */
export async function measureDelayed(
  { bun = process.execPath, entry = ENTRY, rounds }: Omit<Options, "cases">
): Promise<DelayedReport> {
  const [cases, questions] = [hostile(), asking()]
  const named = (name: string): Case => {
    const found = [...cases, ...questions].find((each) => each.name === name)
    if (found === undefined) throw new Error(`There is no case ${name}.`)
    return found
  }
  // These take about 7.5 of the 8 MiB that all open questions may keep, so no further one of their size fits.
  const seven = [...questions, ...questions, named("asking-rows")]
  const crowded: Case = { ...named("asking-text"), name: "asking-crowded", reason: CROWDED }
  const { clean, hashes, home, workspace } = prepare([...questions, crowded, ...cases, control])
  const open = new Map<string, Pending>()
  const surprises: string[] = []
  const runners: Array<DelayedReport["runners"][number]> = []
  let [commands, flows] = [0, 0]

  const start = (by: number, lastsMs: number): Started => launch({
    bun, entry, home, lastsMs, hear: (message) => {
      if (!("execution" in message)) return
      const flow = open.get(message.execution)
      if (flow === undefined) {
        surprises.push(`after its end: ${short(message)}`)
      } else if (message.t === "ask") {
        // One runner asks once. The next one asks again, and then the person's first answer goes back.
        if (flow.askedBy === by || flow.each.asks !== true || flow.each.reason !== null) {
          surprises.push(`${flow.each.name}: runner ${by} asked: ${short(message)}`)
        }
        flow.askedBy = by
        flow.asked.resolve()
        if (flow.answer !== null) runner.write(flow.answer)
      } else {
        open.delete(message.execution)
        flow.ended.resolve(message)
      }
    }
  })
  const send = (each: Case): Pending => {
    flows += 1
    const instance = `${each.name}@${flows}`
    const execution = executionId(instance, 0, flows)
    const flow: Pending = {
      each, ended: Promise.withResolvers<Out>(), asked: Promise.withResolvers<void>(), askedBy: 0, answer: null,
      line: {
        t: "call", execution, instance, surface: each.name, hash: hashes.get(each.name), flow: "checks", base: 0, seq: flows,
        input: each.input, task: null, workspace
      }
    }
    open.set(execution, flow)
    runner.write(flow.line)
    return flow
  }
  /** The person clicks Run, and the command ends well. */
  const answer = (flow: Pending): void => {
    commands += 1
    flow.answer = {
      t: "answer", execution: flow.line.execution, step: "tests", approved: true, exit: 0, log: `Terminal ${commands} · exit 0`
    }
    runner.write(flow.answer)
  }
  const all = (waits: ReadonlyArray<Promise<unknown>>): Promise<unknown> => Promise.race([Promise.all(waits), runner.lost])
  const asked = (waiting: readonly Pending[]): Promise<unknown> => all(waiting.map((flow) => flow.asked.promise))
  /** Waits for flows to end and notes each one that ended in another way than its case says. */
  const settle = async (waiting: readonly Pending[]): Promise<void> => {
    await all(waiting.map(async ({ answer, each, ended }) => {
      const message = await ended.promise
      const { asks, input, name, reason } = each
      const last = String((input as { readonly last?: unknown }).last)
      // A flow that asked shows the answer that it got, which must be its own.
      const own = (patch: readonly unknown[], log: string): boolean =>
        JSON.stringify(patch) === JSON.stringify(add(`${log} · ${last}`))
      const fair = message.t === "done" && (reason !== null
        ? !message.ok && message.reason === reason
        : message.ok && (asks !== true || (answer !== null && own(message.patch, answer.log))))
      if (!fair) surprises.push(`${name}: ${short(message)}`)
    }))
  }
  /** Waits for a runner to end and keeps its peaks. */
  const over = async (code: number): Promise<void> => {
    const found = await runner.ended
    if (found !== code) surprises.push(`a runner ended with code ${found} instead of ${code}: ${runner.errors().slice(0, 300)}`)
    runners.push({ code: found, peak: peakOf(runner.errors()) })
  }

  let runner = start(1, START_MS + rounds * (3 * ROUND_MS + DELAY_MS) + ROUND_MS + STALL_MS)
  try {
    let waitedMs = Number.POSITIVE_INFINITY
    for (let round = 1; round <= rounds; round++) {
      const waiting = seven.map(send)
      await asked(waiting)
      const since = performance.now()
      // All of these end while seven questions are open, so none of them waits for the person.
      await settle([crowded, ...cases].map(send))
      await Bun.sleep(Math.max(0, DELAY_MS - (performance.now() - since)))
      waitedMs = Math.min(waitedMs, performance.now() - since)
      for (const flow of waiting) answer(flow)
      await settle(waiting)
      await settle([send(control)])
    }

    const kept = questions.map(send)
    await asked(kept)
    const release = await holdStore(home)
    const since = performance.now()
    const behind: Pending[] = []
    let stalledMs = 0
    try {
      const stuck = send(named("rows"))
      // The person answers one question now. Nobody can read on with it before the first runner ends.
      for (const flow of kept.slice(0, 1)) answer(flow)
      behind.push(send(named("text")), send(control))
      const message = await Promise.race([stuck.ended.promise, runner.lost])
      if (message.t !== "refused" || message.code !== "engine_failed" || message.detail !== SLOW) {
        surprises.push(`the flow that kept its turn: ${short(message)}`)
      }
      await over(1)
      stalledMs = performance.now() - since
    } finally {
      release()
    }
    for (const { each, line } of [...kept, ...behind]) {
      if (!open.has(line.execution)) surprises.push(`${each.name}: it ended although the store stood still`)
    }

    // As the app does: a new runner gets every open call, and with it the questions that were asked already.
    for (const flow of kept) flow.asked = Promise.withResolvers<void>()
    runner = start(2, START_MS + 4 * ROUND_MS)
    for (const { askedBy, line } of open.values()) runner.write(askedBy > 0 ? { ...line, asked: ["tests"] } : line)
    await asked(kept)
    for (const flow of kept) if (flow.answer === null) answer(flow)
    await settle([...kept, ...behind])
    await settle([...cases, control].map(send))
    runner.finish()
    await over(0)
    return { flows, commands, waitedMs: Math.round(waitedMs), stalledMs: Math.round(stalledMs), runners, surprises }
  } finally {
    runner.kill()
    clean()
  }
}

const usage = (): string => `Usage: bun --no-install acceptance/surfaces-memory.ts [--rounds 20] [--limit-mib ${LIMIT_MIB}]
    [--case ${hostile().map(({ name }) => name).join("|")}]... [--bun PATH] [--entry PATH]
   or: bun --no-install acceptance/surfaces-memory.ts --delayed [--rounds 3] [--limit-mib ${LIMIT_MIB}] [--bun PATH] [--entry PATH]`

function parse() {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        rounds: { type: "string" }, "limit-mib": { type: "string", default: String(LIMIT_MIB) },
        case: { type: "string", multiple: true }, bun: { type: "string" }, entry: { type: "string" },
        delayed: { type: "boolean", default: false }
      }
    })
    const { delayed } = values
    // A delayed round waits for eleven seconds.
    const [rounds, limit] = [Number(values.rounds ?? (delayed ? 3 : 20)), Number(values["limit-mib"])]
    const named = values.case
    const cases = hostile().filter(({ name }) => named === undefined || named.includes(name))
    const known = named === undefined || (!delayed && named.every((name) => cases.some((each) => each.name === name)))
    if (!known || !Number.isInteger(rounds) || rounds < 1 || rounds > 1_000 || !(limit > 0)) return null
    return {
      cases, delayed, rounds, limit, bun: values.bun === undefined ? undefined : resolve(values.bun),
      entry: values.entry === undefined ? undefined : resolve(values.entry)
    }
  } catch {
    return null
  }
}

const NO_PEAK = "/usr/bin/time printed no peak, so nothing was measured. A sandbox can block it."
const mib = (bytes: number): number => Math.round(bytes / MIB * 10) / 10

/** Measures the delayed flows and prints their line. Returns the exit code. */
async function printDelayed(options: Omit<Options, "cases">, limit: number): Promise<number> {
  const { runners, surprises, ...told } = await measureDelayed(options)
  const peaks = runners.flatMap(({ code, peak }) => peak === null ? [] : [{ code, ...peak }])
  if (peaks.length < runners.length) {
    console.error(NO_PEAK)
    return 2
  }
  const passed = surprises.length === 0 && peaks.every(({ footprint, rss }) => Math.max(rss, footprint) < limit * MIB)
  console.log(JSON.stringify({
    passed, limitMiB: limit, settings: SETTINGS, rounds: options.rounds, delayed: {
      ...told, runners: peaks.map(({ code, footprint, rss }) => ({ code, rssMiB: mib(rss), footprintMiB: mib(footprint) }))
    }, surprises
  }))
  return passed ? 0 : 1
}

async function main(): Promise<number> {
  const request = parse()
  if (request === null) {
    console.error(usage())
    return 2
  }
  if (process.platform !== "darwin") {
    console.error("This measurement needs /usr/bin/time -l of macOS.")
    return 2
  }
  const { delayed, limit, ...options } = request
  try {
    if (delayed) return await printDelayed(options, limit)
    const small = await measure({ ...options, cases: [control] })
    const large = await measure(options)
    if (small.peak === null || large.peak === null) {
      console.error(NO_PEAK)
      return 2
    }
    const surprises = [...small.surprises, ...large.surprises]
    const passed = surprises.length === 0 && Math.max(large.peak.rss, large.peak.footprint) < limit * MIB
    const shown = ({ flows }: Report, { footprint, rss }: Peak) => ({ flows, rssMiB: mib(rss), footprintMiB: mib(footprint) })
    console.log(JSON.stringify({
      passed, limitMiB: limit, settings: SETTINGS, rounds: options.rounds, cases: options.cases.map(({ name }) => name),
      control: shown(small, small.peak), hostile: shown(large, large.peak), surprises
    }))
    return passed ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 2
  }
}

if (import.meta.main) process.exit(await main())
