/** The parts that keep the runner of Surface flows small: its lines, its turns, its reading of large values and its imports. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { holdStore } from "../acceptance/surfaces-memory.ts"
import { linesOf } from "../surfaces/lines.ts"
import {
  Budget, canonicalHash, characters, CROWDED, executionId, fill, fillPath, fits, type Out, openRunner, parseFlow, type RunnerOptions, SLOW,
  UNAPPLIED
} from "../surfaces/runner.ts"
import { spellingOf } from "../surfaces/spelling.ts"
import { openTurns, type Turn } from "../surfaces/turns.ts"

setDefaultTimeout(60_000)

const HOST = join(import.meta.dir, "..")
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function* chunks(...parts: ReadonlyArray<string | Uint8Array>): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield typeof part === "string" ? Buffer.from(part) : part
}
async function read(max: number, ...parts: ReadonlyArray<string | Uint8Array>): Promise<Array<[string, boolean]>> {
  const found: Array<[string, boolean]> = []
  for await (const { bytes, whole } of linesOf(chunks(...parts), max)) found.push([Buffer.from(bytes).toString(), whole])
  return found
}

test("lines come out whole however the bytes arrive, and an unfinished last line says nothing", async () => {
  expect(await read(100, "one\ntwo\n\nthr", "ee", "\nfour")).toEqual([["one", true], ["two", true], ["", true], ["three", true]])
  // A character of several bytes is never read before all of it has arrived.
  const bytes = Buffer.from("測試🚀\né\n")
  const single = [...bytes].map((byte) => Uint8Array.of(byte))
  expect(await read(100, ...single)).toEqual([["測試🚀", true], ["é", true]])
  expect(await read(100)).toEqual([])
})

test("a line over the limit shows its start once, and the lines around it are read as usual", async () => {
  expect(await read(4, "1234\n12345\nabc\n")).toEqual([["1234", true], ["12345", false], ["abc", true]])
  // It says so before its line feed arrives, and then the rest of it says nothing.
  expect(await read(4, "123", "45", "67890", "1\nabc\n")).toEqual([["12345", false], ["abc", true]])
  expect(await read(4, "12345")).toEqual([["12345", false]])
  const [long] = await read(5_000, `${"x".repeat(9_000)}\n`)
  expect(long).toEqual(["x".repeat(4_096), false])
})

test("no further chunk is read while a line is handled", async () => {
  let pulled = 0
  async function* input(): AsyncGenerator<Uint8Array> {
    for (const text of ["one\n", "two\n"]) {
      pulled += 1
      yield Buffer.from(text)
    }
  }
  const lines = linesOf(input(), 100)
  await lines.next()
  await Bun.sleep(5)
  expect(pulled).toBe(1)
  await lines.next()
  expect(pulled).toBe(2)
})

/** Lets everything run that is ready now, also `setImmediate`. */
const soon = (): Promise<void> => Bun.sleep(5)

test("one flow at a time has the turn, in the order of the calls", async () => {
  const turns = openTurns({ collect: () => undefined })
  const order: string[] = []
  const first = await turns.take()
  const second = turns.take().then((turn) => {
    order.push("second")
    return turn
  })
  const third = turns.take().then((turn) => {
    order.push("third")
    return turn
  })
  await soon()
  expect(order).toEqual([])
  first.end()
  await soon()
  expect(order).toEqual(["second"])
  // To end twice gives nobody else's turn away.
  first.end()
  await soon()
  expect(order).toEqual(["second"])
  ;(await second).end()
  ;(await third).end()
  await turns.settled()
  expect(order).toEqual(["second", "third"])
})

test("a flow that waits for a person holds up nobody and takes its turn again behind the others", async () => {
  const turns = openTurns({ collect: () => undefined })
  const asking = await turns.take()
  asking.rest()
  // Nothing reads or builds while it only waits.
  await turns.settled()
  const other = await turns.take()
  let back = false
  const resumed = asking.resume().then(() => {
    back = true
  })
  await soon()
  expect(back).toBe(false)
  other.end()
  await resumed
  // It has the turn now, so it gets it again at once.
  await asking.resume()
  let settled = false
  const quiet = turns.settled().then(() => {
    settled = true
  })
  await soon()
  expect(settled).toBe(false)
  asking.end()
  await quiet
})

test("a flow that ended while it waited for its turn never gets it and blocks nobody", async () => {
  const turns = openTurns({ collect: () => undefined })
  const late = await turns.take()
  late.rest()
  const other = await turns.take()
  let back = false
  void late.resume().then(() => {
    back = true
  })
  late.end()
  other.end()
  await turns.settled()
  void late.resume().then(() => {
    back = true
  })
  await soon()
  expect(back).toBe(false)
  ;(await turns.take()).end()
})

test("a flow whose action ended while it waited for its turn leaves the queue and never gets it", async () => {
  const turns = openTurns({ collect: () => undefined })
  const over = new AbortController()
  const asking = await turns.take()
  asking.rest()
  const other = await turns.take()
  let back = false
  const wait = (): void => void asking.resume(over.signal).then(() => {
    back = true
  })
  wait()
  over.abort()
  other.end()
  // It would hold the turn now if it still had its place.
  await turns.settled()
  wait()
  await soon()
  expect(back).toBe(false)
  ;(await turns.take()).end()
})

test("a flow that gave its turn back gives nobody else's away", async () => {
  const turns = openTurns({ collect: () => undefined })
  const asking = await turns.take()
  asking.rest()
  const other = await turns.take()
  asking.rest()
  asking.end()
  let passed = false
  const last = turns.take().then((turn) => {
    passed = true
    return turn
  })
  await soon()
  expect(passed).toBe(false)
  other.end()
  ;(await last).end()
  await turns.settled()
})

/** Waits until something is so. The timers of turns alone would not keep this process awake. */
async function until(ready: () => boolean): Promise<void> {
  for (let waited = 0; !ready(); waited += 5) {
    if (waited >= 20_000) throw new Error("It never happened.")
    await Bun.sleep(5)
  }
}

test("a flow that keeps its turn too long is told to stop, then reported, and nobody ever gets its turn", async () => {
  const turns = openTurns({ collect: () => undefined, holdMs: 50, stopMs: 50 })
  const heard: string[] = []
  const slow = await turns.take({ late: () => void heard.push("late"), stuck: () => void heard.push("stuck") })
  let passed = false
  const pass = (): void => {
    passed = true
  }
  void turns.take().then(pass)
  void turns.settled().then(pass)
  await until(() => heard.length === 2)
  // Too late. What it held counts until the process ends.
  slow.rest()
  slow.end()
  await Bun.sleep(150)
  expect([heard, passed]).toEqual([["late", "stuck"], false])
})

test("a flow that gives its turn back when it is told to passes it on and is never reported", async () => {
  const turns = openTurns({ collect: () => undefined, holdMs: 50, stopMs: 100 })
  const heard: string[] = []
  const slow: Turn = await turns.take({
    late: () => {
      heard.push("late")
      slow.end()
    },
    stuck: () => void heard.push("stuck")
  })
  const next = turns.take().then((turn) => {
    heard.push("next")
    return turn
  })
  await until(() => heard.length === 2)
  ;(await next).end()
  await Bun.sleep(250)
  expect(heard).toEqual(["late", "next"])
  await turns.settled()
})

test("bytes that flows read are collected between two turns and never during one", async () => {
  const seen: string[] = []
  const turns = openTurns({ collect: () => seen.push("collect"), spendable: 100 })
  const first = await turns.take()
  turns.spend(99)
  first.end()
  const second = await turns.take()
  expect(seen).toEqual([])
  turns.spend(1)
  await soon()
  expect(seen).toEqual([])
  const third = turns.take().then((turn) => {
    seen.push("third")
    return turn
  })
  second.end()
  const turn = await third
  expect(seen).toEqual(["collect", "third"])
  // After the last flow there is nobody to wait for, so it happens at once and counts as busy.
  turns.spend(100)
  turn.end()
  await turns.settled()
  expect(seen).toEqual(["collect", "third", "collect"])
})

test("the spelling of a text counts every member that it writes down and names one value as written", () => {
  const read = (text: string) => {
    JSON.parse(text)
    return spellingOf(text, "flow")
  }
  expect(read("{}")).toEqual({ members: 0, value: null })
  expect(read("{\"flow\":1}")).toEqual({ members: 1, value: "1" })
  expect(read(" { \"flow\" :\r\n\t1.0 , \"a\" : 2 } ")).toEqual({ members: 2, value: "1.0" })
  expect(read("{\"a\":[{\"flow\":2},{\"b\":{\"c\":{}}}],\"flow\":1}")).toEqual({ members: 5, value: "1" })
  // `JSON.parse` would show one member here.
  expect(read("{\"a\":1,\"a\":2}").members).toBe(2)
  // Nothing inside a text is a member, whatever its quotes and backslashes look like.
  expect(read(JSON.stringify({ a: "\"flow\":2,{[", b: "\\", "c\\\"": ":" }))).toEqual({ members: 3, value: null })
  expect(read("{\"fl\\u006fw\":1}").value).toBe("1")
  expect(read("{\"a\":{\"flow\":3}}").value).toBeNull()
})

test("a declaration is read from its bytes, so bytes that are no UTF-8 are refused instead of replaced", () => {
  const declared = { flow: 1, id: "checks", title: "Run @", steps: [{ id: "t", run: "task.read", title: "Read" }], success: [] }
  const bytes = Buffer.from(JSON.stringify(declared))
  expect(parseFlow("checks", bytes)?.title).toBe("Run @")
  const broken = Uint8Array.from(bytes, (byte) => byte === 0x40 ? 0xff : byte)
  expect(parseFlow("checks", broken)).toBeNull()
})

test("characters are counted without a list of them", () => {
  for (const text of ["", "a", "é測", "🚀", "🚀🚀a🚀", "\ud83d", "\ude80\ud83d", "\ud83d\ud83d\ude80", "a\ude80\ude80", "\ud83d\udc69\u200d\ud83d\udcbb"]) {
    expect([text, characters(text)]).toEqual([text, [...text].length])
  }
})

test("a filled value keeps every name of its template as a member of its own", () => {
  const template: unknown = JSON.parse("{\"__proto__\":{\"$input\":\"/x\"},\"constructor\":1,\"a\":[{}]}")
  const filled = fill(template, { input: { x: "y" }, steps: {}, error: "" })
  expect(JSON.stringify(filled)).toBe("{\"__proto__\":\"y\",\"constructor\":1,\"a\":[{}]}")
  expect(Object.getPrototypeOf(filled)).toBe(Object.prototype)
})

test("a path finds its placeholders wherever they stand, also after a path that failed", () => {
  const scope = { input: { x: "1", "a-b": { c: "/~" } }, steps: { t: { exit: 0 } }, error: "" }
  expect(() => fillPath(`/${"{input.x}".repeat(60_000)}`, scope)).toThrow("The patch ran out of fuel.")
  const paths: ReadonlyArray<readonly [string, string]> = [
    ["", ""], ["/a", "/a"], ["{input.x}", "1"], ["/{input.x}{input.x}/{steps.t.exit}", "/11/0"],
    ["/{input.a-b.c}/é", "/~1~0/é"], ["/{{input.x}}", "/{1}"], ["/{input.x", "/{input.x"], ["/{input.}", "/{input.}"],
    ["/{other.x}{input.x y}", "/{other.x}{input.x y}"], ["/{input.none}-{input.x.y}", "/-"], ["/{input.{input.x}", "/{input.1"]
  ]
  for (const [path, expected] of paths) expect([path, fillPath(path, scope)]).toEqual([path, expected])
})

test("a repeated placeholder costs as much each time as the first time", () => {
  const scope = { input: { x: "x".repeat(640) }, steps: {}, error: "" }
  // One value and ten times 64 bytes for each of the two, and the path itself for 1 value and 20 times 64.
  const tank = { fuel: 43 }
  fillPath("/{input.x}{input.x}", scope, new Budget(tank))
  expect(tank.fuel).toBe(0)
  expect(() => fillPath("/{input.x}{input.x}", scope, new Budget({ fuel: 21 }))).toThrow("The patch ran out of fuel.")
})

test("a large input fits its schema as a small one does", () => {
  const rows = Array.from({ length: 50_000 }, (_, a) => ({ a }))
  const schema = { type: "object", properties: { rows: { type: "array", items: { type: "object", properties: { a: { type: "integer" } } } } } }
  expect(fits(schema, { rows })).toBe(true)
  expect(fits(schema, { rows: [...rows, { a: 1.5 }] })).toBe(false)
  expect(fits({ type: "string", maxLength: 100_000 }, "測".repeat(100_000))).toBe(true)
  expect(fits({ type: "string", maxLength: 99_999 }, "測".repeat(100_000))).toBe(false)
})

type Limits = Pick<RunnerOptions, "holdMs" | "stopMs">

/** A runner on a folder of the app, and what it sent. */
async function open(home: string, limits: Limits = {}) {
  const sent: Out[] = []
  const runner = await openRunner({ home, send: (message) => void sent.push(message), ...limits })
  cleanups.push(() => runner.close())
  const heard = async (t: Out["t"], execution: string, waitMs = 20_000): Promise<Out> => {
    for (let waited = 0; waited < waitMs; waited += 5) {
      const found = sent.find((message) => message.t === t && "execution" in message && message.execution === execution)
      if (found !== undefined) return found
      await Bun.sleep(5)
    }
    throw new Error(`no ${t} for ${execution}`)
  }
  return { runner, heard, sent }
}

/** A folder of the app with one installed flow, and a runner on it. */
async function start(flow: Record<string, unknown>, grants: readonly string[], limits: Limits = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-parts-")))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const files = new Map([
    ["surface.json", Buffer.from("{}")],
    ["flows/checks.json", Buffer.from(JSON.stringify({ flow: 1, id: "checks", title: "Run", ...flow }))]
  ])
  const hash = canonicalHash(files)
  const surfaces = join(home, "app", "surfaces")
  for (const [name, bytes] of files) {
    mkdirSync(dirname(join(surfaces, "installed", hash, name)), { recursive: true })
    writeFileSync(join(surfaces, "installed", hash, name), bytes)
  }
  writeFileSync(join(surfaces, "lock.json"), JSON.stringify({ version: 1, surfaces: [{ id: "cases", hash, grants }] }))
  const call = (seq: number, input: unknown = {}) => ({
    t: "call", execution: executionId("cases@global", 0, seq), instance: "cases@global", surface: "cases", hash, flow: "checks",
    base: 0, seq, input, task: null, workspace: null
  })
  return { ...await open(home, limits), call, home }
}

test("a question holds up no other flow, and an answer goes on while others wait for theirs", async () => {
  const steps = [{ id: "tests", run: "terminal.run", title: "Test", command: ["bun", "test"] }]
  const { call, heard, runner } = await start({ steps, success: [{ op: "add", path: "/x", value: { $step: "/tests/log" } }] }, ["terminal.run"])
  const calls = [1, 2, 3].map((seq) => call(seq))
  for (const each of calls) runner.receive(each)
  for (const { execution } of calls) await heard("ask", execution)
  // All of them wait for a person, so a long call could be read now.
  await runner.settled()
  for (const { execution } of [...calls].reverse()) {
    runner.receive({ t: "answer", execution, step: "tests", approved: true, exit: 0, log: `Ran ${execution.slice(0, 4)}` })
    expect(await heard("done", execution)).toMatchObject({ ok: true, patch: [{ op: "add", path: "/x", value: `Ran ${execution.slice(0, 4)}` }] })
  }
  await runner.settled()
})

test("calls that arrive together all end, also those that are refused or that fail at a limit", async () => {
  const steps = [{ id: "task", run: "task.read", title: "Read" }]
  const success = [{ op: "add", path: "/x", value: Array.from({ length: 100 }, () => ({ $input: "/text" })) }]
  const input = { type: "object", required: ["text"] }
  const { call, heard, runner, sent } = await start({ steps, success, input }, ["task.read"])
  const [small, large, wrong, again] = [call(1, { text: "a" }), call(2, { text: "測".repeat(100_000) }), call(3, {}), call(4, { text: "b" })]
  for (const each of [small, large, wrong, again, small]) runner.receive(each)
  expect(await heard("done", small.execution)).toMatchObject({ ok: true })
  expect(await heard("done", large.execution)).toMatchObject({ ok: false, reason: "The result is larger than 256 KiB." })
  expect(await heard("refused", wrong.execution)).toMatchObject({ code: "invalid_input" })
  expect(await heard("done", again.execution)).toMatchObject({ ok: true })
  await runner.settled()
  // The repeated call joined the first one, so each call has one end.
  expect(sent).toHaveLength(5)
})

/** One question, and a patch that shows its answer. */
const question = {
  steps: [{ id: "tests", run: "terminal.run", title: "Test", command: ["bun", "test"] }],
  success: [{ op: "add", path: "/x", value: { $step: "/tests/log" } }]
}
const answerTo = ({ execution }: { readonly execution: string }, log: string) =>
  ({ t: "answer", execution, step: "tests", approved: true, exit: 0, log })
const ended = ({ execution }: { readonly execution: string }, value: unknown): Out =>
  ({ t: "done", execution, ok: true, patch: [{ op: "add", path: "/x", value }] })

/** Takes the real write lock of the engine's store, so the engine waits for it as for any other program. */
async function hold(home: string): Promise<() => void> {
  const release = await holdStore(home)
  cleanups.push(release)
  return release
}

test("the runner and the app say the same of a flow without a result, and neither rules out that its command ran", () => {
  const words = "This flow did not change the layout. If you approved a command, it may have run or may still be running. " +
    "Check its terminal tab and its effects before you try again."
  expect(UNAPPLIED).toBe(words)
  expect(SLOW).toBe(`The flow engine did not answer in time, so the flow ended. ${words}`)
  const source = readFileSync(join(HOST, "../crates/ui/src/surface/runtime.rs"), "utf8")
  expect(/pub const UNAPPLIED: &str =\s*"([^"]*)";/.exec(source)?.[1]).toBe(words)
})

test("a flow that the engine starts too late runs no step and ends as failed, and only then the next one asks", async () => {
  const { call, heard, home, runner, sent } = await start(question, ["terminal.run"], { holdMs: 1_500, stopMs: 30_000 })
  const [before, late, next] = [call(1), call(2), call(3)]
  runner.receive(before)
  await heard("ask", before.execution)
  runner.receive(answerTo(before, "Terminal 1"))
  await heard("done", before.execution)
  const earlier = sent.length

  const release = await hold(home)
  runner.receive(late)
  runner.receive(next)
  await Bun.sleep(3_000)
  // The next flow reads nothing while the first may still hold its values, however long that takes.
  expect(sent.slice(earlier)).toEqual([])
  release()
  await heard("ask", next.execution)
  const failed: Out = { t: "done", execution: late.execution, ok: false, patch: [], reason: SLOW }
  expect(sent.slice(earlier)).toEqual([
    failed, { t: "ask", execution: next.execution, step: "tests", title: "Test", command: ["bun", "test"] }
  ])
  runner.receive(answerTo(next, "Terminal 2"))
  expect(await heard("done", next.execution)).toEqual(ended(next, "Terminal 2"))

  // Its end is stored, so the same call gets it again and still asks nothing.
  const count = sent.length
  runner.receive(late)
  await until(() => sent.length > count)
  expect(sent.slice(count)).toEqual([failed])
})

test("a flow that the engine never lets go is refused and ends the runner, and the next runner goes on with the others", async () => {
  const first = await start(question, ["terminal.run"], { holdMs: 2_000, stopMs: 500 })
  const [asked, stuck, behind, last] = [first.call(1), first.call(2), first.call(3), first.call(4)]
  first.runner.receive(asked)
  await first.heard("ask", asked.execution)
  await first.runner.settled()

  const release = await hold(first.home)
  first.runner.receive(stuck)
  first.runner.receive(behind)
  const answer = answerTo(asked, "Terminal 1")
  first.runner.receive(answer)
  await first.heard("refused", stuck.execution)
  await first.runner.lost
  first.runner.receive(last)
  // Its process would end now. This one lives on, so the runner is closed before the store goes on.
  const closed = first.runner.close()
  release()
  await closed
  await soon()
  // The app learns of one end, and it keeps the three other calls and the person's answer.
  expect(first.sent).toEqual([
    { t: "ready" }, { t: "ask", execution: asked.execution, step: "tests", title: "Test", command: ["bun", "test"] },
    { t: "refused", execution: stuck.execution, code: "engine_failed", detail: SLOW }
  ])

  // The owner of these executions is this process, which is not dead. So the engine may wait for its lease to
  // run out, for 30 seconds. acceptance/surfaces-memory.ts has the same case with real processes and limits.
  const second = await open(first.home, { holdMs: 45_000 })
  second.runner.receive({ ...asked, asked: ["tests"] })
  second.runner.receive(behind)
  second.runner.receive(last)
  await second.heard("ask", asked.execution, 45_000)
  second.runner.receive(answer)
  expect(await second.heard("done", asked.execution)).toEqual(ended(asked, "Terminal 1"))
  for (const [at, each] of [behind, last].entries()) {
    await second.heard("ask", each.execution)
    second.runner.receive(answerTo(each, `Terminal ${at + 2}`))
    expect(await second.heard("done", each.execution)).toEqual(ended(each, `Terminal ${at + 2}`))
  }
  // Ready, and one question and one end for each of the three.
  expect(second.sent).toHaveLength(7)
}, 120_000)

test("flows that wait for a person keep at most 8 MiB together, and one that does not fit fails before it asks", async () => {
  const { call, heard, runner, sent } = await start({
    ...question, success: [{ op: "add", path: "/x", value: { $input: "/n" } }], failure: [{ op: "add", path: "/x", value: { $error: "" } }]
  }, ["terminal.run"])
  const text = "x".repeat(1_000_000)
  const waiting = Array.from({ length: 8 }, (_, at) => call(at + 1, { n: at + 1, text }))
  for (const each of waiting) {
    runner.receive(each)
    await heard("ask", each.execution)
  }
  const crowded = call(9, { n: 9, text })
  runner.receive(crowded)
  expect(await heard("done", crowded.execution)).toEqual({
    t: "done", execution: crowded.execution, ok: false, patch: [{ op: "add", path: "/x", value: CROWDED }], reason: CROWDED
  })
  // A small one still fits beside them.
  const small = call(10, { n: 10 })
  runner.receive(small)
  await heard("ask", small.execution)
  // Each end makes room again, and each flow still has its own input.
  const again = call(11, { n: 11, text })
  for (const [at, each] of [...waiting, small].entries()) {
    runner.receive(answerTo(each, "Terminal"))
    expect(await heard("done", each.execution)).toEqual(ended(each, each === small ? 10 : at + 1))
    if (at === 0) {
      runner.receive(again)
      await heard("ask", again.execution)
    }
  }
  expect(sent.filter((message) => message.t === "ask" && message.execution === crowded.execution)).toEqual([])
})

test("what a flow reads and builds from is the same after a question as before it", async () => {
  const lit: unknown = JSON.parse("{\"__proto__\":{\"$input\":\"/key\"},\"b\":[1e21,0.1,null,true,\"測🚀\\u2028\"],\"a\":{}}")
  const { call, heard, runner } = await start({
    steps: [{ id: "task", run: "task.read", title: "Read" }, ...question.steps],
    success: [
      { op: "add", path: "/input", value: { $input: "" } }, { op: "add", path: "/task", value: { $step: "/task" } },
      { op: "add", path: "/lit", value: { $lit: lit } }, { op: "remove", path: "/{input.key}/{steps.task.task.title}" },
      { op: "move", from: "/a", path: "/b" }
    ]
  }, ["task.read", "terminal.run"])
  // Half of a surrogate pair is no text in UTF-8, so only its escape survives.
  const input: unknown = JSON.parse("{\"key\":\"a/b~c\",\"__proto__\":{\"x\":1},\"half\":\"\\ud83d\",\"rows\":[[],{},\"\"]}")
  const task = { title: "é", notes: ["測試", null, -1.5] }
  const each = { ...call(1, input), task }
  runner.receive(each)
  await heard("ask", each.execution)
  await runner.settled()
  runner.receive(answerTo(each, "Terminal"))
  // As text, because that also compares the order and the names of all members.
  expect(JSON.stringify(await heard("done", each.execution))).toBe(JSON.stringify({
    t: "done", execution: each.execution, ok: true, patch: [
      { op: "add", path: "/input", value: input }, { op: "add", path: "/task", value: { task } }, { op: "add", path: "/lit", value: lit },
      { op: "remove", path: "/a~1b~0c/é" }, { op: "move", path: "/b", from: "/a" }
    ]
  }))
})

test("a line waits for room while the calls before it are parsed and not read yet, and never for a person", async () => {
  const { call, heard, runner } = await start(question, ["terminal.run"])
  const each = call(1, { text: "x".repeat(40_000) })
  runner.receive(each)
  let free = false
  const room = runner.room(30_000).then(() => {
    free = true
  })
  // A short line, for example an answer, still fits.
  await runner.room(200)
  expect(free).toBe(false)
  await room
  await heard("ask", each.execution)
  // The question is open, and even the longest line has room.
  await runner.room(1024 * 1024)
})

test("closing with calls in the queue starts none of them", async () => {
  const steps = [{ id: "tests", run: "terminal.run", title: "Test", command: ["bun", "test"] }]
  const { call, runner, sent } = await start({ steps, success: [] }, ["terminal.run"])
  for (const seq of [1, 2, 3]) runner.receive(call(seq))
  await runner.close()
  await soon()
  expect(sent).toEqual([{ t: "ready" }])
})

test("the program of the runner loads nothing of the host and no barrel of the engine", () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  const files = new Set<string>()
  const packages = new Set<string>()
  const visit = (file: string): void => {
    if (files.has(file)) return
    files.add(file)
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (path.startsWith(".")) visit(join(dirname(file), path))
      else if (!path.startsWith("node:")) packages.add(path)
    }
  }
  visit(join(HOST, "src/surfaces.ts"))
  expect([...files].map((file) => relative(HOST, file)).sort()).toEqual([
    "src/surfaces.ts", "surfaces/lines.ts", "surfaces/runner.ts", "surfaces/spelling.ts", "surfaces/turns.ts"
  ])
  // `@smthrs/flows` would bring telemetry, sync and time travel into a process that must stay small.
  expect([...packages].filter((name) => name.startsWith("@")).sort()).toEqual([
    "@smthrs/engine-store/Retention", "@smthrs/flow", "@smthrs/platform-bun"
  ])
  // main.ts is loaded before it knows the command, so it names neither program.
  files.clear()
  packages.clear()
  visit(join(HOST, "src/main.ts"))
  expect([...files].map((file) => relative(HOST, file)).sort()).toEqual(["src/arguments.ts", "src/main.ts"])
  expect([...packages]).toEqual([])
})
