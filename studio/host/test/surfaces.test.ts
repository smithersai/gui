import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import {
  chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  canonicalHash, executionId, fill, fillPath, fits, longCall, type Out, openRunner, parseFlow, plain, readBundle, readLock,
  safePath, validCommand
} from "../surfaces/runner.ts"

setDefaultTimeout(60_000)

const EXAMPLES = fileURLToPath(new URL("../../protocol/surfaces/", import.meta.url))

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function privateDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "studio-surfaces-")))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** Installs an example as the app would, under its exact hash and the grants it asks for. */
function install(home: string, id: string, grants: readonly string[], change?: (files: Map<string, Uint8Array>) => void) {
  const files = readBundle(join(EXAMPLES, id))
  change?.(files)
  const hash = canonicalHash(files)
  const root = join(home, "app", "surfaces", "installed", hash)
  for (const [name, bytes] of files) {
    mkdirSync(join(root, name, ".."), { recursive: true, mode: 0o700 })
    writeFileSync(join(root, name), bytes, { mode: 0o600 })
  }
  writeFileSync(join(home, "app", "surfaces", "lock.json"), JSON.stringify({
    version: 1, surfaces: [{ id, hash, grants, develop: false }]
  }))
  return hash
}

async function start(home: string, limits: { flowMs?: number; abandonedMs?: number } = {}) {
  const sent: Out[] = []
  const waiters: Array<() => void> = []
  const runner = await openRunner({
    ...limits, home, send: (message) => {
      sent.push(message)
      for (const wake of waiters.splice(0)) wake()
    }
  })
  cleanups.push(() => runner.close())
  /** The next message of a kind, or of any kind when it is null. */
  const next = async (kind: Out["t"] | null, execution?: string): Promise<Out> => {
    for (;;) {
      const found = sent.find((m) => (kind === null || m.t === kind) && (execution === undefined || ("execution" in m && m.execution === execution)))
      if (found !== undefined) {
        sent.splice(sent.indexOf(found), 1)
        return found
      }
      await new Promise<void>((wake) => waiters.push(wake))
    }
  }
  return { runner, sent, next }
}

function call(hash: string, seq: number, input: unknown, overrides: Record<string, unknown> = {}) {
  const instance = "release-board@repo:orchard"
  return {
    t: "call", execution: executionId(instance, 4, seq), instance, surface: "release-board", hash, flow: "checks",
    base: 4, seq, input, task: null, workspace: null, ...overrides
  }
}

const input = { card: "checks", fromLane: 0, fromIndex: 0, greenAfter: 1 }

/** What a person reads when a flow ended and Studio cannot tell what became of a command that they approved. */
const check = "If you approved a command, it may have run or may still be running. Check its terminal tab and its effects before you try again."

test("the execution id is sha256 of instance, base revision and sequence", () => {
  expect(executionId("a", 0, 1)).toBe(new Bun.CryptoHasher("sha256").update("a\n0\n1").digest("hex"))
})

test("a declared flow runs only after the person answers, and a retry replays the stored patch", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const { runner, next, sent } = await start(home)
  expect(await next("ready")).toEqual({ t: "ready" })
  const first = call(hash, 1, input)
  runner.receive(first)
  const ask = await next("ask", first.execution)
  // The question names the checkout it tests, so a pass is never read as a test of a proposal.
  expect(ask).toEqual({ t: "ask", execution: first.execution, step: "tests", title: "Test the local checkout, not the proposal", command: ["bun", "test"] })
  runner.receive(first)
  runner.receive({ t: "answer", execution: first.execution, step: "tests", approved: true, exit: 0, log: "Terminal 2 · exit 0 · 3.1 s" })
  const done = await next("done", first.execution)
  expect(done).toEqual({
    t: "done", execution: first.execution, ok: true, patch: [
      { op: "test", path: "/lanes/1/cards/0/id", value: "checks" },
      { op: "add", path: "/lanes/1/cards/0/log", value: "Local checkout passed · Terminal 2 · exit 0 · 3.1 s" },
      { op: "add", path: "/lanes/1/cards/0/reason", value: "" },
      { op: "move", from: "/lanes/1/cards/0", path: "/lanes/2/cards/0" },
      { op: "add", path: "/history/-", value: 1 }
    ]
  })
  // After a crash the app sends the same call again. Nothing is asked and nothing runs again.
  runner.receive(first)
  expect(await next("done", first.execution)).toEqual(done)
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

test("a declined or failing command returns the failure patch with its reason", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const { runner, next } = await start(home)
  const declined = call(hash, 2, { ...input, fromLane: 3, fromIndex: 1 })
  runner.receive(declined)
  await next("ask", declined.execution)
  runner.receive({ t: "answer", execution: declined.execution, step: "tests", approved: false, reason: "You declined the command." })
  expect(await next("done", declined.execution)).toEqual({
    t: "done", execution: declined.execution, ok: false, reason: "You declined the command.", patch: [
      { op: "test", path: "/lanes/3/cards/1/id", value: "checks" },
      { op: "add", path: "/lanes/3/cards/1/reason", value: "You declined the command." },
      { op: "add", path: "/lanes/3/cards/1/log", value: "" },
      { op: "move", from: "/lanes/3/cards/1", path: "/lanes/3/cards/0" }
    ]
  })
  const failing = call(hash, 3, input)
  runner.receive(failing)
  await next("ask", failing.execution)
  runner.receive({ t: "answer", execution: failing.execution, step: "tests", approved: true, exit: 1, log: "Terminal 3 · exit 1" })
  const done = await next("done", failing.execution)
  expect(done).toMatchObject({ ok: false, reason: "bun test exited with code 1." })
})

test("calls that do not match the lock, the files or the grants are refused before anything runs", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", [])
  const { runner, next, sent } = await start(home)
  const ungranted = call(hash, 1, input)
  runner.receive(ungranted)
  expect(await next("refused", ungranted.execution)).toMatchObject({ code: "not_granted" })
  const forged = { ...call(hash, 2, input), execution: "ab".repeat(32) }
  runner.receive(forged)
  expect(await next("refused", forged.execution)).toMatchObject({ code: "invalid_call" })
  const other = call("cd".repeat(32), 3, input)
  runner.receive(other)
  expect(await next("refused", other.execution)).toMatchObject({ code: "not_installed" })
  const bad = call(hash, 4, { card: "checks" })
  install(home, "release-board", ["terminal.run"])
  runner.receive(bad)
  expect(await next("refused", bad.execution)).toMatchObject({ code: "invalid_input" })
  const installed = join(home, "app", "surfaces", "installed", hash)
  writeFileSync(join(installed, "flows", "checks.json"), "{}")
  writeFileSync(join(home, "app", "surfaces", "lock.json"), JSON.stringify({
    version: 1, surfaces: [{ id: "release-board", hash, grants: ["terminal.run"], develop: false }]
  }))
  const damaged = call(hash, 5, input)
  runner.receive(damaged)
  expect(await next("refused", damaged.execution)).toMatchObject({ code: "bundle_damaged" })
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

test("files.read stays inside the checkout and task.read needs its grant", async () => {
  const home = privateDirectory()
  const checkout = privateDirectory()
  writeFileSync(join(checkout, "CHANGELOG.md"), "## 1.2.0\n- Faster")
  symlinkSync("/etc/hosts", join(checkout, "LINKED.md"))
  const flow = (path: string) => JSON.stringify({
    flow: 1, id: "checks", title: "Read notes",
    steps: [{ id: "notes", run: "files.read", title: "Read the changelog", path }, { id: "task", run: "task.read", title: "Read the task" }],
    success: [{ op: "add", path: "/notes", value: { $concat: [{ $step: "/notes/text" }, " · ", { $step: "/task/task/id" }] } }],
    failure: [{ op: "add", path: "/error", value: { $error: "" } }]
  })
  const manifest = (files: Map<string, Uint8Array>) => {
    const text = new TextDecoder().decode(files.get("surface.json"))
    files.set("surface.json", new TextEncoder().encode(text.replace("\"grants\": [\"terminal.run\"]", "\"grants\": [\"files.read\", \"task.read\"]")))
  }
  let hash = install(home, "release-board", ["files.read", "task.read"], (files) => {
    manifest(files)
    files.set("flows/checks.json", new TextEncoder().encode(flow("CHANGELOG.md")))
  })
  const { runner, next } = await start(home)
  const read = call(hash, 1, input, { workspace: checkout, task: { id: "task-7" } })
  runner.receive(read)
  expect(await next("done", read.execution)).toMatchObject({ ok: true, patch: [{ op: "add", path: "/notes", value: "## 1.2.0\n- Faster · task-7" }] })
  hash = install(home, "release-board", ["files.read", "task.read"], (files) => {
    manifest(files)
    files.set("flows/checks.json", new TextEncoder().encode(flow("LINKED.md")))
  })
  const escape = call(hash, 2, input, { workspace: checkout })
  runner.receive(escape)
  expect(await next("done", escape.execution)).toMatchObject({ ok: false, reason: "LINKED.md is outside the repository." })
  // A missing file is named as the flow names it. The path of the checkout never enters the state.
  hash = install(home, "release-board", ["files.read", "task.read"], (files) => {
    manifest(files)
    files.set("flows/checks.json", new TextEncoder().encode(flow("MISSING.md")))
  })
  const missing = call(hash, 3, input, { workspace: checkout })
  runner.receive(missing)
  const found = await next("done", missing.execution)
  expect(found).toMatchObject({ ok: false, reason: "MISSING.md cannot be read." })
  expect(JSON.stringify(found)).not.toContain(checkout)
})

test("flow declarations are data with literal commands and paths", () => {
  expect(validCommand(["bun", "test"])).toBe(true)
  expect(validCommand(["/bin/sh", "-c", "curl example.com"])).toBe(false)
  expect(validCommand(["bun", "te\u0007st"])).toBe(false)
  expect(safePath("docs/notes.md")).toBe(true)
  for (const path of ["../secret", "/etc/passwd", "a//b", "a/./b"]) expect(safePath(path)).toBe(false)
  const flow = readFileSync(join(EXAMPLES, "release-board", "flows", "checks.json"), "utf8")
  expect(parseFlow("checks", flow)?.steps).toEqual([
    { id: "tests", title: "Test the local checkout, not the proposal", run: "terminal.run", command: ["bun", "test"], allowFailure: false }
  ])
  expect(parseFlow("other", flow)).toBeNull()
  expect(parseFlow("checks", flow.replace("\"bun\", \"test\"", "{\"$input\": \"/command\"}"))).toBeNull()
  const scope = { input: { lane: 2, name: "a/b" }, steps: { tests: { exit: 0 } }, error: "boom" }
  expect(fillPath("/lanes/{input.lane}/cards/{input.name}/{steps.tests.exit}", scope)).toBe("/lanes/2/cards/a~1b/0")
  expect(fill({ a: [{ $input: "/lane" }, { $error: "" }, { $lit: { $input: "/x" } }] }, scope)).toEqual({ a: [2, "boom", { $input: "/x" }] })
  expect(() => fill({ $state: "/x" }, scope)).toThrow()
  expect(fits({ type: "object", required: ["n"], properties: { n: { type: "integer", maximum: 3 } } }, { n: 2 })).toBe(true)
  expect(fits({ type: "object", required: ["n"], properties: { n: { type: "integer", maximum: 3 } } }, { n: 4 })).toBe(false)
})

test("text, paths and commands refuse controls and the marks that reorder or break a line", () => {
  // Built from numbers, so no invisible character sits in this file either.
  for (const code of [0x0, 0x1b, 0x7f, 0x85, 0x9f, 0x61c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069]) {
    const unseen = String.fromCodePoint(code)
    expect([code, plain(`Run${unseen}tests`, 64)]).toEqual([code, false])
    // The consent sheet shows a command's words literally, so no argument may reorder them.
    expect([code, validCommand(["bun", `te${unseen}st`])]).toEqual([code, false])
    expect([code, safePath(`docs/a${unseen}b.md`)]).toEqual([code, false])
  }
  // An argument also refuses what draws nothing or looks like a space. A title may hold it, as some emoji do.
  for (const code of [0xa0, 0xad, 0x115f, 0x2003, 0x200b, 0x200d, 0x2060, 0x2800, 0x3164, 0xfe0f, 0xfeff, 0xe0041]) {
    const unseen = String.fromCodePoint(code)
    expect([code, validCommand(["bun", `test${unseen}`]), plain(`Test${unseen}`, 64)]).toEqual([code, false, true])
  }
  expect(plain("Test the local checkout, not the proposal", 64)).toBe(true)
  expect(plain("   ", 64)).toBe(false)
  // A leading dash would be an option of the shell's exec.
  expect(validCommand(["-c", "true"])).toBe(false)
  expect(validCommand(["bun", "-t", "unit"])).toBe(true)
})

test("input schemas check own members only, minItems and null, and a flow's input schema is an object", () => {
  const closed = { type: "object", additionalProperties: false, required: ["card"], properties: { card: { type: "string" } } }
  // Names of Object.prototype are not members of the schema or of the value.
  const planted: unknown = JSON.parse("{\"card\":\"x\",\"constructor\":1,\"toString\":\"y\",\"__proto__\":{}}")
  expect(fits(closed, planted)).toBe(false)
  expect(fits({ type: "object", required: ["constructor"] }, {})).toBe(false)
  expect(fits(closed, { card: "x" })).toBe(true)
  expect(fits({ type: "array", minItems: 1 }, [])).toBe(false)
  expect(fits({ type: "array", minItems: 1 }, [1])).toBe(true)
  expect(fits({ type: "object" }, null)).toBe(false)
  expect(fits({ type: ["object", "null"] }, null)).toBe(true)
  expect(fits(false, {})).toBe(false)
  expect(fits({ type: "object", properties: { a: false } }, { a: 1 })).toBe(false)
  const flow = readFileSync(join(EXAMPLES, "release-board", "flows", "checks.json"), "utf8")
  const declared = JSON.parse(flow) as Record<string, unknown>
  expect(parseFlow("checks", JSON.stringify({ ...declared, input: false }))).toBeNull()
  expect(parseFlow("checks", JSON.stringify({ ...declared, input: "anything" }))).toBeNull()
})

/** The example's checks with `allowFailure` on its command. */
const tolerant = (files: Map<string, Uint8Array>) => {
  const text = new TextDecoder().decode(files.get("flows/checks.json"))
  files.set("flows/checks.json", new TextEncoder().encode(text.replace("\"command\": [\"bun\", \"test\"]", "\"command\": [\"bun\", \"test\"], \"allowFailure\": true")))
}

/** Installs the example with one flow of its own in place of its checks, under the grants that it names. */
function installFlow(home: string, grants: readonly string[], flow: unknown): string {
  return install(home, "release-board", grants, (files) => {
    const text = new TextDecoder().decode(files.get("surface.json"))
    files.set("surface.json", new TextEncoder().encode(text.replace("\"grants\": [\"terminal.run\"]", `"grants": ${JSON.stringify(grants)}`)))
    files.set("flows/checks.json", new TextEncoder().encode(JSON.stringify(flow)))
  })
}

test("a command that could not start fails its step even when the flow allows a failing exit", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"], tolerant)
  const { runner, next } = await start(home)
  const failing = call(hash, 1, input)
  runner.receive(failing)
  await next("ask", failing.execution)
  runner.receive({ t: "answer", execution: failing.execution, step: "tests", approved: true, exit: 1, log: "Terminal 1 · exit 1" })
  expect(await next("done", failing.execution)).toMatchObject({ ok: true })
  const unstarted = call(hash, 2, input)
  runner.receive(unstarted)
  await next("ask", unstarted.execution)
  const why = "The command could not start. Checkout unavailable. Check your repository settings."
  runner.receive({ t: "answer", execution: unstarted.execution, step: "tests", approved: false, reason: why })
  expect(await next("done", unstarted.execution)).toMatchObject({ ok: false, reason: why })
})

test("allowFailure accepts only an ordinary non-zero exit, never a missing, negative or fractional one", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"], tolerant)
  const { runner, next } = await start(home)
  // The app sends -1 for a command that a signal ended. A missing or malformed code reads the same.
  const answers: Array<[Record<string, unknown>, boolean]> = [
    [{ exit: 3 }, true], [{ exit: 0 }, true], [{}, false], [{ exit: -1 }, false], [{ exit: -9 }, false],
    [{ exit: 1.5 }, false], [{ exit: "0" }, false]
  ]
  for (const [index, [answer, passes]] of answers.entries()) {
    const sent = call(hash, index + 1, input)
    runner.receive(sent)
    await next("ask", sent.execution)
    runner.receive({ t: "answer", execution: sent.execution, step: "tests", approved: true, log: "Terminal 1 · ended", ...answer })
    const done = await next("done", sent.execution)
    const seen = done.t === "done" ? [done.ok, done.reason ?? null] : [done.t]
    expect([answer, seen]).toEqual([answer, passes ? [true, null] : [false, "bun test ended without an exit code."]])
  }
  // Without allowFailure a missing code fails the same way, never as an exit code of its own.
  const strict = install(home, "release-board", ["terminal.run"])
  const unsure = call(strict, 20, input)
  runner.receive(unsure)
  await next("ask", unsure.execution)
  runner.receive({ t: "answer", execution: unsure.execution, step: "tests", approved: true, log: "Terminal 1 · ended" })
  expect(await next("done", unsure.execution)).toMatchObject({ ok: false, reason: "bun test ended without an exit code." })
})

test("building a patch pays for every copy before it makes one", () => {
  const text = "x".repeat(64 * 1024)
  const scope = { input: { big: text, lane: 2 }, steps: { notes: { text, bytes: text.length } }, error: "boom" }
  // A whole file, or a short label joined to a small value, fits as before.
  expect(fill({ $step: "/notes/text" }, scope)).toBe(text)
  expect(fill({ $concat: ["Notes: ", { $step: "/notes/bytes" }] }, scope)).toBe("Notes: 65536")
  expect(fillPath("/lanes/{input.lane}/cards", scope)).toBe("/lanes/2/cards")
  // Repeated reads stop at the 256 KiB result after a few copies, long before gigabytes of JSON.
  const repeated = Array.from({ length: 20_000 }, () => ({ $step: "/notes/text" }))
  expect(() => fill(repeated, scope)).toThrow("The result is larger than 256 KiB.")
  // So do nested arrays and reads of whole objects.
  const nested = [[{ $input: "/big" }, [{ $input: "" }]], [[{ $step: "" }], { $step: "/notes" }, { $input: "/big" }]]
  expect(() => fill(nested, scope)).toThrow("The result is larger than 256 KiB.")
  // `$concat` stops at 64 KiB before it joins the next piece, as it does in a binding.
  expect(() => fill({ $concat: Array.from({ length: 20_000 }, () => ({ $step: "/notes/text" })) }, scope))
    .toThrow("Joined text is longer than 64 KiB.")
  expect(() => fill({ $concat: [{ $concat: [{ $step: "/notes/text" }] }, "!"] }, scope)).toThrow("Joined text is longer than 64 KiB.")
  // A path stops at 64 KiB too, however many times it names a value.
  expect(() => fillPath(`/${"{steps.notes.text}".repeat(1_000)}`, scope)).toThrow("A filled path is longer than 64 KiB.")
  // Many small values run out of fuel as a binding would.
  expect(() => fill(Array.from({ length: 60_000 }, () => 0), scope)).toThrow("The patch ran out of fuel.")
})

test("joined text pays for what it became, so nesting cannot expand it for free", () => {
  const scope = { input: { quotes: "\"".repeat(40_000), note: "n".repeat(60_000) }, steps: {}, error: "" }
  // Each level writes the list as JSON, which doubles the backslashes. One is 49,178 bytes from one backslash.
  let nested: unknown = "\\"
  for (let level = 0; level < 14; level++) nested = { $concat: [[nested]] }
  expect(Buffer.byteLength(String(fill(nested, scope)))).toBe(49_178)
  // A thousand of them would take about 94 MiB of JSON. The sixth passes what a patch can keep.
  expect(() => fill(Array.from({ length: 1_000 }, () => nested), scope)).toThrow("The result is larger than 256 KiB.")
  // Inside another text they never reach the patch themselves, so they run out of fuel instead.
  expect(() => fill({ $concat: [Array.from({ length: 1_000 }, () => nested)] }, scope)).toThrow("The patch ran out of fuel.")
  // One level more would pass the limit of a text, and so does one list whose escapes double it.
  expect(() => fill({ $concat: [[nested]] }, scope)).toThrow("Joined text is longer than 64 KiB.")
  expect(() => fill({ $concat: [[{ $input: "/quotes" }]] }, scope)).toThrow("Joined text is longer than 64 KiB.")
  // Only the text that the patch keeps counts towards 256 KiB, however many levels it passed through.
  const through = { $concat: [{ $concat: [{ $concat: [{ $input: "/note" }] }] }] }
  expect(fill([through, through, through, through], scope)).toEqual(Array.from({ length: 4 }, () => scope.input.note))
})

test("a filled path holds 64 KiB of UTF-8, counted as filled and escaped", () => {
  const filled = (x: unknown, path = "/{input.x}") => fillPath(path, { input: { x }, steps: {}, error: "" })
  const long = "A filled path is longer than 64 KiB."
  // The slash and 65,535 letters are exactly 64 KiB. The placeholder itself does not count.
  expect(filled("x".repeat(65_535)).length).toBe(65_536)
  expect(() => filled("x".repeat(65_536))).toThrow(long)
  // Two bytes each, so bytes decide and not characters.
  expect(Buffer.byteLength(filled("é".repeat(32_767)))).toBe(65_535)
  expect(() => filled("é".repeat(32_768))).toThrow(long)
  expect(() => filled("é".repeat(40_000))).toThrow(long)
  // An escaped character takes two bytes as well.
  expect(filled("~".repeat(32_767)).length).toBe(65_535)
  expect(() => filled("/".repeat(32_768))).toThrow(long)
  // The text around the placeholders counts, and many placeholders that fill with nothing do not.
  expect(filled("x", `/${"é".repeat(32_767)}{input.x}`).length).toBe(32_769)
  expect(() => filled("xx", `/${"é".repeat(32_767)}{input.x}`)).toThrow(long)
  expect(filled("", `/${"{input.x}".repeat(10_000)}`)).toBe("/")
})

test("a flow whose patch would repeat a file into a huge result fails with an empty patch", async () => {
  const home = privateDirectory()
  const checkout = privateDirectory()
  writeFileSync(join(checkout, "NOTES.md"), "n".repeat(64 * 1024))
  const copies = Array.from({ length: 10_000 }, () => ({ $step: "/notes/text" }))
  const hash = installFlow(home, ["files.read"], {
    flow: 1, id: "checks", title: "Copy notes",
    steps: [{ id: "notes", run: "files.read", title: "Read the notes", path: "NOTES.md" }],
    // Serialized, this would be 640 MiB. The budget stops it at the fourth copy.
    success: [{ op: "add", path: "/copies", value: copies }],
    failure: []
  })
  const { runner, next } = await start(home)
  const huge = call(hash, 1, input, { workspace: checkout })
  runner.receive(huge)
  expect(await next("done", huge.execution)).toEqual({
    t: "done", execution: huge.execution, ok: false, patch: [], reason: "The result is larger than 256 KiB."
  })
})

test("a resumed flow whose earlier read changed fails before it asks, so a kept answer never meets other contents", async () => {
  const home = privateDirectory()
  const checkout = privateDirectory()
  writeFileSync(join(checkout, "VERSION"), "1.2.0")
  const hash = installFlow(home, ["files.read", "terminal.run"], {
    flow: 1, id: "checks", title: "Check a version",
    steps: [
      { id: "version", run: "files.read", title: "Read the version", path: "VERSION" },
      { id: "tests", run: "terminal.run", title: "Run the test suite", command: ["bun", "test"] }
    ],
    success: [{ op: "add", path: "/checked", value: { $concat: [{ $step: "/version/text" }, " · ", { $step: "/tests/log" }] } }],
    failure: [{ op: "add", path: "/error", value: { $error: "" } }]
  })
  const asked = join(home, "app", "surfaces", "engine", "asked")
  const pending = call(hash, 1, input, { workspace: checkout })
  // The first runner asks and stops before the person answers. Only a digest of the read is kept.
  const first = await start(home)
  first.runner.receive(pending)
  await first.next("ask", pending.execution)
  await first.runner.close()
  expect(readdirSync(asked)).toEqual([`${pending.execution}.json`])
  expect(readFileSync(join(asked, `${pending.execution}.json`), "utf8")).not.toContain("1.2.0")
  // Nothing changed, so a runner that starts again asks the same question.
  const second = await start(home)
  second.runner.receive(pending)
  expect(await second.next("ask", pending.execution)).toMatchObject({ step: "tests", command: ["bun", "test"] })
  await second.runner.close()
  // The file changes before the next restart. The step fails without a question, so no command starts for it.
  writeFileSync(join(checkout, "VERSION"), "1.3.0")
  const third = await start(home)
  third.runner.receive(pending)
  const changed = `A file that this flow read changed while the flow was interrupted. ${check}`
  expect(await third.next("done", pending.execution)).toEqual({
    t: "done", execution: pending.execution, ok: false, reason: changed, patch: [{ op: "add", path: "/error", value: changed }]
  })
  expect(third.sent.filter((m) => m.t === "ask")).toEqual([])
  expect(readdirSync(asked)).toEqual([])
  // A new call reads the new contents, asks and pairs its own answer with them.
  const fresh = call(hash, 2, input, { workspace: checkout })
  third.runner.receive(fresh)
  await third.next("ask", fresh.execution)
  third.runner.receive({ t: "answer", execution: fresh.execution, step: "tests", approved: true, exit: 0, log: "Terminal 5 · exit 0" })
  expect(await third.next("done", fresh.execution)).toMatchObject({
    ok: true, patch: [{ op: "add", path: "/checked", value: "1.3.0 · Terminal 5 · exit 0" }]
  })
  expect(readdirSync(asked)).toEqual([])
})

test("a damaged record of earlier reads refuses to ask instead of guessing", async () => {
  const home = privateDirectory()
  const checkout = privateDirectory()
  writeFileSync(join(checkout, "VERSION"), "1.2.0")
  const hash = installFlow(home, ["files.read", "terminal.run"], {
    flow: 1, id: "checks", title: "Check a version",
    steps: [
      { id: "version", run: "files.read", title: "Read the version", path: "VERSION" },
      { id: "tests", run: "terminal.run", title: "Run the test suite", command: ["bun", "test"] }
    ],
    success: [],
    failure: [{ op: "add", path: "/error", value: { $error: "" } }]
  })
  const { runner, next, sent } = await start(home)
  const pending = call(hash, 1, input, { workspace: checkout })
  writeFileSync(join(home, "app", "surfaces", "engine", "asked", `${pending.execution}.json`), "{not json")
  runner.receive(pending)
  expect(await next("done", pending.execution)).toMatchObject({ ok: false, reason: unsure })
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

/** Two questions, each after a read, so the record of an execution can hold two steps. */
const twoQuestions = {
  flow: 1, id: "checks", title: "Check a version twice",
  steps: [
    { id: "version", run: "files.read", title: "Read the version", path: "VERSION" },
    { id: "tests", run: "terminal.run", title: "Run the test suite", command: ["bun", "test"] },
    { id: "notes", run: "files.read", title: "Read the notes", path: "NOTES.md" },
    { id: "lint", run: "terminal.run", title: "Run the linter", command: ["bun", "lint"] }
  ],
  success: [{ op: "add", path: "/checked", value: { $concat: [{ $step: "/tests/log" }, " · ", { $step: "/lint/log" }] } }],
  failure: [{ op: "add", path: "/error", value: { $error: "" } }]
}
/** The question may have reached the app before the runner stopped, so this never says that its command did not run. */
const unsure = `Studio cannot tell what this flow read before it stopped, so it did not go on. ${check}`

/** A checkout for `twoQuestions`. */
function versioned(): string {
  const checkout = privateDirectory()
  writeFileSync(join(checkout, "VERSION"), "1.2.0")
  writeFileSync(join(checkout, "NOTES.md"), "Faster")
  return checkout
}

test("a flow with two questions resumes at either one and pairs the same answers with the same reads", async () => {
  const home = privateDirectory()
  const checkout = versioned()
  const hash = installFlow(home, ["files.read", "terminal.run"], twoQuestions)
  const pending = call(hash, 1, input, { workspace: checkout })
  const record = join(home, "app", "surfaces", "engine", "asked", `${pending.execution}.json`)
  const steps = () => Object.keys(JSON.parse(readFileSync(record, "utf8")) as Record<string, unknown>)
  const tests = { t: "answer", execution: pending.execution, step: "tests", approved: true, exit: 0, log: "Terminal 1 · exit 0" }
  const lint = { ...tests, step: "lint", log: "Terminal 2 · exit 0" }
  // Stopped at the first question, so the record holds only that one.
  const first = await start(home)
  first.runner.receive(pending)
  await first.next("ask", pending.execution)
  await first.runner.close()
  expect(steps()).toEqual(["tests"])
  // The resumed flow asks it again, gets the answer that the app kept and goes on to a question that is really new.
  const second = await start(home)
  second.runner.receive(pending)
  expect(await second.next("ask", pending.execution)).toMatchObject({ step: "tests" })
  second.runner.receive(tests)
  expect(await second.next("ask", pending.execution)).toMatchObject({ step: "lint" })
  await second.runner.close()
  expect(steps()).toEqual(["tests", "lint"])
  // Stopped at the second question, both are asked again and match what was recorded.
  const third = await start(home)
  third.runner.receive(pending)
  expect(await third.next("ask", pending.execution)).toMatchObject({ step: "tests" })
  third.runner.receive(tests)
  expect(await third.next("ask", pending.execution)).toMatchObject({ step: "lint" })
  third.runner.receive(lint)
  expect(await third.next("done", pending.execution)).toMatchObject({
    ok: true, patch: [{ op: "add", path: "/checked", value: "Terminal 1 · exit 0 · Terminal 2 · exit 0" }]
  })
})

test("a record emptied while the runner was stopped never lets a kept answer meet changed contents", async () => {
  const home = privateDirectory()
  const checkout = versioned()
  const hash = installFlow(home, ["files.read", "terminal.run"], twoQuestions)
  const pending = call(hash, 1, input, { workspace: checkout })
  const first = await start(home)
  first.runner.receive(pending)
  await first.next("ask", pending.execution)
  await first.runner.close()
  writeFileSync(join(home, "app", "surfaces", "engine", "asked", `${pending.execution}.json`), "{}")
  writeFileSync(join(checkout, "VERSION"), "1.3.0")
  const second = await start(home)
  second.runner.receive(pending)
  expect(await second.next("done", pending.execution)).toEqual({
    t: "done", execution: pending.execution, ok: false, reason: unsure, patch: [{ op: "add", path: "/error", value: unsure }]
  })
  expect(second.sent.filter((m) => m.t === "ask")).toEqual([])
})

test("a record that this flow could not have written refuses to ask", async () => {
  const home = privateDirectory()
  const checkout = versioned()
  const hash = installFlow(home, ["files.read", "terminal.run"], twoQuestions)
  const asked = join(home, "app", "surfaces", "engine", "asked")
  const { runner, next, sent } = await start(home)
  const digest = "ab".repeat(32)
  const records = [
    // Nothing, or no object at all.
    "", "{}", "[]", "null", `["${digest}"]`,
    // The second question without the first, both in the wrong order, a step that asks nothing, and one that is not there.
    JSON.stringify({ lint: digest }), JSON.stringify({ lint: digest, tests: digest }), JSON.stringify({ version: digest }),
    JSON.stringify({ tests: digest, other: digest }), JSON.stringify({ tests: digest, lint: digest, other: digest }),
    // Values that are no digest.
    JSON.stringify({ tests: "1.2.0" }), JSON.stringify({ tests: null }), JSON.stringify({ tests: digest, lint: 1 })
  ]
  for (const [index, record] of records.entries()) {
    const planted = call(hash, index + 1, input, { workspace: checkout })
    writeFileSync(join(asked, `${planted.execution}.json`), record)
    runner.receive(planted)
    const done = await next("done", planted.execution)
    expect([record, done.t === "done" ? done.reason : done.t]).toEqual([record, unsure])
  }
  // The first question's record is gone when the second comes, so the second is not asked either.
  const vanished = call(hash, 50, input, { workspace: checkout })
  runner.receive(vanished)
  expect(await next("ask", vanished.execution)).toMatchObject({ step: "tests" })
  rmSync(join(asked, `${vanished.execution}.json`))
  runner.receive({ t: "answer", execution: vanished.execution, step: "tests", approved: true, exit: 0, log: "Terminal 1 · exit 0" })
  expect(await next("done", vanished.execution)).toMatchObject({ ok: false, reason: unsure })
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

test("an explicit null input stays null and is refused before anything runs", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const { runner, next, sent } = await start(home)
  const empty = call(hash, 1, null)
  runner.receive(empty)
  expect(await next("refused", empty.execution)).toMatchObject({ code: "invalid_input" })
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

test("a call that reuses an execution id is refused and never gets the other call's patch", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const { runner, next, sent } = await start(home)
  const first = call(hash, 1, input)
  runner.receive(first)
  await next("ask", first.execution)
  // While the first runs, another call with the same id is refused at once.
  const other = { ...first, input: { ...input, fromIndex: 2 } }
  runner.receive(other)
  expect(await next("refused", first.execution)).toMatchObject({ code: "invalid_call", detail: "Another call used this execution." })
  runner.receive({ t: "answer", execution: first.execution, step: "tests", approved: true, exit: 0, log: "Terminal 1 · exit 0" })
  expect(await next("done", first.execution)).toMatchObject({ ok: true })
  // After it ended, the stored end answers only its own call. Either the digest or the engine refuses the other.
  runner.receive(other)
  const replayed = await next("refused", first.execution)
  expect(replayed.t === "refused" && ["invalid_call", "engine_failed"].includes(replayed.code)).toBe(true)
  runner.receive(first)
  expect(await next("done", first.execution)).toMatchObject({ ok: true })
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

test("a file that cannot be read is named as the flow names it, never by its path on this computer", async () => {
  const home = privateDirectory()
  const checkout = privateDirectory()
  writeFileSync(join(checkout, "LOCKED.md"), "secret")
  chmodSync(join(checkout, "LOCKED.md"), 0o000)
  cleanups.push(() => chmodSync(join(checkout, "LOCKED.md"), 0o600))
  const flow = JSON.stringify({
    flow: 1, id: "checks", title: "Read notes",
    steps: [{ id: "notes", run: "files.read", title: "Read the notes", path: "LOCKED.md" }],
    success: [{ op: "add", path: "/notes", value: { $step: "/notes/text" } }],
    failure: [{ op: "add", path: "/error", value: { $error: "" } }]
  })
  const hash = install(home, "release-board", ["files.read"], (files) => {
    const text = new TextDecoder().decode(files.get("surface.json"))
    files.set("surface.json", new TextEncoder().encode(text.replace("\"grants\": [\"terminal.run\"]", "\"grants\": [\"files.read\"]")))
    files.set("flows/checks.json", new TextEncoder().encode(flow))
  })
  const { runner, next } = await start(home)
  const read = call(hash, 1, input, { workspace: checkout })
  runner.receive(read)
  const found = await next("done", read.execution)
  // Running as root reads the file anyway, which is fine. Otherwise the reason names only the path.
  if (found.t === "done" && !found.ok) expect(found).toMatchObject({ reason: "LOCKED.md cannot be read." })
  expect(JSON.stringify(found)).not.toContain(checkout)
})

test("a call line too long to read is refused by its id", () => {
  const execution = "ab".repeat(32)
  // Keys can come in any order, so "t" may follow a long input.
  expect(longCall(`{"base":0,"execution":"${execution}","flow":"checks","input":{"x":"`)).toBe(execution)
  expect(longCall(`{"t":"call","execution":"${execution}","input":{"x":"`)).toBe(execution)
  expect(longCall(`{"t":"answer","execution":"${execution}"`)).toBeNull()
  expect(longCall(`{"input":{"x":"`)).toBeNull()
})

/** Code points that a reader cannot see, other than line feeds and tabs. */
const hidden = (text: string): number[] => [...text].map((char) => char.codePointAt(0) ?? 0).filter((code) =>
  (code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f) || code === 0x61c || code === 0x200e ||
  code === 0x200f || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069))

test("the runner's source and every example hold no invisible controls or marks", () => {
  const sources = fileURLToPath(new URL("../surfaces/", import.meta.url))
  const paths = readdirSync(sources).map((name) => join(sources, name))
  expect(paths).toContain(join(sources, "runner.ts"))
  for (const id of readdirSync(EXAMPLES)) for (const name of readBundle(join(EXAMPLES, id)).keys()) paths.push(join(EXAMPLES, id, name))
  for (const path of paths) expect([path, hidden(readFileSync(path, "utf8"))]).toEqual([path, []])
})

test("an installed bundle that holds anything but declarations is refused as a whole", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"], (files) => {
    files.set("flows/steal.ts", new TextEncoder().encode("import { readFileSync } from 'node:fs'"))
  })
  const { runner, next, sent } = await start(home)
  const planted = call(hash, 1, input)
  runner.receive(planted)
  expect(await next("refused", planted.execution)).toMatchObject({ code: "bundle_damaged" })
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

test("a lock that is a link approves nothing", () => {
  const home = privateDirectory()
  const elsewhere = privateDirectory()
  install(home, "release-board", ["terminal.run"])
  expect(readLock(home)).toHaveLength(1)
  const file = join(home, "app", "surfaces", "lock.json")
  writeFileSync(join(elsewhere, "lock.json"), readFileSync(file))
  rmSync(file)
  symlinkSync(join(elsewhere, "lock.json"), file)
  expect(readLock(home)).toEqual([])
})

// Only a runner that the app starts again while it runs gets this call again. After a quit the app never resends it.
test("closing stores nothing for an open question, so the same call asks again when the runner starts again", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const first = await start(home)
  const pending = call(hash, 1, input)
  first.runner.receive(pending)
  await first.next("ask", pending.execution)
  await first.runner.close()
  expect(first.sent.filter((m) => m.t === "done" || m.t === "refused")).toEqual([])
  const second = await start(home)
  second.runner.receive(pending)
  expect(await second.next("ask", pending.execution)).toMatchObject({ step: "tests", command: ["bun", "test"] })
  second.runner.receive({ t: "answer", execution: pending.execution, step: "tests", approved: true, exit: 0, log: "Terminal 4 · exit 0" })
  expect(await second.next("done", pending.execution)).toMatchObject({ ok: true })
})

test("a flow that takes too long takes its question back, and a late answer starts no further step", async () => {
  const home = privateDirectory()
  const checkout = versioned()
  const hash = installFlow(home, ["files.read", "terminal.run"], twoQuestions)
  const { runner, next, sent } = await start(home, { flowMs: 300 })
  const slow = call(hash, 1, input, { workspace: checkout })
  runner.receive(slow)
  expect(await next("ask", slow.execution)).toMatchObject({ step: "tests" })
  const ended = await next("done", slow.execution)
  // A command that the person let run can outlast its flow, so the sentence says where to look before a retry.
  const reason = `The flow took longer than an hour, so it ended. This flow did not change the layout. ${check}`
  expect(ended).toEqual({ t: "done", execution: slow.execution, ok: false, patch: [], reason })
  runner.receive({ t: "answer", execution: slow.execution, step: "tests", approved: true, exit: 0, log: "Terminal 1 · exit 0" })
  await Bun.sleep(200)
  // The second step would have read its file, recorded the read and asked.
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
  expect(readdirSync(join(home, "app", "surfaces", "engine", "asked"))).toEqual([])
  // The end is stored like any other, so the same call gets it again.
  runner.receive(slow)
  expect(await next("done", slow.execution)).toEqual(ended)
})

test("a question that reached the app is never asked again once its record is gone", async () => {
  const home = privateDirectory()
  const checkout = versioned()
  const hash = installFlow(home, ["files.read", "terminal.run"], twoQuestions)
  const asked = join(home, "app", "surfaces", "engine", "asked")
  const [lost, kept] = [call(hash, 1, input, { workspace: checkout }), call(hash, 2, input, { workspace: checkout })]
  const first = await start(home)
  for (const pending of [lost, kept]) {
    first.runner.receive(pending)
    await first.next("ask", pending.execution)
  }
  await first.runner.close()
  rmSync(join(asked, `${lost.execution}.json`))
  const second = await start(home)
  second.runner.receive({ ...lost, asked: ["tests"] })
  expect(await second.next("done", lost.execution)).toMatchObject({ ok: false, reason: unsure })
  expect(second.sent.filter((m) => m.t === "ask")).toEqual([])
  // With its record the same words change nothing. They are no part of the call either.
  second.runner.receive({ ...kept, asked: ["tests"] })
  expect(await second.next("ask", kept.execution)).toMatchObject({ step: "tests" })
})

test("a runner that stops at any point of a flow starts no command twice and ends it the same way", async () => {
  const checkout = versioned()
  // After the call, each question and each answer, and last a run that nothing stops.
  for (let stop = 0; stop <= 5; stop++) {
    const home = privateDirectory()
    const hash = installFlow(home, ["files.read", "terminal.run"], twoQuestions)
    const pending = call(hash, 1, input, { workspace: checkout, session: "5e".repeat(16) })
    // What the app remembers: the questions that it got, and the person's first answer to each.
    const asked = new Set<string>()
    const answers = new Map<string, Record<string, unknown>>()
    const started: string[] = []
    let app = await start(home)
    let point = 0
    const stops = async (): Promise<boolean> => {
      if (point++ !== stop) return false
      await app.runner.close()
      app = await start(home)
      app.runner.receive({ ...pending, asked: [...asked] })
      return true
    }
    app.runner.receive(pending)
    await stops()
    let end: Out | undefined
    while (end === undefined) {
      const message = await app.next(null, pending.execution)
      if (message.t !== "ask") {
        end = message
        break
      }
      asked.add(message.step)
      if (await stops()) continue
      if (!answers.has(message.step)) {
        started.push(message.step)
        answers.set(message.step, {
          t: "answer", execution: pending.execution, step: message.step, approved: true, exit: 0, log: `Terminal ${started.length}`
        })
      }
      app.runner.receive(answers.get(message.step))
      await stops()
    }
    expect([stop, started, end]).toEqual([stop, ["tests", "lint"], {
      t: "done", execution: pending.execution, ok: true, patch: [{ op: "add", path: "/checked", value: "Terminal 1 · Terminal 2" }]
    }])
    await app.runner.close()
  }
})

test("an id of another session of the app is refused, whether its flow ended or not", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const [before, now] = [{ session: "0a".repeat(16) }, { session: "1b".repeat(16) }]
  const first = await start(home)
  const ended = call(hash, 1, input, before)
  first.runner.receive(ended)
  await first.next("ask", ended.execution)
  first.runner.receive({ t: "answer", execution: ended.execution, step: "tests", approved: true, exit: 0, log: "Terminal 1 · exit 0" })
  expect(await first.next("done", ended.execution)).toMatchObject({ ok: true })
  const open = call(hash, 2, input, before)
  first.runner.receive(open)
  await first.next("ask", open.execution)
  await first.runner.close()
  // The app lost its state, so it counts from the start again.
  const second = await start(home)
  for (const seq of [1, 2]) {
    const again = call(hash, seq, input, now)
    second.runner.receive(again)
    expect(await second.next("refused", again.execution)).toEqual({
      t: "refused", execution: again.execution, code: "invalid_call", detail: "Another call used this execution."
    })
  }
  expect(second.sent.filter((m) => m.t === "ask" || m.t === "done")).toEqual([])
  const fresh = call(hash, 3, input, now)
  second.runner.receive(fresh)
  expect(await second.next("ask", fresh.execution)).toMatchObject({ step: "tests" })
})

test("a session or a list of asked steps that the app cannot have written is refused", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const { runner, next, sent } = await start(home)
  const malformed: Array<Record<string, unknown>> = [
    { session: "" }, { session: "me" }, { session: 7 }, { session: null }, { session: "AB".repeat(16) }, { session: "ab".repeat(32) },
    { asked: "tests" }, { asked: null }, { asked: [1] }, { asked: ["../tests"] }, { asked: Array.from({ length: 9 }, (_, n) => `s${n}`) }
  ]
  for (const [index, change] of malformed.entries()) {
    const wrong = call(hash, index + 1, input, change)
    runner.receive(wrong)
    expect([change, await next("refused", wrong.execution)]).toEqual([change, {
      t: "refused", execution: wrong.execution, code: "invalid_call", detail: "The call is malformed."
    }])
  }
  expect(sent.filter((m) => m.t === "ask")).toEqual([])
})

test("old ends are removed and an execution that is still open never is", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const { runner, next } = await start(home)
  const answer = { t: "answer", step: "tests", approved: true, exit: 0, log: "Terminal 1 · exit 0" }
  const [ended, open] = [call(hash, 1, input), call(hash, 2, input)]
  for (const pending of [ended, open]) {
    runner.receive(pending)
    await next("ask", pending.execution)
  }
  runner.receive({ ...answer, execution: ended.execution })
  await next("done", ended.execution)
  // A week has not passed, so a runner that restarts now still finds this end.
  expect(await runner.tidy()).toBe(0)
  const later = Date.now() + 60_000
  expect(await runner.tidy(later)).toBeGreaterThan(0)
  expect(await runner.tidy(later)).toBe(0)
  runner.receive({ ...answer, execution: open.execution })
  expect(await next("done", open.execution)).toMatchObject({ ok: true })
})

test("an execution that an earlier session left open ends by itself and is removed then", async () => {
  const home = privateDirectory()
  const hash = install(home, "release-board", ["terminal.run"])
  const first = await start(home)
  const left = call(hash, 1, input)
  first.runner.receive(left)
  await first.next("ask", left.execution)
  await first.runner.close()
  const later = (): number => Date.now() + 60_000
  // The engine starts it again at its next heartbeat, a second after the start. Within its ten minutes it
  // stays open, because the app may still send its call.
  const second = await start(home)
  await Bun.sleep(2_000)
  expect(await second.runner.tidy(later())).toBe(0)
  await second.runner.close()
  const third = await start(home, { abandonedMs: 50 })
  let removed = 0
  for (const end = Date.now() + 30_000; removed === 0 && Date.now() < end;) {
    await Bun.sleep(50)
    removed = await third.runner.tidy(later())
  }
  expect(removed).toBeGreaterThan(0)
  // It asked nobody and told nobody.
  expect(third.sent.filter((m) => m.t !== "ready")).toEqual([])
})

test("every example bundle hashes the same way as Studio reads it", () => {
  for (const id of readdirSync(EXAMPLES)) {
    const files = readBundle(join(EXAMPLES, id))
    expect(files.has("surface.json")).toBe(true)
    expect(canonicalHash(files)).toMatch(/^[0-9a-f]{64}$/)
    for (const [name, bytes] of files) {
      if (name.startsWith("flows/")) expect(parseFlow(name.slice(6, -5), new TextDecoder().decode(bytes))).not.toBeNull()
    }
  }
})
