/**
 * A local smoke check of the command that a cloud check with `--flow` sends. `bun test` never starts it. Run it by hand:
 *
 *   bun host/acceptance/cloud-flow.ts NODE BUN SMTHRS_PACKAGE_JSON TIMEOUT_DIRECTORY
 *
 * - NODE and BUN are the executables of Node 26.15.1 and Bun 1.4.5.
 * - SMTHRS_PACKAGE_JSON is the package.json of an installed smthrs 1.0.0-rc.31. The flow itself refuses any other
 *   version of @smthrs/cli, @smthrs/flows and @smthrs/platform-node.
 * - TIMEOUT_DIRECTORY holds GNU `timeout`. It comes first in the PATH of the command.
 *
 * It runs the real command with tiny tests of its own. Only the fixed paths of the sandbox image are replaced.
 * It uses no account and no sandbox, and it writes only to new folders in /tmp. A pass says nothing about the
 * hosted service.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { basename, join, normalize } from "node:path"
import { prepare } from "../src/cloud-exec.ts"

interface Tools {
  readonly node: string
  readonly bun: string
  readonly manifest: string
  readonly directory: string
}

interface Case {
  readonly name: string
  /** The exit code of the test. */
  readonly code: 0 | 1
  /** Shell text that damages the store between the two processes. The command must then give no result. */
  readonly damage?: string
}

const USAGE = "Usage: bun host/acceptance/cloud-flow.ts NODE BUN SMTHRS_PACKAGE_JSON TIMEOUT_DIRECTORY"
/** These characters need no quotes in the shell and cannot end a quote. */
const PLAIN_PATH = /^(?:\/[A-Za-z0-9_@+.-]+)+$/
const CLEAN_ENV = { PATH: "/usr/bin:/bin" }
/** Longer than both limits of the flow together with their kill delays. */
const COMMAND_MS = 90_000

const SANDBOX = "sb-local000"
const FLOW_RUN = "5e".repeat(32)
const TEST_PATH = "scripts/cloud-flow.test.mjs"
/** The start of the shell line for the second process. */
const REPLAY = "\nreplay=$("
const STORE = '"$root/engine/state/engine.db"'
/** Exactly one start of the test file, then at most one damaged store. */
const RECORD = /^(\/.+\/studio-check\.\w{10})\/work\/scripts\n(damaged\n)?$/

const CASES: readonly Case[] = [
  { name: "a passing test runs once and is replayed as 0", code: 0 },
  { name: "a failing test runs once and is replayed as 1", code: 1 },
  { name: "a removed store gives no result", code: 0, damage: `rm -r -- ${STORE}*` },
  { name: "an empty store gives no result", code: 0, damage: `rm -r -- ${STORE}* && : >${STORE}` },
]

function main(args: readonly string[]): void {
  const tools = readTools(args)
  const folder = mkdtempSync("/tmp/studio-cloud-flow.")
  try {
    CASES.forEach((item, index) => {
      check(item, tools, join(folder, `record-${index}`))
      console.log(`ok: ${item.name}`)
    })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
  console.log("Passed on this computer only. Nothing was sent to Smithers Cloud.")
}

/** Runs one case. The test file adds a line to `record`, which is outside the folder that the command deletes. */
function check({ name, code, damage }: Case, tools: Tools, record: string): void {
  const source = [
    'import { appendFileSync } from "node:fs"',
    'import { expect, test } from "bun:test"',
    `appendFileSync(${JSON.stringify(record)}, import.meta.dir + "\\n")`,
    `test("ends with ${code}", () => expect(${code}).toBe(0))`,
    "",
  ].join("\n")
  let command = localize(prepare(SANDBOX, [{ path: TEST_PATH, content: Buffer.from(source) }], FLOW_RUN), tools)
  if (damage !== undefined) {
    // If the damage fails, the line is not recorded and the replay still works, so the case fails below.
    command = swap(command, REPLAY, `\n${damage} && echo damaged >>"${record}"${REPLAY}`)
  }

  const { status, stdout } = run("/bin/bash", ["--noprofile", "--norc", "-c", command], COMMAND_MS)
  // Written out here on purpose, so a change to the marker or to the exit code is noticed.
  const expected =
    damage === undefined
      ? { status: code, stdout: `studio-cloud-check ${SANDBOX} exited ${code}\n` }
      : { status: 1, stdout: "" }
  if (status !== expected.status || stdout !== expected.stdout) {
    throw new Error(`Failed: ${name}. The status was ${status} or the output was not exact.`)
  }

  const [, root, damaged] = RECORD.exec(existsSync(record) ? readFileSync(record, "utf8") : "") ?? []
  if (root === undefined || (damaged === undefined) !== (damage === undefined)) {
    throw new Error(`Failed: ${name}. The test did not start exactly once, or the store was not damaged as planned.`)
  }
  if (existsSync(root)) throw new Error(`Failed: ${name}. The command did not delete its folder.`)
}

/** Replaces the fixed paths of the sandbox image with the local ones. */
function localize(command: string, { node, bun, manifest, directory }: Tools): string {
  let local = swap(command, "/usr/local/bin/node", node)
  local = swap(local, "/usr/local/bin/bun", bun)
  local = swap(local, "/usr/local/lib/node_modules/smthrs/package.json", manifest)
  return swap(local, "/usr/local/bin:/usr/bin:/bin", `${directory}:/usr/bin:/bin`)
}

/** Replaces plain text. It refuses a command without that text, because this check would then be out of date. */
function swap(command: string, from: string, to: string): string {
  if (!command.includes(from)) throw new Error("The cloud command changed. Update this check.")
  return command.replaceAll(from, () => to)
}

function readTools(args: readonly string[]): Tools {
  if (args.length !== 4) throw new Error(USAGE)
  const node = plainPath("NODE", args[0])
  const bun = plainPath("BUN", args[1])
  const manifest = plainPath("SMTHRS_PACKAGE_JSON", args[2])
  const directory = plainPath("TIMEOUT_DIRECTORY", args[3])
  if (basename(node) !== "node" || version(node) !== "v26.15.1") throw new Error("NODE must be node 26.15.1.")
  if (basename(bun) !== "bun" || version(bun) !== "1.4.5") throw new Error("BUN must be bun 1.4.5.")
  if (basename(manifest) !== "package.json" || packageId(manifest) !== "smthrs@1.0.0-rc.31") {
    throw new Error("SMTHRS_PACKAGE_JSON must be the package.json of smthrs 1.0.0-rc.31.")
  }
  if (!version(join(directory, "timeout")).startsWith("timeout (GNU coreutils) ")) {
    throw new Error("TIMEOUT_DIRECTORY must hold GNU timeout.")
  }
  return { node, bun, manifest, directory }
}

function plainPath(name: string, path: string | undefined): string {
  if (path === undefined || !PLAIN_PATH.test(path) || normalize(path) !== path) {
    throw new Error(`${name} must be an absolute path with only simple characters.\n${USAGE}`)
  }
  return path
}

function version(path: string): string {
  const { status, stdout } = run(path, ["--version"], 10_000)
  return status === 0 ? stdout.trim() : ""
}

function packageId(path: string): string {
  try {
    const { name, version } = JSON.parse(readFileSync(path, "utf8")) as { name?: unknown; version?: unknown }
    return `${String(name)}@${String(version)}`
  } catch {
    // The error can hold text of the file, so it goes no further.
    return ""
  }
}

/** Passes on no settings of this process. */
function run(file: string, args: readonly string[], limit: number) {
  return spawnSync(file, [...args], {
    cwd: "/",
    env: CLEAN_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: limit,
  })
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : "The local check failed.")
  process.exitCode = 1
}
