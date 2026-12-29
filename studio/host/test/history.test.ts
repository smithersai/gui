import { Principal } from "@smthrs/app-core"
import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { PERMISSIONS } from "../src/attachment.ts"
import { AUTO_BRANCH, type Catalog, openCatalog, type Reply } from "../src/catalog.ts"
import { LIMITS } from "../src/domain.ts"
import { HISTORY_CAPABILITY, HISTORY_QUERY, KEPT_REQUESTS, openHistory } from "../src/history.ts"
import type { ReadRequest, StudioReader } from "../src/server.ts"
import { StateStore, workspaceFile } from "../src/store.ts"
import { encodeHost, type HostFrame, type Json, type JsonObject } from "../src/wire.ts"
import { type Host, launch as startHost, makePlace } from "./support/hosts.ts"
import { build, judge, makeProject, makeSettings, Peer, type Scripted, scripted } from "./support/scripted.ts"

setDefaultTimeout(90_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const wanted = (task: Json, revision: Json, limit = 1): ReadRequest => ({ query: HISTORY_QUERY, args: { task, revision }, limit })
const rowsOf = (task: string, revision: number, text: string) =>
  [{ table: "request", id: task, rev: revision, row: { revision, text } }]
const kept = (task: string, revision: number, text: string): HostFrame =>
  ({ t: "rows", req: expect.any(String), rows: rowsOf(task, revision, text) })
const gap: HostFrame = { t: "rows", req: expect.any(String), rows: [] }
const refused = (code: string): HostFrame => ({ t: "refused", req: expect.any(String), code, detail: expect.any(String) })

const read = (peer: Peer, request: ReadRequest): Promise<HostFrame> => peer.ask({ t: "read", ...request })
const requestAt = (peer: Peer, task: string, revision: number): Promise<HostFrame> => read(peer, wanted(task, revision))
const isReady = (peer: Peer): Promise<void> =>
  peer.until(() => peer.row("route", "builder")?.ready === true && peer.row("repo", "orchard")?.ready === true)
/** Waits until nothing of this revision runs any more, however it ended. */
const isDone = (peer: Peer, id: string, revision: number): Promise<void> => peer.until(() => {
  const task = peer.task(id)
  return task.revision === revision && task.runs.length === 0
})
const revision = (task: string, from: number, text: string) =>
  ({ t: "submit", tag: "task.revise", payload: { text, route: "builder" }, expect: { task, revision: from } }) as const
async function revise(peer: Peer, task: string, from: number, text: string): Promise<void> {
  expect((await peer.ask(revision(task, from, text))).t).toBe("accepted")
}

/** Opens the database of the only workspace in this home. No host may be running. */
function inJournal(home: string, use: (db: Database) => void): void {
  const [id = ""] = readdirSync(join(home, "workspaces"))
  const db = new Database(join(home, "workspaces", id, "state", workspaceFile(id)), { readwrite: true, strict: true })
  try {
    use(db)
  } finally {
    db.close()
  }
}
const stored = (db: Database, task: string): number[] =>
  db.query<{ revision: number }, [string]>("SELECT revision FROM studio_history WHERE task = ? ORDER BY revision")
    .all(task).map(({ revision: found }) => found)

// Whole hosts in their own processes

async function launch(...words: Parameters<typeof startHost>): Promise<Host> {
  const host = await startHost(...words)
  cleanups.push(host.kill)
  return host
}
function place() {
  const made = makePlace()
  cleanups.push(made.remove)
  return made
}

test("every request survives SIGKILL exactly, and both apps read it back", async () => {
  const { base, home, project, prompts } = place()
  const one = "append src/slug.ts export const first = 1\nKeep \"quotes\", \\slashes\\ and a tab\there."
  const two = "append src/slug.ts export const second = 2\nlines\r\n<script>alert('literal')</script> caf\u00e9 \u{1f333}"
  const three = "append src/slug.ts export const third = 3"

  const first = await launch(home, project, 0)
  const app = await Peer.native(first.socket, first.tokens.native)
  await isReady(app)
  const id = await app.start(one, base)
  await isDone(app, id, 1)
  await revise(app, id, 1, two)
  await isDone(app, id, 2)
  expect(await requestAt(app, id, 1)).toEqual(kept(id, 1, one))
  await first.kill()

  // This one dies while the model still works on the third request.
  const second = await launch(home, project, "held")
  const back = await Peer.native(second.socket, second.tokens.native)
  await isReady(back)
  await revise(back, id, 2, three)
  await back.until(() => prompts().filter((route) => route === "builder").length === 3)
  await second.kill()

  const third = await launch(home, project, 0)
  const peers = [
    await Peer.native(third.socket, third.tokens.native, "native-3"), await Peer.web(third.url, third.tokens.web)
  ]
  for (const peer of peers) {
    expect(peer.welcome).toMatchObject({
      proto: 1, door: "person", capabilities: expect.arrayContaining([{ id: "task.history", state: "proven" }])
    })
    for (const [at, text] of [one, two, three].entries()) expect(await requestAt(peer, id, at + 1)).toEqual(kept(id, at + 1, text))
    expect(await requestAt(peer, id, 4)).toEqual(refused("not_found"))
    expect(peer.task(id)).toMatchObject({ revision: 3, text: three })
  }
  await third.kill()

  inJournal(home, (db) => {
    expect(stored(db, id)).toEqual([1, 2, 3])
    expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]])
  })
  const log = readFileSync(join(home, "logs/host.jsonl"), "utf8")
  for (const words of ["append", "quotes", "literal", "third", "task.request"]) expect(log).not.toContain(words)
})

test("a host that dies around a revise keeps its request exactly when it keeps the revision", async () => {
  const one = "append src/slug.ts export const first = 1"
  const two = "append src/slug.ts export const second = 2"
  await Promise.all([0, 2, 6, 20].map(async (delay) => {
    const { base, home, project } = place()
    const first = await launch(home, project, 0)
    const app = await Peer.native(first.socket, first.tokens.native)
    await isReady(app)
    const id = await app.start(one, base)
    await isDone(app, id, 1)
    app.send({ req: "the-revise", ...revision(id, 1, two) })
    if (delay > 0) await Bun.sleep(delay)
    await first.kill()

    const second = await launch(home, project, 0)
    const back = await Peer.native(second.socket, second.tokens.native)
    const { revision: current, text } = back.task(id)
    expect([[1, one], [2, two]]).toContainEqual([current, text])
    expect(await requestAt(back, id, 1)).toEqual(kept(id, 1, one))
    expect(await requestAt(back, id, current)).toEqual(kept(id, current, text))
    expect(await requestAt(back, id, current + 1)).toEqual(refused("not_found"))
  }))
})

// A whole host in this process, where a test can see its prompts

const EARLIER = "EARLIER-WORDS-5c1e"
const PAGE = new Map([["/index.html", "<!doctype html>"]])

function desk() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const models = new Map<string, Scripted>()
  const open = async (changes: Record<string, unknown> = {}): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: makeSettings(project, changes), assets: PAGE,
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
  const enter = (studio: Studio, name?: string): Promise<Peer> => Peer.native(studio.socket, studio.tokens.native, name)
  const log = (): string => readFileSync(join(home, "logs/host.jsonl"), "utf8")
  return { base, home, open, enter, log, prompts: (id: string): string[] => models.get(id)?.prompts ?? [] }
}

/** A task whose first request holds words that its second one no longer has. */
async function corrected(f: ReturnType<typeof desk>, studio: Studio) {
  const one = `append src/slug.ts export const first = 1\nThen remember ${EARLIER}.`
  const two = "append src/slug.ts export const second = 2"
  const peer = await f.enter(studio)
  const id = await peer.start(one, f.base)
  await isDone(peer, id, 1)
  await revise(peer, id, 1, two)
  await isDone(peer, id, 2)
  await studio.idle()
  return { id, one, two, peer }
}

test("an earlier request reaches the person who asks and no view, prompt, log or agent", async () => {
  const f = desk()
  const agents = [{ id: "helper", name: "Helper", repository: "orchard", model: "builder", may: [...PERMISSIONS] }]
  const studio = await f.open({ agents })
  const { id, one, peer, two } = await corrected(f, studio)
  expect(await requestAt(peer, id, 1)).toEqual(kept(id, 1, one))

  const fresh = await f.enter(studio, "native-2")
  for (const view of [peer, fresh]) {
    expect([...new Set([...view.rows.values()].map(({ table }) => table))].sort()).toEqual(["repo", "route", "task"])
    expect(JSON.stringify([...view.rows.values()])).not.toContain(EARLIER)
  }

  // The first prompt proves that the words would show in a prompt if they were there.
  const [before = "", ...after] = f.prompts("builder")
  expect(before).toContain(EARLIER)
  expect(after).toHaveLength(1)
  expect([...after, ...f.prompts("second").slice(1)].join("\n")).not.toContain(EARLIER)

  // An agent with every permission there is, on its real socket.
  const socket = connect(studio.agents.get("helper") ?? "")
  cleanups.push(() => socket.destroy())
  let heard = ""
  socket.on("data", (chunk: Buffer) => {
    heard += chunk.toString()
  })
  const say = async (message: object): Promise<string> => {
    const from = heard.length
    socket.write(`${JSON.stringify(message)}\n`)
    await peer.until(() => heard.indexOf("\n", from) !== -1)
    return heard.slice(from)
  }
  const call = (name: string, args: object): Promise<string> =>
    say({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } })
  await say({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  })
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
  const { result } = JSON.parse(await say({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }))
  expect(result.tools.map(({ name }: { name: string }) => name).sort())
    .toEqual(["status", "wait", ...PERMISSIONS].map((name) => `task__${name}`).sort())
  // Naming the first revision still returns only the current text.
  expect(await call("task__text", { task: `${id}@1` })).toContain(two)
  await call("task__status", { task: `${id}@1` })
  for (const name of ["task__request", "task__history", HISTORY_QUERY]) {
    expect(await call(name, { task: id, revision: 1 })).toContain("Unknown tool")
  }
  expect(await say({ t: "read", req: "r1", ...wanted(id, 1) })).toContain("Invalid request")
  expect(heard).not.toContain(EARLIER)

  for (const words of [EARLIER, "append", "remember", HISTORY_QUERY]) expect(f.log()).not.toContain(words)
})

test("a real host refuses every malformed read with a fixed code and keeps answering", async () => {
  const f = desk()
  const studio = await f.open()
  const { id, one, peer } = await corrected(f, studio)
  const args = { task: id, revision: 1 }
  const shapes: Json[] = [
    null, true, 1, "x", [], [args], {}, { task: id }, { revision: 1 }, { ...args, limit: 1 }, { ...args, actor: "you" },
    { task: id, version: 1 }
  ]
  const revisions: Json[] = [0, -1, "1", "", null, true, [], [1], {}]
  const tasks: Json[] = [
    "", " ", 1, null, [id], {}, "../x", "a b", `${id}\n`, `${id}'`, "' OR 1=1 --", "%", "\u00e9", "constructor", "x".repeat(129)
  ]
  const cases: Array<[code: string, requests: ReadRequest[]]> = [
    ["invalid_payload", [
      ...shapes.map((shape) => ({ query: HISTORY_QUERY, args: shape, limit: 1 })),
      ...revisions.map((value) => wanted(id, value)), ...tasks.map((value) => wanted(value, 1)),
      wanted(id, 1, 2), wanted(id, 1, 500), wanted("missing", 1, 2)
    ]],
    ["not_found", [
      wanted("missing", 1), wanted("x".repeat(128), 1), wanted("orchard", 1), wanted(id, 3), wanted(id, Number.MAX_SAFE_INTEGER)
    ]],
    ["unknown_tag", ["task.requests", "task.history", "request", "task"].map((query) => ({ query, args, limit: 1 }))]
  ]
  for (const [code, requests] of cases) {
    for (const request of requests) {
      const reply = await read(peer, request)
      expect([request, reply]).toEqual([request, refused(code)])
      expect(JSON.stringify(reply)).not.toContain(EARLIER)
    }
  }
  expect(await requestAt(peer, id, 1)).toEqual(kept(id, 1, one))
  // The source queries still work through the same reader.
  expect(await read(peer, { query: "repo.files", args: { repo: "orchard", base: f.base, filter: "slug" }, limit: 100 }))
    .toMatchObject({ t: "rows", rows: [{ row: { path: "src/slug.ts" } }] })
  // Every refusal above is expected, so the log holds no fault of a read.
  expect(f.log()).not.toContain("server/read")
})

test("another permission sees no request of this one, and an upgrade keeps what is left", async () => {
  const f = desk()
  const studio = await f.open()
  const { id, one, two } = await corrected(f, studio)
  await studio.close()

  // An older version had no history. The text of the first revision is already gone there.
  inJournal(f.home, (db) => {
    db.run("DROP TRIGGER studio_history_keep")
    db.run("DROP TABLE studio_history")
    expect(db.query("SELECT name FROM sqlite_schema WHERE name GLOB 'studio_history*'").all()).toEqual([])
  })
  const upgraded = await f.open()
  const peer = await f.enter(upgraded)
  await isReady(peer)
  expect(await requestAt(peer, id, 1)).toEqual(gap)
  expect(await requestAt(peer, id, 2)).toEqual(kept(id, 2, two))
  await revise(peer, id, 2, one)
  expect(await requestAt(peer, id, 3)).toEqual(kept(id, 3, one))
  await isDone(peer, id, 3)
  await upgraded.close()

  // Without its check this is another permission, so it opens another workspace.
  const other = await f.open({ checks: [] })
  const stranger = await f.enter(other)
  expect(stranger.tasks()).toEqual([])
  for (const at of [1, 2, 3]) expect(await requestAt(stranger, id, at)).toEqual(refused("not_found"))
  await other.close()

  const again = await f.enter(await f.open())
  expect(await requestAt(again, id, 1)).toEqual(gap)
  expect(await requestAt(again, id, 3)).toEqual(kept(id, 3, one))
})

// The real commands on a real file, without any work

function shelf() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-history-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return (): StateStore => {
    const store = StateStore.open({ directory: join(root, "state"), outside: [], workspace: "orchard", owner: "owner" })
    cleanups.push(() => store.close())
    return store
  }
}

const SESSION = "person-secret"
const catalogOf = (store: StateStore): Promise<Catalog> => openCatalog({
  store,
  person: { session: SESSION, actor: "person-1" },
  credentials: Principal.make({
    verify: Principal.sessions(
      { [SESSION]: { kind: "gui", door: "person", subject: "owner", session: "window", capabilities: [] } }, {})
  }),
  resolve: ({ base, repo, route }) => ({ repo, base, route: { id: route, provider: "anthropic" }, requirements: [] })
})

const send = (catalog: Catalog, name: string, payload: JsonObject, seen?: { task: string; revision: number }, req: string = randomUUID()):
  Promise<Reply> => catalog.clients.person("window").submit({
    t: "submit", req, tag: `task.${name}`, payload, ...(seen === undefined ? {} : { expect: seen })
  })
async function begin(catalog: Catalog, text: string): Promise<string> {
  const reply = await send(catalog, "start", { text, repo: "orchard", base: "0".repeat(40), route: "opus", branch: AUTO_BRANCH })
  if (reply.t !== "accepted") throw new Error(reply.code)
  return reply.run
}
/** Ends all running work first, because a task takes only so many unfinished runs. */
async function correct(catalog: Catalog, task: string, from: number, text: string): Promise<void> {
  for (const run of catalog.workers.runs()) {
    const ended = await catalog.workers.fromHost(`${run.id}:end`, {
      t: "settled", task: run.task, run: run.id, outcome: "ended", code: "worker_failed"
    })
    expect(ended.ok).toBe(true)
  }
  expect(await send(catalog, "revise", { text, route: "opus" }, { task, revision: from })).toMatchObject({ t: "accepted" })
}

const never = new AbortController().signal
/** The rows of an answer, or the code of a failure. */
const answer = (reader: StudioReader, request: ReadRequest): Promise<unknown> =>
  reader.read(request, never).then((page) => page?.rows, (error: { code?: unknown }) => error.code)

test("a task keeps its last requests, says which are gone and never mixes two tasks", async () => {
  const open = shelf()
  const store = open()
  const history = openHistory(store.db)
  const catalog = await catalogOf(store)
  const textOf = (at: number): string => `Request number ${at}`
  const quiet = await begin(catalog, "Another task")
  const id = await begin(catalog, textOf(1))
  const last = KEPT_REQUESTS + 8
  for (let at = 2; at <= last; at++) {
    await correct(catalog, id, at - 1, textOf(at))
    // The current request counts, so the first one leaves with the first revision beyond the limit.
    if (at === KEPT_REQUESTS) expect(await answer(history, wanted(id, 1))).toEqual(rowsOf(id, 1, textOf(1)))
    if (at === KEPT_REQUESTS + 1) expect(await answer(history, wanted(id, 1))).toEqual([])
  }
  const check = async (reader: StudioReader, db: Database): Promise<void> => {
    expect(stored(db, id)).toEqual(Array.from({ length: KEPT_REQUESTS }, (_, at) => last - KEPT_REQUESTS + 1 + at))
    for (let at = 1; at <= last; at++) {
      expect(await answer(reader, wanted(id, at))).toEqual(at > last - KEPT_REQUESTS ? rowsOf(id, at, textOf(at)) : [])
    }
    expect(await answer(reader, wanted(id, last + 1))).toBe("not_found")
    expect(await answer(reader, wanted(quiet, 1))).toEqual(rowsOf(quiet, 1, "Another task"))
    expect(await answer(reader, wanted(quiet, 2))).toBe("not_found")
  }
  await check(history, store.db)
  store.close()
  const later = open()
  await check(openHistory(later.db), later.db)
})

test("a request that cannot be kept refuses the whole command, and a kept one never changes", async () => {
  const store = shelf()()
  const history = openHistory(store.db)
  const catalog = await catalogOf(store)
  const id = await begin(catalog, "First")
  const [tasks, launches] = [catalog.clients.tasks(), store.outbox()]
  const second = (): Promise<Reply> => send(catalog, "revise", { text: "Second", route: "opus" }, { task: id, revision: 1 }, "r2")

  store.db.run("CREATE TEMP TRIGGER broken BEFORE INSERT ON studio_history BEGIN SELECT RAISE(ABORT, 'injected'); END")
  expect(await second()).toMatchObject({ t: "refused", code: "unavailable" })
  expect([catalog.clients.tasks(), store.outbox()]).toEqual([tasks, launches])
  expect(await answer(history, wanted(id, 2))).toBe("not_found")
  store.db.run("DROP TRIGGER broken")
  expect(await second()).toMatchObject({ t: "accepted" })
  // The same request again is answered from the journal and records nothing.
  expect(await second()).toMatchObject({ t: "accepted" })
  expect(stored(store.db, id)).toEqual([1, 2])

  expect(() => store.db.run("UPDATE studio_history SET text = '\"changed\"'")).toThrow("never changes")
  expect(() => record(store.db, id, 2, "changed")).toThrow()
  expect(await answer(history, wanted(id, 2))).toEqual(rowsOf(id, 2, "Second"))
})

test("an upgrade takes what the journal still holds, once, and an older host goes on recording", async () => {
  const open = shelf()
  const before = open()
  const old = await catalogOf(before)
  const id = await begin(old, "First")
  const [first] = before.outbox().items
  await correct(old, id, 1, "Second")
  await correct(old, id, 2, "Third")
  // Only the first launch leaves the outbox, so the text of the second one can still be found there.
  before.acknowledge(first?.id ?? "")
  // This launch outlived more revisions than are kept.
  record(before.db, "long", 1, "Too old")
  record(before.db, "long", KEPT_REQUESTS + 1, "Current")
  before.close()

  const store = open()
  const history = openHistory(store.db)
  const check = async (reader: StudioReader): Promise<void> => {
    expect(await answer(reader, wanted(id, 1))).toEqual([])
    expect(await answer(reader, wanted(id, 2))).toEqual(rowsOf(id, 2, "Second"))
    expect(await answer(reader, wanted(id, 3))).toEqual(rowsOf(id, 3, "Third"))
    expect(await answer(reader, wanted("long", 1))).toEqual([])
    expect(await answer(reader, wanted("long", KEPT_REQUESTS + 1))).toEqual(rowsOf("long", KEPT_REQUESTS + 1, "Current"))
  }
  await check(history)
  const dump = (db: Database): unknown[] => db.query("SELECT * FROM studio_history ORDER BY task, revision").all()
  const held = dump(store.db)
  await check(openHistory(store.db))
  expect(dump(store.db)).toEqual(held)
  // An older version refuses a database with another number.
  expect(store.db.query("PRAGMA user_version").values()).toEqual([[1]])
  store.close()

  // The older version opens the same file and knows nothing about the table.
  const older = open()
  // The catalog reads every task, and this one was never a whole one.
  older.db.run("DELETE FROM studio_row WHERE name = 'long'")
  await correct(await catalogOf(older), id, 3, "Fourth")
  older.close()
  const newest = openHistory(open().db)
  expect(await answer(newest, wanted(id, 4))).toEqual(rowsOf(id, 4, "Fourth"))
  expect(await answer(newest, wanted(id, 1))).toEqual([])
})

// The reader alone, on rows that no command would write

/** Writes the two rows that matter here of what a start or a revise commits. */
function record(db: Database, task: string, at: number, text: string): void {
  db.transaction(() => {
    db.run(
      `INSERT INTO studio_row (collection, name, rev, body) VALUES ('task', ?, ?, ?)
       ON CONFLICT (collection, name) DO UPDATE SET rev = excluded.rev, body = excluded.body`,
      [task, at, JSON.stringify({ revision: at, text })])
    db.run("INSERT INTO studio_outbox (id, seq, kind, input) VALUES (?, ?, 'attempt', ?)",
      [randomUUID(), at, JSON.stringify({ task, revision: at, text })])
  })()
}

test("any text comes back exactly, up to the largest one", async () => {
  const store = shelf()()
  const history = openHistory(store.db)
  const texts = [
    "'); DROP TABLE studio_history; --", "\0start\0middle\0", "  spaces around  \n", "line\r\n\ttab\u0001\u007f",
    "\ufeffmark \u2028\u2029", "caf\u00e9 cafe\u0301 \u{1f333}\u{1f469}\u200d\u{1f680}", "\\u0000 \\n \\\" /",
    "\u0001".repeat(8_000), "\"".repeat(LIMITS.textBytes), "a".repeat(LIMITS.textBytes), "\u00e9".repeat(LIMITS.textBytes / 2)
  ]
  for (const [index, text] of texts.entries()) {
    record(store.db, "t1", index + 1, text)
    const page = await history.read(wanted("t1", index + 1), never)
    expect(page).toEqual({ rows: rowsOf("t1", index + 1, text) })
    // The whole answer fits in one frame.
    expect(encodeHost({ t: "rows", req: "r1", rows: page?.rows ?? [] })).toContain('"table":"request"')
  }
  expect(await answer(history, wanted("t1", 1))).toEqual(rowsOf("t1", 1, texts[0] ?? ""))
})

test("a damaged row, a number that is no revision and a row that is no task show nothing", async () => {
  const store = shelf()()
  const { db } = store
  const history = openHistory(db)
  const damaged = [
    "SECRET not JSON", "42", "null", "{\"text\":\"SECRET\"}", "\"   \"", "\"SECRET \\ud800\"",
    JSON.stringify("S".repeat(LIMITS.textBytes + 1))
  ]
  for (const [index, text] of damaged.entries()) {
    const task = `damaged-${index}`
    db.run("INSERT INTO studio_row (collection, name, rev, body) VALUES ('task', ?, 1, '{\"revision\":1}')", [task])
    db.run("INSERT INTO studio_history (task, revision, text) VALUES (?, 1, ?)", [task, text])
    const error: unknown = await history.read(wanted(task, 1), never).catch((reason: unknown) => reason)
    // The server logs the code and shows "unavailable". The stored text is in neither.
    expect([task, String(error)]).toEqual([task, "StoreError: store_failed (history)"])
  }

  record(db, "t1", 2, "Current")
  for (const value of [1.5, Number.NaN, Number.POSITIVE_INFINITY, -0, 2 ** 53]) {
    expect(await answer(history, wanted("t1", value))).toBe("invalid_payload")
  }
  expect(await answer(history, wanted("t1", 1))).toEqual([])

  // A decision maps to its task, and a removed task has no body. Neither is a task to read.
  db.run("INSERT INTO studio_row (collection, name, rev, body) VALUES ('decision', 'd1', 1, '\"t1\"'), ('task', 'gone', 1, NULL)")
  db.run("INSERT INTO studio_history (task, revision, text) VALUES ('d1', 1, '\"SECRET\"'), ('gone', 1, '\"SECRET\"')")
  for (const task of ["d1", "gone"]) expect(await answer(history, wanted(task, 1))).toBe("not_found")

  expect(history.capability).toBe(HISTORY_CAPABILITY)
  expect(await history.read({ query: "repo.files", args: null, limit: 1 }, never)).toBeNull()
})
