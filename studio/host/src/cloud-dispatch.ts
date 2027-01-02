/**
 * The optional durable record of one local job in the user's own sandbox.
 *
 * `dispatchCommand` builds two commands for the same sandbox. The first starts one Smithers flow that parks at its
 * only step, which waits for a receipt. The host then does the approved job once. The second command opens the same
 * store in a new process, gives the parked run the receipt and confirms that the run ended with exactly that receipt.
 *
 * What this shows, and what it does not
 * - The job runs on the local host. The sandbox gets only its kind, the run, the receipt and the fixed program below.
 * - A run can begin only once, because its folder is created exclusively. A failed begin keeps the folder.
 * - Only begin starts a run. A finish is refused when the engine does not find the run in the store.
 * - The first receipt wins. The same receipt can be confirmed again, and any other receipt or kind is refused.
 * - The store stays until the user removes the folder or the sandbox.
 * - The engine copies a large native helper into its temporary folder. Each command has its own temporary folder and
 *   removes it once at the end, also after a failure. It stays in the folder of the run only when the shell is killed
 *   or the removal fails.
 * - The receipt proves nothing alone, because any process of the sandbox user can write to the store.
 * - Every failure ends the shell before its final marker.
 */

/** The kinds of local job that can be recorded. */
export type Kind = "attempt" | "review" | "check"

/** A change to the flow, its wait or its payload needs a new version. */
const FLOW = "studio/DelegateV1"
/** The release that the official sandbox image installs. Any other version is refused. */
const ENGINE = "1.0.0-rc.31"
const SENTINEL = "studio-cloud-dispatch"
const PARKED = "parked"
const KINDS: readonly string[] = ["attempt", "review", "check"]
const SANDBOX = /^sb-[0-9a-z]{8}$/
const DIGEST = /^[0-9a-f]{64}$/
const REMOTE_PATH = "/usr/local/bin:/usr/bin:/bin"
const REMOTE_NODE = "/usr/local/bin/node"
const REMOTE_PACKAGE = "/usr/local/lib/node_modules/smthrs/package.json"
/** With the 3 second kill delay this stays well below the 75 seconds that the service is asked to wait. */
const LIMIT = "45s"

/**
 * The CommonJS program for both processes. Its arguments are the stage, the kind, the run, the path of the installed
 * package, the folder of the store and, only for "finish", the receipt.
 */
const PROGRAM = String.raw`"use strict"
// Stdout carries only the final line. Logs of the engine go to stderr, which the shell drops.
const { Console } = require("node:console")
globalThis.console = new Console(process.stderr, process.stderr)

const { lstatSync, readdirSync, realpathSync, writeSync } = require("node:fs")
const { createRequire } = require("node:module")
const { join } = require("node:path")

// A parked or ended run shows at once. Two seconds are enough for one that an earlier finish left half done.
const OPEN_POLLS = 40
const [stage, kind, run, manifest, base, receipt] = process.argv.slice(2)
const finish = stage === "finish"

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
  if (!finish && stage !== "begin") throw new Error("The stage is not valid.")
  if (finish !== (receipt !== undefined)) throw new Error("Only finish takes a receipt.")
  // No link may lead out of the store. This is checked before the first write.
  const folders = [base, join(base, "state"), join(base, "workspace")]
  if (!folders.every((path) => lstatSync(path).isDirectory())) throw new Error("A folder of the store is not real.")
  const root = realpathSync(base)
  const entries = readdirSync(join(root, "state"), { withFileTypes: true })
  if (entries.some((entry) => entry.isSymbolicLink())) throw new Error("A file of the store is a link.")
  const filename = join(root, "state", "engine.db")
  const store = lstatSync(filename, { throwIfNoEntry: false })
  // Begin needs an unused store. Finish needs the store that begin left and never makes one.
  const expected = finish ? store?.isFile() === true && store.size > 0 : store === undefined
  if (!expected) throw new Error("The store is not as expected.")

  const { flows, platform, effect } = load()
  const { Action, DurableDeferred, Flow, Interpreter, WaitFor } = flows
  const { NodeRuntime } = platform
  const { Effect, Layer, ManagedRuntime, Option, Schema } = effect

  const DelegateV1 = Flow.make("${FLOW}", {
    payload: { run: Schema.String, kind: Schema.String },
    success: Schema.Json,
    error: WaitFor.WaitForRequestInvalid,
    body: (input) => WaitFor.action.call({ name: input.kind }),
  })
  const gate = WaitFor.deferred(kind)
  const token = DurableDeferred.tokenFromExecutionId(gate, { flow: DelegateV1, executionId: run })

  // True when the run waits for its receipt, false when it has ended. Only a clear answer of the engine counts.
  // Begin may wait until the shell ends it. Finish stops early and never goes on to start a missing run.
  const isParked = Effect.gen(function* () {
    for (let polls = 1; ; polls += 1) {
      const state = Option.getOrUndefined(yield* DelegateV1.poll(run))
      if (state?._tag === "Suspended") return true
      if (state?._tag === "Complete") return false
      if (state !== undefined) throw new Error("The run left its only step.")
      if (finish && polls > OPEN_POLLS) throw new Error("The store does not hold the run.")
      yield* Effect.sleep("50 millis")
    }
  })
  const begin = Effect.gen(function* () {
    yield* DelegateV1.execute({ run, kind }, { executionId: run, discard: true })
    if (!(yield* isParked)) throw new Error("The run ended without a receipt.")
    return "${PARKED}"
  })
  const complete = Effect.gen(function* () {
    if (yield* isParked) yield* DurableDeferred.succeed(gate, { token, value: receipt })
    // The run is known here, so this only waits for its stored result. Another kind is another payload.
    return yield* DelegateV1.execute({ run, kind }, { executionId: run })
  })

  const register = Interpreter.layer(DelegateV1).pipe(
    Layer.provideMerge(WaitFor.layer),
    Layer.provideMerge(Action.layerImplementations),
  )
  const workspaceRoot = join(root, "workspace")
  const runtime = ManagedRuntime.make(
    NodeRuntime.layerHost({ filename, workspaceRoot, owner: { hostId: "studio-cloud" } }, register),
  )
  let answer
  try {
    answer = await runtime.runPromise(Effect.scoped(finish ? complete : begin))
  } finally {
    await runtime.dispose()
  }
  // The first receipt wins, so a different one is found here.
  if (answer !== (finish ? receipt : "${PARKED}")) throw new Error("The run holds a different receipt.")
  return answer
}

// An early end without an answer must not look like success.
process.exitCode = 1
main()
  .then((answer) => {
    writeSync(1, ["${SENTINEL}", stage, kind, run, answer].join(" ") + "\n")
    process.exit(0)
  })
  .catch(() => process.exit(1))
`

/**
 * Builds the exact command for one sandbox. Without a receipt it begins the run, and with a receipt it finishes it.
 * The command prints the marker that `execute` in `cloud-exec.ts` expects, and only after the engine confirmed.
 */
export function dispatchCommand(sandbox: string, kind: Kind, run: string, receipt?: string): string {
  if (!SANDBOX.test(sandbox)) throw new Error("The sandbox id is not valid.")
  if (!KINDS.includes(kind)) throw new Error("The kind of cloud job is not valid.")
  if (!DIGEST.test(run)) throw new Error("The cloud run is not valid.")
  if (receipt !== undefined && !DIGEST.test(receipt)) throw new Error("The cloud receipt is not valid.")

  const stage = receipt === undefined ? "begin" : "finish"
  const store =
    receipt === undefined
      ? [
          // This stays a separate command, so a repeated begin stops before it can add anything to the folder.
          'mkdir "$root"',
          'mkdir "$store" "$store/state" "$store/workspace"',
        ]
      : ['[ ! -L "$root" ]', '[ ! -L "$store" ]', '[ -s "$store/state/engine.db" ]']
  const values = [stage, kind, run, REMOTE_PACKAGE, '"$store"', ...(receipt === undefined ? [] : [receipt])]

  // Only base64, the sandbox id, the kind and the digests are inserted, so no value can end a quote.
  const script = [
    "exec 2>/dev/null",
    "set -euo pipefail",
    "umask 077",
    `[ -x ${REMOTE_NODE} ]`,
    `root=/tmp/studio-dispatch-${run}`,
    // The kind is part of the path, so a finish with another kind finds no store.
    `store="$root/${kind}"`,
    ...store,
    'cd "$root"',
    // The private folder of the run holds it, so no other user can reach it and no other command shares it.
    'temp=$(mktemp -d "$root/tmp.XXXXXX")',
    // Only the new path from mktemp is ever removed, and only once, because the first call also ends the trap.
    // Bash keeps the status of an earlier failure.
    'cleanup() { trap - EXIT; rm -rf -- "$temp"; }',
    "trap cleanup EXIT",
    // Node reads the program from stdin, so no file in the folder is ever run or replaced.
    `reply=$(printf %s "${Buffer.from(PROGRAM).toString("base64")}" | base64 -d | ` +
      `env -i PATH=${REMOTE_PATH} HOME="$temp" TMPDIR="$temp" ` +
      `timeout --kill-after=3s ${LIMIT} ${REMOTE_NODE} - ${values.join(" ")})`,
    `[ "$reply" = "${SENTINEL} ${stage} ${kind} ${run} ${receipt ?? PARKED}" ]`,
    // A temporary folder that cannot be removed is a failure too, so this comes before the marker.
    "cleanup",
    `echo "studio-cloud-check ${sandbox} exited 0"`,
  ].join("\n")
  // The whole script is one single-quoted argument.
  if (script.includes("'")) throw new Error("The cloud command cannot be quoted.")
  return `/usr/bin/env -i PATH=${REMOTE_PATH} /bin/bash --noprofile --norc -c '${script}'`
}
