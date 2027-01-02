/**
 * The text of the command that asks a sandbox for the next jobs. These tests start no engine and use no network. Small
 * scripts stand in for Node here, and `host/acceptance/cloud-delegation.ts` runs the command with the real engine.
 */
import { expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Round, scheduleCommand } from "../src/cloud-schedule.ts"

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

/** Runs the real text of the command in a folder of its own. Small scripts stand in for Node, `timeout` and `rm`. */
function answer(node: string, rm = 'exec /bin/rm "$@"') {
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
    const { status, stdout } = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" })
    // The folder with the scripts is always there and does not count.
    return { ok: status === 0, output: stdout, left: readdirSync(home).length - 1 }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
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

test("a folder that cannot be removed fails the command before its marker", () => {
  expect(answer("echo 1,0", "exit 1")).toEqual({ ok: false, output: "", left: 1 })
})
