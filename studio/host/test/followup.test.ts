/** Messages that continue a task, from the durable command to three turns on a real repository. */
import { Principal } from "@smthrs/app-core"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { taskBranch } from "../src/branch.ts"
import {
  type ActiveRun, AUTO_BRANCH, type CatalogOptions, FOLLOWUP_CAPABILITY, openCatalog, type Outcome, type PlanRequest,
  type Reply, type SubmitFrame
} from "../src/catalog.ts"
import { referencesIn } from "../src/context.ts"
import { type Candidate, isLaunch, LIMITS, type Phase, type Plan, readCommand, type TaskRow } from "../src/domain.ts"
import { StateStore } from "../src/store.ts"
import { decodeClient, type JsonObject } from "../src/wire.ts"
import { build, git, judge, makeProject, makeSettings, Peer, type Scripted, scripted, SLUG } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const OWNER = "owner"
const PERSON = { session: "person-secret", actor: "person-1" }
const FRAME = { session: "frame-secret", plugin: "helper", actor: "helper" }
const BASE = "0123456789abcdef0123456789abcdef01234567"
const hex = (digit: string, length = 64): string => digit.repeat(length)
const sealOf = (digit: string): Candidate => ({ digest: hex(digit), tree: hex(digit, 40), diff: hex(digit), files: hex(digit) })
const A = sealOf("a")
const B = sealOf("b")
const ONE = "Make slugs unique"
/** The exact text between two turns. Clients show it, so a change here is a change of the protocol. */
const TURN = "\n\nFollow-up:\n"

const grants: Record<string, Principal.Grant> = {
  [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] },
  [FRAME.session]: { kind: "gui", door: "frame", plugin: FRAME.plugin, subject: OWNER, session: "frame", capabilities: [] }
}

/** Two routes are approved, so a refused route is refused although the host could serve it. */
const resolve = ({ base, repo, route }: PlanRequest): Plan | null =>
  repo === "orchard" && (route === "opus" || route === "astra")
    ? { repo, base, route: { id: route, provider: "fixture" }, requirements: [{ kind: "check", id: "unit", spec: hex("c") }] }
    : null

function scratch(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-followup-")))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

async function open(base = scratch(), options: Partial<CatalogOptions> = {}) {
  const store = StateStore.open({ directory: join(base, "state"), outside: [], workspace: "orchard", owner: OWNER })
  cleanups.push(() => store.close())
  const catalog = await openCatalog({
    store, person: PERSON, resolve,
    credentials: Principal.make({ verify: Principal.sessions(grants, { [FRAME.plugin]: [] }) }),
    ...options
  })
  return { ...catalog, store, person: catalog.clients.person("window"), frame: catalog.clients.frame(FRAME, "window") }
}
type App = Awaited<ReturnType<typeof open>>

const submit = (req: string, name: string, payload: JsonObject, seen?: { id: string; revision: number }): SubmitFrame => ({
  t: "submit", req, tag: `task.${name}`, payload,
  ...(seen === undefined ? {} : { expect: { task: seen.id, revision: seen.revision } })
})
const say = (req: string, seen: { id: string; revision: number }, text: string, more: JsonObject = {}): SubmitFrame =>
  submit(req, "followup", { text, route: "opus", ...more }, seen)

const code = (reply: Reply | Outcome): string => {
  if ("ok" in reply) return reply.ok ? "accepted" : reply.code
  return reply.t === "refused" ? reply.code : reply.t
}

const only = (app: App): TaskRow => {
  const [found, ...others] = app.clients.tasks().rows
  if (found === undefined || others.length > 0) throw new Error("expected one task")
  return found.row
}
const live = (app: App): ActiveRun => {
  const run = app.workers.runs().find(({ withdrawn }) => !withdrawn)
  if (run === undefined) throw new Error("expected a live run")
  return run
}
/** Everything that a command may write. */
const state = (app: App) => [app.clients.tasks(), app.workers.runs(), app.store.outbox()]
const attempts = (app: App) =>
  app.store.outbox().items.filter(({ kind }) => kind === "attempt").map(({ input }) => input)

async function begin(text = ONE, app?: App): Promise<App> {
  const opened = app ?? await open()
  const reply = await opened.person.submit(submit("start", "start", { text, repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH }))
  expect(code(reply)).toBe("accepted")
  return opened
}
async function acknowledge(app: App, { id: run, revision, task }: ActiveRun): Promise<void> {
  expect(code(await app.workers.fromWorker(run, "ack", { t: "acknowledge", task, revision, run }))).toBe("accepted")
}
async function settle(app: App, { id: run, task }: ActiveRun, outcome: "ended" | "unknown"): Promise<void> {
  expect(code(await app.workers.fromHost(`${run}:${outcome}`, { t: "settled", task, run, outcome, code: "worker_failed" })))
    .toBe("accepted")
}
/** Takes the live attempt to a sealed change whose check passed. */
async function seal(app: App, candidate: Candidate): Promise<void> {
  const attempt = live(app)
  const { id: run, revision, task } = attempt
  await acknowledge(app, attempt)
  expect(code(await app.workers.fromHost(`${run}:sealed`, { t: "candidate", task, revision, run, candidate }))).toBe("accepted")
  const check = live(app).id
  expect(code(await app.workers.fromHost(`${check}:proved`, {
    t: "proved", task, run: check, candidate: candidate.digest, verdict: "passed", log: hex("e")
  }))).toBe("accepted")
}
async function stop(app: App): Promise<void> {
  expect(code(await app.person.submit(submit("stop", "stop", {}, only(app))))).toBe("accepted")
}
async function propose(app: App): Promise<void> {
  await seal(app, A)
  expect(code(await app.person.submit(submit("propose", "propose", { candidate: A.digest, branch: AUTO_BRANCH }, only(app))))).toBe("accepted")
}
const press = (app: App, { decision }: TaskRow, req = "press"): Promise<Reply> => {
  if (decision === null) throw new Error("expected an open decision")
  return app.person.press({ t: "press", req, decision: decision.id, subject: decision.subject })
}

test("three turns keep every word and the sealed change, and each message starts one attempt", async () => {
  const base = scratch()
  const app = await begin(ONE, await open(base))
  await seal(app, A)
  const first = only(app)

  const second = say("r2", first, "Also per tenant")
  const repeats = await Promise.all(Array.from({ length: 4 }, () => app.person.submit(second)))
  expect(repeats.map(code)).toEqual(repeats.map(() => "accepted"))
  expect(new Set(repeats.map((reply) => JSON.stringify(reply))).size).toBe(1)
  const two = `${ONE}${TURN}Also per tenant`
  expect(only(app)).toMatchObject({
    revision: 2, phase: "starting", workersUpdated: false, text: two, plan: first.plan, seed: A.digest, candidate: null,
    proofs: [], branch: taskBranch(first.id, 2, two)
  })
  // A second screen still shows the first revision. Neither the same words nor others start more work there.
  for (const late of [say("r3", first, "Also per tenant"), say("r4", first, "Something else")]) {
    expect(code(await app.frame.submit(late))).toBe("stale_subject")
  }
  expect(attempts(app)).toHaveLength(2)

  // The model works on the second turn when the third one arrives, so nothing newer than A is sealed.
  const old = live(app)
  await acknowledge(app, old)
  expect(only(app).phase).toBe("working")
  const third = say("r5", only(app), "Keep old slugs valid")
  const steered = await app.frame.submit(third)
  expect(code(steered)).toBe("accepted")
  const three = `${two}${TURN}Keep old slugs valid`
  expect(only(app)).toMatchObject({ revision: 3, phase: "starting", workersUpdated: false, text: three, seed: A.digest })
  expect(app.workers.runs().map(({ id, withdrawn }) => [id, withdrawn])).toEqual([[old.id, true], [live(app).id, false]])
  expect(attempts(app)).toMatchObject([
    { revision: 1, route: "opus", base: BASE, text: ONE, seed: null },
    { revision: 2, route: "opus", base: BASE, text: two, seed: A.digest },
    { revision: 3, route: "opus", base: BASE, text: three, seed: A.digest }
  ])
  expect(attempts(app).every((input) => isLaunch(input))).toBe(true)
  const before = state(app)
  app.store.close()

  // Both replies were lost with the host. Asking again returns them and starts nothing.
  const again = await open(base)
  expect(await again.person.submit(second)).toEqual(repeats[0]!)
  expect(await again.frame.submit(third)).toEqual(steered)
  expect(code(await again.person.submit(say("r2", first, "Other words")))).toBe("identity_conflict")
  expect(state(again)).toEqual(before)

  const late = { t: "candidate", task: first.id, run: old.id, candidate: B } as const
  expect(code(await again.workers.fromHost("late-1", { ...late, revision: 2 }))).toBe("stale_subject")
  expect(code(await again.workers.fromHost("late-2", { ...late, revision: 3 }))).toBe("stale_run")
  await settle(again, old, "ended")
  await seal(again, B)
  expect(only(again)).toMatchObject({ phase: "review", blocked: null, candidate: { digest: B.digest }, evidence: { label: "verified" } })
  expect(code(await again.person.submit(say("r6", only(again), "Then document it")))).toBe("accepted")
  expect(attempts(again).at(-1)).toMatchObject({ revision: 4, text: `${three}${TURN}Then document it`, seed: B.digest })
})

test("a message that is damaged, too long, out of date or on another route changes nothing", async () => {
  let offered = true
  const app = await begin(ONE, await open(scratch(), { resolve: (request) => (offered ? resolve(request) : null) }))
  const task = only(app)
  const before = state(app)
  const room = LIMITS.textBytes - Buffer.byteLength(ONE + TURN)
  const cases: Array<[refusal: string, frame: SubmitFrame]> = [
    ...["", " \n\t", "\ud800", "a".repeat(room + 1), "\u00e9".repeat(Math.floor(room / 2) + 1)]
      .map((text): [string, SubmitFrame] => ["invalid_payload", say("x", task, text)]),
    ["invalid_payload", submit("x", "followup", { text: "More" }, task)],
    ["invalid_payload", submit("x", "followup", { text: "More", route: "opus" })],
    ["invalid_payload", say("x", task, "More", { repo: "orchard" })],
    ["plan_mismatch", say("x", task, "More", { route: "astra" })],
    ["plan_mismatch", say("x", task, "More", { route: "none" })],
    ["stale_subject", say("x", { ...task, revision: 2 }, "More")],
    ["not_found", say("x", { ...task, id: "missing" }, "More")]
  ]
  for (const [refusal, frame] of cases) {
    for (const client of [app.person, app.frame]) expect([frame, code(await client.submit(frame))]).toEqual([frame, refusal])
  }
  // The repository cannot be used right now, so the host offers no plan for it.
  offered = false
  expect(code(await app.person.submit(say("x", task, "More")))).toBe("plan_mismatch")
  offered = true
  expect(state(app)).toEqual(before)

  expect(code(await app.person.submit(say("full", task, "a".repeat(room))))).toBe("accepted")
  expect(Buffer.byteLength(only(app).text)).toBe(LIMITS.textBytes)
  expect(code(await app.person.submit(say("x", only(app), "b")))).toBe("invalid_payload")

  // A revision still replaces the whole request. The next message continues that one and nothing older.
  expect(code(await app.person.submit(submit("short", "revise", { text: "Only the title", route: "opus" }, only(app))))).toBe("accepted")
  expect(only(app).text).toBe("Only the title")
  expect(code(await app.person.submit(say("next", only(app), "b")))).toBe("accepted")
  expect(only(app).text).toBe(`Only the title${TURN}b`)
})

test("only a person continues a task on the commit that it started from", async () => {
  const asked: PlanRequest[] = []
  // Like the real host after a person's own commit, this one offers the earlier commit to nothing but a continuation.
  let moved = false
  const app = await begin(ONE, await open(scratch(), {
    resolve: (request) => {
      asked.push(request)
      return moved && request.continues !== true ? null : resolve(request)
    }
  }))
  const request = { repo: "orchard", base: BASE, route: "opus" }
  expect(asked.splice(0)).toEqual([request])
  moved = true
  const task = only(app)
  const before = state(app)
  const revise = (req: string, seen: TaskRow): SubmitFrame => submit(req, "revise", { text: ONE, route: "opus" }, seen)
  for (const frame of [say("f1", task, "More"), revise("f2", task)]) expect(code(await app.frame.submit(frame))).toBe("plan_mismatch")
  // A message that waits would run later, and nobody would be asked again then.
  expect(code(await app.person.submit(submit("q1", "queue", { text: "More", route: "opus" }, task)))).toBe("plan_mismatch")
  expect(asked.splice(0)).toEqual([request, request, request])
  expect(state(app)).toEqual(before)

  expect(code(await app.person.submit(say("p1", task, "More")))).toBe("accepted")
  expect(code(await app.person.submit(revise("p2", only(app))))).toBe("accepted")
  expect(asked).toEqual([{ ...request, continues: true }, { ...request, continues: true }])
  expect(only(app)).toMatchObject({ revision: 3, plan: task.plan })
  expect(attempts(app)).toMatchObject([{ revision: 1, base: BASE }, { revision: 2, base: BASE }, { revision: 3, base: BASE }])
})

test("a message never changes which source the model receives", async () => {
  const refer = (path: string, line = 1): string => `[Source ${path}:${line} · orchard@${BASE}]`
  const slug = refer("src/slug.ts")
  const chosen = `Make slugs unique ${slug}`
  const cases: Array<[request: string, message: string]> = [
    // The first would narrow the whole approved scope to one file, and the second would add a file.
    [ONE, `Look at ${slug}`],
    [chosen, `Look at ${refer("src/other.ts")}`],
    [chosen, `Look at ${refer("src/slug.ts", 2)}`],
    [chosen, `Look at ${slug}`],
    [chosen, "Look at [Source src/other.ts"],
    [ONE, `Look at ${slug.slice(1)}`],
    // Harmless alone, these two words would open a reference once more text follows.
    ["Rename the heading [Source", "More"],
    [`Look at ${slug.slice(0, -1)}`, "More"]
  ]
  for (const [request, message] of cases) {
    const app = await begin(request)
    const before = state(app)
    for (const client of [app.person, app.frame]) {
      expect([message, code(await client.submit(say("x", only(app), message)))]).toEqual([message, "invalid_payload"])
    }
    expect(state(app)).toEqual(before)
  }

  const app = await begin(chosen)
  expect(code(await app.person.submit(say("r2", only(app), "As in src/other.ts:1, also per tenant")))).toBe("accepted")
  const { text } = only(app)
  expect(text.startsWith(`${chosen}${TURN}`)).toBe(true)
  expect(referencesIn(text)).toEqual([{ path: "src/slug.ts", line: 1, repo: "orchard", commit: BASE }])
})

test("a stop, a decision, a branch and an unknown outcome are never talked over", async () => {
  const cases: Array<[phase: Phase, refusal: string, reach: (app: App) => Promise<void>]> = [
    ["stopping", "stopped", stop],
    ["stopped", "stopped", async (app) => {
      const run = live(app)
      await stop(app)
      await settle(app, run, "ended")
    }],
    ["unknown", "outcome_unknown", (app) => settle(app, live(app), "unknown")],
    ["deciding", "decision_open", propose],
    ["applying", "busy", async (app) => {
      await propose(app)
      expect(code(await press(app, only(app)))).toBe("accepted")
    }],
    ["applied", "already_applied", async (app) => {
      await propose(app)
      expect(code(await press(app, only(app)))).toBe("accepted")
      const { id: run, task } = live(app)
      expect(code(await app.workers.fromHost("applied", { t: "applied", task, run, commit: hex("f", 40) }))).toBe("accepted")
    }]
  ]
  for (const [phase, refusal, reach] of cases) {
    const app = await begin()
    await reach(app)
    expect(only(app).phase).toBe(phase)
    const before = state(app)
    for (const client of [app.person, app.frame]) {
      expect([phase, code(await client.submit(say("x", only(app), "More")))]).toEqual([phase, refusal])
    }
    expect(state(app)).toEqual(before)
  }
})

test("declined and failed work goes on, and the old decision stays closed", async () => {
  const app = await begin()
  await propose(app)
  const asked = only(app)
  expect(code(await app.person.submit(submit("deny", "deny", { decision: asked.decision?.id ?? "" }, asked)))).toBe("accepted")
  expect(code(await app.person.submit(say("r2", only(app), "Also per tenant")))).toBe("accepted")
  expect(code(await press(app, asked))).toBe("decision_closed")

  await settle(app, live(app), "ended")
  expect(only(app)).toMatchObject({ phase: "failed", problem: "worker_failed", candidate: null })
  expect(code(await app.person.submit(say("r3", only(app), "The tenant is in the path")))).toBe("accepted")
  expect(only(app)).toMatchObject({ phase: "starting", revision: 3, problem: null, decision: null, seed: A.digest })
  expect(code(await press(app, asked, "press-2"))).toBe("decision_closed")
})

test("quick messages replace each other and wait once too many old runs have not ended", async () => {
  const app = await begin()
  let last = "accepted"
  for (let turn = 2; turn <= LIMITS.runs && last === "accepted"; turn++) {
    last = code(await app.person.submit(say(`r${turn}`, only(app), "More")))
  }
  expect(last).toBe("over_limit")
  const { runs } = only(app)
  expect(runs).toHaveLength(LIMITS.runs - LIMITS.requirements)
  expect(runs.filter(({ withdrawn }) => !withdrawn)).toEqual(runs.slice(-1))

  const [oldest] = app.workers.runs()
  if (oldest === undefined) throw new Error("expected a run")
  await settle(app, oldest, "ended")
  expect(code(await app.person.submit(say("later", only(app), "More")))).toBe("accepted")
})

test("the documented frame is accepted", async () => {
  const document = await Bun.file(new URL("../../protocol/FOLLOWUP.md", import.meta.url)).text()
  const [, line = ""] = /^```submit\n(.+)\n```$/m.exec(document) ?? []
  const frame = decodeClient(line)
  expect(frame.t === "submit" && readCommand(frame.tag, frame.payload, frame.expect)).toMatchObject({ t: "followup", revision: 1 })
})

test("a real host carries three turns into one change, across a lost reply and a restart", async () => {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const models = new Map<string, Scripted>()
  const start = async (): Promise<Studio> => {
    const studio = await openStudio({
      home: join(root, "home"), settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html>"]]),
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "builder" ? build : judge)
        models.set(route.id, known)
        return known
      }
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  const lines = ["one = 1", "two = 2", "three = 3"].map((rest) => `append src/slug.ts export const ${rest}`)
  const [one = "", two = "", three = ""] = lines
  const turn = (req: string, id: string, revision: number, text: string) =>
    ({ t: "submit", req, tag: "task.followup", payload: { text, route: "builder" }, expect: { task: id, revision } })

  const studio = await start()
  const page = await Peer.web(studio.url, studio.tokens.web)
  expect(page.welcome).toMatchObject({ capabilities: expect.arrayContaining([{ id: FOLLOWUP_CAPABILITY, state: "proven" }]) })
  const builder = models.get("builder")
  if (builder === undefined) throw new Error("expected a builder")
  const id = await page.start(one, base)
  await page.until(() => page.task(id).phase === "review")
  const sealed = page.task(id).candidate?.digest ?? "none"

  // The model is still busy with the second turn when the third one arrives.
  const held = Promise.withResolvers<void>()
  builder.reply = async (prompt) => {
    if (builder.prompts.length === 2) await held.promise
    return build(prompt)
  }
  const second = turn("turn-2", id, 1, two)
  const accepted = await page.ask(second)
  expect(accepted).toMatchObject({ t: "accepted", run: id })
  await page.until(() => builder.prompts.length === 2)
  expect(await page.ask(second)).toEqual(accepted)
  expect(await page.ask(turn("turn-3", id, 2, three))).toMatchObject({ t: "accepted", run: id })
  held.resolve()
  await page.until(() => page.task(id).phase === "review" && page.task(id).revision === 3 && page.task(id).runs.length === 0)
  await studio.idle()

  const task = page.task(id)
  expect(task).toMatchObject({ text: lines.join(TURN), seed: sealed, blocked: null, workersUpdated: true, evidence: { label: "verified" } })
  expect(builder.prompts).toHaveLength(3)
  expect(builder.prompts.map((prompt) => prompt.includes("\nEARLIER CHANGE\n"))).toEqual([false, true, true])
  expect(git(project, "cat-file", "blob", `${task.candidate?.tree}:src/slug.ts`))
    .toBe(`${SLUG}export const one = 1\nexport const two = 2\nexport const three = 3`)
  expect(git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")
  await studio.close()

  const again = await start()
  const back = await Peer.web(again.url, again.tokens.web)
  expect(await back.ask(second)).toEqual(accepted)
  expect(await back.ask(turn("turn-4", id, 1, two))).toMatchObject({ t: "refused", code: "stale_subject" })
  await again.idle()
  expect(back.task(id)).toEqual(task)
  expect(builder.prompts).toHaveLength(3)
})
