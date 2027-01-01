import { Principal } from "@smthrs/app-core"
import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { taskBranch } from "../src/branch.ts"
import { AUTO_BRANCH } from "../src/catalog.ts"
import { type CheckCommand, CheckError, type CheckLimits, commandSpec } from "../src/checks.ts"
import { CodexFailure, type CodexFailureCode } from "../src/codex.ts"
import type { Candidate, Launch, Proof, Task, TaskRow } from "../src/domain.ts"
import {
  type EnactOptions, envelopeOf, type Grant, MERGE_MARKERS, openEnactment, type RequirementGrant, reviewSpec
} from "../src/enact.ts"
import { type Apply, type Attempt, EvidenceStore } from "../src/evidence.ts"
import type { TerminalReport } from "../src/flows.ts"
import { GitError, GitWorkspaces } from "../src/git.ts"
import type { ModelRequest, RequestOutcome } from "../src/monitor.ts"
import { holdOf, type ProposalIdentity, recordPath } from "../src/proposal-hold.ts"
import type { SubmitCommand } from "../src/server.ts"
import { StateStore } from "../src/store.ts"
import type { Row } from "../src/wire.ts"
import {
  type ServiceAnswer, type TextWorker, WorkerError, type WorkerErrorCode, type WorkerPhase, type WorkerRoute
} from "../src/worker.ts"
import { openWorkspace } from "../src/workspace.ts"
import { save } from "./support/proposals.ts"
import { marksOf, type Part, replyTo } from "./support/reply.ts"

setDefaultTimeout(120_000)

const GIT = "/usr/bin/git"
const ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/var/empty",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid"
}
const OWNER = "owner"
const PERSON = { session: "person-secret", actor: "person-1" }
const AT = 1_700_000_000_000
const SLUG = "export const slug = (text: string) => text.toLowerCase()\n"
const UNAPPROVED = "this file was never approved"
const TEXT = "append src/slug.ts export const limit = 40"
const hex = (digit: string): string => digit.repeat(64)

const BUILDER: WorkerRoute = {
  id: "builder", provider: "anthropic", family: "opus", account: "work", payer: "plan",
  destination: "anthropic", model: "fixture-build-1", effort: "xhigh"
}
const REVIEWER: WorkerRoute = {
  id: "reviewer", provider: "openai", family: "astra", account: "work", payer: "plan",
  destination: "openai", model: "fixture-review-1", effort: "high"
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** An independent reader and writer of the fixture repository. */
function git(cwd: string, args: readonly string[]): string {
  return execFileSync(GIT, ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  }).trimEnd()
}

// Fake workers. Each reply is computed from the prompt alone.

type Reply = (prompt: string, signal: AbortSignal) => string | Promise<string>
interface Fake extends TextWorker {
  readonly prompts: string[]
  reply: Reply
  served: Partial<ServiceAnswer>
}

function fake(route: WorkerRoute, reply: Reply): Fake {
  const self: Fake = {
    route,
    prompts: [],
    reply,
    served: {},
    inspect: async () => {},
    answer: async (prompt, signal, admitted) => {
      await admitted()
      self.prompts.push(prompt)
      const text = await self.reply(prompt, signal)
      return { model: route.model, effort: route.effort, text, ...self.served }
    }
  }
  return self
}

function capture(text: string, pattern: RegExp): string {
  const found = pattern.exec(text)?.[1]
  if (found === undefined) throw new Error("the prompt lacks an expected part")
  return found
}

function between(text: string, from: string, to: string): string {
  const start = text.indexOf(from) + from.length
  const end = text.indexOf(to, start)
  if (start < from.length || end === -1) throw new Error("the prompt lacks an expected part")
  return text.slice(start, end)
}

const briefOf = (prompt: string): string => marksOf(prompt).brief

/** Obeys lines such as "append PATH TEXT" on the current files, and knows nothing about earlier turns. */
function build(prompt: string): string {
  const brief = briefOf(prompt)
  const request = between(prompt, `REQUEST\nBEGIN ${brief}\n`, `\nEND ${brief}`)
  const wanted = new Map<string, string>()
  for (const [, path = "", line] of request.matchAll(/^append (\S+) (.*)$/gm)) {
    wanted.set(path, `${wanted.get(path) ?? ""}${line}\n`)
  }
  return replyTo(prompt, [...wanted].map(([path, added]): Part => {
    const start = prompt.indexOf(`FILE ${JSON.stringify(path)}\n`)
    if (start === -1) return { path, kind: "create", content: added }
    return { path, kind: "replace", content: between(prompt.slice(start), `BEGIN ${brief}\n`, `\nEND ${brief}`) + added }
  }), "Done as asked.")
}

/** Fails any diff that adds the word it looks for. */
function judge(prompt: string): string {
  const candidate = capture(prompt, /^verdict passed ([0-9a-f]{64})$/m)
  const verdict = prompt.includes("\n+export const bad") ? "failed" : "passed"
  return `I read the diff.\nverdict ${verdict} ${candidate}\n`
}

// A private repository with local work that must survive every test

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-enact-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, "project")
  const stateDir = join(root, "git-state")
  mkdirSync(join(project, "src"), { recursive: true })
  mkdirSync(stateDir, { mode: 0o700 })
  git(project, ["init", "--quiet", "--initial-branch=main"])
  writeFileSync(join(project, "src/slug.ts"), SLUG)
  writeFileSync(join(project, "notes.txt"), `${UNAPPROVED}\n`)
  git(project, ["add", "--all"])
  git(project, ["commit", "--quiet", "--message", "fixture"])
  const base = git(project, ["rev-parse", "HEAD"])
  writeFileSync(join(project, "src/slug.ts"), "staged\n")
  git(project, ["add", "src/slug.ts"])
  writeFileSync(join(project, "src/slug.ts"), "staged and edited\n")
  writeFileSync(join(project, "draft.txt"), "untracked\n")

  const grant: Grant = {
    repos: [{ id: "orchard", project, files: ["src/slug.ts"], create: ["src/slug.test.ts"] }],
    routes: [{ role: "build", route: BUILDER }, { role: "review", route: REVIEWER }],
    requirements: [
      { kind: "check", id: "merge-markers", spec: MERGE_MARKERS.spec },
      { kind: "review", id: "second-look", spec: reviewSpec(REVIEWER), route: "reviewer" }
    ],
    author: { name: "Test Person", email: "person@example.invalid" }
  }
  return {
    root, project, stateDir, base, grant,
    git: await GitWorkspaces.open({ git: GIT, stateDir }),
    builder: fake(BUILDER, build),
    reviewer: fake(REVIEWER, judge)
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

const refs = ({ project }: Fixture): string[] =>
  git(project, ["for-each-ref", "--format=%(refname)"]).split("\n")
const move = ({ project }: Fixture): string =>
  git(project, ["commit", "--quiet", "--allow-empty", "--message", "later"])
const restore = ({ base, project }: Fixture): string => git(project, ["update-ref", "refs/heads/main", base])
const checkouts = ({ stateDir }: Fixture): string[] =>
  readdirSync(join(stateDir, "checkouts")).map((name) => join(stateDir, "checkouts", name))

/** Every working file plus the repository state that belongs to the person. */
function fingerprint({ project }: Fixture): Record<string, string> {
  const pinned = [".git/HEAD", ".git/config", ".git/index", ".git/refs/heads/main"]
  const working = readdirSync(project, { recursive: true, encoding: "utf8" })
    .filter((path) => path !== ".git" && !path.startsWith(".git/"))
  return Object.fromEntries([...working, ...pinned].sort().map((path) => {
    const full = join(project, path)
    return [path, statSync(full).isFile() ? readFileSync(full, "hex") : "directory"]
  }))
}

// The enactment alone, for refusals that need an exact launch

let count = 0
const fresh = (name: string): string => `${name}-${++count}`

const attemptOf = ({ base }: Fixture, changes: Partial<Attempt> = {}): Attempt => ({
  flow: "attempt", run: fresh("run"), task: fresh("task"), revision: 1, repo: "orchard", base,
  route: "builder", text: TEXT, seed: null, ...changes
})

const candidateOf = (report: TerminalReport): Candidate => {
  if (report.t !== "candidate") throw new Error(`expected a candidate and got ${JSON.stringify(report)}`)
  return report.candidate
}

async function direct(f: Fixture, changes: Partial<EnactOptions> = {}) {
  const db = new Database(":memory:")
  cleanups.push(() => db.close())
  const evidence = changes.evidence ?? new EvidenceStore(db)
  const enactment = await openEnactment({
    grant: f.grant, workers: [f.builder, f.reviewer], git: f.git, stateDir: f.stateDir, now: () => AT,
    baseOf: () => f.base,
    ...changes, evidence
  })
  const acknowledged: string[] = []
  const accepted: string[] = []
  const notes: string[] = []
  const run = (launch: Launch, signal = new AbortController().signal, known = true): Promise<TerminalReport> =>
    enactment.enact(launch, signal, (commit) => { accepted.push(commit) }, launch.flow !== "attempt" ? null : {
      acknowledge: async () => {
        if (!known) return { ok: false, code: "stale_run" }
        acknowledged.push(launch.run)
        return { ok: true, task: launch.task, seq: 1 }
      },
      progress: async (note) => {
        notes.push(note)
        return { ok: true, task: launch.task, seq: 1 }
      }
    })
  const seals = (): number => db.query("SELECT run FROM evidence_seal").all().length
  return { enactment, evidence, acknowledged, accepted, notes, run, seals }
}

// The whole workspace, from a submitted task to a branch

async function openApp(f: Fixture) {
  const directory = join(f.root, "state")
  const store = StateStore.open({ directory, outside: [], workspace: "orchard", owner: OWNER })
  cleanups.push(() => store.close())
  const evidence = new EvidenceStore(store.db)
  const { enact, resolve } = await openEnactment({
    grant: f.grant, workers: [f.builder, f.reviewer], git: f.git, stateDir: f.stateDir, evidence, now: () => AT,
    baseOf: () => git(f.project, ["rev-parse", "HEAD"])
  })
  const sessions: Record<string, Principal.Grant> = {
    [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] }
  }
  const rows: Row[] = [
    {
      table: "repo", id: "orchard", rev: 1,
      row: {
        id: "orchard", name: "Orchard", base: f.base, branch: "main", excluded: 3, where: "This Mac",
        ready: true, reason: null
      }
    },
    ...f.grant.routes.map(({ role, route }): Row => {
      const { account, destination, effort, id, model, payer, provider } = route
      return {
        table: "route", id, rev: 1,
        row: { id, name: id, provider, model, effort, account, payer, destination, role, ready: true, reason: null }
      }
    })
  ]
  const faults: string[] = []
  const workspace = await openWorkspace({
    store, directory, rows, resolve, enact,
    credentials: Principal.make({ verify: Principal.sessions(sessions, {}) }),
    person: PERSON,
    readBlob: () => null,
    onFault: (where, code) => faults.push(`${where}/${code}`)
  })
  cleanups.push(() => workspace.close())
  workspace.start()
  const shut = async (): Promise<void> => {
    expect(await workspace.close()).toBe(true)
    store.close()
  }
  return { ...workspace, evidence, faults, shut }
}
type App = Awaited<ReturnType<typeof openApp>>

const taskAt = (app: App, index = 0): TaskRow => {
  const found = app.service.view().rows.filter(({ table }) => table === "task")[index]
  if (found === undefined) throw new Error("expected a task")
  return found.row as unknown as TaskRow
}
/** Waits for a prompt. Work that ends before it says why, so a test never waits for nothing. */
const prompted = (app: App, sent: Promise<void>): Promise<void> => Promise.race([sent, app.idle().then(() => {
  throw new Error(`the work ended before its prompt: ${taskAt(app).problem} ${app.faults.join(" ")}`)
})])
const logOf = (app: App, { proofs }: TaskRow, id: string): string => {
  const log = proofs.find((proof) => proof.id === id)?.log
  return new TextDecoder().decode((log ? app.evidence.read(log) : null) ?? undefined)
}

const caller = (req: string) => ({ via: "web" as const, client: "window", req })
const start = (f: Fixture, req: string, text: string): SubmitCommand => ({
  ...caller(req), tag: "task.start",
  payload: { text, repo: "orchard", base: f.base, route: "builder", branch: AUTO_BRANCH }
})
const revise = (req: string, { id, revision }: TaskRow, text: string): SubmitCommand => ({
  ...caller(req), tag: "task.revise", payload: { text, route: "builder" }, expect: { task: id, revision }
})
const stop = (req: string, { id, revision }: TaskRow): SubmitCommand =>
  ({ ...caller(req), tag: "task.stop", payload: {}, expect: { task: id, revision } })
const propose = (req: string, { branch, candidate, id, revision }: TaskRow): SubmitCommand => ({
  ...caller(req), tag: "task.propose", payload: { candidate: candidate?.digest ?? "", branch },
  expect: { task: id, revision }
})

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })

test("a task runs from its request to a proven branch and leaves the dirty checkout alone", async () => {
  const f = await fixture()
  const before = fingerprint(f)
  const app = await openApp(f)
  const text = `${TEXT}\nappend src/slug.test.ts export const tested = true`
  expect(await app.service.submit(start(f, "r1", text))).toMatchObject({ ok: true })
  await app.idle()
  const reviewed = taskAt(app)
  expect(reviewed).toMatchObject({
    phase: "review", blocked: null, workersUpdated: true,
    evidence: { label: "verified", passed: 1, reviews: 1, independent: 1, failures: 0 }
  })
  expect(logOf(app, reviewed, "merge-markers")).toContain("result passed\n2 added lines read, 0 with a marker")
  expect(logOf(app, reviewed, "second-look")).toContain("model fixture-review-1, effort high\n\nI read the diff.")
  expect(refs(f)).toEqual(["refs/heads/main"])

  expect(await app.service.submit(propose("r2", reviewed))).toMatchObject({ ok: true })
  const { decision } = taskAt(app)
  if (decision === null) throw new Error("expected a decision")
  const { id, subject } = decision
  expect(await app.service.press({ ...caller("r3"), decision: id, subject })).toMatchObject({ ok: true })
  await app.idle()

  const { applied, branch, phase } = taskAt(app)
  expect(phase).toBe("applied")
  const ref = `refs/heads/${branch}`
  expect(refs(f)).toEqual(["refs/heads/main", ref])
  expect(git(f.project, ["rev-parse", ref])).toBe(applied?.commit ?? "")
  expect(git(f.project, ["show", "-s", "--format=%P %an %ae %at", ref]))
    .toBe(`${f.base} Test Person person@example.invalid ${AT / 1000}`)
  expect(git(f.project, ["diff", "--name-status", f.base, ref])).toBe("A\tsrc/slug.test.ts\nM\tsrc/slug.ts")
  expect(git(f.project, ["cat-file", "blob", `${ref}:src/slug.ts`])).toBe(`${SLUG}export const limit = 40`)
  expect(git(f.project, ["cat-file", "blob", `${ref}:src/slug.test.ts`])).toBe("export const tested = true")
  expect(fingerprint(f)).toEqual(before)
  for (const prompt of [...f.builder.prompts, ...f.reviewer.prompts]) expect(prompt).not.toContain(UNAPPROVED)
  expect(app.faults).toEqual([])
  await app.shut()

  const again = await openApp(f)
  await again.idle()
  expect(taskAt(again).phase).toBe("applied")
  expect([f.builder.prompts.length, f.reviewer.prompts.length]).toEqual([1, 1])
})

test("a revision edits the earlier sealed change and still shows the whole difference from the base", async () => {
  const f = await fixture()
  const app = await openApp(f)
  await app.service.submit(start(f, "r1", "append src/slug.ts export const first = 1"))
  await app.idle()
  const first = taskAt(app)
  const text = "append src/slug.ts export const second = 2"
  expect(await app.service.submit(revise("r2", first, text))).toMatchObject({ ok: true })
  await app.idle()

  const second = taskAt(app)
  expect(second).toMatchObject({ phase: "review", revision: 2, updated: 2, seed: first.candidate?.digest })
  expect(git(f.project, ["cat-file", "blob", `${second.candidate?.tree}:src/slug.ts`]))
    .toBe(`${SLUG}export const first = 1\nexport const second = 2`)
  expect(f.builder.prompts.map((prompt) => prompt.includes("\nEARLIER CHANGE\n"))).toEqual([false, true])
  expect(logOf(app, second, "merge-markers")).toContain("2 added lines read, 0 with a marker")
  expect(checkouts(f)).toHaveLength(2)
  expect(app.faults).toEqual([])
})

test("an unusable answer publishes nothing and says whether its outcome is known", async () => {
  const f = await fixture()
  const { acknowledged, notes, run, seals } = await direct(f)
  const { builder } = f
  const honest = { answer: builder.answer, reply: builder.reply, served: {} }
  const plant: Reply = (prompt) => {
    for (const checkout of checkouts(f)) writeFileSync(join(checkout, "extra.txt"), "extra\n")
    return build(prompt)
  }
  const cases: Array<[code: string, outcome: "ended" | "unknown", change: Partial<Fake>]> = [
    ["model_mismatch", "ended", { served: { model: "fixture-build-2" } }],
    ["effort_mismatch", "ended", { served: { effort: "high" } }],
    ["stale_base", "ended", { reply: (prompt) => build(prompt).replace(briefOf(prompt), hex("0")) }],
    ["no_change", "ended", { reply: (prompt) => replyTo(prompt, []) }],
    ["out_of_scope", "ended", { reply: (prompt) => build(prompt).replace("src/slug.ts", "notes.txt") }],
    ["no_change", "ended", { reply: (prompt) => replyTo(prompt, [], "The list is not in these files.") }],
    ["bad_reply", "ended", { reply: () => "Done." }],
    ["login_mismatch", "ended", { answer: async () => { throw new WorkerError("login_mismatch") } }],
    ["admission_missing", "ended", { answer: async () => ({ model: BUILDER.model, effort: BUILDER.effort, text: "" }) }],
    ["timeout", "unknown", { reply: () => { throw new WorkerError("timeout", "sent") } }],
    ["worker_failed", "unknown", { reply: () => { throw new Error("private text") } }],
    ["unexpected_files", "ended", { reply: plant }]
  ]
  for (const [code, outcome, change] of cases) {
    Object.assign(builder, honest, change)
    const launch = attemptOf(f)
    expect(await run(launch)).toEqual({ t: "settled", task: launch.task, run: launch.run, outcome, code })
    // A model that explains itself has read the brief. Its words come before the reason.
    const explained = notes.splice(0)
    expect(explained).toEqual(change.reply?.toString().includes("not in these files") ? ["The list is not in these files."]
      : code === "unexpected_files" ? ["Done as asked."] : [])
    expect(acknowledged.splice(0)).toEqual(explained.length > 0 ? [launch.run] : [])
  }

  Object.assign(builder, honest)
  expect(await run(attemptOf(f), undefined, false)).toMatchObject({ outcome: "ended", code: "not_acknowledged" })
  expect(await run(attemptOf(f), AbortSignal.abort())).toMatchObject({ outcome: "ended", code: "cancelled" })
  const written = checkouts(f).filter((path) => readFileSync(join(path, "src/slug.ts"), "utf8") !== SLUG)
  expect(written).toHaveLength(1)
  expect(seals()).toBe(0)
  expect(refs(f)).toEqual(["refs/heads/main"])
})

test("only the exact approved route, scope and base reach a model", async () => {
  const f = await fixture()
  const { acknowledged, enactment, run, seals } = await direct(f)
  const request = { repo: "orchard", base: f.base, route: "builder" }
  expect(enactment.resolve(request)).toEqual({
    repo: "orchard", base: f.base, route: { id: "builder", provider: "anthropic" },
    requirements: [
      { kind: "check", id: "merge-markers", spec: MERGE_MARKERS.spec },
      { kind: "review", id: "second-look", spec: reviewSpec(REVIEWER), route: { id: "reviewer", provider: "openai" } }
    ]
  })
  for (const change of [{ route: "Builder" }, { route: "reviewer" }, { base: "0".repeat(40) }, { repo: "meadow" }]) {
    expect(enactment.resolve({ ...request, ...change })).toBeNull()
    expect(await run(attemptOf(f, change)))
      .toMatchObject({ outcome: "ended", code: "base" in change ? "head_moved" : "not_granted" })
  }

  // A person who continues a task keeps its commit. That opens no other repository or model, and nothing at all
  // while the repository itself is not ready.
  const pinned = { ...request, base: "0".repeat(40), continues: true }
  expect(enactment.resolve(pinned)).toMatchObject({ repo: "orchard", base: pinned.base, route: { id: "builder" } })
  for (const change of [{ route: "reviewer" }, { repo: "meadow" }]) expect(enactment.resolve({ ...pinned, ...change })).toBeNull()
  const unready = await direct(f, { baseOf: () => null })
  for (const each of [request, pinned]) expect(unready.enactment.resolve(each)).toBeNull()

  const other = fake({ ...BUILDER, effort: "high" }, build)
  const drifted = await direct(f, { workers: [other, f.reviewer] })
  expect(drifted.enactment.resolve(request)).toBeNull()
  expect(await drifted.run(attemptOf(f))).toMatchObject({ outcome: "ended", code: "route_unavailable" })
  expect(other.prompts).toEqual([])
  expect(checkouts(f)).toEqual([])

  // Work without a checkout needs the exact commit, and nobody is asked without it.
  move(f)
  expect(await run(attemptOf(f))).toMatchObject({ outcome: "ended", code: "head_moved" })
  expect([f.builder.prompts, acknowledged, checkouts(f)]).toEqual([[], [], []])
  expect(seals()).toBe(0)
  restore(f)

  // With a checkout it keeps that commit, also when the person commits before the prompt leaves or while the
  // model works. base.test.ts looks at what comes of it.
  const { answer } = f.builder
  f.builder.answer = (...call) => {
    move(f)
    return answer(...call)
  }
  candidateOf(await run(attemptOf(f)))
  restore(f)
  f.builder.answer = answer
  f.builder.reply = (prompt) => {
    move(f)
    return build(prompt)
  }
  candidateOf(await run(attemptOf(f)))
  expect(acknowledged).toHaveLength(2)
  expect(seals()).toBe(2)

  // A repository that stops being supported is another matter. Its change is seen right before the prompt leaves.
  restore(f)
  f.builder.answer = (...call) => {
    git(f.project, ["config", "remote.origin.promisor", "true"])
    return answer(...call)
  }
  expect(await run(attemptOf(f))).toMatchObject({ outcome: "ended", code: "unsupported" })
  expect(f.builder.prompts).toHaveLength(2)
  expect(seals()).toBe(2)
})

/** A model that fails before it asks for permission to send, which is where a client checks its account. */
const down = (route: WorkerRoute, code: WorkerErrorCode, phase: WorkerPhase = "preflight"): Fake => ({
  ...fake(route, build),
  answer: async (_prompt, _signal, admitted) => {
    if (phase !== "preflight") await admitted()
    throw new WorkerError(code, phase)
  }
})
const BACKUP: WorkerRoute = { ...BUILDER, id: "backup", model: "claude-sonnet-fixture" }
const THIRD: WorkerRoute = { ...BUILDER, id: "third", model: "claude-haiku-fixture" }
const withAlternates = ({ grant }: Fixture): Grant => ({
  ...grant,
  routes: [
    { role: "build", route: BUILDER, alternates: ["third", "backup"] }, { role: "ui", route: BACKUP },
    { role: "build", route: THIRD }, { role: "review", route: REVIEWER }
  ]
})

test("an approved alternate takes over only while nothing was sent, and says so", async () => {
  const f = await fixture()
  const grant = withAlternates(f)
  const backup = fake(BACKUP, build)
  const first = await direct(f, {
    grant, workers: [down(BUILDER, "model_not_newest"), down(THIRD, "client_failed"), backup, f.reviewer]
  })
  expect(first.enactment.resolve({ repo: "orchard", base: f.base, route: "builder" })?.route.id).toBe("builder")
  candidateOf(await first.run(attemptOf(f)))
  expect(backup.prompts).toHaveLength(1)
  expect(first.notes).toEqual([`${BUILDER.model} was not available. The settings name an older model. ` +
    "The approved alternate claude-sonnet-fixture did this work. Done as asked."])

  // Each of these stops the attempt with its own reason, and the alternate never sees the prompt.
  for (const [broken, outcome, code] of [
    [down(BUILDER, "service_failed", "sent"), "unknown", "service_failed"],
    [down(BUILDER, "client_failed", "admitted"), "ended", "client_failed"],
    [down(BUILDER, "payer_mismatch"), "ended", "payer_mismatch"],
    [down(BUILDER, "login_mismatch"), "ended", "login_mismatch"],
    [down(BUILDER, "invalid_prompt"), "ended", "invalid_prompt"]
  ] as const) {
    const each = await direct(f, { grant, workers: [broken, backup, f.reviewer] })
    expect(await each.run(attemptOf(f)), code).toMatchObject({ outcome, code })
    expect(each.notes).toEqual([])
  }
  expect(backup.prompts).toHaveLength(1)

  // With nobody left, the person reads the reason of the model that they chose.
  const none = await direct(f, { grant, workers: [down(BUILDER, "catalog_unverified"), down(BACKUP, "client_failed"), f.reviewer] })
  expect(await none.run(attemptOf(f))).toMatchObject({ outcome: "ended", code: "catalog_unverified" })

  // An alternate still answers to the same base, and a moved base stops everyone.
  const late = await direct(f, { grant, workers: [down(BUILDER, "client_failed"), backup, f.reviewer] })
  move(f)
  expect(await late.run(attemptOf(f))).toMatchObject({ outcome: "ended", code: "head_moved" })
  expect(backup.prompts).toHaveLength(1)
})

/** The record of one request to the builder. `more` holds its outcome and whatever differs. */
const requestOf = ({ revision, run, task }: Attempt, more: Partial<ModelRequest>): ModelRequest => ({
  task, run, revision, role: "builder", requestedRoute: "builder", selectedRoute: "builder",
  model: BUILDER.model, effort: BUILDER.effort, outcome: "unknown", ms: expect.any(Number), ...more
})
const servedBy = ({ effort, model }: WorkerRoute): Partial<ModelRequest> =>
  ({ outcome: "answered", servedModel: model, servedEffort: effort })

test("each request to a builder or a reviewer leaves one record with its own run and revision", async () => {
  const f = await fixture()
  const seen: ModelRequest[] = []
  const { run } = await direct(f, { onRequest: (request) => void seen.push(request) })
  const first = attemptOf(f)
  const { digest } = candidateOf(await run(first))
  const second = attemptOf(f, { task: first.task, revision: 2, seed: digest, text: "append src/slug.ts export const next = 2" })
  const candidate = candidateOf(await run(second))
  expect(seen.splice(0)).toEqual([requestOf(first, servedBy(BUILDER)), requestOf(second, servedBy(BUILDER))])

  const { base, repo, revision, task, text } = second
  const review = (): Extract<Launch, { flow: "review" }> => ({
    flow: "review", run: fresh("run"), task, revision, repo, base, candidate: candidate.digest, tree: candidate.tree,
    requirement: "second-look", spec: reviewSpec(REVIEWER), route: "reviewer", text
  })
  const reviewed = (launch: Launch, more: Partial<ModelRequest>): ModelRequest => ({
    ...requestOf(second, {}), run: launch.run, role: "reviewer", requestedRoute: "reviewer", selectedRoute: "reviewer",
    model: REVIEWER.model, effort: REVIEWER.effort, ...more
  })
  const passed = review()
  expect(await run(passed)).toMatchObject({ t: "proved", verdict: "passed" })
  // The service answered, and the launch ends without a verdict because the answer has none.
  f.reviewer.reply = () => "Looks good."
  const vague = review()
  expect(await run(vague)).toMatchObject({ outcome: "ended", code: "bad_review" })
  f.reviewer.reply = judge
  f.reviewer.served = { effort: "low" }
  const weaker = review()
  expect(await run(weaker)).toMatchObject({ outcome: "ended", code: "effort_mismatch" })
  expect(seen.splice(0)).toEqual([
    reviewed(passed, servedBy(REVIEWER)), reviewed(vague, servedBy(REVIEWER)),
    reviewed(weaker, { outcome: "rejected", code: "effort_mismatch" })
  ])

  // Neither a built-in check nor a launch that stops before it calls a client is a request.
  expect(await run({
    flow: "check", run: fresh("run"), task, revision, repo, base, candidate: candidate.digest, tree: candidate.tree,
    requirement: "merge-markers", spec: MERGE_MARKERS.spec
  })).toMatchObject({ t: "proved" })
  expect(await run(attemptOf(f), AbortSignal.abort())).toMatchObject({ code: "cancelled" })
  expect(await run({ ...review(), spec: hex("0") })).toMatchObject({ code: "not_granted" })
  expect(seen).toEqual([])
})

test("a record tells a prompt that was not sent from one that may have been, and claims no unproven model", async () => {
  const f = await fixture()
  const { builder } = f
  const seen: ModelRequest[] = []
  const { run } = await direct(f, { onRequest: (request) => void seen.push(request) })
  const honest = { answer: builder.answer, reply: builder.reply, served: {} }
  const early = (error: Error): Partial<Fake> => ({ answer: async () => { throw error } })
  const admitted = (error: Error): Partial<Fake> => ({
    answer: async (_prompt, _signal, ready) => {
      await ready()
      throw error
    }
  })
  const secret = "ada@example.invalid read /Users/ada/orchard"
  type Settled = [outcome: "ended" | "unknown", code: string]
  const cases: Array<[outcome: RequestOutcome, code: string, launch: Settled, change: Partial<Fake>]> = [
    ["not_sent", "login_mismatch", ["ended", "login_mismatch"], early(new WorkerError("login_mismatch"))],
    ["not_sent", "client_failed", ["ended", "client_failed"], admitted(new WorkerError("client_failed", "admitted"))],
    ["not_sent", "worker_failed", ["ended", "worker_failed"], early(new Error(secret))],
    ["lost", "timeout", ["unknown", "timeout"], admitted(new WorkerError("timeout", "sent"))],
    ["lost", "model_mismatch", ["unknown", "model_mismatch"], admitted(new WorkerError("model_mismatch", "sent"))],
    ["unknown", "worker_failed", ["unknown", "worker_failed"], admitted(new Error(secret))],
    // The launch keeps its cautious ending. The record holds what the Codex client itself reported.
    ["not_sent", "account_unavailable", ["ended", "worker_failed"], early(new CodexFailure("account_unavailable"))],
    ["not_sent", "client_changed", ["unknown", "worker_failed"], admitted(new CodexFailure("client_changed"))],
    ["lost", "service_unproven", ["unknown", "worker_failed"], admitted(new CodexFailure("service_unproven", true))],
    ["rejected", "model_mismatch", ["ended", "model_mismatch"], { served: { model: "fixture-build-2" } }],
    ["rejected", "effort_mismatch", ["ended", "effort_mismatch"], { served: { effort: "low" } }],
    ["rejected", "admission_missing", ["ended", "admission_missing"],
      { answer: async () => ({ model: BUILDER.model, effort: BUILDER.effort, text: secret }) }]
  ]
  for (const [outcome, code, [ending, reason], change] of cases) {
    Object.assign(builder, honest, change)
    const launch = attemptOf(f)
    expect(await run(launch), code).toMatchObject({ outcome: ending, code: reason })
    // The comparison is exact, so a served model, a private word or any other field would fail it.
    expect(seen.splice(0), code).toEqual([requestOf(launch, { outcome, code })])
  }

  // An answer that arrives after a stop is never compared with the route, so no served model is named.
  Object.assign(builder, honest)
  const stopping = new AbortController()
  builder.reply = (prompt) => {
    stopping.abort()
    return build(prompt)
  }
  const stopped = attemptOf(f)
  expect(await run(stopped, stopping.signal)).toMatchObject({ outcome: "ended", code: "cancelled" })
  // The host refuses admission itself, so the record names its reason and not the client's.
  const changed = attemptOf(f)
  Object.assign(builder, honest, {
    answer: async (_prompt: string, _signal: AbortSignal, ready: () => Promise<void>) => {
      git(f.project, ["config", "remote.origin.promisor", "true"])
      await ready().catch(() => { throw new WorkerError("admission_refused") })
    }
  })
  expect(await run(changed)).toMatchObject({ outcome: "ended", code: "unsupported" })
  expect(seen).toEqual([
    requestOf(stopped, { outcome: "rejected", code: "cancelled" }), requestOf(changed, { outcome: "not_sent", code: "unsupported" })
  ])
})

test("a record of an alternate names the requested route and why it did not do the work", async () => {
  const f = await fixture()
  const grant = withAlternates(f)
  const seen: ModelRequest[] = []
  const onRequest = (request: ModelRequest): void => void seen.push(request)
  const backup = fake(BACKUP, build)
  const broken = [down(BUILDER, "model_not_newest"), down(THIRD, "client_failed")]
  const chain = await direct(f, { grant, onRequest, workers: [...broken, backup, f.reviewer] })
  const launch = attemptOf(f)
  candidateOf(await chain.run(launch))
  const reason = "model_not_newest"
  expect(seen.splice(0)).toEqual([
    requestOf(launch, { outcome: "not_sent", code: "model_not_newest" }),
    requestOf(launch, {
      role: "alternate", selectedRoute: "third", reason, model: THIRD.model, outcome: "not_sent", code: "client_failed"
    }),
    requestOf(launch, { role: "alternate", selectedRoute: "backup", reason, model: BACKUP.model, ...servedBy(BACKUP) })
  ])

  // Without a client the requested route gets no request, and its alternate still says why it was asked.
  const absent = await direct(f, { grant, onRequest, workers: [backup, f.reviewer] })
  const next = attemptOf(f)
  candidateOf(await absent.run(next))
  expect(seen.splice(0)).toEqual([requestOf(next, {
    role: "alternate", selectedRoute: "backup", reason: "route_unavailable", model: BACKUP.model, ...servedBy(BACKUP)
  })])

  // A prompt that may have been sent goes to nobody else, so there is no second record.
  const lost = await direct(f, { grant, onRequest, workers: [down(BUILDER, "service_failed", "sent"), backup, f.reviewer] })
  const last = attemptOf(f)
  expect(await lost.run(last)).toMatchObject({ outcome: "unknown", code: "service_failed" })
  expect(seen).toEqual([requestOf(last, { outcome: "lost", code: "service_failed" })])
})

/** A Codex client that fails either before it asks for permission to send or after it. */
const codexDown = (route: WorkerRoute, code: CodexFailureCode, admits = false, uncertain = false): Fake => ({
  ...fake(route, build),
  answer: async (_prompt, _signal, admitted) => {
    if (admits) await admitted()
    throw new CodexFailure(code, uncertain)
  }
})
const SUPPORTED = ["client_unavailable", "effort_unsupported"] as const

test("a Codex model that is missing or lacks its effort hands over before a prompt, and the records say so", async () => {
  const f = await fixture()
  const grant = withAlternates(f)
  const seen: ModelRequest[] = []
  const onRequest = (request: ModelRequest): void => void seen.push(request)
  const said = {
    client_unavailable: "The model program could not be started.",
    effort_unsupported: "This model does not support the chosen effort setting."
  }
  for (const code of SUPPORTED) {
    const backup = fake(BACKUP, build)
    const { notes, run } = await direct(f, { grant, onRequest, workers: [codexDown(BUILDER, code), backup, f.reviewer] })
    const launch = attemptOf(f)
    candidateOf(await run(launch))
    expect(backup.prompts, code).toHaveLength(1)
    expect(notes).toEqual([`${BUILDER.model} was not available. ${said[code]} ` +
      `The approved alternate ${BACKUP.model} did this work. Done as asked.`])
    expect(seen.splice(0), code).toEqual([
      requestOf(launch, { outcome: "not_sent", code }),
      requestOf(launch, { role: "alternate", selectedRoute: "backup", reason: code, model: BACKUP.model, ...servedBy(BACKUP) })
    ])

    // Without an approved alternate nobody else is asked, and the person reads the real reason.
    const alone = await direct(f, { grant, onRequest, workers: [codexDown(BUILDER, code), f.reviewer] })
    const last = attemptOf(f)
    expect(await alone.run(last), code).toMatchObject({ outcome: "ended", code })
    expect(seen.splice(0), code).toEqual([requestOf(last, { outcome: "not_sent", code })])
  }

  // An alternate can be missing too. The reason stays the one of the model that the person chose.
  const backup = fake(BACKUP, build)
  const chain = await direct(f, {
    grant, onRequest, workers: [codexDown(BUILDER, "effort_unsupported"), codexDown(THIRD, "client_unavailable"), backup, f.reviewer]
  })
  const launch = attemptOf(f)
  candidateOf(await chain.run(launch))
  const reason = "effort_unsupported"
  expect(seen).toEqual([
    requestOf(launch, { outcome: "not_sent", code: "effort_unsupported" }),
    requestOf(launch, {
      role: "alternate", selectedRoute: "third", reason, model: THIRD.model, outcome: "not_sent", code: "client_unavailable"
    }),
    requestOf(launch, { role: "alternate", selectedRoute: "backup", reason, model: BACKUP.model, ...servedBy(BACKUP) })
  ])
})

test("no alternate follows a Codex prompt that may have left, an unsafe client or a mismatch", async () => {
  const f = await fixture()
  const grant = withAlternates(f)
  const seen: ModelRequest[] = []
  const onRequest = (request: ModelRequest): void => void seen.push(request)
  const backup = fake(BACKUP, build)
  const third = fake(THIRD, build)
  /** Runs one attempt on a broken builder and returns how it ended together with its only record. */
  const stopped = async (broken: Fake): Promise<unknown[]> => {
    const { notes, run } = await direct(f, { grant, onRequest, workers: [broken, third, backup, f.reviewer] })
    const launch = attemptOf(f)
    const report = await run(launch)
    if (report.t !== "settled") throw new Error(`expected no result and got ${report.t}`)
    const [request, ...more] = seen.splice(0)
    if (request === undefined) throw new Error("expected a record")
    expect(request).toEqual(requestOf(launch, { outcome: request.outcome, code: request.code }))
    expect([more, notes]).toEqual([[], []])
    return [report.outcome, report.code, request.outcome, request.code]
  }

  for (const code of SUPPORTED) {
    // The same two codes close the run once it was admitted, whether or not the client had the prompt.
    expect(await stopped(codexDown(BUILDER, code, true))).toEqual(["unknown", code, "not_sent", code])
    expect(await stopped(codexDown(BUILDER, code, true, true))).toEqual(["unknown", code, "lost", code])
    // A client that skipped the permission and says that it had the prompt is believed.
    expect(await stopped(codexDown(BUILDER, code, false, true))).toEqual(["unknown", code, "lost", code])
  }
  const eager: Fake = { ...fake(BUILDER, build), answer: async () => { throw new WorkerError("service_failed", "sent") } }
  expect(await stopped(eager)).toEqual(["unknown", "service_failed", "lost", "service_failed"])

  const closed: readonly CodexFailureCode[] = [
    "client_unsafe", "client_unsupported", "client_changed", "profile_unsafe", "account_unavailable", "catalog_mismatch",
    "catalog_stale", "model_missing", "model_superseded", "version_ambiguous", "timed_out", "process_failed",
    "startup_mismatch", "service_mismatch", "cancelled", "internal"
  ]
  for (const code of closed) {
    expect(await stopped(codexDown(BUILDER, code))).toEqual(["ended", "worker_failed", "not_sent", code])
  }
  // An error that only borrows the name of a code proves nothing about its prompt.
  const borrowed: Fake = {
    ...fake(BUILDER, build),
    answer: async () => { throw Object.assign(new Error("private words"), { code: "client_unavailable" }) }
  }
  expect(await stopped(borrowed)).toEqual(["ended", "worker_failed", "not_sent", "worker_failed"])
  expect([third.prompts, backup.prompts]).toEqual([[], []])

  // An alternate obeys the same rules. After its own prompt or its wrong answer, the next one is not asked.
  const wrong = (served: Partial<ServiceAnswer>): Fake => ({
    ...fake(THIRD, build),
    answer: async (prompt, _signal, admitted) => {
      await admitted()
      return { model: THIRD.model, effort: THIRD.effort, text: build(prompt), ...served }
    }
  })
  const seconds: Array<[second: Fake, outcome: "ended" | "unknown", code: string, request: RequestOutcome]> = [
    [codexDown(THIRD, "client_unavailable", true, true), "unknown", "client_unavailable", "lost"],
    [wrong({ model: BUILDER.model }), "ended", "model_mismatch", "rejected"],
    [wrong({ effort: "high" }), "ended", "effort_mismatch", "rejected"]
  ]
  for (const [second, outcome, code, request] of seconds) {
    const reason = "client_unavailable"
    const { notes, run } = await direct(f, {
      grant, onRequest, workers: [codexDown(BUILDER, reason), second, backup, f.reviewer]
    })
    const launch = attemptOf(f)
    expect(await run(launch), code).toMatchObject({ t: "settled", outcome, code })
    expect(seen.splice(0), code).toEqual([
      requestOf(launch, { outcome: "not_sent", code: reason }),
      requestOf(launch, { role: "alternate", selectedRoute: "third", reason, model: THIRD.model, outcome: request, code })
    ])
    expect(notes).toEqual([])
  }
  expect(backup.prompts).toEqual([])
})

test("a log that fails or meddles changes no answer, no alternate and no ending", async () => {
  const f = await fixture()
  const grant = withAlternates(f)
  let calls = 0
  const handlers: Array<NonNullable<EnactOptions["onRequest"]>> = [
    () => {
      calls += 1
      throw new Error("the log is broken")
    },
    async () => {
      calls += 1
      throw new Error("the log is broken later")
    },
    (request) => {
      calls += 1
      Object.assign(request, { selectedRoute: "third", model: "other", outcome: "lost" })
    }
  ]
  for (const onRequest of handlers) {
    const backup = fake(BACKUP, build)
    const works = await direct(f, { grant, onRequest, workers: [down(BUILDER, "client_failed"), backup, f.reviewer] })
    candidateOf(await works.run(attemptOf(f)))
    expect(backup.prompts).toHaveLength(1)
    expect(works.notes[0]).toContain(`The approved alternate ${BACKUP.model} did this work.`)
    const lost = await direct(f, { grant, onRequest, workers: [down(BUILDER, "timeout", "sent"), backup, f.reviewer] })
    expect(await lost.run(attemptOf(f))).toMatchObject({ outcome: "unknown", code: "timeout" })
    expect(backup.prompts).toHaveLength(1)
  }
  expect(calls).toBe(9)
})

test("an alternate is part of the permission and never changes who pays or where data goes", async () => {
  const f = await fixture()
  const [builder, backup, third, reviewer] = withAlternates(f).routes
  if (!builder || !backup || !third || !reviewer) throw new Error("expected four routes")
  const refused: Array<Grant["routes"]> = [
    [{ ...builder, alternates: ["nobody"] }, backup, reviewer],
    [{ ...builder, alternates: ["builder"] }, backup, reviewer],
    [{ ...builder, alternates: ["backup", "backup"] }, backup, reviewer],
    [{ ...builder, alternates: ["reviewer"] }, backup, reviewer],
    [builder, backup, third, { ...reviewer, alternates: ["backup"] }],
    ...(["provider", "account", "payer", "destination"] as const).map((field): Grant["routes"] =>
      [{ ...builder, alternates: ["backup"] }, { ...backup, route: { ...BACKUP, [field]: "elsewhere" } }, reviewer])
  ]
  for (const routes of refused) {
    await expect(direct(f, { grant: { ...f.grant, routes } })).rejects.toThrow("invalid_grant")
  }
  const plain: Grant = { ...f.grant, routes: [{ ...builder, alternates: [] }, backup, third, reviewer] }
  const none: Grant = { ...f.grant, routes: [{ role: "build", route: BUILDER }, backup, third, reviewer] }
  // An empty list means what the older form without the field meant.
  expect(envelopeOf(plain)).toBe(envelopeOf(none))
  const orders = [["third", "backup"], ["backup", "third"]].map((alternates) =>
    envelopeOf({ ...f.grant, routes: [{ ...builder, alternates }, backup, third, reviewer] }))
  expect(new Set([...orders, envelopeOf(plain)]).size).toBe(3)
})

test("state and evidence made under one grant refuse every other grant", async () => {
  const f = await fixture()
  const first = await direct(f)
  const launch = attemptOf(f)
  const { digest, tree } = candidateOf(await first.run(launch))
  const { evidence } = first
  const { base, repo, revision, task } = launch
  const check = (): Extract<Launch, { flow: "check" }> => ({
    flow: "check", run: fresh("run"), task, revision, repo, base, candidate: digest, tree,
    requirement: "merge-markers", spec: MERGE_MARKERS.spec
  })

  const again = await direct(f, { evidence, grant: { ...f.grant, routes: [...f.grant.routes].reverse() } })
  expect(again.enactment.envelope).toBe(envelopeOf(f.grant))
  expect(await again.run(check())).toMatchObject({ t: "proved", verdict: "passed", candidate: digest })
  expect(await again.run({ ...check(), tree: base })).toMatchObject({ outcome: "ended", code: "candidate_mismatch" })

  const grant: Grant = { ...f.grant, author: { name: "Someone Else", email: "other@example.invalid" } }
  await expect(direct(f, { grant })).rejects.toThrow("envelope_changed")
  const stateDir = join(f.root, "other-state")
  mkdirSync(stateDir, { mode: 0o700 })
  const other = await direct(f, {
    grant, stateDir, evidence, git: await GitWorkspaces.open({ git: GIT, stateDir })
  })
  expect(await other.run(check())).toMatchObject({ outcome: "ended", code: "envelope_changed" })

  // A revision never drops an earlier candidate that it cannot find.
  expect(await again.run(attemptOf(f, { task, revision: 2, seed: hex("0") })))
    .toMatchObject({ outcome: "ended", code: "candidate_missing" })
  expect(f.builder.prompts).toHaveLength(1)

  const broken: Array<Partial<Grant>> = [
    { requirements: [{ kind: "check", id: "merge-markers", spec: hex("0") }] },
    { requirements: [{ kind: "review", id: "second-look", spec: reviewSpec(BUILDER), route: "builder" }] },
    { routes: [...f.grant.routes, ...f.grant.routes] },
    { author: { name: "Test <Person>", email: "person@example.invalid" } }
  ]
  for (const change of broken) {
    await expect(direct(f, { grant: { ...f.grant, ...change } })).rejects.toThrow("invalid_grant")
  }
})

test("a listed command judges only its own repository, under the exact digest that was approved", async () => {
  const f = await fixture()
  const both = ["src/slug.ts", "src/slug.test.ts"]
  /** The last word tells the scripted runner how to end. No program with this path exists. */
  const commandOf = (word: string, changes: Partial<CheckCommand> = {}): CheckCommand => ({
    runner: join(f.root, "tools/cfbox"), run: ["bun", "run", word], files: both, minutes: 5,
    confirmed: "send-listed-files-to-cloudflare", ...changes
  })
  const listed = (id: string, command: CheckCommand, repo = "orchard"): RequirementGrant =>
    ({ kind: "command", id, repo, command, spec: commandSpec(command) })
  const commands = {
    passes: commandOf("passes"), partial: commandOf("passes", { files: ["src/slug.test.ts"] }), breaks: commandOf("breaks"),
    absent: commandOf("absent"), short: commandOf("short"), stopped: commandOf("stopped"), lost: commandOf("lost"),
    crashes: commandOf("crashes")
  }
  type Runner = NonNullable<EnactOptions["runCheck"]>
  const seen: Array<Parameters<Runner>[0]> = []
  const runCheck: Runner = async (options) => {
    seen.push(options)
    switch (options.command.run.at(-1)) {
      case "breaks": return { verdict: "failed", lines: ["1 fail"] }
      case "absent": throw new CheckError("check_unavailable")
      case "short": throw new CheckError("check_input_missing")
      case "stopped": throw new CheckError("cancelled")
      case "lost": throw new CheckError("check_unknown")
      case "crashes": throw new Error("private words")
      default: return { verdict: "passed", lines: ["1 pass"] }
    }
  }
  const meadow = join(f.root, "meadow")
  mkdirSync(meadow)
  const grant: Grant = {
    ...f.grant,
    repos: [...f.grant.repos, { id: "meadow", project: meadow, files: ["src/slug.ts"], create: [] }],
    // Two repositories may use the same name for different commands.
    requirements: [...Object.entries(commands).map(([id, command]) => listed(id, command)), listed("passes", commands.breaks, "meadow")]
  }
  const { enactment, evidence, run } = await direct(f, { grant, runCheck })
  const required = (repo: string) => enactment.resolve({ repo, base: f.base, route: "builder" })?.requirements
  expect(required("orchard")?.map(({ id }) => id)).toEqual(Object.keys(commands))
  expect(required("meadow")).toEqual([{ kind: "check", id: "passes", spec: commandSpec(commands.breaks) }])

  const sealed = async (text: string) => {
    const launch = attemptOf(f, { text })
    return { launch, ...candidateOf(await run(launch)) }
  }
  const change = await sealed(TEXT)
  const check = (id: keyof typeof commands, { digest, launch, tree } = change, changes: object = {}): Extract<Launch, { flow: "check" }> => ({
    flow: "check", run: fresh("run"), task: launch.task, revision: 1, repo: "orchard", base: f.base, candidate: digest, tree,
    requirement: id, spec: commandSpec(commands[id]), ...changes
  })
  const judged = async (id: keyof typeof commands, subject = change) => {
    const report = await run(check(id, subject))
    if (report.t !== "proved") throw new Error(`expected a verdict and got ${JSON.stringify(report)}`)
    return { verdict: report.verdict, log: new TextDecoder().decode(evidence.read(report.log) ?? undefined) }
  }
  const before = fingerprint(f)
  const sent = "Sent to Cloudflare for at most 5 minutes, and nothing else from the repository:"
  const passed = await judged("passes")
  expect(passed.verdict).toBe("passed")
  expect(passed.log).toEndWith(`candidate ${change.digest}\nresult passed\n${sent}\n${both.join("\n")}\n\n1 pass\n`)
  // The runner gets the approved command and the sealed tree, and nothing about the task or this host.
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({ command: commands.passes, project: f.project, tree: change.tree, stateDir: f.stateDir })
  expect(Object.keys(seen[0] ?? {}).sort()).toEqual(["command", "git", "project", "signal", "stateDir", "tree"])
  const broken = await judged("breaks")
  expect(broken.verdict).toBe("failed")
  expect(broken.log).toEndWith("\n\n1 fail\n")

  // A pass is a weaker one when the check did not get the whole change, or when the change edits the tests.
  const partial = await judged("partial")
  expect(partial.verdict).toBe("consistent")
  expect(partial.log).toContain(
    `result consistent\nThe check did not get these changed files, so a pass proves less.\nsrc/slug.ts\n${sent}\nsrc/slug.test.ts\n`)
  const tested = await judged("passes", await sealed("append src/slug.test.ts export const tested = true"))
  expect(tested.verdict).toBe("consistent")
  expect(tested.log).toContain("result consistent\nThe change also edits how this check works, so a pass proves less.\nSent to")

  // Only a job that may still run is unknown. An error that nobody declared proves nothing either.
  const settled = async (launched: Launch, outcome: "ended" | "unknown", code: string): Promise<void> => {
    expect(await run(launched)).toEqual({ t: "settled", task: launched.task, run: launched.run, outcome, code })
  }
  await settled(check("absent"), "ended", "check_unavailable")
  await settled(check("short"), "ended", "check_input_missing")
  await settled(check("stopped"), "ended", "cancelled")
  await settled(check("lost"), "unknown", "check_unknown")
  await settled(check("crashes"), "unknown", "unexpected")
  const calls = seen.length
  await settled(check("passes", change, { spec: commandSpec(commands.breaks) }), "ended", "not_granted")
  await settled(check("passes", change, { repo: "meadow" }), "ended", "not_granted")
  await settled(check("passes", change, { tree: f.base }), "ended", "candidate_mismatch")
  expect(seen).toHaveLength(calls)
  expect(fingerprint(f)).toEqual(before)

  // Every part of the consent is part of the permission, and a digest never stands for two of them.
  const only = (item: RequirementGrant): Grant => ({ ...grant, requirements: [item] })
  const { passes } = commands
  const forms = [
    listed("passes", passes), listed("passes", { ...passes, runner: join(f.root, "other/cfbox") }),
    listed("passes", { ...passes, run: ["bun", "test"] }), listed("passes", { ...passes, files: ["src/slug.ts"] }),
    listed("passes", { ...passes, minutes: 6 }), listed("passes", passes, "meadow"), listed("other", passes)
  ]
  expect(new Set(forms.map((item) => envelopeOf(only(item)))).size).toBe(forms.length)
  for (const item of [{ ...listed("passes", passes), spec: hex("0") }, listed("passes", passes, "nowhere")]) {
    await expect(direct(f, { grant: only(item) })).rejects.toThrow("invalid_grant")
  }
})

test("the reasons of a weaker pass come from the sealed change and the exact command, or not at all", async () => {
  const f = await fixture()
  const commandOf = (...files: string[]): CheckCommand => ({
    runner: join(f.root, "tools/cfbox"), run: ["bun", "--no-install", "test"], files, minutes: 5,
    confirmed: "send-listed-files-to-cloudflare"
  })
  const commands = {
    all: commandOf("src/slug.ts", "src/slug.test.ts"), source: commandOf("src/slug.ts"), tests: commandOf("src/slug.test.ts")
  }
  type Name = keyof typeof commands
  const grant: Grant = {
    ...f.grant,
    requirements: Object.entries(commands).map(([id, command]): RequirementGrant =>
      ({ kind: "command", id, repo: "orchard", command, spec: commandSpec(command) }))
  }
  const passes: EnactOptions["runCheck"] = async () => ({ verdict: "passed", lines: ["1 pass"] })
  const { enactment, evidence, run } = await direct(f, { grant, runCheck: passes })

  /** The task as it is once a real attempt was sealed and these checks of it have ended. */
  const reviewed = async (request: string, ...names: Name[]): Promise<Task> => {
    const launch = attemptOf(f, { text: request })
    const { base, repo, revision, route, task, text } = launch
    const candidate = candidateOf(await run(launch))
    const requirements = names.map((id) => ({ kind: "check" as const, id, spec: commandSpec(commands[id]) }))
    const proofs: Proof[] = []
    for (const { id, spec } of requirements) {
      const report = await run({
        flow: "check", run: fresh("run"), task, revision, repo, base, candidate: candidate.digest, tree: candidate.tree,
        requirement: id, spec
      })
      if (report.t !== "proved") throw new Error(`expected a verdict and got ${JSON.stringify(report)}`)
      proofs.push({ id, kind: "check", independent: false, verdict: report.verdict, log: report.log, failures: 0 })
    }
    return {
      id: task, rev: 1, at: 0, revision, updated: revision, text, branch: "smithers/fixture", seed: null,
      plan: { repo, base, route: { id: route, provider: "anthropic" }, requirements },
      stopRequested: false, problem: null, note: null, runs: [], candidate, proofs, decision: null, applied: null
    }
  }
  const TESTED = "append src/slug.test.ts export const tested = true"
  const [edited, partial] = [{ edited: true, partial: false }, { edited: false, partial: true }]
  const both = { edited: true, partial: true }
  const cases: ReadonlyArray<readonly [request: string, names: Name[], limits: CheckLimits]> = [
    [TESTED, ["all"], edited],
    [TEXT, ["tests"], partial],
    [`${TEXT}\n${TESTED}`, ["tests"], both],
    // The log also speaks of the edited test here. This check never got that test, so only the gap is certain.
    [TESTED, ["source"], partial],
    // Two checks, each with a reason of its own. A full pass beside a weaker one adds none.
    [TESTED, ["all", "source"], both],
    [TEXT, ["all", "tests"], partial]
  ]
  const reads = spyOn(evidence, "read")
  for (const [request, names, limits] of cases) {
    const task = await reviewed(request, ...names)
    reads.mockClear()
    expect([request, names, enactment.limits(task)]).toEqual([request, names, limits])
    // One look at the sealed list, however many checks there are. No log and no diff is ever opened.
    expect(reads.mock.calls).toEqual([[task.candidate?.files ?? ""]])
  }

  const full = await reviewed(TEXT, "all")
  expect(full.proofs).toMatchObject([{ verdict: "passed" }])
  const weaker = await reviewed(TESTED, "all")
  const { candidate, plan, proofs } = weaker
  if (candidate === null) throw new Error("expected a candidate")
  const [proof] = proofs
  if (proof === undefined) throw new Error("expected a proof")
  const required = (id: string, spec = hex("0")) => ({ kind: "check" as const, id, spec })
  reads.mockClear()
  const unexplained: Task[] = [
    // Nothing to explain
    full, { ...weaker, candidate: null, proofs: [] }, { ...weaker, proofs: [{ ...proof, verdict: "failed" }] },
    // Another definition under the same name, the same definition under another name, and another repository
    { ...weaker, plan: { ...plan, requirements: [required("all")] } },
    { ...weaker, plan: { ...plan, requirements: [required("older", commandSpec(commands.all))] }, proofs: [{ ...proof, id: "older" }] },
    { ...weaker, plan: { ...plan, repo: "meadow" } },
    // One known reason does not speak for a check that has none
    { ...weaker, plan: { ...plan, requirements: [...plan.requirements, required("older")] }, proofs: [proof, { ...proof, id: "older" }] }
  ]
  for (const task of unexplained) expect(enactment.limits(task)).toBeNull()
  expect(reads).not.toHaveBeenCalled()
  // This verdict does not follow from the rule of this host, so an older one must have given it.
  expect(enactment.limits({ ...full, proofs: [{ ...proof, verdict: "consistent" }] })).toBeNull()

  const broken: ReadonlyArray<readonly [changes: Partial<Task>, code: string]> = [
    [{ id: "elsewhere" }, "candidate_missing"], [{ candidate: { ...candidate, digest: hex("0") } }, "candidate_missing"],
    [{ revision: 2 }, "candidate_mismatch"], [{ candidate: { ...candidate, tree: f.base } }, "candidate_mismatch"],
    [{ candidate: { ...candidate, files: candidate.diff } }, "candidate_mismatch"]
  ]
  for (const [changes, code] of broken) expect(() => enactment.limits({ ...weaker, ...changes })).toThrow(code)

  // A host that opens the same state later explains the same pass.
  expect((await direct(f, { grant, evidence })).enactment.limits(weaker)).toEqual(edited)
})

test("the files of a change are counted against its base from the sealed list alone, or not at all", async () => {
  const f = await fixture()
  const { enactment, evidence, run } = await direct(f)
  /** The task as it is once a real attempt was sealed. */
  const sealed = async (changes: Partial<Attempt>): Promise<Task & { candidate: Candidate }> => {
    const launch = attemptOf(f, changes)
    const { base, repo, revision, route, seed, task, text } = launch
    return {
      id: task, rev: 1, at: 0, revision, updated: revision, text, branch: "smithers/fixture", seed,
      plan: { repo, base, route: { id: route, provider: "anthropic" }, requirements: [] },
      stopRequested: false, problem: null, note: null, runs: [], candidate: candidateOf(await run(launch)), proofs: [],
      decision: null, applied: null
    }
  }
  const TESTED = "append src/slug.test.ts export const tested = true"
  const first = await sealed({ text: TESTED })
  // This revision asks for one new thing, and its change still holds the file from before.
  const second = await sealed({ task: first.id, revision: 2, seed: first.candidate.digest, text: TEXT })
  const reads = spyOn(evidence, "read")
  for (const [task, counts] of [
    [first, { added: 1, modified: 0, deleted: 0 }], [second, { added: 1, modified: 1, deleted: 0 }]
  ] as const) {
    reads.mockClear()
    expect(enactment.fileCounts(task)).toEqual(counts)
    // The list of files is the only text that is opened. The diff stays closed.
    expect(reads.mock.calls).toEqual([[task.candidate.files]])
  }
  reads.mockClear()
  expect(enactment.fileCounts({ ...second, candidate: null })).toBeNull()
  expect(reads).not.toHaveBeenCalled()

  const { candidate, plan } = second
  const broken: ReadonlyArray<readonly [changes: Partial<Task>, code: string]> = [
    [{ id: "elsewhere" }, "candidate_missing"], [{ candidate: { ...candidate, digest: hex("0") } }, "candidate_missing"],
    [{ plan: { ...plan, base: hex("0").slice(24) } }, "candidate_missing"], [{ plan: { ...plan, repo: "meadow" } }, "not_granted"],
    // The change of an earlier revision, and one of this revision with something else beside it
    [{ candidate: first.candidate }, "candidate_mismatch"], [{ revision: 3 }, "candidate_mismatch"],
    [{ candidate: { ...candidate, tree: f.base } }, "candidate_mismatch"],
    [{ candidate: { ...candidate, files: first.candidate.files } }, "candidate_mismatch"]
  ]
  for (const [changes, code] of broken) expect(() => enactment.fileCounts({ ...second, ...changes })).toThrow(code)

  // A host that opens the same state later counts the same.
  expect((await direct(f, { evidence })).enactment.fileCounts(second)).toEqual({ added: 1, modified: 1, deleted: 0 })
})

test("stop refuses a late answer and holds a lost one as unknown", async () => {
  const f = await fixture()
  const app = await openApp(f)
  let sent = Promise.withResolvers<void>()
  f.builder.reply = async (prompt, signal) => {
    sent.resolve()
    await aborted(signal)
    return build(prompt)
  }
  await app.service.submit(start(f, "r1", TEXT))
  await prompted(app, sent.promise)
  await app.service.submit(stop("r2", taskAt(app)))
  await app.idle()
  expect(taskAt(app)).toMatchObject({ phase: "stopped", candidate: null, runs: [], workersUpdated: false })
  expect(app.unresolved()).toEqual([])

  sent = Promise.withResolvers<void>()
  f.builder.reply = async (_prompt, signal) => {
    sent.resolve()
    await aborted(signal)
    throw new WorkerError("cancelled", "sent")
  }
  await app.service.submit(start(f, "r3", TEXT))
  await prompted(app, sent.promise)
  await app.service.submit(stop("r4", taskAt(app, 1)))
  await app.idle()
  expect(taskAt(app, 1)).toMatchObject({ phase: "unknown", candidate: null })
  const [lost] = app.unresolved()
  expect(lost).toMatchObject({ flow: "attempt", code: "cancelled", reconcilable: true })
  expect(await app.service.submit(revise("r5", taskAt(app, 1), TEXT))).toEqual({ ok: false, code: "outcome_unknown" })

  app.reconcile(lost?.run ?? "", { commit: null, evidence: "process-group-empty" })
  await app.idle()
  expect(taskAt(app, 1)).toMatchObject({ phase: "stopped", candidate: null, runs: [] })
  expect(f.builder.prompts).toHaveLength(2)
  expect(refs(f)).toEqual(["refs/heads/main"])
})

test("a failed or missing proof blocks the branch and keeps its evidence", async () => {
  const f = await fixture()
  const app = await openApp(f)
  const marker = "<".repeat(7)
  // The first added line looks like a file header inside the diff.
  await app.service.submit(start(f, "r1", [
    "append src/slug.ts ++ b/elsewhere.ts",
    `append src/slug.ts ${marker} ours`,
    "append src/slug.test.ts export const bad = true"
  ].join("\n")))
  await app.idle()
  const failed = taskAt(app)
  expect(failed).toMatchObject({
    phase: "review", blocked: "proof_failed", evidence: { label: "failed", passed: 0, reviews: 0, failures: 2 }
  })
  expect(logOf(app, failed, "merge-markers"))
    .toContain(`3 added lines read, 1 with a marker\nsrc/slug.ts line 3 starts with ${marker}\n`)
  expect(logOf(app, failed, "second-look")).toContain("result failed")
  expect(await app.service.submit(propose("r2", failed))).toEqual({ ok: false, code: "proof_failed" })

  f.reviewer.reply = () => "Looks good."
  await app.service.submit(start(f, "r3", TEXT))
  await app.idle()
  const unproven = taskAt(app, 1)
  expect(unproven).toMatchObject({ blocked: "proof_missing", problem: "bad_review" })
  expect(unproven.proofs.map(({ verdict }) => verdict)).toEqual(["passed", null])
  expect(await app.service.submit(propose("r4", unproven))).toEqual({ ok: false, code: "proof_missing" })
  expect(refs(f)).toEqual(["refs/heads/main"])
})

test("a review counts only with one final verdict for the exact candidate", async () => {
  const f = await fixture()
  const { run } = await direct(f)
  const launch = attemptOf(f)
  const { digest, tree } = candidateOf(await run(launch))
  const { base, repo, revision, task, text } = launch
  const review = (): Extract<Launch, { flow: "review" }> => ({
    flow: "review", run: fresh("run"), task, revision, repo, base, candidate: digest, tree,
    requirement: "second-look", spec: reviewSpec(REVIEWER), route: "reviewer", text
  })
  const refused = async (launched: Launch, code: string): Promise<void> => {
    expect(await run(launched)).toEqual({ t: "settled", task, run: launched.run, outcome: "ended", code })
  }
  await refused({ ...review(), spec: hex("0") }, "not_granted")
  await refused({ ...review(), route: "builder" }, "not_granted")
  expect(f.reviewer.prompts).toEqual([])

  const passed = `verdict passed ${digest}`
  const malformed = [
    "Fine.",
    passed,
    `Fine.\n${passed}\nThe rest was cut`,
    `Fine.\nverdict passed ${hex("0")}`,
    `Fine.\nverdict failed ${digest}\n${passed}`
  ]
  for (const reply of malformed) {
    f.reviewer.reply = () => reply
    await refused(review(), "bad_review")
  }
  f.reviewer.reply = judge
  f.reviewer.served = { model: "fixture-review-2" }
  await refused(review(), "model_mismatch")
  f.reviewer.served = {}
  expect(await run(review())).toMatchObject({ t: "proved", candidate: digest, verdict: "passed" })
  const prompt = f.reviewer.prompts.at(-1) ?? ""
  expect(prompt).toContain(`REQUEST\nBEGIN ${digest}\n${TEXT}\nEND ${digest}`)
  expect(prompt).toContain("\n+export const limit = 40\n")
})

test("a branch is planned before it exists and an unclear result is never repeated", async () => {
  const f = await fixture()
  const { accepted, enactment, evidence, run } = await direct(f)
  const launch = attemptOf(f)
  const { digest, tree } = candidateOf(await run(launch))
  const { base, repo, revision, task } = launch
  const branch = taskBranch(task, 1, TEXT)
  const ref = `refs/heads/${branch}`
  const applyOf = (changes: Partial<Apply> = {}): Apply => ({
    flow: "apply", run: fresh("run"), task, revision, repo, base, candidate: digest, tree, branch,
    decision: fresh("decision"), subject: hex("a"), by: PERSON.actor, ...changes
  })
  const refused = async (code: string, apply = applyOf(), signal?: AbortSignal): Promise<void> => {
    expect(await run(apply, signal)).toEqual({ t: "settled", task, run: apply.run, outcome: "ended", code })
  }

  await refused("cancelled", applyOf(), AbortSignal.abort())
  await refused("candidate_mismatch", applyOf({ tree: base }))
  await refused("wrong_branch", applyOf({ branch: "main" }))
  // The repository moved on, so the first approval only says so. base.test.ts looks at what follows.
  move(f)
  await refused("base_unconfirmed")
  restore(f)
  const file = join(checkouts(f)[0] ?? "", "src/slug.ts")
  const reviewed = readFileSync(file, "utf8")
  writeFileSync(file, "edited after the review\n")
  await refused("candidate_changed")
  writeFileSync(file, reviewed)
  expect(accepted).toEqual([])
  expect(refs(f)).toEqual(["refs/heads/main"])

  git(f.project, ["update-ref", ref, base])
  await refused("ref_conflict")
  expect(git(f.project, ["rev-parse", ref])).toBe(base)
  git(f.project, ["update-ref", "-d", ref])

  const apply = applyOf()
  const seen: unknown[] = []
  const report = await enactment.enact(apply, new AbortController().signal, (commit) => {
    seen.push(commit, evidence.planned(apply), refs(f).includes(ref))
  }, null)
  if (report.t !== "applied") throw new Error("expected a branch")
  expect(seen).toEqual([report.commit, report.commit, false])
  expect(git(f.project, ["rev-parse", ref])).toBe(report.commit)
  git(f.project, ["update-ref", "-d", ref])

  // Git finishes its work here and only the reply is lost.
  const lossy: EnactOptions["git"] = {
    compare: (project, commit) => f.git.compare(project, commit),
    prepare: (work, commit, options) => f.git.prepare(work, commit, options),
    tracked: (project, commit) => f.git.tracked(project, commit),
    seal: (work) => f.git.seal(work),
    commit: (work, candidate, details) => f.git.commit(work, candidate, details),
    export: (project, tree, folder) => f.git.export(project, tree, folder),
    apply: async (work, target) => {
      await f.git.apply(work, target)
      throw new GitError("timed_out")
    }
  }
  const lost = await direct(f, { evidence, git: lossy })
  const unclear = applyOf()
  expect(await lost.run(unclear)).toMatchObject({ outcome: "unknown", code: "timed_out" })
  const planned = evidence.planned(unclear) ?? ""
  expect(lost.accepted).toEqual([planned])
  expect(git(f.project, ["rev-parse", ref])).toBe(planned)
  expect(await lost.run(unclear)).toMatchObject({ outcome: "unknown", code: "already_entered" })
  expect(await run(unclear)).toMatchObject({ outcome: "unknown", code: "already_planned" })
  expect(lost.accepted).toHaveLength(1)
  expect(git(f.project, ["rev-parse", ref])).toBe(planned)
})

test("a commit right before the branch is created is noticed, and the person decides about it too", async () => {
  const f = await fixture()
  const { git: real } = f
  let races = 0
  const racing: EnactOptions["git"] = {
    compare: (project, commit) => real.compare(project, commit),
    prepare: (work, commit, options) => real.prepare(work, commit, options),
    tracked: (project, commit) => real.tracked(project, commit),
    seal: (work) => real.seal(work),
    export: (project, tree, folder) => real.export(project, tree, folder),
    apply: (work, target) => real.apply(work, target),
    // The host has looked at HEAD by now, and the person commits while Git writes the new commit.
    commit: async (work, candidate, details) => {
      const commit = await real.commit(work, candidate, details)
      if (races > 0) {
        races -= 1
        move(f)
      }
      return commit
    }
  }
  const { accepted, run } = await direct(f, { git: racing })
  const launch = attemptOf(f)
  const { digest, tree } = candidateOf(await run(launch))
  const { base, repo, revision, task } = launch
  const branch = taskBranch(task, 1, TEXT)
  const approve = (): Promise<TerminalReport> => run({
    flow: "apply", run: fresh("run"), task, revision, repo, base, candidate: digest, tree, branch,
    decision: fresh("decision"), subject: hex("a"), by: PERSON.actor
  })

  // HEAD leaves the base, and then it leaves the commit that the person was told about.
  races = 2
  for (const moves of [1, 2]) {
    expect(await approve()).toMatchObject({ t: "settled", outcome: "ended", code: "base_unconfirmed" })
    expect(accepted).toHaveLength(moves)
    expect(refs(f)).toEqual(["refs/heads/main"])
  }
  const head = git(f.project, ["rev-parse", "HEAD"])
  const report = await approve()
  if (report.t !== "applied") throw new Error(`expected a branch and got ${JSON.stringify(report)}`)
  expect(git(f.project, ["rev-parse", `refs/heads/${branch}^`])).toBe(base)
  expect(git(f.project, ["rev-parse", "HEAD"])).toBe(head)
})

test("a proposal test that begins after the approval ends it before Git creates the branch", async () => {
  const f = await fixture()
  const { git: real } = f
  let begins: ProposalIdentity | null = null
  let commits = 0
  const racing: EnactOptions["git"] = {
    compare: (project, commit) => real.compare(project, commit),
    prepare: (work, commit, options) => real.prepare(work, commit, options),
    tracked: (project, commit) => real.tracked(project, commit),
    seal: (work) => real.seal(work),
    export: (project, tree, folder) => real.export(project, tree, folder),
    apply: (work, target) => real.apply(work, target),
    // The host has looked for a test by now, and the app saves that one begins while Git writes the new commit.
    commit: async (work, candidate, details) => {
      const commit = await real.commit(work, candidate, details)
      commits += 1
      if (begins !== null) save(f.root, begins, "started")
      return commit
    }
  }
  const { accepted, evidence, run } = await direct(f, { git: racing, hold: (proposal) => holdOf(f.root, proposal) })
  const launch = attemptOf(f)
  const { digest, tree } = candidateOf(await run(launch))
  const { base, repo, revision, task } = launch
  const branch = taskBranch(task, 1, TEXT)
  const identity: ProposalIdentity = { repo, task, revision, base, candidate: digest, tree }
  const applyOf = (): Apply => ({
    flow: "apply", run: fresh("run"), task, revision, repo, base, candidate: digest, tree, branch,
    decision: fresh("decision"), subject: hex("a"), by: PERSON.actor
  })

  begins = identity
  const late = applyOf()
  expect(await run(late)).toEqual({ t: "settled", task, run: late.run, outcome: "ended", code: "proposal_testing" })
  expect(evidence.planned(late)).toBeNull()
  expect(commits).toBe(1)

  // A test that is known before the launch ends it earlier, so Git writes no commit for it either.
  begins = null
  save(f.root, identity, "failed")
  expect(await run(applyOf())).toMatchObject({ outcome: "ended", code: "proposal_unresolved" })
  writeFileSync(recordPath(f.root, identity), "{")
  expect(await run(applyOf())).toMatchObject({ outcome: "ended", code: "proposal_unreadable" })
  expect(commits).toBe(1)
  expect(accepted).toEqual([])
  expect(refs(f)).toEqual(["refs/heads/main"])

  // A failure of another revision has no part in this one.
  save(f.root, { ...identity, revision: revision + 1 }, "failed")
  save(f.root, identity, "passed")
  expect((await run(applyOf())).t).toBe("applied")
  expect(refs(f)).toEqual(["refs/heads/main", `refs/heads/${branch}`])
})

test("a person's own commit keeps earlier work, and its branch then needs a second approval", async () => {
  const f = await fixture()
  const app = await openApp(f)
  expect(await app.service.submit(start(f, "r1", TEXT))).toMatchObject({ ok: true })
  await app.idle()
  const reviewed = taskAt(app)
  expect(reviewed.phase).toBe("review")

  move(f)
  const before = fingerprint(f)
  const approve = async (host: App, req: string): Promise<TaskRow> => {
    expect(await host.service.submit(propose(req, taskAt(host)))).toMatchObject({ ok: true })
    const { decision } = taskAt(host)
    if (decision === null) throw new Error("expected a decision")
    await host.service.press({ ...caller(`${req}-yes`), decision: decision.id, subject: decision.subject })
    await host.idle()
    return taskAt(host)
  }
  // The old base is no longer offered for new work. The change that was made on it stays and can still be used.
  expect(await app.service.submit(start(f, "r2", TEXT))).toMatchObject({ ok: false, code: "plan_mismatch" })
  expect(await approve(app, "r3")).toMatchObject({
    phase: "review", blocked: null, applied: null, problem: "base_unconfirmed", candidate: reviewed.candidate
  })
  expect(refs(f)).toEqual(["refs/heads/main"])

  // The same permission opens the same state again, because the base is not part of it. The next host also knows
  // what the person was told.
  await app.shut()
  const again = await openApp(f)
  expect(taskAt(again).id).toBe(reviewed.id)
  expect(again.evidence.read(reviewed.candidate?.diff ?? "")).not.toBeNull()
  const { applied, branch, phase, problem } = await approve(again, "r4")
  expect([phase, problem]).toEqual(["applied", null])
  const ref = `refs/heads/${branch}`
  expect(refs(f)).toEqual(["refs/heads/main", ref])
  expect(git(f.project, ["rev-parse", ref])).toBe(applied?.commit ?? "")
  expect(git(f.project, ["rev-parse", `${ref}^`])).toBe(f.base)
  expect(fingerprint(f)).toEqual(before)
})

test("a folder grant covers tracked source files and new ones", async () => {
  const f = await fixture()
  const grant: Grant = { ...f.grant, repos: [{ id: "orchard", project: f.project, files: [], create: [], folders: ["src/"] }] }
  expect(envelopeOf(grant)).not.toBe(envelopeOf(f.grant))
  const { evidence, run } = await direct(f, { grant })
  const text = `${TEXT}\nappend src/extra.ts export const extra = true`
  const candidate = candidateOf(await run(attemptOf(f, { text })))
  expect(f.builder.prompts[0]).toContain('FILE "src/slug.ts"')
  expect(f.builder.prompts[0]).not.toContain(UNAPPROVED)
  const files = new TextDecoder().decode(evidence.read(candidate.files) ?? undefined)
  expect(files).toContain("src/extra.ts")
  expect(files).toContain("src/slug.ts")

  for (const folders of [["src"], ["../"], ["/"], [""]]) {
    await expect(direct(f, { grant: { ...grant, repos: [{ id: "orchard", project: f.project, files: [], create: [], folders }] } }))
      .rejects.toThrow("invalid_grant")
  }
})
