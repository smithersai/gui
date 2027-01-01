/**
 * Kills a real runner process while commands that a person approved still run, and changes a file that one of the
 * flows had read. ../../protocol/SURFACE-RECOVERY.md has the rules.
 *
 * - The runner is the one of this checkout, started with the words, the folder and the settings that the app uses.
 *   SIGKILL ends it, so it closes nothing and stores nothing on its way out.
 * - This file stands in for the app and the person. It keeps the open calls and the first answer to each question,
 *   starts the approved commands and then the second runner. The runner itself never starts a command.
 * - The only command is `gate.mjs` of a temporary checkout. It notes that it started, waits for a line, notes that it
 *   ended and does nothing else. So the test decides when it ends, and the notes count every start.
 * - Nothing here waits for a fixed time. Each step waits for what a child says or for its end, up to a limit.
 * - Every child ends by itself once its input closes, so none outlives this process, however that ends.
 */
import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { SETTINGS } from "../acceptance/surfaces-memory.ts"
import { type AnswerMessage, type Call, canonicalHash, executionId, type Out } from "../surfaces/runner.ts"

const MAIN = join(import.meta.dir, "../src/main.ts")
/** The longest wait for one line or one end of a child. */
const WAIT_MS = 30_000

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface End {
  readonly code: number | null
  readonly signal: string | null
  readonly errors: string
}

interface Child {
  readonly say: (line: string) => void
  /** Takes the first line that fits and that nobody took yet. It fails when the child ends without one. */
  readonly hear: (fits?: (line: string) => boolean) => Promise<string>
  /** The lines that nobody took. */
  readonly untaken: readonly string[]
  readonly closeInput: () => void
  readonly kill: () => void
  /** Waits until the child is gone and the system has forgotten its process id. */
  readonly ended: () => Promise<End>
}

/** Starts Bun in a folder of the fixture. It gets no variable of this process, so no account and no key either. */
function begin(root: string, cwd: string, words: readonly string[], settings: Readonly<Record<string, string>> = {}): Child {
  const child = spawn(process.execPath, words, { cwd, env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, ...settings } })
  const untaken: string[] = []
  let errors = ""
  let over = false
  let news = Promise.withResolvers<void>()
  const tell = (): void => {
    news.resolve()
    news = Promise.withResolvers<void>()
  }
  createInterface({ input: child.stdout }).on("line", (line) => {
    untaken.push(line)
    tell()
  })
  child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString() })
  // A child that is gone shows as its end.
  child.stdin.on("error", () => undefined)
  const gone = new Promise<End>((done) => child.once("close", (code, signal) => {
    over = true
    done({ code, signal, errors })
    tell()
  }))
  cleanups.push(async () => {
    child.kill("SIGKILL")
    await gone
  })

  /** A wait with a limit. Its error shows what the child said instead. */
  const within = async <T>(what: string, found: Promise<T>): Promise<T> => {
    const late = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      late.reject(new Error(`${what} did not come within ${WAIT_MS} ms.\n${words.join(" ")}\n${untaken.join("\n")}\n${errors}`))
    }, WAIT_MS)
    try {
      return await Promise.race([found, late.promise])
    } finally {
      clearTimeout(timer)
    }
  }
  const take = async (fits: (line: string) => boolean): Promise<string> => {
    for (;;) {
      const at = untaken.findIndex(fits)
      if (at >= 0) return untaken.splice(at, 1)[0] as string
      if (over) throw new Error(`The child ended before it said this.\n${words.join(" ")}\n${errors}`)
      await news.promise
    }
  }
  return {
    untaken,
    say: (line) => void child.stdin.write(`${line}\n`),
    hear: (fits = () => true) => within("A line", take(fits)),
    closeInput: () => void child.stdin.end(),
    kill: () => void child.kill("SIGKILL"),
    ended: () => within("The end", gone)
  }
}

/** Waits for its line, and a child whose input closes without one fails instead of staying. */
const GATE = `import { appendFileSync, readFileSync } from "node:fs"
const note = (what) => appendFileSync("notes.log", what + " with " + readFileSync("VERSION", "utf8") + "\\n")
note("started")
console.log("started")
for await (const _ of process.stdin) {
  note("ended")
  process.exit(0)
}
process.exit(1)
`
const COMMAND = ["bun", "--no-install", "--no-env-file", "gate.mjs"] as const

/** Its patch joins the file with the result of the command, so a result beside other contents would show. */
const FLOW = {
  flow: 1, id: "checks", title: "Check a version",
  steps: [
    { id: "version", run: "files.read", title: "Read the version", path: "VERSION" },
    { id: "check", run: "terminal.run", title: "Check this version", command: COMMAND }
  ],
  success: [{ op: "add", path: "/checked", value: { $concat: [{ $step: "/version/text" }, " · ", { $step: "/check/log" }] } }],
  failure: [{ op: "add", path: "/error", value: { $error: "" } }]
}

/** What the person reads. It claims neither that the command ran nor that it did not. */
const NOTICE = "A file that this flow read changed while the flow was interrupted. If you approved a command, it may have run " +
  "or may still be running. Check its terminal tab and its effects before you try again."

/** Installs the flow as the app would after a person approved both grants. Returns its hash. */
function install(home: string): string {
  const files = new Map([["surface.json", Buffer.from("{}")], ["flows/checks.json", Buffer.from(JSON.stringify(FLOW))]])
  const hash = canonicalHash(files)
  const surfaces = join(home, "app", "surfaces")
  for (const [name, bytes] of files) {
    const path = join(surfaces, "installed", hash, name)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, bytes, { mode: 0o600 })
  }
  const grants = ["files.read", "terminal.run"]
  writeFileSync(join(surfaces, "lock.json"), JSON.stringify({ version: 1, surfaces: [{ id: "versions", hash, grants, develop: false }] }))
  return hash
}

/** A temporary checkout with the file that the flow reads and the command that it asks for. */
function checkout(root: string, name: string): string {
  const folder = join(root, name)
  mkdirSync(folder)
  writeFileSync(join(folder, "VERSION"), "1.2.0")
  writeFileSync(join(folder, "gate.mjs"), GATE)
  return folder
}

/** Every start and every end of the command in a checkout, with the version that the file held then. */
const notes = (folder: string): string[] => readFileSync(join(folder, "notes.log"), "utf8").trimEnd().split("\n")

function call(hash: string, seq: number, workspace: string): Call {
  const instance = "versions@repo:orchard"
  return {
    t: "call", session: "5e".repeat(16), execution: executionId(instance, 0, seq), instance, surface: "versions", hash, flow: FLOW.id,
    base: 0, seq, input: {}, task: null, workspace
  }
}
/** An open call as the app sends it to a new runner, with the question that reached the app. */
const again = (each: Call) => ({ ...each, asked: ["check"] })
const question = ({ execution }: Call): Out => ({ t: "ask", execution, step: "check", title: "Check this version", command: COMMAND })
const checked = ({ execution }: Call, value: string): Out =>
  ({ t: "done", execution, ok: true, patch: [{ op: "add", path: "/checked", value }] })

/** Starts the runner as the app does and waits until it is ready. */
async function startRunner(root: string, home: string) {
  const child = begin(root, home, ["--no-install", "--no-env-file", MAIN, "surfaces", "--home", home], SETTINGS)
  expect(JSON.parse(await child.hear())).toEqual({ t: "ready" })
  return {
    ...child,
    send: (message: Call | AnswerMessage): void => child.say(JSON.stringify(message)),
    /** The next message about a call, whatever it says. So a question in place of an end fails at once. */
    next: async ({ execution }: Call): Promise<Out> => JSON.parse(await child.hear((line) => line.includes(execution))) as Out
  }
}

/** The person clicks Run. Only the command of the fixture ever starts, and it waits once it has started. */
async function approve(root: string, folder: string): Promise<Child> {
  const command = begin(root, folder, COMMAND.slice(1))
  expect(await command.hear()).toBe("started")
  return command
}

/** Lets an approved command end and returns the answer that the app then keeps. */
async function finish(command: Child, { execution }: Call, terminal: number): Promise<AnswerMessage> {
  command.say("end")
  expect(await command.ended()).toEqual({ code: 0, signal: null, errors: "" })
  return { t: "answer", execution, step: "check", approved: true, exit: 0, log: `Terminal ${terminal} · exit 0` }
}

test("a runner killed while approved commands run repeats neither, and a result never meets a file that changed meanwhile", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-surfaces-crash-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const asked = join(home, "app", "surfaces", "engine", "asked")
  const hash = install(home)
  // Two flows in one crash. Only the file of the first one changes. The second one shows that a kept result is used
  // otherwise, so the first one fails because of its file and not because of the crash.
  const [changedFolder, sameFolder] = [checkout(root, "changed"), checkout(root, "same")]
  const [changed, same] = [call(hash, 1, changedFolder), call(hash, 2, sameFolder)]

  const first = await startRunner(root, home)
  first.send(changed)
  expect(await first.next(changed)).toEqual(question(changed))
  const changedCommand = await approve(root, changedFolder)
  first.send(same)
  expect(await first.next(same)).toEqual(question(same))
  const sameCommand = await approve(root, sameFolder)

  // The process is gone while both commands run, and the app has heard of no end.
  first.kill()
  expect(await first.ended()).toEqual({ code: null, signal: "SIGKILL", errors: "" })
  expect(first.untaken).toEqual([])
  expect(readdirSync(asked).sort()).toEqual([changed, same].map(({ execution }) => `${execution}.json`).sort())

  // The file changes during the approved command, as the notes of its start and its end prove. Both commands end well
  // without a runner, so the app keeps two results.
  writeFileSync(join(changedFolder, "VERSION"), "1.3.0")
  expect([notes(changedFolder), notes(sameFolder)]).toEqual([["started with 1.2.0"], ["started with 1.2.0"]])
  const changedResult = await finish(changedCommand, changed, 1)
  const sameResult = await finish(sameCommand, same, 2)
  expect([notes(changedFolder), notes(sameFolder)]).toEqual([
    ["started with 1.2.0", "ended with 1.3.0"], ["started with 1.2.0", "ended with 1.2.0"]
  ])

  // The next runner gets both open calls. The first one fails without a question, so nothing asks for its result.
  const second = await startRunner(root, home)
  for (const each of [changed, same]) second.send(again(each))
  const failed: Out = {
    t: "done", execution: changed.execution, ok: false, patch: [{ op: "add", path: "/error", value: NOTICE }], reason: NOTICE
  }
  expect(await second.next(changed)).toEqual(failed)
  expect(await second.next(same)).toEqual(question(same))
  second.send(sameResult)
  expect(await second.next(same)).toEqual(checked(same, "1.2.0 · Terminal 2 · exit 0"))

  // Even if the result arrives late and the call comes once more, the stored end stays. The runner reads its lines in
  // order, so it had the result before it answered this call.
  second.send(changedResult)
  second.send(again(changed))
  expect(await second.next(changed)).toEqual(failed)

  // A new click reads the new file, asks again and gets the result of its own command.
  const fresh = call(hash, 3, changedFolder)
  second.send(fresh)
  expect(await second.next(fresh)).toEqual(question(fresh))
  second.send(await finish(await approve(root, changedFolder), fresh, 3))
  expect(await second.next(fresh)).toEqual(checked(fresh, "1.3.0 · Terminal 3 · exit 0"))

  // Three clicks on Run made three starts. The runner asked nothing else, kept no record and ends in order.
  expect([notes(changedFolder), notes(sameFolder)]).toEqual([
    ["started with 1.2.0", "ended with 1.3.0", "started with 1.3.0", "ended with 1.3.0"], ["started with 1.2.0", "ended with 1.2.0"]
  ])
  second.closeInput()
  expect(await second.ended()).toEqual({ code: 0, signal: null, errors: "" })
  expect(second.untaken).toEqual([])
  expect(readdirSync(asked)).toEqual([])
}, 120_000)
