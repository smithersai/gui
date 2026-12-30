/**
 * The optional GPUI page: its build script, what the host serves of it and the copy inside the app.
 * Small programs stand in for Cargo and wasm-bindgen, so these tests need neither and compile nothing.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  symlinkSync, utimesSync, writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { loadBrowser } from "../src/assets.ts"

setDefaultTimeout(60_000)

const STUDIO = join(import.meta.dir, "../..")
const USUAL = [
  "/diff.mjs", "/index.html", "/main.mjs", "/paper/Geist.woff2", "/paper/GeistMono.woff2", "/paper/mark.svg",
  "/problems.json", "/review.mjs", "/style.css", "/surface.mjs"
]
const FILES = ["boot.mjs", "index.html", "studio_browser.js", "studio_browser_bg.wasm", "style.css"]
const WITH_GPUI = [...USUAL, ...FILES.map((name) => `/gpui/${name}`)].sort()
const LOCK = `[[package]]\nname = "wasm-bindgen"\nversion = "0.2.131"\n\n[[package]]\nname = "wasm-bindgen-shared"\nversion = "9.9.9"\n`
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Steps {
  readonly cargo?: string
  readonly js?: string
  readonly version?: string
}
interface Place {
  readonly root: string
  readonly studio: string
  readonly dist: string
  readonly env: Record<string, string>
  /** Replaces the programs that stand in for the real ones. */
  readonly tools: (steps?: Steps) => void
  /** Every call of a compiler, without questions about its version. */
  readonly calls: () => string[]
}

/** A checkout with just enough in it, in a folder whose name has a space. */
function place(): Place {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio gpui-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const studio = join(root, "studio")
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(studio, path)), { recursive: true })
    writeFileSync(join(studio, path), text)
  }
  for (const name of ["index.html", "style.css", "surface.mjs", "review.mjs", "diff.mjs", "main.mjs"]) write(`web/${name}`, `usual ${name}`)
  for (const name of ["index.html", "style.css", "boot.mjs"]) write(`web/gpui/${name}`, `gpui ${name}`)
  for (const name of ["mark.svg", "Geist.woff2", "GeistMono.woff2"]) write(`../site/paper/${name}`, name)
  write("protocol/problems.json", "{}")
  write("Cargo.toml", "[workspace]\n")
  write("Cargo.lock", LOCK)
  write("crates/browser/src/lib.rs", "// first\n")
  copyFileSync(join(STUDIO, "web/build-gpui.sh"), join(studio, "web/build-gpui.sh"))

  const folder = join(root, "tools")
  const log = join(root, "calls")
  mkdirSync(folder)
  writeFileSync(log, "")
  const tools = ({ cargo, js = "export default 1", version = "0.2.131" }: Steps = {}): void => {
    const programs = {
      // The output folder is the last argument of both Cargo calls.
      cargo: `echo "cargo $*" >> "$CALLS"\nfor target; do :; done\n${cargo ?? `mkdir -p "$target/release" "$target/wasm32-unknown-unknown/release"
echo app > "$target/release/smithers-studio"
echo module > "$target/wasm32-unknown-unknown/release/studio_browser.wasm"`}`,
      "wasm-bindgen": `if [[ "$1" == --version ]]; then echo "wasm-bindgen ${version}"; exit 0; fi
echo "wasm-bindgen $*" >> "$CALLS"
for module; do :; done
while [[ "$1" != --out-dir ]]; do shift; done
echo "${js}" > "$2/studio_browser.js"
cp "$module" "$2/studio_browser_bg.wasm"`
    }
    for (const [name, body] of Object.entries(programs)) {
      writeFileSync(join(folder, name), `#!/bin/bash\nset -eu\n${body}\n`)
      chmodSync(join(folder, name), 0o755)
    }
  }
  tools()
  const env = {
    PATH: `${folder}:/usr/bin:/bin`, HOME: root, TMPDIR: process.env.TMPDIR ?? "/tmp", CARGO_TARGET_DIR: join(root, "target"),
    CALLS: log
  }
  const calls = (): string[] => readFileSync(log, "utf8").split("\n").filter((line) => line !== "")
  return { root, studio, dist: join(studio, "web/gpui-dist"), env, tools, calls }
}

function build({ env, root, studio }: Place, args: readonly string[] = [], extra: Record<string, string> = {}) {
  const { status, stderr, stdout } = spawnSync("/bin/bash", [join(studio, "web/build-gpui.sh"), ...args], {
    cwd: root, encoding: "utf8", env: { ...env, ...extra }
  })
  return { code: status, out: stdout, err: stderr }
}
const served = async (studio: string): Promise<string[]> => [...(await loadBrowser(studio)).keys()].sort()
const contents = (folder: string): Record<string, string> =>
  Object.fromEntries(readdirSync(folder).sort().map((name) => [name, readFileSync(join(folder, name), "utf8")]))
/** Moves the time of a file by a minute, so no test depends on the clock of the disk. */
const touch = (path: string, minutes: 1 | -1): void => {
  const time = Date.now() / 1_000 + minutes * 60
  utimesSync(path, time, time)
}

test("the host serves the usual page alone until the GPUI page is built, and then both", async () => {
  const here = place()
  const { calls, dist, root, studio } = here
  expect(await served(studio)).toEqual(USUAL)

  expect(build(here)).toEqual({ code: 0, out: `${dist}\n`, err: "" })
  const target = join(root, "target")
  const [cargo, bindgen = "", ...others] = calls()
  expect(cargo).toBe(`cargo build --release --locked --target wasm32-unknown-unknown -p studio-browser --target-dir ${target}`)
  expect(bindgen).toStartWith("wasm-bindgen --target web --no-typescript --out-dir ")
  expect(bindgen).toEndWith(` ${target}/wasm32-unknown-unknown/release/studio_browser.wasm`)
  expect(others).toEqual([])
  expect(contents(dist)).toEqual({
    "boot.mjs": "gpui boot.mjs", "index.html": "gpui index.html", "studio_browser.js": "export default 1\n",
    "studio_browser_bg.wasm": "module\n", "style.css": "gpui style.css"
  })
  expect(await served(studio)).toEqual(WITH_GPUI)
  const assets = await loadBrowser(studio)
  expect(Buffer.from(assets.get("/index.html") ?? []).toString()).toBe("usual index.html")
  expect(Buffer.from(assets.get("/gpui/index.html") ?? []).toString()).toBe("gpui index.html")

  // A second build replaces the first one as a whole, and other files in the folder are never served.
  writeFileSync(join(dist, "extra.js"), "left behind")
  expect(await served(studio)).toEqual(WITH_GPUI)
  writeFileSync(join(studio, "web/gpui/boot.mjs"), "gpui second")
  expect(build(here).code).toBe(0)
  expect(readdirSync(dist).sort()).toEqual(FILES)
  expect(readFileSync(join(dist, "boot.mjs"), "utf8")).toBe("gpui second")
  expect(readdirSync(join(studio, "web")).filter((name) => name.startsWith("."))).toEqual([])
})

test("Cargo's output goes to its usual folder unless a person names another one", () => {
  const here = place()
  const { calls, root, studio } = here
  // A relative name counts from the folder of the person, as in Cargo.
  for (const [named, target] of [["", join(studio, "target")], ["other", join(root, "other")]] as const) {
    expect(build(here, [], { CARGO_TARGET_DIR: named }).code).toBe(0)
    expect(calls().at(-2)).toEndWith(` --target-dir ${target}`)
  }
})

const BROKEN: ReadonlyArray<readonly [string, Steps, string]> = [
  ["wasm-bindgen has another version", { version: "0.2.99" }, "wasm-bindgen 0.2.131 is needed on PATH, and 0.2.99 was found."],
  ["Cargo fails", { cargo: "echo 'no compiler' >&2\nexit 101" }, "no compiler"],
  ["the module loads a file that the host does not serve", { js: "import { x } from './snippets/x.js'" }, "loads other files"]
]
test.each(BROKEN)("a failed build changes nothing when %s", async (_, steps, reason) => {
  const here = place()
  const { dist, studio, tools } = here
  const attempt = (): void => {
    tools(steps)
    const { code, err, out } = build(here)
    expect([code === 0, out]).toEqual([false, ""])
    expect(err).toContain(reason)
    expect(readdirSync(join(studio, "web")).filter((name) => name.startsWith("."))).toEqual([])
  }
  attempt()
  expect(existsSync(dist)).toBe(false)
  expect(await served(studio)).toEqual(USUAL)

  tools()
  expect(build(here).code).toBe(0)
  const before = contents(dist)
  attempt()
  expect(contents(dist)).toEqual(before)
  expect(await served(studio)).toEqual(WITH_GPUI)
})

test("the build names what is missing before it starts a compiler", () => {
  const here = place()
  const { calls, root, studio } = here
  rmSync(join(root, "tools/wasm-bindgen"))
  expect(build(here).err).toContain("cargo install wasm-bindgen-cli --version 0.2.131 --locked")
  rmSync(join(studio, "web/gpui/boot.mjs"))
  expect(build(here)).toEqual({ code: 1, out: "", err: "web/gpui/boot.mjs is missing.\n" })
  expect(calls()).toEqual([])
})

test("another folder must be new, so nothing of a person is ever replaced", () => {
  const here = place()
  const { dist, root } = here
  const output = join(root, "page")
  expect(build(here, ["page"])).toEqual({ code: 0, out: `${output}\n`, err: "" })
  expect(readdirSync(output).sort()).toEqual(FILES)
  expect(existsSync(dist)).toBe(false)

  writeFileSync(join(output, "mine"), "mine")
  expect(build(here, [output])).toEqual({ code: 1, out: "", err: `Remove ${output} first.\n` })
  expect(readFileSync(join(output, "mine"), "utf8")).toBe("mine")
  for (const args of [[""], ["--help"], ["one", "two"]]) {
    expect(build(here, args)).toEqual({ code: 2, out: "", err: "Usage: web/build-gpui.sh [OUTPUT_FOLDER]\n" })
  }
})

test("an interrupted build leaves no folder and no compiler behind", async () => {
  const here = place()
  const { env, root, studio, tools } = here
  const started = join(root, "started")
  tools({ cargo: `echo $$ > "$STARTED"\nexec /bin/sleep 60` })
  const running = spawn("/bin/bash", [join(studio, "web/build-gpui.sh")], { cwd: root, env: { ...env, STARTED: started }, stdio: "ignore" })
  const ended = new Promise<number | null>((done) => running.once("close", done))
  cleanups.push(() => {
    running.kill("SIGKILL")
    return ended
  })
  for (let waited = 0; !existsSync(started) || readFileSync(started, "utf8") === ""; waited += 10) {
    if (waited > 20_000 || running.exitCode !== null) throw new Error("the build did not start")
    await Bun.sleep(10)
  }
  running.kill("SIGTERM")
  expect(await ended).toBe(143)
  expect(readdirSync(join(studio, "web")).filter((name) => name.startsWith(".") || name === "gpui-dist")).toEqual([])
  expect(() => process.kill(Number(readFileSync(started, "utf8")), 0)).toThrow()
})

test("an incomplete build is not served at all, and the usual page stays", async () => {
  const here = place()
  const { dist, studio } = here
  for (const name of FILES) {
    expect(build(here).code).toBe(0)
    writeFileSync(join(dist, name), "")
    expect([name, await served(studio)]).toEqual([name, USUAL])
    rmSync(join(dist, name))
    expect([name, await served(studio)]).toEqual([name, USUAL])
  }
  rmSync(dist, { recursive: true })
  writeFileSync(dist, "a file")
  expect(await served(studio)).toEqual(USUAL)
})

test("a build that is older than its source is not served", async () => {
  const here = place()
  const { studio } = here
  writeFileSync(join(studio, "crates/.DS_Store"), "")
  expect(build(here).code).toBe(0)
  for (const path of [
    "crates/browser/src/lib.rs", "web/gpui/boot.mjs", "Cargo.toml", "Cargo.lock", "protocol/problems.json", "../site/paper/mark.svg"
  ]) {
    touch(join(studio, path), 1)
    expect([path, await served(studio)]).toEqual([path, USUAL])
    touch(join(studio, path), -1)
    expect([path, await served(studio)]).toEqual([path, WITH_GPUI])
  }
  // Neither the usual page nor a hidden file is part of it.
  for (const path of ["web/style.css", "crates/.DS_Store"]) touch(join(studio, path), 1)
  expect(await served(studio)).toEqual(WITH_GPUI)

  // The app carries shared files that are copied after this build, but no source.
  rmSync(join(studio, "crates"), { recursive: true })
  touch(join(studio, "protocol/problems.json"), 1)
  expect(await served(studio)).toEqual(WITH_GPUI)
})

// bundle.sh asks for the tools of Apple silicon. Bun, the host and the usual page are real here.
test.if(process.platform === "darwin" && process.arch === "arm64")("the app holds the GPUI page only if a person asks for it", async () => {
  const { calls, env, root, studio, tools } = place()
  const folder = join(root, "tools")
  const programs = {
    xcrun: `[[ "$1" == swiftc ]] || exec /usr/bin/xcrun "$@"\nwhile [[ "$1" != -o ]]; do shift; done\necho helper > "$2"`,
    codesign: "exit 0"
  }
  for (const [name, body] of Object.entries(programs)) {
    writeFileSync(join(folder, name), `#!/bin/bash\nset -eu\n${body}\n`)
    chmodSync(join(folder, name), 0o755)
  }
  cpSync(join(STUDIO, "mac"), join(studio, "mac"), { recursive: true })
  for (const name of readdirSync(join(STUDIO, "web"))) {
    if (/^[^.].*\.(?:ts|mjs|html|css)$/.test(name)) copyFileSync(join(STUDIO, "web", name), join(studio, "web", name))
  }
  mkdirSync(join(studio, "host"))
  for (const name of ["src", "node_modules"]) symlinkSync(join(STUDIO, "host", name), join(studio, "host", name))
  writeFileSync(join(studio, "host/package.json"), JSON.stringify({ engines: { bun: Bun.version } }, null, 2))
  for (const path of ["studio/protocol", "site"]) {
    rmSync(join(root, path), { recursive: true })
    symlinkSync(join(STUDIO, "..", path), join(root, path))
  }
  const bundle = (output: string, extra: Record<string, string>) => {
    const { status, stderr, stdout } = spawnSync("/bin/bash", [join(studio, "mac/bundle.sh"), join(root, output)], {
      cwd: "/", encoding: "utf8", env: { ...env, PATH: `${folder}:${dirname(process.execPath)}:/usr/bin:/bin`, ...extra }
    })
    return { code: status, out: stdout, err: stderr }
  }
  const inside = (output: string): string => join(root, output, "Smithers Studio.app/Contents/Resources/studio")

  // Without the switch no other tool is needed, even if the checkout holds a page.
  mkdirSync(join(studio, "web/gpui-dist"))
  for (const name of FILES) writeFileSync(join(studio, "web/gpui-dist", name), "old")
  expect(bundle("usual", {})).toEqual({ code: 0, out: `${join(root, "usual", "Smithers Studio.app")}\n`, err: "" })
  expect(calls()).toEqual([`cargo build --locked --release -p studio-app --target-dir ${join(root, "target")}`])
  expect(existsSync(join(inside("usual"), "web/gpui-dist"))).toBe(false)
  expect(await served(inside("usual"))).toEqual(USUAL)

  // With it the page is built again for the app.
  expect(bundle("both", { STUDIO_GPUI_WEB: "1" })).toEqual({ code: 0, out: `${join(root, "both", "Smithers Studio.app")}\n`, err: "" })
  expect(contents(join(inside("both"), "web/gpui-dist"))).toMatchObject({ "boot.mjs": "gpui boot.mjs", "studio_browser_bg.wasm": "module\n" })
  expect(readdirSync(join(inside("both"), "web")).filter((name) => name.startsWith("."))).toEqual([])
  expect(await served(inside("both"))).toEqual(WITH_GPUI)

  // A page that cannot be built ends the whole build and leaves no app.
  tools({ version: "0.2.99" })
  const { code, err, out } = bundle("failed", { STUDIO_GPUI_WEB: "1" })
  expect([code, out, readdirSync(join(root, "failed"))]).toEqual([1, "", []])
  expect(err).toContain("wasm-bindgen 0.2.131 is needed on PATH, and 0.2.99 was found.")
  expect(bundle("wrong", { STUDIO_GPUI_WEB: "yes" })).toEqual({ code: 1, out: "", err: "STUDIO_GPUI_WEB must be 1 or 0.\n" })
})
