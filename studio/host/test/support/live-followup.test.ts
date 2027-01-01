/**
 * The bridge of the live rehearsal, without a model. It proves the contract of the files and that the journey itself
 * holds, so a coordinator spends nothing on a harness that could not finish. The answers here are scripted, and
 * this is no evidence about any real model.
 *
 * On a Mac the journey also runs with the real helper in its real sandbox. Elsewhere the same place in this file proves
 * that a run with proposal tests is refused before it asks for anything.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync
} from "node:fs"
import { release, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { WorkerError, type WorkerRoute } from "../../src/worker.ts"
import {
  addTest, type BridgeOptions, consentOf, diffOf, EFFORT, type Files, filesOf, holdsOnly, HOME, LABEL, LABEL_PATH, limited,
  limitLine, modelOf, openAnswerBridge, publish, rehearsalFolder, rehearse, RESULT, SLUG_PATH, stateFolder, TEST_PATH, TESTED,
  TESTED_BASE, TURNS
} from "./live-followup.ts"
import { replyTo } from "./reply.ts"
import { git, makeProject, SLUG } from "./scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
function scratch(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-ask-")))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

const MODEL = "claude-opus-5-6"
const ROUTE: WorkerRoute = {
  id: "builder", provider: "anthropic", family: "opus", account: "Acceptance bridge", payer: "fixture", destination: "fixture",
  model: MODEL, effort: EFFORT
}
const PROMPT = "Line one · ünï\n\nLine three\n"
const GOOD = { model: MODEL, effort: EFFORT, text: "A reply\n" }
const FILES = filesOf(1)

const bridgeOn = (folder: string, more: Partial<BridgeOptions> = {}) =>
  openAnswerBridge(folder, { turns: 2, answerMs: 10_000, pollMs: 2, settleMs: 50, ...more })
const ask = (bridge: ReturnType<typeof bridgeOn>, signal = new AbortController().signal, admitted = async (): Promise<void> => {}) =>
  bridge.worker(ROUTE).answer(PROMPT, signal, admitted)
const endOf = (work: Promise<unknown>): Promise<string> => work.then(() => "answered",
  (error: unknown) => (error instanceof WorkerError ? `${error.code} ${error.phase}` : "unexpected"))

async function appears(path: string, signal?: AbortSignal): Promise<boolean> {
  for (const end = performance.now() + 20_000; !existsSync(path);) {
    if (signal?.aborted === true) return false
    if (performance.now() > end) throw new Error("waited too long for a file")
    await Bun.sleep(2)
  }
  return true
}

test("only a new private folder outside every repository is accepted", () => {
  const folder = scratch()
  expect(rehearsalFolder(folder)).toBe(folder)

  chmodSync(folder, 0o750)
  expect(() => rehearsalFolder(folder)).toThrow("mode 0700")
  chmodSync(folder, 0o700)
  symlinkSync(folder, `${folder}-link`)
  cleanups.push(() => rmSync(`${folder}-link`))
  for (const path of ["", "relative", `${folder}-link`, join(folder, "missing")]) expect(() => rehearsalFolder(path)).toThrow("mode 0700")

  const inside = join(folder, "inside")
  mkdirSync(inside, { mode: 0o700 })
  expect(() => rehearsalFolder(folder)).toThrow("must be empty")
  mkdirSync(join(folder, ".git"))
  expect(() => rehearsalFolder(inside)).toThrow("outside every repository")
})

test("the state of the host gets a new private folder, and a path that is too long for its socket is refused", () => {
  const states = [0, 1].map(() => {
    const state = stateFolder()
    cleanups.push(() => rmSync(state, { recursive: true, force: true }))
    return state
  })
  expect(new Set(states).size).toBe(2)
  for (const state of states) {
    expect(dirname(state)).toBe(realpathSync(tmpdir()))
    expect(statSync(state).mode & 0o777).toBe(0o700)
    expect(readdirSync(state)).toEqual([])
  }

  const long = join(scratch(), "l".repeat(64))
  mkdirSync(long, { mode: 0o700 })
  expect(() => stateFolder(long)).toThrow("too long")
  expect(readdirSync(long)).toEqual([])
})

test("only an exact Opus model id is accepted", () => {
  expect(modelOf(MODEL)).toBe(MODEL)
  for (const name of ["", "opus", "claude-opus", "claude-sonnet-5-6", `${MODEL} `]) expect(() => modelOf(name)).toThrow("exact id")
})

test("only an exact 1 is consent to run the project test", () => {
  expect([consentOf(""), consentOf("1")]).toEqual([false, true])
  for (const value of ["0", "true", "yes", " 1", "11"]) expect(() => consentOf(value)).toThrow("must be 1")
})

test("one other byte, mode or file keeps a tree away from the project test", () => {
  const { project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const base = addTest(project)
  const at = (path: string): string => join(project, path)
  const changed: Files = { [SLUG_PATH]: limited(60), [LABEL_PATH]: LABEL }
  /** The tree of the whole change with one more step on top. The checkout is clean again after it. */
  const treeWith = (files: Files, step = (): void => {}): string => {
    git(project, "reset", "--quiet", "--hard")
    for (const [path, text] of Object.entries(files)) writeFileSync(at(path), text)
    step()
    git(project, "add", "--all", "--", "src", "tests", "notes.txt")
    const tree = git(project, "write-tree")
    git(project, "reset", "--quiet", "--hard")
    return tree
  }
  const isKnown = (tree: string): boolean => holdsOnly(project, tree, { ...TESTED_BASE, ...changed })

  expect(holdsOnly(project, base, TESTED_BASE)).toBe(true)
  expect(isKnown(treeWith(changed))).toBe(true)
  const slug = limited(60)
  const others: Array<[what: string, step: () => void]> = [
    ["another limit", () => writeFileSync(at(SLUG_PATH), limited(61))],
    ["a space in place of the last line break", () => writeFileSync(at(SLUG_PATH), `${slug.trimEnd()} `)],
    ["no last line break", () => writeFileSync(at(SLUG_PATH), slug.trimEnd())],
    ["one more line break", () => writeFileSync(at(SLUG_PATH), `${slug}\n`)],
    ["other line breaks", () => writeFileSync(at(SLUG_PATH), slug.replaceAll("\n", "\r\n"))],
    ["an executable file", () => chmodSync(at(SLUG_PATH), 0o755)],
    ["a link", () => {
      rmSync(at(LABEL_PATH))
      symlinkSync("slug.ts", at(LABEL_PATH))
    }],
    ["one more file", () => writeFileSync(at("src/more.test.ts"), "")],
    ["a missing file", () => rmSync(at("src/other.ts"))],
    ["another test", () => writeFileSync(at(TEST_PATH), (TESTED_BASE[TEST_PATH] ?? "").replaceAll("60", "40"))],
    ["another file that no model may change", () => writeFileSync(at("notes.txt"), "")]
  ]
  for (const [what, step] of others) expect([what, isKnown(treeWith(changed, step))]).toEqual([what, false])

  // The expected diff is written by hand, so Git itself says whether it would print the same one.
  for (const files of [{ [SLUG_PATH]: limited(40) }, { [SLUG_PATH]: limited(60) }, changed]) {
    const printed = git(project, "diff-tree", "-r", "--patch", "--full-index", "--no-renames", base, treeWith(files))
    expect(`${printed}\n`).toBe(diffOf(files))
  }
})

test("the prompt is complete before its signal, and the exact answer comes back once", async () => {
  const folder = scratch()
  const bridge = bridgeOn(folder)
  const work = ask(bridge)
  await appears(join(folder, FILES.ready))
  expect(readdirSync(folder).sort()).toEqual([FILES.prompt, FILES.ready])
  expect(readFileSync(join(folder, FILES.prompt), "utf8")).toBe(PROMPT)
  const promptSha256 = createHash("sha256").update(PROMPT).digest("hex")
  const ready = JSON.parse(readFileSync(join(folder, FILES.ready), "utf8"))
  expect(ready).toEqual({
    version: 1, turn: 1, turns: 2, prompt: FILES.prompt, promptSha256, promptBytes: Buffer.byteLength(PROMPT), answer: FILES.answer,
    model: MODEL, effort: EFFORT, answerBy: expect.any(String)
  })
  expect(Date.parse(ready.answerBy)).toBeGreaterThan(Date.now())
  for (const name of [FILES.prompt, FILES.ready]) expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600)

  // While one prompt is open no other one goes out.
  expect(await endOf(ask(bridge))).toBe("admission_refused preflight")
  expect(readdirSync(folder)).toHaveLength(2)
  publish(join(folder, FILES.answer), JSON.stringify(GOOD))
  expect(await work).toEqual(GOOD)
  expect(bridge.receipts()).toEqual([
    { turn: 1, promptSha256, replySha256: createHash("sha256").update(GOOD.text).digest("hex") }
  ])

  const next = filesOf(2)
  const second = ask(bridge)
  await appears(join(folder, next.ready))
  publish(join(folder, next.answer), JSON.stringify(GOOD))
  expect(await second).toEqual(GOOD)
  // Two turns were allowed, so a third prompt is never written.
  expect(await endOf(ask(bridge))).toBe("admission_refused preflight")
  expect(existsSync(join(folder, filesOf(3).prompt))).toBe(false)
})

test("an answer in any other form ends the turn, and nothing more is asked", async () => {
  const { effort: _, ...incomplete } = GOOD
  const cases: Array<[end: string, content: unknown]> = [
    ["model_mismatch sent", { ...GOOD, model: "claude-opus-5-5" }],
    ["effort_mismatch sent", { ...GOOD, effort: "high" }],
    ["protocol_violation sent", incomplete],
    ["protocol_violation sent", { ...GOOD, account: "anything else" }],
    ["protocol_violation sent", { ...GOOD, text: " \n" }],
    ["protocol_violation sent", { ...GOOD, text: 1 }],
    ["protocol_violation sent", [GOOD]],
    ["protocol_violation sent", null],
    ["protocol_violation sent", "{ not JSON"]
  ]
  for (const [end, content] of cases) {
    const folder = scratch()
    const bridge = bridgeOn(folder)
    const work = endOf(ask(bridge))
    await appears(join(folder, FILES.ready))
    publish(join(folder, FILES.answer), typeof content === "string" ? content : JSON.stringify(content))
    expect([content, await work]).toEqual([content, end])
    expect(await endOf(ask(bridge))).toBe("admission_refused preflight")
    expect(bridge.receipts()).toEqual([])
    expect(existsSync(join(folder, filesOf(2).prompt))).toBe(false)
  }
})

test("a link is refused, and a writer that did not rename may still finish", async () => {
  const linked = scratch()
  const refused = endOf(ask(bridgeOn(linked)))
  await appears(join(linked, FILES.ready))
  const elsewhere = join(scratch(), "answer.json")
  writeFileSync(elsewhere, JSON.stringify(GOOD))
  symlinkSync(elsewhere, join(linked, FILES.answer))
  expect(await refused).toBe("protocol_violation sent")

  const slow = scratch()
  const work = ask(bridgeOn(slow, { settleMs: 10_000 }))
  await appears(join(slow, FILES.ready))
  const whole = JSON.stringify(GOOD)
  writeFileSync(join(slow, FILES.answer), whole.slice(0, 20))
  await Bun.sleep(30)
  writeFileSync(join(slow, FILES.answer), whole)
  expect(await work).toEqual(GOOD)
})

test("silence, a stop, a refused admission and an answer from before the question end the turn", async () => {
  expect(await endOf(ask(bridgeOn(scratch(), { answerMs: 20 })))).toBe("timeout sent")

  const stopped = scratch()
  const stop = new AbortController()
  const work = endOf(ask(bridgeOn(stopped), stop.signal))
  await appears(join(stopped, FILES.ready))
  stop.abort()
  expect(await work).toBe("cancelled sent")

  const closed = scratch()
  const refuse = (): Promise<void> => Promise.reject(new WorkerError("admission_refused"))
  expect(await endOf(ask(bridgeOn(closed), undefined, refuse))).toBe("admission_refused preflight")
  expect(readdirSync(closed)).toEqual([])

  const early = scratch()
  publish(join(early, FILES.answer), JSON.stringify(GOOD))
  expect(await endOf(ask(bridgeOn(early)))).toBe("protocol_violation preflight")
  expect(readdirSync(early)).toEqual([FILES.answer])
})

type Write = (prompt: string) => string
/** Does what the coordinator does, with a scripted reply in place of a model. */
async function drive(replies: readonly Write[], folder = scratch(), testProposals = false, state = scratch()) {
  const done = new AbortController()
  const coordinator = async (): Promise<void> => {
    for (const [at, reply] of replies.entries()) {
      if (!(await appears(join(folder, filesOf(at + 1).ready), done.signal))) return
      const ready = JSON.parse(readFileSync(join(folder, filesOf(at + 1).ready), "utf8"))
      const prompt = readFileSync(join(folder, ready.prompt), "utf8")
      expect(createHash("sha256").update(prompt).digest("hex")).toBe(ready.promptSha256)
      publish(join(folder, ready.answer), JSON.stringify({ model: ready.model, effort: ready.effort, text: reply(prompt) }))
    }
  }
  const work = coordinator()
  // A failure here also leaves the journey without its answer, so it is reported below and not as a stray rejection.
  work.catch(() => {})
  try {
    const result = await rehearse({
      folder: rehearsalFolder(folder), state, model: MODEL, answeredBy: "scripted stand-in", answerMs: 10_000, pollMs: 5,
      testProposals
    })
    await work
    return result
  } finally {
    done.abort()
  }
}
const limitTo = (limit: number): Write => (prompt) =>
  replyTo(prompt, [{ path: SLUG_PATH, kind: "edit", pairs: [[SLUG, limited(limit)]] }], "Slugs now have a limit.")
const raise: Write = (prompt) =>
  replyTo(prompt, [{ path: SLUG_PATH, kind: "edit", pairs: [[limitLine(40), limitLine(60)]] }], "The limit is now 60.")
const addLabel: Write = (prompt) => replyTo(prompt, [{ path: LABEL_PATH, kind: "create", content: LABEL }], "I added label.")
/** The right change with one more space, which nobody would see in a diff. */
const spaced: Write = (prompt) =>
  replyTo(prompt, [{ path: SLUG_PATH, kind: "edit", pairs: [[SLUG, `${limited(40).trimEnd()} \n`]] }], "Slugs now have a limit.")

test("the whole journey holds with scripted answers, and its result says that they were scripted", async () => {
  const folder = scratch()
  const result = await drive([limitTo(40), raise, addLabel], folder)
  expect(result).toMatchObject({ answeredBy: "scripted stand-in", claimed: { model: MODEL, effort: EFFORT }, restarts: 1 })
  expect(result.turns.map(({ revision, turn }) => [turn, revision])).toEqual([[1, 1], [2, 2], [3, 3]])
  expect(JSON.parse(readFileSync(join(folder, RESULT), "utf8"))).toEqual(result)
  const turns = Array.from({ length: TURNS }, (_, at) => Object.values(filesOf(at + 1))).flat()
  expect(readdirSync(folder).sort()).toEqual([RESULT, ...turns].sort())
})

test("anything else in the response folder ends the journey before the next prompt, and it stays there", async () => {
  for (const name of ["Library", ".hidden"]) {
    const folder = scratch()
    const stray: Write = (prompt) => {
      mkdirSync(join(folder, name))
      return limitTo(40)(prompt)
    }
    const end = await drive([stray, raise, addLabel], folder).then(() => "passed", (error: unknown) => String(error))
    expect(end).toContain(`not exact after turn 1. Unexpected ["${name}"], missing []`)
    expect(readdirSync(folder).sort()).toEqual([name, ...Object.values(FILES)].sort())
  }

  // The state of the host in the response folder is such an entry too, and then not even the first prompt goes out.
  const folder = scratch()
  const end = await drive([limitTo(40)], folder, false, folder).then(() => "passed", (error: unknown) => String(error))
  expect(end).toContain(`not exact after turn 0. Unexpected ["${HOME}"], missing []`)
  expect(readdirSync(folder)).toEqual([HOME])
})

test("a change that is not what was asked for fails the journey and leaves no result", async () => {
  for (const replies of [[limitTo(41)], [spaced], [limitTo(40), addLabel]]) {
    const folder = scratch()
    expect(await drive(replies, folder).then(() => "passed", () => "failed")).toBe("failed")
    expect(existsSync(join(folder, RESULT))).toBe(false)
    // The next prompt would cost money, so it is never written.
    expect(existsSync(join(folder, filesOf(replies.length + 1).prompt))).toBe(false)
  }
})

if (process.platform === "darwin") {
  test("the real helper fails the first change and passes both later ones, and only the last one gets a branch", async () => {
    const folder = scratch()
    const state = scratch()
    const result = await drive([limitTo(40), raise, addLabel], folder, true, state)
    // The coordinator finds the same files and the same result as in a run without tests, and one file more.
    expect(JSON.parse(readFileSync(join(folder, RESULT), "utf8"))).toEqual(result)
    expect(Object.keys(result).sort()).toEqual(["answeredBy", "base", "branch", "claimed", "commit", "restarts", "turns", "version"])
    const turns = Array.from({ length: TURNS }, (_, at) => Object.values(filesOf(at + 1))).flat()
    // The helper had another folder as HOME, so a cache of Bun is never between the answers.
    expect(readdirSync(folder).sort()).toEqual([RESULT, TESTED, ...turns].sort())

    const said = (counts: string): string => `${counts}. Bun tested an isolated copy of this exact proposal.`
    const wanted = [
      { status: "failed", summary: said("1 passed, 1 failed") },
      { status: "passed", summary: said("2 passed, 0 failed") },
      { status: "passed", summary: said("2 passed, 0 failed") }
    ]
    const digest = expect.stringMatching(/^[0-9a-f]{64}$/)
    expect(JSON.parse(readFileSync(join(folder, TESTED), "utf8"))).toEqual({
      version: 1, answeredBy: "scripted stand-in", bun: Bun.version, darwin: release(), testSha256: digest,
      tests: result.turns.map(({ candidate, revision, tree }, at) => ({ revision, candidate, tree, ...wanted[at], recordSha256: digest }))
    })
    expect(readdirSync(join(state, HOME, "app/proposals"))).toHaveLength(TURNS)
  }, 240_000)

  test("a change that this harness does not hold never reaches the helper", async () => {
    for (const reply of [limitTo(41), spaced]) {
      const folder = scratch()
      const state = scratch()
      expect(await drive([reply], folder, true, state).then(() => "passed", () => "failed")).toBe("failed")
      // The host did run here. The first step of every test is its record, which is on the disk before the helper exists.
      expect(existsSync(join(state, HOME, "logs/host.jsonl"))).toBe(true)
      expect(existsSync(join(state, HOME, "app/proposals"))).toBe(false)
      expect([RESULT, TESTED].filter((name) => existsSync(join(folder, name)))).toEqual([])
    }
  })
} else {
  test("without macOS a run with proposal tests asks for nothing", async () => {
    const folder = scratch()
    expect(await drive([limitTo(40)], folder, true).then(() => "passed", (error: unknown) => String(error))).toContain("need macOS")
    expect(readdirSync(folder)).toEqual([])
  })
}
