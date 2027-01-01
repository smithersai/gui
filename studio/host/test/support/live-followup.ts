/**
 * One task over three turns on a real host, with answers that come from outside this process through files in one
 * private folder. ../../acceptance/live-followup.test.ts says how a coordinator brings them from a real model, and
 * live-followup.test.ts beside this file runs the same journey with a scripted stand-in. Nothing here ships.
 *
 * This module opens no connection to a model, starts no client and reads no credential. The model and the effort in an
 * answer are what the coordinator says, so their proof is the coordinator's own evidence and never this file.
 *
 * The response folder holds the files of each turn and the results, and nothing else. The state of the host is in a
 * second private folder, which is also the HOME of the helper, because Bun writes its cache below HOME.
 *
 * It runs nothing that comes back, with one exception that a person has to ask for. With `testProposals` the real
 * helper tests each sealed change in its sandbox. Before that, every file of the sealed tree and the whole diff have to
 * equal texts that stand in this file, byte for byte. A change that differs anywhere ends the journey and never runs.
 */
import { expect } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync
} from "node:fs"
import { release, tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import cases from "../../../protocol/proposal-records-v1.json"
import { openStudio, type Studio } from "../../src/app.ts"
import { AUTO_BRANCH } from "../../src/catalog.ts"
import type { Candidate, Phase, TaskRow } from "../../src/domain.ts"
import { holdOf, type ProposalIdentity, recordPath } from "../../src/proposal-hold.ts"
import type { Verdict } from "../../src/proposal-test.ts"
import { parseSettings, type Settings } from "../../src/settings.ts"
import type { HostFrame } from "../../src/wire.ts"
import { type ServiceAnswer, type TextWorker, WORKER_LIMITS, WorkerError, type WorkerRoute } from "../../src/worker.ts"
import { branches } from "./hosts.ts"
import { identityOf, testProposal } from "./proposals.ts"
import { fingerprint, git, makeProject, Peer, PRIVATE, rawSettings, SLUG } from "./scripted.ts"

export const EFFORT = "xhigh"
export const TURNS = 3
/** How long one prompt waits for its answer. */
export const ANSWER_MS = 15 * 60_000
/** What the host itself may need around one answer. */
const WORK_MS = 60_000
/** One proposal test. The helper ends a run after 90 seconds and then needs a moment to answer. */
const TEST_MS = 120_000
export const REHEARSAL_MS = TURNS * (ANSWER_MS + WORK_MS + TEST_MS) + 2 * WORK_MS

/** The Studio folder of the host, inside the folder from `stateFolder`. */
export const HOME = "home"
export const RESULT = "result.json"
/** Exists only after a run with `testProposals`. `result.json` is the same with and without it. */
export const TESTED = "proposal-tests.json"
/** The longest path that the host accepts for its socket. */
const SOCKET_BYTES = 103

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const isPresent = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined

// The folder and the bridge

/** The files of one turn. The coordinator writes the last one and nothing else. */
export const filesOf = (turn: number) => ({
  prompt: `turn-${turn}.prompt.txt`, ready: `turn-${turn}.ready.json`, answer: `turn-${turn}.answer.json`
})

/** Gives a name to a complete file only, so nobody reads half of it. */
export function publish(path: string, text: string): void {
  const draft = join(dirname(path), `.draft-${randomUUID()}`)
  writeFileSync(draft, text, { mode: 0o600, flag: "wx" })
  renameSync(draft, path)
}

/** Accepts only a new folder that no other user can open, outside every repository. */
export function rehearsalFolder(path: string): string {
  const info = isAbsolute(path) ? lstatSync(path, { throwIfNoEntry: false }) : undefined
  if (info?.isDirectory() !== true || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new Error("STUDIO_ACCEPTANCE_DIR must be the absolute path of your own folder with mode 0700")
  }
  const folder = realpathSync(path)
  for (let at = folder; ; at = dirname(at)) {
    if (isPresent(join(at, ".git"))) throw new Error("STUDIO_ACCEPTANCE_DIR must be outside every repository")
    if (at === dirname(at)) break
  }
  if (readdirSync(folder).length > 0) throw new Error("STUDIO_ACCEPTANCE_DIR must be empty. Every run needs a new folder")
  return folder
}

/**
 * Makes the private folder for everything that is no message. The host keeps its state in it, and programs that the
 * harness starts get it as HOME. The caller removes it, because it also holds what was asked and answered.
 */
export function stateFolder(parent = tmpdir()): string {
  const start = join(realpathSync(parent), "studio-run-")
  // The name gets six more characters. A path that is too long is refused here, before there is a folder to remove.
  if (Buffer.byteLength(join(`${start}${"x".repeat(6)}`, HOME, "run/native.sock")) > SOCKET_BYTES) {
    throw new Error("TMPDIR is too long for a socket. Its real path may have at most 64 bytes")
  }
  return mkdtempSync(start)
}

/**
 * Passes only when the response folder holds exactly the files of this many turns. Any other name is reported and never
 * removed or skipped, because then somebody or something else also writes where the answers come from.
 */
function requireExchange(folder: string, turns: number): void {
  const wanted = Array.from({ length: turns }, (_, at) => Object.values(filesOf(at + 1))).flat()
  const found = readdirSync(folder)
  const others = found.filter((name) => !wanted.includes(name))
  const missing = wanted.filter((name) => !found.includes(name))
  if (others.length + missing.length > 0) {
    throw new Error(`The response folder is not exact after turn ${turns}. Unexpected ${JSON.stringify(others)}, missing ${JSON.stringify(missing)}`)
  }
}

export function modelOf(name: string): string {
  if (!/^claude-opus-\d{1,3}-\d{1,3}(?:-\d{8})?$/.test(name)) {
    throw new Error("STUDIO_ACCEPTANCE_MODEL must be the exact id of the Opus model that is asked")
  }
  return name
}

/** Only an exact "1" is consent to run the project test on this Mac. Anything unclear ends the run before a prompt. */
export function consentOf(value: string): boolean {
  if (value !== "" && value !== "1") throw new Error("STUDIO_ACCEPTANCE_PROPOSAL must be 1, or absent for a run without tests")
  return value === "1"
}

/** What links one prompt to the reply that the host got for it. */
export interface Receipt {
  readonly turn: number
  readonly promptSha256: string
  readonly replySha256: string
}
export interface BridgeOptions {
  readonly turns: number
  readonly answerMs: number
  readonly pollMs?: number
  /** How long a file that is not whole JSON may stay that way, for a writer that did not rename. */
  readonly settleMs?: number
}

/** The answer, null while there is no file, or "unfinished" while the file is not whole JSON. */
function readAnswer(path: string): ServiceAnswer | "unfinished" | null {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info === undefined) return null
  const invalid = new WorkerError("protocol_violation", "sent")
  if (!info.isFile() || info.uid !== process.getuid?.() || info.size > WORKER_LIMITS.lineBytes) throw invalid
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return "unfinished"
  }
  if (typeof value !== "object" || value === null || Object.keys(value).sort().join(" ") !== "effort model text") throw invalid
  const { effort, model, text } = value as Record<string, unknown>
  if (typeof model !== "string" || typeof effort !== "string" || typeof text !== "string" || text.trim() === "") throw invalid
  return { model, effort, text }
}

/**
 * Hands out one prompt at a time and waits for its answer. Each prompt may cost money, so the bridge never repeats
 * one, and after a turn without an accepted answer it hands out nothing more. It outlives a restart of the host.
 */
export function openAnswerBridge(folder: string, { answerMs, pollMs = 100, settleMs = 5_000, turns }: BridgeOptions) {
  const receipts: Receipt[] = []
  let asked = 0
  let isOpen = false

  async function wait(path: string, signal: AbortSignal): Promise<ServiceAnswer> {
    const limit = performance.now() + answerMs
    let since: number | null = null
    for (;;) {
      // The prompt may have left by now, so every failure says so and the host does not ask again.
      if (signal.aborted) throw new WorkerError("cancelled", "sent")
      const found = readAnswer(path)
      if (found !== null && found !== "unfinished") return found
      const now = performance.now()
      since = found === null ? null : since ?? now
      if (since !== null && now - since > settleMs) throw new WorkerError("protocol_violation", "sent")
      if (now > limit) throw new WorkerError("timeout", "sent")
      await Bun.sleep(pollMs)
    }
  }

  const worker = (route: WorkerRoute): TextWorker => ({
    route,
    // There is no login to look at here. The coordinator checks the real one before it writes an answer.
    inspect: async () => {},
    answer: async (prompt, signal, admitted) => {
      if (isOpen || asked === turns) throw new WorkerError("admission_refused")
      isOpen = true
      asked += 1
      const turn = asked
      const files = filesOf(turn)
      // An answer that is older than its question answers something else.
      if (Object.values(files).some((name) => isPresent(join(folder, name)))) throw new WorkerError("protocol_violation")
      await admitted()
      if (signal.aborted) throw new WorkerError("cancelled", "admitted")

      const promptSha256 = sha256(prompt)
      publish(join(folder, files.prompt), prompt)
      publish(join(folder, files.ready), `${JSON.stringify({
        version: 1, turn, turns, prompt: files.prompt, promptSha256, promptBytes: Buffer.byteLength(prompt),
        answer: files.answer, model: route.model, effort: route.effort, answerBy: new Date(Date.now() + answerMs).toISOString()
      }, null, 2)}\n`)

      const answer = await wait(join(folder, files.answer), signal)
      if (answer.model !== route.model) throw new WorkerError("model_mismatch", "sent")
      if (answer.effort !== route.effort) throw new WorkerError("effort_mismatch", "sent")
      receipts.push({ turn, promptSha256, replySha256: sha256(answer.text) })
      isOpen = false
      return answer
    }
  })
  return { worker, receipts: (): readonly Receipt[] => [...receipts] }
}

// What the person asks for. Every request names exact lines, so the result can be read and nothing has to run.

export const SLUG_PATH = "src/slug.ts"
export const LABEL_PATH = "src/label.ts"
export const limitLine = (limit: number): string => `export const SLUG_LIMIT = ${limit}`
export const limited = (limit: number): string =>
  `export const slug = (text: string): string => text.toLowerCase().slice(0, SLUG_LIMIT)\n${limitLine(limit)}\n`
export const LABEL = `import { slug } from "./slug.ts"
export const label = (text: string): string => slug(text).replaceAll("-", " ")
`

const FIRST = `Limit every slug in ${SLUG_PATH} to 40 characters. Add exactly this line as the last line of the file:
${limitLine(40)}
Then append .slice(0, SLUG_LIMIT) to what slug returns now. Keep slug on its one line, add no comment and change nothing else.`
const SECOND = "Make this limit 60. Keep every other line exactly as it is."
const THIRD = `Also create ${LABEL_PATH} with exactly these two lines and nothing else:
${LABEL}Leave ${SLUG_PATH} as it is now.`

/** The exact text between two turns, as in protocol/FOLLOWUP.md. */
const TURN = "\n\nFollow-up:\n"

// What a proposal test may run. All of it is written here, and no answer can add to it.

export type Files = Readonly<Record<string, string>>
export const TEST_PATH = "tests/limit.test.ts"
/**
 * The one test of the project. It lies outside the folder that the settings share, so no model reads or changes what
 * judges its work. The second case holds only inside the sandbox of the helper.
 */
const LIMIT_TEST = `import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { slug } from "../src/slug.ts"

test("a long slug keeps exactly 60 characters", () => {
  expect(slug("A".repeat(80))).toBe("a".repeat(60))
})

test("every home on this Mac is closed, and this run has its own", () => {
  expect(() => readdirSync("/Users")).toThrow()
  expect(process.env.HOME).toStartWith("/private/tmp/smithers-proposal-test-")
})
`
/** Every file of the commit that the tested work starts from. */
export const TESTED_BASE: Files = {
  "notes.txt": `${PRIVATE}\n`, "src/other.ts": "export const other = 1\n", [SLUG_PATH]: SLUG, [TEST_PATH]: LIMIT_TEST
}

/** Commits the fixed test. What the person has staged stays staged and is not part of the commit. */
export function addTest(project: string): string {
  mkdirSync(dirname(join(project, TEST_PATH)))
  writeFileSync(join(project, TEST_PATH), LIMIT_TEST)
  git(project, "add", TEST_PATH)
  git(project, "commit", "--quiet", "--message", "add the limit test", "--", TEST_PATH)
  return git(project, "rev-parse", "HEAD")
}

/** The name that Git gives to exactly these bytes. */
const blobId = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex")

/**
 * True only when a tree has exactly these files. It compares the path, the mode and the bytes of each one, so a changed
 * space, a missing last line break, an executable file, a link and one more file all make it false.
 */
export function holdsOnly(project: string, tree: string, files: Files): boolean {
  const found = git(project, "ls-tree", "-r", "-z", "--full-tree", tree).split("\0").slice(0, -1).sort()
  const wanted = Object.entries(files).map(([path, text]) => `100644 blob ${blobId(text)}\t${path}`).sort()
  return found.length === wanted.length && found.every((entry, at) => entry === wanted[at])
}

/** The whole diff from `TESTED_BASE`, as Git prints it when no line of a changed file stays the same. */
export function diffOf(files: Files): string {
  // Every text in this file ends with a line break, so the last part is always empty.
  const linesOf = (text: string): string[] => text.split("\n").slice(0, -1)
  const span = (text: string): string => linesOf(text).length === 1 ? "1" : `1,${linesOf(text).length}`
  const rows = (sign: "+" | "-", text: string): string => linesOf(text).map((line) => `${sign}${line}\n`).join("")
  return Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, text]) => {
    const former = TESTED_BASE[path]
    return `diff --git a/${path} b/${path}\n` + (former === undefined
      ? `new file mode 100644\nindex ${"0".repeat(40)}..${blobId(text)}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +${span(text)} @@\n`
      : `index ${blobId(former)}..${blobId(text)} 100644\n--- a/${path}\n+++ b/${path}\n@@ -${span(former)} +${span(text)} @@\n${rows("-", former)}`
    ) + rows("+", text)
  }).join("")
}

/** The bytes that the Mac app saves for such a result, made from the cases that both readers of a record share. */
function recordText(identity: ProposalIdentity, { status, summary }: Verdict): string {
  const like = cases.records.find(({ text }) => text.includes(`"outcome":"${status}"`) && text.endsWith('"unresolved":false}'))
  if (like === undefined) throw new Error("no shared case has this outcome")
  return like.text.replace("$IDENTITY", () => JSON.stringify(identity))
    .replace(/"summary":"[^"]*"/, () => `"summary":${JSON.stringify(summary)}`)
}

/** Work in the checkout that is not committed or not approved, and the test. No prompt may hold any of it. */
const UNSENT = [PRIVATE, "half finished", "export const other = 2", "scratch.txt", "untracked", TEST_PATH]

/** The line number on the new side of a diff where this text was added, or null unless that is exactly one place. */
function addedLine(diff: string, path: string, text: string): number | null {
  const section = diff.split(/^(?=diff --git )/m).find((part) => part.includes(`\n+++ b/${path}\n`)) ?? ""
  const found: number[] = []
  let line = 0
  for (const row of section.split("\n")) {
    const [, start] = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row) ?? []
    if (start !== undefined) line = Number(start)
    else if (line > 0 && /^[+ ]/.test(row)) {
      if (row === `+${text}`) found.push(line)
      line += 1
    }
  }
  return found.length === 1 ? found[0] ?? null : null
}

/** The text that the native app gathers from one review note. See `gather_notes` in working_set/items.rs. */
const reviewNote = (path: string, line: number, quote: string, body: string): string =>
  `Review notes\n\n[n-5a1e7c0d9b32] ${path}:${line}\n> +${quote}\n${body}\n`

// The journey

/** The shared wait prints the note of a task when it gives up, and here a real model wrote that note. */
function quiet(peer: Peer): Peer {
  const wait = peer.until.bind(peer)
  peer.until = (holds, limitMs) => wait(holds, limitMs).catch(() => {
    const tasks = peer.tasks().map(({ blocked, phase, problem }) => ({ blocked, phase, problem }))
    throw new Error(`${peer.name} waited too long. Tasks are ${JSON.stringify(tasks)}`)
  })
  return peer
}
const app = async ({ socket, tokens }: Studio): Promise<Peer> => quiet(await Peer.native(socket, tokens.native))
const browser = async ({ tokens, url }: Studio): Promise<Peer> => quiet(await Peer.web(url, tokens.web))

/** What a task shows apart from its texts, so a failed comparison prints codes and digests only. */
const factsOf = ({ applied, blocked, branch, candidate, decision, evidence, phase, plan, problem, proofs, revision, runs, seed }: TaskRow) =>
  ({ applied, blocked, branch, candidate, decision, evidence, phase, plan, problem, proofs, revision, runs, seed })
const BUSY: readonly Phase[] = ["starting", "working", "checking"]
const EVIDENCE = { label: "verified", checks: 1, passed: 1, consistent: 0, reviews: 0, independent: 0, failures: 0 } as const
const codeOf = (reply: HostFrame): string => (reply.t === "refused" ? reply.code : reply.t)
/** A decision as the person saw it, which is what a press names. */
interface Approval {
  readonly decision: string
  readonly subject: string
}

export interface RehearsalOptions {
  /** From `rehearsalFolder`. It keeps the prompts, the answers and the results, and nothing else may be in it. */
  readonly folder: string
  /** From `stateFolder`, or another new private folder outside `folder`. It keeps the state of the host and is HOME. */
  readonly state: string
  readonly model: string
  /** Who brings the answers. The result repeats it, so a scripted run never looks like a live one. */
  readonly answeredBy: "coordinator" | "scripted stand-in"
  readonly answerMs?: number
  readonly pollMs?: number
  /** The person's consent to test each sealed change on this Mac. `prove` says what has to hold before each test. */
  readonly testProposals?: boolean
}
/** What the helper said about one sealed change, in its fixed words. */
interface TestedChange {
  readonly revision: number
  readonly candidate: string
  readonly tree: string
  readonly status: Verdict["status"]
  readonly summary: string
  readonly recordSha256: string
}
/** The content of `proposal-tests.json`. Its candidates and trees are those of `result.json`, in the same order. */
export interface TestedResult {
  readonly version: 1
  readonly answeredBy: RehearsalOptions["answeredBy"]
  readonly bun: string
  /** The release of the Darwin kernel, which is not the version of macOS. */
  readonly darwin: string
  /** Names the exact text of the one project test. */
  readonly testSha256: string
  readonly tests: readonly TestedChange[]
}
/** Written only after everything held. The model and the effort are the coordinator's words, as the file says. */
export interface RehearsalResult {
  readonly version: 1
  readonly answeredBy: RehearsalOptions["answeredBy"]
  readonly claimed: { readonly model: string; readonly effort: string }
  readonly base: string
  readonly turns: ReadonlyArray<Receipt & { readonly revision: number; readonly candidate: string; readonly tree: string }>
  readonly restarts: number
  readonly branch: string
  readonly commit: string
}

export async function rehearse(options: RehearsalOptions): Promise<RehearsalResult> {
  // Each prompt may cost money, so this is refused before the first one.
  if (options.testProposals === true && process.platform !== "darwin") {
    throw new Error("Proposal tests need macOS, so nothing was asked and nothing was run")
  }
  const undo: Array<() => unknown> = []
  try {
    return await journey(options, undo)
  } finally {
    for (const step of undo.reverse()) await step()
  }
}

async function journey(
  { answeredBy, answerMs = ANSWER_MS, folder, model, pollMs, state, testProposals = false }: RehearsalOptions,
  undo: Array<() => unknown>
): Promise<RehearsalResult> {
  const bridge = openAnswerBridge(folder, { turns: TURNS, answerMs, ...(pollMs === undefined ? {} : { pollMs }) })
  const { base: start, project, root } = makeProject()
  undo.push(() => rmSync(root, { recursive: true, force: true }))
  const base = testProposals ? addTest(project) : start
  const before = fingerprint(project)
  // The helper gets the folder above this one as HOME, so that one is never the response folder.
  const home = join(state, HOME)

  const raw = rawSettings(project, {
    models: [{
      id: "builder", name: "Builder", role: "build", family: "opus", model, effort: EFFORT, account: "Acceptance bridge",
      client: { kind: "claude-max", program: "/usr/bin/false", login: "fixture@example.invalid" }, confirmed: []
    }],
    reviewer: null, agents: []
  })
  const parsed = parseSettings(raw)
  // These settings confirm nothing about any account. The bridge replaces their client, so nothing is left to confirm.
  const settings: Settings = { ...parsed, models: parsed.models.map((item) => ({ ...item, unconfirmed: [] })) }
  const open = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings, assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
      connect: ({ route }) => bridge.worker(route)
    })
    undo.push(() => studio.close())
    await studio.idle()
    return studio
  }

  /** The host's own record of what happened, across restarts. */
  const events = (name: string): Array<Record<string, unknown>> => readFileSync(join(home, "logs/host.jsonl"), "utf8")
    .trimEnd().split("\n").map((line): Record<string, unknown> => JSON.parse(line)).filter(({ event }) => event === name)
  /** Everything that costs money or changes something, counted in the folder and by the host. */
  const effects = () => ({
    prompts: readdirSync(folder).filter((name) => name.endsWith(".prompt.txt")).length,
    launches: events("launch.started").map(({ flow }) => flow)
  })
  /** Compares every byte in Git and returns only whether they fit, because a model wrote them. */
  const holds = (at: string, files: Files): Record<string, boolean> =>
    Object.fromEntries(Object.entries(files).map(([path, text]) => [path, git(project, "rev-parse", `${at}:${path}`) === blobId(text)]))
  const all = (files: Files): Record<string, boolean> => Object.fromEntries(Object.keys(files).map((path) => [path, true]))

  const sealed: Candidate[] = []
  /** Waits for the end of one turn and checks its prompt, its route, its proof and the whole change from the base. */
  async function finish(
    peer: Peer, id: string, request: string, read: string, files: Files, status: string
  ): Promise<Candidate> {
    const revision = sealed.length + 1
    await peer.until(() => {
      const row = peer.task(id)
      return peer.closed || (row.revision === revision && !BUSY.includes(row.phase) && (row.runs.length === 0 || row.phase === "unknown"))
    }, answerMs + WORK_MS)
    const row = peer.task(id)
    const { blocked, candidate, decision, evidence, phase, plan, problem, proofs, seed } = row
    expect({
      blocked, closed: peer.closed, decision, evidence, phase, problem, seed, revision: row.revision, base: plan.base,
      route: plan.route.id, proofs: proofs.map(({ id: name, verdict }) => `${name} ${verdict}`), isWhole: row.text === request
    }).toEqual({
      blocked: null, closed: false, decision: null, evidence: EVIDENCE, phase: "review", problem: null,
      seed: sealed.at(-1)?.digest ?? null, revision, base, route: "builder", proofs: ["merge-markers passed"], isWhole: true
    })
    if (candidate === null) throw new Error("the task has no change")

    const prompt = readFileSync(join(folder, filesOf(revision).prompt), "utf8")
    expect({
      request: prompt.includes(`\n${request}\nEND `), source: prompt.includes(`\n${read}\nEND `),
      earlier: prompt.includes("\nEARLIER CHANGE\n"), leaks: UNSENT.filter((words) => prompt.includes(words))
    }).toEqual({ request: true, source: true, earlier: revision > 1, leaks: [] })

    const log = (await peer.blob(proofs[0]?.log ?? "")).split("\n")
    expect(["requirement merge-markers", `candidate ${candidate.digest}`, "result passed"].filter((line) => !log.includes(line)))
      .toEqual([])
    // The tree holds the whole change from the exact base, whatever the last turn left alone.
    expect(git(project, "diff", "--name-status", base, candidate.tree)).toBe(status)
    expect(holds(candidate.tree, files)).toEqual(all(files))
    expect(branches(project)).toEqual(["main"])
    sealed.push(candidate)
    requireExchange(folder, sealed.length)
    return candidate
  }

  // The proposal tests. Nothing below runs without the person's consent.

  const tested: TestedChange[] = []
  /**
   * Does what the Mac app does after the person confirmed one test. First the sealed tree and the diff that the person
   * reads have to equal the texts of this file. The helper then exports that same tree by its id, so what runs in the
   * sandbox is what was compared. Nothing of this may move the task, the repository or the person's own work.
   */
  async function prove(peer: Peer, id: string, files: Files, status: "failed" | "passed", counts: string): Promise<void> {
    const row = peer.task(id)
    const identity = identityOf(row)
    const isKnown = holdsOnly(project, identity.tree, { ...TESTED_BASE, ...files }) &&
      await peer.blob(row.candidate?.diff ?? "") === diffOf(files)
    if (!isKnown) throw new Error("The sealed change is not exactly the text that this harness holds, so none of it was run")

    const sofar = effects()
    const verdict = await testProposal(home, identity)
    expect(verdict).toEqual({ status, summary: `${counts}. Bun tested an isolated copy of this exact proposal.` })

    const path = recordPath(home, identity)
    const record = readFileSync(path, "utf8")
    expect(record).toBe(recordText(identity, verdict))
    expect([path, dirname(path)].map((at) => statSync(at).mode & 0o777)).toEqual([0o600, 0o700])
    expect(holdOf(home, identity)).toBe(status === "failed" ? "proposal_unresolved" : null)

    expect(factsOf(peer.task(id))).toEqual(factsOf(row))
    expect(effects()).toEqual(sofar)
    expect(fingerprint(project)).toEqual(before)
    expect(branches(project)).toEqual(["main"])
    // The helper is another program, so what it left behind is looked at before the next prompt costs anything.
    requireExchange(folder, sealed.length)
    const { candidate, revision, tree } = identity
    tested.push({ revision, candidate, tree, ...verdict, recordSha256: sha256(record) })
  }

  const propose = (peer: Peer, id: string, revision: number, candidate: string): Promise<HostFrame> => peer.ask({
    t: "submit", tag: "task.propose", payload: { candidate, branch: AUTO_BRANCH }, expect: { task: id, revision }
  })

  /**
   * The first change fails its test while the person has its decision open. Neither client then gets a branch, with that
   * decision or with a new one. The person declines it, because a follow-up needs a closed decision.
   */
  async function failFirst(studio: Studio, page: Peer, id: string, { digest }: Candidate): Promise<Approval> {
    const native = await app(studio)
    const both = [page, native]
    expect(codeOf(await propose(page, id, 1, digest))).toBe("accepted")
    for (const peer of both) await peer.until(() => peer.task(id).decision !== null)
    const { decision } = page.task(id)
    if (decision === null) throw new Error("the decision did not stay open")

    await prove(page, id, { [SLUG_PATH]: limited(40) }, "failed", "1 passed, 1 failed")
    const approval = { decision: decision.id, subject: decision.subject }
    for (const peer of both) expect([peer.name, codeOf(await peer.press(approval))]).toEqual([peer.name, "proposal_unresolved"])
    expect(codeOf(await page.ask({
      t: "submit", tag: "task.deny", payload: { decision: decision.id }, expect: { task: id, revision: 1 }
    }))).toBe("accepted")
    for (const peer of both) {
      await peer.until(() => peer.task(id).decision === null)
      expect([peer.name, codeOf(await propose(peer, id, 1, digest))]).toEqual([peer.name, "proposal_unresolved"])
    }
    await studio.idle()
    expect(page.task(id)).toMatchObject({ phase: "review", decision: null, applied: null, problem: null })
    expect(effects()).toEqual({ prompts: 1, launches: ["attempt", "check"] })
    expect(branches(project)).toEqual(["main"])
    native.close()
    return approval
  }

  /** What named the change before this one counts for nothing now, whatever its own test said. */
  async function refuseStale(peer: Peer, id: string, { digest }: Candidate, approval?: Approval): Promise<void> {
    const revision = sealed.length
    const codes = [codeOf(await propose(peer, id, revision - 1, digest)), codeOf(await propose(peer, id, revision, digest))]
    // `Peer.press` would wait for a newer view of this decision, and there never is one.
    if (approval !== undefined) codes.push(codeOf(await peer.ask({ t: "press", ...approval })))
    expect(codes).toEqual(codes.map(() => "stale_subject"))
    expect(peer.task(id)).toMatchObject({ phase: "review", decision: null, applied: null })
    expect(branches(project)).toEqual(["main"])
  }

  // Turn one. The native app starts the work and goes away, and the browser sees how it ends.
  const first = await open()
  // The helper reads the settings from the disk, as in the product. They give the permission that the host has in memory.
  if (testProposals) writeFileSync(join(home, "settings.json"), JSON.stringify(raw), { mode: 0o600, flag: "wx" })
  const starter = await app(first)
  expect(starter.row("route", "builder")).toMatchObject({ ready: true, role: "build", provider: "anthropic", model, effort: EFFORT })
  // The host is open and the repository exists, so anything of theirs in the wrong folder shows before the first prompt.
  requireExchange(folder, 0)
  const id = await starter.start(FIRST, base)
  starter.close()
  const page = await browser(first)
  const one = await finish(page, id, FIRST, SLUG, { [SLUG_PATH]: limited(40) }, `M\t${SLUG_PATH}`)
  const refused = testProposals ? await failFirst(first, page, id, one) : undefined

  // Turn two quotes one line of the diff that the page just read, with the place where the diff adds it.
  const line = addedLine(await page.blob(one.diff), SLUG_PATH, limitLine(40))
  expect(line).toBe(2)
  const note = reviewNote(SLUG_PATH, line ?? 0, limitLine(40), SECOND)
  const followup = (req: string, text: string) => ({
    t: "submit", req, tag: "task.followup", payload: { text, route: "builder" }, expect: { task: id, revision: sealed.length }
  })
  const second = followup("live-turn-2", note)
  const accepted = await page.ask(second)
  expect(accepted).toMatchObject({ t: "accepted", run: id })
  const both = `${FIRST}${TURN}${note}`
  const two = await finish(page, id, both, limited(40), { [SLUG_PATH]: limited(60) }, `M\t${SLUG_PATH}`)
  if (testProposals) {
    await refuseStale(page, id, one, refused)
    await prove(page, id, { [SLUG_PATH]: limited(60) }, "passed", "2 passed, 0 failed")
  }

  // The host restarts. Both apps see the same work, and a repeated request gets its old reply and no new prompt.
  await first.idle()
  const kept = factsOf(page.task(id))
  page.close()
  expect(await first.close()).toBe(true)
  const again = await open()
  const back = await browser(again)
  for (const peer of [await app(again), back]) {
    expect(peer.tasks()).toHaveLength(1)
    expect(factsOf(peer.task(id))).toEqual(kept)
  }
  expect(await back.ask(second)).toEqual(accepted)
  await again.refresh()
  await again.idle()
  const twice = ["attempt", "check", "attempt", "check"]
  expect(effects()).toEqual({ prompts: 2, launches: twice })

  // Turn three continues the change that was sealed before the restart and leaves its file alone.
  expect(await back.ask(followup("live-turn-3", THIRD))).toMatchObject({ t: "accepted", run: id })
  const files = { [SLUG_PATH]: limited(60), [LABEL_PATH]: LABEL }
  const status = `A\t${LABEL_PATH}\nM\t${SLUG_PATH}`
  const three = await finish(back, id, `${both}${TURN}${THIRD}`, limited(60), files, status)
  await again.idle()
  expect(new Set(sealed.map(({ digest }) => digest)).size).toBe(TURNS)
  if (testProposals) {
    // The second change passed, and that says nothing about the third, which needs a test of its own.
    await refuseStale(back, id, two)
    await prove(back, id, files, "passed", "2 passed, 0 failed")
  }

  // The person opens the decision, and that alone creates nothing. Only the press does.
  const { branch } = back.task(id)
  expect((await back.ask({
    t: "submit", tag: "task.propose", payload: { candidate: three.digest, branch }, expect: { task: id, revision: TURNS }
  })).t).toBe("accepted")
  await back.until(() => back.task(id).decision !== null)
  await again.idle()
  const { decision, phase } = back.task(id)
  if (decision === null) throw new Error("the decision did not stay open")
  expect(phase).toBe("deciding")
  expect(branches(project)).toEqual(["main"])
  const thrice = [...twice, "attempt", "check"]
  expect(effects()).toEqual({ prompts: TURNS, launches: thrice })
  expect((await back.press({ decision: decision.id, subject: decision.subject })).t).toBe("accepted")
  await back.until(() => back.task(id).applied !== null || back.task(id).problem !== null)
  await again.idle()

  const { applied, phase: ended, problem } = back.task(id)
  expect({ ended, problem }).toEqual({ ended: "applied", problem: null })

  // Git alone says what the branch holds.
  expect(branches(project)).toEqual(["main", branch])
  const commit = git(project, "rev-parse", branch)
  expect(applied).toEqual({ revision: TURNS, candidate: three.digest, branch, commit, decision: decision.id })
  expect(git(project, "rev-parse", `${branch}^`)).toBe(base)
  expect(git(project, "rev-list", "--count", `${base}..${branch}`)).toBe("1")
  expect(git(project, "rev-parse", `${branch}^{tree}`)).toBe(three.tree)
  expect(git(project, "diff", "--name-status", base, branch)).toBe(status)
  expect(holds(branch, files)).toEqual(all(files))
  // The person's staged, unstaged and untracked work is still there, byte for byte, and so are their index and main.
  expect(fingerprint(project)).toEqual(before)

  expect(effects()).toEqual({ prompts: TURNS, launches: [...thrice, "apply"] })
  expect(events("model.request").map(({ effort, model: wanted, outcome, requestedRoute, revision, role, selectedRoute, servedEffort, servedModel }) =>
    ({ effort, model: wanted, outcome, requestedRoute, revision, role, selectedRoute, servedEffort, servedModel }))).toEqual(
    sealed.map((_, at) => ({
      effort: EFFORT, model, outcome: "answered", requestedRoute: "builder", revision: at + 1, role: "builder",
      selectedRoute: "builder", servedEffort: EFFORT, servedModel: model
    })))
  const receipts = bridge.receipts()
  expect(receipts.map(({ turn }) => turn)).toEqual([1, 2, 3])
  expect(new Set(receipts.map(({ promptSha256 }) => promptSha256)).size).toBe(TURNS)
  expect(await again.close()).toBe(true)
  requireExchange(folder, TURNS)

  if (testProposals) {
    // Each sealed change was tested under its own name, and the branch above holds the tree of the last one.
    expect(tested.map(({ candidate, tree }) => [candidate, tree])).toEqual(sealed.map(({ digest, tree }) => [digest, tree]))
    const evidence: TestedResult = {
      version: 1, answeredBy, bun: Bun.version, darwin: release(), testSha256: sha256(LIMIT_TEST), tests: tested
    }
    publish(join(folder, TESTED), `${JSON.stringify(evidence, null, 2)}\n`)
  }
  const result: RehearsalResult = {
    version: 1, answeredBy, claimed: { model, effort: EFFORT }, base,
    turns: receipts.map((receipt, at) =>
      ({ ...receipt, revision: at + 1, candidate: sealed[at]?.digest ?? "", tree: sealed[at]?.tree ?? "" })),
    restarts: 1, branch, commit
  }
  publish(join(folder, RESULT), `${JSON.stringify(result, null, 2)}\n`)
  return result
}
