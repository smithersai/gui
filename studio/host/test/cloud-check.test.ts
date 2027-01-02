/**
 * A manual cloud check of one live proposal, with a real host, repository, ledger and flow engine. Only the last step,
 * the call to the sandbox, is replaced. Nothing here signs in, uses the network or runs code of a proposal.
 */
import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync
} from "node:fs"
import { join } from "node:path"
import { openStudio } from "../src/app.ts"
import { cloudCheck } from "../src/cloud-check.ts"
import { type Outcome, prepare } from "../src/cloud-exec.ts"
import { recordPath } from "../src/proposal-hold.ts"
import { keepMarker } from "../src/state-reader.ts"
import { branches } from "./support/hosts.ts"
import { BROKEN, FIX, identityOf, writeSettings } from "./support/proposals.ts"
import { build, fingerprint, git, judge, makeProject, makeSettings, Peer, PRIVATE, scripted, SLUG } from "./support/scripted.ts"

type Send = NonNullable<Parameters<typeof cloudCheck>[2]>
type Change = { attempt?: string; files?: readonly string[]; revision?: string; sandbox?: string; task?: string }

const LIMIT = 90_000
const SANDBOX = "sb-12ab34cd"
const TOKEN = "canary-token-that-is-not-real"
const NO_MATCH = "0".repeat(64)
const TEST = "src/slug.test.ts"
/** In the order of the manifest. The checkout has another version of each, or none. */
const FILES = ["src/other.ts", TEST, "src/slug.ts"]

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
    return { args, home, id, leaks, peer, project, root, sealed }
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
})
