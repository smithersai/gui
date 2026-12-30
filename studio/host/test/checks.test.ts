/**
 * Runs checks through a disposable cfbox that this file writes outside the project. Every launch, signal,
 * pipe and stop is real. Nothing uses the network unless STUDIO_TEST_CFBOX names the real client. The last
 * tests then send a small made-up project to Cloudflare, and that account pays for three jobs.
 *
 *   STUDIO_TEST_CFBOX=/absolute/path/to/cfbox bun --no-install test ./test/checks.test.ts
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  type CheckCommand, CheckError, type CheckLimits, commandSpec, limitsOf, redefines, runCheck, unsentFiles
} from "../src/checks.ts"
import { GitWorkspaces } from "../src/git.ts"
import { writeProgram } from "./support/program.ts"

setDefaultTimeout(30_000)

const REAL = process.env.STUDIO_TEST_CFBOX
const GIT = "/usr/bin/git"
const TREE = "1".repeat(40)
const FILES = { "src/slug.ts": "export const limit = 40\n", "tests/slug.test.ts": "// checks the limit\n" }
const COMMAND: CheckCommand = {
  runner: "/opt/homebrew/bin/cfbox", run: ["bun", "--no-install", "test"], files: Object.keys(FILES), minutes: 5,
  confirmed: "send-listed-files-to-cloudflare"
}

interface Plan {
  /** Exit codes of `run` and of `stop`. */
  readonly code: number
  readonly stop: number
  readonly out: string
  readonly err: string
  readonly hang: boolean
  /** Ignores the polite signal. */
  readonly stubborn: boolean
}

interface Call {
  readonly args: readonly string[]
  readonly files: Readonly<Record<string, string>>
  readonly cwd: string
  readonly entries: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

const STUB = `
import { appendFileSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
const here = import.meta.dirname
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"))
const args = process.argv.slice(2)
if (plan.stubborn && args[0] === "run") process.on("SIGTERM", () => {})
const upload = args[0] === "run" ? args[args.indexOf("--") - 1] : null
const files = {}
for (const entry of upload === null ? [] : readdirSync(upload, { recursive: true, withFileTypes: true })) {
  if (entry.isDirectory()) continue
  const path = join(entry.parentPath, entry.name)
  files[path.slice(upload.length + 1)] = readFileSync(path, "utf8")
}
appendFileSync(join(here, "calls.jsonl"), JSON.stringify({
  args, files, cwd: process.cwd(), entries: readdirSync("."), env: { ...process.env }
}) + "\\n")
if (upload === null) process.exitCode = plan.stop
else {
  process.stdout.write(plan.out.replaceAll("{upload}", upload))
  process.stderr.write(plan.err)
  if (plan.hang) setInterval(() => {}, 1000)
  else process.exitCode = plan.code
}
`

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function put(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
}

async function folders() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "studio-checks-")))
  roots.push(root)
  const [project, stateDir, tools] = [join(root, "project"), join(root, "state"), join(root, "tools")]
  for (const folder of [project, stateDir, join(stateDir, "scratch"), tools]) await mkdir(folder, { mode: 0o700 })
  return { project, stateDir, tools }
}

/** `fill` writes the sealed tree, so a test can also export something that Git would refuse. */
async function fixture(plan: Partial<Plan> = {}, fill = (folder: string): Promise<void> => put(folder, FILES)) {
  const { project, stateDir, tools } = await folders()
  // npm installs a program as a link to a script with another name.
  const [program, runner] = [join(tools, "client"), join(tools, "cfbox")]
  const planned: Plan = { code: 0, stop: 0, out: "", err: "", hang: false, stubborn: false, ...plan }
  await put(tools, { "plan.json": JSON.stringify(planned) })
  writeProgram(program, STUB)
  await chmod(program, 0o755)
  await symlink(program, runner)
  const stopper = new AbortController()
  const git: Pick<GitWorkspaces, "export"> = { export: (_project, _tree, folder) => fill(folder) }
  const calls = async (): Promise<Call[]> => {
    const text = await readFile(join(tools, "calls.jsonl"), "utf8").catch(() => "")
    return text.split("\n").slice(0, -1).map((line) => JSON.parse(line) as Call)
  }
  return {
    project, stateDir, tools, program, runner, stopper, calls,
    run: (changes: Partial<CheckCommand> = {}, from = { git, tree: TREE }) =>
      runCheck({ command: { ...COMMAND, runner, ...changes }, ...from, project, stateDir, signal: stopper.signal }),
    started: async (): Promise<void> => {
      while ((await calls()).length === 0) await Bun.sleep(20)
    }
  }
}

/** Commits the files and returns the tree with a real reader for it. */
async function sealed(project: string, stateDir: string, files: Readonly<Record<string, string>>) {
  const run = (...args: string[]): string => execFileSync(GIT, ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: project,
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin", HOME: "/var/empty", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid"
    }
  }).trimEnd()
  run("init", "--quiet", "--initial-branch=main")
  await put(project, files)
  run("add", "--all")
  run("commit", "--quiet", "--message", "fixture")
  return { git: await GitWorkspaces.open({ git: GIT, stateDir }), tree: run("rev-parse", "HEAD^{tree}") }
}

async function failure(action: Promise<unknown>): Promise<CheckError> {
  try {
    await action
  } catch (error) {
    if (error instanceof CheckError) return error
    throw error
  }
  throw new Error("expected a CheckError")
}

const jobOf = (call: Call | undefined): string => call?.args[call.args.indexOf("--job-id") + 1] ?? ""
const scratch = (stateDir: string): Promise<string[]> => readdir(join(stateDir, "scratch"))

test("a stand-in starts when the paths of Bun and of its script hold spaces and quotes", async () => {
  const { tools } = await folders()
  const folder = join(tools, "Smithers Studio's.app")
  await mkdir(folder)
  const [bun, program] = [join(folder, "bun"), join(folder, "the client's program")]
  // This is a copy, because Bun reports the target of a link as its own path.
  await writeFile(bun, await readFile(process.execPath), { mode: 0o700 })
  writeProgram(program, `
const input = await Bun.stdin.text()
process.stdout.write(JSON.stringify({
  args: process.argv.slice(2), bun: process.execPath, env: { ...process.env }, input, pid: process.pid
}))
process.exitCode = 7
`, bun)

  const args = ["--version", "two words", "it's", "$(exit 9)", "*"]
  const child = Bun.spawn([program, ...args], {
    cwd: tools, env: { HOME: tools, PATH: "/usr/bin:/bin" }, stdin: Buffer.from("a prompt\n"), stdout: "pipe"
  })
  const { env, ...told } = JSON.parse(await new Response(child.stdout).text())
  // The same process id means that a signal reaches the script and not a shell in front of it.
  expect(told).toEqual({ args, bun, input: "a prompt\n", pid: child.pid })
  expect(Object.keys(env).filter((name) => !name.startsWith("__")).sort()).toEqual(["HOME", "PATH"])
  expect(await child.exited).toBe(7)
})

test("a check sends exactly the listed files of the sealed tree and nothing of this machine", async () => {
  const f = await fixture({ out: "2 tests passed\n", err: "done\n" })
  const from = await sealed(f.project, f.stateDir, { ...FILES, "src/other.ts": "// not listed\n", ".env": "PLANTED=1\n" })
  await put(f.project, { "src/slug.ts": "export const limit = 0 // a local edit\n" })
  process.env.STUDIO_TEST_SENTINEL = "must-not-be-inherited"
  const { lines, verdict } = await f.run({}, from).finally(() => delete process.env.STUDIO_TEST_SENTINEL)

  const [call, ...others] = await f.calls()
  expect(others).toEqual([])
  const job = jobOf(call)
  expect(job).toMatch(/^[0-9a-f]{24}$/)
  const upload = call?.args[7] ?? ""
  expect(call?.args).toEqual([
    "run", "--cpu", "1", "--image", "node", "--job-id", job, upload, "--", "'bun' '--no-install' 'test'"
  ])
  expect(upload.startsWith(join(f.stateDir, "scratch", "check-"))).toBe(true)
  expect(call?.files).toEqual(FILES)
  expect(call?.entries).toEqual([])
  // macOS adds a name of its own that starts with two underscores.
  const names = Object.keys(call?.env ?? {}).filter((name) => !name.startsWith("__")).sort()
  expect(names).toEqual(["HOME", "PATH", "TMPDIR"])
  expect(call?.env.HOME).toBe(homedir())
  expect(call?.env.PATH?.split(":")).toContain("/opt/homebrew/bin")
  expect(call?.env.TMPDIR?.startsWith(join(f.stateDir, "scratch"))).toBe(true)

  const bytes = Object.values(FILES).join("").length
  expect(verdict).toBe("passed")
  expect(lines).toEqual([
    "cfbox with image node, 1 CPU and a limit of 5 minutes",
    `job ${job}`,
    "command bun --no-install test",
    `sent 2 files with ${bytes} bytes: src/slug.ts, tests/slug.test.ts`,
    "exit code 0",
    "", "2 tests passed",
    "", "done"
  ])
  expect(await scratch(f.stateDir)).toEqual([])
})

test("only a clean exit passes, and a setup error or a lost stream is never a verdict", async () => {
  for (const code of [1, 2, 124, 137, 254]) {
    const f = await fixture({ code })
    const { lines, verdict } = await f.run()
    expect(verdict).toBe("failed")
    expect(lines.slice(4)).toEqual([`exit code ${code}`, "", "no output"])
    expect(await f.calls()).toHaveLength(1)
  }

  const setup = await fixture({ code: 125 })
  expect(await failure(setup.run())).toMatchObject({ code: "check_unavailable", job: jobOf((await setup.calls())[0]) })
  expect(await setup.calls()).toHaveLength(1)

  // The job may still run, so it is asked to stop. Even a clean stop cannot tell how the command ended.
  for (const stop of [0, 1]) {
    const lost = await fixture({ code: 255, stop })
    const error = await failure(lost.run())
    const [run, asked, ...others] = await lost.calls()
    expect(error).toMatchObject({ code: "check_unknown", job: jobOf(run), message: `check_unknown (job ${jobOf(run)})` })
    expect(asked?.args).toEqual(["stop", jobOf(run)])
    expect(others).toEqual([])
    expect(await scratch(lost.stateDir)).toEqual([])
  }
})

test("a stop counts as cancelled only when cfbox reports it", async () => {
  for (const plan of [{ stop: 0 }, { stop: 1, stubborn: true }]) {
    const f = await fixture({ ...plan, hang: true })
    const ending = failure(f.run())
    await f.started()
    f.stopper.abort()
    const error = await ending
    const [run, asked, ...others] = await f.calls()
    expect(error).toMatchObject({ code: plan.stop === 0 ? "cancelled" : "check_unknown", job: jobOf(run) })
    expect(asked?.args).toEqual(["stop", jobOf(run)])
    expect(others).toEqual([])
    expect(await scratch(f.stateDir)).toEqual([])
  }

  // A stop before the upload means that nothing was sent.
  const early = await fixture()
  early.stopper.abort()
  expect(await failure(early.run())).toMatchObject({ code: "cancelled", job: null })
  let stop = (): void => {}
  const late = await fixture({}, async (folder) => {
    await put(folder, FILES)
    stop()
  })
  stop = () => late.stopper.abort()
  expect(await failure(late.run())).toMatchObject({ code: "cancelled", job: null })
  for (const f of [early, late]) expect([await f.calls(), await scratch(f.stateDir)]).toEqual([[], []])
})

test("a check that reaches its limit fails when it was stopped and is unknown otherwise", async () => {
  const real = globalThis.setTimeout
  // Only the one-minute limit is shortened. Every other wait keeps its length.
  const quick = (work: () => void, ms?: number) => real(work, ms === 60_000 ? 1_500 : ms)
  globalThis.setTimeout = quick as unknown as typeof setTimeout
  try {
    const f = await fixture({ hang: true, out: "still working\n" })
    const { lines, verdict } = await f.run({ minutes: 1 })
    expect(verdict).toBe("failed")
    expect(lines.slice(4)).toEqual([
      "not finished after 1 minute, and cfbox reported that it stopped the job", "", "still working"
    ])
    const [run, asked] = await f.calls()
    expect(asked?.args).toEqual(["stop", jobOf(run)])
    expect(lines).toContain(`job ${jobOf(run)}`)

    const lost = await fixture({ hang: true, stop: 1 })
    expect(await failure(lost.run({ minutes: 1 }))).toMatchObject({ code: "check_unknown", job: jobOf((await lost.calls())[0]) })
  } finally {
    globalThis.setTimeout = real
  }
})

test("the log leaves out local paths, accounts and secrets, and keeps ordinary test output", async () => {
  const withheld = [
    "uploading for person@example.invalid", "CF_API_TOKEN=abcdefgh", "Authorization: Basic abcdefgh", "signed in as Person",
    "account 0123456789abcdef0123456789abcdef", "see https://storage.example.invalid/x?sig=abc", "using ghp_abcdefghijklmnop",
    "tok\u001b[0men: abcdefgh", "-----BEGIN PRIVATE KEY-----", "QUJD".repeat(16)
  ]
  const kept = ["ok 1 - rejects an expired token (2 ms)", "installed effect@4.1.1", "at /workspace/tests/slug.test.ts:3:5"]
  const f = await fixture({
    code: 1,
    out: [...withheld, ...kept, "\u001b[31mred\u001b[0m\tand\u0007 plain", "read '{upload}/src/slug.ts' twice"].join("\n"),
    err: [`config ${homedir()}/.cfbox/config.json`, "cache /Users/someone/work/x.ts", "tmp /private/var/folders/ab/cd/T/x"].join("\r\n")
  })
  const { lines } = await f.run()
  expect(lines.slice(4)).toEqual([
    "exit code 1", "",
    ...withheld.map(() => "[line withheld]"), ...kept, "red  and plain", "read '[local path]' twice", "",
    "config [local path]", "cache [local path]", "tmp [local path]"
  ])
})

test("the log is bounded and keeps the end of the output", async () => {
  const f = await fixture({
    code: 1, out: `${"early line\n".repeat(60_000)}the last failure\n`, err: `${"x".repeat(300_000)}\n${"é".repeat(3_000)}\n`
  })
  const { lines } = await f.run()
  expect(lines.length).toBeLessThan(420)
  expect(lines.filter((line) => line === "[earlier output left out]")).toHaveLength(2)
  expect(lines).toContain("the last failure")
  expect(lines.at(-1)).toBe(`${"é".repeat(500)}…`)
  expect(lines[1]).toBe(`job ${jobOf((await f.calls())[0])}`)
})

test("a command outside the rules sends nothing and starts nothing", async () => {
  const f = await fixture()
  const refused: Array<Partial<CheckCommand>> = [
    { confirmed: "yes" as never },
    ...[0, 31, 1.5, Number.NaN].map((minutes) => ({ minutes })),
    { run: [] }, { run: Array<string>(33).fill("a") },
    ...["", "a b", "a;b", "$(id)", "`id`", "$HOME", "a'b", 'a"b', "a\nb", "*.ts", "a|b", "a>b", "a&b", "~", "a\\b"]
      .map((word) => ({ run: ["bun", word] })),
    { files: [] }, { files: ["src/slug.ts", "src/slug.ts"] },
    { files: Array.from({ length: 513 }, (_, index) => `src/file-${index}.ts`) },
    ...[
      "../slug.ts", "src/../slug.ts", "/etc/slug.ts", "./src/slug.ts", "src//slug.ts", "src/", "src", "src/*.ts", "src/slug?.ts",
      ".env", ".git/config", "src/.hidden.ts", "node_modules/a/index.js", "src/secrets.ts", "id_rsa", "package.json"
    ].map((path) => ({ files: [path] })),
    { runner: "cfbox" }, { runner: `${f.tools}/../tools/cfbox` }, { runner: f.program }, { runner: "/usr/bin/true" },
    { runner: join(f.stateDir, "cfbox") }
  ]
  for (const changes of refused) {
    expect([changes, (await failure(f.run(changes))).code]).toEqual([changes, "check_unavailable"])
  }

  // A program of the project, or one that others can change, could read more than the listed files.
  // It can start, so only the refusal keeps it from running.
  writeProgram(join(f.project, "cfbox"), STUB)
  await chmod(join(f.project, "cfbox"), 0o755)
  expect((await failure(f.run({ runner: join(f.project, "cfbox") }))).code).toBe("check_unavailable")
  const elsewhere = join(f.tools, "linked")
  await mkdir(elsewhere)
  await symlink(join(f.project, "cfbox"), join(elsewhere, "cfbox"))
  expect((await failure(f.run({ runner: join(elsewhere, "cfbox") }))).code).toBe("check_unavailable")
  for (const mode of [0o775, 0o757, 0o644]) {
    await chmod(f.program, mode)
    expect((await failure(f.run())).code).toBe("check_unavailable")
  }
  expect([await f.calls(), await scratch(f.stateDir)]).toEqual([[], []])
  await chmod(f.program, 0o755)
  expect((await f.run()).verdict).toBe("passed")
})

test("a listed file that is missing, linked or secret stops the check before anything is sent", async () => {
  const slug = "src/slug.ts"
  const trees: Array<(folder: string) => Promise<void>> = [
    (folder) => put(folder, { [slug]: FILES[slug] }),
    async (folder) => {
      await put(folder, { ...FILES, "notes.md": "private\n" })
      await rm(join(folder, slug))
      await symlink("../notes.md", join(folder, slug))
    },
    async (folder) => {
      await put(folder, { "tests/slug.test.ts": "", "elsewhere/slug.ts": "" })
      await symlink("elsewhere", join(folder, "src"))
    },
    (folder) => put(folder, { "tests/slug.test.ts": "", "src/slug.ts/index.ts": "" }),
    (folder) => put(folder, { ...FILES, [slug]: "const key = `-----BEGIN RSA PRIVATE KEY-----`\n" }),
    (folder) => put(folder, { ...FILES, [slug]: "x".repeat(8 * 1024 * 1024 + 1) })
  ]
  for (const fill of trees) {
    const f = await fixture({}, fill)
    expect(await failure(f.run())).toMatchObject({ code: "check_input_missing", job: null, message: "check_input_missing" })
    expect([await f.calls(), await scratch(f.stateDir)]).toEqual([[], []])
  }
})

test("a digest stands for one exact command", () => {
  const { files, run } = COMMAND
  const forms: CheckCommand[] = [
    COMMAND, { ...COMMAND, runner: "/usr/local/bin/cfbox" }, { ...COMMAND, minutes: 6 }, { ...COMMAND, files: files.slice(1) },
    { ...COMMAND, run: [...run, "tests"] }, { ...COMMAND, run: ["bun", "--no-install,test"] }, { ...COMMAND, confirmed: "no" as never }
  ]
  const specs = forms.map(commandSpec)
  expect(specs.every((spec) => /^[0-9a-f]{64}$/.test(spec))).toBe(true)
  expect(new Set(specs).size).toBe(forms.length)
  // The order of the fields in the settings file does not matter.
  const { confirmed, ...rest } = structuredClone(COMMAND)
  expect(commandSpec({ confirmed, ...rest })).toBe(commandSpec(COMMAND))
})

test("a change that also edits what decides the verdict is recognised", () => {
  const run = ["node", "--import=./src/hook.ts", "--test", "./src/main.ts"]
  const changes = (path: string): boolean => redefines([{ path: "src/a.ts" }, { path }], run)
  for (const path of [
    "tests/slug.ts", "src/__tests__/slug.ts", "src/slug.test.ts", "src/slug_test.go", "test_slug.py", "spec/slug.rb", "Sources/SlugTests.swift",
    "scripts/run.ts", "package.json", "bun.lock", "tsconfig.json", "vite.config.ts", "Makefile", "run.sh", ".github/workflows/ci.yml",
    "build.rs", "src/hook.ts", "src/main.ts"
  ]) expect([path, changes(path)]).toEqual([path, true])
  for (const path of ["src/slug.ts", "src/latest.ts", "src/contest/entry.ts", "docs/testing-notes.md", "src/builder.ts"]) {
    expect([path, changes(path)]).toEqual([path, false])
  }
  expect(redefines([], run)).toBe(false)
})

test("a weaker pass always has a reason, and none speaks of a file that the check did not get", () => {
  const command: CheckCommand = {
    ...COMMAND, run: ["node", "src/main.ts"], files: ["src/slug.ts", "src/main.ts", "tests/slug.test.ts"],
    inputs: [{ path: "tsconfig.json", sha256: "0".repeat(64) }]
  }
  const [none, edited] = [{ edited: false, partial: false }, { edited: true, partial: false }]
  const [partial, both] = [{ edited: false, partial: true }, { edited: true, partial: true }]
  const cases: ReadonlyArray<readonly [paths: readonly string[], limits: CheckLimits]> = [
    [[], none], [["src/slug.ts"], none],
    // A test, a file that the command names and an approved build file. All three were sent.
    [["tests/slug.test.ts"], edited], [["src/slug.ts", "src/main.ts"], edited], [["tsconfig.json"], edited],
    [["src/other.ts"], partial], [["src/slug.ts", "src/other.ts"], partial],
    // These look like a test and a config, but this check cannot have used them.
    [["tests/other.test.ts"], partial], [["src/slug.ts", "bunfig.toml"], partial],
    [["tests/slug.test.ts", "src/other.ts"], both], [["tests/slug.test.ts", "tests/other.test.ts"], both]
  ]
  for (const [paths, limits] of cases) {
    const changed = paths.map((path) => ({ path }))
    expect([paths, limitsOf(changed, command)]).toEqual([paths, limits])
    // The reasons exist exactly when the verdict is the weaker one.
    const isWeaker = redefines(changed, command.run) || unsentFiles(changed, command).length > 0
    expect([paths, limits.edited || limits.partial]).toEqual([paths, isWeaker])
  }
})

const PUBLIC = {
  "src/slug.mjs": 'export const slug = (text) => text.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")\n',
  "tests/slug.test.mjs": [
    'import assert from "node:assert/strict"',
    'import { existsSync } from "node:fs"',
    'import test from "node:test"',
    'import { slug } from "../src/slug.mjs"',
    'test("a slug holds words and hyphens", () => assert.equal(slug(" Hello World "), "hello-world"))',
    'test("only listed files arrived", () => assert.equal(existsSync("src/unlisted.mjs"), false))',
    ""
  ].join("\n"),
  "src/unlisted.mjs": "// This file is never sent.\n"
}

/** Runs the real client on made-up public source. */
async function onCloudflare(files: Readonly<Record<string, string>>, run: readonly string[], signal: AbortSignal) {
  const { project, stateDir } = await folders()
  const { git, tree } = await sealed(project, stateDir, files)
  const command: CheckCommand = {
    ...COMMAND, runner: REAL ?? "", run, files: ["src/slug.mjs", "tests/slug.test.mjs"], minutes: 4
  }
  try {
    return await runCheck({ command, git, project, tree, stateDir, signal })
  } finally {
    expect(await scratch(stateDir)).toEqual([])
  }
}

test.if(REAL !== undefined)("the real cfbox passes a good change and fails a broken one", async () => {
  const run = ["node", "--test", "tests/slug.test.mjs"]
  const { signal } = new AbortController()
  const good = await onCloudflare(PUBLIC, run, signal)
  expect(good.verdict).toBe("passed")
  expect(good.lines[1]).toMatch(/^job [0-9a-f]{24}$/)
  expect(good.lines).toContain("exit code 0")
  const broken = await onCloudflare({ ...PUBLIC, "src/slug.mjs": "export const slug = (text) => text\n" }, run, signal)
  expect(broken.verdict).toBe("failed")
  expect(broken.lines).toContain("exit code 1")
  expect([...good.lines, ...broken.lines].join("\n")).not.toContain(homedir())
}, 10 * 60_000)

test.if(REAL !== undefined)("the real cfbox confirms a stop of a running job", async () => {
  const error = await failure(onCloudflare(PUBLIC, ["sleep", "180"], AbortSignal.timeout(20_000)))
  expect(error.job).toMatch(/^[0-9a-f]{24}$/)
  // An unknown end here means that Studio would hold every stopped check for a person.
  expect(error.code).toBe("cancelled")
}, 10 * 60_000)
