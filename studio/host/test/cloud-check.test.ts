/**
 * A manual cloud check of one live proposal, with a real host, repository, ledger and flow engine. Only the last step,
 * the call to the sandbox, is replaced. Nothing here signs in, uses the network or runs code of a proposal.
 */
import { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync
} from "node:fs"
import { connect, type Socket } from "node:net"
import { dirname, join } from "node:path"
import { openStudio } from "../src/app.ts"
import { cloudCheck, savedCloudExit } from "../src/cloud-check.ts"
import { type Outcome, prepare } from "../src/cloud-exec.ts"
import { CLOUD_FLOW } from "../src/cloud-flow.ts"
import { Operations } from "../src/operations.ts"
import { recordPath } from "../src/proposal-hold.ts"
import { keepMarker } from "../src/state-reader.ts"
import { askVoice, previewCloud } from "../src/voice-client.ts"
import { VOICE_PROBLEMS, VOICE_SOCKET, type VoiceError } from "../src/voice-session.ts"
import { branches } from "./support/hosts.ts"
import { BROKEN, FIX, identityOf, writeSettings } from "./support/proposals.ts"
import { build, fingerprint, git, judge, makeProject, makeSettings, Peer, PRIVATE, scripted, SLUG } from "./support/scripted.ts"

type Send = NonNullable<Parameters<typeof cloudCheck>[2]>
type Change = { attempt?: string; files?: readonly string[]; revision?: string; sandbox?: string; task?: string }
/** What a look at a saved result names. A share repeats all of it and adds the ticket of that look. */
type Seen = readonly [task: string, revision: string, confirmation: string, expiresAt: string]

const LIMIT = 90_000
const SANDBOX = "sb-12ab34cd"
const TOKEN = "canary-token-that-is-not-real"
const NO_MATCH = "0".repeat(64)
const TEST = "src/slug.test.ts"
/** In the order of the manifest. The checkout has another version of each, or none. */
const FILES = ["src/other.ts", TEST, "src/slug.ts"]
/** The same files behind the option that tests them in a flow inside the sandbox. */
const IN_FLOW = ["--flow", ...FILES]

const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex")
const exited = (code: number) => async (): Promise<Outcome> => ({ status: "exited", code })

/** Stands in for the call to the sandbox and remembers each use. */
function sender(answer: () => Promise<Outcome>) {
  const calls: { sandbox: string; command: string; token: string }[] = []
  const send: Send = (sandbox, command, token) => {
    calls.push({ sandbox, command, token })
    return answer()
  }
  return { calls, send }
}

const reviewed = (peer: Peer, id: string, revision: number): Promise<void> =>
  peer.until(() => peer.tasks().some((task) => task.id === id && task.revision === revision && task.phase === "review"))

async function follow(peer: Peer, id: string, text: string): Promise<void> {
  const { revision } = peer.task(id)
  const reply = await peer.ask({ t: "submit", tag: "task.followup", payload: { text, route: "builder" }, expect: { task: id, revision } })
  expect(reply.t).toBe("accepted")
  await reviewed(peer, id, revision + 1)
}

/** Previews a check and returns the arguments that send exactly that. */
async function confirmed(args: readonly string[]): Promise<string[]> {
  const { exit, result } = await cloudCheck(args, undefined, sender(exited(0)).send)
  expect(exit).toBe(0)
  return [...args, "--send", String(result.confirmation)]
}

/** Reads a saved result back without a token. That never sends and shows nothing private. */
async function readBack(home: string, confirmation: string) {
  const { calls, send } = sender(exited(0))
  const answer = await cloudCheck([home, "--status", confirmation], undefined, send)
  expect(calls).toEqual([])
  expect(answer.result).toMatchObject({ confirmation, historical: true })
  for (const secret of [TOKEN, PRIVATE, home]) expect(JSON.stringify(answer)).not.toContain(secret)
  return answer
}

async function expectUnknown(home: string, confirmation: string): Promise<void> {
  const { exit, result } = await readBack(home, confirmation)
  expect({ exit, status: result.status }).toEqual({ exit: 2, status: "unknown" })
  expect(result).not.toHaveProperty("code")
}

/** The name and content of every record, without the index that SQLite rebuilds for any reader. */
function records(home: string): string[] {
  const root = join(home, "cloud-checks")
  const names = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => !name.endsWith("-shm")).sort()
  return names.map((name) => {
    const path = join(root, name)
    return statSync(path).isFile() ? `${name} ${sha256(readFileSync(path))}` : name
  })
}

/** Every byte that the checks have written under the home. */
function ledger(home: string): string {
  const root = join(home, "cloud-checks")
  const paths = readdirSync(root, { recursive: true, encoding: "utf8" }).map((path) => join(root, path))
  return paths.filter((path) => statSync(path).isFile()).map((path) => readFileSync(path, "latin1")).join("\n")
}

/** Runs one check to its saved result and returns the confirmation, which is all that a person can share. */
async function settled(args: readonly string[], code: number): Promise<string> {
  const input = await confirmed(args)
  const { calls, send } = sender(exited(code))
  expect(await cloudCheck(input, TOKEN, send)).toMatchObject({ result: { status: "exited", code, source: "this_call" } })
  expect(calls).toHaveLength(1)
  return input.at(-1) ?? ""
}

/** Flips one bit of the digest that binds a saved result to its launch. A second call undoes it. */
function flipBinding(home: string, confirmation: string): void {
  const db = new Database(join(home, "cloud-checks", confirmation, "ledger.db"))
  try {
    const digest = new Operations(db).get(confirmation)?.inputDigest ?? ""
    const [row = {}] = db.query<Record<string, unknown>, []>("SELECT * FROM studio_op").all()
    const column = Object.keys(row).find((name) => row[name] === digest)
    const flipped = digest.replace(/[0-9a-f]$/, (digit) => (Number.parseInt(digit, 16) ^ 1).toString(16))
    expect(flipped).not.toBe(digest)
    expect(db.run(`UPDATE studio_op SET ${column} = ? WHERE ${column} = ?`, [flipped, digest]).changes).toBe(1)
  } finally {
    db.close()
  }
}

/** One whole command of the person, in a process of its own and without any token. */
async function cli(home: string, ...words: string[]) {
  const main = join(import.meta.dir, "../src/main.ts")
  const child = Bun.spawn([process.execPath, "--no-install", main, ...words, "--home", home], {
    cwd: process.cwd(), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp" }
  })
  const [code, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()
  ])
  return { code, out, err }
}

/** The end of the access that a command printed, exactly as a share must repeat it. */
const endOf = ({ out }: { out: string }): string => String(JSON.parse(out).expiresAt)

/** Opens access to one task without a process and returns its end, exactly as a share must repeat it. */
const focus = async (home: string, ...words: string[]): Promise<string> =>
  String((await askVoice(home, "focus", ...words)).expiresAt)

/** Looks at a saved result with the real command, which prints one line with exactly these two values. */
async function look(home: string, ...words: Seen): Promise<{ code: number; ticket: string }> {
  const { code, err, out } = await cli(home, "voice-preview-cloud", ...words)
  expect([code, err]).toEqual([0, ""])
  const shown = JSON.parse(out)
  expect(out).toBe(`${JSON.stringify(shown)}\n`)
  expect(Object.keys(shown).sort()).toEqual(["code", "ticket"])
  expect(shown.ticket).toMatch(/^[0-9a-f]{64}$/)
  return shown
}

/** Looks without a process for each try. A refusal is only its code. */
const peek = (home: string, ...words: Seen): Promise<string> =>
  previewCloud(home, ...words).then(() => "shown", (error: unknown) => (error as VoiceError).code)

/** Shares as the command line does, without a process for each try. A refusal is only its code. */
const share = (home: string, ...words: string[]): Promise<string> =>
  askVoice(home, "share-cloud", ...words).then(() => "shared", (error: unknown) => (error as VoiceError).code)

/** ChatGPT's end of the voice socket, already greeted. `heard` returns every byte that Studio sent to it. */
async function speak(socket: Socket) {
  const waiting = new Map<unknown, (answer: Record<string, any>) => void>()
  let text = ""
  let read = 0
  socket.on("error", () => {}) // A close event always follows.
  const ended = new Promise<void>((done) => void socket.once("close", () => done()))
  socket.on("data", (chunk: Buffer) => {
    text += chunk.toString()
    for (let end = text.indexOf("\n", read); end !== -1; end = text.indexOf("\n", read)) {
      const answer = JSON.parse(text.slice(read, end))
      read = end + 1
      waiting.get(answer.id)?.(answer)
    }
  })
  const send = (message: object): void => void socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  const ask = async (method: string, params: object = {}): Promise<any> => {
    const id = waiting.size + 1
    const { promise, resolve } = Promise.withResolvers<Record<string, any>>()
    waiting.set(id, resolve)
    send({ id, method, params })
    const answer = await Promise.race([promise, ended.then(() => { throw new Error("the connection has ended") })])
    return answer.result ?? answer.error
  }
  const tool = async (name: string, args: object = {}): Promise<any> => {
    const answer = await ask("tools/call", { name, arguments: args })
    return answer.structuredContent ?? answer
  }
  /** The first task of a status. */
  const status = async (args: object = {}): Promise<any> => (await tool("task__status", args)).tasks[0]
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })
  send({ method: "notifications/initialized" })
  return { ask, ended, heard: () => text, socket, status, tool }
}

describe("a manual cloud check", () => {
  const cleanups: Array<() => unknown> = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  /** A live Studio that shows the first revision of a proposal. */
  async function desk() {
    const { base, project, root } = makeProject()
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const home = join(root, "home")
    const studio = await openStudio({
      home, settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
      connect: ({ route }) => scripted(route, route.id === "builder" ? build : judge)
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    writeSettings(home, project)
    const peer = await Peer.web(studio.url, studio.tokens.web)
    const id = await peer.start(BROKEN, base)
    await reviewed(peer, id, 1)

    const args = ({ attempt = "1", files = FILES, revision = "1", sandbox = SANDBOX, task = id }: Change = {}): string[] =>
      [home, task, revision, sandbox, attempt, ...files]
    /** The files of the current proposal as Git itself reads them. Each ends with one line break, which `git` cuts off. */
    const sealed = () => {
      const { tree } = identityOf(peer.task(id))
      return FILES.map((path) => ({ path, content: Buffer.from(`${git(project, "cat-file", "blob", `${tree}:${path}`)}\n`) }))
    }
    const secrets = [
      TOKEN, PRIVATE, root, SLUG.trim(), Buffer.from(SLUG).toString("base64").slice(0, 48), "half finished", "Object.keys(slug)"
    ]
    const leaks = (text: string): string[] => secrets.filter((secret) => text.includes(secret))
    /** What the person names to open voice access. */
    const scope = [identityOf(peer.task(id)).repo, "builder", base]
    /** A new ChatGPT conversation under the access that is open now. */
    const dial = async () => {
      const socket = connect(join(home, "run", VOICE_SOCKET))
      cleanups.push(() => socket.destroy())
      return speak(socket)
    }
    return { args, base, dial, home, id, leaks, peer, project, root, scope, sealed }
  }

  test("a preview lists the sealed files, not the checkout, and leaves nothing behind", async () => {
    const { args, home, id, leaks, peer, project, sealed } = await desk()
    const { calls, send } = sender(exited(0))
    const proposal = identityOf(peer.task(id))
    expect(git(project, "diff", "--name-only", proposal.tree, "--", ...FILES).split("\n")).toEqual(FILES)

    const preview = await cloudCheck(args({ files: FILES.toReversed() }), TOKEN, send)
    const files = sealed().map(({ content, path }) =>
      ({ path, bytes: content.byteLength, sha256: sha256(content) }))
    expect(preview).toMatchObject({
      exit: 0,
      result: {
        status: "preview",
        manifest: {
          homeSha256: sha256(realpathSync(home)), sandbox: SANDBOX, attempt: 1, proposal, files,
          test: "bun test --no-env-file --no-install", timeout: "45s"
        }
      }
    })
    expect(await cloudCheck(args(), undefined, send)).toEqual(preview)
    expect(leaks(JSON.stringify(preview))).toEqual([])
    // The warning says that a run uses compute.
    expect(JSON.stringify(preview)).toMatch(/compute/i)
    expect(calls).toEqual([])
    expect(existsSync(join(home, "cloud-checks"))).toBe(false)
  }, LIMIT)

  test("refuses arguments that do not name exact files of the current proposal", async () => {
    const { args, home, leaks } = await desk()
    const { calls, send } = sender(exited(0))
    const numbers = ["", "0", "01", "-1", "1.5", "1e1", "9007199254740993"]
    const invalid = [
      ...numbers.flatMap((text) => [args({ revision: text }), args({ attempt: text })]),
      ...[[], [TEST, TEST], [TEST, ""], [TEST, "--send"]].map((files) => args({ files }))
    ]
    const odd = ["src/Slug.test.ts", "src/missing.ts", "src/../src/slug.ts", "/src/slug.ts", "src//slug.ts", "src/slug.ts;id", "src"]
    const refused = [
      ...odd.map((file) => args({ files: [TEST, file] })),
      args({ files: ["src/slug.ts"] }), args({ revision: "2" }), args({ task: "no-such-task" }),
      args({ sandbox: "sb-short" }), args({ sandbox: SANDBOX.toUpperCase() })
    ]
    for (const [status, inputs] of [["invalid", invalid], ["refused", refused]] as const) {
      for (const input of inputs) {
        const answer = await cloudCheck([...input, "--send", NO_MATCH], TOKEN, send)
        expect(answer, input.slice(1).join(" ")).toMatchObject({ exit: 2, result: { status } })
        expect(leaks(JSON.stringify(answer))).toEqual([])
      }
    }
    expect(calls).toEqual([])
    expect(existsSync(join(home, "cloud-checks"))).toBe(false)
  }, LIMIT)

  test("sends nothing without the exact confirmation, a token and a state that this version can read", async () => {
    const { args, home, leaks } = await desk()
    const { calls, send } = sender(exited(0))
    const input = await confirmed(args())
    const confirmation = input.at(-1) ?? ""
    for (const other of [
      [...args(), "--send", NO_MATCH],
      ...[args({ attempt: "2" }), args({ sandbox: "sb-99zz88yy" }), args({ files: [TEST] })]
        .map((changed) => [...changed, "--send", confirmation])
    ]) {
      expect(await cloudCheck(other, TOKEN, send)).toMatchObject({ exit: 2, result: { status: "mismatch" } })
    }
    for (const token of [undefined, "", "  "]) {
      expect(await cloudCheck(input, token, send)).toMatchObject({ exit: 2, result: { status: "signed_out" } })
    }
    const unsafe = await cloudCheck(input, `${TOKEN} with newline\n`, send)
    expect(unsafe).toMatchObject({ exit: 2, result: { status: "not_ready" } })
    expect(leaks(JSON.stringify(unsafe))).toEqual([])
    expect(keepMarker(home, { reads: 1000, needs: 1000 })).toBeNull()
    expect(await cloudCheck(input, TOKEN, send)).toMatchObject({ exit: 2, result: { status: "refused" } })
    expect(calls).toEqual([])
    expect(existsSync(join(home, "cloud-checks"))).toBe(false)
  }, LIMIT)

  test("sends a confirmation once, repeats its saved report and leaves the workspace alone", async () => {
    const { args, home, id, leaks, peer, project, sealed } = await desk()
    const row = structuredClone(peer.task(id))
    const before = fingerprint(project)
    for (const [attempt, code] of [["1", 0], ["2", 3]] as const) {
      const { calls, send } = sender(exited(code))
      const input = await confirmed(args({ attempt }))
      for (const source of ["this_call", "saved_report", "saved_report"]) {
        const answer = await cloudCheck(input, TOKEN, send)
        // These are all the fields, so the answer claims no approval and no count.
        expect(answer).toEqual({
          exit: code === 0 ? 0 : 1,
          result: { status: "exited", confirmation: input.at(-1), code, source, guidance: expect.any(String) }
        })
        expect(JSON.stringify(answer)).not.toMatch(/\d+ (?:passed|failed|tests?)\b/)
        expect(leaks(JSON.stringify(answer))).toEqual([])
      }
      expect(calls).toEqual([{ sandbox: SANDBOX, command: prepare(SANDBOX, sealed()), token: TOKEN }])
      expect(ledger(home)).toContain(input.at(-1) ?? "")
    }
    expect(leaks(ledger(home))).toEqual([])
    // Every command names its sandbox, so this shows that no command was kept.
    expect(ledger(home)).not.toContain(SANDBOX)
    expect(statSync(join(home, "cloud-checks")).mode & 0o077).toBe(0)

    expect(peer.task(id)).toEqual(row)
    expect(existsSync(recordPath(home, identityOf(row)))).toBe(false)
    expect(branches(project)).toEqual(["main"])
    expect(fingerprint(project)).toEqual(before)
  }, LIMIT)

  test("a flow preview names one stable run of exactly this change, and the direct preview stays as it was", async () => {
    const { args, home, id, leaks, peer, sealed } = await desk()
    const { calls, send } = sender(exited(0))
    const preview = async (change: Change) => {
      const answer = await cloudCheck(args(change), undefined, send)
      expect(answer).toMatchObject({ exit: 0, result: { status: "preview" } })
      expect(leaks(JSON.stringify(answer))).toEqual([])
      return answer.result as { confirmation: string; manifest: Record<string, any> }
    }
    const direct = await preview({})
    // The confirmation covers these fields in this order, so a new one would change every earlier confirmation.
    expect(Object.keys(direct.manifest)).toEqual([
      "version", "origin", "homeSha256", "sandbox", "attempt", "proposal", "files", "test", "timeout", "commandSha256",
      "warning"
    ])
    expect(direct.manifest.commandSha256).toBe(sha256(prepare(SANDBOX, sealed())))
    expect(direct.confirmation).toBe(sha256(JSON.stringify(direct.manifest)))

    const first = await preview({ files: IN_FLOW })
    const { commandSha256, flow, warning, ...same } = first.manifest
    expect(flow).toEqual({
      name: CLOUD_FLOW, run: expect.stringMatching(/^[0-9a-f]{64}$/), engine: "1.0.0-rc.31", replay: true
    })
    expect(commandSha256).toBe(sha256(prepare(SANDBOX, sealed(), flow.run)))
    expect(direct.manifest).toMatchObject(same)
    expect(warning).toStartWith(direct.manifest.warning)
    // The person reads how the replay is checked, that nothing remote lasts and that this is no hosting.
    for (const limit of [
      /one action of a Smithers Flow/, /without running the tests again, or the result is unknown/,
      /no remote state is kept/, /does not host Studio or an agent/
    ]) {
      expect(warning).toMatch(limit)
    }
    expect(direct.manifest.warning).not.toMatch(/flow/i)
    expect(first.confirmation).toBe(sha256(JSON.stringify(first.manifest)))
    expect(first.confirmation).not.toBe(direct.confirmation)
    expect(await preview({ files: ["--flow", ...FILES.toReversed()] })).toEqual(first)

    const runs: string[] = [flow.run]
    const changes: Change[] = [
      { attempt: "2", files: IN_FLOW }, { sandbox: "sb-99zz88yy", files: IN_FLOW }, { files: ["--flow", TEST] }
    ]
    for (const change of changes) runs.push((await preview(change)).manifest.flow.run)
    await follow(peer, id, FIX)
    runs.push((await preview({ revision: "2", files: IN_FLOW })).manifest.flow.run)
    expect(new Set(runs).size).toBe(5)
    expect(calls).toEqual([])
    expect(existsSync(join(home, "cloud-checks"))).toBe(false)
  }, LIMIT)

  test("takes --flow only once and only right before the files", async () => {
    const { calls, send } = sender(exited(0))
    // Wrong arguments are refused before anything looks for this home.
    const plain = ["no-such-home", "task", "1", SANDBOX, "1", ...FILES]
    const wrong = [
      ...[0, 1, 2, 3, 4, 6, 7, 8].map((index) => plain.toSpliced(index, 0, "--flow")),
      ...[["--flow"], ["--flow", ...IN_FLOW], [...IN_FLOW, "--flow"], ["--flow=1", ...FILES], ["--Flow", ...FILES]]
        .map((files) => [...plain.slice(0, 5), ...files])
    ]
    for (const input of [
      ...wrong, ...wrong.map((words) => [...words, "--send", NO_MATCH]),
      [...plain, "--send", NO_MATCH, "--flow"], [...plain, "--send", "--flow"],
      ["no-such-home", "--status", "--flow"], ["no-such-home", "--status", NO_MATCH, "--flow"]
    ]) {
      expect(await cloudCheck(input, TOKEN, send), input.join(" ")).toMatchObject({ exit: 2, result: { status: "invalid" } })
    }
    expect(calls).toEqual([])
  }, LIMIT)

  test("a flow check is sent once, keeps its exit code and stays apart from the direct check", async () => {
    const { args, home, id, leaks, peer, sealed } = await desk()
    const { calls, send } = sender(exited(3))
    const input = await confirmed(args({ files: IN_FLOW }))
    const confirmation = input.at(-1) ?? ""
    // The option is part of what the person confirmed, in both directions.
    const direct = (await confirmed(args())).at(-1) ?? ""
    for (const other of [
      [...args(), "--send", confirmation], [...args({ files: IN_FLOW }), "--send", direct],
      [...args({ attempt: "2", files: IN_FLOW }), "--send", confirmation]
    ]) {
      expect(await cloudCheck(other, TOKEN, send)).toMatchObject({ exit: 2, result: { status: "mismatch" } })
    }
    expect(await cloudCheck(input, undefined, send)).toMatchObject({ exit: 2, result: { status: "signed_out" } })
    expect(calls).toEqual([])

    const { result } = await cloudCheck(args({ files: IN_FLOW }), undefined, send)
    const { flow } = result.manifest as Record<string, any>
    for (const source of ["this_call", "saved_report", "saved_report"]) {
      // The same fields as for a direct check.
      expect(await cloudCheck(input, TOKEN, send)).toEqual({
        exit: 1, result: { status: "exited", confirmation, code: 3, source, guidance: expect.any(String) }
      })
    }
    expect(calls).toEqual([{ sandbox: SANDBOX, command: prepare(SANDBOX, sealed(), flow.run), token: TOKEN }])

    // The direct check of the same attempt is another launch, and neither result replaces the other.
    expect(await settled(args(), 0)).toBe(direct)
    expect(await readBack(home, confirmation))
      .toMatchObject({ exit: 1, result: { status: "exited", code: 3, source: "saved_report" } })
    expect(savedCloudExit(home, peer.task(id), confirmation)).toBe(3)
    expect(savedCloudExit(home, peer.task(id), direct)).toBe(0)
    expect(calls).toHaveLength(1)
    expect(leaks(ledger(home))).toEqual([])
  }, LIMIT)

  test("a send without a clear answer stays unknown and is never repeated", async () => {
    const { args, home, leaks } = await desk()
    const unclear: [string, () => Promise<Outcome>][] = [
      ["1", () => Promise.reject(new Error(`${TOKEN} ${SLUG}`))],
      ["2", async () => ({ status: "unknown" })]
    ]
    for (const [attempt, answer] of unclear) {
      const input = await confirmed(args({ attempt }))
      const first = sender(answer)
      const again = sender(exited(0))
      for (const { send } of [first, again, again]) {
        const { exit, result } = await cloudCheck(input, TOKEN, send)
        expect({ exit, status: result.status, confirmation: result.confirmation })
          .toEqual({ exit: 2, status: "unknown", confirmation: input.at(-1) })
        expect(result).not.toHaveProperty("code")
        expect(leaks(JSON.stringify(result))).toEqual([])
      }
      expect(first.calls).toHaveLength(1)
      expect(again.calls).toEqual([])
      await expectUnknown(home, input.at(-1) ?? "")
    }
    expect(leaks(ledger(home))).toEqual([])
  }, LIMIT)

  test("a process that dies during the send leaves an unknown result that no later call sends again", async () => {
    const { args, home, root } = await desk()
    const input = await confirmed(args())
    const script = join(root, "crash.ts")
    const sent = join(root, "sent")
    writeFileSync(script, `
      import { appendFileSync } from "node:fs"
      import { cloudCheck } from ${JSON.stringify(join(import.meta.dir, "../src/cloud-check.ts"))}
      await cloudCheck(${JSON.stringify(input)}, ${JSON.stringify(TOKEN)}, () => {
        appendFileSync(${JSON.stringify(sent)}, "once")
        process.kill(process.pid, "SIGKILL")
        return new Promise(() => {})
      })
    `)
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", script], {
      // The directory of this process, so the child reads the same bunfig.toml and preloads the same SQLite.
      cwd: process.cwd(), stdin: "ignore", stdout: "ignore", stderr: "inherit"
    })
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    expect(readFileSync(sent, "utf8")).toBe("once")

    // No process has these records open now, so only the readback itself could change them.
    const before = records(home)
    await expectUnknown(home, input.at(-1) ?? "")
    expect(records(home)).toEqual(before)

    const { calls, send } = sender(exited(0))
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(await cloudCheck(input, TOKEN, send))
        .toMatchObject({ exit: 2, result: { status: "unknown", confirmation: input.at(-1) } })
    }
    expect(calls).toEqual([])
  }, LIMIT)

  test("a linked ledger or flow state stops the send, and nothing is written through the link", async () => {
    const { args, home, root } = await desk()
    const targets = join(root, "link-targets")
    // Both targets are private and empty, so only the link itself is wrong.
    mkdirSync(join(targets, "flow-state"), { recursive: true, mode: 0o700 })
    writeFileSync(join(targets, "ledger.db"), "", { mode: 0o600 })
    for (const [attempt, name] of [["1", "ledger.db"], ["2", "flow-state"]] as const) {
      const { calls, send } = sender(exited(0))
      const input = await confirmed(args({ attempt }))
      const confirmation = input.at(-1) ?? ""
      const directory = join(home, "cloud-checks", confirmation)
      const link = join(directory, name)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      symlinkSync(join(targets, name), link)

      expect(await cloudCheck(input, TOKEN, send))
        .toMatchObject({ exit: 2, result: { status: "unknown", confirmation, source: "none" } })
      await expectUnknown(home, confirmation)
      expect(calls).toEqual([])
      expect(readdirSync(targets, { recursive: true, encoding: "utf8" }).sort()).toEqual(["flow-state", "ledger.db"])
      expect(statSync(join(targets, "ledger.db")).size).toBe(0)

      // Without the link the same call is sent, so nothing else stopped it.
      unlinkSync(link)
      expect(await cloudCheck(input, TOKEN, send))
        .toMatchObject({ exit: 0, result: { confirmation, code: 0, source: "this_call" } })
      expect(calls).toHaveLength(1)
    }
  }, LIMIT)

  test("a second call during the send does not send and does not disturb the first", async () => {
    const { args, home } = await desk()
    const input = await confirmed(args())
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<Outcome>()
    const { calls, send } = sender(() => {
      entered.resolve()
      return release.promise
    })
    const first = cloudCheck(input, TOKEN, send)
    // The first call ends early only if it fails, and then the checks below say so.
    await Promise.race([entered.promise, first])
    const second = await cloudCheck(input, TOKEN, send)
    await expectUnknown(home, input.at(-1) ?? "")
    release.resolve({ status: "exited", code: 0 })
    expect(await first).toMatchObject({ exit: 0, result: { status: "exited", code: 0, source: "this_call" } })
    expect(second).toMatchObject({ exit: 2, result: { status: "unknown", confirmation: input.at(-1) } })
    expect(await cloudCheck(input, TOKEN, send)).toMatchObject({ exit: 0, result: { code: 0, source: "saved_report" } })
    expect(calls).toHaveLength(1)
  }, LIMIT)

  test("a follow-up during the send makes the result stale, and only the new proposal can be sent", async () => {
    const { args, id, peer, sealed } = await desk()
    const input = await confirmed(args())
    const seen: boolean[] = []
    const overtaken: Send = async (_sandbox, _command, _token, current) => {
      seen.push(current())
      await follow(peer, id, FIX)
      seen.push(current())
      return { status: "exited", code: 0 }
    }
    const { exit, result } = await cloudCheck(input, TOKEN, overtaken)
    expect(seen).toEqual([true, false])
    expect(exit).toBe(2)
    expect(String(result.status)).toMatch(/^(?:moved|unknown)$/)
    expect(result).not.toHaveProperty("code")

    const { calls, send } = sender(exited(0))
    const old = input.at(-1) ?? ""
    const stale = await cloudCheck(input, TOKEN, send)
    expect(stale).toMatchObject({ exit: 2, result: { status: "moved" } })
    expect(String(stale.result.guidance)).toMatch(/sandbox/i)
    expect(await cloudCheck([...args({ revision: "2" }), "--send", old], TOKEN, send))
      .toMatchObject({ exit: 2, result: { status: "mismatch" } })
    expect(calls).toEqual([])

    const next = await confirmed(args({ revision: "2" }))
    expect(await cloudCheck(next, TOKEN, send)).toMatchObject({ exit: 0, result: { code: 0, source: "this_call" } })
    expect(sealed().map(({ content }) => String(content)).join("")).toContain("export const limit = 40")
    expect(calls).toEqual([{ sandbox: SANDBOX, command: prepare(SANDBOX, sealed()), token: TOKEN }])
  }, LIMIT)

  test("a readback with wrong arguments or without a record sends nothing and creates nothing", async () => {
    const { root } = makeProject()
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const home = join(root, "unused-home")
    const { calls, send } = sender(exited(0))
    for (const rest of [
      [], [""], ["0".repeat(63)], ["0".repeat(65)], ["A".repeat(64)], [`${NO_MATCH}\n`], [`../${NO_MATCH}`],
      [NO_MATCH, TEST], [NO_MATCH, "--send", NO_MATCH]
    ]) {
      expect(await cloudCheck([home, "--status", ...rest], TOKEN, send), rest.join(" "))
        .toMatchObject({ exit: 2, result: { status: "invalid" } })
    }
    expect(calls).toEqual([])
    expect(existsSync(home)).toBe(false)

    for (const present of [[], ["cloud-checks"], ["cloud-checks", join("cloud-checks", NO_MATCH)]]) {
      mkdirSync(join(home, present.at(-1) ?? ""), { recursive: true, mode: 0o700 })
      await expectUnknown(home, NO_MATCH)
      expect(readdirSync(home, { recursive: true, encoding: "utf8" }).sort()).toEqual(present)
    }
  }, LIMIT)

  test("a readback needs no token and no current proposal, only an intact record of that confirmation", async () => {
    const { args, home, id, peer } = await desk()
    const checks = join(home, "cloud-checks")
    const run = async (attempt: string, code: number) => {
      const input = await confirmed(args({ attempt }))
      expect(await cloudCheck(input, TOKEN, sender(exited(code)).send))
        .toMatchObject({ result: { status: "exited", code, source: "this_call" } })
      const confirmation = input.at(-1) ?? ""
      return { code, confirmation, input, path: join(checks, confirmation, "ledger.db") }
    }
    const saved = [await run("1", 0), await run("2", 3)]
    const damaged = await run("3", 0)

    const db = new Database(damaged.path)
    expect(db.run("UPDATE studio_op SET receipt = '{}' WHERE receipt IS NOT NULL").changes).toBeGreaterThan(0)
    db.close()
    await expectUnknown(home, damaged.confirmation)
    // A new file, so that no connection to the old one can repair it.
    for (const side of ["", "-wal", "-shm"]) rmSync(`${damaged.path}${side}`, { force: true })
    writeFileSync(damaged.path, "damaged ".repeat(1000), { mode: 0o600 })
    await expectUnknown(home, damaged.confirmation)
    // The proposal is still current here, so only the damaged ledger stops another send.
    const { calls, send } = sender(exited(0))
    expect(await cloudCheck(damaged.input, TOKEN, send))
      .toMatchObject({ exit: 2, result: { status: "unknown", confirmation: damaged.confirmation } })
    expect(calls).toEqual([])

    await follow(peer, id, FIX)
    const aside = join(checks, NO_MATCH)
    for (const { code, confirmation, path } of saved) {
      const readable = async () => expect(await readBack(home, confirmation))
        .toMatchObject({ exit: code === 0 ? 0 : 1, result: { status: "exited", code, source: "saved_report" } })
      await readable()
      // A valid record, but under the name of another confirmation.
      renameSync(join(checks, confirmation), aside)
      await expectUnknown(home, NO_MATCH)
      renameSync(aside, join(checks, confirmation))
      // The right record, but behind a link.
      renameSync(path, aside)
      symlinkSync(aside, path)
      await expectUnknown(home, confirmation)
      unlinkSync(path)
      renameSync(aside, path)
      // Both changes were undone, so nothing else was wrong.
      await readable()
    }
  }, LIMIT)

  test("an open conversation learns a saved exit code only after the person shares exactly that result", async () => {
    const { args, dial, home, id, leaks, peer, scope } = await desk()
    const passed = await settled(args(), 0)
    const failed = await settled(args({ attempt: "2" }), 123)
    const row = structuredClone(peer.task(id))
    const task = `${id}@1`

    const opened = await cli(home, "voice-focus", ...scope, id, "1")
    expect(opened).toMatchObject({ code: 0, err: "" })
    const expiresAt = endOf(opened)
    const chat = await dial()
    const tools = await chat.ask("tools/list")
    const plain = await chat.status()
    expect(plain).toMatchObject({ task, phase: "review" })
    expect(plain).not.toHaveProperty("manualCloud")
    // The person looks at both results first. That alone shares nothing, and neither ticket fits the other result.
    const first = await look(home, id, "1", passed, expiresAt)
    const second = await look(home, id, "1", failed, expiresAt)
    expect([first.code, second.code]).toEqual([0, 123])
    expect(first.ticket).not.toBe(second.ticket)
    expect(await share(home, id, "1", failed, expiresAt, first.ticket)).toBe("cloud_unavailable")
    // ChatGPT cannot give itself the result, even if it knew both commands and every word of the person.
    for (const words of [
      ["preview-cloud", id, "1", passed, expiresAt], ["share-cloud", id, "1", passed, expiresAt, first.ticket]
    ]) {
      chat.socket.write(`${JSON.stringify(words)}\n`)
    }
    expect((await chat.tool("task__wait", { task })).tasks).toEqual([plain])
    expect(await chat.status()).toEqual(plain)

    const fetched = spyOn(globalThis, "fetch")
    cleanups.push(() => fetched.mockRestore())
    const { nextStep: usual, ...unshared } = plain
    // The same connection sees each choice, and a new one replaces the one before.
    for (const [confirmation, { code, ticket }] of [[passed, first], [failed, second], [passed, first]] as const) {
      // The answer is the usual line, so it has no new field and access lasts no longer.
      expect(await cli(home, "voice-share-cloud", id, "1", confirmation, expiresAt, ticket)).toEqual(opened)
      const { manualCloud, nextStep, ...rest } = await chat.status()
      expect(manualCloud).toEqual({ revision: 1, historical: true, code })
      expect(rest).toEqual(unshared)
      expect(nextStep).not.toBe(usual)
      for (const limit of [/cloud/i, /count|how many|number|total/i, /approv/i]) expect(nextStep).toMatch(limit)
      expect((await chat.status({ task })).manualCloud).toEqual(manualCloud)
      expect((await chat.tool("task__wait", { task })).tasks).toEqual([plain])
    }
    expect(await cli(home, "voice-status")).toEqual(opened)
    expect(JSON.parse((await cli(home, "voice-inspect")).out)).toEqual({ ...JSON.parse(opened.out), statusChecked: true })
    expect(await chat.ask("tools/list")).toEqual(tools)
    expect(peer.task(id)).toEqual(row)
    expect(fetched).not.toHaveBeenCalled()
    expect(readdirSync(join(home, "cloud-checks")).sort()).toEqual([passed, failed].sort())

    // A new grant starts without it, and wider access can never have it.
    await cli(home, "voice-close")
    await chat.ended
    expect(await cli(home, "voice-focus", ...scope, id, "1")).toMatchObject({ code: 0 })
    const again = await dial()
    expect(await again.status()).toEqual(plain)
    await cli(home, "voice-close")
    await again.ended
    const wider = await cli(home, "voice-open", ...scope)
    expect(wider).toMatchObject({ code: 0 })
    const wide = await dial()
    expect(await peek(home, id, "1", passed, endOf(wider))).toBe("cloud_unavailable")
    expect(await share(home, id, "1", passed, endOf(wider), first.ticket)).toBe("cloud_unavailable")
    expect(await wide.status()).toMatchObject({ task })
    expect(await wide.status({ task })).not.toHaveProperty("manualCloud")
    expect(wide.heard()).not.toContain("manualCloud")

    const log = readFileSync(join(home, "logs/host.jsonl"), "utf8")
    for (const text of [chat.heard(), again.heard(), wide.heard(), log]) {
      for (const secret of [passed, failed, first.ticket, second.ticket, SANDBOX, TOKEN]) expect(text).not.toContain(secret)
    }
    // No ticket is kept beside the records either.
    for (const { ticket } of [first, second]) expect(ledger(home)).not.toContain(ticket)
    expect(leaks(chat.heard())).toEqual([])
    expect(chat.heard()).not.toContain("cloud-checks")

    // All that reading left the record intact, so the same confirmation is still not sent again.
    const { calls, send } = sender(exited(0))
    expect(await cloudCheck([...args({ attempt: "2" }), "--send", failed], TOKEN, send))
      .toMatchObject({ exit: 1, result: { code: 123, source: "saved_report" } })
    expect(calls).toEqual([])
  }, LIMIT)

  test("anything but a usable result of the focused revision gets one fixed refusal and shares nothing", async () => {
    const { args, base, dial, home, id, peer, scope } = await desk()
    const other = await peer.start(BROKEN, base)
    await reviewed(peer, other, 1)
    const saved = await settled(args(), 0)
    const foreign = await settled(args({ task: other }), 0)
    // A code above 123 can come from a time limit or a signal, and an unknown end has no code at all.
    const killed = await settled(args({ attempt: "2" }), 124)
    const input = await confirmed(args({ attempt: "3" }))
    const lost = input.at(-1) ?? ""
    await cloudCheck(input, TOKEN, sender(async () => ({ status: "unknown" })).send)
    let ticket = NO_MATCH
    /** A look and a share refuse the same things with the same answer. */
    const refused = async (...words: Seen): Promise<void> =>
      expect([words, await peek(home, ...words), await share(home, ...words, ticket)])
        .toEqual([words, "cloud_unavailable", "cloud_unavailable"])

    // Neither of them opens access by itself.
    await refused(id, "1", saved, String(Date.now() + 60_000))
    expect(await askVoice(home, "status")).toMatchObject({ active: false })

    const expiresAt = await focus(home, ...scope, id, "1")
    const chat = await dial()
    const plain = await chat.status()
    // The real ticket of the only result here that can be shared.
    ticket = (await look(home, id, "1", saved, expiresAt)).ticket
    const wrong: ReadonlyArray<readonly [task: string, revision: string, confirmation: string]> = [
      // A real result of another task looks like one that does not exist.
      [other, "1", foreign], [other, "1", saved], [id, "1", foreign], ["no-such-task", "1", saved], [id, "1", NO_MATCH],
      [id, "1", killed], [id, "1", lost],
      ...["", "0", "2", "01", "1.0", " 1", "-1"].map((revision) => [id, revision, saved] as const),
      ...["", saved.slice(1), `${saved}0`, saved.toUpperCase(), ` ${saved}`, `${saved}\n`, `../${saved}`]
        .map((confirmation) => [id, "1", confirmation] as const)
    ]
    // Each one names the right end, so only the part that is wrong here can be the reason.
    for (const words of wrong) await refused(...words, expiresAt)
    const named = [other, "1", foreign, expiresAt]
    for (const words of [["voice-preview-cloud", ...named], ["voice-share-cloud", ...named, ticket]]) {
      expect(await cli(home, ...words)).toEqual({ code: 1, out: "", err: `${VOICE_PROBLEMS.cloud_unavailable}\n` })
    }
    for (const words of [
      [], [id], [id, "1"], [id, "1", saved], [id, "1", saved, expiresAt], [id, "1", saved, expiresAt, "now"],
      [id, "1", saved, expiresAt, ticket, "now"]
    ]) {
      expect(await share(home, ...words)).not.toBe("shared")
    }
    // Everything else is right in these, so only the ticket can be the reason.
    for (const bad of [
      "", NO_MATCH, saved, ticket.slice(1), `${ticket}0`, ticket.toUpperCase(), ` ${ticket}`, `${ticket}\n`
    ]) {
      expect([bad, await share(home, id, "1", saved, expiresAt, bad)]).toEqual([bad, "cloud_unavailable"])
    }
    expect(await chat.status()).toEqual(plain)
    expect(readdirSync(join(home, "cloud-checks")).sort()).toEqual([saved, foreign, killed, lost].sort())

    // Only a valid share replaces the one before, so a refused one changes nothing.
    expect(await share(home, id, "1", saved, expiresAt, ticket)).toBe("shared")
    await refused(id, "1", foreign, expiresAt)
    expect((await chat.status()).manualCloud).toEqual({ revision: 1, historical: true, code: 0 })
    for (const secret of [other, saved, foreign, killed, lost, ticket]) expect(chat.heard()).not.toContain(secret)
  }, LIMIT)

  test("a share is for the access that the person saw, not for a later one on the same task and revision", async () => {
    const { args, base, dial, home, id, scope } = await desk()
    const saved = await settled(args(), 0)
    /** The different lengths keep the two ends apart, however fast the commands are. */
    const open = (minutes: number) =>
      cli(home, "voice-focus", ...scope.slice(0, 2), `${base}+${minutes}m`, id, "1")
    const seen = await open(15)
    expect(seen).toMatchObject({ code: 0, err: "" })
    const old = await look(home, id, "1", saved, endOf(seen))
    expect(old.code).toBe(0)
    // Another command replaces the access while the person still looks at the first one.
    expect(await cli(home, "voice-close")).toMatchObject({ code: 0 })
    const replaced = await open(30)
    expect(replaced).toMatchObject({ code: 0, err: "" })
    const end = endOf(replaced)
    expect(end).toMatch(/^[1-9]\d*$/)
    expect(end).not.toBe(endOf(seen))

    const chat = await dial()
    const plain = await chat.status()
    expect(plain).not.toHaveProperty("manualCloud")
    // The old end and the old ticket are worth nothing now, not even one of them beside a new one.
    const { ticket } = await look(home, id, "1", saved, end)
    expect(ticket).not.toBe(old.ticket)
    for (const words of [
      ["voice-preview-cloud", id, "1", saved, endOf(seen)],
      ["voice-share-cloud", id, "1", saved, endOf(seen), old.ticket],
      ["voice-share-cloud", id, "1", saved, endOf(seen), ticket],
      ["voice-share-cloud", id, "1", saved, end, old.ticket]
    ]) {
      expect(await cli(home, ...words)).toEqual({ code: 1, out: "", err: `${VOICE_PROBLEMS.cloud_unavailable}\n` })
    }
    // Without an end or a ticket the command line sends nothing, and the host refuses such a request as well.
    for (const words of [
      ["voice-preview-cloud", id, "1", saved], ["voice-share-cloud", id, "1", saved],
      ["voice-share-cloud", id, "1", saved, end]
    ]) {
      expect(await cli(home, ...words)).toMatchObject({ code: 2, out: "" })
    }
    for (const words of [[id, "1", saved], [id, "1", saved, end]]) {
      expect(await share(home, ...words)).toBe("cloud_unavailable")
    }
    const wrong = [
      "", "0", "null", `0${end}`, `+${end}`, `-${end}`, ` ${end}`, `${end}\n`, `${end}.0`, `${Number(end) / 1000}e3`,
      String(Number(end) + 1)
    ]
    for (const other of wrong) {
      expect([other, await peek(home, id, "1", saved, other), await share(home, id, "1", saved, other, ticket)])
        .toEqual([other, "cloud_unavailable", "cloud_unavailable"])
    }
    expect(await chat.status()).toEqual(plain)
    expect(await cli(home, "voice-status")).toEqual(replaced)

    // With the end and the ticket of the access that is open now the same share works, so nothing else was wrong.
    expect(await cli(home, "voice-share-cloud", id, "1", saved, end, ticket)).toEqual(replaced)
    expect((await chat.status()).manualCloud).toEqual({ revision: 1, historical: true, code: 0 })
  }, LIMIT)

  test("a result counts only for the launch it is bound to, and a damaged binding hides what was shared", async () => {
    const { args, dial, home, id, peer, project, scope } = await desk()
    const confirmation = await settled(args(), 0)
    const row = structuredClone(peer.task(id))
    const { candidate } = row
    if (candidate === null) throw new Error("the proposal has no change")
    expect(savedCloudExit(home, row, confirmation)).toBe(0)
    // A real tree of the same repository, but not the one that was sent.
    const tree = git(project, "rev-parse", "HEAD^{tree}")
    expect(tree).not.toBe(candidate.tree)
    for (const changed of [
      { ...row, id: "another-task" }, { ...row, revision: 2 }, { ...row, candidate: null },
      { ...row, candidate: { ...candidate, digest: NO_MATCH } }, { ...row, candidate: { ...candidate, tree } }
    ]) {
      expect(savedCloudExit(home, changed, confirmation)).toBeNull()
    }

    const expiresAt = await focus(home, ...scope, id, "1")
    const chat = await dial()
    const plain = await chat.status()
    const shared = { revision: 1, historical: true, code: 0 }
    const seen = [id, "1", confirmation, expiresAt] as const
    const { code, ticket } = await previewCloud(home, ...seen)
    expect(code).toBe(0)
    expect(await share(home, ...seen, ticket)).toBe("shared")
    expect((await chat.status()).manualCloud).toEqual(shared)
    // Every status reads the record again, so the damage shows at once.
    flipBinding(home, confirmation)
    expect(await chat.status()).toEqual(plain)
    expect(await peek(home, ...seen)).toBe("cloud_unavailable")
    expect(await share(home, ...seen, ticket)).toBe("cloud_unavailable")
    // With the digest as it was the same share works, so nothing else was wrong.
    flipBinding(home, confirmation)
    expect(await share(home, ...seen, ticket)).toBe("shared")
    expect((await chat.status()).manualCloud).toEqual(shared)
  }, LIMIT)

  test("a follow-up ends what was shared, and only a result of the new revision can be shared after it", async () => {
    const { args, dial, home, id, peer, scope } = await desk()
    const old = await settled(args(), 0)
    // Access follows the task to its next revision, so its end stays the same throughout.
    const expiresAt = await focus(home, ...scope, id, "1")
    const chat = await dial()
    const before = await previewCloud(home, id, "1", old, expiresAt)
    expect(await share(home, id, "1", old, expiresAt, before.ticket)).toBe("shared")
    expect((await chat.status()).manualCloud).toEqual({ revision: 1, historical: true, code: 0 })

    await follow(peer, id, FIX)
    const current = { task: `${id}@2` }
    const hidden = async (named: object): Promise<void> => {
      const found = await chat.status(named)
      expect(found).toMatchObject(current)
      expect(found).not.toHaveProperty("manualCloud")
    }
    for (const named of [{}, { task: `${id}@1` }, current]) await hidden(named)
    for (const revision of ["1", "2"]) {
      expect(await peek(home, id, revision, old, expiresAt)).toBe("cloud_unavailable")
      expect(await share(home, id, revision, old, expiresAt, before.ticket)).toBe("cloud_unavailable")
    }

    const next = await settled(args({ revision: "2" }), 3)
    const after = await previewCloud(home, id, "2", next, expiresAt)
    expect(after.code).toBe(3)
    // The earlier choice was for the earlier result, and a look is no choice. Neither covers this one.
    await hidden({})
    expect(await share(home, id, "1", next, expiresAt, after.ticket)).toBe("cloud_unavailable")
    expect(await share(home, id, "2", next, expiresAt, before.ticket)).toBe("cloud_unavailable")
    expect(await share(home, id, "2", next, expiresAt, after.ticket)).toBe("shared")
    for (const named of [{}, current]) {
      expect((await chat.status(named)).manualCloud).toEqual({ revision: 2, historical: true, code: 3 })
    }
    // This call still names the revision before.
    await hidden({ task: `${id}@1` })
    for (const secret of [old, next, before.ticket, after.ticket, SANDBOX]) expect(chat.heard()).not.toContain(secret)
  }, LIMIT)
})
