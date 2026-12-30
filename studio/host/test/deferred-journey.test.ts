/**
 * A message that waits for the work in progress, on real stores, real flows, a real repository and hosts that
 * die. The rules come from the contract of `task.queue`, `task.unqueue` and `task.replace_queued`. No test asks the
 * product how it decides.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { taskBranch } from "../src/branch.ts"
import type { PlanRequest } from "../src/catalog.ts"
import { referencesIn } from "../src/context.ts"
import { isLaunch, type Launch, LIMITS, type Phase } from "../src/domain.ts"
import { HISTORY_QUERY } from "../src/history.ts"
import { askVoice } from "../src/voice-client.ts"
import { VOICE_SOCKET } from "../src/voice-session.ts"
import type { JsonObject } from "../src/wire.ts"
import {
  type Action, type Answer, attachMcp, BASE, begun, choose, type Command, command, decide, type Desk, followup, type Model,
  nameOf, type Offer, openDesk, planOf, propose, queue, queuedOf, random, read, recheck, report, revise, type Ruling,
  sealOf, SECOND, start, stop, TURN, UNIT, unqueue, usual
} from "./support/deferred.ts"
import { launch as boot, makePlace } from "./support/hosts.ts"
import {
  build, fingerprint, git, judge, makeProject, makeSettings, Peer, type Scripted, scripted, SLUG
} from "./support/scripted.ts"

setDefaultTimeout(120_000)

const ONE = "Make slugs unique"
const TWO = "After that, document it"
const BOTH = `${ONE}${TURN}${TWO}`
/** What the person wants in place of the second message. */
const THREE = "After that, add a test"
const replace = (seen: { readonly id: string; readonly revision: number }, ticket: string, text = THREE): Command =>
  command("replace_queued", { text, route: "opus", ticket }, seen)
/** Codes that would hide a missing or broken command behind a refusal. */
const FAULTS: readonly string[] = ["unavailable", "unknown_tag", "invalid_payload"]

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function scratch(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-deferred-")))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

async function open(base = scratch(), offer?: Offer, concurrency?: number): Promise<Desk> {
  const desk = await openDesk(base, offer, concurrency)
  cleanups.push(desk.shut)
  desk.workspace.start()
  return desk
}

async function accept(desk: Desk, sent: Command): Promise<Answer> {
  const answer = await desk.person(sent)
  if (!answer.ok) throw new Error(`${sent.tag} was refused as ${answer.code}`)
  return answer
}

/** Sends it through both doors. A refusal adds nothing to the journal and leaves the task as it was. */
async function refuse(desk: Desk, id: string, sent: Command, code: string | null): Promise<void> {
  const before = [desk.seq(), desk.task(id)]
  for (const door of [desk.person, desk.frame]) {
    const answer = await door(sent)
    const found = answer.ok ? "accepted" : answer.code
    if (code === null) expect(["accepted", ...FAULTS], JSON.stringify(sent)).not.toContain(found)
    else expect(found, JSON.stringify(sent)).toBe(code)
  }
  expect([desk.seq(), desk.task(id)]).toEqual(before)
}

async function begin(desk: Desk, text = ONE): Promise<string> {
  const answer = await accept(desk, start(text))
  return answer.ok ? answer.run : ""
}
async function work(desk: Desk, text = ONE): Promise<string> {
  const id = await begin(desk, text)
  await (await desk.job(id, "attempt")).acknowledge()
  return id
}
/** Lets one message wait and returns its ticket. */
async function enqueue(desk: Desk, id: string, text = TWO): Promise<string> {
  await accept(desk, queue(desk.task(id), text))
  const queued = queuedOf(desk.task(id))
  if (queued === undefined) throw new Error("no message waits")
  expect(queued).toStrictEqual({ id: expect.any(String), text, held: false })
  return queued.id
}
/** Only what the engine says about results that nobody can use. Anything else is a fault of the host. */
const faultsOf = ({ faults }: Desk): string[] => faults.filter((fault) => !/^(?:unresolved|refused_result|engine)\//.test(fault))

for (const moment of ["starting", "working", "checking"] as const) {
  test(`a message that arrives while the task is ${moment} waits and starts once with the last proof`, async () => {
    const desk = await open()
    const id = moment === "starting" ? await begin(desk) : await work(desk)
    if (moment === "checking") await desk.seal(id)
    await desk.rest()
    const before = desk.task(id)
    expect(before.phase).toBe(moment)
    expect(Object.hasOwn(before, "queued")).toBe(false)
    const launched = desk.launched.length

    const sent = queue(before, TWO)
    const answer = await accept(desk, sent)
    expect(answer).toEqual({ ok: true, run: id, seq: desk.seq() })
    // The work goes on as if nobody had said anything.
    const waiting = desk.task(id)
    const ticket = queuedOf(waiting)?.id ?? ""
    expect(queuedOf(waiting)).toStrictEqual({ id: expect.any(String), text: TWO, held: false })
    // `blocked` says why no branch can be made yet, and a waiting message may be a reason of its own.
    const { queued: _queued, ...rest } = waiting
    expect(rest).toEqual({ ...before, at: waiting.at, rev: before.rev + 1, blocked: waiting.blocked })
    expect([...desk.jobs.values()].some(({ signal }) => signal.aborted)).toBe(false)
    const asked = desk.seq()
    expect(await desk.person(sent)).toEqual(answer)
    expect(desk.seq()).toBe(asked)

    if (moment !== "checking") await desk.seal(id)
    await desk.end(id, "unit", "passed")
    await desk.rest()
    expect(desk.task(id)).toMatchObject({ revision: 1, phase: "checking", text: ONE })
    expect(queuedOf(desk.task(id))).toStrictEqual({ id: ticket, text: TWO, held: false })
    expect(desk.launched.length).toBe(Math.max(launched, 3))

    // One journal entry holds the last proof, the end of the waiting, the new revision and its launch.
    const quiet = desk.seq()
    await desk.end(id, "second", "passed")
    expect(desk.seq()).toBe(quiet + 1)
    const next = desk.task(id)
    expect(next).toMatchObject({
      revision: 2, phase: "starting", text: BOTH, seed: sealOf(1).digest, candidate: null, proofs: [], decision: null,
      stopRequested: false, workersUpdated: false, plan: before.plan, branch: taskBranch(id, 2, BOTH)
    })
    expect(Object.hasOwn(next, "queued")).toBe(false)
    expect(next.runs).toHaveLength(1)
    const run = next.runs[0]?.id ?? ""
    expect(run).not.toBe(ticket)
    expect(desk.askedAt(run)).toBe(quiet + 1)
    await desk.job(id, "attempt")
    expect(desk.attempts(id)).toMatchObject([
      { revision: 1, route: "opus", base: BASE, text: ONE, seed: null },
      { run, revision: 2, route: "opus", base: BASE, text: BOTH, seed: sealOf(1).digest }
    ])

    // The first answer outlives the message. No copy of it and no old screen starts anything more.
    expect(await desk.person(sent)).toEqual(answer)
    for (const late of [queue(before, TWO), unqueue(before, ticket), unqueue(next, ticket)]) {
      await refuse(desk, id, late, "stale_subject")
    }
    await desk.complete(id)
    await desk.workspace.idle()
    expect(await desk.person(sent)).toEqual(answer)
    expect(desk.task(id)).toMatchObject({ revision: 2, phase: "review", blocked: null, candidate: { digest: sealOf(2).digest } })
    expect(desk.attempts(id)).toHaveLength(2)
    expect(desk.store.outbox().items).toEqual([])
    expect(desk.faults).toEqual([])
  })
}

test("a task without required proofs starts the message with the change itself", async () => {
  const desk = await open(undefined, { plan: (request) => planOf(request) })
  const id = await work(desk)
  await enqueue(desk, id)
  const quiet = desk.seq()
  await desk.seal(id)
  expect(desk.seq()).toBe(quiet + 1)
  expect(desk.task(id)).toMatchObject({ revision: 2, text: BOTH, seed: sealOf(1).digest })
  expect(queuedOf(desk.task(id))).toBeUndefined()
  await desk.seal(id)
  await desk.workspace.idle()
  expect([desk.task(id).phase, desk.attempts(id).length]).toEqual(["review", 2])
})

test("a message that is damaged, too long, out of date or on another route changes nothing", async () => {
  const offer = usual()
  const desk = await open(undefined, offer)
  const id = await work(desk)
  const task = desk.task(id)
  const room = LIMITS.textBytes - Buffer.byteLength(ONE + TURN)
  const cases: Array<[code: string, sent: Command]> = [
    // The last two are fine alone and too long only together with the request.
    ...["", " \n\t", "\ud800", "a".repeat(room + 1), "\u00e9".repeat(Math.floor(room / 2) + 1)]
      .map((text): [string, Command] => ["invalid_payload", queue(task, text)]),
    ["invalid_payload", command("queue", { text: TWO }, task)],
    ["invalid_payload", command("queue", { text: TWO, route: "opus" })],
    ["invalid_payload", command("queue", { text: TWO, route: "opus", held: false }, task)],
    ["plan_mismatch", queue(task, TWO, "astra")],
    ["plan_mismatch", queue(task, TWO, "none")],
    ["stale_subject", queue({ id, revision: 2 }, TWO)],
    ["not_found", queue({ id: "missing", revision: 1 }, TWO)],
    ["invalid_payload", command("unqueue", {}, task)],
    ["invalid_payload", command("unqueue", { ticket: "" }, task)],
    ["invalid_payload", command("unqueue", { ticket: "none" })],
    ["stale_subject", unqueue(task, "none")]
  ]
  for (const [code, sent] of cases) await refuse(desk, id, sent, code)

  offer.plan = () => null
  await refuse(desk, id, queue(task, TWO), null)
  offer.plan = usual().plan

  // Exactly full is accepted, and it still fits once it starts.
  await enqueue(desk, id, "a".repeat(room))
  await desk.complete(id)
  expect(desk.task(id).revision).toBe(2)
  expect(Buffer.byteLength(desk.task(id).text)).toBe(LIMITS.textBytes)
})

test("a waiting message never changes which source the model receives", async () => {
  const refer = (path: string, line = 1): string => `[Source ${path}:${line} · orchard@${BASE}]`
  const slug = refer("src/slug.ts")
  const chosen = `Make slugs unique ${slug}`
  const cases: Array<[request: string, message: string]> = [
    [ONE, `Look at ${slug}`],
    [chosen, `Look at ${refer("src/other.ts")}`],
    [chosen, `Look at ${refer("src/slug.ts", 2)}`],
    [chosen, `Look at ${slug}`],
    [chosen, "Look at [Source src/other.ts"],
    [ONE, `Look at ${slug.slice(1)}`],
    // Harmless alone, these two would open a reference once the message is joined to them.
    ["Rename the heading [Source", "More"],
    [`Look at ${slug.slice(0, -1)}`, "More"]
  ]
  const desk = await open()
  for (const [request, message] of cases) {
    const id = await work(desk, request)
    await refuse(desk, id, queue(desk.task(id), message), "invalid_payload")
  }
  const id = await work(desk, chosen)
  await enqueue(desk, id, "As in src/other.ts:1, also per tenant")
  await desk.complete(id)
  const { revision, text } = desk.task(id)
  expect(revision).toBe(2)
  expect(referencesIn(text)).toEqual([{ path: "src/slug.ts", line: 1, repo: "orchard", commit: BASE }])
})

test("a message can wait only for work that is running and still good", async () => {
  type Reach = (desk: Desk, id: string) => Promise<unknown>
  const halt: Reach = (desk, id) => accept(desk, stop(desk.task(id)))
  const ready: Reach = (desk, id) => desk.complete(id)
  const asked: Reach = async (desk, id) => {
    await ready(desk, id)
    await accept(desk, propose(desk.task(id)))
  }
  const pressed: Reach = async (desk, id) => {
    await asked(desk, id)
    const { decision } = desk.task(id)
    expect(await desk.workspace.service.press({
      via: "web", client: "window", req: `press-${id}`, decision: decision?.id ?? "", subject: decision?.subject ?? ""
    })).toMatchObject({ ok: true })
    await desk.job(id, "apply")
  }
  const cases: Array<[what: string, phase: Phase, code: string | null, reach: Reach]> = [
    // The message lost the race with the last proof. It must not steer finished work by itself.
    ["ready", "review", "nothing_running", ready],
    ["stopping", "stopping", null, halt],
    ["stopped", "stopped", null, async (desk, id) => {
      const { launch } = await desk.job(id, "attempt")
      await halt(desk, id)
      await desk.finish(launch.run, "ended")
    }],
    ["lost", "unknown", null, (desk, id) => desk.end(id, "attempt", "lost")],
    ["failed", "failed", null, (desk, id) => desk.end(id, "attempt", "ended")],
    ["one check failed", "checking", null, async (desk, id) => {
      await desk.seal(id)
      await desk.end(id, "unit", "failed")
    }],
    ["one check proved less", "checking", null, async (desk, id) => {
      await desk.seal(id)
      await desk.end(id, "unit", "consistent")
    }],
    ["one check has no result", "checking", null, async (desk, id) => {
      await desk.seal(id)
      await desk.end(id, "unit", "ended")
    }],
    ["the person decides", "deciding", null, asked],
    ["the branch is being created", "applying", null, pressed],
    ["the branch exists", "applied", null, async (desk, id) => {
      await pressed(desk, id)
      await desk.end(id, "apply", "passed")
    }]
  ]
  const desk = await open()
  for (const [what, phase, code, reach] of cases) {
    const id = await work(desk)
    await reach(desk, id)
    expect([what, desk.task(id).phase]).toEqual([what, phase])
    await refuse(desk, id, queue(desk.task(id), TWO), code)
    expect(queuedOf(desk.task(id))).toBeUndefined()
  }
})

test("while a message waits, running or held, only a stop and what names its ticket get through", async () => {
  const proofs = (unit: "consistent" | "failed") => async (desk: Desk, id: string): Promise<void> => {
    await desk.seal(id)
    await desk.end(id, "unit", unit)
    await desk.end(id, "second", "passed")
  }
  const cases: Array<[phase: Phase, held: boolean, reach: (desk: Desk, id: string) => Promise<unknown>]> = [
    ["working", false, async () => {}],
    ["checking", false, (desk, id) => desk.seal(id)],
    // A person could ask for a branch here, but not over the head of a message.
    ["review", true, proofs("consistent")],
    ["review", true, proofs("failed")],
    ["failed", true, (desk, id) => desk.end(id, "attempt", "ended")],
    ["unknown", true, (desk, id) => desk.end(id, "attempt", "lost")],
    ["stopping", true, (desk, id) => accept(desk, stop(desk.task(id)))]
  ]
  const desk = await open()
  for (const [phase, held, reach] of cases) {
    const id = await work(desk)
    const ticket = await enqueue(desk, id)
    await reach(desk, id)
    await desk.rest()
    const task = desk.task(id)
    expect([task.phase, queuedOf(task)]).toEqual([phase, { id: ticket, text: TWO, held }])
    for (const sent of [queue(task, "Another"), followup(task, "Now"), revise(task, "Only this"), recheck(task), propose(task)]) {
      await refuse(desk, id, sent, "queue_pending")
    }
    // Only the person decides about a held one, so not even its own ticket replaces it.
    await refuse(desk, id, replace(task, held ? ticket : "none"), "stale_subject")

    const launched = desk.launched.length
    const running = [...desk.jobs.values()].filter(({ launch }) => launch.task === id).map(({ signal }) => signal.aborted)
    await accept(desk, unqueue(task, ticket))
    const after = desk.task(id)
    expect(Object.hasOwn(after, "queued")).toBe(false)
    expect(after).toEqual({ ...task, queued: undefined, at: after.at, rev: task.rev + 1, blocked: after.blocked } as typeof task)
    await desk.rest()
    expect(desk.launched.length).toBe(launched)
    expect([...desk.jobs.values()].filter(({ launch }) => launch.task === id).map(({ signal }) => signal.aborted)).toEqual(running)

    if (phase !== "review" && phase !== "failed") continue
    // Nothing of the discarded words comes back with the next message.
    await accept(desk, followup(after, "Now"))
    expect(desk.task(id)).toMatchObject({ revision: 2, text: `${ONE}${TURN}Now` })
    await desk.rest()
    expect(desk.attempts(id)).toHaveLength(2)
  }
})

test("an old ticket never discards a newer message", async () => {
  const desk = await open()
  const id = await work(desk)
  const first = await enqueue(desk, id)
  const drop = unqueue(desk.task(id), first)
  const dropped = await accept(desk, drop)
  // The same words again are another message.
  const second = await enqueue(desk, id)
  expect(second).not.toBe(first)

  expect(await desk.person(drop)).toEqual(dropped)
  await refuse(desk, id, unqueue(desk.task(id), first), "stale_subject")
  await refuse(desk, id, unqueue({ id, revision: 2 }, second), "stale_subject")
  expect(queuedOf(desk.task(id))).toStrictEqual({ id: second, text: TWO, held: false })

  await accept(desk, unqueue(desk.task(id), second))
  await refuse(desk, id, unqueue(desk.task(id), second), "stale_subject")
  expect((await desk.job(id, "attempt")).signal.aborted).toBe(false)
  await desk.complete(id)
  await desk.workspace.idle()
  expect(desk.task(id)).toMatchObject({ revision: 1, phase: "review", text: ONE })
  expect(desk.attempts(id)).toHaveLength(1)
})

test("a replacement changes only what comes next and leaves the running work alone", async () => {
  const desk = await open()
  for (const moment of ["starting", "working", "checking"] as const) {
    const id = moment === "starting" ? await begin(desk) : await work(desk)
    if (moment === "checking") await desk.seal(id)
    const ticket = await enqueue(desk, id)
    await desk.rest()
    const before = desk.task(id)
    expect(before.phase).toBe(moment)
    const launched = desk.launched.length

    const sent = replace(before, ticket)
    const seq = desk.seq()
    const answer = await accept(desk, sent)
    // One journal entry holds the end of the old message and the new one.
    expect(answer).toEqual({ ok: true, run: id, seq: seq + 1 })
    expect(desk.seq()).toBe(seq + 1)
    const after = desk.task(id)
    const next = queuedOf(after)
    expect(next).toStrictEqual({ id: expect.any(String), text: THREE, held: false })
    expect(next?.id).not.toBe(ticket)
    const { queued: _new, ...rest } = after
    const { queued: _old, ...same } = before
    expect(rest).toEqual({ ...same, at: after.at, rev: before.rev + 1 })
    expect([...desk.jobs.values()].some(({ signal }) => signal.aborted)).toBe(false)
    await desk.rest()
    expect(desk.launched.length).toBe(launched)

    // The person can change their mind again, and only with the ticket that they see now.
    await refuse(desk, id, replace(after, ticket, TWO), "stale_subject")
    await refuse(desk, id, unqueue(after, ticket), "stale_subject")
    await accept(desk, replace(after, next?.id ?? "", "After that, stop"))
    if (moment !== "checking") await desk.seal(id)
    await desk.end(id, "unit", "passed")
    await desk.end(id, "second", "passed")
    await desk.rest()
    const text = `${ONE}${TURN}After that, stop`
    expect(desk.task(id)).toMatchObject({ revision: 2, phase: "starting", text, branch: taskBranch(id, 2, text) })
    expect(queuedOf(desk.task(id))).toBeUndefined()
    expect(desk.attempts(id)).toMatchObject([{ revision: 1, text: ONE }, { revision: 2, text, seed: sealOf(1).digest }])
    expect(await desk.person(sent)).toEqual(answer)
    await desk.complete(id)
  }
  await desk.workspace.idle()
  expect(desk.store.outbox().items).toEqual([])
  expect(desk.faults).toEqual([])
})

test("a replacement that meets the last proof starts exactly one of the two messages", async () => {
  const desk = await open()
  // The pauses move the command around the commit of the proof. Every order has to be fine.
  for (const pause of [null, 0, 1, 2, 4, 8]) {
    const id = await work(desk)
    const ticket = await enqueue(desk, id)
    await desk.seal(id)
    await desk.end(id, "unit", "passed")
    const proof = await desk.job(id, "second")
    const sent = replace(desk.task(id), ticket)

    proof.end("passed")
    if (pause !== null) await Bun.sleep(pause)
    const answer = await desk.person(sent)
    await desk.rest()
    if (!answer.ok) expect([pause, answer.code]).toEqual([pause, "stale_subject"])
    const text = `${ONE}${TURN}${answer.ok ? THREE : TWO}`
    expect(desk.task(id)).toMatchObject({ revision: 2, phase: "starting", text, seed: sealOf(1).digest })
    expect(queuedOf(desk.task(id))).toBeUndefined()
    expect(desk.attempts(id)).toMatchObject([{ revision: 1, text: ONE }, { revision: 2, text }])
    // The same request again gets the same answer, although the message is out by now.
    expect(await desk.person(sent)).toEqual(answer)
    await desk.rest()
    expect(desk.attempts(id)).toHaveLength(2)
    for (const [run, { launch }] of [...desk.jobs]) if (launch.task === id) await desk.finish(run, "ended")
  }
  expect(faultsOf(desk)).toEqual([])
})

test("a host that dies around a replacement keeps one message and starts it once", async () => {
  const copyOf = (directory: string): string => {
    const base = scratch()
    execFileSync("/bin/cp", ["-Rp", directory, join(base, "state")])
    return base
  }
  // With one slot neither proof has begun when the change commits, so the copy holds no half started work.
  const desk = await open(undefined, undefined, 1)
  const id = await work(desk)
  const ticket = await enqueue(desk, id)
  const copies: string[] = []
  const quit = desk.workspace.onCommit(() => copies.push(copyOf(desk.directory)))
  await desk.seal(id)
  quit()
  const [sealed] = copies
  if (sealed === undefined) throw new Error("the change was not committed")
  const before = copyOf(join(sealed, "state"))

  // This host records the replacement and dies before it starts any work or anybody hears its answer.
  const lossy = await openDesk(sealed, undefined, 1)
  cleanups.push(lossy.shut)
  const sent = replace(lossy.task(id), ticket)
  const answer = await accept(lossy, sent)
  const after = copyOf(lossy.directory)

  for (const [when, base, waits] of [["before", before, TWO], ["after", after, THREE]] as const) {
    const next = await openDesk(base, undefined, 1)
    cleanups.push(next.shut)
    expect([when, queuedOf(next.task(id))]).toEqual([when, { id: expect.any(String), text: waits, held: false }])
    // Nobody knows which of the two happened. The same request is right in both and counts once.
    expect([when, await next.person(sent)]).toEqual([when, answer])
    expect([when, next.seq()]).toEqual([when, lossy.seq()])
    expect(queuedOf(next.task(id))?.text).toBe(THREE)

    next.workspace.start()
    await next.end(id, "unit", "passed")
    await next.end(id, "second", "passed")
    await next.job(id, "attempt")
    expect(await next.person(sent)).toEqual(answer)
    expect(next.attempts(id)).toMatchObject([{ revision: 2, text: `${ONE}${TURN}${THREE}`, seed: sealOf(1).digest }])
    await next.complete(id)
    await next.workspace.idle()
    expect(next.task(id)).toMatchObject({ revision: 2, phase: "review", blocked: null })
    expect(queuedOf(next.task(id))).toBeUndefined()
    expect(next.attempts(id)).toHaveLength(1)
    expect(next.store.outbox().items).toEqual([])
    expect(faultsOf(next)).toEqual([])
    expect(await next.shut()).toBe(true)
  }
})

test("a message is held after anything but a clean end, and no restart starts it", async () => {
  const isHeld = (desk: Desk, id: string): void => expect(queuedOf(desk.task(id))?.held).toBe(true)
  type Trouble = (desk: Desk, id: string, offer: Offer) => Promise<void>
  const checked = (unit: "passed" | "consistent" | "failed" | "ended", second: "passed" | "failed"): Trouble => async (desk, id) => {
    await desk.seal(id)
    await desk.end(id, "unit", unit)
    await desk.end(id, "second", second)
  }
  /** The last proof is good, and only the plan is no longer the one that the message was meant for. */
  const replaced = (plan: Offer["plan"]): Trouble => async (desk, id, offer) => {
    await desk.seal(id)
    await desk.end(id, "unit", "passed")
    offer.plan = plan
    await desk.end(id, "second", "passed")
    isHeld(desk, id)
    // It comes back, and the message still waits for the person.
    offer.plan = usual().plan
  }
  const stopped = (ending: "passed" | "ended"): Trouble => async (desk, id) => {
    const { launch, signal } = await desk.job(id, "attempt")
    await accept(desk, stop(desk.task(id)))
    isHeld(desk, id)
    expect(signal.aborted).toBe(true)
    await desk.finish(launch.run, ending)
  }
  const lost = (name: "attempt" | "unit"): Trouble => async (desk, id) => {
    if (name === "unit") {
      await desk.seal(id)
      await desk.end(id, "second", "passed")
    }
    const { launch } = await desk.job(id, name)
    await desk.finish(launch.run, "lost")
    isHeld(desk, id)
    await desk.reconcile(id, launch.run)
  }
  const cases: Array<[what: string, phase: Phase, trouble: Trouble]> = [
    ["the attempt ends without a change", "failed", (desk, id) => desk.end(id, "attempt", "ended")],
    ["nobody can tell how the attempt ended", "failed", lost("attempt")],
    ["the person stops it", "stopped", stopped("ended")],
    ["the person stops it and a change still comes", "stopped", stopped("passed")],
    ["a check fails", "review", checked("failed", "passed")],
    ["a check proves less", "review", checked("consistent", "passed")],
    ["a check ends without a result", "review", checked("ended", "passed")],
    ["nobody can tell how a check ended", "review", lost("unit")],
    ["the last review fails", "review", checked("passed", "failed")],
    ["the plan is no longer offered", "review", replaced(() => null)],
    ["the plan has another check", "review", replaced((request) => planOf(request, { ...UNIT, spec: "f".repeat(64) }, SECOND))]
  ]
  for (const [what, phase, trouble] of cases) {
    const base = scratch()
    const offer = usual()
    const desk = await open(base, offer)
    const id = await work(desk)
    const ticket = await enqueue(desk, id)
    await trouble(desk, id, offer)
    await desk.workspace.idle()
    const task = desk.task(id)
    expect([what, task.phase, task.revision, task.text, queuedOf(task)])
      .toEqual([what, phase, 1, ONE, { id: ticket, text: TWO, held: true }])
    expect(desk.attempts(id)).toHaveLength(1)
    expect([what, faultsOf(desk)]).toEqual([what, []])
    expect(await desk.shut()).toBe(true)

    const again = await open(base, offer)
    await again.workspace.idle()
    expect([what, again.task(id)]).toEqual([what, task])
    expect(again.launched).toEqual([])

    // The person takes it back and says what to do. That starts one attempt with exactly those words.
    await accept(again, unqueue(task, ticket))
    await accept(again, revise(again.task(id), "Only this"))
    await again.complete(id)
    await again.workspace.idle()
    expect(again.attempts(id)).toMatchObject([{ revision: 2, text: "Only this" }])
    expect(again.task(id)).toMatchObject({ revision: 2, phase: "review", text: "Only this" })
    expect(await again.shut()).toBe(true)
  }
})

test("a message does not start while older work of its task has not ended", async () => {
  const desk = await open()
  for (const ending of ["passed", "ended", "lost"] as const) {
    const id = await work(desk)
    const old = (await desk.job(id, "attempt")).launch.run
    await accept(desk, followup(desk.task(id), "Also per tenant"))
    await (await desk.job(id, "attempt")).acknowledge()
    await enqueue(desk, id)
    await desk.complete(id)
    await desk.rest()
    // The new change is proven, and the client of the old one still does something.
    expect(desk.task(id)).toMatchObject({ revision: 2, runs: [{ id: old, withdrawn: true }] })
    expect(queuedOf(desk.task(id))?.text).toBe(TWO)
    expect(desk.attempts(id)).toHaveLength(2)

    await desk.finish(old, ending)
    await desk.rest()
    const { revision, text } = desk.task(id)
    const held = queuedOf(desk.task(id))?.held
    // The contract does not say whether it starts now or waits for the person. It never does both or neither.
    const isStarted = ending !== "lost" && revision === 3
    expect([ending, revision, desk.attempts(id).length, held]).toEqual([ending, ...(isStarted ? [3, 3, undefined] : [2, 2, true])])
    expect(text).toBe(`${ONE}${TURN}Also per tenant${isStarted ? `${TURN}${TWO}` : ""}`)
  }
})

test("a stop, a discard or a message that meets the last proof leaves one clear answer", async () => {
  const desk = await open()
  // The pauses move the command around the commit of the proof. Every order has to be fine.
  for (const pause of [null, 0, 1, 2, 4, 8]) {
    for (const rival of ["stop", "unqueue", "queue"] as const) {
      const id = await work(desk)
      const ticket = rival === "queue" ? "" : await enqueue(desk, id)
      await desk.seal(id)
      await desk.end(id, "unit", "passed")
      const proof = await desk.job(id, "second")
      const seen = desk.task(id)
      const sent = rival === "stop" ? stop(seen) : rival === "unqueue" ? unqueue(seen, ticket) : queue(seen, TWO)

      proof.end("passed")
      if (pause !== null) await Bun.sleep(pause)
      const answer = await desk.person(sent)
      await desk.rest()
      const task = desk.task(id)
      const outcome = JSON.stringify([answer.ok ? "accepted" : answer.code, task.revision, queuedOf(task)?.held ?? null])
      const possible = {
        stop: [["accepted", 1, true], ["accepted", 2, null]],
        unqueue: [["accepted", 1, null], ["stale_subject", 2, null]],
        queue: [["accepted", 2, null], ["nothing_running", 1, null]]
      }[rival]
      expect(possible.map((item) => JSON.stringify(item)), `${rival} after ${pause}`).toContain(outcome)
      expect(task).toMatchObject({ stopRequested: rival === "stop", text: task.revision === 2 ? BOTH : ONE })
      expect(task.runs.filter(({ withdrawn }) => !withdrawn)).toHaveLength(rival !== "stop" && task.revision === 2 ? 1 : 0)
      // A stop can be faster than the model, so its attempt may never have reached one.
      if (rival !== "stop") expect(desk.attempts(id)).toHaveLength(task.revision)
      else expect(desk.attempts(id).length).toBeLessThanOrEqual(task.revision)
      for (const [run, { launch }] of [...desk.jobs]) if (launch.task === id) await desk.finish(run, "ended")
    }
  }
  expect(faultsOf(desk)).toEqual([])
})

test("a host that dies right after a commit carries the message over and starts it once", async () => {
  // With one slot nothing new has begun when a result commits, so each copy holds no half started work.
  const desk = await open(undefined, undefined, 1)
  const id = await work(desk)
  const sent = queue(desk.task(id), TWO)
  const answer = await accept(desk, sent)
  const images: string[] = []
  // This process waits for the copy, so it holds exactly what a kill at this commit leaves on the disk.
  desk.workspace.onCommit(() => {
    const base = scratch()
    execFileSync("/bin/cp", ["-Rp", desk.directory, join(base, "state")])
    images.push(base)
  })
  await desk.seal(id)
  await desk.end(id, "unit", "passed")
  await desk.end(id, "second", "passed")
  expect(images).toHaveLength(3)

  for (const [at, base] of images.entries()) {
    const missing = [["unit", "second"], ["second"], []][at] ?? []
    const next = await openDesk(base, undefined, 1)
    cleanups.push(next.shut)
    const isStarted = missing.length === 0
    const kept = next.task(id)
    expect([at, kept.revision, kept.text, queuedOf(kept)?.held]).toEqual([at, ...(isStarted ? [2, BOTH, undefined] : [1, ONE, false])])
    const starts = next.store.outbox().items
      .filter(({ input }) => isLaunch(input) && input.flow === "attempt" && input.revision === 2)
    expect(starts).toHaveLength(isStarted ? 1 : 0)

    // The report behind the last commit is delivered again, because its host died before it could tick it off.
    next.workspace.start()
    expect(await next.person(sent)).toEqual(answer)
    for (const name of missing) await next.end(id, name, "passed")
    await next.job(id, "attempt")
    expect(await next.person(sent)).toEqual(answer)
    expect(next.attempts(id)).toMatchObject([{ revision: 2, text: BOTH, seed: sealOf(1).digest }])
    await next.complete(id)
    await next.workspace.idle()
    expect(next.launched.map((launch) => ("requirement" in launch ? launch.requirement : launch.flow)))
      .toEqual([...missing, "attempt", "unit", "second"])
    expect(next.task(id)).toMatchObject({ revision: 2, phase: "review", blocked: null })
    expect(queuedOf(next.task(id))).toBeUndefined()
    expect(next.store.outbox().items).toEqual([])
    expect(faultsOf(next)).toEqual([])
    expect(await next.shut()).toBe(true)
  }
})

// Random traces against the second set of rules. Each seed is one task that lives through its own restarts.

const TRACES = 12
const STEPS = 40

function commandOf(desk: Desk, id: string, action: Action): Command {
  const task = desk.task(id)
  switch (action.t) {
    case "queue": return queue(task, action.text)
    case "followup": return followup(task, action.text)
    case "revise": return revise(task, action.text)
    case "unqueue": return unqueue(task, action.isRight ? queuedOf(task)?.id ?? "none" : "not-this-one")
    case "stop": return stop(task)
    case "recheck": return recheck(task)
    case "propose": return propose(task)
    case "deny": return command("deny", { decision: task.decision?.id ?? "none" }, task)
  }
}

/** A replacement follows the rules of a first message, but only for the exact message that still waits by itself. */
function decideReplacement(model: Model, isRight: boolean, text: string, isOffered: boolean): Ruling {
  if (model.queued === null || model.queued.held || !isRight) return { accepted: null, refused: "stale_subject" }
  return decide({ ...model, queued: null }, { t: "queue", text }, isOffered)
}

test("random traces of commands, results, plans and restarts follow the rules written a second time", async () => {
  const reached = { started: 0, startedInstead: 0, held: 0, discarded: 0, replaced: 0, stale: 0, pending: 0, restarted: 0 }
  for (let seed = 1; seed <= TRACES; seed++) {
    const pick = random(seed)
    // Replacements come between the moves and have numbers of their own, so they never change which moves a seed gives.
    const another = random(seed + 1_000)
    const base = scratch()
    let isOffered = true
    const offer: Offer = { plan: (request: PlanRequest) => (isOffered ? planOf(request, UNIT, SECOND) : null) }
    let desk = await open(base, offer)
    const id = await begin(desk)
    await desk.rest()
    let model: Model = begun(ONE)
    expect(read(desk.task(id))).toEqual(model)

    const trace: string[] = []
    const check = (holds: boolean, found: unknown): void => {
      if (!holds) throw new Error(`seed ${seed} gave ${JSON.stringify(found)} after\n${trace.join("\n")}`)
    }
    const texts = [ONE]
    const launched: Launch[] = []
    const sent: Array<{ readonly door: "person" | "frame"; readonly command: Command; readonly answer: Answer }> = []

    for (let at = 0; at < STEPS; at++) {
      const move = choose(model, isOffered, pick)
      trace.push(JSON.stringify(move))
      const before = model
      const seq = desk.seq()
      let allowed: Model[] = [model]
      /** Journal entries that this move adds. Null for a restart, which records every run that it cut off. */
      let entries: number | null = 0
      switch (move.t) {
        case "say": {
          const { isRight, name } = move
          const action: Action = name === "queue" || name === "followup" || name === "revise" ? { t: name, text: `Turn ${at}` }
            : name === "unqueue" ? { t: name, isRight } : { t: name }
          const door = pick(2) === 0 ? "person" : "frame"
          const next = commandOf(desk, id, action)
          const answer = await desk[door](next)
          const { accepted, refused } = decide(model, action, isOffered)
          if (!answer.ok) {
            check(refused === answer.code || (refused === "any" && !FAULTS.includes(answer.code)), { answer, refused })
            if (answer.code === "queue_pending") reached.pending += 1
            break
          }
          check(accepted !== null, { answer, refused })
          if (accepted !== null) allowed = [accepted]
          entries = 1
          sent.push({ door, command: next, answer })
          if (name === "unqueue") reached.discarded += 1
          break
        }
        case "report": {
          const run = desk.task(id).runs.find((item) => nameOf(item) === move.run)?.id ?? ""
          allowed = report(model, move.run, move.said, isOffered)
          entries = 1
          if (move.said === "acknowledge") await desk.jobs.get(run)?.acknowledge()
          else if (move.said === "reconciled") await desk.reconcile(id, run)
          else await desk.finish(run, move.said)
          break
        }
        case "late": {
          const seen = { id, revision: model.revision > 1 && pick(2) === 0 ? model.revision - 1 : model.revision + 1 }
          const ticket = queuedOf(desk.task(id))?.id ?? "none"
          for (const late of [queue(seen, "Late"), unqueue(seen, ticket), followup(seen, "Late")]) {
            const answer = await desk.person(late)
            check(!answer.ok && answer.code === "stale_subject", answer)
          }
          break
        }
        case "offer":
          isOffered = !isOffered
          break
        case "repeat": {
          const earlier = sent[pick(Math.max(sent.length, 1))]
          if (earlier === undefined) break
          const answer = await desk[earlier.door](earlier.command)
          check(Bun.deepEquals(answer, earlier.answer), { answer, earlier })
          break
        }
        case "restart":
          for (const { name, status } of model.runs) {
            if (status !== "unknown") allowed = allowed.flatMap((state) => report(state, name, "lost", isOffered))
          }
          entries = null
          launched.push(...desk.launched)
          check(await desk.shut(), "a host that did not end")
          check(faultsOf(desk).length === 0, desk.faults)
          desk = await open(base, offer)
          reached.restarted += 1
          break
      }

      await desk.rest()
      const row = desk.task(id)
      const found = read(row)
      check(allowed.some((state) => Bun.deepEquals(state, found, true)), { found, allowed })
      check(entries === null || desk.seq() - seq === entries, { entries, added: desk.seq() - seq })
      check(row.branch === taskBranch(id, row.revision, row.text), row.branch)
      if (found.revision > before.revision) {
        texts.push(found.text)
        if (before.queued !== null) reached.started += 1
        if (before.queued?.text.startsWith("Instead") === true) reached.startedInstead += 1
      }
      if (found.queued?.held === true && before.queued?.held === false) reached.held += 1
      model = found

      if (another(3) !== 0) continue
      const isRight = another(4) !== 0
      const door = another(2) === 0 ? "person" : "frame"
      const ticket = queuedOf(row)?.id ?? "none"
      const text = `Instead ${at}`
      trace.push(JSON.stringify({ t: "replace", isRight, door }))
      const { accepted, refused } = decideReplacement(model, isRight, text, isOffered)
      const quiet = desk.seq()
      const next = replace(row, isRight ? ticket : "not-this-one", text)
      const answer = await desk[door](next)
      await desk.rest()
      const now = desk.task(id)
      if (answer.ok) {
        check(accepted !== null, { answer, refused })
        check(queuedOf(now)?.id !== ticket, "a ticket that came back")
        sent.push({ door, command: next, answer })
        reached.replaced += 1
      } else {
        check(refused === answer.code || (refused === "any" && !FAULTS.includes(answer.code)), { answer, refused })
        if (answer.code === "stale_subject") reached.stale += 1
      }
      const wanted = answer.ok ? accepted : model
      check(Bun.deepEquals(wanted, read(now), true), { found: read(now), wanted })
      check(desk.seq() - quiet === (answer.ok ? 1 : 0), { added: desk.seq() - quiet })
      model = read(now)
    }

    // Over all hosts of this task, every revision reached a model exactly once and with exactly its words.
    launched.push(...desk.launched)
    expect([seed, launched.flatMap((launch) => (launch.flow === "attempt" ? [[launch.revision, launch.text]] : []))])
      .toEqual([seed, texts.map((text, index) => [index + 1, text])])
    check(faultsOf(desk).length === 0, desk.faults)
    expect(await desk.shut()).toBe(true)
  }
  // A generator that never gets anywhere would agree with every rule.
  for (const [what, count] of Object.entries(reached)) expect([what, count > 0]).toEqual([what, true])
})

// The whole product on a real repository

const LINES = ["one = 1", "two = 2", "three = 3", "four = 4"].map((rest) => `append src/slug.ts export const ${rest}`)
const [L1 = "", L2 = "", L3 = "", L4 = ""] = LINES

function house(changes: Record<string, unknown> = {}) {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const models = new Map<string, Scripted>()
  const start = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: makeSettings(project, changes), assets: new Map([["/index.html", "<!doctype html>"]]),
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "second" ? judge : build)
        models.set(route.id, known)
        return known
      }
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  const model = (id: string): Scripted => {
    const found = models.get(id)
    if (found === undefined) throw new Error("no such model")
    return found
  }
  return { base, home, model, project, start }
}

/** From now on this model answers a prompt only when the test releases it or the host gives up. */
function hold(model: Scripted) {
  const waiting: Array<() => void> = []
  const { reply } = model
  model.reply = async (prompt, signal) => {
    await new Promise<void>((done) => {
      waiting.push(done)
      signal.addEventListener("abort", () => done(), { once: true })
    })
    return reply(prompt, signal)
  }
  return { release: (): void => waiting.shift()?.(), waiting: (): number => waiting.length }
}

const say = (tag: string, id: string, revision: number, payload: JsonObject, more: { readonly req?: string } = {}) =>
  ({ t: "submit", tag: `task.${tag}`, payload, expect: { task: id, revision }, ...more })

test("ChatGPT voice lines up turn after turn, hangs up, and each one starts once on a real repository", async () => {
  const f = house({
    agents: [{ id: "helper", name: "Helper", repository: "orchard", model: "builder", may: ["start", "followup", "stop"] }]
  })
  const before = fingerprint(f.project)
  const studio = await f.start()
  const builder = hold(f.model("builder"))
  const page = await Peer.web(studio.url, studio.tokens.web)
  expect(page.welcome).toMatchObject({ capabilities: expect.arrayContaining([{ id: "task.queue", state: "proven" }]) })
  expect(JSON.stringify(page.welcome)).not.toContain("unqueue")

  // A permission from before does not include the new ones.
  const helper = await attachMcp(studio.agents.get("helper") ?? "")
  expect(await helper.tools()).toEqual(["task__followup", "task__start", "task__status", "task__stop", "task__wait"])
  helper.close()

  await askVoice(f.home, "open", "orchard", "builder", f.base)
  const voice = await attachMcp(join(f.home, "run", VOICE_SOCKET))
  expect(await voice.tools()).toEqual(expect.arrayContaining(["task__followup", "task__queue", "task__start", "task__unqueue"]))
  const first = await voice.tool("task__start", { key: "voice-key-1", text: L1 })
  const [id = ""] = String(first.task).split("@")
  await page.until(() => builder.waiting() === 1)

  // "After that" does not touch the turn in progress, and its reply names that turn.
  const second = { key: "voice-key-2", task: first.task, text: L2 }
  const accepted = await voice.tool("task__queue", second)
  const { tasks: [shown] } = await voice.tool("task__status", { task: first.task })
  // Plain values from here on. Bun can write a matcher into the object that it checks, and then any ticket would do.
  const ticket = shown.queued.id
  expect(ticket).toBeString()
  expect(accepted).toEqual({ outcome: "accepted", task: `${id}@1`, ticket })
  expect(await voice.tool("task__queue", second)).toEqual(accepted)
  expect(await voice.tool("task__queue", { ...second, key: "voice-key-3" })).toMatchObject({ code: "queue_pending", outcome: "refused" })
  // A real attempt counts as read only once its answer proves it, so this turn is still starting.
  expect(shown).toMatchObject({ task: `${id}@1`, phase: "starting" })
  // Voice learns that something waits. Only the person's screen has the words.
  expect(shown.queued).toStrictEqual({ id: ticket, held: false })
  await page.until(() => queuedOf(page.task(id)) !== undefined)
  expect(queuedOf(page.task(id))).toStrictEqual({ id: ticket, text: L2, held: false })

  // One wait covers both turns, because the task is never shown as ready between them.
  const waited = voice.tool("task__wait", { task: first.task })
  builder.release()
  await page.until(() => page.task(id).revision === 2 && builder.waiting() === 1)
  builder.release()
  const { tasks: [ready] } = await waited
  expect(ready).toMatchObject({ task: `${id}@2`, phase: "review", blocked: null })
  expect(Object.hasOwn(ready, "queued")).toBe(false)
  expect(ready.lastQueue).toStrictEqual({ id: ticket, outcome: "advanced", revision: 1 })

  const third = await voice.tool("task__followup", { key: "voice-key-4", task: `${id}@2`, text: L3 })
  expect(third).toEqual({ outcome: "accepted", task: `${id}@3` })
  await page.until(() => builder.waiting() === 1)
  // A slip of the tongue is taken back before the right words are lined up.
  const wrong = await voice.tool("task__queue", { key: "voice-key-5", task: third.task, text: "append src/slug.ts export const wrong = 0" })
  const { tasks: [slip] } = await voice.tool("task__status", { task: third.task })
  expect(slip.queued.id).toBeString()
  expect(wrong).toEqual({ ...third, ticket: slip.queued.id })
  const discard = { task: third.task, ticket: slip.queued.id }
  expect(await voice.tool("task__unqueue", { key: "voice-key-6", ...discard })).toEqual(third)
  const right = await voice.tool("task__queue", { key: "voice-key-7", task: third.task, text: L4 })
  const { tasks: [lined] } = await voice.tool("task__status", { task: third.task })
  expect(lined.queued.id).toBeString()
  expect(lined.queued.id).not.toBe(slip.queued.id)
  expect(right).toEqual({ ...third, ticket: lined.queued.id })
  expect(lined.lastQueue).toStrictEqual({ id: slip.queued.id, outcome: "discarded", revision: 3 })
  expect(await voice.tool("task__unqueue", { key: "voice-key-8", ...discard })).toMatchObject({ code: "stale_subject" })

  // The person hangs up. What was accepted stays accepted.
  expect(await askVoice(f.home, "close")).toMatchObject({ active: false })
  builder.release()
  await page.until(() => page.task(id).revision === 4 && builder.waiting() === 1)
  builder.release()
  await page.until(() => page.task(id).phase === "review" && page.task(id).runs.length === 0)
  await studio.idle()

  const task = page.task(id)
  expect(task).toMatchObject({ revision: 4, text: LINES.join(TURN), blocked: null, evidence: { label: "verified" } })
  expect(queuedOf(task)).toBeUndefined()
  const { prompts } = f.model("builder")
  expect(prompts.map((prompt) => prompt.includes("\nEARLIER CHANGE\n"))).toEqual([false, true, true, true])
  expect(git(f.project, "cat-file", "blob", `${task.candidate?.tree}:src/slug.ts`))
    .toBe(SLUG + ["one = 1", "two = 2", "three = 3", "four = 4"].map((rest) => `export const ${rest}`).join("\n"))
  expect(git(f.project, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")
  expect(fingerprint(f.project)).toEqual(before)

  // The person can read every turn again. Voice and the log never held one.
  for (const [index] of LINES.entries()) {
    expect(await page.ask({ t: "read", query: HISTORY_QUERY, args: { task: id, revision: index + 1 }, limit: 1 }))
      .toMatchObject({ t: "rows", rows: [{ row: { revision: index + 1, text: LINES.slice(0, index + 1).join(TURN) } }] })
  }
  for (const text of [voice.heard(), helper.heard(), readFileSync(join(f.home, "logs/host.jsonl"), "utf8")]) {
    expect(text).not.toContain("export const")
  }

  // Access to one task can line up its next turn as well.
  await askVoice(f.home, "focus", "orchard", "builder", f.base, id, "4")
  const focused = await attachMcp(join(f.home, "run", VOICE_SOCKET))
  const tools = await focused.tools()
  expect(tools).toEqual(expect.arrayContaining(["task__followup", "task__queue", "task__suggest_view", "task__unqueue"]))
  expect(tools).not.toContain("task__start")
  // Nobody was connected when the last message started, and the new conversation still learns which one it was.
  const { tasks: [now] } = await focused.tool("task__status")
  expect(now).toMatchObject({ task: `${id}@4`, phase: "review" })
  expect(now.lastQueue).toStrictEqual({ id: right.ticket, outcome: "advanced", revision: 3 })

  // It can also suggest a view of that task. The suggestion waits, and nothing that the person sees moves.
  const calls = (): number[] => ["builder", "second"].map((name) => f.model(name).prompts.length)
  const called = calls()
  const blocks = "proofs,changes,activity"
  const view = { key: "voice-key-9", task: `${id}@4`, blocks }
  expect(page.row("layouts", id)).toBeUndefined()
  const suggested = await focused.tool("task__suggest_view", view)
  expect(suggested).toEqual({ outcome: "accepted", task: `${id}@4` })
  await page.until(() => page.row("layouts", id) !== undefined)
  expect(page.row("layouts", id)).toEqual({ id, rev: 1, blocks: "", previous: null, suggestion: blocks })
  expect(await focused.tool("task__suggest_view", view)).toEqual(suggested)
  expect(await focused.tool("task__suggest_view", { ...view, key: "voice-key-10", blocks: "runs" }))
    .toMatchObject({ code: "busy", outcome: "refused" })

  // Only the person's own save uses it. Version 1 still fits, so neither the repeat nor the refusal counted.
  expect(await page.ask(say("layout", id, 4, { version: 1, blocks }))).toMatchObject({ t: "accepted", run: id })
  await page.until(() => page.row("layouts", id)?.rev === 2)
  const used = { id, rev: 2, blocks, previous: "", suggestion: null }
  expect(page.row("layouts", id)).toEqual(used)
  // A late repeat gets its first answer and does not bring the suggestion back.
  expect(await focused.tool("task__suggest_view", view)).toEqual(suggested)
  await studio.idle()
  expect(page.row("layouts", id)).toEqual(used)
  // The same revision, text and candidate digest, and no model was asked again.
  expect(page.task(id)).toEqual(task)
  expect(calls()).toEqual(called)
  expect(focused.heard()).not.toContain(blocks)
  focused.close()
})

test("a person replaces the next step on a real repository, across a lost answer and a restart", async () => {
  const f = house()
  const before = fingerprint(f.project)
  const studio = await f.start()
  const builder = hold(f.model("builder"))
  const page = await Peer.web(studio.url, studio.tokens.web)
  // The capabilities mean what they meant before, so none of them speaks of the new command.
  expect(page.welcome).toMatchObject({ capabilities: expect.arrayContaining([{ id: "task.queue", state: "proven" }]) })
  expect(JSON.stringify(page.welcome)).not.toContain("replace")
  const id = await page.start(L1, f.base)
  await page.until(() => builder.waiting() === 1)
  expect(await page.ask(say("queue", id, 1, { text: L2, route: "builder" }))).toMatchObject({ t: "accepted", run: id })
  await page.until(() => queuedOf(page.task(id)) !== undefined)
  const ticket = queuedOf(page.task(id))?.id ?? ""
  const sent = say("replace_queued", id, 1, { text: L3, route: "builder", ticket }, { req: "instead" })
  const answer = await page.ask(sent)
  expect(answer).toMatchObject({ t: "accepted", run: id })

  // The window closes. It opens again without that answer and sends the same request.
  page.close()
  const back = await Peer.web(studio.url, studio.tokens.web)
  expect(await back.ask(sent)).toEqual(answer)
  const next = queuedOf(back.task(id))
  expect(next).toStrictEqual({ id: expect.any(String), text: L3, held: false })
  expect(next?.id).not.toBe(ticket)
  for (const late of [
    say("replace_queued", id, 1, { text: L4, route: "builder", ticket }), say("unqueue", id, 1, { ticket })
  ]) expect(await back.ask(late)).toMatchObject({ t: "refused", code: "stale_subject" })

  builder.release()
  await back.until(() => back.task(id).revision === 2 && builder.waiting() === 1)
  builder.release()
  await back.until(() => back.task(id).phase === "review" && back.task(id).runs.length === 0)
  await studio.idle()
  const task = back.task(id)
  expect(task).toMatchObject({ revision: 2, text: `${L1}${TURN}${L3}`, blocked: null, evidence: { label: "verified" } })
  expect(queuedOf(task)).toBeUndefined()
  // The old words reached no model, no file and no log.
  const { prompts } = f.model("builder")
  expect(prompts.map((prompt) => [L2, L3].map((line) => prompt.includes(line)))).toEqual([[false, false], [false, true]])
  expect(git(f.project, "cat-file", "blob", `${task.candidate?.tree}:src/slug.ts`))
    .toBe(`${SLUG}export const one = 1\nexport const three = 3`)
  expect(git(f.project, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")
  expect(fingerprint(f.project)).toEqual(before)
  const log = readFileSync(join(f.home, "logs/host.jsonl"), "utf8")
  expect(log).toContain("command.task.replace_queued")
  expect(log).not.toContain("export const")
  expect(await studio.close()).toBe(true)

  const again = await f.start()
  const last = await Peer.web(again.url, again.tokens.web)
  expect(await last.ask(sent)).toEqual(answer)
  await again.idle()
  expect(last.task(id)).toEqual(task)
  expect(prompts).toHaveLength(2)
})

test("a commit by the person holds the message instead of building it on old source", async () => {
  const f = house()
  const studio = await f.start()
  const reviewer = hold(f.model("second"))
  const page = await Peer.web(studio.url, studio.tokens.web)
  const id = await page.start(L1, f.base)
  await page.until(() => reviewer.waiting() === 1)
  expect(await page.ask(say("queue", id, 1, { text: L2, route: "builder" }))).toMatchObject({ t: "accepted", run: id })

  git(f.project, "commit", "--quiet", "--message", "mine")
  const head = git(f.project, "rev-parse", "HEAD")
  await page.until(() => page.row("repo", "orchard")?.base === head)
  reviewer.release()
  await page.until(() => page.task(id).phase === "review" && page.task(id).runs.length === 0)
  await studio.idle()
  const task = page.task(id)
  expect(task).toMatchObject({ revision: 1, text: L1, evidence: { label: "verified" } })
  expect(queuedOf(task)).toMatchObject({ text: L2, held: true })
  // The server passes only codes on that it knows, so this one has to reach the page by its own name.
  expect(await page.ask(say("followup", id, 1, { text: L3, route: "builder" }))).toMatchObject({ t: "refused", code: "queue_pending" })
  expect(await studio.close()).toBe(true)

  const again = await f.start()
  const back = await Peer.web(again.url, again.tokens.web)
  expect(back.task(id)).toEqual(task)
  expect(f.model("builder").prompts).toHaveLength(1)
  expect(await back.ask(say("unqueue", id, 1, { ticket: "none" }))).toMatchObject({ t: "refused", code: "stale_subject" })
  expect(await back.ask(say("unqueue", id, 1, { ticket: queuedOf(task)?.id ?? "" }))).toMatchObject({ t: "accepted", run: id })
  await back.until(() => queuedOf(back.task(id)) === undefined)
  expect(back.task(id)).toMatchObject({ revision: 1, phase: "review", candidate: task.candidate })
  expect(git(f.project, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")
})

test("a killed host never repeats a message that started and holds one that did not", async () => {
  const { base, home, project, prompts, remove } = makePlace()
  cleanups.push(remove)
  const before = fingerprint(project)
  const isReady = (peer: Peer): boolean => peer.row("route", "builder")?.ready === true && peer.row("repo", "orchard")?.ready === true
  const first = await boot(home, project, "held")
  cleanups.push(first.kill)
  const page = await Peer.native(first.socket, first.tokens.native)
  await page.until(() => isReady(page))

  // The first task gets as far as its second turn.
  const started = await page.start(L1, base)
  await page.until(() => prompts().length === 1)
  const sent = say("queue", started, 1, { text: L2, route: "builder" }, { req: "after-that" })
  const answer = await page.ask(sent)
  expect(answer).toMatchObject({ t: "accepted", run: started })
  first.child.kill("SIGUSR2")
  await page.until(() => page.task(started).revision === 2 && prompts().length === 3)
  // The second one is still busy with its first turn.
  const waiting = await page.start(L1, base)
  await page.until(() => prompts().length === 4)
  expect(await page.ask(say("queue", waiting, 1, { text: L2, route: "builder" }))).toMatchObject({ t: "accepted", run: waiting })
  await first.kill()

  const second = await boot(home, project, 0)
  cleanups.push(second.kill)
  const back = await Peer.native(second.socket, second.tokens.native)
  await back.until(() => [started, waiting].every((id) => back.task(id).phase === "failed"), 45_000)
  expect(back.task(started)).toMatchObject({ revision: 2, text: `${L1}${TURN}${L2}`, candidate: null, runs: [] })
  expect(queuedOf(back.task(started))).toBeUndefined()
  expect(back.task(waiting)).toMatchObject({ revision: 1, text: L1, candidate: null, runs: [] })
  const queued = queuedOf(back.task(waiting))
  expect(queued).toMatchObject({ text: L2, held: true })
  // The reply could have been lost with the host, so the same request is sent again.
  expect(await back.ask(sent)).toEqual(answer)
  await Bun.sleep(300)
  expect(prompts()).toEqual(["builder", "second", "builder", "builder"])
  expect(back.task(started).revision).toBe(2)

  // Only the person moves the second task on, and its message is gone for good once they discard it.
  await back.until(() => isReady(back))
  expect(await back.ask(say("unqueue", waiting, 1, { ticket: queued?.id ?? "" }))).toMatchObject({ t: "accepted" })
  expect(await back.ask(say("followup", waiting, 1, { text: L3, route: "builder" }))).toMatchObject({ t: "accepted" })
  await back.until(() => back.task(waiting).phase === "review" && back.task(waiting).revision === 2)
  expect(back.task(waiting).text).toBe(`${L1}${TURN}${L3}`)
  expect(prompts()).toEqual(["builder", "second", "builder", "builder", "builder", "second"])
  expect(git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")
  expect(fingerprint(project)).toEqual(before)
})
