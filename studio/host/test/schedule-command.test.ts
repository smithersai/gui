/**
 * The text of the command that asks a sandbox for the next jobs. These tests start no engine and use no network. Small
 * scripts stand in for Node here, and `host/acceptance/cloud-delegation.ts` runs the command with the real engine.
 * The last two tests check that the host can shorten a queue for the command without changing which jobs start.
 */
import { expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Round, scheduleCommand } from "../src/cloud-schedule.ts"
import { chosenFrom, snapshotOf } from "../src/schedule.ts"

setDefaultTimeout(60_000)

const SANDBOX = "sb-0a1b2c3d"
const NONCE = "a1".repeat(32)
const SECRET = "fixture-title-7d2c"
const INVALID = "The cloud round is not valid."
const ROUND: Round = { slots: 2, busy: [1, 0], queue: [0, 1, 1] }
/** The most that one round can hold. */
const LARGEST: Round = {
  slots: 32, busy: Array.from({ length: 32 }, () => 0), queue: Array.from({ length: 1024 }, (_, place) => place % 32)
}

/** The whole text of the error, because a value must never be part of it. */
function problem(round: unknown, sandbox: unknown = SANDBOX, nonce: unknown = NONCE): string {
  try {
    scheduleCommand(sandbox as string, nonce as string, round as Round)
  } catch (error) {
    return error instanceof Error ? error.message : "not an error"
  }
  return "none"
}

/**
 * Runs the real text of the command in a folder of its own. Small scripts stand in for Node, `timeout` and `rm`.
 * With `stopBefore` the shell of the command sends TERM to itself right before the line that starts with this text.
 */
function run(node: string, rm = 'exec /bin/rm "$@"', stopBefore?: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-schedule-")))
  const bin = join(home, "bin")
  const programs = {
    // It reads the whole program first, so the pipe never breaks early.
    node: `cat >/dev/null\necho helper >"$TMPDIR/helper"\n${node}`,
    timeout: 'shift 2\nexec "$@"',
    rm
  }
  try {
    mkdirSync(bin)
    for (const [name, text] of Object.entries(programs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 })
    }
    const command = scheduleCommand(SANDBOX, NONCE, ROUND)
      // The quotes keep a temporary path with spaces in one piece.
      .replaceAll("/usr/local/bin", `"${bin}"`).replaceAll("/tmp/studio-schedule.", `"${home}"/studio-schedule.`)
    // The builtin signals only its own shell, and the signal arrives before the next line starts, so nothing races.
    const script = stopBefore === undefined ? command
      : command.replace(`\n${stopBefore}`, (line) => `\necho stopping\nkill -TERM "$$"${line}`)
    const { status, stdout } = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8" })
    // The folder with the scripts is always there and does not count.
    return { status, output: stdout, left: readdirSync(home).length - 1 }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

/** Says only whether the command worked, because most tests do not depend on the exact failure code. */
function answer(node: string, rm?: string) {
  const { status, ...rest } = run(node, rm)
  return { ok: status === 0, ...rest }
}

test("a command varies only in the sandbox, the nonce and the numbers of the round", () => {
  const command = scheduleCommand(SANDBOX, NONCE, ROUND)
  // The whole script is one quoted argument, so nothing in it can end the quote.
  expect(command.split("'")).toHaveLength(3)
  // The nonce is one argument of the program and one part of the answer.
  expect(command.split(NONCE)).toHaveLength(3)
  const numbers = ' "$root" 2 1,0 0,1,1)\n'
  expect(command.split(numbers)).toHaveLength(2)

  const sandbox = "sb-9z8y7x6w"
  const nonce = "b2".repeat(32)
  const expected = command.replaceAll(SANDBOX, sandbox).replaceAll(NONCE, nonce)
    .replace(numbers, () => ' "$root" 1 31 0)\n')
  expect(scheduleCommand(sandbox, nonce, { slots: 1, busy: [31], queue: [0] })).toBe(expected)
})

test("extra fields of a round or of its lists never reach the command", () => {
  const busy = Object.assign([...ROUND.busy], { title: SECRET })
  const queue = Object.assign([...ROUND.queue], { title: SECRET, join: () => SECRET })
  const round = Object.assign({ ...ROUND, busy, queue }, { title: SECRET, files: [SECRET] })
  expect(scheduleCommand(SANDBOX, NONCE, round)).toBe(scheduleCommand(SANDBOX, NONCE, ROUND))
})

test("the largest round is complete and still makes a small command", () => {
  const command = scheduleCommand(SANDBOX, NONCE, LARGEST)
  expect(command).toContain(` 32 ${LARGEST.busy.join(",")} ${LARGEST.queue.join(",")})\n`)
  // Linux allows 128 KiB for one argument. This stays far below it, so a program that grows a lot is noticed.
  expect(Buffer.byteLength(command)).toBeLessThan(16 * 1024)
})

test("a malformed number, a malformed list and a hole are refused", () => {
  const values: readonly unknown[] = [
    -1, -0, 0.5, 33, Number.NaN, Number.POSITIVE_INFINITY, 1n, true, null, undefined, "1", "1;id", "$(id)", [1], {}
  ]
  const lists: readonly unknown[] = [
    [], null, undefined, 1, "0,1,1", { length: 1, 0: 0 }, new Uint8Array([0, 1, 1]),
    // The last place of this one is a hole.
    Object.assign(new Array(3), [0, 1])
  ]
  const rounds: readonly unknown[] = [
    {},
    ...values.flatMap((value) => [
      { ...ROUND, slots: value }, { ...ROUND, busy: [value, 0] }, { ...ROUND, queue: [0, 1, value] }
    ]),
    ...lists.flatMap((list) => [{ ...ROUND, busy: list }, { ...ROUND, queue: list }])
  ]
  for (const round of rounds) expect([round, problem(round)]).toEqual([round, INVALID])
})

test("a round that is too large or does not add up is refused", () => {
  const tasks = Array.from({ length: 33 }, (_, task) => task)
  const rounds: readonly Round[] = [
    { slots: 0, busy: [0], queue: [0] }, { slots: 33, busy: [0], queue: [0] },
    // Together the active jobs and the free slots are one too many.
    { slots: 31, busy: [1, 1], queue: [0, 1] },
    // An unknown task, a task without a job, and more jobs of one task than free slots.
    { slots: 2, busy: [0], queue: [0, 1] }, { slots: 2, busy: [0, 0], queue: [0] }, { slots: 1, busy: [0], queue: [0, 0] },
    { slots: 1, busy: tasks.map(() => 0), queue: tasks }, { ...LARGEST, queue: [...LARGEST.queue, 0] }
  ]
  for (const round of rounds) expect([round, problem(round)]).toEqual([round, INVALID])
})

test("a malformed or hostile sandbox or nonce never becomes part of a command", () => {
  const sandboxes = ["", "sb-0a1b2c3", `${SANDBOX}4`, "sb-0A1B2C3D", `${SANDBOX}\n`, "sb-$(id)abc", "sb-../../aa", null]
  for (const sandbox of sandboxes) expect(problem(ROUND, sandbox)).toBe("The sandbox id is not valid.")
  // These are as long as a nonce, so only their characters can give them away.
  const hostile = ["$(id)", "'\nid\n'", '";id;"', "../../", "\0"].map((text) => text + NONCE.slice(text.length))
  for (const nonce of ["", NONCE.slice(1), `${NONCE}0`, NONCE.toUpperCase(), `${NONCE}\n`, ...hostile, null]) {
    expect(problem(ROUND, SANDBOX, nonce)).toBe("The cloud nonce is not valid.")
  }
})

test("a clear answer becomes one exact line, and nothing is left", () => {
  const node = `[ "$2 $5 $6 $7" = "${NONCE} 2 1,0 0,1,1" ] || exit 3\n[ -d "$4/state" ] && echo 1,0`
  expect(answer(node)).toEqual({ ok: true, output: `studio-cloud-schedule ${SANDBOX} ${NONCE} 1,0\n`, left: 0 })
})

test("a failed or unclear answer prints no marker, and nothing is left", () => {
  const failures = ["exit 3", "exit 0", "echo 1,0\nexit 3", "echo 1,0\necho 2", 'echo "1, 0"', "echo '*'", "echo 1,0 done"]
  for (const node of failures) expect([node, answer(node)]).toEqual([node, { ok: false, output: "", left: 0 }])
})

test("a command that is told to stop fails before its marker, and nothing is left", () => {
  // Before the program starts, after its good answer, and after the cleanup.
  const lines = ["order=$(", 'case "$order"', 'echo "studio-cloud-schedule ']
  for (const line of lines) {
    // Code 1 comes from the trap. A shell that dies from the signal itself has no such code.
    expect([line, run("echo 1,0", undefined, line)]).toEqual([line, { status: 1, output: "stopping\n", left: 0 }])
  }
})

test("a folder that cannot be removed fails the command before its marker", () => {
  expect(answer("echo 1,0", "exit 1")).toEqual({ ok: false, output: "", left: 1 })
})

/** Follows the rule of the sandbox on the numbers of a round. Each pick goes to the task with the fewest active jobs. */
function pick({ slots, busy, queue }: Round): number[] {
  const active = [...busy]
  const count = (task: number) => active[task] ?? Number.POSITIVE_INFINITY
  const waiting = queue.map((task, place) => ({ task, place }))
  const order: number[] = []
  while (order.length < slots && waiting.length > 0) {
    const next = waiting.reduce((best, item) => count(item.task) < count(best.task) ? item : best)
    waiting.splice(waiting.indexOf(next), 1)
    active[next.task] = count(next.task) + 1
    order.push(next.place)
  }
  return order
}

/** Finds the same jobs in the full queue by sorting. A job ranks by the work of its task ahead of it, then by its place. */
function fairest(tasks: readonly string[], shares: ReadonlyMap<string, number>, slots: number): number[] {
  const ahead = new Map(shares)
  const ranked = tasks.map((task, place) => {
    const rank = ahead.get(task) ?? 0
    ahead.set(task, rank + 1)
    return { rank, place }
  })
  return ranked.sort((a, b) => a.rank - b.rank || a.place - b.place).slice(0, slots).map(({ place }) => place)
}

/** Takes a queue through a round and back to its own entries, compares them with the full queue and returns the round. */
function expectFair(tasks: readonly string[], shares: ReadonlyMap<string, number>, slots: number): Round {
  const waiting = tasks.map((task) => ({ launch: { task } }))
  const snapshot = snapshotOf(waiting, shares, slots)
  // Entries of one task look alike, so only their identity shows which one was chosen.
  const places = chosenFrom(snapshot, pick(snapshot.round))?.map((entry) => waiting.indexOf(entry))
  expect({ tasks, shares, slots, places }).toEqual({ tasks, shares, slots, places: fairest(tasks, shares, slots) })
  return snapshot.round
}

test("every small queue starts the same jobs after it is shortened", () => {
  const names = ["a", "b", "c"]
  // Every way to give each of the three tasks zero, one or two active jobs.
  const loads = Array.from({ length: 27 }, (_, code) =>
    new Map(names.map((name, at) => [name, Math.floor(code / 3 ** at) % 3] as const)))
  let queues: string[][] = [[]]
  let cases = 0
  for (let length = 1; length <= 5; length += 1) {
    queues = queues.flatMap((queue) => names.map((name) => [...queue, name]))
    for (const tasks of queues) for (const shares of loads) for (const slots of [1, 2, 3]) {
      expectFair(tasks, shares, slots)
      cases += 1
    }
  }
  expect(cases).toBe(29_403)
})

test("a queue that is too long for a round is shortened to a valid and fair one", () => {
  // The fixed seed makes every run the same.
  let seed = 74
  const random = (length: number, count: number) => Array.from({ length }, () => {
    seed = (seed * 48_271) % 2_147_483_647
    return `task-${seed % count}`
  })
  let cases = 0
  for (const count of [1, 5, 20, 80]) for (let slots = 1; slots <= 32; slots += 1) {
    const shares = new Map<string, number>()
    for (const task of random(32 - slots, count)) shares.set(task, (shares.get(task) ?? 0) + 1)
    // The first task always has more jobs than a round can start. With 80 tasks, at least 49 of them are idle.
    const first = Array.from({ length: 33 }, () => "task-0")
    const tasks = [...first, ...random(1000, count), ...Array.from({ length: count }, (_, at) => `task-${at}`)]
    const round = expectFair(tasks, shares, slots)
    expect(round.queue.length).toBeLessThan(tasks.length)
    expect(problem(round)).toBe("none")
    cases += 1
  }
  expect(cases).toBe(128)
})
