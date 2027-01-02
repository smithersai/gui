/**
 * Checks how the app is put together, and the app that carries its own SQLite. macOS only.
 *
 *   bun test --no-install ./mac/portable.test.ts                    the loader, and bundle.sh with stand-in tools
 *   STUDIO_APP=/path/to/app bun test --no-install ./mac/portable.test.ts     also a finished app
 */
import { dlopen, FFIType } from "bun:ffi"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { SETTINGS } from "../host/acceptance/surfaces-memory.ts"
import { makeProject } from "../host/test/support/scripted.ts"
import { MINIMUM_SQLITE } from "../host/src/store.ts"
import { canonicalHash, executionId, readBundle } from "../host/surfaces/runner.ts"

setDefaultTimeout(60_000)

const APP = process.env.STUDIO_APP === undefined ? undefined : realpathSync(process.env.STUDIO_APP)
const CONTENTS = join(APP ?? "/nowhere", "Contents")
const BUN = join(CONTENTS, "Helpers/bun")
const HOST = join(CONTENTS, "Resources/studio/host/src")
const LIBRARY = join(CONTENTS, "Frameworks/libstudio-sqlite3.dylib")
const BUNDLE = join(import.meta.dir, "bundle.sh")
const NAME = "Smithers Studio.app"
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio portable-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const environment = (home: string) => ({
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: process.env.TMPDIR ?? "/tmp"
})
/** Runs from the root folder, so nothing can depend on the place of the caller. */
function run(program: string, args: readonly string[], home: string, extra: Record<string, string> = {}) {
  const env = { ...environment(home), ...extra }
  const { status, stderr, stdout } = spawnSync(program, args, { cwd: "/", encoding: "utf8", env })
  return { code: status, out: stdout, err: stderr }
}

/**
 * Stands in for Cargo, the Swift compiler and codesign, so the whole script runs in seconds and without a
 * signature. Bun and everything else are real. `signed` lists each signed path after the mode of its folder.
 */
function toolchain(root: string, steps: { readonly cargo?: string; readonly codesign?: string } = {}) {
  const tools = join(root, "tools")
  const signed = join(root, "signed")
  const programs = {
    cargo: steps.cargo ?? `mkdir -p "$CARGO_TARGET_DIR/release"\necho app > "$CARGO_TARGET_DIR/release/smithers-studio"`,
    xcrun: `[[ "$1" == swiftc ]] || exec /usr/bin/xcrun "$@"\nwhile [[ "$1" != -o ]]; do shift; done\necho helper > "$2"`,
    codesign: `for path; do :; done\necho "$(/usr/bin/stat -f %Lp "\${path%/app*}") $path" >> "$SIGNED"\n${steps.codesign ?? ""}`
  }
  mkdirSync(tools)
  for (const [name, body] of Object.entries(programs)) {
    writeFileSync(join(tools, name), `#!/bin/bash\nset -eu\n${body}\n`)
    chmodSync(join(tools, name), 0o755)
  }
  const env = { PATH: `${tools}:${environment(root).PATH}`, CARGO_TARGET_DIR: join(root, "target"), SIGNED: signed }
  return { env, signed }
}

test.each([
  ["is missing", undefined],
  ["is damaged", "not a library"]
])("the host never starts when its library %s", (_, library) => {
  const root = scratch()
  const source = join(root, "Contents/Resources/studio/host/src")
  mkdirSync(source, { recursive: true })
  copyFileSync(join(import.meta.dir, "portable.js"), join(source, "main.js"))
  copyFileSync(join(import.meta.dir, "sqlite.js"), join(source, "sqlite.js"))
  // This stand-in opens a database the way the host does, so a fallback to the system's SQLite would show.
  writeFileSync(join(source, "host.js"), `import { Database } from "bun:sqlite"\nnew Database(":memory:")\nconsole.log("started")\n`)
  if (library !== undefined) {
    mkdirSync(join(root, "Contents/Frameworks"))
    writeFileSync(join(root, "Contents/Frameworks/libstudio-sqlite3.dylib"), library)
  }
  const { code, err, out } = run(process.execPath, ["--no-install", join(source, "main.js"), "serve"], root)
  expect([code, out]).toEqual([1, ""])
  expect(err).toStartWith("Studio cannot load its own database library. Install the app again.\n")
})

test("the loader hands over the arguments, the input and the exit code once the library is in place", () => {
  const root = scratch()
  const main = join(root, "main.js")
  copyFileSync(join(import.meta.dir, "portable.js"), main)
  writeFileSync(join(root, "sqlite.js"), `globalThis.library = "in place"\nexport {}\n`)
  writeFileSync(join(root, "host.js"), `import { readFileSync } from "node:fs"
console.log(JSON.stringify([process.argv.slice(1), readFileSync(0, "utf8"), globalThis.library]))
process.exit(7)
`)
  const words = ["mcp", "a b", "", "--home", "$HOME", "--no-install", "--", "-e"]
  const { status, stdout } = spawnSync(process.execPath, ["--no-install", main, ...words], {
    cwd: "/", encoding: "utf8", env: environment(root), input: "one\ntwo"
  })
  expect(JSON.parse(stdout)).toEqual([[main, ...words], "one\ntwo", "in place"])
  expect(status).toBe(7)
})

test("bundle.sh signs in a private folder beside the app and leaves only the app", () => {
  const root = scratch()
  const output = join(root, "out")
  const { env, signed } = toolchain(root)
  expect(run("/bin/bash", [BUNDLE, output], root, env)).toEqual({ code: 0, out: `${join(output, NAME)}\n`, err: "" })
  expect(readdirSync(output)).toEqual([NAME])
  const contents = join(output, NAME, "Contents")
  expect(run(join(contents, "Helpers/bun"), ["--version"], root)).toMatchObject({ code: 0, out: `${Bun.version}\n` })
  const host = join(contents, "Resources/studio/host/src")
  for (const file of ["MacOS/smithers-studio", "Helpers/StudioDictation", "Resources/studio/web/main.mjs"]) {
    expect(lstatSync(join(contents, file)).size).toBeGreaterThan(0)
  }
  // The program only chooses. Everything else is in one of the two files beside it, and the one for the runner
  // of Surface flows holds no command of the host.
  expect(readdirSync(host).sort()).toEqual(["cli.js", "main.js", "surfaces.js"])
  const [cli = "", main = "", surfaces = ""] = ["cli.js", "main.js", "surfaces.js"].map((name) => readFileSync(join(host, name), "utf8"))
  expect(main.length).toBeLessThan(16 * 1024)
  expect([cli.includes("Pairing code: "), surfaces.includes("Pairing code: ")]).toEqual([true, false])
  expect([cli.includes("studio/SurfaceFlowV1"), surfaces.includes("studio/SurfaceFlowV1")]).toEqual([false, true])
  const wrong = run(join(contents, "Helpers/bun"), ["--no-install", join(host, "main.js"), "fly"], root)
  expect([wrong.code, wrong.out, wrong.err.startsWith("Usage: ")]).toEqual([2, "", true])

  // The helpers come before the app that covers them, and the last line is the final check.
  const lines = readFileSync(signed, "utf8").trimEnd().split("\n")
  const app = lines.at(-1) ?? ""
  expect(app).toStartWith(`700 ${output}/.studio-build.`)
  expect(lines).toEqual([`${app}/Contents/Helpers/bun`, `${app}/Contents/Helpers/StudioDictation`, app, app])

  // The app starts the runner of Surface flows from the same program, as the native app does, with nothing
  // from this checkout. The flow engine and its store work from the one file that `main.js` loads for them.
  const home = join(root, "home")
  const files = readBundle(join(import.meta.dir, "../protocol/surfaces/release-board"))
  const hash = canonicalHash(files)
  for (const [name, bytes] of files) {
    const path = join(home, "app/surfaces/installed", hash, name)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, bytes, { mode: 0o600 })
  }
  const lock = { version: 1, surfaces: [{ id: "release-board", hash, grants: ["terminal.run"], develop: false }] }
  writeFileSync(join(home, "app/surfaces/lock.json"), JSON.stringify(lock), { mode: 0o600 })
  const instance = "release-board@home"
  const call = {
    t: "call", execution: executionId(instance, 0, 1), instance, surface: "release-board", hash, flow: "checks", base: 0, seq: 1,
    input: { card: "checks", fromLane: 0, fromIndex: 0, greenAfter: 1 }, task: null, workspace: null
  }
  const runner = spawnSync(
    join(contents, "Helpers/bun"),
    ["--no-install", "--no-env-file", join(host, "main.js"), "surfaces", "--home", home],
    { cwd: home, encoding: "utf8", env: { ...environment(root), ...SETTINGS }, input: `${JSON.stringify(call)}\n` }
  )
  const said = runner.stdout.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as unknown)
  expect([runner.status, runner.stderr, said[0]]).toEqual([0, "", { t: "ready" }])
  // The input ended while the flow waited for a person. Nothing ran and no end was stored, so the
  // same call asks again after the next start.
  const ends = said.filter((m) => ["done", "refused"].includes(String((m as { t?: unknown }).t)))
  expect(ends).toEqual([])
  expect(existsSync(join(home, "app/surfaces/engine/state/engine.db"))).toBe(true)
})

test("bundle.sh leaves nothing behind when a signature fails", () => {
  const root = scratch()
  const output = join(root, "out")
  const { env } = toolchain(root, { codesign: `echo "internal error in Code Signing subsystem" >&2\nexit 1` })
  expect(run("/bin/bash", [BUNDLE, output], root, env)).toEqual({ code: 1, out: "", err: "internal error in Code Signing subsystem\n" })
  expect(readdirSync(output)).toEqual([])
})

test("bundle.sh keeps a folder that took the name of the app during the build", () => {
  const root = scratch()
  const output = join(root, "out")
  const app = join(output, NAME)
  const { env } = toolchain(root, { codesign: `if [[ "$1" == --verify ]]; then mkdir "$TAKEN"; fi` })
  const { code, err, out } = run("/bin/bash", [BUNDLE, output], root, { ...env, TAKEN: app })
  expect([code, out]).toEqual([1, ""])
  expect(err).toBe(`${app} appeared during the build, so nothing was moved. Remove it and build again.\n`)
  // `mv` would have put the app inside it.
  expect([readdirSync(output), readdirSync(app)]).toEqual([[NAME], []])
})

test("an interrupted build leaves no folder and no compiler behind", async () => {
  const root = scratch()
  const output = join(root, "out")
  const started = join(root, "started")
  const { env } = toolchain(root, { cargo: `echo $$ > "$STARTED"\nexec /bin/sleep 60` })
  const build = spawn("/bin/bash", [BUNDLE, output], {
    cwd: "/", env: { ...environment(root), ...env, STARTED: started }, stdio: "ignore"
  })
  const ended = new Promise<number | null>((done) => build.once("close", done))
  cleanups.push(() => {
    build.kill("SIGKILL")
    return ended
  })
  for (let waited = 0; !existsSync(started) || readFileSync(started, "utf8") === ""; waited += 10) {
    if (waited > 20_000 || build.exitCode !== null) throw new Error("the build did not start")
    await Bun.sleep(10)
  }
  expect(readdirSync(output)).toHaveLength(1)
  build.kill("SIGTERM")
  expect(await ended).not.toBe(0)
  expect(readdirSync(output)).toEqual([])
  expect(() => process.kill(Number(readFileSync(started, "utf8")), 0)).toThrow()
})

/** Keeps its arguments and, like the real Cargo, writes only the program of the profile it was asked for. */
const CARGO = `printf '%s\\n' "$@" >> "$ASKED"
profile=debug
for word; do if [[ "$word" == --release ]]; then profile=release; fi; done
mkdir -p "$CARGO_TARGET_DIR/$profile"
echo "$profile" > "$CARGO_TARGET_DIR/$profile/smithers-studio"`

/** The stand-in tools, with an old program of the other profile already in the target folder. */
function stale(root: string, other: string, cargo: string) {
  const { env, signed } = toolchain(root, { cargo, codesign: `echo "$*" >> "$ASKED-codesign"` })
  const asked = join(root, "asked")
  mkdirSync(join(env.CARGO_TARGET_DIR, other), { recursive: true })
  writeFileSync(join(env.CARGO_TARGET_DIR, other, "smithers-studio"), "stale\n")
  return { asked, env: { ...env, ASKED: asked }, signed }
}

// The profile, the other one, the options of bundle.sh and what only this profile passes to Cargo.
const PROFILES: ReadonlyArray<readonly [string, string, readonly string[], readonly string[]]> = [
  ["release", "debug", [], ["--release"]],
  ["debug", "release", ["--development"], ["--features", "development-bundle"]]
]
test.each(PROFILES)("bundle.sh packs the new %s program beside a stale %s one", (profile, other, options, flags) => {
  const root = scratch()
  const output = join(root, "out")
  const { asked, env } = stale(root, other, CARGO)
  const title = profile === "debug" ? "Smithers Studio Development" : "Smithers Studio"
  const app = join(output, title + ".app")
  expect(run("/bin/bash", [BUNDLE, output, ...options], root, env)).toMatchObject({ code: 0, out: `${app}\n` })
  const id = profile === "debug" ? "sh.smithers.studio.development" : "sh.smithers.studio"
  for (const [key, value] of [["CFBundleName", title], ["CFBundleDisplayName", title], ["CFBundleIdentifier", id]] as const) {
    const info = join(app, "Contents/Info.plist")
    expect(run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", info], root)).toEqual({
      code: 0, out: value + "\n", err: ""
    })
  }
  // Every argument of every call, so a second build or an extra feature would show.
  expect(readFileSync(asked, "utf8").trimEnd().split("\n")).toEqual([
    "build", "--locked", ...flags, "-p", "studio-app", "--target-dir", env.CARGO_TARGET_DIR
  ])
  // Bun, the dictation helper and the app each get an ad hoc signature.
  const seals = readFileSync(`${asked}-codesign`, "utf8").split("\n").filter((call) => call.includes("--sign "))
  expect(seals.map((call) => call.split(" ", 3).join(" "))).toEqual(Array(3).fill("--force --sign -"))
  expect(readFileSync(join(app, "Contents/MacOS/smithers-studio"), "utf8")).toBe(`${profile}\n`)
})

test.each(PROFILES)("bundle.sh stops when the %s program is missing and never takes the %s one", (profile, other, options) => {
  const root = scratch()
  const output = join(root, "out")
  const { env } = stale(root, other, ":")
  const { code, err, out } = run("/bin/bash", [BUNDLE, output, ...options], root, env)
  expect(code).toBeGreaterThan(0)
  expect(out).toBe("")
  expect(err).toContain(`${profile}/smithers-studio`)
  expect(readdirSync(output)).toEqual([])
})

test("bundle.sh takes --development before or after --sqlite", () => {
  const root = scratch()
  const output = join(root, "out")
  const library = join(root, "text.dylib")
  writeFileSync(library, "not a library")
  chmodSync(library, 0o644)
  const { asked, env } = stale(root, "release", CARGO)
  for (const options of [["--development", "--sqlite", library], ["--sqlite", library, "--development"]]) {
    const { code, err } = run("/bin/bash", [BUNDLE, output, ...options], root, env)
    expect(code).toBe(1)
    // The script looks inside the library only after it accepted every option.
    expect(err).toContain("libstudio-sqlite3.dylib has no code for Apple silicon.")
  }
  expect(existsSync(asked)).toBe(false)
  expect(readdirSync(output)).toEqual([])
})

test("bundle.sh refuses a repeated, misplaced or conflicting --development before any work", () => {
  const root = scratch()
  const output = join(root, "out")
  const library = join(root, "text.dylib")
  writeFileSync(library, "not a library")
  chmodSync(library, 0o644)
  const { asked, env, signed } = stale(root, "release", CARGO)
  for (const args of [
    ["--development"], ["--development", output], [output, "--development", "yes"],
    [output, "--sqlite", "--development"], [output, "--sign", "--development"],
    [output, "--development", "--development"], [output, "--development", "--sqlite", library, "--development"],
    [output, "--development", "--sign", "-"], [output, "--sign", "-", "--development"],
    [output, "--development", "--sign", "me"], [output, "--sign", "me", "--development"],
    [output, "--sign", "-", "--sqlite", library, "--development"]
  ]) {
    const { code, err, out } = run("/bin/bash", [BUNDLE, ...args], root, env)
    expect(code).toBeGreaterThan(0)
    expect(out).toBe("")
    // The usage line and any message of its own both name the option. An error of Bash itself does not.
    expect(err).toContain("--development")
  }
  expect([output, asked, signed].map((path) => existsSync(path))).toEqual([false, false, false])
})

const TAKEN: ReadonlyArray<readonly [string, (path: string) => void]> = [
  ["an empty folder", (path) => mkdirSync(path)],
  ["a file", (path) => writeFileSync(path, "mine")],
  ["a broken link", (path) => symlinkSync("/nowhere/app", path)]
]
test.each(TAKEN)("bundle.sh and its last step never replace %s", (_, take) => {
  const root = scratch()
  const output = join(root, "out")
  const app = join(output, NAME)
  const from = join(output, "from")
  mkdirSync(from, { recursive: true })
  take(app)
  const before = lstatSync(app).ino
  expect(run("/bin/bash", [BUNDLE, output], root)).toEqual({ code: 1, out: "", err: `Remove ${app} first.\n` })
  const place = () => run(process.execPath, ["--no-install", join(import.meta.dir, "place.js"), from, app], root)
  expect(place()).toMatchObject({ code: 1, out: "" })
  expect(lstatSync(app).ino).toBe(before)
  expect(readdirSync(output).sort()).toEqual([NAME, "from"])

  // With the name free, the same folder moves. A copy would have another number.
  rmSync(app, { recursive: true })
  const moved = lstatSync(from).ino
  expect(place()).toEqual({ code: 0, out: "", err: "" })
  expect([readdirSync(output), lstatSync(app).ino]).toEqual([[NAME], moved])
})

test("bundle.sh refuses a library that it cannot trust, before it builds anything", () => {
  const root = scratch()
  const output = join(root, "out")
  const text = join(root, "text.dylib")
  const open = join(root, "open.dylib")
  for (const path of [text, open]) writeFileSync(path, "not a library")
  chmodSync(text, 0o644)
  chmodSync(open, 0o664)
  const bundle = (...args: string[]) => run("/bin/bash", [BUNDLE, ...args], root)

  for (const args of [
    [], [""], ["-"], ["--help"], ["--sign", "me"], [output, "--sign"], [output, "--sign", ""], [output, "--sign", "--sqlite"],
    [output, "--sqlite"], [output, "--sqlite", "text.dylib"], [output, "--sqlite", ""], [output, "--other", text]
  ]) {
    const { code, err } = bundle(...args)
    expect([code, err.startsWith("Usage: ")]).toEqual([2, true])
  }
  expect(bundle(output, "--sqlite", join(root, "none.dylib"))).toMatchObject({ code: 1, err: `There is no file at ${join(root, "none.dylib")}.\n` })
  for (const path of [root, open]) {
    expect(bundle(output, "--sqlite", path)).toMatchObject({ code: 1, err: `${path} must be a file that only you or root can change.\n` })
  }
  expect(existsSync(output)).toBe(false)

  const { code, err } = bundle(output, "--sqlite", text)
  expect(code).toBe(1)
  expect(err).toContain("libstudio-sqlite3.dylib has no code for Apple silicon.")
  expect(readdirSync(output)).toEqual([])
})

test.if(APP !== undefined)("the app accepts macOS 26 and loads the SQLite that it carries", () => {
  const root = scratch()
  const oldest = spawnSync("/usr/bin/plutil", ["-extract", "LSMinimumSystemVersion", "raw", join(CONTENTS, "Info.plist")], { encoding: "utf8" })
  expect(oldest.stdout.trim()).toBe("26.0")

  // Asks the file itself and not Bun's SQLite, so the two answers are independent.
  const { close, symbols } = dlopen(LIBRARY, { sqlite3_libversion: { args: [], returns: FFIType.cstring } })
  const carried = String(symbols.sqlite3_libversion())
  close()
  expect(run(BUN, ["--no-install", join(HOST, "sqlite.js")], root)).toEqual({ code: 0, out: `${carried}\n`, err: "" })
  expect(Bun.semver.order(carried, MINIMUM_SQLITE)).toBeGreaterThanOrEqual(0)
})

test.if(APP !== undefined)("every program in the app has an intact signature", () => {
  for (const path of [LIBRARY, BUN, join(CONTENTS, "Helpers/StudioDictation"), join(CONTENTS, "MacOS/smithers-studio"), APP ?? ""]) {
    const { status, stderr } = spawnSync("/usr/bin/codesign", ["--verify", "--strict", path], { encoding: "utf8" })
    expect([path, status, stderr]).toEqual([path, 0, ""])
  }
})

test.if(APP !== undefined)("the running host uses that library, also after a crash, and keeps its name", async () => {
  const { project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const main = join(HOST, "main.js")
  const studio = (...words: string[]) => run(BUN, ["--no-install", main, ...words, "--home", home], root)

  // A person pastes this command, so it must name the loader and not the program behind it.
  const { out } = studio("init", "--repo", project)
  expect(out).toMatch(/\nThen run: .*\/host\/src\/main\.js'? check --home /)
  const wrong = studio("nonsense")
  expect([wrong.code, wrong.out, wrong.err.startsWith("Usage: ")]).toEqual([2, "", true])

  for (const end of ["crash", "stop"]) {
    const host = spawn(BUN, ["--no-install", main, "serve", "--home", home], { cwd: "/", env: environment(root) })
    const ended = new Promise<number | null>((done) => host.once("close", done))
    cleanups.push(() => {
      host.kill("SIGKILL")
      return ended
    })
    let said = ""
    let problem = ""
    host.stdout.on("data", (chunk: Buffer) => { said += chunk.toString() })
    host.stderr.on("data", (chunk: Buffer) => { problem += chunk.toString() })
    for (let waited = 0; !said.endsWith("\n"); waited += 10) {
      if (waited > 20_000 || host.exitCode !== null) throw new Error(`the host did not start: ${problem}`)
      await Bun.sleep(10)
    }
    expect(JSON.parse(said)).toMatchObject({ ready: true })

    // The system reports what this process has loaded, so the host cannot be wrong about itself.
    const pid = String(host.pid)
    const loaded = spawnSync("/usr/sbin/lsof", ["-a", "-p", pid, "-d", "txt", "-Fn"], { encoding: "utf8" }).stdout
    expect(loaded.split("\n").filter((line) => /sqlite.*\.dylib$/.test(line))).toEqual([`n${LIBRARY}`])
    const command = spawnSync("/bin/ps", ["-ww", "-o", "command=", "-p", pid], { encoding: "utf8" }).stdout.trim()
    expect(command).toBe(`${BUN} --no-install ${main} serve --home ${home}`)

    if (end === "crash") host.kill("SIGKILL")
    else expect(studio("stop")).toMatchObject({ code: 0, err: "" })
    expect(await ended).toBe(end === "crash" ? null : 0)
  }
})
