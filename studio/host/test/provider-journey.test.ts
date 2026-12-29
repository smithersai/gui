/**
 * One whole task with a real model answer and a real check on Cloudflare, from the request to the branch.
 * It is skipped unless a coordinator turns it on, because both cost money.
 *
 *   folder=$(mktemp -d)    # mode 0700, outside every repository, used once, a real path of at most 82 bytes for the socket
 *   STUDIO_TEST_CFBOX=/absolute/path/to/cfbox STUDIO_ACCEPTANCE_DIR="$folder" STUDIO_ACCEPTANCE_MODEL=claude-opus-5-6 \
 *     bun --no-install test ./test/provider-journey.test.ts
 *
 * What the coordinator does
 * 1. Waits for `prompt.txt` in the folder. It appears once and complete, after the host admitted the run.
 * 2. Sends exactly that text once to the model of STUDIO_ACCEPTANCE_MODEL at effort xhigh, without tools.
 * 3. Checks the model and the effort in the metadata of the service, not in what was asked for.
 * 4. Writes {"model", "effort", "text"} to another name in the folder and renames it to `answer.json`. The
 *    test waits 180 seconds for it. `text` is the unchanged reply. Without a proven answer it writes nothing.
 * 5. Reads `home/` in the folder when something failed, and deletes the folder. It holds the prompt, the
 *    answer, the journal and the check log.
 *
 * What this test cannot see
 * - It starts no model client and knows no account, so who wrote the answer is the coordinator's evidence.
 *   The reply has to repeat a digest of this prompt, so an older answer is refused.
 * - cfbox has to work for this user with only HOME, PATH and TMPDIR. Its sign-in is not read or changed here.
 *
 * One run asks for one answer and starts one job. It never tries again, and a used folder is refused.
 * Failures print fixed words, codes and digests, and never a prompt, an answer, a log or a token.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync
} from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import type { TaskRow } from "../src/domain.ts"
import type { Settings } from "../src/settings.ts"
import { type ServiceAnswer, type TextWorker, WORKER_LIMITS, WorkerError, type WorkerRoute } from "../src/worker.ts"
import { branches } from "./support/hosts.ts"
import { fingerprint, git, makeProject, makeSettings, Peer, PRIVATE } from "./support/scripted.ts"

const TEST_MS = 300_000
const ANSWER_MS = 180_000
/** Leaves time to close the host, which also asks cfbox to stop a job that still runs. */
const WORK_MS = 270_000
setDefaultTimeout(TEST_MS)

const { STUDIO_ACCEPTANCE_DIR = "", STUDIO_ACCEPTANCE_MODEL = "", STUDIO_TEST_CFBOX = "" } = process.env
const ENABLED = STUDIO_ACCEPTANCE_DIR !== "" && STUDIO_TEST_CFBOX !== ""
const EFFORT = "xhigh"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PAGE = new Map([["/index.html", "<!doctype html><title>Studio</title>"]])
const [SOURCE, TESTS] = ["src/slug.ts", "tests/slug.test.ts"] as const
const LISTED = [SOURCE, TESTS]
const RUN = ["bun", "--no-install", "test", `./${TESTS}`]
const MINUTES = 3
const REQUEST = "Make slug in src/slug.ts remove whitespace at both ends, turn every other run of whitespace into one " +
  "hyphen and keep the result lowercase. Keep its name and its signature, and change nothing else."
/** The first test fails on the committed source. The second one passes there, so the source does load. */
const TEST_SOURCE = `import { expect, test } from "bun:test"
import { slug } from "../src/slug.ts"

test("words are joined by single hyphens", () => {
  expect(slug("Hello World")).toBe("hello-world")
  expect(slug("  Two \\t Green\\n Apples ")).toBe("two-green-apples")
})
test("one word only becomes lowercase", () => expect(slug("Smithers")).toBe("smithers"))
`

// The bridge to the coordinator

const PROMPT = "prompt.txt"
const ANSWER = "answer.json"
const HOME = "home"

/** Refuses a folder that others can open, that belongs to a repository or that an earlier run has used. */
function acceptanceFolder(path: string): string {
  const info = isAbsolute(path) ? lstatSync(path, { throwIfNoEntry: false }) : undefined
  if (info?.isDirectory() !== true || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("STUDIO_ACCEPTANCE_DIR must be the absolute path of a folder that only this user can open")
  }
  const folder = realpathSync(path)
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) throw new Error("STUDIO_ACCEPTANCE_DIR must be outside every repository")
    if (at === dirname(at)) break
  }
  if ([PROMPT, ANSWER, HOME].some((name) => existsSync(join(folder, name)))) {
    throw new Error("STUDIO_ACCEPTANCE_DIR was used before. Every run needs a new folder")
  }
  return folder
}

/** The answer as it was written, or null while there is none. */
function readAnswer(file: string): ServiceAnswer | null {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info === undefined) return null
  const invalid = new WorkerError("protocol_violation", "sent")
  if (!info.isFile() || info.uid !== process.getuid?.() || info.size > WORKER_LIMITS.lineBytes) throw invalid
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    // A writer that did not rename may still be busy, and a paid answer should not be lost over that.
    return null
  }
  if (typeof value !== "object" || value === null) throw invalid
  const { effort, model, text } = value as Record<string, unknown>
  if (typeof model !== "string" || typeof effort !== "string" || typeof text !== "string" || text.trim() === "") throw invalid
  return { model, effort, text }
}

function openBridge(folder: string) {
  let asked = 0
  const worker = (route: WorkerRoute): TextWorker => ({
    route,
    // There is no login to look at here. The coordinator checks the real one before it writes an answer.
    inspect: async () => {},
    answer: async (prompt, signal, admitted) => {
      asked += 1
      if (asked > 1) throw new WorkerError("admission_refused")
      await admitted()
      if (signal.aborted) throw new WorkerError("cancelled", "admitted")
      const draft = join(folder, `.${PROMPT}.${randomUUID()}`)
      writeFileSync(draft, prompt, { mode: 0o600, flag: "wx" })
      renameSync(draft, join(folder, PROMPT))

      // From here on the prompt may have left, so every failure says so and the host does not ask again.
      const limit = performance.now() + ANSWER_MS
      for (;;) {
        if (signal.aborted) throw new WorkerError("cancelled", "sent")
        const answer = readAnswer(join(folder, ANSWER))
        if (answer !== null) {
          if (answer.model !== route.model) throw new WorkerError("model_mismatch", "sent")
          if (answer.effort !== route.effort) throw new WorkerError("effort_mismatch", "sent")
          return answer
        }
        if (performance.now() > limit) throw new WorkerError("timeout", "sent")
        await Bun.sleep(100)
      }
    }
  })
  return { worker, asked: (): number => asked }
}

// The desk of a made-up person

/** Writes down each call and keeps a copy of its upload. Then the real client takes over this process. */
const recorder = (client: string): string => `#!/bin/sh
set -eu
here=\${0%/*}
printf '%s\\n' "$1 \${7-}" >> "$here/calls"
if [ "$1" = run ]; then cp -R "$8" "$here/sent"; fi
exec '${client.replaceAll("'", "'\\''")}' "$@"
`

async function desk() {
  if (!isAbsolute(STUDIO_TEST_CFBOX) || !existsSync(STUDIO_TEST_CFBOX)) {
    throw new Error("STUDIO_TEST_CFBOX must be the absolute path of the installed cfbox")
  }
  if (STUDIO_ACCEPTANCE_MODEL === "") throw new Error("STUDIO_ACCEPTANCE_MODEL must name the model that is asked")
  const folder = acceptanceFolder(STUDIO_ACCEPTANCE_DIR)
  const bridge = openBridge(folder)

  const { project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(project, "tests"))
  writeFileSync(join(project, TESTS), TEST_SOURCE)
  git(project, "add", TESTS)
  git(project, "commit", "--quiet", "--message", "tests", "--", TESTS)
  const base = git(project, "rev-parse", "HEAD")

  const tools = join(root, "tools")
  const runner = join(tools, "cfbox")
  mkdirSync(tools, { mode: 0o700 })
  writeFileSync(runner, recorder(STUDIO_TEST_CFBOX), { mode: 0o700 })

  const parsed = makeSettings(project, {
    repositories: [{
      id: "orchard", name: "Orchard", path: project, files: [SOURCE],
      checks: [{ id: "tests", runner, run: RUN, files: LISTED, minutes: MINUTES, confirmed: "send-listed-files-to-cloudflare" }]
    }],
    models: [{
      id: "builder", name: "Builder", role: "build", family: "opus", model: STUDIO_ACCEPTANCE_MODEL, effort: EFFORT,
      account: "Acceptance bridge", client: { kind: "claude-max", program: "/usr/bin/false", login: "fixture@example.invalid" },
      confirmed: []
    }],
    reviewer: null, agents: []
  })
  // These settings confirm nothing about any account. The bridge replaces their client, so nothing is left to confirm.
  const settings: Settings = { ...parsed, models: parsed.models.map((model) => ({ ...model, unconfirmed: [] })) }

  const home = join(folder, HOME)
  const open = async (): Promise<Studio> => {
    const studio = await openStudio({ home, settings, assets: PAGE, connect: ({ route }) => bridge.worker(route) })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  const jobs = (): string[] => {
    const path = join(tools, "calls")
    return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : []
  }
  /** The host's own record of what happened, across restarts. */
  const events = (name: string): Array<Record<string, unknown>> => readFileSync(join(home, "logs/host.jsonl"), "utf8")
    .trimEnd().split("\n").map((line): Record<string, unknown> => JSON.parse(line)).filter(({ event }) => event === name)
  /** Everything that costs money or changes something, counted by both sides. */
  const effects = () => ({ answers: bridge.asked(), jobs: jobs().length, launches: events("launch.started").map(({ flow }) => flow) })
  return {
    base, project, root, open, jobs, events, effects, sent: join(tools, "sent"),
    prompt: (): string => readFileSync(join(folder, PROMPT), "utf8")
  }
}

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
const factsOf = ({ applied, blocked, candidate, decision, evidence, phase, problem, proofs, revision, runs }: TaskRow) =>
  ({ applied, blocked, candidate, decision, evidence, phase, problem, proofs, revision, runs })
async function checkLog(peer: Peer, id: string): Promise<string> {
  const digest = peer.task(id).proofs.find((proof) => proof.id === "tests")?.log ?? null
  return digest === null ? "" : peer.blob(digest)
}

/** Runs the committed test on the committed source. Both are made up here, and no model has touched them. */
function runBefore(project: string, root: string): void {
  const clone = join(root, "before")
  git(root, "clone", "--quiet", "--no-hardlinks", project, clone)
  const { status, stderr, stdout } = spawnSync(process.execPath, RUN.slice(1), {
    cwd: clone, env: { PATH: "/usr/bin:/bin", HOME: root }, encoding: "utf8", timeout: 30_000
  })
  const output = stdout + stderr
  expect({ passed: status === 0, onePass: /\b1 pass\b/.test(output), oneFail: /\b1 fail\b/.test(output) })
    .toEqual({ passed: false, onePass: true, oneFail: true })
}

test.skipIf(!ENABLED)("a real answer fixes a failing test, Cloudflare proves it and a person makes the branch", async () => {
  const f = await desk()
  runBefore(f.project, f.root)
  const before = fingerprint(f.project)

  // The native app starts the work and goes away. The browser sees how it ends.
  const first = await f.open()
  const starter = await app(first)
  expect(starter.row("route", "builder")).toMatchObject({ ready: true, model: STUDIO_ACCEPTANCE_MODEL, effort: EFFORT })
  const id = await starter.start(REQUEST, f.base)
  starter.close()
  const page = await browser(first)
  await page.until(() => !["starting", "working", "checking"].includes(page.task(id).phase), WORK_MS)

  const log = await checkLog(page, id)
  const { blocked, candidate, evidence, phase, problem } = page.task(id)
  expect({ phase, problem, blocked, evidence, end: /^(?:exit code \d+|not finished after .*)$/m.exec(log)?.[0] ?? null }).toEqual({
    phase: "review", problem: null, blocked: null, end: "exit code 0",
    evidence: { label: "verified", checks: 2, passed: 2, consistent: 0, reviews: 0, independent: 0, failures: 0 }
  })
  await first.idle()

  // The host accepted one answer, and only with the model and the effort that were asked for.
  expect(f.events("model.request").map(({ effort, model, outcome, role, servedEffort, servedModel }) =>
    ({ effort, model, outcome, role, servedEffort, servedModel }))).toEqual([{
    role: "builder", outcome: "answered", model: STUDIO_ACCEPTANCE_MODEL, effort: EFFORT,
    servedModel: STUDIO_ACCEPTANCE_MODEL, servedEffort: EFFORT
  }])
  // The model read the request and one file. The person's other work and the test that judges it stayed out.
  const prompt = f.prompt()
  expect(prompt.includes(REQUEST)).toBe(true)
  expect([PRIVATE, "half finished", "export const other", "two-green-apples"].filter((words) => prompt.includes(words))).toEqual([])

  // The person can read which job ran, what it got and that both tests passed there.
  const [call = "", ...more] = f.jobs()
  expect(more).toEqual([])
  expect(call).toMatch(/^run [0-9a-f]{24}$/)
  const shown = log.split("\n")
  expect([
    `candidate ${candidate?.digest}`, "result passed", `job ${call.slice(4)}`, `command ${RUN.join(" ")}`,
    `Sent to Cloudflare for at most ${MINUTES} minutes, and nothing else from the repository:`, ...LISTED
  ].filter((line) => !shown.includes(line))).toEqual([])
  expect(/\b2 pass\b/.test(log)).toBe(true)
  const sent = readdirSync(f.sent, { recursive: true, encoding: "utf8" }).filter((path) => statSync(join(f.sent, path)).isFile())
  expect(sent.sort()).toEqual(LISTED)

  // A restart keeps the evidence in both apps. It asks nobody again, and there is no branch before the press.
  const kept = factsOf(page.task(id))
  page.close()
  expect(await first.close()).toBe(true)
  const second = await f.open()
  const back = await browser(second)
  for (const peer of [await app(second), back]) {
    expect(peer.tasks()).toHaveLength(1)
    expect(factsOf(peer.task(id))).toEqual(kept)
    expect(await checkLog(peer, id) === log).toBe(true)
  }
  await second.refresh()
  await second.idle()
  expect(f.effects()).toEqual({ answers: 1, jobs: 1, launches: ["attempt", "check", "check"] })
  expect(branches(f.project)).toEqual(["main"])

  // The person approves in the browser. Git alone then says what the branch holds.
  expect((await back.approve(id)).t).toBe("accepted")
  await back.until(() => back.task(id).applied !== null || back.task(id).problem !== null)
  await second.idle()
  const { applied, branch, phase: ended, problem: trouble } = back.task(id)
  expect({ ended, trouble }).toEqual({ ended: "applied", trouble: null })
  expect(branches(f.project)).toEqual(["main", branch])
  expect(git(f.project, "rev-parse", branch)).toBe(applied?.commit ?? "")
  expect(git(f.project, "rev-parse", `${branch}^`)).toBe(f.base)
  expect(git(f.project, "diff", "--name-status", f.base, branch)).toBe(`M\t${SOURCE}`)
  // The bytes that passed on Cloudflare are the bytes on the branch.
  for (const path of LISTED) {
    expect(git(f.project, "hash-object", "--no-filters", join(f.sent, path))).toBe(git(f.project, "rev-parse", `${branch}:${path}`))
  }
  expect(fingerprint(f.project)).toEqual(before)
  expect(f.effects()).toEqual({ answers: 1, jobs: 1, launches: ["attempt", "check", "check", "apply"] })
  expect(await second.close()).toBe(true)
}, TEST_MS)
