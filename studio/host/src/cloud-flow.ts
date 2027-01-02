/**
 * The optional Smithers flow for one cloud check.
 *
 * `flowLines` gives the shell lines that replace the direct test command. In the sandbox, one Node process opens a
 * private Smithers store and runs one flow with one action, and that action runs the tests. A second Node process
 * then opens the same store. It is given no test command and must get the same exit code without entering the action.
 *
 * What this shows, and what it does not
 * - The tests start at most once in each command, because an exclusive file is created before they start.
 * - The store is deleted with the folder of the command, so a result can be replayed only inside that command.
 *   Sending the command again runs the tests again. The local outbox must still send it only once.
 * - The tests run as the same user as the engine. This is no protection against a test that attacks the engine.
 * - A failed setup, a wrong version, a timeout, a signal or a different replay ends the shell before its final marker.
 */
// Read only inside `flowLines`, because `cloud-exec.ts` also imports this module.
import { TEST_ARGUMENTS, TEST_TIMEOUT } from "./cloud-exec.ts"

/** A change to the flow, its action or its payload needs a new version. */
export const CLOUD_FLOW = "studio/CloudTestV1"

/** The release that the official sandbox image installs. Any other version is refused. */
const ENGINE = "1.0.0-rc.31"
const SENTINEL = "studio-cloud-flow"
const RUN = /^[0-9a-f]{64}$/
const TEST_PATH = /^\.\/[A-Za-z0-9_./-]+$/
const REMOTE_PATH = "/usr/local/bin:/usr/bin:/bin"
const REMOTE_BUN = "/usr/local/bin/bun"
const REMOTE_NODE = "/usr/local/bin/node"
const REMOTE_PACKAGE = "/usr/local/lib/node_modules/smthrs/package.json"
/** The tests take at most 50 seconds with their kill delay, so 4 seconds stay for the engine around them. */
const FRESH_LIMIT = "54s"
/**
 * With the 3 second kill delay of each process, both take at most 69 seconds. That leaves 6 of the 75 seconds that
 * the service is asked to wait for the setup and the cleanup. This is best effort, because it may ignore that time.
 */
const REPLAY_LIMIT = "9s"

/**
 * The CommonJS program for both processes. Its arguments are the mode, the run, the path of the installed package,
 * the root folder and, only for "fresh", the test command. All paths of the sandbox come from the shell lines.
 */
const PROGRAM = String.raw`"use strict"
// Stdout carries only the final line. Logs of the engine go to stderr, which the shell drops.
const { Console } = require("node:console")
globalThis.console = new Console(process.stderr, process.stderr)

const { spawn } = require("node:child_process")
const { once } = require("node:events")
const { closeSync, existsSync, openSync, realpathSync, writeSync } = require("node:fs")
const { createRequire } = require("node:module")
const { join } = require("node:path")

const UNKNOWN = "unknown"
// timeout and the shell use 124 and above for their own failures and for signals.
const CODE = /^(?:0|[1-9][0-9]?|1[01][0-9]|12[0-3])$/
const [mode, run, manifest, base, ...command] = process.argv.slice(2)
const fresh = mode === "fresh"

// Uses only the packages that are already installed in the image.
function load() {
  const top = createRequire(manifest)
  const cli = createRequire(top.resolve("@smthrs/cli/package.json"))
  const packages = [
    top("./package.json"),
    cli("./package.json"),
    cli("@smthrs/flows/package.json"),
    cli("@smthrs/platform-node/package.json"),
  ]
  if (!packages.every(({ version }) => version === "${ENGINE}")) throw new Error("The engine version is wrong.")
  return { flows: cli("@smthrs/flows"), platform: cli("@smthrs/platform-node"), effect: cli("effect") }
}

async function main() {
  if (!fresh && mode !== "replay") throw new Error("The mode is not valid.")
  if (fresh !== (command.length > 0)) throw new Error("Only the fresh process takes a test command.")
  const root = realpathSync(base)
  const filename = join(root, "engine", "state", "engine.db")
  const workspaceRoot = join(root, "engine", "workspace")
  const entered = join(root, "engine", "entered")
  // The fresh process needs an unused store. The replay needs the store and the entry that it left.
  if (existsSync(filename) === fresh || existsSync(entered) === fresh) throw new Error("The store is not as expected.")

  const { flows, platform, effect } = load()
  const { Action, Flow, Interpreter } = flows
  const { NodeRuntime } = platform
  const { Effect, Layer, ManagedRuntime, Schema } = effect

  let entries = 0
  // Never rejects, so the engine stores one final answer and has no failure to retry.
  const enter = async (id, interrupted) => {
    entries += 1
    let child
    let stopped = false
    const stop = () => {
      stopped = true
      child?.kill("SIGTERM")
    }
    try {
      if (!fresh || id !== run || interrupted.aborted) return UNKNOWN
      // Only one entry can create this file, so a repeated entry cannot start the tests again.
      closeSync(openSync(entered, "wx", 0o600))
      process.once("SIGTERM", stop)
      interrupted.addEventListener("abort", stop, { once: true })
      child = spawn(command[0], command.slice(1), { cwd: join(root, "work"), stdio: "ignore" })
      const [code, signal] = await once(child, "exit")
      return !stopped && signal === null && CODE.test(String(code)) ? String(code) : UNKNOWN
    } catch {
      return UNKNOWN
    } finally {
      process.off("SIGTERM", stop)
      interrupted.removeEventListener("abort", stop)
    }
  }

  const payload = { run: Schema.String }
  const RunTestsV1 = Action.make("studio/CloudRunTestsV1", { payload, success: Schema.String })
  const CloudTestV1 = Flow.make("${CLOUD_FLOW}", {
    payload,
    success: Schema.String,
    body: (input) => RunTestsV1.call(input),
  })
  const register = Interpreter.layer(CloudTestV1).pipe(
    Layer.provideMerge(
      RunTestsV1.toLayer((input) => Effect.promise((interrupted) => enter(input.run, interrupted))),
    ),
    Layer.provideMerge(Action.layerImplementations),
  )
  const runtime = ManagedRuntime.make(
    NodeRuntime.layerHost({ filename, workspaceRoot, owner: { hostId: "studio-cloud" } }, register),
  )
  let answer
  try {
    answer = await runtime.runPromise(Effect.scoped(CloudTestV1.execute({ run }, { executionId: run })))
  } finally {
    await runtime.dispose()
  }
  if (entries !== (fresh ? 1 : 0)) throw new Error("The action was not entered as expected.")
  if (!CODE.test(answer)) throw new Error("The tests have no known exit code.")
  return answer
}

// An early end without an answer must not look like success.
process.exitCode = 1
main()
  .then((code) => {
    writeSync(1, ["${SENTINEL}", mode, run, "exited", code].join(" ") + "\n")
    process.exit(0)
  })
  .catch(() => process.exit(1))
`

/**
 * Builds the lines that run the tests inside a flow and then set `code`. They expect `$root` with `home`, `tmp` and
 * the files in `work`, and a shell that stops at the first failure and cleans up when it exits.
 * The lines hold no single quote, because the caller puts the whole script inside single quotes.
 */
export function flowLines(tests: readonly string[], run: string): string[] {
  if (!RUN.test(run)) throw new Error("The cloud flow run is not valid.")
  if (tests.length === 0 || !tests.every((path) => TEST_PATH.test(path))) {
    throw new Error("A test path is not allowed in the cloud flow.")
  }
  const engine = (mode: string, limit: string): string =>
    `env -i PATH=${REMOTE_PATH} HOME="$root/engine" TMPDIR="$root/engine" ` +
    `timeout --kill-after=3s ${limit} ${REMOTE_NODE} "$root/engine/flow.cjs" ${mode} ${run} ${REMOTE_PACKAGE} "$root"`
  // The same command as in the direct check. The action starts it in `work` without input or output.
  const test =
    `env -i PATH=${REMOTE_PATH} HOME="$root/home" TMPDIR="$root/tmp" ` +
    `timeout --kill-after=5s ${TEST_TIMEOUT} ${REMOTE_BUN} ${TEST_ARGUMENTS} ` +
    tests.map((path) => `"${path}"`).join(" ")
  const report = (mode: string): string => `${SENTINEL} ${mode} ${run} exited $code`

  return [
    `[ -x ${REMOTE_NODE} ]`,
    'mkdir "$root/engine" "$root/engine/state" "$root/engine/workspace"',
    `printf %s "${Buffer.from(PROGRAM).toString("base64")}" | base64 -d >"$root/engine/flow.cjs"`,
    'cd "$root/engine"',
    // Node must exit with 0 both times, also when the tests fail. Any other exit stops the shell here.
    `fresh=$(${engine("fresh", FRESH_LIMIT)} ${test} </dev/null)`,
    `replay=$(${engine("replay", REPLAY_LIMIT)} </dev/null)`,
    'code="${fresh##* }"',
    'case "$code" in 0|[1-9]|[1-9][0-9]|1[01][0-9]|12[0-3]) ;; *) exit 1 ;; esac',
    `[ "$fresh" = "${report("fresh")}" ]`,
    `[ "$replay" = "${report("replay")}" ]`,
  ]
}
