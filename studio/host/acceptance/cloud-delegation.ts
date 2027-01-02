/**
 * A local smoke check of the real sandbox commands. One chooses the next jobs, and two record a delegated job.
 * `bun test` never starts it. Run it by hand:
 *
 *   bun host/acceptance/cloud-delegation.ts NODE SMTHRS_PACKAGE_JSON TOOLS_DIRECTORY
 *
 * - NODE is the executable of Node 26.15.1.
 * - SMTHRS_PACKAGE_JSON is the package.json of an installed smthrs 1.0.0-rc.31. The program itself refuses any other
 *   version of the packages that it loads.
 * - TOOLS_DIRECTORY holds GNU `timeout`. It comes first in the PATH of each command.
 *
 * Every step runs the real command in new processes, so begin and finish share only the store on disk. Only the fixed
 * paths of the sandbox image are replaced. A finish that must be refused carries another receipt than the last one,
 * so a refusal that records anything makes the last one fail.
 *
 * After every command the folder of the run may hold only the store. The engine copies a large native helper into its
 * temporary folder, so a command that leaves that folder or the helper behind fails here.
 *
 * The rounds of the scheduler run first. Each one makes its private folder inside a new folder of this check, and
 * nothing may be left there after the round, even when it fails after its engine ran.
 *
 * It uses no account and no sandbox. It writes only to new folders in /tmp and removes them at the end. A pass says
 * nothing about the hosted service.
 */
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, join, normalize } from "node:path"
import { dispatchCommand, type Kind } from "../src/cloud-dispatch.ts"
import { type Round, scheduleCommand } from "../src/cloud-schedule.ts"

interface Tools {
  readonly node: string
  readonly manifest: string
  readonly directory: string
}

interface Job {
  /** The folder that the command makes in /tmp. */
  readonly root: string
  readonly store: string
  readonly state: string
  readonly workspace: string
  readonly database: string
  /** Sends one command that must pass. Without a receipt it is a begin, and with one it is a finish. */
  readonly accept: (receipt?: string) => void
  /** Sends one command that must fail without output. It can name another kind than the one of the job. */
  readonly refuse: (receipt?: string, kind?: Kind) => void
  /** Sends a begin whose engine parks the run but then reports a failure. It must fail without output. */
  readonly breakBegin: () => void
}

/** Makes a job with a new run. */
type Create = (kind: Kind) => Job

interface Check {
  readonly name: string
  /** Nothing exists at `aside` before and after the steps. It is outside the folders of the jobs. */
  readonly steps: (create: Create, aside: string) => void
}

interface Choice {
  readonly name: string
  readonly round: Round
  /** The places that must start, in order. Without them the engine runs the round, and then the command must fail. */
  readonly order?: readonly number[]
}

const USAGE = "Run bun host/acceptance/cloud-delegation.ts NODE SMTHRS_PACKAGE_JSON TOOLS_DIRECTORY"
/** These characters need no quotes in the shell and cannot end a quote. */
const PLAIN_PATH = /^(?:\/[A-Za-z0-9_@+.-]+)+$/
const CLEAN_ENV = { PATH: "/usr/bin:/bin" }
/** Longer than the limit of one command together with its kill delay. */
const COMMAND_MS = 60_000

const SANDBOX = "sb-local000"
const RECEIPT = "a1".repeat(32)
const OTHER = "b2".repeat(32)
const KINDS: readonly Kind[] = ["attempt", "review", "check"]

/** The orders follow from the rule by hand, so a mistake in the program cannot hide here. */
const CHOICES: readonly Choice[] = [
  {
    name: "the task with fewer active jobs goes first",
    round: { slots: 2, busy: [1, 0], queue: [0, 1, 1] },
    order: [1, 0],
  },
  {
    name: "one task can fill every free slot while another has more active jobs",
    round: { slots: 3, busy: [5, 0], queue: [0, 1, 1, 1] },
    order: [1, 2, 3],
  },
  {
    name: "equal tasks keep the order of the queue",
    round: { slots: 3, busy: [2, 2, 2], queue: [2, 2, 0, 1] },
    order: [0, 2, 3],
  },
  {
    name: "active jobs and new picks both count toward the share of a task",
    round: { slots: 4, busy: [3, 1, 0], queue: [0, 0, 1, 1, 1, 2, 2] },
    order: [5, 2, 6, 3],
  },
  {
    name: "a queue shorter than the free slots starts in full",
    round: { slots: 8, busy: [0, 0], queue: [1, 1, 0] },
    order: [0, 2, 1],
  },
  {
    name: "the largest round starts one job of each of its 32 tasks",
    round: {
      slots: 32,
      busy: Array.from({ length: 32 }, () => 0),
      queue: Array.from({ length: 1024 }, (_, place) => Math.floor(place / 32)),
    },
    order: Array.from({ length: 32 }, (_, task) => task * 32),
  },
  {
    name: "a round that fails after its engine ran prints and leaves nothing",
    round: { slots: 1, busy: [0], queue: [0] },
  },
]

const CHECKS: readonly Check[] = [
  ...KINDS.map(
    (kind): Check => ({
      name: `a job of kind ${kind} keeps its first receipt`,
      steps(create) {
        const job = create(kind)
        job.accept()
        job.accept(RECEIPT)
        job.accept(RECEIPT)
        job.refuse(OTHER)
        job.accept(RECEIPT)
      },
    }),
  ),
  {
    name: "a finish without a begin is refused and makes nothing",
    steps(create) {
      const job = create("attempt")
      job.refuse(OTHER)
      ensure(!existsSync(job.root), "The refused finish left a folder.")
      job.accept()
      job.accept(RECEIPT)
    },
  },
  {
    name: "a repeated begin and another kind are refused",
    steps(create) {
      const job = create("attempt")
      job.accept()
      job.refuse()
      job.refuse(undefined, "check")
      job.refuse(OTHER, "check")
      job.accept(RECEIPT)
      job.refuse()
    },
  },
  {
    name: "a begin that fails after its engine ran leaves only the store",
    steps(create) {
      const job = create("attempt")
      job.breakBegin()
      // This passes only if the engine did park the run and the cleanup did not touch the store.
      job.accept(RECEIPT)
    },
  },
  {
    name: "only the user can open the store",
    steps(create) {
      const job = create("review")
      job.accept()
      for (const path of [job.root, job.store, job.state, job.workspace, job.database]) {
        ensure((lstatSync(path).mode & 0o077) === 0, `Other users can open ${path}.`)
      }
    },
  },
  {
    name: "a link in place of any part of the store is refused",
    steps(create, aside) {
      const job = create("check")
      job.accept()
      for (const path of [job.root, job.store, job.state, job.workspace, job.database]) {
        renameSync(path, aside)
        symlinkSync(aside, path)
        job.refuse(OTHER)
        unlinkSync(path)
        renameSync(aside, path)
      }
      // The database could write to this file, so a link here is refused too.
      const journal = `${job.database}-journal`
      symlinkSync(aside, journal)
      job.refuse(OTHER)
      ensure(!existsSync(aside), "The refused finish wrote through a link.")
      unlinkSync(journal)
      job.accept(RECEIPT)
    },
  },
  {
    name: "a removed, empty or cut store is refused",
    steps(create, aside) {
      const job = create("attempt")
      job.accept()
      const whole = readFileSync(job.database)
      for (const size of [undefined, 0, 512, Math.floor(whole.length / 2)]) {
        renameSync(job.state, aside)
        if (size !== undefined) {
          mkdirSync(job.state)
          writeFileSync(job.database, whole.subarray(0, size))
        }
        job.refuse(OTHER)
        rmSync(job.state, { recursive: true, force: true })
        renameSync(aside, job.state)
      }
      job.accept(RECEIPT)
    },
  },
  {
    name: "a working store without the run is refused and does not gain the run",
    steps(create, aside) {
      const job = create("attempt")
      const neighbor = create("attempt")
      job.accept()
      neighbor.accept()
      renameSync(job.state, aside)
      cpSync(neighbor.state, job.state, { recursive: true })
      // If the first finish added the run, the second one would pass.
      job.refuse(OTHER)
      job.refuse(OTHER)
      rmSync(job.state, { recursive: true })
      renameSync(aside, job.state)
      job.accept(RECEIPT)
      neighbor.accept(RECEIPT)
    },
  },
]

function main(args: readonly string[]): void {
  const tools = readTools(args)
  const folder = mkdtempSync("/tmp/studio-cloud-delegation.")
  const brokenNode = join(folder, "broken-node")
  const made = [folder]
  const create: Create = (kind) => {
    const job = createJob(tools, brokenNode, kind)
    made.push(job.root)
    return job
  }
  try {
    writeFileSync(brokenNode, brokenProgram(tools.node), { mode: 0o700 })
    const scratch = join(folder, "rounds")
    const failingNode = join(folder, "failing-node")
    mkdirSync(scratch)
    // It fails with the planned status 1 only after the real round passed. Status 2 means that the round failed.
    writeFileSync(failingNode, `#!/bin/sh\n${tools.node} "$@" >/dev/null || exit 2\nexit 1\n`, { mode: 0o700 })
    for (const choice of CHOICES) {
      console.log(`Checking that ${choice.name}`)
      checkChoice(choice.order === undefined ? { ...tools, node: failingNode } : tools, scratch, choice)
    }
    for (const { name, steps } of CHECKS) {
      // Printed first, so an error is always about the last line.
      console.log(`Checking that ${name}`)
      steps(create, join(folder, "aside"))
    }
  } finally {
    for (const path of made) rmSync(path, { recursive: true, force: true })
  }
  console.log("Passed on this computer only. Nothing was sent to Smithers Cloud.")
}

/** Runs one round with a fresh nonce and checks its whole output. Nothing may be left in `scratch` afterwards. */
function checkChoice(tools: Tools, scratch: string, { round, order }: Choice): void {
  const nonce = randomBytes(32).toString("hex")
  const command = swap(scheduleCommand(SANDBOX, nonce, round), "/tmp/studio-schedule.", `${scratch}/studio-schedule.`)
  const { status, stdout } = run("/bin/bash", ["--noprofile", "--norc", "-c", localize(command, tools)], COMMAND_MS)
  // Written out here on purpose, so a change to the marker is noticed.
  const expected = order === undefined
    ? { status: 1, stdout: "" }
    : { status: 0, stdout: `studio-cloud-schedule ${SANDBOX} ${nonce} ${order.join(",")}\n` }
  ensure(
    status === expected.status && stdout === expected.stdout,
    `The round did not end as planned. The status was ${String(status)} and the output was ` +
      `${JSON.stringify(stdout)}. Status 124 means that the time ran out.`,
  )
  const left = readdirSync(scratch)
  ensure(left.length === 0, `The round left ${left.join(" and ")} behind.`)
}

function createJob(tools: Tools, brokenNode: string, kind: Kind): Job {
  const digest = randomBytes(32).toString("hex")
  // Written out here on purpose, so a change to the folders or to the marker is noticed.
  const root = `/tmp/studio-dispatch-${digest}`
  const store = join(root, kind)
  const state = join(store, "state")

  const send = (accepted: boolean, receipt?: string, sentKind: Kind = kind, node = tools.node): void => {
    const command = localize(dispatchCommand(SANDBOX, sentKind, digest, receipt), { ...tools, node })
    const { status, stdout } = run("/bin/bash", ["--noprofile", "--norc", "-c", command], COMMAND_MS)
    const expected = accepted
      ? { status: 0, stdout: `studio-cloud-check ${SANDBOX} exited 0\n` }
      : { status: 1, stdout: "" }
    const stage = receipt === undefined ? "begin" : "finish"
    ensure(
      status === expected.status && stdout === expected.stdout,
      `The ${stage} of kind ${sentKind} was not ${accepted ? "accepted" : "refused"} as planned. ` +
        `The status was ${String(status)} and the output was ${JSON.stringify(stdout)}. ` +
        "Status 124 means that the time ran out.",
    )
    // A refused finish without a begin has no folder at all.
    const left = existsSync(root) ? readdirSync(root).filter((name) => name !== kind) : []
    ensure(left.length === 0, `The ${stage} of kind ${sentKind} left ${left.join(" and ")} beside the store.`)
  }

  return {
    root,
    store,
    state,
    workspace: join(store, "workspace"),
    database: join(state, "engine.db"),
    accept: (receipt) => send(true, receipt),
    refuse: (receipt, sentKind) => send(false, receipt, sentKind),
    breakBegin: () => send(false, undefined, kind, brokenNode),
  }
}

/**
 * A stand-in for node. It first checks that both folders that the engine can use are the private one of the command.
 * It adds two files there, so the check does not depend on the native helper. Status 2 means that one of these steps
 * failed, and `send` reports it. Then it runs the real program, drops the reply and fails with the planned status 1.
 */
function brokenProgram(node: string): string {
  return [
    "#!/bin/sh",
    '[ "$HOME" = "$TMPDIR" ] || exit 2',
    // Argument 6 is the store, and its parent is the private folder of the run.
    'case "$TMPDIR" in "${6%/*}"/tmp.??????) ;; *) exit 2 ;; esac',
    'touch "$HOME/home" "$TMPDIR/temp" || exit 2',
    `${node} "$@" >/dev/null`,
    "exit 1",
    "",
  ].join("\n")
}

function ensure(fact: boolean, message: string): void {
  if (!fact) throw new Error(message)
}

/** Replaces the fixed paths of the sandbox image with the local ones. */
function localize(command: string, { node, manifest, directory }: Tools): string {
  let local = swap(command, "/usr/local/bin/node", node)
  local = swap(local, "/usr/local/lib/node_modules/smthrs/package.json", manifest)
  return swap(local, "/usr/local/bin:/usr/bin:/bin", `${directory}:/usr/bin:/bin`)
}

/** Replaces plain text. It refuses a command without that text, because this check would then be out of date. */
function swap(command: string, from: string, to: string): string {
  if (!command.includes(from)) throw new Error("The cloud command changed. Update this check.")
  return command.replaceAll(from, () => to)
}

function readTools(args: readonly string[]): Tools {
  if (args.length !== 3) throw new Error(USAGE)
  const node = plainPath("NODE", args[0])
  const manifest = plainPath("SMTHRS_PACKAGE_JSON", args[1])
  const directory = plainPath("TOOLS_DIRECTORY", args[2])
  if (basename(node) !== "node" || version(node) !== "v26.15.1") throw new Error("NODE must be node 26.15.1.")
  if (basename(manifest) !== "package.json" || packageId(manifest) !== "smthrs@1.0.0-rc.31") {
    throw new Error("SMTHRS_PACKAGE_JSON must be the package.json of smthrs 1.0.0-rc.31.")
  }
  if (!version(join(directory, "timeout")).startsWith("timeout (GNU coreutils) ")) {
    throw new Error("TOOLS_DIRECTORY must hold GNU timeout.")
  }
  return { node, manifest, directory }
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
