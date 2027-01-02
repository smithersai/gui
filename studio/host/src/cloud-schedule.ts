/**
 * Asks the user's own sandbox which queued jobs can start next.
 *
 * `scheduleCommand` builds one command for one round. In the sandbox, a Node process opens a private Smithers store
 * and runs one flow with one action. The action picks the jobs, and the command prints their places in the queue.
 *
 * How a round works
 * - The sandbox gets only numbers, the nonce, its own id and the fixed program below. Tasks stay anonymous.
 * - A round only decides. The local outbox keeps the queue, and DelegateV1 records each job that then starts.
 * - The store is deleted with the folder of the command, so a lost reply needs a new round with a new nonce.
 * - Any process of the sandbox user could change the answer. The host checks it and its own grants before a job starts.
 * - Every failure ends the shell before its only line of output.
 */

/**
 * One question to the scheduler. `busy` holds the active jobs of each task, and each entry of `queue` is the place of
 * its task in `busy`. The queue keeps the order in which the jobs were added.
 */
export type Round = { readonly slots: number; readonly busy: readonly number[]; readonly queue: readonly number[] }

/** Answers with the places in `queue` of the jobs to start, in order, or with null when there is no clear answer. */
export type Schedule = (round: Round, signal: AbortSignal) => Promise<readonly number[] | null>

/** A change to the flow, its action or its payload needs a new version. */
const FLOW = "studio/ScheduleV1"
/** The release that the official sandbox image installs. Any other version is refused. */
const ENGINE = "1.0.0-rc.31"
const SENTINEL = "studio-cloud-schedule"
const SANDBOX = /^sb-[0-9a-z]{8}$/
const NONCE = /^[0-9a-f]{64}$/
/** Active jobs and free slots together never exceed this, and neither does the number of tasks. */
const MOST_JOBS = 32
const LONGEST_QUEUE = 1024
const INVALID = "The cloud round is not valid."
const REMOTE_PATH = "/usr/local/bin:/usr/bin:/bin"
const REMOTE_NODE = "/usr/local/bin/node"
const REMOTE_PACKAGE = "/usr/local/lib/node_modules/smthrs/package.json"
/** With the 3 second kill delay this stays well below the 75 seconds that the service is asked to wait. */
const LIMIT = "45s"

/**
 * The CommonJS program of the round. Its arguments are the nonce, the path of the installed package, the private
 * folder, the free slots, the active jobs of each task and the queue. Both lists are joined with commas.
 */
const PROGRAM = String.raw`"use strict"
// Stdout carries only the final line. Logs of the engine go to stderr, which the shell drops.
const { Console } = require("node:console")
globalThis.console = new Console(process.stderr, process.stderr)

const { realpathSync, writeSync } = require("node:fs")
const { createRequire } = require("node:module")
const { join } = require("node:path")

const [nonce, manifest, base, ...numbers] = process.argv.slice(2)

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

// Each pick takes a job of the task with the fewest active jobs and then counts that job as active.
// This is pure and never throws for a checked round, so the engine has no failure to retry.
function choose({ slots, busy, queue }) {
  const active = [...busy]
  const waiting = queue.map((task, place) => ({ task, place }))
  const order = []
  while (order.length < slots && waiting.length > 0) {
    let next = 0
    for (let at = 1; at < waiting.length; at += 1) {
      // Only a lower count wins, so a tie keeps the order of the queue.
      if (active[waiting[at].task] < active[waiting[next].task]) next = at
    }
    const [picked] = waiting.splice(next, 1)
    active[picked.task] += 1
    order.push(picked.place)
  }
  return order
}

async function main() {
  if (numbers.length !== 3) throw new Error("The round is not complete.")
  const [[slots], busy, queue] = numbers.map((text) => text.split(",").map(Number))
  const root = realpathSync(base)
  const filename = join(root, "state", "engine.db")
  const workspaceRoot = join(root, "workspace")

  const { flows, platform, effect } = load()
  const { Action, Flow, Interpreter } = flows
  const { NodeRuntime } = platform
  const { Effect, Layer, ManagedRuntime, Schema } = effect

  const places = Schema.Array(Schema.Number)
  const payload = { slots: Schema.Number, busy: places, queue: places }
  const ChooseJobsV1 = Action.make("studio/ChooseJobsV1", { payload, success: places })
  const ScheduleV1 = Flow.make("${FLOW}", {
    payload,
    success: places,
    body: (input) => ChooseJobsV1.call(input),
  })
  const register = Interpreter.layer(ScheduleV1).pipe(
    Layer.provideMerge(ChooseJobsV1.toLayer((input) => Effect.sync(() => choose(input)))),
    Layer.provideMerge(Action.layerImplementations),
  )
  const runtime = ManagedRuntime.make(
    NodeRuntime.layerHost({ filename, workspaceRoot, owner: { hostId: "studio-cloud" } }, register),
  )
  let order
  try {
    order = await runtime.runPromise(
      Effect.scoped(ScheduleV1.execute({ slots, busy, queue }, { executionId: nonce })),
    )
  } finally {
    await runtime.dispose()
  }
  if (order.length !== Math.min(slots, queue.length)) throw new Error("The flow did not fill the free slots.")
  return order
}

// An early end without an answer must not look like success.
process.exitCode = 1
main()
  .then((order) => {
    writeSync(1, order.join(",") + "\n")
    process.exit(0)
  })
  .catch(() => process.exit(1))
`

/** Returns the value when it is a plain whole number in the range. Minus zero is refused too. */
function whole(value: unknown, least: number, most: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || Object.is(value, -0)) throw new Error(INVALID)
  if (value < least || value > most) throw new Error(INVALID)
  return value
}

/** Copies a list after checking each place. A hole reads as undefined and is refused. */
function wholes(values: unknown, longest: number, most: number): number[] {
  if (!Array.isArray(values)) throw new Error(INVALID)
  const length = whole(values.length, 1, longest)
  const copy: number[] = []
  for (let place = 0; place < length; place += 1) copy.push(whole(values[place], 0, most))
  return copy
}

/** Checks the round and returns its three arguments. They are built only from the checked copies. */
function roundArguments(round: Round): string[] {
  const slots = whole(round.slots, 1, MOST_JOBS)
  const busy = wholes(round.busy, MOST_JOBS, MOST_JOBS - slots)
  if (busy.reduce((sum, count) => sum + count, 0) > MOST_JOBS - slots) throw new Error(INVALID)
  const queue = wholes(round.queue, LONGEST_QUEUE, busy.length - 1)
  // One round can start at most `slots` jobs of a task, so the host never sends more of them.
  const complete = busy.every((_, task) => {
    const entries = queue.filter((item) => item === task).length
    return entries >= 1 && entries <= slots
  })
  if (!complete) throw new Error(INVALID)
  return [String(slots), busy.join(","), queue.join(",")]
}

/**
 * Builds the exact command for one round in one sandbox. The nonce must be fresh, so an old reply never fits.
 * On success the command prints one line with the sandbox, the nonce and the chosen places in the queue.
 */
export function scheduleCommand(sandbox: string, nonce: string, round: Round): string {
  if (!SANDBOX.test(sandbox)) throw new Error("The sandbox id is not valid.")
  if (!NONCE.test(nonce)) throw new Error("The cloud nonce is not valid.")
  const values = [nonce, REMOTE_PACKAGE, '"$root"', ...roundArguments(round)]

  // Only base64, the sandbox id, the nonce, digits and commas are inserted, so no value can end a quote.
  const script = [
    "exec 2>/dev/null",
    "set -euo pipefail",
    "umask 077",
    `[ -x ${REMOTE_NODE} ]`,
    // Each round has a new private folder, so it never meets the store or the files of another command.
    "root=$(mktemp -d /tmp/studio-schedule.XXXXXX)",
    // Only the new path from mktemp is ever removed, and only once, because the first call also ends the trap.
    'cleanup() { trap - EXIT; cd /; rm -rf -- "$root"; }',
    "trap cleanup EXIT",
    // A signal to stop ends the shell with a failure before the marker, and that exit still runs the cleanup.
    'trap "exit 1" HUP INT TERM',
    'mkdir "$root/state" "$root/workspace" "$root/temp"',
    'cd "$root"',
    // Node reads the program from stdin. The engine puts its native helper into the temporary folder.
    `order=$(printf %s "${Buffer.from(PROGRAM).toString("base64")}" | base64 -d | ` +
      `env -i PATH=${REMOTE_PATH} HOME="$root/temp" TMPDIR="$root/temp" ` +
      `timeout --kill-after=3s ${LIMIT} ${REMOTE_NODE} - ${values.join(" ")})`,
    // An empty answer, a second line or any other text stops here.
    'case "$order" in ""|*[!0-9,]*) exit 1 ;; esac',
    // A folder that cannot be removed is a failure too, so this comes before the marker.
    "cleanup",
    `echo "${SENTINEL} ${sandbox} ${nonce} $order"`,
  ].join("\n")
  // The whole script is one single-quoted argument.
  if (script.includes("'")) throw new Error("The cloud command cannot be quoted.")
  return `/usr/bin/env -i PATH=${REMOTE_PATH} /bin/bash --noprofile --norc -c '${script}'`
}
