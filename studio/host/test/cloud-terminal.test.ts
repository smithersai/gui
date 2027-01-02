/**
 * The terminal that Studio opens to check one proposal in Smithers Cloud. Every check here is a stub, so these tests
 * use no network, no sandbox and no real token. They show nothing about a hosted run.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { cloudCheck } from "../src/cloud-check.ts"
import { CLOUD_ORIGIN, TEST_ARGUMENTS, TEST_TIMEOUT } from "../src/cloud-exec.ts"
import { CLOUD_FLOW } from "../src/cloud-flow.ts"
import { cloudTerminal, hiddenMode, type CloudTerminalIO } from "../src/cloud-terminal.ts"

type Check = typeof cloudCheck
type Answer = Awaited<ReturnType<Check>>
type Manifest = ReturnType<typeof manifestOf>

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex")

const HOME = realpathSync(mkdtempSync(join(tmpdir(), "studio-terminal-")))
const PROPOSAL = {
  task: "0b9d3c52-6c1e-4f7a-9a54-2f1c8d7e6b30",
  repo: "acme-widgets",
  revision: 3,
  base: sha256("base").slice(0, 40),
  candidate: sha256("candidate"),
  tree: sha256("tree").slice(0, 40)
}
const wordsOf = ({ task, revision, repo, base, candidate, tree }: typeof PROPOSAL): string[] =>
  [task, String(revision), repo, base, candidate, tree]
const WORDS = wordsOf(PROPOSAL)
const SANDBOX = "sb-1a2b3c4d"
const FILES = ["scripts/bundle.mjs", "scripts/check-bundle.test.mjs"]
const TOKEN = `smithers_${"5e".repeat(20)}`
/** Sandbox, files, attempt, the gate and the token, in the order of the prompts. */
const ANSWERS: readonly (string | null)[] = [SANDBOX, FILES.join(" "), "2", "SEND", TOKEN]
const PREVIEWED = ["ask", "ask", "ask", "preview"]
const SENT = [...PREVIEWED, "ask", "hidden", "send"]

/** Bun may give a test no entry, but the status command needs one. */
const ENTRY = join(HOME, "main.ts")
const ARGV = [...process.argv]

/** Makes this the entry that Bun started, or leaves none. */
function enter(entry: string | undefined): void {
  process.argv.splice(1, process.argv.length, ...(entry === undefined ? [] : [entry]))
}

beforeAll(() => enter(ENTRY))
afterAll(() => {
  process.argv.splice(0, process.argv.length, ...ARGV)
  rmSync(HOME, { recursive: true, force: true })
})

/** The manifest that the real check derives for these arguments. Each file contains its own path. */
function manifestOf(args: readonly string[]) {
  const [home = "", , , sandbox = "", attempt = "", , ...files] = args
  return {
    version: 1,
    origin: CLOUD_ORIGIN,
    homeSha256: sha256(home),
    sandbox,
    attempt: Number(attempt),
    proposal: { ...PROPOSAL },
    files: files.sort().map((path) => ({ path, bytes: path.length, sha256: sha256(path) })),
    test: `bun ${TEST_ARGUMENTS}`,
    timeout: TEST_TIMEOUT,
    commandSha256: sha256("command"),
    flow: { name: CLOUD_FLOW, run: sha256("run"), engine: "1.0.0-rc.31", replay: true },
    warning: "Sending copies these files into an existing scratch sandbox and runs a Smithers Flow there."
  }
}

/** A changed manifest gets its own matching confirmation, so only the change itself can be refused. */
const previewOf = (manifest: object): Answer => ({
  exit: 0,
  result: {
    status: "preview",
    manifest,
    confirmation: sha256(JSON.stringify(manifest)),
    guidance: "Nothing was sent."
  }
})

const outcome = (exit: number, status: string, more: object = {}) => (confirmation: string): Answer =>
  ({ exit, result: { status, confirmation, ...more, guidance: "Only the exit status of the test command." } })

const answersWith = (index: number, answer: string | null): (string | null)[] =>
  ANSWERS.map((usual, at) => at === index ? answer : usual)

const wordsWith = (index: number, word: string): string[] =>
  WORDS.map((usual, at) => at === index ? word : usual)

interface Script {
  readonly answers?: readonly (string | null)[]
  readonly home?: string
  readonly words?: readonly string[]
  readonly tty?: boolean
  readonly preview?: (args: readonly string[]) => Answer
  readonly sent?: (confirmation: string) => Answer
  /** Also gives the optional `sending`, which then adds its own event. */
  readonly hooked?: boolean
}

/** Runs one terminal session. By default the person answers every prompt and the command exits with 0. */
async function play({
  answers = ANSWERS,
  home = HOME,
  words = WORDS,
  tty = true,
  preview = (args) => previewOf(manifestOf(args)),
  sent = outcome(0, "exited", { code: 0, source: "this_call" }),
  hooked = false
}: Script = {}) {
  const events: string[] = []
  const calls: { args: string[]; token: string | undefined }[] = []
  const lines: string[] = []
  /** Everything on the screen at each prompt. */
  const seen: string[] = []
  const left = [...answers]
  const plain: CloudTerminalIO = {
    tty,
    ask(prompt, hidden) {
      events.push(hidden ? "hidden" : "ask")
      lines.push(prompt)
      seen.push(lines.join("\n"))
      return left.shift() ?? null
    },
    write(line) {
      lines.push(line)
    }
  }
  const io: CloudTerminalIO = hooked ? { ...plain, sending: () => void events.push("sending") } : plain
  const check: Check = async (args, token) => {
    const isSend = args.includes("--send")
    events.push(isSend ? "send" : "preview")
    calls.push({ args: [...args], token })
    return isSend ? sent(args.at(-1) ?? "") : preview(args)
  }
  const exit = await cloudTerminal(home, words, io, check)
  return { calls, events, exit, lines, output: lines.join("\n"), seen }
}

function expectRefused({ events, exit }: Awaited<ReturnType<typeof play>>): void {
  expect(events).not.toContain("hidden")
  expect(events).not.toContain("send")
  expect(exit).toBe(2)
}

/** The words that a shell makes of a command. It only prints them and does not run the command. */
function shellWords(command: string): string[] {
  const { status, stdout } = spawnSync("/bin/sh", ["-c", `printf '%s\\0' ${command}`], {
    env: { PATH: "/usr/bin:/bin" }, encoding: "utf8"
  })
  expect(status).toBe(0)
  return stdout.split("\0").slice(0, -1)
}

describe("sending", () => {
  const previewArgs = [HOME, PROPOSAL.task, "3", SANDBOX, "2", "--flow", ...FILES]
  const confirmation = sha256(JSON.stringify(manifestOf(previewArgs)))
  const outcomes = {
    "an exit code of 0": outcome(0, "exited", { code: 0, source: "this_call" }),
    "another exit code": outcome(1, "exited", { code: 7, source: "this_call" }),
    "an unknown outcome": outcome(2, "unknown", { source: "this_call" }),
    "an unavailable sandbox": outcome(2, "unavailable", { source: "this_call" }),
    "a proposal that moved": outcome(2, "moved"),
    "a confirmation that no longer matches": outcome(2, "mismatch")
  }

  for (const [name, sent] of Object.entries(outcomes)) {
    test(`sends once and passes on ${name}`, async () => {
      const { calls, events, exit, lines, output } = await play({ sent })
      const expected = sent(confirmation)
      expect(events).toEqual(SENT)
      expect(calls).toEqual([
        { args: previewArgs, token: undefined },
        { args: [...previewArgs, "--send", confirmation], token: TOKEN }
      ])
      expect(exit).toBe(expected.exit)
      // The answer is one line, right after the line that says what it belongs to.
      expect(lines.at(-1)).toBe(JSON.stringify(expected.result))
      for (const text of [PROPOSAL.task, "revision 3", PROPOSAL.tree]) expect(lines.at(-2) ?? "").toContain(text)
      expect(output).not.toContain(TOKEN)
    })
  }

  test("shows what would be sent before the gate", async () => {
    const { lines, seen } = await play()
    const gate = seen[3] ?? ""
    const preview = JSON.stringify(previewOf(manifestOf(previewArgs)).result, null, 2)
    expect(lines).toContain(preview)
    // The confirmation must be on the screen early, because --status needs it if the reply is lost.
    for (const text of [SANDBOX, ...FILES, confirmation, preview, "cloud-status"]) expect(gate).toContain(text)
  })

  test("shows a status command that a shell reads as exactly its words", async () => {
    const home = join(HOME, "it's $(id) `id` $HOME; echo & home")
    const entry = join(home, "main.ts")
    const usual = process.argv[1] ?? ""
    process.argv[1] = entry
    try {
      const { calls, lines, seen } = await play({ home })
      const command = lines.find((line) => line.includes("cloud-status"))?.split("\n  ")[1] ?? ""
      expect(seen[3] ?? "").toContain(command)
      expect(shellWords(command)).toEqual([
        "/usr/bin/env", "-i", "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
        process.execPath, "--cwd=/", "--no-env-file", "--no-install", entry,
        "cloud-status", calls[1]?.args.at(-1) ?? "", "--home", home
      ])
    } finally {
      process.argv[1] = usual
    }
  })

  test("uses attempt 1 for a blank answer", async () => {
    const { calls, events } = await play({ answers: answersWith(2, "") })
    expect(events).toEqual(SENT)
    expect(calls.map(({ args }) => args[4])).toEqual(["1", "1"])
  })

  test("accepts the files in any order", async () => {
    const { calls, events } = await play({ answers: answersWith(1, [...FILES].reverse().join("  ")) })
    const [first, second] = calls
    expect(events).toEqual(SENT)
    expect((first?.args.slice(6) ?? []).sort()).toEqual(FILES)
    expect(second?.args.slice(0, -2)).toEqual(first?.args)
  })

  const accepted: Record<string, Partial<typeof PROPOSAL>> = {
    "a short task id": { task: "t1" },
    "a repo of one character": { repo: "a" },
    "a repo of 40 characters": { repo: "7".repeat(40) },
    "a base and a tree of 64 characters": { base: sha256("base"), tree: sha256("tree") }
  }
  for (const [name, change] of Object.entries(accepted)) {
    test(`accepts ${name}`, async () => {
      const proposal = { ...PROPOSAL, ...change }
      const { events, exit } = await play({
        words: wordsOf(proposal),
        preview: (args) => previewOf({ ...manifestOf(args), proposal })
      })
      expect(events).toEqual(SENT)
      expect(exit).toBe(0)
    })
  }
})

describe("stopping before anything is sent", () => {
  test("asks and checks nothing without a terminal", async () => {
    const { events, exit } = await play({ tty: false })
    expect(events).toEqual([])
    expect(exit).toBe(2)
  })

  const cancelled: readonly (readonly [string, number, readonly (string | null)[]])[] = [
    ["sandbox", 0, ["", null]],
    ["files", 1, ["", null]],
    ["attempt", 2, [null]],
    ["gate", 3, ["", null, "send", "yes"]],
    ["token", 4, ["", "  ", null]]
  ]
  for (const [prompt, index, answers] of cancelled) {
    for (const answer of answers) {
      test(`cancels when the ${prompt} prompt gets ${JSON.stringify(answer)}`, async () => {
        const { calls, events, exit } = await play({ answers: answersWith(index, answer) })
        expect(events).not.toContain("send")
        expect(events.includes("hidden")).toBe(index === 4)
        expect(calls.length).toBe(index > 2 ? 1 : 0)
        expect(exit).toBe(2)
      })
    }
  }

  const invalid: readonly (readonly [string, number, string])[] = [
    ["sandbox", 0, "c47e2a90-5d3b-4e81-b6f2-7a0d9c15e384"],
    ["sandbox", 0, "sb-1A2B3C4D"],
    ["sandbox", 0, "sb-1a2b3c4"],
    ["sandbox", 0, "sb-1a2b3c4d5"],
    ["sandbox", 0, "--flow"],
    ["files", 1, `${FILES.join(" ")} --send ${sha256("other")}`],
    ["files", 1, `-r ${FILES.join(" ")}`],
    ["files", 1, "scripts/$(id).test.mjs"],
    ["files", 1, "scripts/bundle.mjs scripts/bundle.mjs"],
    ["attempt", 2, "0"],
    ["attempt", 2, "-1"],
    ["attempt", 2, "1.5"],
    ["attempt", 2, "two"]
  ]
  for (const [prompt, index, answer] of invalid) {
    test(`refuses the ${prompt} ${answer}`, async () => {
      const session = await play({ answers: answersWith(index, answer) })
      expectRefused(session)
      expect(session.calls).toEqual([])
    })
  }

  const words = {
    "a missing word": WORDS.slice(0, -1),
    "an extra word": [...WORDS, "extra"],
    "an empty task": wordsWith(0, ""),
    "an option as the task": wordsWith(0, "--flow"),
    "a task with shell text": wordsWith(0, "task;id"),
    "a revision of 0": wordsWith(1, "0"),
    "a repo with an owner": wordsWith(2, "acme/widgets"),
    "an uppercase repo": wordsWith(2, "Acme-Widgets"),
    "a repo that starts with a dash": wordsWith(2, "-acme"),
    "a repo of 41 characters": wordsWith(2, "a".repeat(41)),
    "an unusable base": wordsWith(3, PROPOSAL.base.slice(1)),
    "an unusable candidate": wordsWith(4, PROPOSAL.candidate.slice(1)),
    "a candidate of 40 characters": wordsWith(4, PROPOSAL.candidate.slice(0, 40)),
    "an uppercase candidate": wordsWith(4, "A".repeat(64)),
    "an unusable tree": wordsWith(5, `${PROPOSAL.tree}0`),
    "a base and a tree of different lengths": wordsWith(3, sha256("base"))
  }
  for (const [name, given] of Object.entries(words)) {
    test(`refuses ${name}`, async () => {
      const session = await play({ words: given })
      expectRefused(session)
      expect(session.events).toEqual([])
    })
  }
})

describe("a preview that does not fit the request", () => {
  const sealed = (change: object) => (manifest: Manifest): object =>
    ({ ...manifest, proposal: { ...manifest.proposal, ...change } })
  const flow = (change: object) => (manifest: Manifest): object =>
    ({ ...manifest, flow: { ...manifest.flow, ...change } })

  const manifests: Record<string, (manifest: Manifest) => object> = {
    "another task": sealed({ task: "7d1f4b86-93ac-4c05-8e2b-60a9d5c3f172" }),
    "another repo": sealed({ repo: "acme-gadgets" }),
    "another revision": sealed({ revision: 4 }),
    "a revision as text": sealed({ revision: "3" }),
    "another base": sealed({ base: sha256("other").slice(0, 40) }),
    "another candidate": sealed({ candidate: sha256("other") }),
    "another tree": sealed({ tree: sha256("other").slice(0, 40) }),
    "a proposal without a tree": sealed({ tree: undefined }),
    "a proposal with another field": sealed({ extra: true }),
    "no proposal": (manifest) => ({ ...manifest, proposal: undefined }),
    "a proposal of null": (manifest) => ({ ...manifest, proposal: null }),
    "another version": (manifest) => ({ ...manifest, version: 2 }),
    "another origin": (manifest) => ({ ...manifest, origin: "https://example.com" }),
    "another sandbox": (manifest) => ({ ...manifest, sandbox: "sb-9z8y7x6w" }),
    "another attempt": (manifest) => ({ ...manifest, attempt: 3 }),
    "another test command": (manifest) => ({ ...manifest, test: `${manifest.test} --bail` }),
    "another time limit": (manifest) => ({ ...manifest, timeout: `${manifest.timeout}0` }),
    "an unusable command digest": (manifest) => ({ ...manifest, commandSha256: "command" }),
    "no home digest": (manifest) => ({ ...manifest, homeSha256: undefined }),
    "a missing file": (manifest) => ({ ...manifest, files: manifest.files.slice(1) }),
    "an extra file": (manifest) => ({
      ...manifest,
      files: [...manifest.files, { path: "scripts/extra.mjs", bytes: 5, sha256: sha256("extra") }]
    }),
    "another file": (manifest) => ({
      ...manifest,
      files: manifest.files.map((file, at) => at === 0 ? { ...file, path: "scripts/other.mjs" } : file)
    }),
    "one file twice": (manifest) => ({ ...manifest, files: manifest.files.map(() => manifest.files[0]) }),
    "a file without a digest": (manifest) => ({
      ...manifest,
      files: manifest.files.map(({ bytes, path }) => ({ path, bytes }))
    }),
    "a file of null": (manifest) => ({ ...manifest, files: [null, ...manifest.files.slice(1)] }),
    "files that are not a list": (manifest) => ({ ...manifest, files: { ...manifest.files } }),
    "no files": (manifest) => ({ ...manifest, files: undefined }),
    "no flow": (manifest) => ({ ...manifest, flow: undefined }),
    "a flow of null": (manifest) => ({ ...manifest, flow: null }),
    "a flow that is only a name": (manifest) => ({ ...manifest, flow: CLOUD_FLOW }),
    "another flow": flow({ name: "studio/Other" }),
    "an unusable flow run": flow({ run: "run" }),
    "an uppercase flow run": flow({ run: "A".repeat(64) }),
    "no flow run": flow({ run: undefined }),
    "another engine": flow({ engine: "1.0.0-rc.30" }),
    "no engine": flow({ engine: undefined }),
    "no replay": flow({ replay: false }),
    "a replay as text": flow({ replay: "true" }),
    "a flow with another field": flow({ extra: true }),
    "a list as the manifest": (manifest) => [manifest]
  }
  for (const [name, change] of Object.entries(manifests)) {
    test(`refuses ${name}`, async () => {
      const session = await play({ preview: (args) => previewOf(change(manifestOf(args))) })
      expectRefused(session)
      expect(session.events).toEqual(PREVIEWED)
    })
  }

  const withResult = (change: object) => ({ exit, result }: Answer): Answer =>
    ({ exit, result: { ...result, ...change } })
  const answers: Record<string, (answer: Answer) => Answer> = {
    "a refusal": () => ({ exit: 2, result: { status: "refused", guidance: "This call sent nothing." } }),
    "an exit code that is not 0": ({ result }) => ({ exit: 2, result }),
    "another status": withResult({ status: "unknown" }),
    "no manifest": withResult({ manifest: undefined }),
    "a manifest of null": withResult({ manifest: null }),
    "a manifest as text": withResult({ manifest: "manifest" }),
    "no confirmation": withResult({ confirmation: undefined }),
    "a short confirmation": withResult({ confirmation: "a".repeat(63) }),
    "an uppercase confirmation": withResult({ confirmation: "A".repeat(64) }),
    "a confirmation of another manifest": withResult({ confirmation: sha256("other") }),
    "a manifest that changed after its confirmation": ({ exit, result }) => ({
      exit,
      result: { ...result, manifest: { ...(result.manifest as Manifest), commandSha256: sha256("other") } }
    })
  }
  for (const [name, change] of Object.entries(answers)) {
    test(`refuses ${name}`, async () => {
      const session = await play({ preview: (args) => change(previewOf(manifestOf(args))) })
      expectRefused(session)
      expect(session.events).toEqual(PREVIEWED)
    })
  }
})

describe("the token", () => {
  test("is read without an echo and without a key that suspends", () => {
    expect(hiddenMode("darwin")).toEqual(["-echo", "susp", "undef", "dsusp", "undef"])
    expect(hiddenMode("linux")).toEqual(["-echo", "susp", "undef"])
  })

  test("loses the spaces around it", async () => {
    const { calls, events } = await play({ answers: answersWith(4, `  ${TOKEN} `) })
    expect(events).toEqual(SENT)
    expect(calls[1]?.token).toBe(TOKEN)
  })

  const damaged = {
    "a space inside": `${TOKEN} ${TOKEN}`,
    "a tab inside": `${TOKEN}\t${TOKEN}`,
    "a no-break space inside": `${TOKEN}\u00a0${TOKEN}`,
    "Ctrl-Z at the start": `\u001a${TOKEN}`,
    "Ctrl-Z inside": `${TOKEN}\u001a${TOKEN}`,
    "Ctrl-Z at the end": `${TOKEN}\u001a`,
    "an escape": `${TOKEN}\u001b[D`,
    "a delete": `${TOKEN}\u007f`,
    "a C1 control": `${TOKEN}\u0085`,
    "a bidirectional override": `${TOKEN}\u202e`
  }
  for (const [name, answer] of Object.entries(damaged)) {
    test(`is refused with ${name}`, async () => {
      const { calls, events, exit, output } = await play({ answers: answersWith(4, answer), hooked: true })
      expect(events).toEqual([...PREVIEWED, "ask", "hidden"])
      expect(calls.length).toBe(1)
      expect(exit).toBe(2)
      expect(output).not.toContain(TOKEN)
    })
  }
})

describe("the moment of the send", () => {
  test("is announced once, after the token and right before the send", async () => {
    const { events, exit } = await play({ hooked: true })
    expect(events).toEqual([...PREVIEWED, "ask", "hidden", "sending", "send"])
    expect(exit).toBe(0)
  })

  for (const [prompt, index] of [["gate", 3], ["token", 4]] as const) {
    test(`is not announced after a cancel at the ${prompt}`, async () => {
      const { events } = await play({ answers: answersWith(index, null), hooked: true })
      expect(events).not.toContain("sending")
      expect(events).not.toContain("send")
    })
  }

  test("is followed by the status command again if the answer is unknown", async () => {
    const unknown = await play({ sent: outcome(2, "unknown", { source: "this_call" }) })
    const known = await play()
    expect(unknown.lines.at(-3) ?? "").toContain("cloud-status")
    expect(known.lines.at(-3) ?? "").not.toContain("cloud-status")
  })
})

describe("advice about the other command line", () => {
  const OPTIONS = /--send|--status|SMITHERS_TOKEN/
  const advice = "SMITHERS_TOKEN is not set. Repeat this call with --send, or use HOME --status."

  test("becomes advice for this terminal in a preview", async () => {
    const { events, output, seen } = await play({
      preview: (args) => {
        const { exit, result } = previewOf(manifestOf(args))
        return { exit, result: { ...result, guidance: advice } }
      }
    })
    expect(events).toEqual(SENT)
    expect(seen[3] ?? "").toContain("then type SEND")
    expect(output).not.toMatch(OPTIONS)
  })

  for (const status of ["invalid", "refused", "signed_out", "not_ready", "moved", "another"]) {
    test(`stays out of the answer ${status}, which is one line`, async () => {
      const answer = (confirmation: string): Answer =>
        ({ exit: 2, result: { status, confirmation, guidance: advice } })
      const before = await play({ preview: () => answer(sha256("early")) })
      const after = await play({ sent: answer })
      expectRefused(before)
      expect(after.events).toEqual(SENT)
      for (const { exit, lines, output } of [before, after]) {
        const line = lines.at(-1) ?? ""
        expect(line).not.toContain("\n")
        expect(JSON.parse(line)).toMatchObject({ status, confirmation: expect.any(String) })
        expect(output).not.toMatch(OPTIONS)
        expect(exit).toBe(2)
      }
    })
  }
})

describe("a status command that could not be shown", () => {
  async function playFrom(entry: string | undefined) {
    enter(entry)
    try {
      return await play()
    } finally {
      enter(ENTRY)
    }
  }

  for (const entry of [undefined, "", "main.ts"]) {
    test(`stops before the first question with the entry ${JSON.stringify(entry)}`, async () => {
      const session = await playFrom(entry)
      expectRefused(session)
      expect(session.events).toEqual([])
    })
  }

  const unseen = {
    "a new line": "\n",
    "an escape": "\u001b[2K",
    "a delete": "\u007f",
    "a C1 control": "\u009b",
    "a left-to-right mark": "\u200e",
    "a bidirectional override": "\u202e",
    "a bidirectional isolate": "\u2066",
    "a line separator": "\u2028"
  }
  for (const [name, text] of Object.entries(unseen)) {
    const path = join(HOME, `a${text}b`)
    const sessions = { home: () => play({ home: path }), entry: () => playFrom(join(path, "main.ts")) }
    for (const [place, start] of Object.entries(sessions)) {
      test(`stops before the first question with ${name} in the ${place}`, async () => {
        const session = await start()
        expectRefused(session)
        expect(session.events).toEqual([])
        expect(session.output).not.toContain(text)
      })
    }
  }
})

describe("a check that throws", () => {
  const fail = (): never => {
    throw new Error(`private-detail ${TOKEN}`)
  }

  test("stops at the preview without the details", async () => {
    const session = await play({ preview: fail })
    expectRefused(session)
    expect(session.events).toEqual(PREVIEWED)
    expect(session.output).not.toContain("private-detail")
    expect(session.output).not.toContain(TOKEN)
  })

  test("does not send again and shows neither the details nor the token", async () => {
    const { events, exit, lines, output } = await play({ sent: fail })
    expect(events).toEqual(SENT)
    expect(exit).toBe(2)
    // The last words on the screen say how to read the saved result without another send.
    expect(lines.at(-1) ?? "").toContain("cloud-status")
    expect(output).not.toContain("private-detail")
    expect(output).not.toContain(TOKEN)
  })
})
