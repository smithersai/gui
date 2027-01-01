/**
 * Whole tasks whose check runs on Cloudflare, from the settings file to the branch. The host, its engine,
 * the repository and the runner code are real. Only `cfbox` is a stand-in, which writes down what it was
 * given and opens no connection. No model is asked either.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import type { TaskRow } from "../src/domain.ts"
import { readSettings, type Settings } from "../src/settings.ts"
import { askVoice } from "../src/voice-client.ts"
import { VOICE_SOCKET } from "../src/voice-session.ts"
import { attachMcp } from "./support/deferred.ts"
import { branches } from "./support/hosts.ts"
import {
  build, fingerprint, git, judge, makeProject, makeSettings, Peer, PRIVATE, type Scripted, scripted, SLUG
} from "./support/scripted.ts"

setDefaultTimeout(90_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PAGE = new Map([["/index.html", "<!doctype html><title>Studio</title>"]])
const TESTS = 'import { expect, test } from "bun:test"\nimport { slug } from "./slug"\ntest("slug", () => expect(slug("A")).toBe("a"))\n'
const LISTED = ["src/slug.ts", "src/slug.test.ts"]
const REQUEST = "append src/slug.ts export const limit = 40"
/** Stands for a key in the environment of the person who started the host. */
const KEY = "KEY-9d41c7"

/**
 * How the stand-in ends. "lost" and "hang" never learn what became of the job, and no later question about
 * it gets an answer.
 */
type Mode = "pass" | "fail" | "lost" | "hang"
interface Call {
  readonly args: readonly string[]
  /** Everything in the folder that was handed over, by relative path. */
  readonly files: Readonly<Record<string, string>>
  readonly env: Readonly<Record<string, string>>
}

/** Prints what cfbox prints, as far as checks.ts reads it: the log and then `exit N; command S s`. */
const CLIENT = `
import { appendFileSync, readdirSync, readFileSync, statSync, writeSync } from "node:fs"
import { isAbsolute, join } from "node:path"
const here = import.meta.dir
const args = process.argv.slice(2)
const mode = readFileSync(join(here, "mode"), "utf8")
const isFolder = (path) => {
  try { return isAbsolute(path) && statSync(path).isDirectory() } catch { return false }
}
const isRun = args[0] === "run"
const folder = args.flatMap((word) => [word, word.slice(word.indexOf("=") + 1)]).find(isFolder) ?? process.cwd()
const names = isRun ? readdirSync(folder, { recursive: true }).filter((name) => statSync(join(folder, name)).isFile()) : []
const files = Object.fromEntries(names.map((name) => [name, readFileSync(join(folder, name), "utf8")]))
appendFileSync(join(here, "calls"), JSON.stringify({ args, files, env: process.env }) + "\\n")
const end = (code, ...lines) => {
  writeSync(1, lines.map((line) => line + "\\n").join(""))
  process.exit(code)
}
/** Studio picks the name of a job, and every later question uses the same one. */
const job = isRun ? args[args.indexOf("--job-id") + 1] : args[1]
const lost = () => end(255, "submission connection lost: fetch failed; reattach job " + job)
if (args[0] === "--version") end(0, "cfbox 1.0.0")
if (!isRun) mode === "lost" || mode === "hang" ? lost() : end(0, job + " ended")
if (mode === "pass") end(0, "job " + job, "1 pass", "exit 0; command 0.4s")
if (mode === "fail") end(1, "job " + job, "1 fail", "exit 1; command 0.4s")
if (mode === "lost") lost()
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, lost)
writeSync(1, "job " + job + "\\n")
setInterval(() => {}, 1_000)
`

/** What a person writes in settings.json for one model and one check, before anything has read it. */
const written = (project: string, check: object) => ({
  version: 1, author: { name: "Fixture Person", email: "person@example.invalid" },
  repositories: [{ id: "orchard", name: "Orchard", path: project, folders: ["src/"], checks: [check] }],
  models: [{
    id: "builder", name: "Builder", role: "build", family: "scripted", model: "builder-1", effort: "high", account: "Fixture",
    client: { kind: "claude-max", program: "/usr/bin/false", login: "fixture@example.invalid" },
    confirmed: ["account-names-login", "plan-covers-use", "extra-usage-off", "single-profile"]
  }]
})

/** A repository with a tracked test, a person's unfinished work and one consented check of these files. */
async function desk(files: readonly string[] = LISTED) {
  const { project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(project, "src/slug.test.ts"), TESTS)
  git(project, "add", "src/slug.test.ts")
  git(project, "commit", "--quiet", "--message", "tests", "--", "src/slug.test.ts")
  const base = git(project, "rev-parse", "HEAD")

  const tools = join(root, "tools")
  const runner = join(tools, "cfbox")
  mkdirSync(tools, { mode: 0o700 })
  writeFileSync(join(tools, "client.mjs"), CLIENT)
  const install = (): void => {
    writeFileSync(runner, `#!/bin/sh\nexec '${process.execPath}' --no-install '${join(tools, "client.mjs")}' "$@"\n`)
    chmodSync(runner, 0o700)
  }
  install()
  const behave = (mode: Mode): void => writeFileSync(join(tools, "mode"), mode)
  behave("pass")
  /** Every job that was sent. Questions about a job are left out. */
  const jobs = (): Call[] => {
    const path = join(tools, "calls")
    if (!existsSync(path)) return []
    // Only a line that has ended counts, because the stand-in may still be writing.
    return readFileSync(path, "utf8").split("\n").slice(0, -1).map((line): Call => JSON.parse(line)).filter(({ args }) => args[0] === "run")
  }

  process.env.STUDIO_TEST_KEY = KEY
  cleanups.push(() => { delete process.env.STUDIO_TEST_KEY })
  const usual: Settings = makeSettings(project, {
    repositories: [{
      id: "orchard", name: "Orchard", path: project, folders: ["src/"],
      checks: [{
        id: "tests", runner, run: ["bun", "--no-install", "test"], files, minutes: 5,
        confirmed: "send-listed-files-to-cloudflare"
      }]
    }]
  })
  const home = join(root, "home")
  const models = new Map<string, Scripted>()
  const open = async (settings = usual): Promise<{ studio: Studio; page: Peer }> => {
    const studio = await openStudio({
      home, settings, assets: PAGE,
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "builder" ? build : judge)
        models.set(route.id, known)
        return known
      }
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return { studio, page: await Peer.web(studio.url, studio.tokens.web) }
  }
  const prompts = (id: string): number => models.get(id)?.prompts.length ?? 0
  /** From now on the builder answers only once the returned function was called. */
  const hold = (): (() => void) => {
    const builder = models.get("builder")
    if (builder === undefined) throw new Error("no host has connected the builder")
    const { promise, resolve } = Promise.withResolvers<void>()
    builder.reply = async (prompt) => {
      await promise
      return build(prompt)
    }
    return resolve
  }
  return { base, project, home, runner, install, behave, hold, jobs, open, prompts }
}

const proofOf = ({ proofs }: TaskRow): TaskRow["proofs"][number] => {
  const found = proofs.find(({ id }) => id === "tests")
  if (found === undefined) throw new Error("the task does not require the check")
  return found
}
const logOf = (page: Peer, id: string): Promise<string> => page.blob(proofOf(page.task(id)).log ?? "")
const reviewed = (page: Peer, id: string): Promise<void> => page.until(() => page.task(id).phase === "review", 45_000)
const about = ({ id, revision }: TaskRow) => ({ t: "submit", expect: { task: id, revision } })
const propose = (page: Peer, task: TaskRow) =>
  page.ask({ ...about(task), tag: "task.propose", payload: { candidate: task.candidate?.digest ?? "", branch: task.branch } })
const recheck = async (page: Peer, task: TaskRow): Promise<void> => {
  const reply = await page.ask({ ...about(task), tag: "task.recheck", payload: { candidate: task.candidate?.digest ?? "" } })
  expect(reply.t).toBe("accepted")
}

test("a consented check gets only its listed files of the sealed change and carries the task to a branch", async () => {
  const f = await desk()
  const before = fingerprint(f.project)
  const { page, studio } = await f.open()
  const id = await page.start(REQUEST, f.base)
  await reviewed(page, id)
  expect(page.task(id)).toMatchObject({
    blocked: null, problem: null, evidence: { label: "verified", checks: 2, passed: 2, consistent: 0, reviews: 1, failures: 0 }
  })

  // The model's sealed change was sent. The person's unfinished files and every other file stayed here.
  const [job, ...more] = f.jobs()
  expect(more).toEqual([])
  expect(job?.files).toEqual({ "src/slug.ts": `${SLUG}export const limit = 40\n`, "src/slug.test.ts": TESTS })
  // cfbox hands the last argument to a shell in the box, so each approved word is quoted in it.
  const [name = "", upload = ""] = job?.args.slice(6, 8) ?? []
  expect(job?.args).toEqual([
    "run", "--cpu", "1", "--image", "node", "--job-id", name, upload, "--", "'bun' '--no-install' 'test'"
  ])
  expect(name).toMatch(/^[0-9a-f]{24}$/)
  // The folder that was handed over is a private copy, and it is gone once the check has ended.
  expect(upload).toStartWith(`${join(f.home, "workspaces")}/`)
  expect(existsSync(upload)).toBe(false)
  for (const secret of [KEY, PRIVATE, "half finished", studio.tokens.web, studio.tokens.native]) {
    expect(JSON.stringify(job)).not.toContain(secret)
  }

  // The person can read where the check ran, what left this computer and what it said.
  const log = await logOf(page, id)
  const bytes = Buffer.byteLength(Object.values(job?.files ?? {}).join(""))
  expect(log).toEndWith([
    `candidate ${page.task(id).candidate?.digest}`, "result passed",
    "Sent to Cloudflare for at most 5 minutes, and nothing else from the repository:", ...LISTED, "",
    // The command is shown as the person approved it, without the quotes that only the box needs.
    "cfbox with image node, 1 CPU and a limit of 5 minutes", `job ${name}`, "command bun --no-install test",
    `sent 2 files with ${bytes} bytes: ${LISTED.join(", ")}`, "exit code 0", "",
    `job ${name}`, "1 pass", "exit 0; command 0.4s", ""
  ].join("\n"))

  expect((await page.approve(id)).t).toBe("accepted")
  await page.until(() => page.task(id).phase === "applied")
  await studio.idle()
  const { applied, branch } = page.task(id)
  expect(branches(f.project)).toEqual(["main", branch])
  expect(git(f.project, "rev-parse", branch)).toBe(applied?.commit ?? "")
  expect(git(f.project, "diff", "--name-status", f.base, branch)).toBe("M\tsrc/slug.ts")
  expect(fingerprint(f.project)).toEqual(before)
  expect(f.jobs()).toHaveLength(1)
  const record = readFileSync(join(f.home, "logs/host.jsonl"), "utf8")
  for (const secret of [KEY, f.project, f.runner, "limit = 40"]) expect(record).not.toContain(secret)
})

test("a failed check blocks the branch until a recheck of the same change passes", async () => {
  const f = await desk()
  f.behave("fail")
  const { page } = await f.open()
  const id = await page.start(REQUEST, f.base)
  await reviewed(page, id)
  const failed = page.task(id)
  expect(failed).toMatchObject({ blocked: "proof_failed", evidence: { label: "failed", failures: 1 } })
  expect(await logOf(page, id)).toContain("1 fail")
  expect(await propose(page, failed)).toMatchObject({ t: "refused", code: "proof_failed" })
  expect(branches(f.project)).toEqual(["main"])

  f.behave("pass")
  await recheck(page, failed)
  await page.until(() => page.task(id).phase === "review" && proofOf(page.task(id)).verdict === "passed", 45_000)
  // The earlier failure stays counted, and the change was neither written nor reviewed again.
  expect(page.task(id)).toMatchObject({ blocked: null, evidence: { label: "verified", failures: 1 } })
  expect(page.task(id).candidate).toEqual(failed.candidate)
  expect([f.jobs().length, f.prompts("builder"), f.prompts("second")]).toEqual([2, 1, 1])
})

test("a pass is shown as a weaker one when the change edits the tests or a file that was not sent", async () => {
  const f = await desk()
  const { page } = await f.open()
  const weaker = { blocked: null, evidence: { label: "consistent", checks: 2, passed: 1, consistent: 1 } }

  const tests = await page.start("append src/slug.test.ts // one more case", f.base)
  await reviewed(page, tests)
  expect(page.task(tests)).toMatchObject(weaker)
  expect(await logOf(page, tests)).toContain("result consistent\nThe change also edits how this check works, so a pass proves less.\n")

  const other = await page.start("append src/other.ts export const more = 1", f.base)
  await reviewed(page, other)
  expect(page.task(other)).toMatchObject(weaker)
  expect(await logOf(page, other))
    .toContain("The check did not get these changed files, so a pass proves less.\nsrc/other.ts\nSent to Cloudflare")
  // An unlisted file is named to the person and still never sent.
  expect(f.jobs().map(({ files }) => Object.keys(files).sort())).toEqual([[...LISTED].sort(), [...LISTED].sort()])
})

test("a pass never stands for changed files that were not sent, also after approval", async () => {
  const f = await desk()
  const before = fingerprint(f.project)
  const { page } = await f.open()
  const wide = `${REQUEST}\nappend src/other.ts export const more = 1\nappend src/extra.ts export const extra = 1`
  const id = await page.start(wide, f.base)
  await reviewed(page, id)
  // One changed file did arrive, the command passed and so did the review. None of that makes it a full pass.
  const partial = { label: "consistent", checks: 2, passed: 1, consistent: 1, reviews: 1, failures: 0 }
  const task = page.task(id)
  expect(task).toMatchObject({ blocked: null, problem: null, evidence: partial })
  expect(proofOf(task).verdict).toBe("consistent")
  const unsent = "The check did not get these changed files, so a pass proves less.\nsrc/extra.ts\nsrc/other.ts\nSent to Cloudflare"
  expect(await logOf(page, id)).toContain(`result consistent\n${unsent}`)
  expect(f.jobs().map(({ files }) => files)).toEqual([
    { "src/slug.ts": `${SLUG}export const limit = 40\n`, "src/slug.test.ts": TESTS }
  ])
  // Asking again cannot raise it, and starts no second job.
  expect(await page.ask({ ...about(task), tag: "task.recheck", payload: { candidate: task.candidate?.digest ?? "" } }))
    .toMatchObject({ t: "refused", code: "nothing_to_check" })

  // The person may still take the change. The branch holds all of it, and the evidence stays the weaker one.
  expect((await page.approve(id)).t).toBe("accepted")
  await page.until(() => page.task(id).phase === "applied")
  expect(page.task(id).evidence).toMatchObject(partial)
  expect(git(f.project, "diff", "--name-status", f.base, page.task(id).branch))
    .toBe("A\tsrc/extra.ts\nM\tsrc/other.ts\nM\tsrc/slug.ts")
  expect(fingerprint(f.project)).toEqual(before)
  expect(f.jobs()).toHaveLength(1)

  // A failure is not softened by the same gap. The log gives both reasons why even a pass would prove less.
  f.behave("fail")
  const broken = await page.start("append src/slug.test.ts // one more case\nappend src/other.ts export const more = 1", f.base)
  await reviewed(page, broken)
  expect(page.task(broken)).toMatchObject({ blocked: "proof_failed", evidence: { label: "failed", consistent: 0, failures: 1 } })
  expect(await logOf(page, broken)).toContain([
    "result failed", "The change also edits how this check works, so a pass proves less.",
    "The check did not get these changed files, so a pass proves less.", "src/other.ts", "Sent to Cloudflare"
  ].join("\n"))
})

test("voice and an attached agent hear exactly why a pass proves less, also after a reconnect and a restart", async () => {
  const f = await desk()
  const { page, studio } = await f.open()
  const [tested, wide] = ["append src/slug.test.ts // one more case", "append src/other.ts export const more = 1"]
  const [edited, partial] = [
    "the change also edits what a check uses to judge the result", "some changed files were left out of a check"
  ]
  const because = (reason: string): string => `At least one required check passed but proves less, because ${reason}. ` +
    "Tell the person to inspect every changed test or check definition and the check log in Studio"
  const ready = (caution: string): string => `The change is ready and nothing is running. ${caution}`
  /** What each side hears about one task, without the advice that depends on its permissions. */
  const cases: Array<[id: string, said: string]> = []
  for (const [request, reason] of [
    [tested, edited], [wide, partial], [`${tested}\n${wide}`, `${edited} and ${partial}`], [REQUEST, null]
  ] as const) {
    const id = await page.start(request, f.base)
    await reviewed(page, id)
    cases.push([id, ready(reason === null ? "" : `${because(reason)} before they approve a branch. `)])
  }

  type Client = Awaited<ReturnType<typeof attachMcp>>
  const clients: Client[] = []
  const dial = async (path: string): Promise<Client> => {
    const client = await attachMcp(path)
    clients.push(client)
    return client
  }
  const voiceSocket = join(f.home, "run", VOICE_SOCKET)
  const scope = ["orchard", "builder", f.base]
  const mayPropose = "To ask the person for its branch, call task__propose with this candidate."
  const mayAdd = "The person can create its branch in Studio. To add something to the request, call task__followup."
  const listen = async (client: Client, advice: string, heard = cases): Promise<void> => {
    for (const [id, said] of heard) {
      const task = `${id}@1`
      const { tasks } = await client.tool("task__status", { task })
      expect(tasks).toMatchObject([{ task, phase: "review", blocked: null, nextStep: `${said}${advice}` }])
      expect((await client.tool("task__wait", { task })).tasks).toEqual(tasks)
    }
  }

  await listen(await dial(studio.agents.get("helper") ?? ""), mayPropose)
  await askVoice(f.home, "open", ...scope)
  const first = await dial(voiceSocket)
  await listen(first, mayAdd)
  first.close()
  await listen(await dial(voiceSocket), mayAdd)

  // Access to one task explains that task and still does not know the others.
  await askVoice(f.home, "close")
  const [mine, other] = cases
  if (mine === undefined || other === undefined) throw new Error("expected tasks")
  await askVoice(f.home, "focus", ...scope, mine[0], "1")
  const focused = await dial(voiceSocket)
  await listen(focused, mayAdd, [mine])
  expect(await focused.tool("task__status", { task: `${other[0]}@1` })).toMatchObject({ code: "not_found" })

  // The next host has only what the first one stored. Nothing is sent again to find the reason.
  expect(await studio.close()).toBe(true)
  const again = await f.open()
  await listen(await dial(again.studio.agents.get("helper") ?? ""), mayPropose)
  await askVoice(f.home, "open", ...scope)
  const voice = await dial(voiceSocket)
  await listen(voice, mayAdd)
  expect(f.jobs()).toHaveLength(cases.length)

  // A message that waited for this work is held as before, and the reason comes with it.
  const release = f.hold()
  const { task } = await voice.tool("task__start", { key: "voice-key-1", text: tested })
  const queued = await voice.tool("task__queue", { key: "voice-key-2", task, text: REQUEST })
  release()
  const { tasks: [held] } = await voice.tool("task__wait", { task })
  expect(held).toMatchObject({ task, phase: "review", blocked: "queue_pending", queued: { held: true } })
  // The answer named the message that is held now. It still has its place, so none has left.
  expect(held.queued.id).toBeString()
  expect(queued).toEqual({ outcome: "accepted", task, ticket: held.queued.id })
  expect(held).not.toHaveProperty("lastQueue")
  expect(held.nextStep).toBe(
    `The change is finished, but no branch is possible while a message is queued. ${because(edited)}. A weaker pass does ` +
    "not start a queued message. The queued message is held. It never starts by itself, and nothing else can be added " +
    "while it is there. To keep its text, the person can choose Copy in Studio before it is removed. Tell the " +
    "person. If they agree to discard it, call task__unqueue with queued.id as ticket, then read the status and follow its nextStep.")

  // The reasons are fixed words. No file, command, request or output ever comes with them.
  for (const { heard } of clients) {
    expect(heard()).not.toMatch(/src\/|slug|other\.ts|cfbox|--no-install|one more case|1 pass|orchard\//)
  }
  expect(readFileSync(join(f.home, "logs/host.jsonl"), "utf8")).not.toContain("attachment/evidence")
})

test("one missing listed file stops the whole upload until a change brings that file", async () => {
  const files = [...LISTED, "src/limit.ts"]
  const f = await desk(files)
  // The person has the file, but it was never committed. Studio must not reach for this copy.
  writeFileSync(join(f.project, "src/limit.ts"), "export const limit = 1 // not committed\n")
  const before = fingerprint(f.project)
  const { page } = await f.open()
  const id = await page.start(REQUEST, f.base)
  await reviewed(page, id)
  const missing = { blocked: "proof_missing", problem: "check_input_missing", evidence: { label: "unchecked", passed: 1, failures: 0 } }
  const task = page.task(id)
  expect(task).toMatchObject(missing)
  expect(proofOf(task)).toMatchObject({ verdict: null, log: null })
  expect(await propose(page, task)).toMatchObject({ t: "refused", code: "proof_missing" })

  // The same change still lacks the file, so a recheck ends the same way. The review is not repeated.
  await recheck(page, task)
  await page.until(() => page.task(id).rev > task.rev && page.task(id).phase === "review", 45_000)
  expect(page.task(id)).toMatchObject(missing)
  // The files that do exist were not sent on their own either.
  expect([f.jobs().length, f.prompts("builder"), f.prompts("second")]).toEqual([0, 1, 1])

  const next = await page.start("append src/limit.ts export const limit = 40", f.base)
  await reviewed(page, next)
  expect(page.task(next)).toMatchObject({ blocked: null, problem: null, evidence: { label: "verified", checks: 2, passed: 2 } })
  expect(f.jobs().map((job) => job.files)).toEqual([
    { "src/slug.ts": SLUG, "src/slug.test.ts": TESTS, "src/limit.ts": "export const limit = 40\n" }
  ])
  // That pass belongs to the other change and opens nothing here.
  expect(page.task(id)).toMatchObject(missing)
  expect(branches(f.project)).toEqual(["main"])
  expect(fingerprint(f.project)).toEqual(before)
})

test("the settings file is the whole consent, and other files in it are another permission", async () => {
  const f = await desk()
  const file = join(f.home, "settings.json")
  mkdirSync(f.home, { mode: 0o700 })
  const read = (check: object): Settings => {
    writeFileSync(file, JSON.stringify(written(f.project, check)), { mode: 0o600 })
    return readSettings(file)
  }
  const command = { id: "tests", runner: f.runner, run: ["bun", "--no-install", "test"], files: LISTED }
  const consent = { ...command, confirmed: "send-listed-files-to-cloudflare" }

  // Nothing is guessed or repaired. Each of these is refused by name before a host can open.
  const inside = join(f.project, "cfbox")
  writeFileSync(inside, "#!/bin/sh\n", { mode: 0o700 })
  const refused: Array<[check: object, problem: string]> = [
    [command, "confirmed is missing"],
    [{ ...consent, confirmed: true }, "confirmed must be one of send-listed-files-to-cloudflare"],
    [{ ...consent, files: [] }, "files must list every file that the command needs"],
    [{ ...consent, files: [...LISTED, "src/"] }, "files[2] must be the exact relative path of one source file"],
    [{ ...consent, run: ["bun", "test';true"] }, "run[1] must be one plain word without spaces or shell characters"],
    [{ ...consent, runner: inside }, "runner must be outside every repository"],
    [{ ...consent, folders: ["src/"] }, "folders is not a known setting"]
  ]
  for (const [check, problem] of refused) {
    expect(() => read(check)).toThrow(`settings.repositories[0].checks[0].${problem}`)
  }
  rmSync(inside)
  expect(f.jobs()).toEqual([])

  // The exact consent works as it is written. The time limit was left out, so the usual one applies.
  const first = await f.open(read(consent))
  const id = await first.page.start(REQUEST, f.base)
  await reviewed(first.page, id)
  const full = first.page.task(id)
  expect(full).toMatchObject({
    blocked: null, problem: null, evidence: { label: "verified", checks: 1, passed: 1, consistent: 0, reviews: 0 }
  })
  expect(await logOf(first.page, id)).toContain("\nSent to Cloudflare for at most 5 minutes, and nothing else from the repository:\n")
  expect(await first.studio.close()).toBe(true)

  // With a shorter list the earlier pass is out of reach, and the same change gets only the weaker one.
  const narrow = await f.open(read({ ...consent, files: ["src/slug.test.ts"] }))
  expect(narrow.page.tasks()).toEqual([])
  const next = await narrow.page.start(REQUEST, f.base)
  await reviewed(narrow.page, next)
  expect(narrow.page.task(next)).toMatchObject({
    blocked: null, evidence: { label: "consistent", checks: 1, passed: 0, consistent: 1 }
  })
  expect(await logOf(narrow.page, next))
    .toContain("The check did not get these changed files, so a pass proves less.\nsrc/slug.ts\nSent to Cloudflare")
  expect(await narrow.studio.close()).toBe(true)

  // The first list brings its own task back with its own proof, and sends nothing for that.
  const back = await f.open(read(consent))
  expect(back.page.tasks().map((task) => task.id)).toEqual([id])
  expect(back.page.task(id)).toMatchObject({ blocked: null, candidate: full.candidate, proofs: full.proofs })
  expect(f.jobs().map((job) => Object.keys(job.files).sort())).toEqual([[...LISTED].sort(), ["src/slug.test.ts"]])
  expect(branches(f.project)).toEqual(["main"])
})

/** Expects a task that can neither create a branch nor start more work, because its job may still run. */
async function expectHeld(page: Peer, id: string): Promise<void> {
  const task = page.task(id)
  expect(task).toMatchObject({ phase: "unknown", blocked: "outcome_unknown", applied: null, decision: null })
  expect(proofOf(task)).toMatchObject({ verdict: null, log: null })
  const refused = { t: "refused", code: "outcome_unknown" }
  expect(await propose(page, task)).toMatchObject(refused)
  expect(await page.ask({ ...about(task), tag: "task.revise", payload: { text: REQUEST, route: "builder" } })).toMatchObject(refused)
}

test("a check that was lost on the way stays unknown, also after a restart, and is never sent again", async () => {
  const f = await desk()
  f.behave("lost")
  const { page, studio } = await f.open()
  const id = await page.start(REQUEST, f.base)
  await page.until(() => page.task(id).phase === "unknown" && page.task(id).runs.length === 1, 45_000)
  expect(page.task(id).problem).toBe("check_unknown")
  await expectHeld(page, id)

  // No process of the check is left here, and that must not count as the end of its job.
  await studio.refresh()
  await studio.idle()
  await expectHeld(page, id)
  expect(studio.workspace.unresolved()).toMatchObject([{ task: id, flow: "check", reconcilable: true }])
  expect(await studio.close()).toBe(true)

  const again = await f.open()
  await again.studio.idle()
  await expectHeld(again.page, id)
  expect(again.page.task(id).problem).toBe("check_unknown")
  expect(f.jobs()).toHaveLength(1)

  // Other work goes on, and only the held task waits.
  f.behave("pass")
  const next = await again.page.start(REQUEST, f.base)
  await reviewed(again.page, next)
  expect(again.page.task(next).blocked).toBeNull()
  expect(again.page.task(id).phase).toBe("unknown")
  expect(f.jobs()).toHaveLength(2)
  expect(branches(f.project)).toEqual(["main"])
})

test("a stop that Cloudflare does not confirm is shown as unknown and not as stopped", async () => {
  const f = await desk()
  f.behave("hang")
  const { page, studio } = await f.open()
  const id = await page.start(REQUEST, f.base)
  await page.until(() => f.jobs().length === 1, 45_000)
  const { revision } = page.task(id)
  expect((await page.ask({ t: "submit", tag: "task.stop", payload: {}, expect: { task: id, revision } })).t).toBe("accepted")
  await page.until(() => page.task(id).phase === "unknown", 60_000)
  await studio.idle()
  await expectHeld(page, id)
  expect(f.jobs()).toHaveLength(1)
  expect(branches(f.project)).toEqual(["main"])
})

test("a cfbox that is gone leaves the proof open, and a recheck works once it is back", async () => {
  const f = await desk()
  const { page } = await f.open()
  rmSync(f.runner)
  const id = await page.start(REQUEST, f.base)
  await reviewed(page, id)
  const open = page.task(id)
  // Nothing was sent, so this end is certain. The command is not run on this computer instead.
  expect(open).toMatchObject({ blocked: "proof_missing", problem: "check_unavailable", evidence: { label: "unchecked", passed: 1 } })
  expect(await propose(page, open)).toMatchObject({ t: "refused", code: "proof_missing" })
  expect(f.jobs()).toEqual([])

  f.install()
  await recheck(page, open)
  await page.until(() => page.task(id).phase === "review" && proofOf(page.task(id)).verdict === "passed", 45_000)
  expect(page.task(id)).toMatchObject({ blocked: null, problem: null, evidence: { label: "verified", failures: 0 } })
  expect(f.jobs()).toHaveLength(1)
  expect(branches(f.project)).toEqual(["main"])
})
