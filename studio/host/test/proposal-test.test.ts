/**
 * Runs real proposals through the real command, in the real macOS sandbox. A scripted model writes each proposal.
 * The rules that need no Mac are tested everywhere.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { type HoldCode, holdOf } from "../src/proposal-hold.ts"
import {
  type Evidence, judge as decide, type Limits, LIMITS, parseRequest, type ProposalRequest, readReport, RUN_PREFIX, runPrefix,
  signsIn, silentFiles, testProposal, type Verdict
} from "../src/proposal-test.ts"
import { parseSettings } from "../src/settings.ts"
import { save } from "./support/proposals.ts"
import { type Part, replyTo } from "./support/reply.ts"
import { fingerprint, git, judge, makeProject, Peer, scripted, SLUG } from "./support/scripted.ts"

setDefaultTimeout(120_000)

const isMac = process.platform === "darwin"
/** `STUDIO_APP` names an app bundle, and then the command inside it is tested. */
const APP = process.env.STUDIO_APP
const BUN = APP === undefined ? process.execPath : join(APP, "Contents/Helpers/bun")
const MAIN = APP === undefined ? join(import.meta.dir, "../src/main.ts") : join(APP, "Contents/Resources/studio/host/src/main.js")
const BASE = "/private/tmp"
const MARK = "OUTPUT-OF-THE-PROJECT"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The names of all run folders on this Mac, also those of other Studios. Only `watchRuns` may use them. */
const names = (): string[] => (existsSync(BASE) ? readdirSync(BASE).filter((name) => name.startsWith(RUN_PREFIX)) : [])
/**
 * Call it right before a run starts. The result lists the folders that the process with this id has made since then.
 *
 * Other Studios and other copies of this file test in the same place at the same time. Their folders carry another
 * process id, so no test here waits for them, looks into them or removes them. A folder that was there before the start
 * belongs to an ended process that had the same id.
 */
function watchRuns(): (pid: number) => string[] {
  const earlier = new Set(names())
  return (pid) => names().filter((name) => name.startsWith(runPrefix(pid)) && !earlier.has(name))
}
/** Every folder that was still there when its helper ended. */
const leftovers: string[] = []
const sinceStart = watchRuns()

const processes = (text: string): string[] =>
  execFileSync("/bin/ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    .split("\n").filter((line) => line.includes(text))
/** Waits for the first value. It never goes on without one. */
async function found<T>(look: () => T | undefined): Promise<T> {
  for (let waited = 0; ; waited += 20) {
    const value = look()
    if (value !== undefined) return value
    if (waited > 30_000) throw new Error("waited too long")
    await Bun.sleep(20)
  }
}
async function until(holds: () => boolean): Promise<void> {
  await found(() => (holds() ? true : undefined))
}

interface Desk {
  readonly root: string
  readonly project: string
  readonly home: string
  readonly settingsFile: string
  /** Lets the scripted model write these files as a new task and waits until the proposal is sealed. */
  readonly propose: (files: Readonly<Record<string, string>>) => Promise<ProposalRequest>
  /** Continues a task, which replaces its proposal. The files of the earlier one stay unless they are named here. */
  readonly follow: (request: ProposalRequest, files: Readonly<Record<string, string>>) => Promise<ProposalRequest>
  readonly close: () => Promise<void>
}

async function openDesk(committed: Readonly<Record<string, string>> = {}): Promise<Desk> {
  const { project, root } = makeProject()
  for (const [path, text] of Object.entries(committed)) {
    writeFileSync(join(project, path), text)
    git(project, "add", path)
    git(project, "commit", "--quiet", "--message", `add ${path}`, "--", path)
  }
  const base = git(project, "rev-parse", "HEAD")
  const home = join(root, "home")
  mkdirSync(home, { mode: 0o700 })
  const settingsFile = join(home, "settings.json")
  const model = { family: "scripted", effort: "high", account: "Fixture" }
  const raw = {
    version: 1, author: { name: "Fixture Person", email: "person@example.invalid" },
    repositories: [{ id: "orchard", name: "Orchard", path: project, folders: ["src/"] }],
    models: [{
      ...model, id: "builder", name: "builder", role: "build", model: "builder-1",
      client: { kind: "claude-max", program: "/usr/bin/false", login: "fixture@example.invalid" },
      confirmed: ["account-names-login", "plan-covers-use", "extra-usage-off", "single-profile"]
    }, {
      ...model, id: "second", name: "second", role: "review", model: "second-1",
      client: { kind: "codex-chatgpt", program: "/usr/bin/false", profile: "/var/empty" },
      confirmed: ["account-names-login", "plan-covers-use", "extra-usage-off", "profile-locked", "no-local-extensions", "no-auto-update"]
    }],
    checks: ["merge-markers"], reviewer: "second", agents: []
  }
  writeFileSync(settingsFile, JSON.stringify(raw), { mode: 0o600 })

  const cases: Array<Readonly<Record<string, string>>> = []
  const write = (prompt: string): string => {
    const index = Math.max(...[...prompt.matchAll(/^case (\d+)$/gm)].map(([, number]) => Number(number)))
    const parts = Object.entries(cases[index] ?? {}).map(([path, content]): Part =>
      ({ path, content, kind: prompt.includes(`FILE ${JSON.stringify(path)}\n`) ? "replace" : "create" }))
    return replyTo(prompt, parts, "I wrote the files.")
  }
  const studio: Studio = await openStudio({
    home, settings: parseSettings(raw), assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
    connect: ({ route }) => scripted(route, route.id === "builder" ? write : judge)
  })
  await studio.idle()
  const app = await Peer.native(studio.socket, studio.tokens.native)
  const sealed = async (task: string, revision: number): Promise<ProposalRequest> => {
    await app.until(() => app.tasks().some((row) => row.id === task && row.revision === revision && row.phase === "review"))
    const { candidate } = app.task(task)
    if (candidate === null) throw new Error("the task has no proposal")
    return { repo: "orchard", task, revision, base, candidate: candidate.digest, tree: candidate.tree }
  }
  return {
    root, project, home, settingsFile,
    propose: async (files) => sealed(await app.start(`case ${cases.push(files) - 1}`, base), 1),
    follow: async ({ revision, task }, files) => {
      const reply = await app.ask({
        t: "submit", tag: "task.followup", payload: { text: `case ${cases.push(files) - 1}`, route: "builder" }, expect: { task, revision }
      })
      if (reply.t !== "accepted") throw new Error(`refused ${JSON.stringify(reply)}`)
      return sealed(task, revision + 1)
    },
    close: async () => {
      app.close()
      await studio.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
}

interface Result {
  readonly code: number | null
  readonly out: string
  readonly err: string
  /** The run folders of this helper that were still there when it ended. */
  readonly left: readonly string[]
}
interface Helper {
  readonly child: ChildProcess
  readonly result: Promise<Result>
  /** The run folders that this helper has now. */
  readonly runs: () => string[]
}
/** Starts the command exactly as the native app does. Only a developer adds something to its environment. */
function begin(home: string, input: string, added: Readonly<Record<string, string>> = {}): Helper {
  const runsOf = watchRuns()
  const child = spawn(BUN, ["--no-install", "--no-env-file", MAIN, "test-proposal", "--home", home], {
    cwd: home,
    env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8", ...added }
  })
  const { pid } = child
  // Without an id no folder could be found, and every check for a leftover would hold.
  if (pid === undefined) throw new Error("the helper did not start")
  const runs = (): string[] => runsOf(pid)
  let out = ""
  let err = ""
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString() })
  child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString() })
  const result = new Promise<Result>((done) => child.once("close", (code) => {
    // Asked at once, before another process can get the same id.
    const left = runs()
    leftovers.push(...left)
    done({ code, out, err, left })
  }))
  cleanups.push(async () => {
    child.kill("SIGKILL")
    await result
  })
  // A line that is too long is refused before all of it is read.
  child.stdin.on("error", () => {})
  child.stdin.end(input)
  return { child, result, runs }
}

/** Checks the shape of every answer and returns what it says. A helper that answers has removed the folder of its run. */
function read(request: ProposalRequest, { code, err, left, out }: Result): Verdict {
  expect({ code, err, left }).toEqual({ code: 0, err: "", left: [] })
  expect(out).toMatch(/^[^\n]+\n$/)
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(4_096)
  const { status, summary, ...identity } = JSON.parse(out) as ProposalRequest & Verdict
  expect(identity).toEqual(request)
  // The app shows no longer summary.
  expect(summary.length).toBeLessThanOrEqual(600)
  return { status, summary }
}
const check = async (desk: Desk, request: ProposalRequest): Promise<Verdict> =>
  read(request, await begin(desk.home, `${JSON.stringify(request)}\n`).result)

/**
 * The folder of this helper's run, once its tests have started. It fails if the helper names its folder in any other way,
 * so no check for a leftover can hold only because it looks for the wrong name.
 */
const started = ({ runs }: Helper, scratch = "scratch"): Promise<string> =>
  found(() => runs().map((name) => join(BASE, name)).find((folder) => existsSync(join(folder, scratch, "proof/ready"))))

/** Runs the tests inside this process, with other limits. The folder of that run has to appear and to be gone at the end. */
async function testHere(desk: Desk, request: ProposalRequest, changes: Partial<Limits>): Promise<Verdict> {
  const runsOf = watchRuns()
  const result = testProposal(desk.home, request, new AbortController().signal, changes)
  const name = await found(() => runsOf(process.pid)[0])
  const verdict = await result
  expect({ name, left: runsOf(process.pid) }).toEqual({ name, left: [] })
  return verdict
}

type Settled = Verdict & { readonly hold: HoldCode | null }
/** Runs the real helper, keeps its answer as the app does, and asks the host whether the branch is held. */
async function settleOn(desk: Desk, request: ProposalRequest): Promise<Settled> {
  save(desk.home, request, "started")
  expect(holdOf(desk.home, request)).toBe("proposal_testing")
  const verdict = await check(desk, request)
  save(desk.home, request, verdict.status, verdict.summary)
  return { ...verdict, hold: holdOf(desk.home, request) }
}
const held = (summary: RegExp) =>
  ({ status: "failed" as const, summary: expect.stringMatching(summary), hold: "proposal_unresolved" as const })
const free = (summary: RegExp) => ({ status: "unavailable" as const, summary: expect.stringMatching(summary), hold: null })

const SLUG_TEST = `import { expect, test } from "bun:test"
import { slug } from "./slug.ts"
test("slug", () => expect(slug("ABC")).toBe("abc"))
`
const WRONG_SLUG = "export const slug = (text: string): string => text.toUpperCase()\n"
const inTest = (body: string): string =>
  `import { expect, test } from "bun:test"\ntest("first", () => expect(1).toBe(1))\ntest("second", async () => {\n${body}\n})\n`
const FOREVER = inTest("  for (;;) {}")
/** It cannot be loaded, so Bun's report has none of its tests. */
const LACKING = `import "left-orchard"\n${SLUG_TEST}`
/** One test passes and one fails only because of the sandbox. */
const WRITES = inTest(`  require("node:fs").writeFileSync("made.txt", "x")`)
const UNPARSABLE = "const = = 1\n"

const REQUEST: ProposalRequest = {
  repo: "orchard", task: "task-1", revision: 1, base: "a".repeat(40), candidate: "b".repeat(64), tree: "c".repeat(40)
}

describe("the rules", () => {
  test("a request has exactly the six fields of a sealed proposal", () => {
    expect(parseRequest(`${JSON.stringify(REQUEST)}\n`)).toEqual(REQUEST)
    expect(parseRequest(JSON.stringify(REQUEST))).toEqual(REQUEST)
    const refused: unknown[] = [
      null, [], "text", {}, { ...REQUEST, command: "bun test" }, { ...REQUEST, tree: undefined }, { ...REQUEST, revision: "1" },
      { ...REQUEST, revision: 1.5 }, { ...REQUEST, revision: -1 }, { ...REQUEST, repo: "../orchard" }, { ...REQUEST, task: "" },
      { ...REQUEST, base: "HEAD" }, { ...REQUEST, tree: "c".repeat(64) }, { ...REQUEST, candidate: "b".repeat(63) },
      { ...REQUEST, task: "a".repeat(5_000) }
    ]
    for (const value of refused) expect(parseRequest(`${JSON.stringify(value)}\n`)).toBeNull()
    const line = JSON.stringify(REQUEST)
    for (const text of ["", "\n", "{", `${line}\n${line}\n`, `\n${line}\n`]) expect(parseRequest(text)).toBeNull()
  })

  const report = (totals: string, cases: string): string =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" ${totals} time="0.1">\n  <testsuite name="a.test.ts">\n${cases}  </testsuite>\n</testsuites>\n`
  const PASSED = `    <testcase name="a &gt; b" classname="" time="0" file="a.test.ts" line="1" assertions="1" />\n`
  const SKIPPED = `    <testcase name="b" classname="" time="0">\n      <skipped />\n    </testcase>\n`
  const FAILED = `    <testcase name="c" classname="" time="0">\n      <failure type="AssertionError" />\n    </testcase>\n`

  test("a report counts only when it is whole and agrees with itself", () => {
    const whole = report(`tests="3" failures="1" skipped="1"`, PASSED + SKIPPED + FAILED)
    expect(readReport(whole)).toEqual({ passed: 1, failed: 1, skipped: 1 })
    expect(readReport(report(`tests="0" failures="0"`, ""))).toEqual({ passed: 0, failed: 0, skipped: 0 })
    for (const text of [
      "", "passed", whole.slice(0, -4), whole.replace("<testsuites", "<suites"),
      report(`tests="2" failures="0"`, PASSED), report(`tests="1" failures="0"`, FAILED), report(`failures="0"`, PASSED)
    ]) expect(readReport(text)).toBeNull()
  })

  const good: Evidence = {
    code: 0, done: true, earlier: signsIn(""), errors: "", ready: true, report: { passed: 2, failed: 0, skipped: 1 }, reported: true
  }
  const MARK = "(fail) first assertion [0.11ms]\n"
  const ASSERTION = "error: expect(received).toBe(expected)\n"
  const MISSING = "error: Cannot find package 'left' from '/x/a.test.ts'"
  const DENIED = "EPERM: operation not permitted, open '/x/made.txt'"
  const SYNTAX = `1 | const = = 1\n          ^\nerror: Expected identifier but found "="`
  const HEADING = "# Unhandled error between tests"
  const LINE = "-".repeat(31)
  /** Bun's text about problems outside the tests. Its totals come last. */
  const outside = (...problems: readonly string[]): string =>
    `${problems.map((text) => `\n${HEADING}\n${LINE}\n${text}\n${LINE}\n\n`).join("")}\n 2 pass\n ${problems.length} fail\n ${problems.length} error${problems.length === 1 ? "" : "s"}\nRan 2 tests across 3 files.\n`

  test("only a complete run with a passed test and no failed one is a pass", () => {
    expect(decide(good)).toMatchObject({ status: "passed", summary: expect.stringMatching(/^2 passed, 0 failed, 1 skipped\. /) })
    const changes: ReadonlyArray<readonly [Verdict["status"], Partial<Evidence>]> = [
      ["unavailable", { ready: false }], ["unavailable", { done: false }], ["unavailable", { report: null }],
      ["unavailable", { report: null, reported: false }],
      ["unavailable", { report: { passed: 0, failed: 0, skipped: 3 } }], ["unavailable", { report: { passed: 0, failed: 0, skipped: 0 } }],
      ["unavailable", { code: null }], ["unavailable", { code: 86 }], ["unavailable", { code: 137 }], ["unavailable", { code: 1 }],
      ["failed", { code: 1, report: { passed: 2, failed: 1, skipped: 0 } }],
      ["failed", { code: 1, errors: " 0 pass\n 1 error\n" }]
    ]
    for (const [status, change] of changes) expect({ change, status: decide({ ...good, ...change }).status }).toEqual({ change, status })
  })

  test("a failed test in Bun's report stays a failure, whatever was printed and however Bun ended", () => {
    const report = { passed: 1, failed: 1, skipped: 0 }
    const printed = [
      "", MISSING, DENIED, `${MISSING}\n${DENIED}`, `${DENIED}\n${MISSING}`, outside(MISSING), outside(DENIED), outside(MISSING, DENIED)
    ]
    for (const errors of printed) {
      for (const code of [0, 1, 86, 137, null]) {
        for (const done of [true, false]) {
          expect({ code, done, errors, ...decide({ ...good, code, done, errors, report }) }).toMatchObject({
            code, done, errors, status: "failed", summary: expect.stringMatching(/^1 passed, 1 failed\. Bun tested an isolated copy/)
          })
        }
      }
    }
    // The words tell where else to look.
    const summary = (errors: string): string => decide({ ...good, code: 1, errors, report }).summary
    expect(summary(outside(MISSING))).toMatch(/names a missing package/)
    expect(summary(DENIED)).toMatch(/names something that isolation blocks/)
    expect(summary("")).toBe("1 passed, 1 failed. Bun tested an isolated copy of this exact proposal.")
    // Without the proof that the sandbox was closed, nothing that ran counts.
    expect(decide({ ...good, ready: false, report }).status).toBe("unavailable")
  })

  test("files that did not load give no verdict only if packages or the sandbox explain every problem", () => {
    const asserted = `AssertionError: Expected values to be strictly equal:\n\n'EPERM' !== 'EACCES'\n code: "ERR_ASSERTION"`
    const two = outside(MISSING, MISSING)
    const rows: ReadonlyArray<readonly [Verdict["status"], RegExp, string]> = [
      ["unavailable", /need packages/, outside(MISSING)], ["unavailable", /need packages/, two],
      ["unavailable", /need packages/, outside(DENIED, MISSING)], ["unavailable", /isolation blocks/, outside(DENIED)],
      // A linter that is tested prints such a line too. Only the last one is Bun's.
      ["unavailable", /need packages/, ` 7 errors\n${outside(MISSING)}`],
      ["failed", /missing package/, outside(MISSING, SYNTAX)], ["failed", /missing package/, outside(SYNTAX, MISSING)],
      ["failed", /could not load/, outside(SYNTAX)], ["failed", /could not load/, outside(asserted)],
      ["failed", /isolation blocks/, outside(DENIED, asserted)],
      // Text that stands elsewhere explains no problem.
      ["failed", /could not load/, `${MISSING}\n${outside(SYNTAX)}`], ["failed", /could not load/, `${outside(SYNTAX)}${MISSING}\n`],
      ["failed", /could not load/, outside(`1 | ${MISSING}\n${SYNTAX}`)],
      ["failed", /could not load/, `${HEADING}\n${LINE}\n${MISSING}\n${LINE}\n${outside(SYNTAX)}`],
      // The start was cut off, so one of the two problems is not known.
      ["failed", /could not load/, two.slice(two.indexOf(LINE))],
      ["unavailable", /^Bun stopped before/, MISSING]
    ]
    for (const [status, summary, errors] of rows) {
      expect({ errors, ...decide({ ...good, code: 1, errors }) }).toEqual({ errors, status, summary: expect.stringMatching(summary) })
    }

    // Bun leaves no report when no test ran. One that is there and cannot be read could hold a failed test.
    const lost = { ...good, code: 1, report: null }
    expect(decide({ ...lost, errors: outside(MISSING), reported: false }).status).toBe("unavailable")
    expect(decide({ ...lost, errors: outside(MISSING) }).status).toBe("failed")
    expect(decide({ ...lost, errors: " 1 pass\n 1 fail\n" })).toEqual({
      status: "failed", summary: "Bun counted a failed test, but its own record of this run is missing or incomplete."
    })
  })

  describe("a run without a usable report", () => {
    const none = { report: null, reported: false }
    const unreadable = { report: null, reported: true }
    /** The project can write a whole report itself and then end Bun. */
    const forged = { report: { passed: 1, failed: 0, skipped: 0 }, reported: true }
    const cut: readonly Evidence[] = [null, 86, 129, 134, 137, 143].flatMap((code) =>
      [none, unreadable, forged].flatMap((record) => [true, false].map((done) => ({ ...good, ...record, code, done }))))
    /** Bun ended by itself here, and its record is not whole. */
    const incomplete: readonly Evidence[] = [
      { ...good, ...none }, { ...good, ...unreadable }, { ...good, ...none, done: false }, { ...good, ...forged, done: false },
      { ...good, ...none, code: 1 }, { ...good, ...unreadable, code: 1 }
    ]
    const described = (text: string): string => `${HEADING}\n${LINE}\n${text}\n${LINE}\n`

    test("is a failure and holds the branch once Bun has marked a failed test", () => {
      const { root } = makeProject()
      cleanups.push(() => rmSync(root, { recursive: true, force: true }))
      // The first text is what Bun 1.4.1 left when the second test killed it.
      const printed = [
        ASSERTION + MARK, MARK, `${MARK}(pass) second [0.20ms]\n`, `(pass) zero [0.20ms]\n${MARK}`,
        // A hook left an unfinished line, and the end of the mark was cut off.
        `cleaning up...${MARK}`, MARK.slice(0, 12),
        // Nothing beside it excuses it.
        `${MISSING}\n${MARK}`, `${MARK}${DENIED}\n`, MARK + outside(MISSING), outside(DENIED) + MARK
      ]
      for (const ending of [...cut, ...incomplete, { ...good, ...forged, code: 1 }]) {
        for (const errors of printed) {
          const verdict = decide({ ...ending, errors })
          expect({ ending, errors, ...verdict }).toEqual({
            ending, errors, status: "failed",
            summary: expect.stringMatching(/^Bun's output shows a failure, but the run ended|^Bun counted a failed test, but its own record/)
          })
          save(root, REQUEST, verdict.status, verdict.summary)
          expect(holdOf(root, REQUEST)).toBe("proposal_unresolved")
        }
      }
      expect(decide({ ...good, ...none, code: 137, done: false, errors: ASSERTION + MARK })).toEqual({
        status: "failed", summary: "Bun's output shows a failure, but the run ended before Bun finished its own record."
      })
    })

    test("is a failure after every other sign of one, and a missing package excuses nothing there", () => {
      const printed = [
        ASSERTION, "expect(received).toBe(expected)\n", "AssertionError: Expected values to be strictly equal:\n",
        " 1 pass\n 1 fail\n", described(SYNTAX), described(""), `${HEADING}\n`, described(MISSING), described(DENIED)
      ]
      for (const ending of [...cut, ...incomplete]) {
        for (const errors of printed) {
          expect({ ending, errors, ...decide({ ...ending, errors }) }).toMatchObject({ ending, errors, status: "failed" })
        }
      }
    })

    test("has no verdict without such a sign, and the reason is how it ended", () => {
      const printed = [
        "", "bun test v1.4.1 (4661e494f)\n\na.test.ts:\n", "(pass) first [0.11ms]\n", " 2 pass\n 0 fail\n", MISSING, DENIED,
        // These only talk about a failure.
        "(pass) prints (fail) for a wrong result [0.11ms]\n", "(skip) prints (fail) for a wrong result\n",
        "(todo) prints (fail) for a wrong result\n", "error: the fixture is broken\n", "a wrong test has to fail\n"
      ]
      for (const ending of [...cut, ...incomplete]) {
        const summary = ending.code === 86 ? /^Project code ended Bun/ : ending.code === 0 ? /^Bun's own record/ : /^Bun stopped before/
        for (const errors of printed) {
          expect({ ending, errors, ...decide({ ...ending, errors }) }).toEqual({
            ending, errors, status: "unavailable", summary: expect.stringMatching(summary)
          })
        }
      }
      // Without the proof that the sandbox was closed, nothing that ran counts.
      expect(decide({ ...good, ...none, code: 137, ready: false, errors: ASSERTION + MARK }).status).toBe("unavailable")
    })

    test("is a failure when the sign stood in output that was too long to keep", () => {
      for (const ending of [...cut, ...incomplete]) {
        for (const text of [MARK, ASSERTION, described(SYNTAX)]) {
          expect({ ending, text, ...decide({ ...ending, earlier: signsIn(text), errors: "noise\n" }) })
            .toMatchObject({ ending, text, status: "failed" })
        }
      }
      // Bun ended by itself and its totals are there. A file that lacks a package stays excused, and a failed test never is.
      const excused = { ...good, ...none, code: 1, errors: outside(MISSING) }
      expect(decide({ ...excused, earlier: signsIn(described(MISSING)) }).status).toBe("unavailable")
      expect(decide({ ...excused, earlier: signsIn(MARK) }).status).toBe("failed")
    })

    test("is not the same as a complete pass, which text never takes back", () => {
      // A project that tests a test runner can print all of this and pass.
      expect(decide({ ...good, errors: ASSERTION + MARK })).toEqual(decide(good))
      expect(decide(good).status).toBe("passed")
    })
  })

  describe("a file that did not load and got no reason", () => {
    const [A, M, Z] = ["src/a.test.ts", "src/m.test.ts", "src/z.test.ts"] as const
    const SHARED = "error: Cannot find package 'left-orchard' from '/x/src/shared.ts'"
    /** What Bun 1.4.1 prints when files do not load. Without a text it counts the problem and describes nothing. */
    const unloaded = (...files: ReadonlyArray<readonly [path: string, text: string]>): string =>
      `bun test v1.4.1 (4661e494f)\n${files.map(([path, text]) =>
        `\n${path}:\n\n${HEADING}\n${LINE}\n${text === "" ? "" : `${text}\n`}${LINE}\n\n`).join("")}\n 0 pass\n ${files.length} fail\n ${files.length} error${files.length === 1 ? "" : "s"}\nRan ${files.length} tests across ${files.length} files. [36.00ms]\n`
    /** Bun writes no report when no test ran. */
    const ended = (errors: string, change: Partial<Evidence> = {}): Evidence =>
      ({ code: 1, done: false, earlier: signsIn(""), errors, ready: true, report: null, reported: false, ...change })
    const first = ended(unloaded([A, SHARED], [Z, ""]))
    const alone = ended(unloaded([Z, SHARED]))
    const unclear: Verdict = {
      status: "failed",
      summary: "Bun could not load or finish every test file, and it gave no clear reason for at least one of them. " +
        "The output also names a missing package, which Studio never installs, so that may have caused a failure."
    }

    test("is a failure until it repeats the same missing package alone", () => {
      expect(silentFiles(first, [A, Z])).toEqual([Z])
      expect(decide(first)).toEqual(unclear)
      expect(decide(first, [alone])).toEqual({ status: "unavailable", summary: expect.stringMatching(/^The tests need packages/) })
      // The counts are those of the whole run.
      const report = { passed: 3, failed: 0, skipped: 0 }
      expect(decide({ ...first, report, reported: true }, [alone])).toEqual({
        status: "unavailable", summary: expect.stringMatching(/^3 passed, 0 failed\. The tests need packages/)
      })
    })

    test("stays a failure when it does anything else alone", () => {
      const passed = { passed: 1, failed: 0, skipped: 0 }
      const others: readonly Evidence[] = [
        // Its own error prints nothing, so it is silent again.
        ended(unloaded([Z, ""])),
        ended(unloaded([Z, SYNTAX])), ended(unloaded([Z, SHARED], [Z, SYNTAX])), ended(unloaded([Z, SHARED], [Z, ""])),
        // Bun never described these in the whole run, so they are not what it left out there.
        ended(unloaded([Z, SHARED.replace("left", "right")])), ended(unloaded([Z, SHARED.replace("shared", "other")])),
        ended(unloaded([Z, DENIED])),
        // It loads alone, so a package was not what stopped it.
        { ...good, report: passed }, { ...good, code: 1, report: { ...passed, failed: 1 } },
        { ...alone, report: { ...passed, failed: 1 }, reported: true }, { ...alone, reported: true },
        { ...alone, ready: false }, { ...alone, code: 0 }, { ...alone, code: 86 }, { ...alone, code: 137 }, { ...alone, code: null },
        ended(""), ended(SHARED),
        // A test failed in it, and its report is gone.
        ended(MARK + unloaded([Z, SHARED])), { ...alone, earlier: signsIn(MARK) }
      ]
      for (const other of others) expect({ other, ...decide(first, [other]) }).toEqual({ other, ...unclear })
    })

    test("stays a failure and holds the branch when its run alone is silent and gives no usable reason", () => {
      const { root } = makeProject()
      cleanups.push(() => rmSync(root, { recursive: true, force: true }))
      /** Keeps the verdict as the app does and asks the host about the branch. */
      const settle = (whole: Evidence, answers: readonly Evidence[]): Verdict & { readonly hold: HoldCode | null } => {
        const verdict = decide(whole, answers)
        save(root, REQUEST, verdict.status, verdict.summary)
        return { ...verdict, hold: holdOf(root, REQUEST) }
      }
      const held = { ...unclear, hold: "proposal_unresolved" as const }
      const silent: readonly string[] = [
        // No problem at all. "Every problem is excused" is true of these, and it must not be enough.
        "", " \n\t\n", unloaded(),
        // A problem with an empty or blank description.
        unloaded([Z, ""]), unloaded([Z, " \t "]), unloaded([Z, "\n \n"]),
        // A count without a problem, and a problem without a count.
        " 0 pass\n 1 fail\n 1 error\n", `${HEADING}\n`, `${HEADING}\n${LINE}\n${LINE}\n`,
        // A good reason does not cover a blank one beside it.
        unloaded([Z, SHARED], [Z, " "]), unloaded([Z, " "], [Z, SHARED])
      ]
      const changes: ReadonlyArray<Partial<Evidence>> = [
        {}, { code: 0, done: true }, { done: true, report: { passed: 0, failed: 0, skipped: 0 }, reported: true }
      ]
      const both = ended(unloaded([A, SHARED], [M, ""], [Z, ""]))
      const clear = ended(unloaded([M, SHARED]))
      for (const errors of silent) {
        for (const change of changes) {
          const file = ended(errors, change)
          expect({ file, ...settle(first, [file]) }).toEqual({ file, ...held })
          // Another file that explains itself does not speak for this one.
          for (const answers of [[clear, file], [file, clear]]) expect({ file, ...settle(both, answers) }).toEqual({ file, ...held })
        }
      }
      // With its reason the same file is excused, so only the missing reason held the branch.
      expect(settle(first, [alone])).toMatchObject({ status: "unavailable", hold: null })
      expect(settle(both, [clear, alone])).toMatchObject({ status: "unavailable", hold: null })
    })

    test("needs an answer of its own", () => {
      const both = ended(unloaded([A, SHARED], [M, ""], [Z, ""]))
      expect(silentFiles(both, [A, M, Z])).toEqual([M, Z])
      expect(decide(both, [ended(unloaded([M, SHARED])), alone]).status).toBe("unavailable")
      for (const answers of [[], [alone], [alone, ended(unloaded([M, ""]))], [ended(unloaded([M, ""])), alone], [alone, alone, alone]]) {
        expect(decide(both, answers)).toEqual(unclear)
      }
      // Nothing was left out of the first run here, so there is nothing to add.
      expect(decide(ended(unloaded([A, SHARED])), [alone]).status).toBe("failed")
    })

    test("is not asked again when something else already speaks for a failure", () => {
      const rows: readonly Evidence[] = [
        ended(unloaded([A, SHARED], [M, SYNTAX], [Z, ""])), ended(unloaded([A, SYNTAX], [M, SHARED], [Z, ""])),
        ended(unloaded([A, SYNTAX], [Z, ""])),
        // Bun leaves out only what it has described, and here it described nothing.
        ended(unloaded([Z, ""])), ended(unloaded([A, ""], [Z, ""])),
        { ...first, report: { passed: 1, failed: 1, skipped: 0 }, reported: true }, { ...first, reported: true },
        // The start was cut off.
        ended(first.errors.slice(first.errors.indexOf(SHARED))),
        // Bun marked a failed test, and its report is gone.
        ended(MARK + first.errors), { ...first, earlier: signsIn(MARK) }
      ]
      for (const row of rows) {
        expect({ row, files: silentFiles(row, [A, M, Z]) }).toEqual({ row, files: [] })
        for (const answers of [[], [alone], [alone, alone]]) expect({ row, status: decide(row, answers).status }).toEqual({ row, status: "failed" })
      }
    })

    test("is not asked again when its name is not certain", () => {
      // The project printed the name of another file, or the name is none of the test files.
      const named = (text: string): Evidence => ended(first.errors.replace(`\n${Z}:\n`, `\n${Z}:\n${text}`))
      expect(silentFiles(named("a line of the project\n"), [A, M, Z])).toEqual([Z])
      for (const [row, tests] of [
        [named(`${A}:\n`), [A, Z]], [named(`${Z}:\n`), [A, Z]], [first, [A]], [ended(first.errors.replace(`\n${Z}:\n`, "\n")), [A, Z]]
      ] as const) {
        expect({ row, files: silentFiles(row, tests) }).toEqual({ row, files: [] })
        expect(decide(row, [])).toEqual(unclear)
      }
    })
  })

  test("output full of empty lines is judged at once", () => {
    const start = performance.now()
    expect(decide({ ...good, code: 1, errors: `${"\n".repeat(1024 * 1024)}x` }).status).toBe("unavailable")
    for (const part of ["\n", " ", " \n", "1", "(fail)", "error: "]) {
      const errors = part.repeat(1024 * 1024 / part.length)
      expect({ part, status: decide({ ...good, code: 137, done: false, errors, report: null }).status }).toEqual({ part, status: "unavailable" })
    }
    expect(performance.now() - start).toBeLessThan(5_000)
  })

  test("the time limit leaves the app time to read the answer", () => {
    expect(LIMITS.ms).toBe(90_000)
  })

  test("the name of a run folder tells one process from every other", () => {
    expect(runPrefix(12)).toBe("smithers-proposal-test-12-")
    // `removeStale` looks for the shorter start, so it also finds folders with a process id.
    expect(runPrefix(12)).toStartWith(RUN_PREFIX)
    for (const other of [`${runPrefix(123)}AbCdEf`, `${runPrefix(1)}2AbCdE`, `${RUN_PREFIX}12AbCd`]) {
      expect(other.startsWith(runPrefix(12))).toBe(false)
    }
  })

  test.if(!isMac)("nothing runs without macOS", async () => {
    expect(await testProposal("/nowhere", REQUEST, new AbortController().signal)).toMatchObject({ status: "unavailable" })
  })
})

test("a line that is not a request gets no answer", async () => {
  const { root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  mkdirSync(home, { mode: 0o700 })
  for (const input of ["", "{}\n", `${JSON.stringify({ ...REQUEST, command: MARK })}\n`, "x".repeat(100_000)]) {
    expect(await begin(home, input).result).toEqual({ code: 1, out: "", err: "The test request is not valid.\n", left: [] })
  }
})

describe.if(isMac)("a sealed proposal", () => {
  let desk: Desk
  beforeAll(async () => {
    desk = await openDesk()
  })
  afterAll(async () => {
    await desk.close()
    // No run of this file left a folder behind, neither in a helper nor in this process.
    expect([...leftovers, ...sinceStart(process.pid)].filter((name) => existsSync(join(BASE, name)))).toEqual([])
  })

  /** What the same tests say in the person's own checkout. */
  const live = (): number | null =>
    spawnSync(BUN, ["--no-install", "test"], {
      cwd: desk.project, env: { PATH: "/usr/bin:/bin", HOME: desk.root, TMPDIR: desk.root, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }
    }).status
  const edit = (slug: string): void => {
    const paths = ["src/slug.ts", "src/slug.test.ts"].map((path) => join(desk.project, path))
    const before = paths.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : null))
    cleanups.push(() => paths.forEach((path, index) => {
      const text = before[index] ?? null
      if (text === null) rmSync(path, { force: true })
      else writeFileSync(path, text)
    }))
    writeFileSync(join(desk.project, "src/slug.ts"), slug)
    writeFileSync(join(desk.project, "src/slug.test.ts"), SLUG_TEST)
  }

  test("fails although the checkout passes", async () => {
    const request = await desk.propose({ "src/slug.ts": WRONG_SLUG, "src/slug.test.ts": SLUG_TEST })
    edit(SLUG)
    const before = fingerprint(desk.project)
    expect(live()).toBe(0)
    expect(await check(desk, request)).toEqual({
      status: "failed", summary: "0 passed, 1 failed. Bun tested an isolated copy of this exact proposal."
    })
    expect(fingerprint(desk.project)).toEqual(before)
  })

  test("passes although the checkout fails", async () => {
    const request = await desk.propose({ "src/slug.test.ts": SLUG_TEST })
    edit(WRONG_SLUG)
    const before = fingerprint(desk.project)
    expect(live()).toBe(1)
    expect(await check(desk, request)).toEqual({
      status: "passed", summary: "1 passed, 0 failed. Bun tested an isolated copy of this exact proposal."
    })
    expect(fingerprint(desk.project)).toEqual(before)
  })

  test("reaches nothing outside its copy and its scratch folder", async () => {
    const outside = join(desk.root, "outside.txt")
    writeFileSync(outside, MARK)
    let asked = 0
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
      asked += 1
      return new Response(MARK)
    } })
    cleanups.push(() => server.stop(true))
    const closed = [outside, join(desk.project, "src/slug.ts"), desk.settingsFile]
    const request = await desk.propose({ "src/reach.test.ts": `import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const works = (action: () => unknown): boolean => {
  try {
    action()
    return true
  } catch {
    return false
  }
}
test("files outside are closed", () => {
  for (const path of ${JSON.stringify(closed)}) expect([path, works(() => readFileSync(path))]).toEqual([path, false])
  for (const path of ["/Users", "/Applications", ${JSON.stringify(desk.root)}]) expect([path, works(() => readdirSync(path))]).toEqual([path, false])
  expect(works(() => writeFileSync(${JSON.stringify(join(desk.root, "written.txt"))}, "x"))).toBe(false)
})
test("the copy can be read and not changed", () => {
  expect(readFileSync("src/slug.ts", "utf8")).toContain("toLowerCase")
  expect(works(() => writeFileSync("src/slug.ts", "x"))).toBe(false)
  expect(works(() => writeFileSync("src/new.ts", "x"))).toBe(false)
  expect(existsSync(".git")).toBe(false)
})
test("the scratch folder can be written", () => {
  const path = join(tmpdir(), "note.txt")
  writeFileSync(path, "x")
  expect(readFileSync(path, "utf8")).toBe("x")
})
test("no other program starts", () => {
  expect(works(() => Bun.spawnSync(["/bin/echo", "x"]))).toBe(false)
  expect(spawnSync("/bin/echo", ["x"]).status).not.toBe(0)
  expect(spawnSync(process.execPath, ["--version"]).status).not.toBe(0)
})
test("no other process gets a signal", () => {
  expect(works(() => process.kill(process.ppid, 0))).toBe(false)
})
test("the network is closed", async () => {
  const answer = await fetch("http://127.0.0.1:${server.port}/").then(() => "open", () => "closed")
  expect(answer).toBe("closed")
})
test("the environment holds nothing of the person", () => {
  // The shell that sets the limits adds the last four, and Bun adds NODE_ENV and TZ.
  const known = [
    "BUN_RUNTIME_TRANSPILER_CACHE_PATH", "CI", "DO_NOT_TRACK", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR",
    "NODE_ENV", "TZ", "OLDPWD", "PWD", "SHLVL", "_"
  ]
  expect(Object.keys(process.env).filter((name) => !known.includes(name) && !name.startsWith("__CF"))).toEqual([])
})
` })
    expect(await check(desk, request)).toEqual({
      status: "passed", summary: "7 passed, 0 failed. Bun tested an isolated copy of this exact proposal."
    })
    expect(asked).toBe(0)
    expect(existsSync(join(desk.root, "written.txt"))).toBe(false)
  })

  const outcomes: ReadonlyArray<readonly [string, string, Verdict["status"], RegExp]> = [
    ["skips every test", `import { test } from "bun:test"\ntest.skip("a", () => {})\ntest.todo("b")\n`, "unavailable", /^Every test was skipped/],
    ["holds no test", "export const nothing = 1\n", "unavailable", /nothing was tested|no result|not count as a pass/],
    ["leaves tests out", `import { test } from "bun:test"\ntest.only("a", () => {})\ntest("b", () => { throw 1 })\n`, "unavailable", /\.only/],
    ["exits with 0", inTest("  process.exit(0)"), "unavailable", /^Project code ended Bun/],
    ["exits with 0 another way", inTest("  (process as unknown as { reallyExit(code: number): void }).reallyExit(0)"), "unavailable", /^Project code ended Bun/],
    ["exits with 0 before its tests", `process.exit(0)\n${SLUG_TEST}`, "unavailable", /^Project code ended Bun/],
    ["kills itself", inTest(`  process.kill(process.pid, "SIGKILL")\n  await Bun.sleep(5_000)`), "unavailable", /^Bun stopped before/],
    ["needs a package", LACKING, "unavailable", /need packages that are not part/],
    // Bun records a failed test and not its cause, so this cannot be told from a wrong result.
    ["writes into the project", WRITES, "failed", /^1 passed, 1 failed\. .*names something that isolation blocks/],
    ["cannot be parsed", UNPARSABLE, "failed", /could not load or finish every test file|[1-9]\d* failed/]
  ]
  for (const [name, text, status, summary] of outcomes) {
    test(`that ${name} is ${status}`, async () => {
      const request = await desk.propose({ "src/case.test.ts": text })
      expect(await check(desk, request)).toEqual({ status, summary: expect.stringMatching(summary) })
    })
  }

  test("that hides a failure behind its exit code still fails", async () => {
    const request = await desk.propose({
      "src/hidden.test.ts": inTest(`  process.on("exit", () => { process.exitCode = 0 })\n  process.exitCode = 0\n  expect(1).toBe(2)`)
    })
    expect((await check(desk, request)).status).toBe("failed")
  })

  test("that writes its own report and exits is no pass", async () => {
    const forged = `<?xml version="1.0" encoding="UTF-8"?>\\n<testsuites name="bun test" tests="1" failures="0">\\n<testcase name="a" />\\n</testsuites>\\n`
    const request = await desk.propose({ "src/forged.test.ts": inTest(`  const { join } = await import("node:path")
  const { writeFileSync } = await import("node:fs")
  const proof = join(process.env.TMPDIR ?? "", "../proof")
  writeFileSync(join(proof, "report.xml"), "${forged.replaceAll(`"`, `\\"`)}")
  writeFileSync(join(proof, "done"), "0".repeat(64))
  process.exit(0)`) })
    expect((await check(desk, request)).status).toBe("unavailable")
  })

  test("without tests is not tested", async () => {
    const request = await desk.propose({ "src/slug.ts": WRONG_SLUG })
    expect(await check(desk, request)).toEqual({
      status: "unavailable", summary: "This proposal has no Bun test files, so nothing was tested."
    })
  })

  test("never puts its output into the answer", async () => {
    const request = await desk.propose({ "src/loud.test.ts": `import { expect, test } from "bun:test"
test("${MARK} <b>name</b>", () => {
  for (let count = 0; count < 200; count++) {
    console.log("${MARK}".repeat(1_000))
    console.error("${MARK}".repeat(1_000))
  }
  expect("${MARK}").toBe("other")
})
` })
    const result = await begin(desk.home, JSON.stringify(request)).result
    expect(read(request, result)).toMatchObject({ status: "failed", summary: expect.stringMatching(/^0 passed, 1 failed\. /) })
    expect(result.out + result.err).not.toContain(MARK)
  })

  test("is tested only under its exact current identity", async () => {
    const request = await desk.propose({ "src/slug.test.ts": SLUG_TEST })
    const other = await desk.propose({ "src/slug.test.ts": `${SLUG_TEST}// another proposal\n` })
    const moved = { status: "unavailable" as const, summary: expect.stringMatching(/no longer the current one/) }
    const changes: ReadonlyArray<Partial<ProposalRequest>> = [
      { revision: 2 }, { base: "a".repeat(40) }, { candidate: other.candidate }, { tree: other.tree }, { task: other.task },
      { task: "unknown" }, { repo: "unknown" }, { candidate: other.candidate, tree: other.tree }
    ]
    for (const change of changes) expect(await check(desk, { ...request, ...change })).toEqual(moved)

    // A permission that changed since the host started has no journal yet.
    const settings = readFileSync(desk.settingsFile, "utf8")
    cleanups.push(() => writeFileSync(desk.settingsFile, settings))
    writeFileSync(desk.settingsFile, settings.replace(`"src/"`, `"./"`))
    expect(await check(desk, request)).toEqual(moved)
    writeFileSync(desk.settingsFile, "{")
    expect(await check(desk, request)).toEqual({ status: "unavailable", summary: expect.stringMatching(/settings cannot be read/) })
  })

  test("that is replaced during its run gets no result", async () => {
    const request = await desk.propose({ "src/slow.test.ts": inTest("  await Bun.sleep(4_000)") })
    const helper = begin(desk.home, JSON.stringify(request))
    await started(helper)
    await desk.follow(request, { "src/slow.test.ts": inTest("  expect(1).toBe(2)") })
    expect(read(request, await helper.result)).toEqual({
      status: "unavailable", summary: expect.stringMatching(/^The proposal changed while its tests ran/)
    })
  })

  test("that runs too long or takes too much is stopped", async () => {
    const endless = await desk.propose({ "src/endless.test.ts": FOREVER })
    const large = await desk.propose({ "src/large.test.ts": inTest(`  const { writeFileSync } = await import("node:fs")
  writeFileSync(process.env.TMPDIR + "/large", new Uint8Array(4_000_000))
  for (;;) {}`) })
    const stopped = (summary: RegExp) => ({ status: "unavailable" as const, summary: expect.stringMatching(summary) })
    expect(await testHere(desk, endless, { ms: 4_000 })).toEqual(stopped(/^The tests did not finish within 4 seconds/))
    expect(await testHere(desk, endless, { memoryBytes: 1 })).toEqual(stopped(/more memory/))
    expect(await testHere(desk, large, { scratchBytes: 1_000_000 })).toEqual(stopped(/more data/))
    // All three ran in this process. Every process of a run has the folder of that run in its command line.
    expect(processes(join(BASE, runPrefix(process.pid)))).toEqual([])
  })

  const STOPPED: Verdict = { status: "unavailable", summary: "The test run was stopped, so there is no result." }

  test("ends with everything it started when the run is cancelled", async () => {
    const request = await desk.propose({ "src/endless.test.ts": FOREVER })
    const helper = begin(desk.home, JSON.stringify(request))
    const folder = await started(helper)
    expect(processes(folder).length).toBeGreaterThan(0)
    helper.child.kill("SIGTERM")
    expect(read(request, await helper.result)).toEqual(STOPPED)
    expect(existsSync(folder)).toBe(false)
    expect(processes(folder)).toEqual([])
  })

  test("leaves the run of another Studio alone when it is cancelled at the same time", async () => {
    const other = await openDesk()
    cleanups.push(() => other.close())
    const files = { "src/endless.test.ts": FOREVER }
    const request = await desk.propose(files)
    const otherRequest = await other.propose(files)
    const helper = begin(desk.home, JSON.stringify(request))
    const otherHelper = begin(other.home, JSON.stringify(otherRequest))
    const folder = await started(helper)
    const otherFolder = await started(otherHelper)
    // Each one sees only its own folder, although both stand in the same place now.
    expect([helper.runs(), otherHelper.runs()]).toEqual([[basename(folder)], [basename(otherFolder)]])
    expect(folder).not.toBe(otherFolder)

    helper.child.kill("SIGTERM")
    expect(read(request, await helper.result)).toEqual(STOPPED)
    expect(existsSync(folder)).toBe(false)
    expect(processes(folder)).toEqual([])
    expect(otherHelper.runs()).toEqual([basename(otherFolder)])
    expect(processes(otherFolder).length).toBeGreaterThan(0)

    otherHelper.child.kill("SIGTERM")
    expect(read(otherRequest, await otherHelper.result)).toEqual(STOPPED)
    expect(existsSync(otherFolder)).toBe(false)
    expect(processes(otherFolder)).toEqual([])
  })

  test("does not outlive a helper that is killed", async () => {
    const request = await desk.propose({ "src/endless.test.ts": FOREVER })
    const helper = begin(desk.home, JSON.stringify(request))
    const folder = await started(helper)
    // A later run removes the folder once it is old. This test does not wait for that.
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }))
    helper.child.kill("SIGKILL")
    // Nobody was there to remove the folder. This also shows that a leftover of this very program is noticed.
    expect(await helper.result).toMatchObject({ out: "", left: [basename(folder)] })
    await until(() => processes(folder).length === 0)
  })

  test("removes only folders that are old, with or without a process id in their name", async () => {
    const request = await desk.propose({ "src/slug.ts": WRONG_SLUG })
    /** No helper has the id of this process, so no other copy of this file takes such a folder for its own. */
    const make = (start: string, minutes: number): string => {
      const folder = mkdtempSync(join(BASE, start))
      cleanups.push(() => rmSync(folder, { recursive: true, force: true }))
      writeFileSync(join(folder, "note.txt"), MARK)
      const time = new Date(Date.now() - minutes * 60_000)
      utimesSync(folder, time, time)
      return folder
    }
    // Studio named its folders without an id before, and a crash can have left one of those as well.
    const starts = [RUN_PREFIX, runPrefix(process.pid)]
    const old = starts.map((start) => make(start, 11))
    const young = starts.map((start) => make(start, 5))
    expect((await check(desk, request)).summary).toBe("This proposal has no Bun test files, so nothing was tested.")
    // A run of another Studio may be removing the same old folder right now.
    await until(() => !old.some((folder) => existsSync(folder)))
    expect(young.map((folder) => readFileSync(join(folder, "note.txt"), "utf8"))).toEqual([MARK, MARK])
  })
})

describe.if(isMac)("a proposal that also lacks something", () => {
  let desk: Desk
  beforeAll(async () => {
    desk = await openDesk()
  })
  afterAll(() => desk.close())

  const settleOne =(request: ProposalRequest): Promise<Settled> => settleOn(desk, request)
  const settle = async (files: Readonly<Record<string, string>>): Promise<Settled> => settleOne(await desk.propose(files))
  /** The same two files under both orders of their names. */
  const orders = (one: string, two: string): ReadonlyArray<Readonly<Record<string, string>>> =>
    [{ "src/a.test.ts": one, "src/z.test.ts": two }, { "src/a.test.ts": two, "src/z.test.ts": one }]

  /** Two files that load one module, which lacks a package. Bun describes that for the first file only. */
  const SHARES = `import "./shared.ts"\n${SLUG_TEST}`
  const SHARED = {
    "src/shared.ts": `import "left-orchard"\nexport const shared = 1\n`, "src/a.test.ts": SHARES, "src/z.test.ts": SHARES
  }
  /** A real error of the file itself. It holds no other error, so Bun may print nothing for it. */
  const WORDLESS = `${SLUG_TEST}throw new AggregateError([])\n`

  const ASSERTED = `import assert from "node:assert"\nimport { test } from "bun:test"\ntest("sum", () => assert.equal(1, 2))\n`
  // The counts show that Bun's report stays whole beside a file that it could not load.
  const mixes: ReadonlyArray<readonly [string, string, string, RegExp]> = [
    ["a failed expectation and a missing package", inTest("  expect(1).toBe(2)"), LACKING, /^1 passed, 1 failed\. .*names a missing package/],
    ["a failed node:assert and a missing package", ASSERTED, LACKING, /^0 passed, 1 failed\. .*names a missing package/],
    ["a failed expectation and a blocked write", inTest("  expect(1).toBe(2)"), WRITES, /^2 passed, 2 failed\. .*isolation blocks/],
    ["a failed node:assert and a blocked write", ASSERTED, WRITES, /^1 passed, 2 failed\. .*isolation blocks/]
  ]
  for (const [name, failing, lacking, summary] of mixes) {
    test(`is held after ${name}, in either order`, async () => {
      for (const files of orders(failing, lacking)) expect(await settle(files)).toEqual(held(summary))
    })
  }

  test("is held when one file has both, in either order", async () => {
    const head = `import { expect, test } from "bun:test"\nimport { writeFileSync } from "node:fs"\n`
    const wrong = `test("wrong", () => expect(1).toBe(2))\n`
    const blocked = `test("blocked", () => writeFileSync("made.txt", "x"))\n`
    for (const text of [head + wrong + blocked, head + blocked + wrong]) {
      expect(await settle({ "src/case.test.ts": text })).toEqual(held(/^0 passed, 2 failed\. .*isolation blocks/))
    }
  })

  test("is held when a failed test only prints such an error", async () => {
    const printed: ReadonlyArray<readonly [string, RegExp]> = [
      [`  try { require("node:fs").writeFileSync("made.txt", "x") } catch (error) { console.error(error) }`, /isolation blocks/],
      [`  await import(["left", "orchard"].join("-")).catch((error) => console.error(error))`, /missing package/],
      [`  console.error("error: Cannot find package 'left-orchard' from '/x'")`, /missing package/]
    ]
    for (const [body, summary] of printed) {
      const verdict = await settle({ "src/case.test.ts": inTest(`${body}\n  expect(1).toBe(2)`) })
      expect(verdict).toEqual(held(/^1 passed, 1 failed\. /))
      expect(verdict.summary).toMatch(summary)
    }
  })

  test("is held when a package is missing inside a test, because Bun records that as a failed test", async () => {
    // Bun cannot know this name before the test runs, so the file itself loads.
    const text = inTest(`  await import(["left", "orchard"].join("-"))`)
    expect(await settle({ "src/case.test.ts": text })).toEqual(held(/^1 passed, 1 failed\. .*names a missing package/))
  })

  test("is held when another file cannot be loaded for a reason of its own", async () => {
    const thrown = `import assert from "node:assert"\n${SLUG_TEST}assert.equal(1, 2)\n`
    const noisy = inTest(`  console.error("error: Cannot find package 'left-orchard' from '/x'")`)
    for (const files of [...orders(UNPARSABLE, LACKING), ...orders(thrown, LACKING), ...orders(UNPARSABLE, noisy)]) {
      expect(await settle(files)).toEqual(held(/names a missing package/))
    }
  })

  test("is free when packages are all that is missing", async () => {
    expect(await settle({ "src/case.test.ts": LACKING })).toEqual(free(/need packages that are not part/))
    for (const files of orders(SLUG_TEST, LACKING)) {
      expect(await settle(files)).toEqual(free(/^1 passed, 0 failed\. The tests need packages that are not part/))
    }
    // Both files fail because of the one module that they share.
    expect(await settle(SHARED)).toEqual(free(/^The tests need packages that are not part/))
    // Each file that Bun says nothing about is loaded alone, and the counts stay those of the whole run.
    expect(await settle({ ...SHARED, "src/m.test.ts": SHARES, "src/other.test.ts": SLUG_TEST }))
      .toEqual(free(/^1 passed, 0 failed\. The tests need packages that are not part/))
  })

  // The name decides whether the real problem comes before, between or after the two files that share the module.
  const beside: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["a failed expectation", inTest("  expect(1).toBe(2)"), /^1 passed, 1 failed\. .*names a missing package/],
    ["a file that cannot be parsed", UNPARSABLE, /names a missing package/],
    ["a file that throws while it loads", `${SLUG_TEST}throw new Error("broken")\n`, /names a missing package/],
    ["a file whose own error may print nothing", WORDLESS, /names a missing package/]
  ]
  for (const [name, text, summary] of beside) {
    test(`is held when two files share a missing package beside ${name}, in any order`, async () => {
      for (const path of ["src/0.test.ts", "src/m.test.ts", "src/zz.test.ts"]) {
        expect({ path, ...await settle({ ...SHARED, [path]: text }) }).toEqual({ path, ...held(summary) })
      }
    })
  }

  test("is held when two files share a module that is broken itself", async () => {
    // Bun describes the broken module once as well, and the package explains only the first file.
    const broken = `import "./broken.ts"\n${SLUG_TEST}`
    expect(await settle({
      "src/broken.ts": UNPARSABLE, "src/a.test.ts": LACKING, "src/m.test.ts": broken, "src/z.test.ts": broken
    })).toEqual(held(/names a missing package/))
  })

  test("is held for an error without words, and a follow-up without that error is free", async () => {
    const before = await desk.propose({ ...SHARED, "src/z.test.ts": WORDLESS })
    expect(await settleOne(before)).toEqual(held(/names a missing package/))
    // The same proposal fails the same way again, so only another one can go on.
    expect(await settleOne(before)).toEqual(held(/names a missing package/))

    const after = await desk.follow(before, { "src/z.test.ts": SHARES })
    expect(holdOf(desk.home, after)).toBeNull()
    expect(await settleOne(after)).toEqual(free(/^The tests need packages that are not part/))
    expect(holdOf(desk.home, before)).toBe("proposal_unresolved")
  })

  test("is held when the time ends before every silent file was loaded alone, and a person can still stop it", async () => {
    // Alone, this file waits for ever. In the whole run an earlier file has already loaded the module that it needs.
    const waits = `if (!Object.hasOwn(globalThis, "seen")) await new Promise((done) => setTimeout(done, 60_000))\nawait import("./shared.ts")\n`
    const request = await desk.propose({
      ...SHARED, "src/a.test.ts": `Object.assign(globalThis, { seen: true })\nawait import("./shared.ts")\n`, "src/z.test.ts": waits
    })
    // Long enough for the whole run on a busy Mac. The file that waits uses up the rest.
    expect(await testHere(desk, request, { ms: 20_000 })).toEqual({
      status: "failed", summary: expect.stringMatching(/gave no clear reason for at least one/)
    })

    const helper = begin(desk.home, JSON.stringify(request))
    const folder = await started(helper, "scratch-1")
    helper.child.kill("SIGTERM")
    expect(read(request, await helper.result)).toEqual({
      status: "unavailable", summary: "The test run was stopped, so there is no result."
    })
    expect(existsSync(folder)).toBe(false)
    expect(processes(folder)).toEqual([])
  })

  test("is free when the sandbox only kept a file from loading", async () => {
    const text = `import { writeFileSync } from "node:fs"\n${SLUG_TEST}writeFileSync("made.txt", "x")\n`
    for (const files of orders(SLUG_TEST, text)) {
      expect(await settle(files)).toEqual(free(/^1 passed, 0 failed\. A test needs something that isolation blocks/))
    }
  })
})

describe.if(isMac)("a proposal whose run ends before Bun's report", () => {
  let desk: Desk
  beforeAll(async () => {
    desk = await openDesk()
  })
  afterAll(() => desk.close())
  const settle = async (files: Readonly<Record<string, string>>): Promise<Settled> => settleOn(desk, await desk.propose(files))

  /** The second test does this after Bun has written down how the first one ended. */
  const later = (body: string): string => inTest(`  await Bun.sleep(100)\n${body}`)
  const afterFailure = (body: string): string => later(body).replace("expect(1).toBe(1)", "expect(1).toBe(2)")
  const KILL = `  process.kill(process.pid, "SIGKILL")\n  await Bun.sleep(5_000)`
  const SHOWN = /^Bun's output shows a failure, but the run ended before Bun finished its own record\.$/
  /** Puts a whole report without a failed test in the place of Bun's own. */
  const forge = (mode: string): string => {
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="1" failures="0">\n<testcase name="a" />\n</testsuites>\n`
    return `  require("node:fs").writeFileSync(process.env.TMPDIR + "/../proof/report.xml", ${JSON.stringify(text)}, { mode: ${mode} })`
  }

  test("is held when a test failed and the next one kills Bun", async () => {
    expect(await settle({ "src/case.test.ts": afterFailure(KILL) })).toEqual(held(SHOWN))
  })

  test("is held when the failed test is in an earlier file", async () => {
    const wrong = `import { expect, test } from "bun:test"\ntest("wrong", () => expect(1).toBe(2))\n`
    expect(await settle({ "src/a.test.ts": wrong, "src/z.test.ts": later(KILL) })).toEqual(held(SHOWN))
  })

  test("is held when a test failed and project code ends Bun, with or without a report of its own", async () => {
    for (const body of ["  process.exit(0)", `${forge("0o600")}\n  process.exit(0)`]) {
      expect(await settle({ "src/case.test.ts": afterFailure(body) })).toEqual(held(SHOWN))
    }
  })

  test("is held when a test failed and Bun may not replace a report of the project", async () => {
    // Whether Bun gets its own report there or not, the failed test counts.
    expect(await settle({ "src/case.test.ts": afterFailure(forge("0o400")) })).toMatchObject({ status: "failed", hold: "proposal_unresolved" })
  })

  test("is held when a file did not load before Bun was killed", async () => {
    expect(await settle({ "src/a.test.ts": UNPARSABLE, "src/z.test.ts": later(KILL) })).toEqual(held(SHOWN))
    // Bun never counted its problems, so the missing package explains this and excuses nothing.
    expect(await settle({ "src/a.test.ts": LACKING, "src/z.test.ts": later(KILL) }))
      .toEqual(held(/^Bun's output shows a failure, .*names a missing package/))
  })

  test("is held when later output was too long to keep the failure", async () => {
    const noise = `  for (let line = 0; line < 3_000; line++) console.error("x".repeat(1_000))\n  await Bun.sleep(100)\n`
    const request = await desk.propose({ "src/case.test.ts": afterFailure(noise + KILL) })
    const { err, ...rest } = await begin(desk.home, JSON.stringify(request), { STUDIO_DEBUG: "1" }).result
    // The helper prints the output that it kept. The mark is not in it any more.
    expect(err).toMatch(/^exit 137$/m)
    expect(err.includes("(fail)")).toBe(false)
    expect(read(request, { ...rest, err: "" })).toEqual({ status: "failed", summary: expect.stringMatching(SHOWN) })
  })

  test("is a failure when a test failed before a limit ended the run, and a person can still stop it", async () => {
    const endless = await desk.propose({ "src/case.test.ts": afterFailure("  for (;;) {}") })
    const large = await desk.propose({ "src/case.test.ts": afterFailure(
      `  require("node:fs").writeFileSync(process.env.TMPDIR + "/large", new Uint8Array(4_000_000))\n  for (;;) {}`
    ) })
    const failed = { status: "failed" as const, summary: expect.stringMatching(SHOWN) }
    expect(await testHere(desk, large, { scratchBytes: 1_000_000 })).toEqual(failed)
    // Long enough for the first test on a busy Mac. The second one uses up the rest.
    expect(await testHere(desk, endless, { ms: 20_000 })).toEqual(failed)

    const helper = begin(desk.home, JSON.stringify(endless))
    const folder = await started(helper)
    await Bun.sleep(1_000)
    helper.child.kill("SIGTERM")
    expect(read(endless, await helper.result)).toEqual({
      status: "unavailable", summary: "The test run was stopped, so there is no result."
    })
    expect(existsSync(folder)).toBe(false)
    expect(processes(folder)).toEqual([])
  })

  test("is free when Bun showed no failure", async () => {
    // The name of a passed test is no mark.
    const text = later(KILL).replace(`"first"`, `"prints (fail) for a wrong result"`)
    expect(await settle({ "src/case.test.ts": text })).toEqual(free(/^Bun stopped before all tests finished/))
    expect(await settle({ "src/case.test.ts": later("  process.exit(0)") })).toEqual(free(/^Project code ended Bun/))
  })
})

describe.if(isMac)("a proposal in a project that lists packages", () => {
  const LISTED = {
    dependencies: { "left-orchard": "1.0.0", "unused-orchard": "1.0.0" }, devDependencies: { "@jest/globals": "30.0.0" }
  }
  let desk: Desk
  beforeAll(async () => {
    desk = await openDesk({ "package.json": JSON.stringify(LISTED) })
  })
  afterAll(() => desk.close())

  /** It needs no package. Once any test starts, it writes the mark to Bun's error output and then fails. */
  const SENTINEL = `import { expect, test } from "bun:test"\nconsole.error("${MARK}")\ntest("wrong", () => expect(1).toBe(2))\n`
  const USES = `import { left } from "left-orchard"\n${SLUG_TEST}test("left", () => expect(left("a")).toBe("a"))\n`

  /** Keeps the answer as the app does. With this variable the helper also prints each start of Bun and what Bun wrote. */
  async function trace(files: Readonly<Record<string, string>>) {
    const request = await desk.propose(files)
    save(desk.home, request, "started")
    const { err, ...rest } = await begin(desk.home, JSON.stringify(request), { STUDIO_DEBUG: "1" }).result
    const verdict = read(request, { ...rest, err: "" })
    save(desk.home, request, verdict.status, verdict.summary)
    return { request, err, left: rest.left, told: { ...verdict, hold: holdOf(desk.home, request) } }
  }

  const needing: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
    ["a test file", { "src/a.test.ts": SENTINEL, "src/z.test.ts": USES }],
    ["a file that a test loads", {
      "src/a.test.ts": SENTINEL, "src/shared.ts": `import "left-orchard"\nexport const shared = (): number => 1\n`,
      "src/z.test.ts": `import { shared } from "./shared.ts"\n${SLUG_TEST}test("shared", () => expect(shared()).toBe(1))\n`
    }]
  ]
  for (const [name, files] of needing) {
    test(`starts nothing when ${name} needs one of them`, async () => {
      const { err, left, request, told } = await trace(files)
      expect(told).toEqual({
        status: "unavailable", summary: expect.stringMatching(/^The tests import a package that package\.json lists\. .*nothing was run/),
        hold: null
      })
      // Every start of Bun would stand here, with or without the mark.
      expect(err).toBe("")
      expect(left).toEqual([])
      // An earlier failure of the same proposal stays in force.
      save(desk.home, request, told.status, told.summary, true)
      expect(holdOf(desk.home, request)).toBe("proposal_unresolved")
    })

    test(`runs and is held when ${name} needs a package that is not listed`, async () => {
      const unlisted = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, text.replaceAll("left-orchard", "right-orchard")]))
      const { err, told } = await trace(unlisted)
      expect(told).toMatchObject({ status: "failed", hold: "proposal_unresolved" })
      expect(err).toMatch(/^exit 1$/m)
      expect(err).toContain(MARK)
    })
  }

  test("passes when its tests only mention them", async () => {
    const text = `import type { Left } from "left-orchard"
import { type Right } from "left-orchard"
import { Tree } from "left-orchard"
import { expect, test } from "@jest/globals"
import { slug } from "./slug.ts"
// import "left-orchard"
/* import { left } from "left-orchard" */
const text = \`import { left } from "left-orchard"\`
const tree: Tree | Left | Right | null = null
test("slug", () => {
  expect(slug("ABC")).toBe("abc")
  expect(text).toContain('from "left-orchard"')
  expect(tree).toBeNull()
})
`
    const { err, told } = await trace({ "src/slug.test.ts": text })
    expect(told).toEqual({
      status: "passed", summary: "1 passed, 0 failed. Bun tested an isolated copy of this exact proposal.", hold: null
    })
    expect(err).toMatch(/^exit 0$/m)
  })

  test("is held when a test needs one only while it runs", async () => {
    const { told } = await trace({ "src/case.test.ts": inTest(`  await import(["left", "orchard"].join("-"))`) })
    expect(told).toEqual({
      status: "failed", summary: expect.stringMatching(/^1 passed, 1 failed\. .*names a missing package/), hold: "proposal_unresolved"
    })
  })
})

describe.if(isMac)("a project", () => {
  const refuses = async (committed: Readonly<Record<string, string>>, summary: RegExp): Promise<void> => {
    const desk = await openDesk(committed)
    cleanups.push(() => desk.close())
    const request = await desk.propose({ "src/slug.test.ts": SLUG_TEST })
    const result = await begin(desk.home, JSON.stringify(request)).result
    expect(read(request, result)).toEqual({ status: "unavailable", summary: expect.stringMatching(summary) })
    expect(result.left).toEqual([])
  }

  test("with its own bunfig.toml is refused", () => refuses({ "bunfig.toml": "[test]\n" }, /bunfig\.toml/))

  // Only the name stands in this file. It is no dependency and no code.
  test("that names software which never runs here is refused", () =>
    refuses({ "package.json": JSON.stringify({ dependencies: { "@elizaos/core": "1.0.0" } }) }, /never runs on this computer/))
})
