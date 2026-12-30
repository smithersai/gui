/** The view of one task, from the rules alone to a host that is killed while a model works. */
import { Principal } from "@smthrs/app-core"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scopedTasks } from "../src/attachment.ts"
import { AUTO_BRANCH, openCatalog, type Reply, type SubmitFrame } from "../src/catalog.ts"
import type { Candidate } from "../src/domain.ts"
import {
  arrange, BLOCKS, isBlocks, isLayout, isLayoutCommand, type Layout, LAYOUT_CAPABILITY, type LayoutCommand,
  type Sender, SUGGESTER
} from "../src/layout.ts"
import type { SubmitCommand } from "../src/server.ts"
import { StateStore } from "../src/store.ts"
import { VOICE_ACTOR } from "../src/voice-session.ts"
import type { Json, Row, Subject } from "../src/wire.ts"
import { openWorkspace, type WorkspaceEnact } from "../src/workspace.ts"
import { launch, makePlace } from "./support/hosts.ts"
import { Peer } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const OWNER = "owner"
const BASE = "0123456789abcdef0123456789abcdef01234567"
const REQUEST = "Make slugs unique"
const PERSON = { session: "person-secret", actor: "person-1" }
const AGENT = { session: "agent-secret", plugin: "helper", actor: "agent-helper" }
const VOICE = { session: "voice-secret", plugin: VOICE_ACTOR, actor: VOICE_ACTOR }
/** What app.ts issues to an agent that a person called "voice" in settings. */
const NAMESAKE = { session: "namesake-secret", plugin: VOICE_ACTOR, actor: "agent-voice" }

const frameGrant = (plugin: string): Principal.Grant =>
  ({ kind: "gui", door: "frame", plugin, subject: OWNER, session: "frame", capabilities: [] })
const credentials = (): Principal.Credentials => Principal.make({
  verify: Principal.sessions({
    [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] },
    [AGENT.session]: frameGrant(AGENT.plugin),
    [VOICE.session]: frameGrant(VOICE.plugin),
    [NAMESAKE.session]: frameGrant(NAMESAKE.plugin)
  }, { [AGENT.plugin]: [], [VOICE.plugin]: [] })
})

// The rules alone

/** Each of these is close to a view and is none. */
const BAD_BLOCKS = [
  " runs", "runs ", "runs, changes", "Runs", "RUNS", "checks", "text", "constructor", "runs\n", "runs,", ",runs", ",",
  "runs,,changes", "runs;changes", "runs,runs", "runs,changes,runs", `${BLOCKS.join(",")},runs`, "r\u0443ns", "runs\0",
  "runs,".repeat(20_000)
]

test("a view has one spelling, and nothing else passes as one", () => {
  for (const block of BLOCKS) expect(isBlocks(block)).toBe(true)
  for (const view of [BLOCKS.join(","), [...BLOCKS].reverse().join(","), "changes,proofs"]) expect(isBlocks(view)).toBe(true)
  for (const view of ["", ...BAD_BLOCKS, null, undefined, 1, {}, [], ["runs"]]) expect([view, isBlocks(view)]).toEqual([view, false])

  const row = { id: "t1", rev: 1, blocks: "", previous: null, suggestion: null }
  for (const good of [row, { ...row, blocks: "runs", previous: "" }, { ...row, previous: "runs", suggestion: "changes" }]) {
    expect(isLayout(good)).toBe(true)
  }
  const { suggestion: _suggestion, ...short } = row
  for (const bad of [
    null, [], "runs", short, { ...row, more: 1 }, { ...row, id: "" }, { ...row, id: 1 }, { ...row, rev: 0 },
    { ...row, rev: "1" }, { ...row, rev: 1.5 }, { ...row, blocks: null }, { ...row, blocks: "Runs" },
    { ...row, previous: "Runs" }, { ...row, previous: undefined }, { ...row, suggestion: "" }, { ...row, suggestion: "Runs" }
  ]) expect([bad, isLayout(bad)]).toEqual([bad, false])

  const save = { t: "layout", task: "t1", revision: 1, version: 0, blocks: "" }
  const suggest = { t: "suggest", task: "t1", revision: 1, blocks: "runs" }
  expect([save, suggest].map(isLayoutCommand)).toEqual([true, true])
  for (const bad of [
    { ...save, t: "suggest" }, { ...suggest, t: "layout" }, { ...suggest, blocks: "" }, { ...suggest, version: 0 },
    { ...save, version: -0 }, { ...save, actor: "voice" }
  ]) expect([bad, isLayoutCommand(bad)]).toEqual([bad, false])
})

const VIEWS = ["", "proofs", "runs,changes"]
const SENDERS: readonly Sender[] = [
  { door: "person", actor: "person-1" }, { door: "frame", actor: "voice" }, { door: "frame", actor: "agent-helper" },
  // The door decides as well, so the name alone is not enough.
  { door: "person", actor: "voice" }
]
const keyOf = ({ blocks, previous, suggestion }: Layout): string => JSON.stringify([blocks, previous, suggestion])

test("every state that three views can reach keeps the rules, whoever sends what", () => {
  const start: Layout = { id: "t1", rev: 0, blocks: "", previous: null, suggestion: null }
  const states: Array<Layout | null> = [null]
  const seen = new Set([keyOf(start)])
  for (const state of states) {
    const before = state ?? start
    const commands: LayoutCommand[] = [1, 2, 3].flatMap((revision) => [
      ...[before.rev - 1, before.rev, before.rev + 1].flatMap((version) =>
        VIEWS.map((blocks): LayoutCommand => ({ t: "layout", task: "t1", revision, version, blocks }))),
      ...VIEWS.slice(1).map((blocks): LayoutCommand => ({ t: "suggest", task: "t1", revision, blocks }))
    ])
    for (const command of commands) {
      for (const sender of SENDERS) {
        const result = arrange(state, 2, command, sender)
        const isSender = command.t === "layout" ? sender.door === "person" : sender.door === "frame" && sender.actor === "voice"
        const isFree = command.t === "layout" ? command.version === before.rev : before.suggestion === null
        if (!isSender || command.revision !== 2 || !isFree) {
          let code = "stale_subject"
          if (!isSender) code = "forbidden"
          else if (command.revision === 2 && command.t === "suggest") code = "busy"
          expect<unknown>([command, sender, result]).toEqual([command, sender, { ok: false, code }])
          continue
        }
        if (!result.ok) throw new Error(`${command.t} refused as ${result.code}`)
        const { layout } = result
        const rev = before.rev + 1
        expect(layout).toEqual(command.t === "suggest" ? { ...before, rev, suggestion: command.blocks } : {
          id: "t1", rev, blocks: command.blocks, suggestion: null,
          previous: command.blocks === before.blocks ? before.previous : before.blocks
        })
        expect(isLayout(layout)).toBe(true)
        // Undo always leads somewhere else.
        expect(layout.previous).not.toBe(layout.blocks)
        if (seen.has(keyOf(layout))) continue
        seen.add(keyOf(layout))
        states.push(Object.freeze(layout))
      }
    }
  }
  // Seven pairs of a view and the one before it, each without a suggestion and with either of two.
  expect(states).toHaveLength(21)
})

// The durable commands

function scratch(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-layout-")))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function openStore(base: string): StateStore {
  const store = StateStore.open({ directory: join(base, "state"), outside: [], workspace: "orchard", owner: OWNER })
  cleanups.push(() => store.close())
  return store
}
async function open(base = scratch()) {
  const store = openStore(base)
  const faults: string[] = []
  const catalog = await openCatalog({
    store, person: PERSON, credentials: credentials(),
    resolve: ({ base: commit, repo, route }) => ({ repo, base: commit, route: { id: route, provider: "fixture" }, requirements: [] }),
    onFault: (where, code) => faults.push(`${where} ${code}`)
  })
  const { frame, person } = catalog.clients
  return {
    ...catalog, faults, store, person: person("window"), other: person("other-window"),
    agent: frame(AGENT, "grant-1"), voice: frame(VOICE, "grant-1"), namesake: frame(NAMESAKE, "grant-1")
  }
}
type App = Awaited<ReturnType<typeof open>>

const send = (req: string, name: string, payload: Json, expect?: Subject): SubmitFrame =>
  ({ t: "submit", req, tag: `task.${name}`, payload, ...(expect === undefined ? {} : { expect }) })
const save = (req: string, version: number, blocks: string, at: Subject): SubmitFrame => send(req, "layout", { version, blocks }, at)
const suggest = (req: string, blocks: string, at: Subject): SubmitFrame => send(req, "suggest", { blocks }, at)
const code = (reply: Reply): string => (reply.t === "refused" ? reply.code : reply.t)

async function begin(app: App): Promise<Subject> {
  const reply = await app.person.submit(send("start", "start", {
    text: REQUEST, repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH
  }))
  if (reply.t !== "accepted") throw new Error(reply.code)
  return { task: reply.run, revision: 1 }
}
const rowFor = (task: string, rev: number, blocks: string, previous: string | null, suggestion: string | null = null) =>
  ({ table: "layouts", id: task, rev, row: { id: task, rev, blocks, previous, suggestion } })
/** Everything about the work, as the clients see it and as the file holds it. */
const work = (app: App): unknown[] => [
  app.clients.tasks().rows, app.workers.runs(), app.store.outbox(),
  app.store.db.query("SELECT * FROM studio_row WHERE collection <> 'layouts' ORDER BY ord").all(),
  app.store.db.query("SELECT * FROM studio_launch ORDER BY id").all()
]
const layouts = (app: App) => app.clients.tasks().layouts

test("a person saves, undoes and resets a view beside running work, and a restart keeps it", async () => {
  const base = scratch()
  const app = await open(base)
  const at = await begin(app)
  const before = work(app)
  expect(layouts(app)).toEqual([])

  const steps: Array<[blocks: string, previous: string]> = [
    ["proofs,changes", ""], ["runs", "proofs,changes"],
    // Undo and undo again.
    ["proofs,changes", "runs"], ["runs", "proofs,changes"],
    // The same view once more keeps the way back.
    ["runs", "proofs,changes"],
    // The default is a view like any other, also as the one to go back to.
    ["", "runs"], ["runs", ""], ["", "runs"]
  ]
  const replies: Reply[] = []
  for (const [index, [blocks, previous]] of steps.entries()) {
    const reply = await app.person.submit(save(`r${index}`, index, blocks, at))
    expect(reply).toEqual({ t: "accepted", req: `r${index}`, run: at.task, seq: app.store.cursor().seq })
    expect(layouts(app)).toEqual([rowFor(at.task, index + 1, blocks, previous)])
    replies.push(reply)
  }
  expect(work(app)).toEqual(before)
  const last = app.clients.tasks()
  app.store.close()

  const again = await open(base)
  expect(again.clients.tasks()).toEqual(last)
  // A lost reply comes back as it was. The old command does not act again, although its version has passed.
  for (const [index, [blocks]] of steps.entries()) {
    expect(await again.person.submit(save(`r${index}`, index, blocks, at))).toEqual(replies[index]!)
  }
  expect(code(await again.person.submit(save("r0", 0, "activity", at)))).toBe("identity_conflict")
  expect(code(await again.person.submit(save("r0", 8, "proofs,changes", at)))).toBe("identity_conflict")
  expect(again.clients.tasks()).toEqual(last)
  expect(work(again)).toEqual(before)
  expect([...app.faults, ...again.faults]).toEqual([])
})

test("a suggestion waits alone, changes nothing that is shown and ends with the person's answer", async () => {
  const app = await open()
  const at = await begin(app)
  const before = work(app)
  const first = suggest("s1", "evidence,activity", at)
  const replies = await Promise.all(Array.from({ length: 4 }, () => app.voice.submit(first)))
  expect(new Set(replies.map((reply) => JSON.stringify(reply))).size).toBe(1)
  expect(replies[0]).toEqual({ t: "accepted", req: "s1", run: at.task, seq: app.store.cursor().seq })
  expect(layouts(app)).toEqual([rowFor(at.task, 1, "", null, "evidence,activity")])

  expect(await app.voice.submit(suggest("s2", "runs", at))).toEqual({
    t: "refused", req: "s2", code: "busy",
    detail: "A suggested view already waits on this task. The person has to use or dismiss it first."
  })
  expect(code(await app.voice.submit(suggest("s1", "runs", at)))).toBe("identity_conflict")
  expect(layouts(app)).toEqual([rowFor(at.task, 1, "", null, "evidence,activity")])

  // A window that has not seen the suggestion cannot remove it by accident.
  expect(code(await app.person.submit(save("p1", 0, "runs", at)))).toBe("stale_subject")
  expect(code(await app.person.submit(save("p2", 1, "evidence,activity", at)))).toBe("accepted")
  expect(layouts(app)).toEqual([rowFor(at.task, 2, "evidence,activity", "")])

  expect(code(await app.voice.submit(suggest("s2", "runs", at)))).toBe("accepted")
  expect(layouts(app)).toEqual([rowFor(at.task, 3, "evidence,activity", "", "runs")])
  expect(code(await app.person.submit(save("p3", 3, "evidence,activity", at)))).toBe("accepted")
  const dismissed = [rowFor(at.task, 4, "evidence,activity", "")]
  expect(layouts(app)).toEqual(dismissed)
  // A repeat of either suggestion gets its first answer and does not come back.
  expect(await app.voice.submit(first)).toEqual(replies[0]!)
  expect(code(await app.voice.submit(suggest("s2", "runs", at)))).toBe("accepted")
  expect(layouts(app)).toEqual(dismissed)
  expect(work(app)).toEqual(before)
  expect(app.faults).toEqual([])
})

test("a view and a suggestion stay with the task through its revisions, and an old screen changes neither", async () => {
  const app = await open()
  const at = await begin(app)
  await app.person.submit(save("p1", 0, "runs", at))
  await app.voice.submit(suggest("s1", "changes", at))
  const held = layouts(app)
  expect(code(await app.person.submit(send("revise", "revise", { text: "Per tenant", route: "opus" }, at)))).toBe("accepted")
  expect(app.clients.tasks().rows).toMatchObject([{ row: { revision: 2, text: "Per tenant" } }])
  expect(layouts(app)).toEqual(held)

  const next = { ...at, revision: 2 }
  const before = app.store.cursor()
  expect(code(await app.person.submit(save("p2", 2, "changes", at)))).toBe("stale_subject")
  expect(code(await app.voice.submit(suggest("s2", "proofs", at)))).toBe("stale_subject")
  expect(app.store.cursor()).toEqual(before)
  expect(code(await app.person.submit(save("p2", 2, "changes", next)))).toBe("accepted")
  expect(layouts(app)).toEqual([rowFor(at.task, 3, "changes", "runs")])

  // Another task has its own.
  const other = await app.person.submit(send("start-2", "start", {
    text: "Another", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH
  }))
  if (other.t !== "accepted") throw new Error(other.code)
  expect(code(await app.person.submit(save("p3", 0, "activity", { task: other.run, revision: 1 })))).toBe("accepted")
  expect(layouts(app)).toEqual([rowFor(at.task, 3, "changes", "runs"), rowFor(other.run, 1, "activity", "")])
})

test("only the person saves and only the authenticated voice frame suggests", async () => {
  const app = await open()
  const at = await begin(app)
  const before = app.store.cursor()
  // The product names its voice frame in one module and gives it the right to suggest in another.
  expect<string>(SUGGESTER).toBe(VOICE_ACTOR)
  for (const client of [app.agent, app.voice, app.namesake]) expect(code(await client.submit(save("x", 0, "runs", at)))).toBe("forbidden")
  for (const client of [app.agent, app.namesake, app.person]) expect(code(await client.submit(suggest("x", "runs", at)))).toBe("forbidden")

  // A name in the payload is not read as one.
  for (const name of ["actor", "plugin", "session", "door", "by"]) {
    expect(code(await app.agent.submit(send("x", "suggest", { blocks: "runs", [name]: "voice" }, at)))).toBe("invalid_payload")
    expect(code(await app.voice.submit(send("x", "layout", { blocks: "runs", version: 0, [name]: "person-1" }, at)))).toBe("invalid_payload")
  }
  // No other session can take the name, whatever plugin its credential claims.
  expect(() => app.clients.frame({ ...AGENT, actor: VOICE.actor }, "grant-1")).toThrow("invalid_input")
  for (const session of [AGENT.session, PERSON.session, "unknown"]) {
    const client = app.clients.frame({ ...VOICE, session }, "grant-1")
    expect(code(await client.submit(suggest("x", "runs", at)))).toBe("unauthenticated")
  }
  expect(app.store.cursor()).toEqual(before)
  expect(layouts(app)).toEqual([])
  expect(app.faults).toEqual([])

  // None of the refusals used up the name of the request.
  expect(code(await app.voice.submit(suggest("x", "runs", at)))).toBe("accepted")
})

test("malformed input records nothing", async () => {
  const app = await open()
  const at = await begin(app)
  const before = [app.store.cursor(), app.clients.tasks()]
  const refusals: Array<[client: "person" | "voice", frame: SubmitFrame, code: string]> = []
  for (const blocks of BAD_BLOCKS) {
    refusals.push(["person", save("x", 0, blocks, at), "invalid_payload"], ["voice", suggest("x", blocks, at), "invalid_payload"])
  }
  const payloads: Json[] = [
    null, [], "runs", 1, {}, { version: 0 }, { blocks: "runs" }, { version: "0", blocks: "runs" }, { version: null, blocks: "runs" },
    { version: -1, blocks: "runs" }, { version: -0, blocks: "runs" }, { version: 0.5, blocks: "runs" },
    { version: 2 ** 53, blocks: "runs" }, { version: 0, blocks: null }, { version: 0, blocks: ["runs"] },
    { version: 0, blocks: "runs", previous: "" }, { version: 0, blocks: "runs", revision: 1 }, { version: 0, blocks: "runs", t: "layout" }
  ]
  for (const payload of payloads) refusals.push(["person", send("x", "layout", payload, at), "invalid_payload"])
  const offers: Json[] = [null, [], "runs", {}, { blocks: "" }, { blocks: null }, { blocks: "runs", version: 0 }]
  for (const payload of offers) refusals.push(["voice", send("x", "suggest", payload, at), "invalid_payload"])
  const subjects: Array<[expect: Subject | undefined, code: string]> = [
    [undefined, "invalid_payload"], [{ task: "", revision: 1 }, "invalid_payload"], [{ ...at, revision: 0 }, "invalid_payload"],
    [{ ...at, revision: 1.5 }, "invalid_payload"], [{ ...at, revision: 2 }, "stale_subject"], [{ task: "missing", revision: 1 }, "not_found"]
  ]
  for (const [subject, refusal] of subjects) {
    refusals.push(["person", send("x", "layout", { version: 0, blocks: "runs" }, subject), refusal])
    refusals.push(["voice", send("x", "suggest", { blocks: "runs" }, subject), refusal])
  }
  refusals.push(["person", save("x", 1, "runs", at), "stale_subject"])
  for (const name of ["layouts", "view", "suggestion"]) refusals.push(["person", send("x", name, { blocks: "runs" }, at), "unknown_tag"])

  for (const [client, frame, refusal] of refusals) {
    expect([client, frame, code(await app[client].submit(frame))]).toEqual([client, frame, refusal])
  }
  expect([app.store.cursor(), app.clients.tasks()]).toEqual(before)
  expect(app.faults).toEqual([])
})

test("two that arrive together never overwrite each other", async () => {
  const app = await open()
  const at = await begin(app)
  const before = work(app)
  const windows = await Promise.all([app.person.submit(save("r1", 0, "proofs", at)), app.other.submit(save("r1", 0, "runs", at))])
  expect(windows.map(code).sort()).toEqual(["accepted", "stale_subject"])
  const winner = code(windows[0]!) === "accepted" ? "proofs" : "runs"
  expect(layouts(app)).toEqual([rowFor(at.task, 1, winner, "")])

  const voices = await Promise.all([app.voice.submit(suggest("s1", "changes", at)), app.voice.submit(suggest("s2", "activity", at))])
  expect(voices.map(code).sort()).toEqual(["accepted", "busy"])
  const suggested = code(voices[0]!) === "accepted" ? "changes" : "activity"
  expect(layouts(app)).toEqual([rowFor(at.task, 2, winner, "", suggested)])
  expect(code(await app.person.submit(save("r2", 2, winner, at)))).toBe("accepted")

  for (const order of ["save", "suggestion"]) {
    const [{ rev, row } = rowFor(at.task, 0, "", null)] = layouts(app)
    const blocks = order === "save" ? "branch" : "request"
    const sent = {
      save: () => app.person.submit(save(`${order}-p`, rev, blocks, at)),
      suggestion: () => app.voice.submit(suggest(`${order}-s`, "evidence", at))
    }
    const early = order === "save" ? sent.save() : sent.suggestion()
    const late = order === "save" ? sent.suggestion() : sent.save()
    const [saved, offered] = order === "save" ? [await early, await late] : [await late, await early]
    // The suggestion always lands. The save lands only if it came first, and then the suggestion is still there.
    expect(code(offered)).toBe("accepted")
    expect(["accepted", "stale_subject"]).toContain(code(saved))
    expect(layouts(app)).toEqual([code(saved) === "accepted"
      ? rowFor(at.task, rev + 2, blocks, row.blocks, "evidence")
      : rowFor(at.task, rev + 1, row.blocks, row.previous, "evidence")])
    const [{ rev: latest, row: shown } = rowFor(at.task, 0, "", null)] = layouts(app)
    expect(code(await app.person.submit(save(`${order}-dismiss`, latest, shown.blocks, at)))).toBe("accepted")
  }
  expect(work(app)).toEqual(before)
})

test("a workspace from before views opens unchanged, and one that was damaged still shows its tasks", async () => {
  const base = scratch()
  const old = await open(base)
  const at = await begin(old)
  const dump = ({ db }: StateStore): unknown[] => [
    ...["sqlite_schema", "studio_row", "studio_request", "studio_reply", "studio_launch", "studio_outbox"]
      .map((table) => db.query(`SELECT * FROM ${table}`).all()),
    db.query("PRAGMA user_version").values()
  ]
  const [before, tasks] = [dump(old.store), work(old)]
  old.store.close()

  const app = await open(base)
  expect([work(app), layouts(app)]).toEqual([tasks, []])
  expect(dump(app.store)).toEqual(before)

  // The write of the view fails, so neither the view nor the request is recorded.
  app.store.db.run(`CREATE TEMP TRIGGER broken BEFORE INSERT ON studio_row WHEN NEW.collection = 'layouts'
    BEGIN SELECT RAISE(ABORT, 'injected'); END`)
  expect(code(await app.person.submit(save("r1", 0, "runs", at)))).toBe("unavailable")
  expect(app.faults).toEqual(["task/layout store_failed"])
  expect(dump(app.store)).toEqual(before)
  app.store.db.run("DROP TRIGGER broken")
  expect(code(await app.person.submit(save("r1", 0, "runs", at)))).toBe("accepted")
  // An older host reads the same tasks from the file and never looks at the other collection.
  expect(work(app)).toEqual(tasks)
  expect(app.store.changes(null).changes.map(({ table }) => table).sort()).toEqual(["layouts", "task"])

  // A later version may know more blocks than this one.
  const newer = JSON.stringify({ id: at.task, rev: 1, blocks: "notes", previous: null, suggestion: null })
  app.store.db.run("UPDATE studio_row SET body = ? WHERE collection = 'layouts'", [newer])
  app.store.close()
  const again = await open(base)
  expect([work(again), layouts(again)]).toEqual([tasks, []])
  expect(code(await again.person.submit(save("r2", 0, "changes", at)))).toBe("unavailable")
  expect(again.faults).toEqual(["layouts store_failed", "task/layout store_failed"])
  expect(again.store.db.query("SELECT body FROM studio_row WHERE collection = 'layouts'").values()).toEqual([[newer]])
})

// Beside real work

const COMMIT = "89abcdef0123456789abcdef0123456789abcdef"
const hex = (digit: string): string => digit.repeat(64)
const CANDIDATE: Candidate = { digest: hex("b"), tree: COMMIT, diff: hex("c"), files: hex("d") }
const ROWS: Row[] = [
  {
    table: "repo", id: "orchard", rev: 1,
    row: { id: "orchard", name: "Orchard", base: BASE, branch: "main", excluded: 0, where: "This Mac", ready: true, reason: null }
  },
  {
    table: "route", id: "opus", rev: 1,
    row: {
      id: "opus", name: "opus", provider: "fixture", model: "opus", effort: "high", account: "Work", payer: "Plan",
      destination: "Fixture", role: "build", ready: true, reason: null
    }
  }
]

async function openDesk(base: string, enact: WorkspaceEnact) {
  const store = openStore(base)
  const faults: string[] = []
  const workspace = await openWorkspace({
    store, directory: join(base, "state"), credentials: credentials(), person: PERSON, rows: ROWS, enact, readBlob: () => null,
    resolve: ({ base: commit, repo, route }) => ({
      repo, base: commit, route: { id: route, provider: "fixture" }, requirements: [{ kind: "check", id: "unit", spec: hex("a") }]
    }),
    onFault: (where, fault) => faults.push(`${where} ${fault}`)
  })
  cleanups.push(() => workspace.close())
  workspace.start()
  return { ...workspace, faults, store }
}
/** The same frame from the person's own window. */
const fromWindow = ({ t: _t, ...frame }: SubmitFrame): SubmitCommand => ({ ...frame, via: "web", client: "window" })

test("a view joins the projection as its own row and leaves a working model alone", async () => {
  const base = scratch()
  const begun = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const flows: string[] = []
  let isAborted = false
  const app = await openDesk(base, async (asked, signal, _accept, channel) => {
    const { run, task } = asked
    flows.push(asked.flow)
    if (asked.flow === "attempt") {
      // It resolves after every listener has heard of it, so nothing of this attempt is counted below.
      await channel?.acknowledge()
      begun.resolve()
      await gate.promise
      isAborted = signal.aborted
      return { t: "candidate", task, revision: asked.revision, run, candidate: CANDIDATE }
    }
    if (asked.flow === "apply") throw new Error("nothing is applied here")
    return { t: "proved", task, run, candidate: asked.candidate, verdict: "passed", log: hex("e") }
  })
  const row = (table: string): Row | undefined => app.service.view().rows.find((item) => item.table === table)
  const started = await app.service.submit(fromWindow(send("start", "start", {
    text: REQUEST, repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH
  })))
  if (!started.ok) throw new Error(started.code)
  await begun.promise
  expect(row("task")?.row).toMatchObject({ phase: "working" })

  const at = { task: started.run, revision: 1 }
  const before = app.service.view()
  let commits = 0
  app.onCommit(() => void (commits += 1))
  const saved = await app.service.submit(fromWindow(save("p1", 0, "evidence,activity", at)))
  expect(saved).toEqual({ ok: true, run: at.task, seq: app.store.cursor().seq })
  const after = app.service.view()
  expect([after.epoch, after.cursor === before.cursor]).toEqual([before.epoch, false])
  // The same objects, so the server sends nothing but the new row.
  for (const [index, item] of before.rows.entries()) expect(after.rows[index]).toBe(item)
  expect(after.rows.slice(before.rows.length)).toEqual([rowFor(at.task, 1, "evidence,activity", "")])

  const voice = app.frame(VOICE, "grant-1")
  expect(await voice.submit(suggest("s1", "changes,runs", at))).toEqual({ t: "accepted", req: "s1", run: at.task, seq: app.store.cursor().seq })
  expect(commits).toBe(2)
  const held = row("layouts")
  expect(held).toEqual(rowFor(at.task, 2, "evidence,activity", "", "changes,runs"))

  // This is all that an agent or ChatGPT can read, although the view has the id of a task that is in reach.
  const reach = scopedTasks(() => app.service.view(), { repo: "orchard", base: BASE, route: "opus" })()
  expect(reach.map(({ id }) => id)).toEqual([at.task])
  for (const words of ["evidence,activity", "changes,runs", "suggestion"]) expect(JSON.stringify(reach)).not.toContain(words)
  expect(flows).toEqual(["attempt"])

  gate.resolve()
  await app.idle()
  expect(isAborted).toBe(false)
  expect(flows).toEqual(["attempt", "check"])
  expect(row("task")?.row).toMatchObject({ phase: "review", revision: 1 })
  // Later work does not touch the view either.
  expect(row("layouts")).toBe(held!)
  expect(app.faults).toEqual([])
  const last = app.service.view()
  expect(await app.close()).toBe(true)
  app.store.close()

  const again = await openDesk(base, () => Promise.reject(new Error("nothing is left to do")))
  await again.idle()
  expect(again.service.view()).toEqual(last)
  expect(await again.service.submit(fromWindow(save("p1", 0, "evidence,activity", at)))).toEqual(saved)
  expect(again.service.view()).toEqual(last)
})

test("a view reaches both clients while a model works and survives a host that is killed", async () => {
  const { base, home, project, prompts, remove } = makePlace()
  cleanups.push(remove)
  const early = await launch(home, project, "held")
  cleanups.push(early.kill)
  const page = await Peer.web(early.url, early.tokens.web)
  const app = await Peer.native(early.socket, early.tokens.native)
  const peers = [page, app]
  for (const peer of peers) {
    expect(peer.welcome?.t === "welcome" ? peer.welcome.capabilities : []).toContainEqual({ id: LAYOUT_CAPABILITY, state: "proven" })
  }
  await page.until(() => page.row("route", "builder")?.ready === true && page.row("repo", "orchard")?.ready === true)
  const id = await page.start("append src/slug.ts export const limit = 40", base)
  await page.until(() => prompts().length === 1)
  for (const peer of peers) await peer.until(() => peer.row("task", id) !== undefined)
  expect(peers.map(({ rows }) => rows.has(`layouts/${id}`))).toEqual([false, false])
  const tasks = peers.map(({ rows }) => rows.get(`task/${id}`))

  const at = { task: id, revision: 1 }
  const first = { t: "submit", req: "view-1", tag: "task.layout", payload: { version: 0, blocks: "evidence,activity" }, expect: at }
  const saved = await page.ask(first)
  expect(saved).toMatchObject({ t: "accepted", run: id })
  const expected = rowFor(id, 1, "evidence,activity", "")
  for (const [index, peer] of peers.entries()) {
    await peer.until(() => peer.row("layouts", id) !== undefined)
    expect(peer.rows.get(`layouts/${id}`)).toEqual(expected)
    // The very row from before, so the task was not even sent again.
    expect(peer.rows.get(`task/${id}`)).toBe(tasks[index]!)
  }
  expect(await app.ask({ ...first, req: "view-2", payload: { version: 0, blocks: "runs" } })).toMatchObject({ t: "refused", code: "stale_subject" })
  expect(await app.ask({ ...first, req: "view-3", tag: "task.suggest", payload: { blocks: "runs" } })).toMatchObject({ t: "refused", code: "forbidden" })
  await early.kill()

  const next = await launch(home, project, 0)
  cleanups.push(next.kill)
  const back = await Peer.web(next.url, next.tokens.web)
  expect(back.rows.get(`layouts/${id}`)).toEqual(expected)
  // The reply may have been lost with the host.
  expect(await back.ask(first)).toEqual(saved)
  await back.until(() => back.task(id).phase === "failed")
  expect(back.rows.get(`layouts/${id}`)).toEqual(expected)
  expect(await back.ask({ ...first, req: "view-4", payload: { version: 1, blocks: "" } })).toMatchObject({ t: "accepted", run: id })
  await back.until(() => back.rows.get(`layouts/${id}`)?.rev === 2)
  expect(back.rows.get(`layouts/${id}`)).toEqual(rowFor(id, 2, "", "evidence,activity"))
  expect(prompts()).toEqual(["builder"])

  const log = readFileSync(join(home, "logs/host.jsonl"), "utf8")
  expect(log).toContain("command.task.layout")
  expect(log).not.toContain("evidence,activity")
})
