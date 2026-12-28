import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type Command, type Group, type Outcome, type Report, type Runner, runProgram, type StageId, type Status,
  VerificationError, verify, type VerifyOptions
} from "./flow.ts"

setDefaultTimeout(60_000)

const PRIVATE = "private-source-51c8"
const CRASHED = 86
const HANG = "setInterval(() => {}, 1000)"
const BUN_PASS = "bun test v1.4.1\n\n 3 pass\n 1 skip\n 0 fail\n 5 expect() calls\nRan 4 tests across 1 file. [9.00ms]\n"
const CARGO_PASS = "test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s\n"
const CARGO_FAIL = "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n"
const CARGO_EMPTY = "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n"
const FINISHED = "    Finished `dev` profile [unoptimized] target(s) in 0.10s\n"

const compiler = {
  target: "ES2024", lib: ["ESNext", "DOM"], module: "ESNext", moduleResolution: "Bundler", types: [],
  allowImportingTsExtensions: true, strict: true, skipLibCheck: true, noEmit: true
}
const suite = "import { expect, test } from \"bun:test\"\ntest(\"adds\", () => { expect(1 + 1).toBe(2) })\n"
const FILES: Record<string, string> = {
  "Cargo.toml": "[workspace]\nmembers = [\"crates/*\"]\n",
  "Cargo.lock": "version = 4\n",
  "crates/core/src/lib.rs": "pub fn one() -> u8 { 1 }\n",
  "../site/paper/mark.svg": "<svg/>\n",
  "formal/check-operation.ts": "console.log(\"checked\")\n",
  "host/package.json": "{\"type\":\"module\"}\n",
  "host/tsconfig.json": JSON.stringify({ compilerOptions: compiler, include: ["src/**/*.ts"] }),
  "host/src/one.ts": `export const one: number = 1 // ${PRIVATE}\n`,
  "host/test/one.test.ts": suite,
  "protocol/problems.json": "{}\n",
  "web/tsconfig.json": JSON.stringify({ compilerOptions: compiler, include: ["*.ts"], exclude: ["test"] }),
  "web/main.ts": "import type { Shape } from \"./shape.ts\"\nimport \"./page.mjs\"\nconst shape: Shape = { one: 1 }\nconsole.log(shape)\n",
  // The host serves this JSON beside the page, from another folder.
  "web/page.mjs": "import problems from \"./problems.json\" with { type: \"json\" }\nconsole.log(problems)\n",
  "web/shape.ts": "export interface Shape { readonly one: number }\n",
  "web/test/main.test.ts": suite
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Place {
  readonly root: string
  readonly studio: string
  readonly state: string
}

/** A small checkout with every declared input, and a state directory that does not exist yet. */
function project(): Place {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-verification-test-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const studio = join(root, "studio")
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(studio, path)), { recursive: true })
    writeFileSync(join(studio, path), content)
  }
  return { root, studio, state: join(root, "state") }
}

const live = (): AbortSignal => new AbortController().signal

const exited = (exitCode: number, stdout = "", stderr = ""): Outcome => ({ end: "exited", exitCode, stdout, stderr })

/** Stands in for an external program that does its work and says so in its usual words. */
const succeed: Runner = async ({ args, stage }) => {
  if (stage === "web-bundle") {
    const outdir = args[args.indexOf("--outdir") + 1] ?? ""
    writeFileSync(join(outdir, "main.js"), "console.log(1)")
    writeFileSync(join(outdir, "shape.js"), "")
  }
  return exited(0, CARGO_PASS, BUN_PASS + FINISHED)
}

function standIns(answers: Partial<Record<StageId, Runner>> = {}) {
  const calls: Command[] = []
  const runner: Runner = (command, sink, signal) => {
    calls.push(command)
    return (answers[command.stage] ?? succeed)(command, sink, signal)
  }
  return { calls, runner }
}

const forbidden: Runner = () => {
  throw new Error("No program should start")
}

const check = (place: Place, options: Partial<VerifyOptions> = {}, signal = live()): Promise<Report> =>
  verify({
    studio: place.studio, state: place.state, group: "host", run: "r1", env: process.env, runner: forbidden, ...options
  }, signal)

const outline = (report: Report): Array<[StageId, Status, boolean]> =>
  report.stages.map(({ reused, stage, status }) => [stage, status, reused])

const started = (calls: readonly Command[]): StageId[] => calls.map((call) => call.stage)

const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => "resolved", (error: unknown) => error instanceof VerificationError ? error.code : String(error))

/** Waits until a process, or a group given as a negative number, no longer exists. */
async function gone(target: number): Promise<void> {
  for (;;) {
    try {
      process.kill(target, 0)
    } catch {
      return
    }
    await Bun.sleep(20)
  }
}

/** Every value in every table of the engine's own database. */
function dump(file: string): string {
  const db = new Database(file, { readwrite: true })
  try {
    return db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
      .flatMap(({ name }) => db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all())
      .flatMap((row) => Object.values(row))
      .map((value) => value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value))
      .join("\n")
  } finally {
    db.close()
  }
}

async function launch(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn([process.execPath, "--no-install", ...args], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore"
  })
  const stdout = await new Response(child.stdout).text()
  return { code: await child.exited, stdout }
}

/** Runs the host group as r1 in another process, which can die just before or inside `host-test`. */
function elsewhere(place: Place, death: "before" | "inside" | "never") {
  const file = join(place.root, `child-${death}.ts`)
  writeFileSync(file, `
import { spawn } from "node:child_process"
import { verify } from ${JSON.stringify(fileURLToPath(new URL("./flow.ts", import.meta.url)))}
const death = ${JSON.stringify(death)}
const report = await verify({
  studio: ${JSON.stringify(place.studio)}, state: ${JSON.stringify(place.state)},
  group: "host", run: "r1", env: process.env,
  notify: (stage, status) => {
    if (death === "before" && stage === "host-test" && status === "running") process.exit(${CRASHED})
  },
  runner: async (command, sink) => {
    if (death === "inside" && command.stage === "host-test") {
      const survivor = spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { detached: true, stdio: "ignore" })
      sink.started(survivor.pid)
      process.exit(${CRASHED})
    }
    return { end: "exited", exitCode: 0, stdout: "", stderr: ${JSON.stringify(BUN_PASS)} }
  }
}, new AbortController().signal)
console.log(JSON.stringify(report))
process.exit(0)
`)
  return launch([file], place.root)
}

test("each group runs its fixed commands in order, and a repeat replays every receipt", async () => {
  const place = project()
  const tsc = "node_modules/typescript/lib/tsc.js"
  const expected: Record<Group, string[][]> = {
    host: [
      ["host-typecheck", "bun", "host", "--no-install", `./${tsc}`, "--project", "tsconfig.json"],
      ["host-test", "bun", "host", "test", "--no-install", "./test"]
    ],
    web: [
      ["web-typecheck", "bun", "", "--no-install", `./host/${tsc}`, "--project", "web/tsconfig.json"],
      ["web-test", "bun", "", "test", "--no-install", "./web/test"],
      [
        "web-bundle", "bun", "", "build", "--target=browser", "--external=*.json", "--outdir", "scratch",
        "./web/main.ts", "./web/shape.ts"
      ]
    ],
    rust: [
      ["rust-format", "cargo", "", "fmt", "--all", "--", "--check"],
      ["rust-test", "cargo", "", "test", "--locked", "--workspace"],
      ["rust-clippy", "cargo", "", "clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"],
      ["rust-wasm", "cargo", "", "check", "--locked", "--workspace", "--target", "wasm32-unknown-unknown"]
    ],
    formal: [["formal-operation", "bun", "", "--no-install", "formal/check-operation.ts", "--depth", "5"]]
  }
  const scratch = join(tmpdir(), "studio-verify-")
  for (const group of ["host", "web", "rust", "formal"] as const) {
    const { calls, runner } = standIns()
    const options = { group, run: `run-${group}`, depth: group === "formal" ? 5 : undefined }
    const first = await check(place, { ...options, runner })
    expect(calls.map(({ args, cwd, program, stage }) => [
      stage, program === process.execPath ? "bun" : program, relative(place.studio, cwd),
      ...args.map((argument) => argument.startsWith(scratch) ? "scratch" : argument)
    ])).toEqual(expected[group])
    expect(first).toMatchObject({ passed: true, stopped: null, attempts: ["initial"], earlier: [] })
    expect(first.stages.every((stage) => !stage.reused)).toBe(true)
    for (const argument of calls.flatMap((call) => call.args)) {
      if (argument.startsWith(scratch)) expect(existsSync(argument)).toBe(false)
    }

    const second = await check(place, options)
    expect(second).toEqual({ ...first, stages: first.stages.map((stage) => ({ ...stage, reused: true })) })
  }
})

test("real Bun programs satisfy the proofs, and a suite that exits early does not", async () => {
  const place = project()
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(place.studio, "host/node_modules"))
  const host = await check(place, { runner: runProgram })
  expect(outline(host)).toEqual([["host-typecheck", "passed", false], ["host-test", "passed", false]])
  expect(host.stages[1]).toMatchObject({ exitCode: 0, tests: 1, skipped: 0, log: "r1-0-host-test" })
  const web = await check(place, { group: "web", run: "r2", runner: runProgram })
  expect(web.stages.map((stage) => stage.status)).toEqual(["passed", "passed", "passed"])

  writeFileSync(
    join(place.studio, "host/test/one.test.ts"),
    "import { test } from \"bun:test\"\ntest(\"leaves\", () => { process.exit(0) })\n"
  )
  const early = await check(place, { run: "r3", runner: runProgram })
  expect(early).toMatchObject({ passed: false, stopped: "host-test" })
  expect(["failed", "unverified"]).toContain(early.stages[1]?.status ?? "missing")
})

test("a clean exit without proof and every early end are never a pass", async () => {
  const place = project()
  const silent: Omit<Outcome, "end"> = { exitCode: null, stdout: "", stderr: "" }
  const cases: Array<[Group, StageId, Outcome, Status]> = [
    ["host", "host-typecheck", exited(2), "failed"],
    ["host", "host-test", exited(0), "unverified"],
    ["host", "host-test", exited(0, BUN_PASS), "unverified"],
    ["host", "host-test", exited(0, "", " 0 pass\n 0 fail\nRan 0 tests across 1 file. [1.00ms]\n"), "unverified"],
    ["host", "host-test", exited(0, "", " 3 pass\n 1 fail\nRan 4 tests across 1 file. [1.00ms]\n"), "unverified"],
    ["host", "host-test", exited(0, "", " 3 pass\n 0 fail\n"), "unverified"],
    ["host", "host-test", { end: "timed_out", ...silent }, "timed_out"],
    ["host", "host-test", { end: "output_limit", ...silent }, "output_limit"],
    ["rust", "rust-format", { end: "unavailable", ...silent }, "unavailable"],
    ["rust", "rust-test", exited(0, CARGO_EMPTY), "unverified"],
    ["rust", "rust-test", exited(0, CARGO_PASS + CARGO_FAIL), "unverified"],
    ["rust", "rust-clippy", exited(0), "unverified"],
    ["rust", "rust-wasm", exited(0), "unverified"],
    ["web", "web-bundle", exited(0), "unverified"]
  ]
  for (const [index, [group, stage, outcome, status]] of cases.entries()) {
    const { calls, runner } = standIns({ [stage]: async () => outcome })
    const report = await check(place, { group, run: `case-${index}`, runner })
    expect(report).toMatchObject({ passed: false, stopped: stage })
    expect(report.stages.at(-1)).toMatchObject({ stage, status, tests: 0 })
    expect(started(calls).at(-1)).toBe(stage)
  }
  const thrown = await check(place, { run: "thrown" })
  expect(outline(thrown)).toEqual([["host-typecheck", "faulted", false]])
  expect(readFileSync(join(place.state, "failure.log"), "utf8")).toContain("No program should start")
})

test("a failure is replayed until a retry, which keeps passed stages and the failed record", async () => {
  const place = project()
  const failing = standIns({ "host-test": async () => exited(1) })
  const failed = await check(place, { runner: failing.runner })
  expect(outline(failed)).toEqual([["host-typecheck", "passed", false], ["host-test", "failed", false]])
  expect(outline(await check(place))).toEqual([["host-typecheck", "passed", true], ["host-test", "failed", true]])

  const { calls, runner } = standIns()
  const retried = await check(place, { runner, retry: "again" })
  expect(started(calls)).toEqual(["host-test"])
  expect(outline(retried)).toEqual([["host-typecheck", "passed", true], ["host-test", "passed", false]])
  expect(retried).toMatchObject({
    passed: true, attempts: ["initial", "again"], earlier: [{ stage: "host-test", status: "failed", exitCode: 1 }]
  })
  expect(retried.stages[1]).toMatchObject({ tests: 3, skipped: 1, log: "r1-1-host-test" })
  for (const log of ["r1-0-host-test", "r1-1-host-test"]) {
    expect(existsSync(join(place.state, "logs", `${log}.log`))).toBe(true)
  }

  // The same retry id approves nothing new, and leaving it out hides nothing.
  const settled = { ...retried, stages: retried.stages.map((stage) => ({ ...stage, reused: true })) }
  expect(await check(place, { retry: "again" })).toEqual(settled)
  expect(await check(place)).toEqual(settled)
})

test("a changed input invalidates a verdict, and a run keeps its scope", async () => {
  const place = project()
  const { calls, runner } = standIns()
  const before = await check(place, { runner })
  expect(before.passed).toBe(true)
  expect(await codeOf(check(place, { group: "rust" }))).toBe("run_conflict")

  // Another group's sources and installed packages do not belong to this identity.
  appendFileSync(join(place.studio, "crates/core/src/lib.rs"), "// changed\n")
  mkdirSync(join(place.studio, "host/node_modules"))
  expect((await check(place)).passed).toBe(true)

  appendFileSync(join(place.studio, "host/src/one.ts"), "// changed\n")
  expect(await codeOf(check(place))).toBe("inputs_changed")
  expect(await codeOf(check(place, { retry: "again" }))).toBe("inputs_changed")
  const after = await check(place, { runner, run: "r2" })
  expect(after.passed).toBe(true)
  expect(after.identity).not.toBe(before.identity)
  expect(calls).toHaveLength(4)

  writeFileSync(join(place.studio, "host/bunfig.toml"), "")
  expect(await codeOf(check(place, { run: "r2" }))).toBe("inputs_changed")

  const rust = { group: "rust", run: "r3", env: { ...process.env, RUSTUP_TOOLCHAIN: "1.100.0" } } as const
  expect((await check(place, { ...rust, runner })).passed).toBe(true)
  expect((await check(place, { ...rust, env: { ...rust.env, CARGO_BUILD_JOBS: "3" } })).passed).toBe(true)
  expect(await codeOf(check(place, { ...rust, env: { ...rust.env, RUSTUP_TOOLCHAIN: "nightly" } })))
    .toBe("inputs_changed")
})

test("everything that the tests of a group load belongs to its identity", async () => {
  // The host tests serve the page to a browser, and the native tests start that host.
  const shared = ["host/src/one.ts", "protocol/problems.json", "web/shape.ts", "../site/paper/mark.svg"]
  const reads: Record<Group, string[]> = {
    host: shared, rust: ["crates/core/src/lib.rs", ...shared], web: ["host/src/one.ts", "web/shape.ts"],
    formal: ["formal/check-operation.ts", "host/src/one.ts"]
  }
  for (const [group, paths] of Object.entries(reads) as Array<[Group, string[]]>) {
    const place = project()
    const { runner } = standIns()
    for (const [index, path] of paths.entries()) {
      const run = `${group}-${index}`
      expect((await check(place, { group, run, runner })).passed).toBe(true)
      appendFileSync(join(place.studio, path), "\n")
      expect([group, path, await codeOf(check(place, { group, run }))]).toEqual([group, path, "inputs_changed"])
    }
  }
})

test("inputs that move during a stage or between stages end as drift", async () => {
  const place = project()
  const touch = (): void => appendFileSync(join(place.studio, "host/src/one.ts"), "// moved\n")
  const during = standIns({
    "host-typecheck": async (command, sink, signal) => {
      touch()
      return succeed(command, sink, signal)
    }
  })
  expect(outline(await check(place, { runner: during.runner }))).toEqual([["host-typecheck", "drifted", false]])

  const between = standIns()
  const report = await check(place, {
    run: "r2",
    runner: between.runner,
    notify: (stage, status) => {
      if (stage === "host-typecheck" && status === "passed") touch()
    }
  })
  expect(report).toMatchObject({ passed: false, stopped: "host-test" })
  expect(report.stages[1]?.status).toBe("drifted")
  expect(started(between.calls)).toEqual(["host-typecheck"])
})

test("an aborted stage is recorded as interrupted and repeated only after approval", async () => {
  const place = project()
  const controller = new AbortController()
  const { runner } = standIns({
    "host-test": (command, sink, signal) =>
      runProgram({ ...command, args: ["-e", `console.log("ready");${HANG}`] }, {
        started: sink.started,
        write: (chunk) => {
          sink.write(chunk)
          controller.abort()
        }
      }, signal)
  })
  const stopped = await check(place, { runner }, controller.signal)
  expect(outline(stopped)).toEqual([["host-typecheck", "passed", false], ["host-test", "interrupted", false]])
  expect(outline(await check(place))).toEqual([["host-typecheck", "passed", true], ["host-test", "interrupted", true]])
  expect(await codeOf(check(place, {}, AbortSignal.abort()))).toBe("interrupted")

  const approved = standIns()
  expect((await check(place, { runner: approved.runner, retry: "again" })).passed).toBe(true)
  expect(started(approved.calls)).toEqual(["host-test"])
})

test("a stage lost with its process needs approval and an end to its leftover programs", async () => {
  const place = project()
  expect((await elsewhere(place, "inside")).code).toBe(CRASHED)
  const log = readFileSync(join(place.state, "logs", "r1-0-host-test.log"), "utf8")
  const pid = Number(/^pid (\d+)\n/.exec(log)?.[1])
  expect(pid).toBeGreaterThan(1)
  const end = (): void => {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      // It has already ended.
    }
  }
  cleanups.push(end)

  const { calls, runner } = standIns()
  expect(outline(await check(place, { runner })))
    .toEqual([["host-typecheck", "passed", true], ["host-test", "interrupted", true]])
  expect(await codeOf(check(place, { runner, retry: "again" }))).toBe("stage_running")
  expect(calls).toHaveLength(0)

  end()
  await gone(-pid)
  const report = await check(place, { runner, retry: "again" })
  expect(report).toMatchObject({ passed: true, earlier: [{ stage: "host-test", status: "interrupted" }] })
  expect(started(calls)).toEqual(["host-test"])
})

test("a stage lost before its program started waits for its own run and then runs once", async () => {
  const place = project()
  expect((await elsewhere(place, "before")).code).toBe(CRASHED)
  const other = standIns()
  expect((await check(place, { run: "r2", runner: other.runner })).passed).toBe(true)
  expect(started(other.calls)).toEqual(["host-typecheck", "host-test"])
  expect(existsSync(join(place.state, "logs", "r1-0-host-test.log"))).toBe(false)

  const { calls, runner } = standIns()
  expect(outline(await check(place, { runner })))
    .toEqual([["host-typecheck", "passed", true], ["host-test", "passed", false]])
  expect(started(calls)).toEqual(["host-test"])
})

test("another process prints only its report, and this one replays it", async () => {
  const place = project()
  const { code, stdout } = await elsewhere(place, "never")
  expect(code).toBe(0)
  const lines = stdout.trimEnd().split("\n")
  expect(lines).toHaveLength(1)
  const report: Report = JSON.parse(lines[0] ?? "null")
  expect(report.passed).toBe(true)
  expect(await check(place))
    .toEqual({ ...report, stages: report.stages.map((stage) => ({ ...stage, reused: true })) })
})

test("output stays in a private log, and programs receive tool settings without credentials", async () => {
  const place = project()
  const settings = {
    CARGO_TARGET_DIR: "/cache/target", CARGO_BUILD_JOBS: "2", CARGO_NET_OFFLINE: "false", RUSTUP_TOOLCHAIN: "1.100.0",
    TMPDIR: tmpdir()
  }
  const { calls, runner } = standIns({
    "rust-format": async (_command, sink) => {
      sink.write(Buffer.from(PRIVATE))
      return exited(1, PRIVATE, PRIVATE)
    }
  })
  const env = { ...process.env, ...settings, CARGO_REGISTRY_TOKEN: PRIVATE, STUDIO_API_KEY: PRIVATE, NOTE: PRIVATE }
  const report = await check(place, { group: "rust", runner, env })
  expect(report.stopped).toBe("rust-format")
  expect(calls[0]?.env).toMatchObject(settings)
  expect(JSON.stringify(calls[0]?.env)).not.toContain(PRIVATE)

  const log = join(place.state, "logs", `${report.stages[0]?.log}.log`)
  expect(readFileSync(log, "utf8")).toBe(PRIVATE)
  expect(statSync(log).mode & 0o777).toBe(0o600)
  const stored = dump(join(place.state, "engine", "engine.db"))
  expect(stored).toContain("studio/VerifyStageV1")
  expect(stored).toContain("r1-0-rust-format")
  for (const text of [stored, JSON.stringify(report)]) {
    for (const secret of [PRIVATE, place.studio, "/cache/target"]) expect(text).not.toContain(secret)
  }
})

test("unsafe state, ids and inputs are refused before any program starts", async () => {
  const place = project()
  const inside = join(place.studio, "state")
  const shared = join(place.root, "shared")
  mkdirSync(shared)
  chmodSync(shared, 0o755)
  for (const state of [inside, shared, place.root, "relative"]) {
    expect(await codeOf(check(place, { state }))).toBe("unsafe_state")
  }
  expect(existsSync(inside)).toBe(false)

  const invalid: Array<Partial<VerifyOptions>> = [
    { run: "" }, { run: "../r1" }, { run: "R1" }, { retry: "r1" }, { retry: "initial" }, { depth: 5 },
    { group: "formal", depth: 3 }, { group: "formal", depth: 8 }, { group: "formal", depth: 4.5 }
  ]
  for (const options of invalid) expect(await codeOf(check(place, options))).toBe("invalid_input")
  expect(await codeOf(check(place, { retry: "again" }))).toBe("unknown_run")

  symlinkSync(join(place.root, "elsewhere.ts"), join(place.studio, "host/src/link.ts"))
  expect(await codeOf(check(place))).toBe("unsafe_input")
  rmSync(join(place.studio, "Cargo.lock"))
  expect(await codeOf(check(place, { group: "rust" }))).toBe("input_missing")
})

test("one state directory serves one invocation at a time", async () => {
  const place = project()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const { runner } = standIns({
    "host-typecheck": async (command, sink, signal) => {
      entered.resolve()
      await gate.promise
      return succeed(command, sink, signal)
    }
  })
  const first = check(place, { runner })
  await entered.promise
  expect(await codeOf(check(place, { run: "r2" }))).toBe("state_locked")
  gate.resolve()
  expect((await first).passed).toBe(true)
})

test("the program runner bounds time and output and leaves no process behind", async () => {
  const program = (script: string, limits: Partial<Command> = {}): Command => ({
    stage: "host-test", program: process.execPath, args: ["-e", script], cwd: tmpdir(),
    env: { PATH: process.env["PATH"] ?? "" }, timeoutMs: 30_000, outputLimit: 1024, ...limits
  })
  const run = async (command: Command, signal = live()) => {
    const seen: string[] = []
    const outcome = await runProgram(command, {
      started: (pid) => seen.push(`pid ${pid > 1}`),
      write: (chunk) => seen.push(Buffer.from(chunk).toString("utf8"))
    }, signal)
    return { outcome, seen }
  }

  const plain = await run(program("console.log(\"out\");console.error(\"err\");process.exitCode = 3"))
  expect(plain.outcome).toEqual(exited(3, "out\n", "err\n"))
  expect(plain.seen[0]).toBe("pid true")
  expect(plain.seen.slice(1).sort()).toEqual(["err\n", "out\n"])

  expect((await run(program(HANG, { timeoutMs: 200 }))).outcome.end).toBe("timed_out")
  expect((await run(program(HANG), AbortSignal.abort())).outcome.end).toBe("interrupted")
  const noisy = await run(program(`process.stdout.write("x".repeat(5000));${HANG}`))
  expect(noisy.outcome).toMatchObject({ end: "output_limit", stdout: "x".repeat(1024) })
  expect((await run(program("", { program: "studio-program-that-does-not-exist" }))).outcome.end).toBe("unavailable")

  // The leftover holds the pipes open, so the stage could not end while it lived.
  const leftover = await run(program(`
    const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(HANG)}], { stdout: "inherit", stderr: "inherit" })
    console.log(child.pid)
    process.exit(0)
  `))
  expect(leftover.outcome).toMatchObject({ end: "exited", exitCode: 0 })
  const pid = Number(leftover.outcome.stdout)
  expect(pid).toBeGreaterThan(1)
  await gone(pid)
})

test("the command line refuses bad requests without a verdict", async () => {
  const entry = fileURLToPath(new URL("./run.ts", import.meta.url))
  const { root } = project()
  expect(await launch([entry], root)).toEqual({ code: 2, stdout: "" })
  expect(await launch([entry, "--group", "all", "--run", "r1", "--state", root], root)).toEqual({ code: 2, stdout: "" })
  expect(await launch([entry, "--group", "host", "--run", "r1", "--state", "relative"], root)).toEqual({
    code: 2, stdout: "{\"run\":\"r1\",\"passed\":false,\"refused\":\"unsafe_state\"}\n"
  })
  expect(existsSync(join(root, "relative"))).toBe(false)
})
