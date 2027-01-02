/**
 * The questions before `cloud-serve` and the ways in which that command refuses to start. Nothing here reaches a
 * sandbox. The connection is a stub, the token is invented, and each command runs without a terminal in temporary
 * folders. These tests show nothing about a hosted run.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { SESSION_FILE } from "../src/app.ts"
import { HOME } from "../src/arguments.ts"
import type { cloudDelegation, Delegation } from "../src/cloud-delegation.ts"
import { promptDelegation, type CloudTerminalIO } from "../src/cloud-terminal.ts"

type Session = Awaited<ReturnType<typeof play>>

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "studio-serve-")))
const STUDIO = join(ROOT, "studio")
const SANDBOX = "sb-1a2b3c4d"
const TOKEN = `smithers_${"5e".repeat(20)}`
const INHERITED = `smithers_${"7a".repeat(20)}`
/** The consent and the token, in the order of the prompts. */
const ANSWERS: readonly (string | null)[] = ["CONNECT", TOKEN]

/** The home folder of an invented person, so no command here uses the real Studio folder. */
const PERSON = join(ROOT, "person")
const USUAL = join(PERSON, relative(homedir(), HOME))
const LINK = join(ROOT, "link")
const REPO = join(ROOT, "widgets")
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url))
/** Each of these tests starts Bun at least once. */
const COMMAND_MS = 30_000

/** Bun may give a test no entry, but the questions need one. */
const ENTRY = join(ROOT, "main.ts")
const ARGV = [...process.argv]

/** Makes this the entry that Bun started, or leaves none. */
function enter(entry: string | undefined): void {
  process.argv.splice(1, process.argv.length, ...(entry === undefined ? [] : [entry]))
}

beforeAll(() => {
  enter(ENTRY)
  for (const folder of [USUAL, join(REPO, ".git"), join(REPO, "src"), join(PERSON, ".local/bin")]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
  }
  // With these `init` finds an author and a program. Nothing here ever starts that program.
  writeFileSync(join(PERSON, ".gitconfig"), "[user]\n\tname = Test Person\n\temail = person@example.com\n")
  writeFileSync(join(PERSON, ".local/bin/claude"), "", { mode: 0o700 })
  symlinkSync(USUAL, LINK)
})
afterAll(() => {
  process.argv.splice(0, process.argv.length, ...ARGV)
  delete process.env.SMITHERS_TOKEN
  rmSync(ROOT, { recursive: true, force: true })
})

interface Script {
  readonly answers?: readonly (string | null)[]
  readonly home?: string
  readonly sandbox?: string
  readonly tty?: boolean
  /** Runs while the person types the token. */
  readonly typing?: () => void
  /** Runs inside the connection and may throw. */
  readonly connecting?: () => void
}

/** Asks once for a delegation. By default the person accepts and gives the token. */
async function play({
  answers = ANSWERS,
  home = STUDIO,
  sandbox = SANDBOX,
  tty = true,
  typing = () => {},
  connecting = () => {}
}: Script = {}) {
  const events: string[] = []
  const calls: { sandbox: string; token: string }[] = []
  const lines: string[] = []
  /** Everything on the screen at each prompt. */
  const seen: string[] = []
  const left = [...answers]
  const io: CloudTerminalIO = {
    tty,
    ask(prompt, hidden) {
      events.push(hidden ? "hidden" : "ask")
      lines.push(prompt)
      seen.push(lines.join("\n"))
      if (hidden) typing()
      return left.shift() ?? null
    },
    write(line) {
      lines.push(line)
    },
    sending() {
      events.push("sending")
    },
    close() {
      events.push("close")
    }
  }
  const stub: Delegation = {
    sandbox: SANDBOX,
    location: "cloud",
    schedule: async () => {
      events.push("schedule")
      return null
    },
    dispatch: async () => {
      events.push("dispatch")
      return false
    }
  }
  const connect: typeof cloudDelegation = (id, token) => {
    events.push("connect")
    calls.push({ sandbox: id, token })
    connecting()
    return stub
  }
  const delegation = await promptDelegation(home, sandbox, io, connect)
  return { calls, delegation, events, lines, output: lines.join("\n"), seen, stub }
}

/** Exactly these events, then the signals are free again, and the last line says that nothing was sent. */
function expectStopped({ delegation, events, lines, output }: Session, expected: readonly string[]): void {
  expect(delegation).toBeUndefined()
  expect(events).toEqual([...expected, "close"])
  expect(lines.at(-1) ?? "").toEndWith("Nothing was sent.")
  expect(output).not.toContain(TOKEN)
}

describe("the consent", () => {
  test("connects once after CONNECT and the hidden token, and dispatches nothing", async () => {
    const { calls, delegation, events, output, stub } = await play()
    expect(delegation).toBe(stub)
    expect(events).toEqual(["ask", "hidden", "connect", "close"])
    expect(calls).toEqual([{ sandbox: SANDBOX, token: TOKEN }])
    expect(output).not.toContain(TOKEN)
  })

  test("shows the sandbox, the folder and the terms before the first answer", async () => {
    const { seen } = await play()
    const terms = [
      "Smithers Cloud picks the next batch of jobs from your local queue",
      "start a flow before every attempt, check and review, then confirm its result",
      "waits for confirmation before accepting a result",
      "If scheduling fails, jobs stay queued until you retry or stop them.",
      "If confirmation fails, Studio keeps the result here.",
      "To retry either step, type RETRY in this terminal and press Return",
      "This can start queued jobs without repeating finished work",
      "fixed programs, a random ID per round, anonymous queue positions grouped by task",
      "running job counts per task, free slots, job types and hashes of runs and receipts",
      "no names, source code, prompts, model answers or model credentials",
      "Cloud proposal tests require separate approval to upload files",
      "keeps the queue and files, runs your agent clients and Git, and enforces approvals and stops",
      "You decide whether to apply a change here",
      "Restart with the same sandbox",
      "Smithers Cloud and model account quotas",
      "uses Cloud compute to test scheduling, then start a test flow and confirm its result",
      "Studio starts only if all three steps succeed"
    ]
    for (const text of [SANDBOX, STUDIO, ...terms, "Type CONNECT"]) expect(seen[0] ?? "").toContain(text)
  })

  for (const answer of ["", null, "connect", "yes", "SEND", " CONNECT", "CONNECT ", "CONNECT now"]) {
    test(`stops before the token when the answer is ${JSON.stringify(answer)}`, async () => {
      expectStopped(await play({ answers: [answer, TOKEN] }), ["ask"])
    })
  }
})

describe("the token", () => {
  for (const answer of ["", "  ", null]) {
    test(`cancels when the answer is ${JSON.stringify(answer)}`, async () => {
      expectStopped(await play({ answers: ["CONNECT", answer] }), ["ask", "hidden"])
    })
  }

  test("loses the spaces around it", async () => {
    const { calls } = await play({ answers: ["CONNECT", `  ${TOKEN} `] })
    expect(calls).toEqual([{ sandbox: SANDBOX, token: TOKEN }])
  })

  const damaged = {
    "a space inside": `${TOKEN} ${TOKEN}`,
    "a tab inside": `${TOKEN}\t${TOKEN}`,
    "a no-break space inside": `${TOKEN}\u00a0${TOKEN}`,
    "Ctrl-Z at the end": `${TOKEN}\u001a`,
    "an escape": `${TOKEN}\u001b[D`,
    "a delete": `${TOKEN}\u007f`,
    "a bidirectional override": `${TOKEN}\u202e`
  }
  for (const [name, answer] of Object.entries(damaged)) {
    test(`is refused with ${name}`, async () => {
      expectStopped(await play({ answers: ["CONNECT", answer] }), ["ask", "hidden"])
    })
  }

  const scripts: Record<string, Script> = {
    "a connection": {},
    "a cancel": { answers: [null] },
    "a missing terminal": { tty: false },
    "a wrong sandbox": { sandbox: "" }
  }
  for (const [name, script] of Object.entries(scripts)) {
    test(`is never an inherited one, which is gone after ${name}`, async () => {
      process.env.SMITHERS_TOKEN = INHERITED
      const { calls, output } = await play(script)
      expect(process.env.SMITHERS_TOKEN).toBeUndefined()
      expect(calls.map(({ token }) => token)).not.toContain(INHERITED)
      expect(output).not.toContain(INHERITED)
    })
  }
})

describe("the connection", () => {
  test("gives a waiting signal its turn first", async () => {
    const order: string[] = []
    await play({
      typing: () => void setTimeout(() => order.push("signal"), 0),
      connecting: () => void order.push("connect")
    })
    expect(order).toEqual(["signal", "connect"])
  })

  test("fails once without the reason or the token", async () => {
    const session = await play({
      connecting: () => {
        throw new Error(`private-detail ${TOKEN}`)
      }
    })
    expectStopped(session, ["ask", "hidden", "connect"])
    expect(session.output).not.toContain("private-detail")
  })

  test("is never made if the terminal itself fails, and the signals are free again", async () => {
    const events: string[] = []
    const io: CloudTerminalIO = {
      tty: true,
      ask() {
        throw new Error("broken terminal")
      },
      write() {},
      close() {
        events.push("close")
      }
    }
    const connect: typeof cloudDelegation = () => {
      events.push("connect")
      throw new Error("unexpected connection")
    }
    await expect(promptDelegation(STUDIO, SANDBOX, io, connect)).rejects.toThrow("broken terminal")
    expect(events).toEqual(["close"])
  })
})

describe("stopping before the first question", () => {
  test("needs a terminal", async () => {
    const session = await play({ tty: false })
    expectStopped(session, [])
    expect(session.output).toContain("terminal")
  })

  const sandboxes = [
    "", "c47e2a90-5d3b-4e81-b6f2-7a0d9c15e384", "sb-1A2B3C4D", "sb-1a2b3c4", "sb-1a2b3c4d5", " sb-1a2b3c4d",
    "sb-1a2b3c4d\n", "sb-1a2b3c4d;id", "--home"
  ]
  for (const sandbox of sandboxes) {
    test(`refuses the sandbox ${JSON.stringify(sandbox)}`, async () => {
      const session = await play({ sandbox })
      expectStopped(session, [])
      // The only line is the refusal, and it does not repeat the input.
      expect(session.lines.length).toBe(1)
      if (sandbox !== "") expect(session.output).not.toContain(sandbox)
    })
  }

  async function playFrom(entry: string | undefined): Promise<Session> {
    enter(entry)
    try {
      return await play()
    } finally {
      enter(ENTRY)
    }
  }

  for (const entry of [undefined, "", "main.ts"]) {
    test(`refuses the entry ${JSON.stringify(entry)}`, async () => {
      expectStopped(await playFrom(entry), [])
    })
  }

  const unseen = { "a new line": "\n", "an escape": "\u001b[2K", "a bidirectional override": "\u202e" }
  for (const [name, text] of Object.entries(unseen)) {
    const path = join(ROOT, `a${text}b`)
    const sessions = { folder: () => play({ home: path }), entry: () => playFrom(join(path, "main.ts")) }
    for (const [place, start] of Object.entries(sessions)) {
      test(`refuses ${name} in the ${place}`, async () => {
        const session = await start()
        expectStopped(session, [])
        expect(session.output).not.toContain(text)
      })
    }
  }
})

/** Runs one real command for the invented person, without a terminal. No output may repeat the inherited token. */
function run(...words: readonly string[]) {
  const { status, stderr, stdout } = spawnSync(process.execPath, ["--no-env-file", "--no-install", MAIN, ...words], {
    cwd: ROOT,
    env: { HOME: PERSON, PATH: "/usr/bin:/bin", SMITHERS_TOKEN: TOKEN, STUDIO_DEBUG: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000
  })
  expect(stdout + stderr).not.toContain(TOKEN)
  return { exit: status, stderr, stdout }
}

/** A new folder with the settings that `init` writes, so a refusal there has another reason. */
function prepare(name: string): string {
  const home = join(ROOT, name)
  expect(run("init", "--repo", REPO, "--home", home).exit).toBe(0)
  return home
}

/** Leaves the note of a host that listens, or once listened, on this socket. */
function leaveSession(home: string, socket: string): void {
  mkdirSync(join(home, "run"), { mode: 0o700 })
  const session = { pid: process.pid, url: "http://127.0.0.1:1", socket }
  writeFileSync(join(home, "run", SESSION_FILE), JSON.stringify(session), { mode: 0o600 })
}

const ONLY_A_TERMINAL = /^[^\n]*terminal[^\n]*Nothing was sent\.\n$/

describe("the command line", () => {
  const wrong: Record<string, readonly string[]> = {
    "no sandbox": [],
    "a second sandbox": [SANDBOX, "sb-9z8y7x6w"],
    "a token as a word": [SANDBOX, TOKEN],
    "a token as an option": [SANDBOX, "--token", TOKEN],
    "a repository": [SANDBOX, "--repo", REPO],
    "a folder option without a path": [SANDBOX, "--home"]
  }
  for (const [name, words] of Object.entries(wrong)) {
    test(`explains the usage for ${name}`, () => {
      const { exit, stderr, stdout } = run("cloud-serve", ...words)
      expect(exit).toBe(2)
      expect(stdout).toBe("")
      expect(stderr).toContain("cloud-serve SANDBOX --home PATH")
      expect(stderr).toContain("pick the next jobs from the local queue")
      expect(stderr).toContain("Agent clients and Git run on this computer")
      expect(stderr).toContain("type RETRY here and press Return to retry scheduling or confirmation")
      expect(stderr).toContain("This can start queued jobs without repeating finished work")
    }, COMMAND_MS)
  }

  const usual: Record<string, readonly string[]> = {
    "by default": [],
    "by its path": ["--home", USUAL],
    "through a link": ["--home", LINK]
  }
  for (const [name, words] of Object.entries(usual)) {
    test(`refuses the usual Studio folder ${name}`, () => {
      const { exit, stderr, stdout } = run("cloud-serve", SANDBOX, ...words)
      expect(exit).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toContain("The usual Studio folder cannot be used")
      expect(readdirSync(USUAL)).toEqual([])
    }, COMMAND_MS)
  }

  test("stops without a question if the folder does not exist, and does not make it", () => {
    const home = join(ROOT, "missing")
    const { exit, stderr, stdout } = run("cloud-serve", SANDBOX, "--home", home)
    expect(exit).toBe(1)
    expect(stdout).toBe("")
    expect(stderr.trim()).not.toBe("")
    expect(existsSync(home)).toBe(false)
  }, COMMAND_MS)

  test("stops without a question or a stack if the settings are damaged", () => {
    const home = join(ROOT, "damaged")
    mkdirSync(home, { mode: 0o700 })
    writeFileSync(join(home, "settings.json"), "{", { mode: 0o600 })
    const { exit, stderr, stdout } = run("cloud-serve", SANDBOX, "--home", home)
    expect(exit).toBe(1)
    expect(stdout).toBe("")
    expect(stderr.trim()).not.toBe("")
    expect(stderr).not.toMatch(/\n\s+at /)
  }, COMMAND_MS)

  test("stops without a question if a host already runs there", async () => {
    const home = prepare("busy")
    const socket = join(ROOT, "host.sock")
    const server = createServer((peer) => void peer.destroy()).listen(socket)
    await once(server, "listening")
    try {
      leaveSession(home, socket)
      const { exit, stderr, stdout } = run("cloud-serve", SANDBOX, "--home", home)
      expect(exit).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toContain("Studio already runs in that folder")
    } finally {
      server.close()
    }
  }, COMMAND_MS)

  test("does not take the note of a dead host for a running one", () => {
    const home = prepare("stale")
    leaveSession(home, join(ROOT, "gone.sock"))
    const { exit, stdout } = run("cloud-serve", SANDBOX, "--home", home)
    expect(exit).toBe(2)
    expect(stdout).toMatch(ONLY_A_TERMINAL)
  }, COMMAND_MS)

  test("refuses a wrong sandbox", () => {
    const home = prepare("sandbox")
    const { exit, stdout } = run("cloud-serve", "sb-1A2B3C4D", "--home", home)
    expect(exit).toBe(2)
    expect(stdout).toContain("not a sandbox id")
    expect(readdirSync(home)).toEqual(["settings.json"])
  }, COMMAND_MS)

  test("refuses to ask without a terminal, and leaves the folder as it was", () => {
    const home = prepare("piped")
    const { exit, stderr, stdout } = run("cloud-serve", SANDBOX, "--home", home)
    expect(exit).toBe(2)
    expect(stdout).toMatch(ONLY_A_TERMINAL)
    expect(stderr).toBe("")
    expect(readdirSync(home)).toEqual(["settings.json"])
  }, COMMAND_MS)
})
