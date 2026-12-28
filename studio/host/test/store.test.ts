import { CauseReceipt, Core, Principal } from "@smthrs/app-core"
import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import * as Effect from "effect/Effect"
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Operations } from "../src/operations.ts"
import { bindRequest, type Flow, LIMITS, type OpenOptions, StateStore, StoreError } from "../src/store.ts"

const OWNER = "owner"
const PLUGIN = "review"

const grants: Record<string, Principal.Grant> = {
  person: { kind: "gui", door: "person", subject: OWNER, session: "strip", capabilities: [] },
  stranger: { kind: "gui", door: "person", subject: "guest", session: "guest", capabilities: [] },
  frame: { kind: "gui", door: "frame", plugin: PLUGIN, subject: OWNER, session: "frame", capabilities: [] }
}

const fields = (...names: string[]): Core.Flow["payload"] => ({
  type: "object",
  properties: Object.fromEntries(names.map((name) => [name, { type: "string" as const }])),
  required: names,
  additionalProperties: false
})

const text = (payload: Core.Fields, field: string): string => String(payload[field])

let handled = 0

const flows: readonly Flow[] = [
  {
    tag: "task/save",
    title: "Save a task",
    payload: fields("id", "title"),
    run: (payload, tx) => {
      handled += 1
      const row = { id: text(payload, "id"), title: text(payload, "title"), by: tx.act ?? "person" }
      tx.put("tasks", row.id, row)
      return row
    }
  },
  {
    tag: "task/revise",
    title: "Revise the task the caller saw",
    payload: fields("id", "title", "rev"),
    run: (payload, tx) => {
      const id = text(payload, "id")
      tx.expect("tasks", id, Number(text(payload, "rev")))
      tx.put("tasks", id, { id, title: text(payload, "title") })
      return { id }
    }
  },
  {
    tag: "task/start",
    title: "Start an attempt",
    payload: fields("id", "attempt"),
    run: (payload, tx) => {
      const [task, attempt] = [text(payload, "id"), text(payload, "attempt")]
      tx.put("attempts", attempt, { task })
      tx.launch({ id: attempt, kind: "attempt", input: { task } })
      return { attempt }
    }
  },
  {
    tag: "task/drop",
    title: "Remove a task",
    payload: fields("id"),
    run: (payload, tx) => {
      tx.remove("tasks", text(payload, "id"))
      return { left: tx.rows("tasks").length, gone: tx.get("tasks", text(payload, "id")) === undefined }
    }
  },
  {
    tag: "task/fill",
    title: "Write many tasks in one commit",
    payload: fields("prefix", "count"),
    run: (payload, tx) => {
      const count = Number(text(payload, "count"))
      for (let i = 0; i < count; i += 1) tx.put("tasks", `${text(payload, "prefix")}${i}`, { i })
      return { count }
    }
  },
  {
    tag: "task/apply",
    title: "Apply a task",
    payload: fields("id"),
    personOnly: "Applying is the person's decision.",
    protected: true,
    run: (payload, tx) => {
      tx.put("applied", text(payload, "id"), { by: tx.act ?? "person" })
      return { applied: true }
    }
  },
  {
    tag: "note/keep",
    title: "Keep a private note",
    payload: fields("text"),
    private: true,
    run: (payload) => ({ text: text(payload, "text") })
  }
]

const projections = ["tasks", "applied"].map((name) => ({ name, title: name, collection: name }))

const scratches: string[] = []
const stores: StateStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const path of scratches.splice(0)) rmSync(path, { recursive: true, force: true })
})

const scratch = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-store-")))
  scratches.push(path)
  return path
}

const open = (base: string, options: Partial<OpenOptions> = {}): StateStore => {
  const store = StateStore.open({
    directory: join(base, "state"),
    outside: [],
    workspace: "orchard",
    owner: OWNER,
    ...options
  })
  stores.push(store)
  return store
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

const mount = async (store: StateStore) => {
  const credentials = Principal.make({ verify: Principal.sessions(grants, { [PLUGIN]: [] }) })
  const engine = await run(store.mount({ credentials, flows, projections }))
  return {
    engine,
    person: await run(engine.openPerson({ session: "person" })),
    frame: await run(engine.openFrame({ session: "frame", plugin: PLUGIN })),
    confirm: (intent: Core.Intent) => run(engine.confirm({ kind: "gui", door: "strip", session: "person" }, intent))
  }
}

const verdict = <A>(effect: Effect.Effect<A, Core.CoreError | Principal.AuthRefused>): Promise<string> =>
  run(Effect.match(effect, {
    onFailure: (error) =>
      error instanceof Core.CoreError && error.code !== undefined ? `${error.reason}/${error.code}` : error.reason,
    onSuccess: () => "accepted"
  }))

const thrown = (work: () => unknown): string => {
  try {
    work()
  } catch (error) {
    if (error instanceof StoreError) return error.code
    throw error
  }
  return "nothing"
}

const intent = (request: string, operation: string, payload: Core.Fields): Core.Intent =>
  bindRequest("window", request, { operation, payload })
const save = (request: string, id: string, title = "title") => intent(request, "task/save", { id, title })
const start = (request: string, attempt: string) => intent(request, "task/start", { id: "t", attempt })
const tasks = async (core: Core.CoreApi) => (await run(core.read({ query: "tasks" }))).rows
const launched = (store: StateStore) => store.outbox().items.map(({ id }) => id)

test("files are private and unsafe places are refused", async () => {
  const base = scratch()
  const directory = join(base, "state")
  expect(thrown(() => open(base, { outside: [base] }))).toBe("unsafe_location")
  expect(existsSync(directory)).toBe(false)
  expect(thrown(() => open(base, { file: "../escape.db" }))).toBe("invalid_input")

  const store = open(base)
  await run((await mount(store)).person.submit(save("r1", "a")))
  expect(statSync(directory).mode & 0o777).toBe(0o700)
  const files = readdirSync(directory)
  expect(files.map((file) => statSync(join(directory, file)).mode & 0o777)).toEqual([0o600, 0o600, 0o600])
  store.close()

  const main = join(directory, files.find((file) => file.endsWith(".db")) ?? "missing")
  chmodSync(main, 0o644)
  expect(thrown(() => open(base))).toBe("unsafe_location")
  chmodSync(main, 0o600)
  chmodSync(directory, 0o750)
  expect(thrown(() => open(base))).toBe("unsafe_location")
})

test("a database this version does not know is left alone", () => {
  const base = scratch()
  open(base).close()
  for (const [index, sql] of ["PRAGMA user_version = 99", "CREATE TABLE other (id INTEGER)"].entries()) {
    const file = `foreign${index}.db`
    const path = join(base, "state", file)
    const foreign = new Database(path, { create: true })
    foreign.run(sql)
    foreign.close()
    chmodSync(path, 0o600)
    expect(thrown(() => open(base, { file }))).toBe("schema_unsupported")
    const after = new Database(path, { readonly: true })
    expect(after.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("delete")
    expect(after.query<unknown, []>("SELECT name FROM sqlite_schema WHERE name LIKE 'studio%'").all()).toEqual([])
    after.close()
  }
})

test("a restart restores rows, receipts, owners and the sequence", async () => {
  const base = scratch()
  const first = open(base)
  const before = await mount(first)
  await run(before.person.submit(save("r1", "b")))
  await run(before.frame.submit(save("r2", "a")))
  const note = await run(before.person.submit(intent("r3", "note/keep", { text: "kept" })))
  const image = before.engine.snapshot()
  first.close()

  const second = open(base)
  const after = await mount(second)
  expect(after.engine.snapshot()).toBe(image)
  expect((await run(after.person.read({ query: "tasks" }))).cursor).toBe("3")
  expect(await tasks(after.person)).toMatchObject([{ id: "b", by: "person" }, { id: "a", by: "app" }])
  const cause = await run(after.person.read({ query: CauseReceipt.query, params: { ref: note.outputRef } }))
  expect(cause.rows).toEqual([note.cause])
  expect(second.db.query<unknown, []>("SELECT owner FROM studio_reply ORDER BY seq").all())
    .toEqual([{ owner: null }, { owner: null }, { owner: OWNER }])
  expect((await run(after.person.submit(save("r4", "c")))).journalSeq).toBe(4)
})

test("a lost reply is answered from the journal and a changed payload conflicts", async () => {
  const base = scratch()
  const first = open(base)
  const app = await mount(first)
  const repeats = await Promise.all(Array.from({ length: 8 }, () => run(app.person.submit(start("r1", "x1")))))
  expect(new Set(repeats.map(({ runId }) => runId)).size).toBe(1)
  const original = await run(app.person.submit(save("r2", "a")))
  first.close()

  const second = open(base)
  const again = await mount(second)
  const count = handled
  expect(await run(again.person.submit(save("r2", "a")))).toEqual(original)
  expect(await verdict(again.person.submit(save("r2", "a", "other")))).toBe("operation_failed/request_conflict")
  expect(await verdict(again.person.submit(start("r2", "x2")))).toBe("operation_failed/request_conflict")
  expect(handled).toBe(count)
  expect(second.cursor().seq).toBe(2)
  expect(launched(second)).toEqual(["x1"])
})

test("a frame neither inherits the person's reply nor presses for them", async () => {
  const app = await mount(open(scratch()))
  const mine = await run(app.person.submit(save("r1", "a")))
  const theirs = await run(app.frame.submit(save("r1", "a")))
  expect(theirs.runId).not.toBe(mine.runId)
  expect(theirs.output).toMatchObject({ by: "app" })

  const press = intent("r2", "task/apply", { id: "a" })
  expect(await verdict(app.person.submit(press))).toBe("receipt_required")
  expect(await verdict(app.frame.submit({ ...press, receipt: await app.confirm(press) }))).toBe("person_only/app")
  const other = intent("r3", "task/apply", { id: "a" })
  expect(await verdict(app.person.submit({ ...other, receipt: await app.confirm(press) })))
    .toBe("receipt_required/receipt_invalid")

  const pressed = await run(app.person.submit({ ...press, receipt: await app.confirm(press) }))
  const retried = await run(app.person.submit({ ...press, receipt: await app.confirm(press) }))
  expect(retried).toEqual(pressed)
  expect((await run(app.person.read({ query: "applied" }))).rows).toEqual([{ by: "person" }])
})

test("an engine that was superseded or fell behind cannot write", async () => {
  const base = scratch()
  const [left, right] = [open(base), open(base)]
  const old = await mount(left)
  await run(old.person.submit(save("r1", "a")))
  const current = await mount(right)
  const count = handled
  expect(await verdict(old.person.submit(save("r2", "a", "old")))).toBe("operation_failed/stale_engine")
  expect(handled).toBe(count)
  expect((await run(current.person.submit(save("r2", "a", "new")))).journalSeq).toBe(2)

  // Same fence, but the journal holds a commit that this engine never published.
  left.db.run("INSERT INTO studio_request (seq, act, request, digest) VALUES (3, 'person', 'elsewhere', 'x')")
  expect(await verdict(current.person.submit(save("r3", "a")))).toBe("operation_failed/stale_engine")
  expect((await run((await mount(right)).person.submit(save("r3", "a")))).journalSeq).toBe(4)
})

test("a command based on an old row revision changes nothing", async () => {
  const store = open(scratch())
  const { person } = await mount(store)
  await run(person.submit(save("r1", "a")))
  const rev = String(store.changes(null).changes[0]?.rev)
  const revise = (request: string, title: string) => intent(request, "task/revise", { id: "a", title, rev })
  await run(person.submit(revise("r2", "first")))
  expect(await verdict(person.submit(revise("r3", "second")))).toBe("operation_failed/stale_revision")
  expect(await tasks(person)).toEqual([{ id: "a", title: "first" }])
  expect(store.cursor().seq).toBe(2)
})

test("a failed write rolls back the whole command", async () => {
  const store = open(scratch())
  const { engine, person } = await mount(store)
  await run(person.submit(save("r1", "a")))
  const [memory, disk] = [engine.snapshot(), store.changes(null)]

  // SQLite refuses the last insert, after the journal, reply and rows were written.
  store.db.run("CREATE TEMP TRIGGER broken BEFORE INSERT ON studio_outbox BEGIN SELECT RAISE(ABORT, 'injected'); END")
  expect(await verdict(person.submit(start("r2", "x1")))).toBe("operation_failed/store_failed")
  store.db.run("DROP TRIGGER broken")
  store.db.run("BEGIN")
  expect(await verdict(person.submit(start("r2", "x1")))).toBe("operation_failed/nested_commit")
  store.db.run("ROLLBACK")

  expect(engine.snapshot()).toBe(memory)
  expect(store.changes(null)).toEqual(disk)
  expect(launched(store)).toEqual([])
  expect((await run(person.submit(start("r2", "x1")))).journalSeq).toBe(2)
  expect(launched(store)).toEqual(["x1"])
})

test("the outbox pages, survives restart and shares a transaction with operations", async () => {
  const base = scratch()
  const first = open(base)
  const app = await mount(first)
  for (const n of [1, 2, 3]) await run(app.person.submit(start(`r${n}`, `x${n}`)))
  expect(await verdict(app.person.submit(start("r4", "x1")))).toBe("operation_failed/launch_conflict")
  first.close()

  const store = open(base)
  const page = store.outbox({ limit: 2 })
  expect(page.items).toMatchObject([{ id: "x1", seq: 1, kind: "attempt", input: { task: "t" } }, { id: "x2" }])
  expect(store.outbox({ after: page.next ?? 0, limit: 2 })).toMatchObject({ items: [{ id: "x3" }], next: null })

  const operations = new Operations(store.db)
  operations.install()
  const handOver = (id: string, stop: boolean) =>
    store.db.transaction(() => {
      operations.prepare({ id, task: "t", revision: 1, effect: id, input: null })
      store.acknowledge(id)
      if (stop) throw new Error("stopped")
    }).immediate()
  expect(() => handOver("x1", true)).toThrow("stopped")
  expect(operations.get("x1")).toBeNull()
  expect(launched(store)).toEqual(["x1", "x2", "x3"])
  handOver("x1", false)
  expect(operations.get("x1")?.state).toBe("prepared")
  expect(store.acknowledge("x1")).toBe(false)
  expect(launched(store)).toEqual(["x2", "x3"])
  expect(thrown(() => store.acknowledge("missing"))).toBe("not_found")

  // An acknowledged id stays taken.
  expect(await verdict((await mount(store)).person.submit(start("r5", "x1")))).toBe("operation_failed/launch_conflict")
})

test("change pages hold whole commits and report removals", async () => {
  const store = open(scratch())
  const { person } = await mount(store)
  const fill = (request: string, prefix: string, count: number) =>
    person.submit(intent(request, "task/fill", { prefix, count: String(count) }))
  await run(fill("r1", "a", 200))
  await run(fill("r2", "b", 200))
  expect(await verdict(fill("r3", "c", LIMITS.commitRows + 1))).toBe("operation_failed/commit_too_large")

  const first = store.changes(null)
  expect([first.changes.length, first.to.seq, first.done]).toEqual([200, 1, false])
  const second = store.changes(first.to)
  expect([second.changes.length, second.to.seq, second.done]).toEqual([200, 2, true])

  const dropped = await run(person.submit(intent("r4", "task/drop", { id: "a0" })))
  expect(dropped.output).toEqual({ left: 399, gone: true })
  expect(store.changes(second.to).changes).toEqual([{ table: "tasks", id: "a0", rev: 3, row: null }])
  expect(thrown(() => store.changes({ ...second.to, seq: 4 }))).toBe("resync_required")
  expect(thrown(() => store.changes({ ...second.to, epoch: "other" }))).toBe("resync_required")
})

test("bounded history never reruns a request or drops outstanding work", async () => {
  const store = open(scratch(), { history: 2 })
  const { person } = await mount(store)
  await run(person.submit(start("r1", "x1")))
  for (const n of [2, 3, 4, 5]) await run(person.submit(save(`r${n}`, `t${n}`)))
  const count = handled
  expect(await verdict(person.submit(save("r2", "t2")))).toBe("operation_failed/reply_expired")
  expect(handled).toBe(count)
  expect((await run(person.submit(start("r1", "x1")))).journalSeq).toBe(1)

  store.acknowledge("x1")
  for (const n of [2, 3, 4]) await run(person.submit(intent(`d${n}`, "task/drop", { id: `t${n}` })))
  expect(await verdict(person.submit(start("r1", "x1")))).toBe("operation_failed/reply_expired")

  // Three removals exceed the bound, so the next mount forgets them and retires old cursors.
  const old = store.cursor()
  const again = await mount(store)
  expect(thrown(() => store.changes(old))).toBe("resync_required")
  expect(store.changes(null).changes.map(({ id }) => id)).toEqual(["x1", "t5"])
  expect(await tasks(again.person)).toMatchObject([{ id: "t5" }])
  expect((await run(again.person.submit(save("r6", "t6")))).journalSeq).toBe(9)
})

test("workspaces and owners stay apart and unrecorded flows cannot commit", async () => {
  const base = scratch()
  const store = open(base)
  const { engine, person } = await mount(store)
  await run(person.submit(save("r1", "a")))
  expect(await verdict(engine.openPerson({ session: "stranger" }))).toBe("door_mismatch")

  const file = readdirSync(join(base, "state")).find((name) => name.endsWith(".db"))
  expect(thrown(() => open(base, { file, owner: "guest" }))).toBe("foreign_database")
  expect(thrown(() => open(base, { file, workspace: "meadow" }))).toBe("foreign_database")
  const meadow = await mount(open(base, { workspace: "meadow" }))
  expect(await tasks(meadow.person)).toEqual([])
  expect((await run(meadow.person.submit(save("r1", "b")))).journalSeq).toBe(1)
  expect(await tasks(person)).toMatchObject([{ id: "a" }])

  await run(engine.register({ tag: "late/flow", title: "Late", payload: fields(), run: () => ({ ok: true }) }))
  expect(await verdict(person.submit({ operation: "late/flow" }))).toBe("operation_failed/unrecorded_flow")
  expect(await verdict(person.submit({ operation: "task/save", payload: { id: "a", title: "b" } })))
    .toBe("invalid_payload")
  expect(thrown(() => bindRequest("window", "r2", { operation: "task/save", payload: { request: "x" } })))
    .toBe("invalid_input")
  expect(store.cursor().seq).toBe(1)
})
