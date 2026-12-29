/**
 * Build inputs of a check, from the settings to the log. The stand-in for cfbox writes down what it was given
 * and runs the command in that copy with this Bun, so the documented example has to work. It opens no
 * connection. Only the last test does, and it runs when STUDIO_TEST_CFBOX names the real client. It sends a
 * made-up project to Cloudflare, and that account pays for one job.
 *
 *   STUDIO_TEST_CFBOX=/absolute/path/to/cfbox bun --no-install test ./test/check-inputs.test.ts
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openStudio } from "../src/app.ts"
import { isSourcePath } from "../src/changes.ts"
import { type CheckCommand, CheckError, commandSpec, runCheck } from "../src/checks.ts"
import { GitWorkspaces } from "../src/git.ts"
import { type CheckInput, INPUT_NAMES, isApproved, isDirect } from "../src/inputs.ts"
import { type Settings, SettingsError } from "../src/settings.ts"
import { build, git, judge, makeProject, makeSettings, Peer, scripted, SLUG } from "./support/scripted.ts"

setDefaultTimeout(90_000)

const REAL = process.env.STUDIO_TEST_CFBOX
const UPLOAD_BYTES = 8 * 1024 * 1024
type Files = Readonly<Record<string, string | Uint8Array>>

/** The example of CHECKS.md. The test reaches the source through an alias that only tsconfig.json explains. */
const PROJECT = {
  "src/slug.ts": SLUG,
  "tests/slug.test.ts": [
    'import { expect, test } from "bun:test"',
    'import { existsSync } from "node:fs"',
    'import { slug } from "@/slug"',
    'test("the alias leads to the source", () => expect(slug("A")).toBe("a"))',
    'test("no other file arrived", () => expect(existsSync("notes.txt")).toBe(false))',
    ""
  ].join("\n"),
  "package.json": `${JSON.stringify({ name: "orchard", private: true, type: "module" }, null, 2)}\n`,
  "tsconfig.json": `${JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }, null, 2)}\n`,
  "notes.txt": "Nobody listed this file.\n"
}
const FILES = ["src/slug.ts", "tests/slug.test.ts"]
const SOURCE = { "src/slug.ts": PROJECT["src/slug.ts"], "tests/slug.test.ts": PROJECT["tests/slug.test.ts"] }
const pin = (path: string, content: string | Uint8Array): CheckInput =>
  ({ path, sha256: createHash("sha256").update(content).digest("hex") })
const MANIFEST = pin("package.json", PROJECT["package.json"])
const CONFIG = pin("tsconfig.json", PROJECT["tsconfig.json"])
const COMMAND: CheckCommand = {
  runner: "/opt/homebrew/bin/cfbox", run: ["bun", "--no-install", "test"], files: FILES, inputs: [MANIFEST, CONFIG], minutes: 5,
  confirmed: "send-listed-files-to-cloudflare"
}

const CLIENT = `
import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
const [verb, ...rest] = process.argv.slice(2)
if (verb !== "run") process.exit(0)
const at = rest.indexOf("--")
const upload = rest[at - 1]
const names = readdirSync(upload, { recursive: true }).filter((name) => statSync(join(upload, name)).isFile())
const files = Object.fromEntries(names.map((name) => [name, readFileSync(join(upload, name), "utf8")]))
const programs = names.filter((name) => (statSync(join(upload, name)).mode & 0o111) !== 0)
appendFileSync(join(import.meta.dir, "calls"), JSON.stringify({ files, programs }) + "\\n")
const [, ...words] = rest[at + 1].slice(1, -1).split("' '")
process.exit(Bun.spawnSync([process.execPath, ...words], { cwd: upload, stdio: ["ignore", "inherit", "inherit"] }).exitCode)
`
interface Call {
  readonly files: Readonly<Record<string, string>>
  /** Files that arrived with permission to run. */
  readonly programs: readonly string[]
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function put(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

/** Puts the stand-in into a new private folder outside every repository. */
function install(tools: string): { runner: string; calls: () => Call[] } {
  const [client, runner, record] = [join(tools, "client.mjs"), join(tools, "cfbox"), join(tools, "calls")]
  mkdirSync(tools, { mode: 0o700 })
  writeFileSync(client, CLIENT)
  writeFileSync(runner, `#!/bin/sh\nexec '${process.execPath}' --no-install '${client}' "$@"\n`)
  chmodSync(runner, 0o700)
  const calls = (): Call[] => existsSync(record)
    ? readFileSync(record, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as Call)
    : []
  return { runner, calls }
}

/** A committed project and a check of its sealed tree. */
async function desk() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-inputs-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const [project, stateDir] = [join(root, "orchard"), join(root, "state")]
  for (const folder of [project, stateDir, join(stateDir, "scratch")]) mkdirSync(folder, { mode: 0o700 })
  put(project, PROJECT)
  git(project, "init", "--quiet", "--initial-branch=main")
  git(project, "add", "--all")
  git(project, "commit", "--quiet", "--message", "fixture")
  const tree = git(project, "rev-parse", "HEAD^{tree}")
  const workspaces: Pick<GitWorkspaces, "export"> = await GitWorkspaces.open({ git: "/usr/bin/git", stateDir })
  const { calls, runner } = install(join(root, "tools"))
  const { signal } = new AbortController()
  return {
    project, runner, calls,
    /** `fill` writes the sealed tree itself, so a test can also export something that Git would refuse. */
    run: (changes: Partial<CheckCommand> = {}, fill?: (folder: string) => void) => runCheck({
      command: { ...COMMAND, runner, ...changes }, project, tree, stateDir, signal,
      git: fill === undefined ? workspaces : { export: async (_project, _tree, folder) => fill(folder) }
    }),
    scratch: (): string[] => readdirSync(join(stateDir, "scratch"))
  }
}

async function failure(action: Promise<unknown>): Promise<string> {
  try {
    await action
  } catch (error) {
    if (error instanceof CheckError) return error.code
    throw error
  }
  return "no failure"
}

const AT = "settings.repositories[0].checks[0]"
function parse(project: string, runner: string, check: object = {}, repository: object = {}): Settings {
  const { confirmed, files, inputs, run } = COMMAND
  return makeSettings(project, {
    repositories: [{
      id: "orchard", name: "Orchard", path: project, folders: ["src/"],
      checks: [{ id: "tests", runner, run, files, inputs, confirmed, ...check }], ...repository
    }]
  })
}
function problem(...given: Parameters<typeof parse>): string {
  try {
    parse(...given)
  } catch (error) {
    if (error instanceof SettingsError) return error.message
    throw error
  }
  return "accepted"
}

test("a Bun test finds its alias only when the approved tsconfig.json is sent", async () => {
  const f = await desk()
  // Edits that nobody committed are neither compared nor sent.
  put(f.project, { "tsconfig.json": "{}\n", "package.json": "{}\n" })
  const { lines, verdict } = await f.run()
  expect(lines.join("\n")).toContain("2 pass")
  expect(verdict).toBe("passed")
  const { "notes.txt": _unlisted, ...sent } = PROJECT
  expect(f.calls()).toEqual([{ files: sent, programs: [] }])
  expect(lines.slice(2, 7)).toEqual([
    "command bun --no-install test",
    `sent 4 files with ${Buffer.byteLength(Object.values(sent).join(""))} bytes: ${[...FILES, "package.json", "tsconfig.json"].join(", ")}`,
    `build input package.json with sha256 ${MANIFEST.sha256}`,
    `build input tsconfig.json with sha256 ${CONFIG.sha256}`,
    "exit code 0"
  ])

  // The same check without inputs sends no build file, as before, and cannot resolve the alias.
  const bare = await f.run({ inputs: undefined })
  expect(bare.verdict).toBe("failed")
  expect(bare.lines.join("\n")).not.toContain("build input")
  expect(f.calls().slice(1)).toEqual([{ files: SOURCE, programs: [] }])
  expect(f.scratch()).toEqual([])
})

test("build files stay refused wherever source is listed", async () => {
  const f = await desk()
  for (const name of INPUT_NAMES) {
    expect([name, isSourcePath(name)]).toEqual([name, false])
    expect([name, await failure(f.run({ files: [...FILES, name] }))]).toEqual([name, "check_unavailable"])
    expect(problem(f.project, f.runner, { files: [...FILES, name] }))
      .toBe(`${AT}.files[2] must be the exact relative path of one source file`)
    for (const key of ["files", "create"]) {
      expect(problem(f.project, f.runner, {}, { [key]: [name] }))
        .toBe(`settings.repositories[0].${key}[0] must be a relative path to a source file`)
    }
  }
  expect([f.calls(), f.scratch()]).toEqual([[], []])

  // Consent for an upload gives a model nothing. Its scope is the same with and without it.
  const [found] = parse(f.project, f.runner).repositories
  expect(found).toMatchObject({ folders: ["src/"], files: [], create: [] })
  expect(found?.checks[0]?.command).toEqual({ ...COMMAND, runner: f.runner })
})

test("settings accept only exact names with an exact digest", async () => {
  const f = await desk()
  const says = (check: object): string => problem(f.project, f.runner, check)
  const { sha256 } = CONFIG
  for (const name of INPUT_NAMES) {
    for (const path of [name, `packages/web/${name}`]) expect([path, says({ inputs: [{ path, sha256 }] })]).toEqual([path, "accepted"])
  }

  const path = `${AT}.inputs[0].path must be the exact relative path of a file named ${INPUT_NAMES.join(", ")}`
  for (const value of [
    "", ".", "./package.json", "../package.json", "a/../package.json", "/etc/package.json", "a//package.json", "package.json/",
    ".config/package.json", "node_modules/a/package.json", "vendor/go.mod", "secrets/package.json", "*/package.json", "[app]/package.json",
    "-a/package.json", "a\\package.json", "a\n/package.json", "Package.json", "PACKAGE.JSON", "my-package.json", "package.json5",
    "tsconfig.base.json", "bun.lockb", "bunfig.toml", "yarn.lock", ".npmrc", ".env", "src/slug.ts", 7, null
  ]) expect([value, says({ inputs: [{ path: value, sha256 }] })]).toEqual([value, path])

  const digest = `${AT}.inputs[0].sha256 must be the SHA-256 of the committed file in 64 lowercase hex digits`
  for (const value of ["", sha256.slice(1), `${sha256}0`, "A".repeat(64), `sha256:${sha256}`, `${sha256}\n`, 7, null]) {
    expect([value, says({ inputs: [{ path: "tsconfig.json", sha256: value }] })]).toEqual([value, digest])
  }

  const many = Array.from({ length: 33 }, (_, index) => ({ path: `p${index}/package.json`, sha256 }))
  const sources = (length: number): string[] => Array.from({ length }, (_, index) => `src/file-${index}.ts`)
  const shared = ".inputs must not share a name with another listed file or folder"
  const cases: ReadonlyArray<readonly [object, string]> = [
    ...["tsconfig.json", {}, null, many].map((inputs) => [{ inputs }, ".inputs must be a list of at most 32 entries"] as const),
    ...["tsconfig.json", null, []].map((entry) => [{ inputs: [entry] }, ".inputs[0] must be an object"] as const),
    [{ inputs: [{ path: "tsconfig.json" }] }, ".inputs[0].sha256 is missing"],
    [{ inputs: [{ sha256 }] }, ".inputs[0].path is missing"],
    [{ inputs: [{ ...CONFIG, optional: true }] }, ".inputs[0].optional is not a known setting"],
    [{ inputs: [CONFIG, CONFIG] }, shared],
    [{ inputs: [{ path: "App/package.json", sha256 }, { path: "app/go.mod", sha256 }] }, shared],
    [{ inputs: [{ path: "SRC/package.json", sha256 }] }, shared],
    [{ files: [...FILES, "web.ts"], inputs: [{ path: "web.ts/package.json", sha256 }] }, shared],
    [{ files: sources(511) }, ".inputs must leave at most 512 files together with files"],
    [{ run: ["bun", "test"] }, ".run must not install packages or start a package script when inputs are listed, as CHECKS.md explains"]
  ]
  for (const [check, message] of cases) expect([check, says(check)]).toEqual([check, `${AT}${message}`])
  expect(says({ inputs: many.slice(1) })).toBe("accepted")
  expect(says({ files: sources(510) })).toBe("accepted")
  // The rule for commands is new, so it must not reach a check that has no inputs.
  expect(says({ run: ["bun", "test"], inputs: undefined })).toBe("accepted")
})

test("the digest binds every input and stays the same for a check without any", async () => {
  const { confirmed, files, inputs: _pinned, minutes, run, runner } = COMMAND
  const plain: CheckCommand = { confirmed, files, minutes, run, runner }
  const older = createHash("sha256")
    .update(JSON.stringify(["studio-cfbox-check", 1, "node", "1", runner, run, files, minutes, confirmed])).digest("hex")
  expect(commandSpec(plain)).toBe(older)
  expect(commandSpec({ ...plain, inputs: [] })).toBe(older)
  const forms = [
    [CONFIG], [MANIFEST], [MANIFEST, CONFIG], [{ ...CONFIG, sha256: MANIFEST.sha256 }], [{ ...CONFIG, path: "web/tsconfig.json" }]
  ].map((inputs) => commandSpec({ ...plain, inputs }))
  expect(new Set([older, ...forms]).size).toBe(forms.length + 1)

  const f = await desk()
  const command = parse(f.project, f.runner, { inputs: [] }).repositories[0]?.checks[0]?.command
  expect(command).toEqual({ ...plain, runner: f.runner })
})

test("a forged command starts nothing, even when no settings were read", async () => {
  const f = await desk()
  const { path, sha256 } = CONFIG
  const forged: readonly unknown[] = [
    null, "tsconfig.json", { 0: CONFIG, length: 1 }, [null], ["tsconfig.json"], [[path, sha256]], Object.assign([], { length: 1 }),
    [{ path }], [{ sha256 }], [{ path, sha256, optional: true }], [{ path, sha256: sha256.toUpperCase() }], [{ path, sha256: [sha256] }],
    [{ path: [path], sha256 }], [{ path: ".npmrc", sha256 }], [{ path: "../tsconfig.json", sha256 }], [{ path: "src/slug.ts", sha256 }],
    [CONFIG, CONFIG], [CONFIG, { path: "SRC/package.json", sha256 }],
    Array.from({ length: 33 }, (_, index) => ({ path: `p${index}/package.json`, sha256 }))
  ]
  for (const inputs of forged) {
    expect([inputs, await failure(f.run({ inputs: inputs as never }))]).toEqual([inputs, "check_unavailable"])
  }
  const files = Array.from({ length: 511 }, (_, index) => `src/file-${index}.ts`)
  expect(await failure(f.run({ files }))).toBe("check_unavailable")
  expect(await failure(f.run({ run: ["bun", "test"] }))).toBe("check_unavailable")
  expect([f.calls(), f.scratch()]).toEqual([[], []])
})

test("other bytes, links and a folder under an approved name stop the check before the upload", async () => {
  const f = await desk()
  const name = "tsconfig.json"
  const text = PROJECT[name]
  const nested = { inputs: [pin("web/package.json", "{}\n")] }
  const trees: Array<readonly [string, (folder: string) => void, Partial<CheckCommand>?]> = [
    ["missing", () => {}],
    ["one more byte", (folder) => put(folder, { [name]: `${text} ` })],
    ["other line ends", (folder) => put(folder, { [name]: text.replaceAll("\n", "\r\n") })],
    ["a byte order mark", (folder) => put(folder, { [name]: `\ufeff${text}` })],
    ["a folder", (folder) => put(folder, { [`${name}/index.ts`]: text })],
    // These lead to the approved bytes, and the name is still not the file that was approved.
    ["a link", (folder) => {
      put(folder, { "elsewhere.json": text })
      symlinkSync("elsewhere.json", join(folder, name))
    }],
    ["a second name", (folder) => {
      put(folder, { "elsewhere.json": text })
      linkSync(join(folder, "elsewhere.json"), join(folder, name))
    }],
    ["a linked folder", (folder) => {
      put(folder, { "elsewhere/package.json": "{}\n" })
      symlinkSync("elsewhere", join(folder, "web"))
    }, nested]
  ]
  for (const [what, fill, changes = { inputs: [CONFIG] }] of trees) {
    const ended = failure(f.run(changes, (folder) => {
      put(folder, SOURCE)
      fill(folder)
    }))
    expect([what, await ended]).toEqual([what, "check_input_missing"])
  }
  expect([f.calls(), f.scratch()]).toEqual([[], []])
})

/** Put together here, so that no scanner takes this file for a leak. */
const SECRETS = [
  ["-----BEGIN ", "PRIVATE KEY-----"], ["gh", "p_", "a1B2".repeat(9)], ["np", "m_", "a1B2".repeat(9)], ["AK", "IA", "ABCDEFGH23456789"],
  ["sk", "-ant-", "api03-a1B2c3D4e5F6g7H8"], ["sk", "_live_", "a1B2".repeat(5)], ["ey", "JhbGciOiJIUzI1NiJ9.ey", "JzdWIiOiIxIn0.c2ln"],
  ["https://ada:", "hunter2@registry.example.invalid/"], ["https://", "a1b2c3@registry.example.invalid/"],
  ["https://files.example.invalid/x?X-Amz-", "Signature=0123456789abcdef"], ['"auth', 'Token": "Zm9vYmFyMTIzNDU2Nzg5"'],
  ["publish --to", "ken=abcdef1234567890abcd"], ['"authori', 'zation": "Basic YWRhOmh1bnRlcjI="']
].map((parts) => parts.join(""))

test("approved bytes that look like a secret or cannot be read as text are not sent", async () => {
  const f = await desk()
  const contents = [...SECRETS.map((secret) => `{ ${secret} }\n`), "{}\0\n", Uint8Array.of(0x7b, 0xff, 0x7d)]
  for (const content of contents) {
    const input = pin("package.json", content)
    const ended = failure(f.run({ inputs: [input] }, (folder) => put(folder, { ...SOURCE, "package.json": content })))
    expect([content, await ended]).toEqual([content, "check_input_missing"])
  }
  expect([f.calls(), f.scratch()]).toEqual([[], []])

  // Lines of ordinary manifests and lock files must not look like one.
  for (const line of [
    '"js-tokens": ["js-tokens@4.0.0", "", {}, "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ=="],',
    '"csrf-token": "1.0.0-beta.20240101",', '"password": "^1.0.0",', '"release": "NPM_TOKEN=$NPM_TOKEN semantic-release",',
    '"resolved": "https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz",', '"description": "A basic internationalization library",',
    `"resolved": "git+ssh://git@github.com/ada/orchard.git#${"0a1b".repeat(10)}",`, `github.com/ada/token v1.2.0 h1:${"Ab3/".repeat(10)}abc=`
  ]) expect([line, isApproved(Buffer.from(line), pin("", line).sha256)]).toEqual([line, true])
})

test("source and inputs share one limit, and an input never arrives as a program", async () => {
  const f = await desk()
  const own = Buffer.byteLength(Object.values(SOURCE).join("") + PROJECT["tsconfig.json"])
  const lock = (bytes: number): string => "# made up\n".repeat(Math.ceil(bytes / 10)).slice(0, bytes)
  const send = (text: string) => f.run({ inputs: [CONFIG, pin("Cargo.lock", text)] }, (folder) => {
    put(folder, { ...SOURCE, "tsconfig.json": PROJECT["tsconfig.json"], "Cargo.lock": text })
    chmodSync(join(folder, "Cargo.lock"), 0o755)
  })
  expect(await failure(send(lock(UPLOAD_BYTES - own + 1)))).toBe("check_input_missing")
  expect(f.calls()).toEqual([])
  expect((await send(lock(UPLOAD_BYTES - own))).verdict).toBe("passed")
  expect(f.calls().map(({ files, programs }) => [Object.keys(files).sort(), programs]))
    .toEqual([[[...FILES, "Cargo.lock", "tsconfig.json"].sort(), []]])
})

test("a file that nobody listed never leaves with the copy", async () => {
  const f = await desk()
  // Another process of this user could write into the private copy before it is handed over.
  const plants: Array<(upload: string) => void> = [
    (upload) => put(upload, { ".env": "PLANTED=1\n" }),
    (upload) => put(upload, { "src/more.ts": "" }),
    (upload) => put(upload, { "package.json": "{}\n" }),
    (upload) => symlinkSync("/etc/hosts", join(upload, "hosts.txt"))
  ]
  for (const plant of plants) {
    const ended = failure(f.run({}, (folder) => {
      put(folder, PROJECT)
      plant(join(folder, "../upload"))
    }))
    expect(await ended).toBe("check_unavailable")
  }
  expect([f.calls(), f.scratch()]).toEqual([[], []])
})

test("with inputs a command names its tool and leaves packages alone", () => {
  const judged = (runs: readonly string[]): Array<[string, boolean]> => runs.map((run) => [run, isDirect(run.split(" "))])
  const direct = [
    "bun --no-install test", "bun --no-install test tests/slug.test.ts", "bun --no-install --smol test", "bun --no-install src/check.ts",
    "bun --no-install run ./src/check.ts", "node --test tests/slug.test.mjs", "cargo --offline test", "go test -mod=vendor ./...",
    "python3 -m unittest"
  ]
  expect(judged(direct)).toEqual(direct.map((run) => [run, true]))
  const refused = [
    "bun", "bun test", "bun test --no-install", "bun --no-install", "bun --no-install install", "bun --no-install add left-pad@1.0.0",
    "bun --no-install x tsc", "bun --no-install run tests", "bun --no-install -i test", "bun --no-install test --install=force",
    "/usr/local/bin/npm test", "npx tsc", "bunx tsc", "yarn", "env npm ci", "sh -c ls", "node --run test", "node --test --run tests",
    "cargo test", "cargo test -- --offline", "go test", "go test ./... -mod=vendor"
  ]
  expect(judged(refused)).toEqual(refused.map((run) => [run, false]))
})

test("a task shows its build inputs and stops before the upload once one of them has changed", async () => {
  const { project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const tests = PROJECT["tests/slug.test.ts"]
  const added = { "src/slug.test.ts": tests, "package.json": PROJECT["package.json"], "tsconfig.json": PROJECT["tsconfig.json"] }
  put(project, added)
  git(project, "add", "--", ...Object.keys(added))
  git(project, "commit", "--quiet", "--message", "tests", "--", ...Object.keys(added))
  const base = git(project, "rev-parse", "HEAD")
  // An edit that is not committed yet belongs to the person and changes nothing.
  put(project, { "tsconfig.json": "{}\n" })

  const { calls, runner } = install(join(root, "tools"))
  const files = ["src/slug.ts", "src/slug.test.ts"]
  const studio = await openStudio({
    home: join(root, "home"), settings: parse(project, runner, { files }),
    assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
    connect: ({ route }) => scripted(route, route.id === "builder" ? build : judge)
  })
  cleanups.push(() => studio.close())
  await studio.idle()
  const page = await Peer.web(studio.url, studio.tokens.web)
  const request = "append src/slug.ts export const limit = 40"

  const id = await page.start(request, base)
  await page.until(() => page.task(id).phase === "review", 45_000)
  expect(page.task(id)).toMatchObject({ blocked: null, problem: null, evidence: { label: "verified", passed: 2, failures: 0 } })
  expect(calls()).toEqual([{ files: { ...added, "src/slug.ts": `${SLUG}export const limit = 40\n` }, programs: [] }])
  const log = await page.blob(page.task(id).proofs.find((proof) => proof.id === "tests")?.log ?? "")
  expect(log).toContain([
    "Sent to Cloudflare for at most 5 minutes, and nothing else from the repository:", ...files,
    `package.json with the approved sha256 ${MANIFEST.sha256}`, `tsconfig.json with the approved sha256 ${CONFIG.sha256}`, "", ""
  ].join("\n"))

  // Consent to send a build file is no permission for a model to write it.
  const reach = await page.start("append package.json {}", base)
  await page.until(() => page.task(reach).problem !== null, 45_000)
  expect(page.task(reach)).toMatchObject({ problem: "out_of_scope", candidate: null })

  git(project, "commit", "--quiet", "--message", "config", "--", "tsconfig.json")
  const head = git(project, "rev-parse", "HEAD")
  await studio.refresh()
  await page.until(() => page.row("repo", "orchard")?.base === head)
  const next = await page.start(request, head)
  await page.until(() => page.task(next).phase === "review", 45_000)
  expect(page.task(next)).toMatchObject({ blocked: "proof_missing", problem: "check_input_missing" })
  expect(calls()).toHaveLength(1)
})

test.if(REAL !== undefined)("the real cfbox runs the documented Bun example with its build inputs", async () => {
  const f = await desk()
  const { lines, verdict } = await f.run({ runner: REAL ?? "" })
  const log = lines.join("\n")
  expect(log).toContain("2 pass")
  expect(verdict).toBe("passed")
  expect(lines[1]).toMatch(/^job [0-9a-f]{24}$/)
  for (const { path, sha256 } of [MANIFEST, CONFIG]) expect(lines).toContain(`build input ${path} with sha256 ${sha256}`)
  expect(log).not.toContain(homedir())
  expect([f.calls(), f.scratch()]).toEqual([[], []])
}, 10 * 60_000)
