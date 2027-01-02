/**
 * What ChatGPT voice learns about the one message that waits on a task: the ticket of a message that it sent, and what
 * became of the last one that left. The host, its sockets, its journal and the repository are real. No account takes part.
 *
 * Every expected value is plain. Bun can write a matcher such as `expect.any` into the object that it checks, and a ticket
 * that was replaced like that would equal any other.
 */
import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { PERMISSIONS } from "../src/attachment.ts"
import type { TaskRow } from "../src/domain.ts"
import { NEON_ROUTE } from "../src/neon.ts"
import type { Settings } from "../src/settings.ts"
import { workspaceFile } from "../src/store.ts"
import { askVoice } from "../src/voice-client.ts"
import { VOICE_SOCKET } from "../src/voice-session.ts"
import type { JsonObject, Subject } from "../src/wire.ts"
import { WorkerError } from "../src/worker.ts"
import { attachMcp, TURN, until } from "./support/deferred.ts"
import { build, judge, makeProject, makeSettings, type Scripted, scripted } from "./support/scripted.ts"

setDefaultTimeout(90_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Client = Awaited<ReturnType<typeof attachMcp>>
type Answer = Record<string, any>

const line = (name: string): string => `append src/slug.ts export const ${name} = 1`
const accepted = (task: string, more: object = {}) => ({ outcome: "accepted", task, ...more })
const left = (id: string, outcome: "advanced" | "discarded" | "replaced", revision: number) => ({ id, outcome, revision })

/** The person chose Gemini Neon as the independent reviewer. The usual one stays in settings, so a fallback to it would show. */
const withNeon = (usual: Settings): Settings => ({
  ...usual,
  reviewer: "neon",
  models: usual.models.flatMap((model) => (model.route.id !== "second" ? [model] : [model, {
    ...model, name: "Neon", role: "review",
    client: { kind: "gemini-neon", program: "/unused/agy", login: "person@example.com" },
    route: {
      ...model.route, ...NEON_ROUTE, id: "neon", account: "Personal Google", model: "gemini-4-neon-xhigh", effort: "xhigh"
    }
  } as const]))
})

/** A whole host in this process. It has two models that build and an agent with every permission from settings. */
function desk(choose: (usual: Settings) => Settings = (usual) => usual) {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const agent = { id: "helper", name: "Helper", repository: "orchard", model: "builder", may: [...PERMISSIONS] }
  const usual = choose(makeSettings(project, { agents: [agent] }))
  const settings = {
    ...usual,
    models: usual.models.flatMap((model) => (model.route.id !== "builder" ? [model] : [
      model, { ...model, name: "Other", route: { ...model.route, id: "other", model: "other-1" } }
    ]))
  }
  const models = new Map<string, Scripted>()
  const clients: Client[] = []
  /** Opening it again is a restart. The models stay, so a test keeps its hold on them. */
  const open = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings, assets: new Map([["/index.html", "<!doctype html>"]]),
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "second" || route.id === "neon" ? judge : build)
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
  const attach = async (path: string): Promise<Client> => {
    const client = await attachMcp(path)
    cleanups.push(client.close)
    clients.push(client)
    return client
  }
  /** A new conversation under new access. The access from before ends first, so none of its keys is known any more. */
  const dial = async (kind: "open" | "focus", ...more: string[]): Promise<Client> => {
    await askVoice(home, "close")
    await askVoice(home, kind, "orchard", "builder", base, ...more)
    return attach(join(home, "run", VOICE_SOCKET))
  }
  /** Uses the journal through a connection of its own, also while the host runs. */
  const inJournal = <T>(use: (db: Database) => T): T => {
    const [id = ""] = readdirSync(join(home, "workspaces"))
    const db = new Database(join(home, "workspaces", id, "state", workspaceFile(id)), { readwrite: true, strict: true })
    try {
      db.run("PRAGMA busy_timeout = 5000")
      return use(db)
    } finally {
      db.close()
    }
  }
  /** No words of a message, no path and no key of a call ever reached a client or the log. */
  const isQuiet = (): void => {
    const log = readFileSync(join(home, "logs/host.jsonl"), "utf8")
    for (const text of [log, ...clients.map(({ heard }) => heard())]) expect(text).not.toMatch(/export const|src\/|-key-\d/)
  }
  return { attach, base, dial, inJournal, isQuiet, model, open }
}

/**
 * From now on a turn of this model ends only when the test says so. Name a turn by the newest words of its request, because
 * only its own prompt has them. A stop ends a turn at once, and the client proves that nothing of it goes on.
 */
function pace(model: Scripted) {
  const turns: Array<{ readonly prompt: string; readonly finish: () => void }> = []
  const { reply } = model
  model.reply = async (prompt, signal) => {
    const { promise, reject, resolve } = Promise.withResolvers<void>()
    const turn = { prompt, finish: resolve }
    turns.push(turn)
    const cut = (): void => {
      const at = turns.indexOf(turn)
      if (at !== -1) turns.splice(at, 1)
      reject(new WorkerError("cancelled", "admitted"))
    }
    signal.addEventListener("abort", cut, { once: true })
    if (signal.aborted) cut()
    await promise
    return reply(prompt, signal)
  }
  const find = (name: string): number => turns.findIndex(({ prompt }) => prompt.includes(line(name)))
  return {
    started: (name: string): Promise<void> => until(() => find(name) !== -1, `the turn about ${name}`),
    finish: (name: string): void => {
      const at = find(name)
      if (at === -1) throw new Error(`no turn about ${name} is running`)
      turns.splice(at, 1)[0]?.finish()
    }
  }
}

/** Sends a command from the person's own window. It does not wait for the work, because the test may hold that back. */
async function say(studio: Studio, name: string, payload: JsonObject, seen?: Subject): Promise<string> {
  const answer = await studio.workspace.service.submit({
    via: "web", client: "window", req: randomUUID(), tag: `task.${name}`, payload, expect: seen
  })
  if (!answer.ok) throw new Error(`${name} was refused as ${answer.code}`)
  return answer.run
}
const begin = (studio: Studio, base: string, name: string, route = "builder"): Promise<string> =>
  say(studio, "start", { text: line(name), repo: "orchard", base, route, branch: "smithers/auto" })

/** A copy of what the person sees. No check can change the live row through it. */
function rowOf(studio: Studio, id: string): TaskRow {
  const found = studio.workspace.service.view().rows.find((row) => row.table === "task" && row.id === id)
  if (found === undefined) throw new Error("the task is not listed")
  return structuredClone(found.row) as unknown as TaskRow
}
/** The id of the message that waits, from the person's side and not from any answer to ChatGPT. */
function ticketOf(studio: Studio, id: string): string {
  const { queued } = rowOf(studio, id)
  if (queued === undefined) throw new Error("no message waits")
  return queued.id
}

/** The status of the only task in reach. */
async function read(client: Client, task?: string): Promise<Answer> {
  const { tasks } = await client.tool("task__status", task === undefined ? {} : { task })
  expect(tasks).toHaveLength(1)
  return tasks[0]
}
/** For each task in reach, the ticket that waits and the last one that left. */
const told = async (client: Client): Promise<Record<string, unknown>> => Object.fromEntries(
  (await client.tool("task__status")).tasks.map(({ lastQueue, queued, task }: Answer) =>
    [task, [queued?.id ?? null, lastQueue ?? null]]))

test("ChatGPT learns which message has started, through a wait, later turns and new access", async () => {
  const f = desk()
  const studio = await f.open()
  const turns = pace(f.model("builder"))
  const voice = await f.dial("open")
  const { task } = await voice.tool("task__start", { key: "voice-key-1", text: line("one") })
  const [id = ""] = String(task).split("@")
  const at = (revision: number): string => `${id}@${revision}`
  await turns.started("one")
  expect(await read(voice)).not.toHaveProperty("lastQueue")

  // The reply alone names the message. A message that waits has not left.
  const second = { key: "voice-key-2", task: at(1), text: line("two") }
  const sent = await voice.tool("task__queue", second)
  const ticket = ticketOf(studio, id)
  expect(sent).toEqual(accepted(at(1), { ticket }))
  const waiting = await read(voice)
  expect(waiting.queued).toEqual({ id: ticket, held: false })
  expect(waiting).not.toHaveProperty("lastQueue")

  // One wait covers both turns. In between, the status says that the message has started and not that its work is done.
  const waited = voice.tool("task__wait", { task: at(1) })
  turns.finish("one")
  await turns.started("two")
  const running = await read(voice, at(2))
  expect(running.task).toBe(at(2))
  expect(["starting", "working"]).toContain(running.phase)
  expect(running).not.toHaveProperty("queued")
  expect(running.lastQueue).toEqual(left(ticket, "advanced", 1))
  // The name from before, or none, reads the same current task.
  for (const name of [at(1), undefined]) expect(await read(voice, name)).toEqual(running)
  expect(await voice.tool("task__queue", second)).toEqual(sent)
  turns.finish("two")
  const { tasks: [ready] } = await waited
  expect(ready).toMatchObject({ task: at(2), phase: "review" })
  expect(ready.lastQueue).toEqual(left(ticket, "advanced", 1))
  // One field was added to a status, and nothing came with it.
  expect(Object.keys(ready).sort()).toEqual([
    "blocked", "candidate", "checks", "created", "failures", "lastQueue", "nextStep", "phase", "problem", "reviews", "task"
  ])

  // A follow-up makes the next revision without any queued message, so what is known stays exactly the same.
  expect(await voice.tool("task__followup", { key: "voice-key-3", task: at(2), text: line("three") })).toEqual(accepted(at(3)))
  await turns.started("three")
  expect((await read(voice)).lastQueue).toEqual(left(ticket, "advanced", 1))

  // The next message waits beside the last one. The old call still names its own message and not the one that waits now.
  const next = await voice.tool("task__queue", { key: "voice-key-4", task: at(3), text: line("four") })
  const newer = ticketOf(studio, id)
  expect(newer).not.toBe(ticket)
  expect(next).toEqual(accepted(at(3), { ticket: newer }))
  expect(await voice.tool("task__queue", second)).toEqual(sent)

  // A new conversation knows neither key nor ticket. Its first call tells both messages apart.
  const later = await f.dial("focus", id, "3")
  expect(await told(later)).toEqual({ [at(3)]: [newer, left(ticket, "advanced", 1)] })
  // The ticket of the message that has started reaches nothing any more, least of all the one that waits.
  expect(await later.tool("task__unqueue", { key: "voice-key-5", task: at(3), ticket })).toMatchObject({ code: "stale_subject" })
  expect(ticketOf(studio, id)).toBe(newer)

  const last = later.tool("task__wait", { task: at(3) })
  turns.finish("three")
  await turns.started("four")
  turns.finish("four")
  const { tasks: [done] } = await last
  expect(done).toMatchObject({ task: at(4), phase: "review" })
  expect(done).not.toHaveProperty("queued")
  expect(done.lastQueue).toEqual(left(newer, "advanced", 3))
  expect(rowOf(studio, id).text).toBe(["one", "two", "three", "four"].map(line).join(TURN))
  expect(f.model("builder").prompts).toHaveLength(4)
  f.isQuiet()
})

test("a reply names its own message whatever became of it, and a new revision alone never means that one started", async () => {
  const f = desk()
  const studio = await f.open()
  const turns = pace(f.model("builder"))
  const id = await begin(studio, f.base, "one")
  await turns.started("one")
  const task = `${id}@1`
  const seen = { task: id, revision: 1 }
  const voice = await f.dial("open")
  const queue = (key: number, name: string, ticket?: string): Promise<Answer> => voice.tool("task__queue", {
    key: `voice-key-${key}`, task, text: line(name), ...(ticket === undefined ? {} : { ticket })
  })

  // The person replaces the message in the moment of its commit, before ChatGPT has its answer.
  let first = ""
  const replaced = Promise.withResolvers<string>()
  const quit = studio.workspace.onCommit(() => {
    const { queued } = rowOf(studio, id)
    if (queued === undefined) return
    quit()
    first = queued.id
    replaced.resolve(say(studio, "replace_queued", { text: line("two"), route: "builder", ticket: first }, seen))
  })
  const sent = await queue(1, "dropped")
  await replaced.promise
  expect(sent).toEqual(accepted(task, { ticket: first }))
  const second = ticketOf(studio, id)
  expect(second).not.toBe(first)
  // A repeat finds another message in its place and does not take that for its own.
  expect(await queue(1, "dropped")).toEqual(sent)
  expect(await told(voice)).toEqual({ [task]: [second, left(first, "replaced", 1)] })

  // ChatGPT replaces it in turn. The answer names the new message and not the ticket that the call was about.
  const swapped = await queue(2, "swapped", second)
  const third = ticketOf(studio, id)
  expect([first, second]).not.toContain(third)
  expect(swapped).toEqual(accepted(task, { ticket: third }))
  expect(await queue(2, "swapped", second)).toEqual(swapped)
  const before = { [task]: [third, left(second, "replaced", 1)] }
  expect(await told(voice)).toEqual(before)
  // A refused call has no message of its own, so it names none and nothing has left.
  for (const [answer, code] of [
    [await queue(3, "extra"), "queue_pending"], [await queue(4, "extra", first), "stale_subject"],
    [await queue(2, "extra", second), "identity_conflict"]
  ] as const) {
    expect(answer).toMatchObject({ code, outcome: "refused" })
    expect(answer).not.toHaveProperty("ticket")
  }
  expect(await told(voice)).toEqual(before)

  // A discard queues nothing, so its answer has no ticket. Nothing waits now, and both calls still name what they queued.
  expect(await voice.tool("task__unqueue", { key: "voice-key-5", task, ticket: third })).toEqual(accepted(task))
  expect(await told(voice)).toEqual({ [task]: [null, left(third, "discarded", 1)] })
  expect([await queue(1, "dropped"), await queue(2, "swapped", second)]).toEqual([sent, swapped])

  // The same words again are another message. The person discards that one.
  const again = await queue(6, "dropped")
  const fourth = ticketOf(studio, id)
  expect([first, second, third]).not.toContain(fourth)
  expect(again).toEqual(accepted(task, { ticket: fourth }))
  await say(studio, "unqueue", { ticket: fourth }, seen)

  // Then the task gets revision 2 at once. That is a follow-up, and the discarded message had no part in it.
  expect(await voice.tool("task__followup", { key: "voice-key-7", task, text: line("five") })).toEqual(accepted(`${id}@2`))
  await turns.started("five")
  const discarded = { [`${id}@2`]: [null, left(fourth, "discarded", 1)] }
  expect(await told(voice)).toEqual(discarded)
  turns.finish("five")
  const { tasks: [done] } = await voice.tool("task__wait", { task: `${id}@2` })
  expect(done).toMatchObject({ task: `${id}@2`, phase: "review" })
  expect(await told(voice)).toEqual(discarded)
  expect(await queue(6, "dropped")).toEqual(again)
  expect(rowOf(studio, id).text).toBe(`${line("one")}${TURN}${line("five")}`)
  expect(f.model("builder").prompts.join("\n")).not.toMatch(/const (?:dropped|swapped|extra) = 1/)
  f.isQuiet()
})

test("a held message has not left, and a restart keeps what is known until the person discards it", async () => {
  const f = desk()
  const studio = await f.open()
  const turns = pace(f.model("builder"))
  const id = await begin(studio, f.base, "one")
  await turns.started("one")
  const voice = await f.dial("focus", id, "1")
  const { ticket: first } = await voice.tool("task__queue", { key: "voice-key-1", task: `${id}@1`, text: line("two") })
  expect(first).toBe(ticketOf(studio, id))
  turns.finish("one")
  await turns.started("two")

  const task = `${id}@2`
  const { ticket: second } = await voice.tool("task__queue", { key: "voice-key-2", task, text: line("three") })
  expect(second).toBe(ticketOf(studio, id))
  expect(await voice.tool("task__stop", { key: "voice-key-3", task })).toEqual(accepted(task))
  const { tasks: [stopped] } = await voice.tool("task__wait", { task })
  expect(stopped).toMatchObject({ task, phase: "stopped" })
  // It will never start by itself and still has its place. The last one that left is the one before it.
  expect(stopped.queued).toEqual({ id: second, held: true })
  expect(stopped.lastQueue).toEqual(left(first, "advanced", 1))
  // The stopped turn has no change of its own. The one that it was building on is kept.
  expect(stopped.priorChange).toEqual({ revision: 1, changedFiles: { total: 1, added: 0, modified: 1, deleted: 0 } })

  // The next host has only the journal, and its answer is the same to the last field.
  await studio.idle()
  expect(await studio.close()).toBe(true)
  const next = await f.open()
  const back = await f.dial("focus", id, "2")
  expect(await read(back)).toEqual(stopped)
  expect(await back.tool("task__unqueue", { key: "voice-key-4", task, ticket: second })).toEqual(accepted(task))
  const cleared = await read(back)
  expect(cleared).not.toHaveProperty("queued")
  // The number is that of the revision on which it waited.
  expect(cleared.lastQueue).toEqual(left(second, "discarded", 2))

  expect(await next.close()).toBe(true)
  const last = await f.open()
  const again = await f.dial("focus", id, "2")
  expect(await read(again)).toEqual(cleared)
  // The person goes on with other words, and the discarded message still did not start.
  await say(last, "revise", { text: line("four"), route: "builder" }, { task: id, revision: 2 })
  await turns.started("four")
  expect(await told(again)).toEqual({ [`${id}@3`]: [null, left(second, "discarded", 2)] })
  f.isQuiet()
})

test("each task tells only of its own message, and nothing of it leaves the scope or reaches an agent from settings", async () => {
  const f = desk()
  const studio = await f.open()
  const [turns, elsewhere] = [pace(f.model("builder")), pace(f.model("other"))]
  const mine = await begin(studio, f.base, "alpha")
  const other = await begin(studio, f.base, "beta")
  const outside = await begin(studio, f.base, "gamma", "other")
  await Promise.all([turns.started("alpha"), turns.started("beta"), elsewhere.started("gamma")])
  const enqueue = async (id: string, route = "builder"): Promise<string> => {
    await say(studio, "queue", { text: line("later"), route }, { task: id, revision: 1 })
    return ticketOf(studio, id)
  }
  const discard = (id: string, ticket: string) => say(studio, "unqueue", { ticket }, { task: id, revision: 1 })

  // The person did all of this in Studio, before ChatGPT was there.
  const [first, second, hidden] = [await enqueue(mine), await enqueue(other), await enqueue(outside, "other")]
  await discard(mine, first)
  await discard(outside, hidden)
  await say(studio, "replace_queued", { text: line("instead"), route: "builder", ticket: second }, { task: other, revision: 1 })
  const third = ticketOf(studio, other)

  const wide = await f.dial("open")
  const theirs = { [`${other}@1`]: [third, left(second, "replaced", 1)] }
  expect(await told(wide)).toEqual({ ...theirs, [`${mine}@1`]: [null, left(first, "discarded", 1)] })
  const isMissing = async (...tasks: string[]): Promise<void> => {
    for (const task of tasks) expect(await wide.tool("task__status", { task })).toMatchObject({ code: "not_found" })
  }
  await isMissing(`${outside}@1`, "elsewhere@1")

  // An agent from settings may do everything that voice may, and its answers are the ones from before.
  const helper = await f.attach(studio.agents.get("helper") ?? "")
  expect(await helper.tools()).toContain("task__queue")
  const request = { key: "agent-key-1", task: `${mine}@1`, text: line("later") }
  for (let call = 0; call < 2; call += 1) expect(await helper.tool("task__queue", request)).toEqual(accepted(request.task))
  const fourth = ticketOf(studio, mine)
  expect(await helper.tool("task__queue", { ...request, key: "agent-key-2", ticket: fourth })).toEqual(accepted(request.task))
  const fifth = ticketOf(studio, mine)
  const { tasks: shown } = await helper.tool("task__status")
  expect(shown.map(({ queued, task }: Answer) => [task, queued.id]).sort())
    .toEqual([[`${mine}@1`, fifth], [`${other}@1`, third]].sort())
  for (const words of ["lastQueue", first, second]) expect(helper.heard()).not.toContain(words)
  // Voice sees the message of anybody on its own task.
  expect(await told(wide)).toEqual({ ...theirs, [`${mine}@1`]: [fifth, left(fourth, "replaced", 1)] })

  // The task moves to another model and takes what is known about it out of reach. It comes back with the task.
  await discard(mine, fifth)
  await say(studio, "revise", { text: line("delta"), route: "other" }, { task: mine, revision: 1 })
  expect(await told(wide)).toEqual(theirs)
  await isMissing(`${mine}@1`, `${mine}@2`)
  await say(studio, "revise", { text: line("epsilon"), route: "builder" }, { task: mine, revision: 2 })
  expect(await told(wide)).toEqual({ ...theirs, [`${mine}@3`]: [null, left(fifth, "discarded", 1)] })
  for (const secret of [outside, hidden]) expect(wide.heard()).not.toContain(secret)

  // Access to one task tells nothing about the other, although both are on the same scope.
  const narrow = await f.dial("focus", other, "1")
  expect(await told(narrow)).toEqual(theirs)
  expect(await narrow.tool("task__status", { task: `${mine}@3` })).toMatchObject({ code: "not_found" })
  for (const secret of [mine, outside, first, fourth, fifth, hidden]) expect(narrow.heard()).not.toContain(secret)
  f.isQuiet()
})

test("a commit that the store takes back leaves no ticket and no departure behind", async () => {
  const f = desk()
  const studio = await f.open()
  const turns = pace(f.model("builder"))
  const id = await begin(studio, f.base, "one")
  await turns.started("one")
  const task = `${id}@1`
  const voice = await f.dial("open")
  /** Fails the commit at this write, after others of the same commit were made. */
  const fail = (at: string): void => f.inJournal((db) => {
    db.run(`CREATE TRIGGER broken ${at} BEGIN SELECT RAISE(ABORT, 'injected'); END`)
  })
  const repair = (): void => f.inJournal((db) => { db.run("DROP TRIGGER broken") })

  fail("AFTER UPDATE ON studio_row WHEN NEW.collection = 'task'")
  const message = { key: "voice-key-1", task, text: line("two") }
  const lost = await voice.tool("task__queue", message)
  expect(lost).toMatchObject({ code: "unavailable", outcome: "unknown" })
  expect(lost).not.toHaveProperty("ticket")
  expect(await told(voice)).toEqual({ [task]: [null, null] })
  repair()
  // The same call again is the first one that counts.
  const sent = await voice.tool("task__queue", message)
  const ticket = ticketOf(studio, id)
  expect(sent).toEqual(accepted(task, { ticket }))
  expect(await voice.tool("task__queue", message)).toEqual(sent)

  // The next revision and its launch are one commit. Without room for the launch, the message keeps its place and is held.
  fail("BEFORE INSERT ON studio_outbox WHEN NEW.kind = 'attempt'")
  turns.finish("one")
  const { tasks: [stuck] } = await voice.tool("task__wait", { task })
  expect(stuck).toMatchObject({ task, phase: "review", blocked: "queue_pending" })
  expect(stuck.queued).toEqual({ id: ticket, held: true })
  expect(stuck).not.toHaveProperty("lastQueue")
  repair()
  expect(await voice.tool("task__unqueue", { key: "voice-key-2", task, ticket })).toEqual(accepted(task))
  expect(await told(voice)).toEqual({ [task]: [null, left(ticket, "discarded", 1)] })
  expect(f.model("builder").prompts).toHaveLength(1)
  f.isQuiet()
})

test("a failed independent review holds the queued message, and a restart neither starts it nor reviews again", async () => {
  const f = desk(withNeon)
  const studio = await f.open()
  const [builder, neon] = [f.model("builder"), f.model("neon")]
  const turns = pace(builder)
  neon.reply = async (prompt) => `Line 1 of src/slug.ts is wrong.\n${/^verdict failed .+$/m.exec(prompt)?.[0] ?? ""}`
  const voice = await f.dial("open")
  const { task } = await voice.tool("task__start", { key: "voice-key-1", text: line("one") })
  await turns.started("one")
  const { ticket } = await voice.tool("task__queue", { key: "voice-key-2", task, text: line("two") })

  const waited = voice.tool("task__wait", { task })
  turns.finish("one")
  const { tasks: [refused] } = await waited
  expect(refused.task).toBe(task)
  expect(refused.queued).toEqual({ id: ticket, held: true })
  expect(refused).not.toHaveProperty("lastQueue")
  expect(refused.reviews).toMatchObject({
    passed: 0, failed: { total: 1, independent: 1 }, report: "One required review by another provider failed."
  })
  expect(refused.reviews).not.toHaveProperty("noResult")

  // The next host has only the journal. It knows the verdict and asks no model again.
  await studio.idle()
  expect(await studio.close()).toBe(true)
  await f.open()
  const back = await f.dial("open")
  expect(await read(back)).toEqual(refused)
  expect([builder, neon, f.model("second")].map(({ prompts }) => prompts.length)).toEqual([1, 1, 0])
  f.isQuiet()
})

test("a missing independent review is no failure, and one that passes starts the queued message exactly once", async () => {
  const f = desk(withNeon)
  const studio = await f.open()
  const [builder, neon] = [f.model("builder"), f.model("neon")]
  const turns = pace(builder)
  const { reply } = neon
  // An answer without a verdict says nothing about the change.
  neon.reply = async () => "Nothing can be said about src/slug.ts."
  const voice = await f.dial("open")
  const { task } = await voice.tool("task__start", { key: "voice-key-1", text: line("one") })
  const [id = ""] = String(task).split("@")
  const at = (revision: number): string => `${id}@${revision}`
  await turns.started("one")
  turns.finish("one")
  const { tasks: [unproved] } = await voice.tool("task__wait", { task: at(1) })
  expect(unproved.reviews).toMatchObject({
    passed: 0, noResult: { total: 1, independent: 1 },
    report: "One required review by another provider has no result, which is neither a pass nor a failure."
  })
  expect(unproved.reviews).not.toHaveProperty("failed")

  neon.reply = reply
  const reviews = pace(neon)
  expect(await voice.tool("task__followup", { key: "voice-key-2", task: at(1), text: line("two") })).toEqual(accepted(at(2)))
  await turns.started("two")
  const message = { key: "voice-key-3", task: at(2), text: line("three") }
  const sent = await voice.tool("task__queue", message)
  const ticket = ticketOf(studio, id)
  expect(sent).toEqual(accepted(at(2), { ticket }))

  // The change is there, but the message waits for the verdict on it.
  const waited = voice.tool("task__wait", { task: at(2) })
  turns.finish("two")
  await reviews.started("two")
  const pending = await read(voice)
  expect(pending).toMatchObject({ task: at(2), phase: "checking" })
  expect(pending.queued).toEqual({ id: ticket, held: false })
  expect(pending.reviews.report).toBe("One required review by another provider has no result yet.")
  expect(builder.prompts).toHaveLength(2)

  reviews.finish("two")
  await turns.started("three")
  turns.finish("three")
  await reviews.started("three")
  reviews.finish("three")
  const { tasks: [done] } = await waited
  expect(done).toMatchObject({ task: at(3), phase: "review" })
  expect(done.reviews).toEqual({ passed: 1, independent: 1 })
  expect(done).not.toHaveProperty("queued")
  expect(done.lastQueue).toEqual(left(ticket, "advanced", 2))

  // A repeat of the call names the same message and starts nothing.
  expect(await voice.tool("task__queue", message)).toEqual(sent)
  await studio.idle()
  expect(await read(voice)).toEqual(done)
  expect(rowOf(studio, id).text).toBe(["one", "two", "three"].map(line).join(TURN))
  expect(builder.prompts).toHaveLength(3)
  expect(f.model("second").prompts).toHaveLength(0)
  f.isQuiet()
})

/** The tables of the store itself. Whatever keeps tickets is none of them. */
const CORE: ReadonlySet<string> = new Set([
  "studio_launch", "studio_meta", "studio_outbox", "studio_reply", "studio_request", "studio_row"
])
/**
 * What keeps the tickets: the triggers on a task's row or on a reply, which no earlier version has, and the tables that they
 * fill. They are found by what they do, so these tests know none of their names.
 */
function ledgerOf(db: Database): { readonly tables: string[]; readonly triggers: string[] } {
  const all = (type: string) => db.query<{ name: string; owner: string; sql: string | null }, [string]>(
    "SELECT name, tbl_name AS owner, sql FROM sqlite_schema WHERE type = ?").all(type)
  const triggers = all("trigger").filter(({ owner }) => owner === "studio_row" || owner === "studio_reply")
  const tables = all("table").map(({ name }) => name).filter((name) =>
    !CORE.has(name) && triggers.some(({ sql }) => new RegExp(`\\b${name}\\b`).test(sql ?? "")))
  if (tables.length === 0) throw new Error("no commit of a task records its tickets")
  return { tables, triggers: triggers.map(({ name }) => name) }
}

test("a ticket is kept as long as the reply that names it, and only the last departure stays after that", async () => {
  const f = desk()
  const studio = await f.open()
  const turns = pace(f.model("builder"))
  const id = await begin(studio, f.base, "one")
  await turns.started("one")
  const task = `${id}@1`
  const voice = await f.dial("open")
  const queue = (key: number, name: string, ticket?: string): Promise<Answer> => voice.tool("task__queue", {
    key: `voice-key-${key}`, task, text: line(name), ...(ticket === undefined ? {} : { ticket })
  })
  const kept = (): unknown[] => f.inJournal((db) =>
    ledgerOf(db).tables.flatMap((name) => db.query<unknown, []>(`SELECT * FROM ${name}`).all()))
  /** What the store does by itself with old replies, here with all of them at once. */
  const expire = (): void => f.inJournal((db) => { db.run("DELETE FROM studio_reply") })

  const { ticket: first } = await queue(1, "two")
  const { ticket: second } = await queue(2, "three", first)
  const { ticket: third } = await queue(3, "four", second)
  expect(new Set([first, second, third]).size).toBe(3)
  expect(third).toBe(ticketOf(studio, id))
  const repeats = [await queue(1, "two"), await queue(2, "three", first), await queue(3, "four", second)]
  expect(repeats).toEqual([first, second, third].map((ticket) => accepted(task, { ticket })))
  expect(JSON.stringify(kept())).not.toMatch(/export const|voice-key/)

  expire()
  expect(kept()).toHaveLength(1)
  const expired = await queue(3, "four", second)
  expect(expired).toMatchObject({ code: "reply_expired", outcome: "accepted" })
  expect(expired).not.toHaveProperty("ticket")
  expect(await told(voice)).toEqual({ [task]: [third, left(second, "replaced", 1)] })

  // The message starts all the same, and its departure takes the place of the one before.
  turns.finish("one")
  await turns.started("four")
  expect(await told(voice)).toEqual({ [`${id}@2`]: [null, left(third, "advanced", 1)] })
  expire()
  expect(kept()).toHaveLength(1)
  expect(await told(voice)).toEqual({ [`${id}@2`]: [null, left(third, "advanced", 1)] })
  f.isQuiet()
})

test("without a record every call still works and nothing is guessed, and the next start records again", async () => {
  const f = desk()
  const studio = await f.open()
  const turns = pace(f.model("builder"))
  const id = await begin(studio, f.base, "one")
  await turns.started("one")
  const task = `${id}@1`
  const voice = await f.dial("open")
  const original = { key: "voice-key-1", task, text: line("two") }
  const sent = await voice.tool("task__queue", original)
  const first = ticketOf(studio, id)
  expect(sent).toEqual(accepted(task, { ticket: first }))

  // Now the journal is that of an older version, and every look for a ticket fails.
  f.inJournal((db) => {
    const { tables, triggers } = ledgerOf(db)
    for (const name of triggers) db.run(`DROP TRIGGER ${name}`)
    for (const name of tables) db.run(`DROP TABLE ${name}`)
  })
  /** The ticket may be missing. One that is there still has to be the call's own. */
  const isHonest = ({ ticket, ...rest }: Answer, own: string): void => {
    expect(rest).toEqual(accepted(task))
    expect([undefined, own]).toContain(ticket)
  }
  isHonest(await voice.tool("task__queue", original), first)
  expect(await told(voice)).toEqual({ [task]: [first, null] })
  const swapped = await voice.tool("task__queue", { key: "voice-key-2", task, text: line("three"), ticket: first })
  const second = ticketOf(studio, id)
  expect(second).not.toBe(first)
  isHonest(swapped, second)
  isHonest(await voice.tool("task__queue", original), first)
  // Nobody recorded how the first one left, so nobody says so.
  expect(await told(voice)).toEqual({ [task]: [second, null] })
  expect(await voice.tool("task__stop", { key: "voice-key-3", task })).toEqual(accepted(task))
  expect(await voice.tool("task__wait", { task })).toMatchObject({ tasks: [{ task, phase: "stopped" }] })
  await studio.idle()
  expect(await studio.close()).toBe(true)

  // An update finds a message that waited before it. What happens from here on is known again.
  const next = await f.open()
  const back = await f.dial("focus", id, "1")
  const found = await read(back)
  expect(found.queued).toEqual({ id: second, held: true })
  expect(found).not.toHaveProperty("lastQueue")
  expect(await back.tool("task__unqueue", { key: "voice-key-4", task, ticket: second })).toEqual(accepted(task))
  expect(await told(back)).toEqual({ [task]: [null, left(second, "discarded", 1)] })
  await say(next, "revise", { text: line("four"), route: "builder" }, { task: id, revision: 1 })
  await turns.started("four")
  const renewed = await back.tool("task__queue", { key: "voice-key-5", task: `${id}@2`, text: line("five") })
  expect(renewed).toEqual(accepted(`${id}@2`, { ticket: ticketOf(next, id) }))
  f.isQuiet()
})
