/** Receipts of queued messages, from the real commands on a real file to rows that no command would write. */
import { Principal } from "@smthrs/app-core"
import type { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AUTO_BRANCH, openCatalog, type Reply } from "../src/catalog.ts"
import type { Candidate, TaskRow } from "../src/domain.ts"
import { type Departure, openQueueReceipts } from "../src/queue-receipts.ts"
import { StateStore } from "../src/store.ts"
import type { JsonObject } from "../src/wire.ts"

setDefaultTimeout(30_000)

const cleanups: Array<() => unknown> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** One workspace on disk. Every call opens it again, and `history` is how many replies it keeps. */
function shelf(history?: number): () => StateStore {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-receipts-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return () => {
    const store = StateStore.open({ directory: join(root, "state"), outside: [], workspace: "orchard", owner: "owner", history })
    cleanups.push(() => store.close())
    return store
  }
}

const SESSION = "person-secret"
const SEALED: Candidate = { digest: "a".repeat(64), tree: "a".repeat(40), diff: "a".repeat(64), files: "a".repeat(64) }
/** Words that only a message or a request holds. */
const WORDS = "PRIVATE-WORDS"

/** The real commands without any required check, so the sealed change itself sends a waiting message. */
async function desk(store: StateStore) {
  const catalog = await openCatalog({
    store,
    person: { session: SESSION, actor: "person-1" },
    credentials: Principal.make({
      verify: Principal.sessions(
        { [SESSION]: { kind: "gui", door: "person", subject: "owner", session: "window", capabilities: [] } }, {})
    }),
    resolve: ({ base, repo, route }) => ({ repo, base, route: { id: route, provider: "fixture" }, requirements: [] })
  })
  const person = catalog.clients.person("window")
  const task = (id: string): TaskRow => {
    const found = catalog.clients.tasks().rows.find((row) => row.id === id)
    if (found === undefined) throw new Error("expected the task")
    return found.row
  }
  const waiting = (id: string): string => task(id).queued?.id ?? "none"
  const ask = (name: string, payload: JsonObject, seen?: { id: string; revision: number }, req: string = randomUUID()): Promise<Reply> =>
    person.submit({
      t: "submit", req, tag: `task.${name}`, payload,
      ...(seen === undefined ? {} : { expect: { task: seen.id, revision: seen.revision } })
    })
  const send = async (...words: Parameters<typeof ask>): Promise<{ task: string; seq: number }> => {
    const reply = await ask(...words)
    if (reply.t !== "accepted") throw new Error(`${words[0]} refused as ${reply.code}`)
    return { task: reply.run, seq: reply.seq }
  }
  const message = { text: WORDS, route: "opus" }
  return {
    ask, send, task, waiting, message,
    begin: async (): Promise<string> =>
      (await send("start", { ...message, repo: "orchard", base: "0".repeat(40), branch: AUTO_BRANCH })).task,
    /** Both return the journal position of the command and the ticket that now waits. */
    queue: async (id: string) => {
      const { seq } = await send("queue", message, task(id))
      return { seq, ticket: waiting(id) }
    },
    replace: async (id: string) => {
      const { seq } = await send("replace_queued", { ...message, ticket: waiting(id) }, task(id))
      return { seq, ticket: waiting(id) }
    },
    discard: async (id: string): Promise<number> => (await send("unqueue", { ticket: waiting(id) }, task(id))).seq,
    /** Seals a change and returns the journal position of that report. */
    finish: async (id: string): Promise<number> => {
      const { revision, runs } = task(id)
      const run = runs.find(({ withdrawn }) => !withdrawn)?.id ?? "none"
      expect(await catalog.workers.fromWorker(run, "ack", { t: "acknowledge", task: id, revision, run })).toMatchObject({ ok: true })
      const done = await catalog.workers.fromHost(`${run}:sealed`, { t: "candidate", task: id, revision, run, candidate: SEALED })
      if (!done.ok) throw new Error(done.code)
      return done.seq
    }
  }
}

/** Everything in the file that has a definition, and every receipt. */
const schema = (db: Database): unknown[] =>
  db.query("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all()
const receiptsIn = (db: Database): unknown[] => [
  db.query("SELECT * FROM studio_queue_ticket ORDER BY seq").all(),
  db.query("SELECT * FROM studio_queue_departure ORDER BY task").all()
]
const refusal = (db: Database): string => {
  try {
    openQueueReceipts(db)
    return "opened"
  } catch (error) {
    return String(error)
  }
}

// The real commands

test("each accepted message has its own ticket, and only the last departure of a task is kept", async () => {
  const store = shelf()()
  const receipts = openQueueReceipts(store.db)
  const app = await desk(store)
  const id = await app.begin()
  const other = await app.begin()
  expect(receipts.departure(id)).toBeNull()

  const one = await app.queue(id)
  expect(receipts.ticket(id, one.seq)).toBe(one.ticket)
  expect(receipts.departure(id)).toBeNull()

  const two = await app.replace(id)
  expect(two.ticket).not.toBe(one.ticket)
  expect([receipts.ticket(id, one.seq), receipts.ticket(id, two.seq)]).toEqual([one.ticket, two.ticket])
  expect(receipts.departure(id)).toEqual({ id: one.ticket, outcome: "replaced", revision: 1 })

  const removed = await app.discard(id)
  expect(receipts.ticket(id, removed)).toBeNull()
  expect(receipts.departure(id)).toEqual({ id: two.ticket, outcome: "discarded", revision: 1 })

  // A message that waits has not left, so the last departure stays.
  const seen = app.task(id)
  const request = randomUUID()
  const asked = await app.send("queue", app.message, seen, request)
  const three = app.waiting(id)
  expect(receipts.departure(id)).toEqual({ id: two.ticket, outcome: "discarded", revision: 1 })
  const sealed = await app.finish(id)
  expect(app.task(id).revision).toBe(2)
  expect(receipts.ticket(id, sealed)).toBeNull()
  expect(receipts.departure(id)).toEqual({ id: three, outcome: "advanced", revision: 1 })
  // The repeat is answered from the journal, long after the message went out.
  expect(await app.send("queue", app.message, seen, request)).toEqual(asked)
  expect(receipts.ticket(id, asked.seq)).toBe(three)

  // A held one has not left either.
  const four = await app.queue(id)
  await app.send("stop", {}, app.task(id))
  expect(app.task(id).queued).toMatchObject({ id: four.ticket, held: true })
  expect(receipts.departure(id)).toEqual({ id: three, outcome: "advanced", revision: 1 })
  await app.discard(id)
  expect(receipts.departure(id)).toEqual({ id: four.ticket, outcome: "discarded", revision: 2 })

  // Another task shares none of it, and no words were copied.
  expect([receipts.ticket(other, one.seq), receipts.departure(other)]).toEqual([null, null])
  expect(receiptsIn(store.db)).toEqual([
    [one, two, { seq: asked.seq, ticket: three }, four].map((entry) => ({ ...entry, task: id })),
    [{ task: id, ticket: four.ticket, outcome: "discarded", revision: 2 }]
  ])
  expect(JSON.stringify(receiptsIn(store.db))).not.toContain(WORDS)
})

test("a command that is rolled back leaves no receipt and keeps the ones before it", async () => {
  const store = shelf()()
  const receipts = openQueueReceipts(store.db)
  const app = await desk(store)
  const id = await app.begin()
  const one = await app.queue(id)
  await app.discard(id)
  const last = { id: one.ticket, outcome: "discarded", revision: 1 } as const
  const two = await app.queue(id)
  const before = receiptsIn(store.db)

  // The replacement fails after its own ticket was written.
  store.db.run("CREATE TEMP TRIGGER broken AFTER INSERT ON studio_queue_ticket BEGIN SELECT RAISE(ABORT, 'injected'); END")
  const swap = { ...app.message, ticket: two.ticket }
  expect(await app.ask("replace_queued", swap, app.task(id), "swap")).toMatchObject({ t: "refused", code: "unavailable" })
  store.db.run("DROP TRIGGER broken")
  expect(app.waiting(id)).toBe(two.ticket)
  expect(receiptsIn(store.db)).toEqual(before)

  // The next attempt is written after the task, so this departure was recorded and is then undone. The report counts
  // without it, and the message is held.
  store.db.run("CREATE TEMP TRIGGER broken BEFORE INSERT ON studio_outbox BEGIN SELECT RAISE(ABORT, 'injected'); END")
  await app.finish(id)
  store.db.run("DROP TRIGGER broken")
  expect(app.task(id)).toMatchObject({ revision: 1, queued: { id: two.ticket, held: true } })
  expect(receipts.departure(id)).toEqual(last)
  expect(receiptsIn(store.db)).toEqual(before)
})

test("a ticket lives exactly as long as the reply to its command, and a departure outlives both", async () => {
  const store = shelf(2)()
  const receipts = openQueueReceipts(store.db)
  const app = await desk(store)
  const id = await app.begin()
  const seen = app.task(id)
  const asked = await app.send("queue", app.message, seen, "first")
  const ticket = app.waiting(id)
  await app.discard(id)
  expect(receipts.ticket(id, asked.seq)).toBe(ticket)

  const next = await app.queue(id)
  expect(store.db.query<unknown, [number]>("SELECT seq FROM studio_reply WHERE seq = ?").all(asked.seq)).toEqual([])
  expect(await app.ask("queue", app.message, seen, "first")).toMatchObject({ t: "refused", code: "reply_expired" })
  expect(receipts.ticket(id, asked.seq)).toBeNull()
  expect(receiptsIn(store.db)[0]).toEqual([{ ...next, task: id }])
  expect(receipts.departure(id)).toEqual({ id: ticket, outcome: "discarded", revision: 1 })
})

// The installation

test("opening again changes nothing, and a host without this module goes on recording", async () => {
  const open = shelf()
  const store = open()
  const receipts = openQueueReceipts(store.db)
  const app = await desk(store)
  const id = await app.begin()
  const one = await app.queue(id)
  const two = await app.replace(id)
  const before = [schema(store.db), receiptsIn(store.db), store.cursor()]
  const again = openQueueReceipts(store.db)
  expect([schema(store.db), receiptsIn(store.db), store.cursor()]).toEqual(before)
  expect([again.ticket(id, two.seq), again.departure(id)]).toEqual([receipts.ticket(id, two.seq), receipts.departure(id)])
  store.close()

  const older = open()
  await (await desk(older)).finish(id)
  older.close()

  const last = open()
  const reopened = openQueueReceipts(last.db)
  expect(schema(last.db)).toEqual(before[0] as unknown[])
  expect([reopened.ticket(id, one.seq), reopened.ticket(id, two.seq)]).toEqual([one.ticket, two.ticket])
  expect(reopened.departure(id)).toEqual({ id: two.ticket, outcome: "advanced", revision: 1 })
})

test("a workspace from before gets no receipt for its past, and its waiting message is followed from now on", async () => {
  const store = shelf()()
  const app = await desk(store)
  const id = await app.begin()
  await app.queue(id)
  await app.discard(id)
  const old = await app.queue(id)

  const receipts = openQueueReceipts(store.db)
  expect([receipts.ticket(id, old.seq), receipts.departure(id)]).toEqual([null, null])
  await app.discard(id)
  expect(receipts.departure(id)).toEqual({ id: old.ticket, outcome: "discarded", revision: 1 })
})

test("objects that only begin with the same name are neither read nor changed", () => {
  const { db } = shelf()()
  db.run("CREATE TABLE studio_queue_note (words TEXT NOT NULL) STRICT")
  db.run("INSERT INTO studio_queue_note VALUES ('kept')")
  db.run("CREATE INDEX studio_queue_note_words ON studio_queue_note (words)")
  db.run("CREATE VIEW studio_queue_view AS SELECT words FROM studio_queue_note")
  db.run("CREATE TRIGGER studio_queue_note_fixed BEFORE DELETE ON studio_queue_note BEGIN SELECT RAISE(ABORT, 'fixed'); END")
  const before = schema(db)
  openQueueReceipts(db)
  const installed = schema(db)
  for (const object of before) expect(installed).toContainEqual(object)
  expect(installed).toHaveLength(before.length + 5)

  // One from a later version is no reason to refuse either.
  db.run("CREATE TABLE studio_queue_ticket_next (seq INTEGER PRIMARY KEY) STRICT")
  const after = schema(db)
  expect(refusal(db)).toBe("opened")
  expect(schema(db)).toEqual(after)
  expect(db.query("SELECT words FROM studio_queue_view").values()).toEqual([["kept"]])
  expect(db.query("PRAGMA user_version").values()).toEqual([[1]])
})

const UNSUPPORTED = "StoreError: schema_unsupported (queue receipts)"

test("a trigger that was lost while the task went on refuses to open, and nothing is repaired or dropped", async () => {
  for (const trigger of ["studio_queue_accept", "studio_queue_expire", "studio_queue_depart"]) {
    const open = shelf()
    const store = open()
    openQueueReceipts(store.db)
    const app = await desk(store)
    const id = await app.begin()
    await app.queue(id)
    await app.replace(id)
    store.db.run(`DROP TRIGGER ${trigger}`)
    // Without the last trigger, the replaced message would still read as the latest departure.
    await app.discard(id)
    const before = [schema(store.db), receiptsIn(store.db), store.changes(null)]
    expect([trigger, refusal(store.db)]).toEqual([trigger, UNSUPPORTED])
    expect(store.db.inTransaction).toBe(false)
    store.close()

    const later = open()
    expect([trigger, refusal(later.db)]).toEqual([trigger, UNSUPPORTED])
    expect([schema(later.db), receiptsIn(later.db), later.changes(null)]).toEqual(before)
  }
})

test("any other form of its own names refuses to open and stays as it is", () => {
  const installed = [
    "DROP TABLE studio_queue_ticket",
    "DROP TABLE studio_queue_departure",
    "ALTER TABLE studio_queue_departure ADD COLUMN extra TEXT",
    `DROP TRIGGER studio_queue_expire;
     CREATE TRIGGER studio_queue_expire AFTER DELETE ON studio_reply BEGIN SELECT 1; END`
  ]
  const foreign = [
    "CREATE TABLE studio_queue_ticket (words TEXT); INSERT INTO studio_queue_ticket VALUES ('kept')",
    "CREATE TABLE Studio_Queue_Departure (words TEXT)",
    "CREATE VIEW studio_queue_accept AS SELECT 1 AS one"
  ]
  for (const [isInstalled, changes] of [[true, installed], [false, foreign]] as const) {
    for (const change of changes) {
      const { db } = shelf()()
      if (isInstalled) {
        openQueueReceipts(db)
        // Some of these cases take one of the two tables away, and what is in the other one has to stay.
        db.run("INSERT INTO studio_queue_ticket VALUES (1, 't1', 'm1')")
        db.run("INSERT INTO studio_queue_departure VALUES ('t1', 'm1', 'discarded', 1)")
      }
      db.transaction(() => {
        db.run(change)
      })()
      const state = () => [schema(db), ...["studio_queue_ticket", "studio_queue_departure"].map((table) => {
        const found = db.query<unknown, [string]>("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)
        return found === null ? null : db.query(`SELECT * FROM ${table}`).all()
      })]
      const before = state()
      expect([change, refusal(db)]).toEqual([change, UNSUPPORTED])
      expect(state()).toEqual(before)
    }
  }
})

// Rows that no command would write

/** Writes what a command commits, the reply first and then the row of the task with its position. */
function commit(db: Database, task: string, nodeId: string, body: object): number {
  return db.transaction((): number => {
    const seq = (db.query<{ last: number | null }, []>("SELECT max(seq) AS last FROM studio_reply").get()?.last ?? 0) + 1
    db.run("INSERT INTO studio_reply (seq, receipt, output) VALUES (?, ?, '{}')", [seq, JSON.stringify({ nodeId })])
    db.run(
      `INSERT INTO studio_row (collection, name, rev, body) VALUES ('task', ?, ?, ?)
       ON CONFLICT (collection, name) DO UPDATE SET rev = excluded.rev, body = excluded.body`,
      [task, seq, JSON.stringify(body)])
    return seq
  })()
}

test("a receipt needs a command and a change that fit together", () => {
  const { db } = shelf()()
  const receipts = openQueueReceipts(db)
  const at = (revision: number, id?: string, held = false) => ({ revision, ...(id === undefined ? {} : { queued: { id, held } }) })
  const cases: Array<[node: string, from: object, to: object, outcome: Departure["outcome"] | null, ticket: string | null]> = [
    ["task/report", at(3, "m1"), at(4), "advanced", null],
    ["task/unqueue", at(3, "m1"), at(3), "discarded", null],
    ["task/unqueue", at(3, "m1", true), at(3), "discarded", null],
    ["task/replace_queued", at(3, "m1"), at(3, "m2"), "replaced", "m2"],
    // The message is gone, and this command does not explain how.
    ["task/report", at(3, "m1"), at(3), null, null],
    ["task/report", at(3, "m1"), at(5), null, null],
    ["task/report", at(3, "m1", true), at(4), null, null],
    ["task/report", at(3, "m1"), at(4, "m2"), null, null],
    ["task/unqueue", at(3, "m1"), at(4), null, null],
    ["task/unqueue", at(3, "m1"), at(3, "m2"), null, null],
    ["task/replace_queued", at(3, "m1"), at(3), null, null],
    ["task/stop", at(3, "m1"), at(3), null, null]
  ]
  for (const [index, [node, from, to, outcome, ticket]] of cases.entries()) {
    const task = `t${index}`
    commit(db, task, "task/queue", from)
    db.run("INSERT INTO studio_queue_departure VALUES (?, 'm0', 'discarded', 2)", [task])
    const seq = commit(db, task, node, to)
    // An unproven departure also takes the one before it away, because that is no longer the last.
    expect([index, receipts.departure(task), receipts.ticket(task, seq)])
      .toEqual([index, outcome === null ? null : { id: "m1", outcome, revision: 3 }, ticket])
  }
})

test("a stored value that is no receipt is not shown and not repeated", () => {
  const { db } = shelf()()
  const receipts = openQueueReceipts(db)
  const put = (seq: number, ticket: string, outcome = "advanced", revision = 1): void => {
    db.run("INSERT OR REPLACE INTO studio_queue_ticket VALUES (?, 't1', ?)", [seq, ticket])
    db.run("INSERT OR REPLACE INTO studio_queue_departure VALUES ('t1', ?, ?, ?)", [ticket, outcome, revision])
  }
  for (const id of [randomUUID(), "m1", "x".repeat(128)]) {
    put(1, id)
    expect(receipts.ticket("t1", 1)).toBe(id)
    expect(receipts.departure("t1")).toStrictEqual({ id, outcome: "advanced", revision: 1 })
  }

  const damaged = [
    " ", `${WORDS} and more`, `/Users/${WORDS}`, `{"text":"${WORDS}"}`, `m1\n${WORDS}`, "m1\n", "-m1", "caf\u00e9",
    "constructor", "prototype", "x".repeat(129)
  ]
  for (const id of damaged) {
    put(1, id)
    expect([id, receipts.ticket("t1", 1), receipts.departure("t1")]).toEqual([id, null, null])
  }
  for (const outcome of ["Advanced", "ran", "toString", WORDS]) {
    put(1, "m1", outcome)
    expect([outcome, receipts.departure("t1")]).toEqual([outcome, null])
  }
  for (const revision of [0, -1, 2 ** 53]) {
    put(1, "m1", "advanced", revision)
    expect([revision, receipts.departure("t1")]).toEqual([revision, null])
  }

  // A position that no command can have is refused, even where a row has that number.
  for (const seq of [0, -1, 2 ** 53]) put(seq, "m1")
  for (const seq of [0, -1, 2 ** 53, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect([seq, receipts.ticket("t1", seq)]).toEqual([seq, null])
  }
  expect([receipts.ticket("t1", 1), receipts.ticket("t2", 1), receipts.ticket("t1", 2)]).toEqual(["m1", null, null])
})
