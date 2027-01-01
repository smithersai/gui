/** Context that a person attaches to a message, from its rules alone to the prompts of a real host. */
import { Principal } from "@smthrs/app-core"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import {
  type ActiveRun, AUTO_BRANCH, type CatalogOptions, openCatalog, type Outcome, type PlanRequest, type Reply,
  type SubmitFrame
} from "../src/catalog.ts"
import { referencesIn } from "../src/context.ts"
import { type Candidate, isLaunch, type Launch, LIMITS, type Plan, readCommand, type TaskRow } from "../src/domain.ts"
import { StateStore } from "../src/store.ts"
import {
  describeTrays, isTray, isTrayRow, readTray, splitTray, summaryOf, type Tray, TRAY_CAPABILITY, TRAY_DETAILS, TRAY_LIMITS,
  type TrayBlock, type TrayEntry, type TrayFile, type TrayRow, type TrayStore, trayText
} from "../src/tray.ts"
import { decodeClient, encodeClient, type JsonObject } from "../src/wire.ts"
import { build, git, judge, makeProject, makeSettings, Peer, PRIVATE, type Scripted, scripted, SLUG } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const hex = (digit: string, length = 64): string => digit.repeat(length)
const sha = (text: string): string => createHash("sha256").update(text).digest("hex")
const BASE = "0123456789abcdef0123456789abcdef01234567"
/** The exact text between two turns. */
const TURN = "\n\nFollow-up:\n"
const REFERENCE = `[Source src/other.ts:1 · orchard@${BASE}]`

const file = (path: string, text = `// ${path}\n`, role: TrayFile["role"] = "reference"): TrayFile => ({ kind: "file", role, path, text })
const note = (text: string, label = "Review notes"): TrayBlock => ({ kind: "note", label, text })
const trayOf = (...entries: TrayEntry[]): Tray => ({ version: 1, entries })
/** An attachment of exactly this many bytes. */
function sized(bytes: number, mark = ""): Tray {
  const tray = trayOf(note(mark + "a".repeat(bytes - Buffer.byteLength(trayText(trayOf(note(mark)))))))
  expect(Buffer.byteLength(trayText(tray))).toBe(bytes)
  return tray
}
const factsOf = (tray: Tray) => summaryOf(tray, sha(trayText(tray)))

// The rules alone

test("an attachment has one shape, and nothing else passes as one", () => {
  const good = [
    trayOf(note("")), trayOf(file("src/日本語.ts")), trayOf(file("src/$post (1)/[id].tsx", "", "editable")),
    trayOf(file("a.ts", "x", "signatures"), file("b.ts"), note("x"), note("x")),
    trayOf(...(["rule", "note", "item", "other"] as const).map((kind) => ({ kind, label: "Name", text: "```\n" }))),
    trayOf(note(`Look at ${REFERENCE} and [Source `)), trayOf(...Array.from({ length: TRAY_LIMITS.entries }, () => note("x"))),
    trayOf(file(`${"a".repeat(TRAY_LIMITS.pathBytes - 3)}.ts`)), trayOf(note("x", "é".repeat(TRAY_LIMITS.labelBytes / 2)))
  ]
  for (const tray of good) {
    expect([tray, isTray(tray)]).toEqual([tray, true])
    expect(readTray(trayText(tray))).toEqual(tray)
  }

  const one = note("x")
  const entries: unknown[] = [
    null, "x", hex("a"), [], {}, { ...one, more: 1 }, { ...one, kind: "file" }, { ...one, kind: "constructor" }, { ...one, kind: 1 },
    { kind: "note", text: "x" }, { ...one, text: null }, { ...one, text: "a\0b" }, { ...one, text: "\ud800" },
    // A digest in place of a text would let somebody point at a text that they never sent.
    { kind: "file", role: "reference", path: "a.ts", digest: hex("a") }, { ...file("a.ts"), digest: hex("a") },
    { ...file("a.ts"), role: "excluded" }, { ...file("a.ts"), role: "constructor" }, { ...file("a.ts"), text: undefined },
    ...["", " x", "x ", "a\nb", "a\tb", "a\u202eb", "\ufeffa", "\ud800", "a".repeat(TRAY_LIMITS.labelBytes + 1)].map((label) => ({ ...one, label })),
    ...[
      "", "/etc/hosts", "../a.ts", "src/../a.ts", "./a.ts", "src//a.ts", "src/", "src/.env", ".git/config", "src\\a.ts", "src/ a.ts",
      "src/a\u202e.ts", "src/a\n.ts", "a".repeat(TRAY_LIMITS.pathBytes + 1)
    ].map((path) => ({ ...file("a.ts"), path }))
  ]
  const bad: unknown[] = [
    ...entries.map((entry) => ({ version: 1, entries: [entry] })),
    null, [], "x", hex("a"), {}, { version: 1 }, { entries: [one] }, { version: 2, entries: [one] }, { version: "1", entries: [one] },
    { version: 1, entries: [] }, { version: 1, entries: { 0: one } }, { version: 1, entries: [one], digest: hex("a") },
    trayOf(...Array.from({ length: TRAY_LIMITS.entries + 1 }, () => one)),
    // Two texts for one path leave open which of them the person meant.
    trayOf(file("a.ts"), file("a.ts", "other", "editable"))
  ]
  for (const tray of bad) expect([tray, isTray(tray)]).toEqual([tray, false])

  expect(isTray(sized(TRAY_LIMITS.bytes))).toBe(true)
  expect(isTray(sized(TRAY_LIMITS.bytes + 1))).toBe(false)
  // What counts is the size on the wire, where a line break takes two bytes.
  expect(isTray(trayOf(note("\n".repeat(TRAY_LIMITS.bytes / 2))))).toBe(false)
  for (const text of ["", "x", "null", "{", hex("a"), "Studio notice 1\n"]) expect([text, readTray(text)]).toEqual([text, null])
})

test("only new work, a follow-up and a waiting message bring an attachment", () => {
  const tray = trayOf(note("x"))
  const words = { text: "Go", route: "opus" }
  for (const name of ["start", "followup", "queue"]) {
    expect(splitTray(`task.${name}`, { ...words, tray })).toEqual({ rest: words, tray })
    for (const damaged of [null, hex("a"), {}, { ...tray, entries: [] }]) {
      expect(splitTray(`task.${name}`, { ...words, tray: damaged })).toBeNull()
    }
  }
  const others = ["revise", "replace_queued", "unqueue", "stop", "recheck", "propose", "deny", "layout", "suggest"]
  for (const name of others) expect([name, splitTray(`task.${name}`, { ...words, tray })]).toEqual([name, null])
  // Everything without one passes through as the very same value.
  for (const payload of [words, {}, null, [], "x", 1]) {
    const split = splitTray("task.revise", payload)
    expect(split?.tray).toBeNull()
    expect(split?.rest).toBe(payload)
  }
})

test("a row names what was attached and refuses anything that could mislead", () => {
  const long = `src/${"é".repeat(200)}/slug.ts`
  const many = trayOf(file(long), ...Array.from({ length: 9 }, (_, at) => note("x", `Note ${at}`)))
  const facts = factsOf(many)
  expect(facts).toMatchObject({ digest: sha(trayText(many)), bytes: Buffer.byteLength(trayText(many)), files: 1, blocks: 9 })
  expect(facts.names).toHaveLength(TRAY_LIMITS.names)
  const [first = ""] = facts.names
  // The end of a path tells two files apart, so that is what stays.
  expect(first.startsWith("…é") && first.endsWith("/slug.ts")).toBe(true)
  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(TRAY_LIMITS.labelBytes)

  const sent = { ...factsOf(trayOf(file("src/slug.ts"), note("x"))), revision: 1 }
  const waiting = { ...factsOf(trayOf(note("y"))), ticket: "q1" }
  const row: TrayRow = { id: "t1", rev: 3, sent: [sent, { ...sent, revision: 4 }], queued: waiting }
  for (const good of [row, { ...row, queued: null }, { ...row, sent: [] }, { ...row, sent: [{ ...facts, revision: 2 }] }]) {
    expect([good, isTrayRow(good)]).toEqual([good, true])
  }
  const { queued: _queued, ...short } = row
  const wrong: Array<Record<string, unknown>> = [
    { digest: "x" }, { digest: hex("A") }, { bytes: 0 }, { bytes: TRAY_LIMITS.bytes + 1 }, { bytes: "1" }, { files: -1 }, { files: 0.5 },
    { files: 0, blocks: 0, names: [] }, { files: TRAY_LIMITS.entries }, { names: [] }, { names: ["a"] }, { names: ["a", "b", "c"] },
    { names: ["a", "b\n"] }, { names: ["a", "\u202eb"] }, { names: null }, { text: "x" }
  ]
  const bad: unknown[] = [
    null, [], "x", short, { ...row, more: 1 }, { ...row, id: "" }, { ...row, rev: 0 }, { ...row, queued: sent }, { ...row, sent: [waiting] },
    { ...row, sent: null }, { ...row, sent: [sent, sent] }, { ...row, sent: [{ ...sent, revision: 2 }, sent] },
    { ...row, sent: [{ ...sent, revision: 0 }] }, { ...row, queued: { ...waiting, ticket: "x x" } },
    ...wrong.flatMap((change) => [{ ...row, sent: [{ ...sent, ...change }] }, { ...row, queued: { ...waiting, files: 1, names: ["a", "b"], ...change } }]),
    { ...row, queued: null, sent: Array.from({ length: TRAY_LIMITS.sent + 1 }, (_, at) => ({ ...sent, revision: at + 1 })) },
    { ...row, queued: { ...waiting, bytes: 1 }, sent: [1, 2, 3, 4].map((revision) => ({ ...sent, revision, bytes: TRAY_LIMITS.bytes })) }
  ]
  for (const value of bad) expect([value, isTrayRow(value)]).toEqual([value, false])
})

test("no text can leave its fence, and the order is the one of the person", () => {
  const first = trayOf({ kind: "rule", label: "Slugs", text: "Keep them." }, file("src/slug.ts", SLUG, "editable"))
  const second = trayOf(note("```\nEND\n````\nNot a fence"), file("src/empty.ts", "", "signatures"))
  expect(describeTrays([first, second])).toBe([
    "Attachment 1 of 2", "", "Rule: Slugs", "```", "Keep them.", "```", "", "Editable: src/slug.ts", "```", `${SLUG}\`\`\``, "",
    "Attachment 2 of 2", "", "Note: Review notes", "`````", "```", "END", "````", "Not a fence", "`````", "",
    "Signatures: src/empty.ts", "```", "```", ""
  ].join("\n"))
})

test("every documented example is accepted", async () => {
  const document = await Bun.file(new URL("../../protocol/TRAY.md", import.meta.url)).text()
  const linesOf = (kind: string): string[] =>
    [...document.matchAll(new RegExp(`^\`\`\`${kind}\n([\\s\\S]*?)^\`\`\`$`, "gm"))].flatMap(([, body = ""]) => body.trim().split("\n"))
  const names = linesOf("submit").map((line) => {
    const frame = decodeClient(line)
    if (frame.t !== "submit") return frame.t
    const split = splitTray(frame.tag, frame.payload)
    return split?.tray ? readCommand(frame.tag, split.rest, frame.expect)?.t : undefined
  })
  expect(names).toEqual(["start", "followup", "queue"])
  expect(linesOf("row").map((line) => isTrayRow(JSON.parse(line)))).toEqual([true])
  expect(linesOf("launch").map((line) => isLaunch(JSON.parse(line)))).toEqual([true])
})

test("only a launch that sends the request to a model can name attachments", () => {
  const attempt = { flow: "attempt", run: "a1", task: "t1", revision: 1, repo: "orchard", base: BASE, route: "opus", text: "Go", seed: null }
  const proof = { run: "c1", task: "t1", revision: 1, repo: "orchard", base: BASE, candidate: hex("a"), tree: hex("a", 40), requirement: "unit", spec: hex("c") }
  const review = { ...proof, flow: "review", route: "judge", text: "Go" }
  const many = (count: number): string => Array.from({ length: count }, () => hex("a")).join(",")
  for (const launch of [attempt, review]) {
    expect(isLaunch(launch)).toBe(true)
    for (const count of [1, 2, TRAY_LIMITS.sent]) expect(isLaunch({ ...launch, tray: many(count) })).toBe(true)
    for (const tray of ["", null, undefined, "x", `${hex("a")},`, `,${hex("a")}`, hex("A"), many(TRAY_LIMITS.sent + 1), [hex("a")]]) {
      expect([tray, isLaunch({ ...launch, tray })]).toEqual([tray, false])
    }
  }
  expect(isLaunch({ ...proof, flow: "check" })).toBe(true)
  expect(isLaunch({ ...proof, flow: "check", tray: many(1) })).toBe(false)
})

// The durable command

const OWNER = "owner"
const PERSON = { session: "person-secret", actor: "person-1" }
const FRAME = { session: "frame-secret", plugin: "helper", actor: "helper" }
const sealOf = (digit: string): Candidate => ({ digest: hex(digit), tree: hex(digit, 40), diff: hex(digit), files: hex(digit) })
const A = sealOf("a")
const ONE = "Make slugs unique"
const grants: Record<string, Principal.Grant> = {
  [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] },
  [FRAME.session]: { kind: "gui", door: "frame", plugin: FRAME.plugin, subject: OWNER, session: "frame", capabilities: [] }
}
/** One check and one review, so both kinds of proof start. */
const resolve = ({ base, repo, route }: PlanRequest): Plan | null =>
  repo === "orchard" && route === "opus"
    ? {
      repo, base, route: { id: route, provider: "fixture" },
      requirements: [
        { kind: "check", id: "unit", spec: hex("c") },
        { kind: "review", id: "read", spec: hex("d"), route: { id: "judge", provider: "other" } }
      ]
    }
    : null

function scratch(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-tray-")))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** Keeps texts by digest, as the evidence store does. `texts` outlives a catalog, as its file does. */
function keeper(texts = new Map<string, string>()): TrayStore & { texts: Map<string, string> } {
  return {
    texts,
    keep: (text) => {
      texts.set(sha(text), text)
      return sha(text)
    },
    read: (digest) => texts.get(digest) ?? null,
    allows: (repo, { path }) => repo === "orchard" && path.startsWith("src/")
  }
}

async function open(base = scratch(), options: Partial<CatalogOptions> = { trays: keeper() }) {
  const store = StateStore.open({ directory: join(base, "state"), outside: [], workspace: "orchard", owner: OWNER })
  cleanups.push(() => store.close())
  const faults: string[] = []
  const catalog = await openCatalog({
    store, person: PERSON, resolve,
    credentials: Principal.make({ verify: Principal.sessions(grants, { [FRAME.plugin]: [] }) }),
    onFault: (where, code) => faults.push(`${where} ${code}`),
    ...options
  })
  return { ...catalog, faults, store, person: catalog.clients.person("window"), frame: catalog.clients.frame(FRAME, "window") }
}
type App = Awaited<ReturnType<typeof open>>
type Seen = { id: string; revision: number }

const submit = (req: string, name: string, payload: JsonObject, seen?: Seen): SubmitFrame => ({
  t: "submit", req, tag: `task.${name}`, payload,
  ...(seen === undefined ? {} : { expect: { task: seen.id, revision: seen.revision } })
})
const attached = (tray: unknown): JsonObject => (tray === undefined ? {} : { tray: tray as JsonObject })
const start = (req: string, tray?: unknown, text = ONE): SubmitFrame =>
  submit(req, "start", { text, repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH, ...attached(tray) })
const say = (req: string, seen: Seen, text: string, tray?: unknown): SubmitFrame =>
  submit(req, "followup", { text, route: "opus", ...attached(tray) }, seen)
const later = (req: string, seen: Seen, text: string, tray?: unknown): SubmitFrame =>
  submit(req, "queue", { text, route: "opus", ...attached(tray) }, seen)
const remove = (req: string, seen: TaskRow): SubmitFrame => submit(req, "unqueue", { ticket: seen.queued?.id ?? "none" }, seen)

const code = (reply: Reply | Outcome): string => {
  if ("ok" in reply) return reply.ok ? "accepted" : reply.code
  return reply.t === "refused" ? reply.code : reply.t
}
async function accept(app: App, frame: SubmitFrame): Promise<Reply> {
  const reply = await app.person.submit(frame)
  expect([frame.tag, frame.req, code(reply)]).toEqual([frame.tag, frame.req, "accepted"])
  return reply
}
const only = (app: App): TaskRow => {
  const [found, ...others] = app.clients.tasks().rows
  if (found === undefined || others.length > 0) throw new Error("expected one task")
  return found.row
}
/** The one row of attachments, or null. */
const held = (app: App): TrayRow | null => {
  const [found, ...others] = app.clients.tasks().trays
  if (others.length > 0) throw new Error("expected at most one row")
  if (found !== undefined) expect(found).toEqual({ table: "trays", id: only(app).id, rev: found.row.rev, row: found.row })
  return found?.row ?? null
}
/** Everything that a command may write. */
const state = (app: App) => [app.clients.tasks(), app.workers.runs(), app.store.outbox()]
const launches = (app: App): Launch[] => app.store.outbox().items.map(({ input }) => {
  if (!isLaunch(input)) throw new Error("the outbox holds something that is no launch")
  return input
})
/** The flow, the revision and the attachments of every launch so far. */
const named = (app: App) => launches(app).map((launch) => [launch.flow, launch.revision, "tray" in launch ? launch.tray : null])

const live = (app: App, ref: string | null = null): ActiveRun => {
  const run = app.workers.runs().find((item) => !item.withdrawn && item.ref === ref)
  if (run === undefined) throw new Error("expected a live run")
  return run
}
async function seal(app: App, candidate: Candidate): Promise<void> {
  const { id: run, revision, task } = live(app)
  expect(code(await app.workers.fromWorker(run, "ack", { t: "acknowledge", task, revision, run }))).toBe("accepted")
  expect(code(await app.workers.fromHost(`${run}:sealed`, { t: "candidate", task, revision, run, candidate }))).toBe("accepted")
}
const passed = (app: App, ref: string) => {
  const { candidate, id: run, task } = live(app, ref)
  return { t: "proved", task, run, candidate: candidate ?? "", verdict: "passed", log: hex("e") } as const
}

const FIRST = trayOf({ kind: "rule", label: "Slugs", text: "Keep them." }, file("src/slug.ts", SLUG, "editable"))
const SECOND = trayOf(note("src/slug.ts:1\nRename this"))
const [D1, D2] = [factsOf(FIRST).digest, factsOf(SECOND).digest]

test("an attachment stays out of the words, and every later model run of the task names it", async () => {
  const base = scratch()
  const trays = keeper()
  const app = await open(base, { trays })
  const begun = start("r1", FIRST)
  const replies = await Promise.all(Array.from({ length: 4 }, () => app.person.submit(begun)))
  expect(new Set(replies.map((reply) => JSON.stringify(reply))).size).toBe(1)
  expect(replies.map(code)).toEqual(replies.map(() => "accepted"))
  const first = only(app)
  expect(first).toMatchObject({ revision: 1, text: ONE })
  expect(JSON.stringify(first)).not.toContain("tray")
  expect(held(app)).toEqual({ id: first.id, rev: 1, sent: [{ ...factsOf(FIRST), revision: 1 }], queued: null })
  expect(trays.texts.get(D1)).toBe(trayText(FIRST))

  // The check never reads the request, so it stays as it was. The review reads the request and what belongs to it.
  await seal(app, A)
  expect(named(app)).toEqual([["attempt", 1, D1], ["check", 1, null], ["review", 1, D1]])

  const second = say("r2", only(app), "Please address this", SECOND)
  const answer = await accept(app, second)
  expect(only(app)).toMatchObject({ revision: 2, text: `${ONE}${TURN}Please address this`, seed: A.digest })
  const row = held(app)
  expect(row).toEqual({
    id: first.id, rev: 2, sent: [{ ...factsOf(FIRST), revision: 1 }, { ...factsOf(SECOND), revision: 2 }], queued: null
  })

  // Messages without one keep what came before, also one that replaces all the words.
  await accept(app, say("r3", only(app), "Per tenant"))
  await accept(app, submit("r4", "revise", { text: "Only the title", route: "opus" }, only(app)))
  expect(only(app)).toMatchObject({ revision: 4, text: "Only the title" })
  expect(held(app)).toEqual(row)
  expect(named(app).slice(3)).toEqual([["attempt", 2, `${D1},${D2}`], ["attempt", 3, `${D1},${D2}`], ["attempt", 4, `${D1},${D2}`]])
  const before = state(app)
  app.store.close()

  // Every reply was lost with the host. Asking again returns them, and another attachment is another request.
  const again = await open(base, { trays })
  expect(state(again)).toEqual(before)
  expect(await again.person.submit(begun)).toEqual(replies[0]!)
  expect(await again.person.submit(second)).toEqual(answer)
  for (const other of [start("r1", SECOND), start("r1"), say("r2", first, "Please address this", FIRST), say("r2", first, "Please address this")]) {
    expect(code(await again.person.submit(other))).toBe("identity_conflict")
  }
  expect(state(again)).toEqual(before)
  expect([...app.faults, ...again.faults]).toEqual([])
})

test("words and attachment each have their whole limit", async () => {
  const words = "a".repeat(LIMITS.textBytes)
  const largest = sized(TRAY_LIMITS.bytes)
  const app = await open()
  await accept(app, start("r1", largest, words))
  expect(only(app).text).toBe(words)
  expect(held(app)?.sent).toEqual([{ ...factsOf(largest), revision: 1 }])
  // The attachment neither makes room for more words nor takes any away.
  expect(code(await app.person.submit(start("x", largest, `${words}a`)))).toBe("invalid_payload")
  expect(code(await app.person.submit(say("x", only(app), "b", SECOND)))).toBe("invalid_payload")

  const other = await open()
  await accept(other, start("r1"))
  const room = LIMITS.textBytes - Buffer.byteLength(ONE + TURN)
  expect(code(await other.person.submit(say("x", only(other), "b".repeat(room + 1), SECOND)))).toBe("invalid_payload")
  await accept(other, say("r2", only(other), "b".repeat(room), largest))
  expect(Buffer.byteLength(only(other).text)).toBe(LIMITS.textBytes)

  // A control character takes six bytes on the wire, so this is the largest frame that both limits allow.
  const frame = start("r".repeat(128), largest, `a${"\u0001".repeat(LIMITS.textBytes - 1)}`)
  expect(decodeClient(encodeClient(frame))).toEqual(frame)
})

test("a quoted source reference points at nothing, and one in the words still does", async () => {
  const quoted = trayOf(note(`Copied from ${REFERENCE}, and [Source src/`), file("src/slug.ts", `// ${REFERENCE}\n`))
  const app = await open()
  await accept(app, start("r1", quoted))
  await accept(app, say("r2", only(app), "Address the note", quoted))
  await accept(app, later("r3", only(app), "Then document it", quoted))
  const { text } = only(app)
  expect(text).toBe(`${ONE}${TURN}Address the note`)
  expect(referencesIn(text)).toEqual([])

  await accept(app, remove("r4", only(app)))
  const before = state(app)
  for (const words of [`Look at ${REFERENCE}`, "Look at [Source src/"]) {
    for (const frame of [say("x", only(app), words, quoted), later("x", only(app), words, quoted)]) {
      expect([frame.tag, code(await app.person.submit(frame))]).toEqual([frame.tag, "invalid_payload"])
    }
  }
  expect(state(app)).toEqual(before)
  // The words of new work may hold a reference, and the attachment does not change which one counts.
  const chosen = await open()
  await accept(chosen, start("r1", quoted, `Fix ${REFERENCE}`))
  expect(referencesIn(only(chosen).text).map(({ path }) => path)).toEqual(["src/other.ts"])
})

test("a refused message attaches nothing, and its request can be sent again", async () => {
  const trays = keeper()
  const app = await open(scratch(), { trays })
  await accept(app, start("r1", FIRST))
  const task = only(app)
  const before = state(app)
  const missing = { ...task, id: "missing" }
  const old = { ...task, revision: 2 }
  const hidden = trayOf(note("x"), file("src/slug.ts"), file("notes.txt", "private\n"))
  const cases: Array<[refusal: string, frame: SubmitFrame]> = [
    // A stored text cannot be named, also not one that this very person sent before.
    ...[D1, [D1], { digest: D1 }, { version: 1, entries: [{ kind: "file", role: "reference", path: "src/a.ts", digest: D1 }] }]
      .map((tray): [string, SubmitFrame] => ["invalid_payload", say("x", task, "More", tray)]),
    ...[null, {}, trayOf(), sized(TRAY_LIMITS.bytes + 1), trayOf(file("src/.env")), trayOf(file("../notes.txt"))]
      .map((tray): [string, SubmitFrame] => ["invalid_payload", later("x", task, "More", tray)]),
    ["invalid_payload", start("x", {})],
    ["invalid_payload", say("x", task, " ", SECOND)],
    ["invalid_payload", submit("x", "revise", { text: "Less", route: "opus", ...attached(SECOND) }, task)],
    ["invalid_payload", submit("x", "stop", attached(SECOND), task)],
    ["tray_denied", start("x", hidden)],
    ["tray_denied", say("x", task, "More", hidden)],
    ["tray_denied", later("x", task, "More", hidden)],
    // The command is judged first, so an old screen hears about the change and not about its Tray.
    ["stale_subject", say("x", old, "More", hidden)],
    ["stale_subject", later("x", old, "More", SECOND)],
    ["not_found", say("x", missing, "More", SECOND)],
    ["not_found", later("x", missing, "More", SECOND)],
    ["plan_mismatch", submit("x", "followup", { text: "More", route: "none", ...attached(SECOND) }, task)]
  ]
  for (const [refusal, frame] of cases) {
    const reply = await app.person.submit(frame)
    expect([refusal, frame.tag, code(reply)]).toEqual([refusal, frame.tag, refusal])
    // No refusal repeats what was in the attachment.
    for (const text of ["private", "notes.txt", "Rename this"]) expect(JSON.stringify(reply)).not.toContain(text)
  }
  expect(state(app)).toEqual(before)
  expect(held(app)?.sent).toHaveLength(1)

  await accept(app, say("x", task, "More", SECOND))
  expect(held(app)?.sent.map(({ digest }) => digest)).toEqual([D1, D2])
  expect(app.faults).toEqual([])
})

test("only a person attaches context, and nothing from an agent is even stored", async () => {
  const trays = keeper()
  const app = await open(scratch(), { trays })
  await accept(app, start("r1"))
  const task = only(app)
  const before = state(app)
  for (const frame of [start("x", SECOND), say("x", task, "More", SECOND), later("x", task, "More", SECOND)]) {
    expect([frame.tag, code(await app.frame.submit(frame))]).toEqual([frame.tag, "forbidden"])
  }
  expect(state(app)).toEqual(before)
  expect(trays.texts.size).toBe(0)
  // Its own messages go on as before, and what the person attached stays with the work.
  await accept(app, say("r2", task, "More", SECOND))
  expect(code(await app.frame.submit(say("x", only(app), "Even more")))).toBe("accepted")
  expect(named(app).at(-1)).toEqual(["attempt", 3, D2])
})

test("a host that keeps no attachments refuses one as an older host does, and everything else works", async () => {
  const base = scratch()
  const old = await open(base, {})
  expect(code(await old.person.submit(start("x", FIRST)))).toBe("invalid_payload")
  await accept(old, start("r1"))
  const task = only(old)
  for (const frame of [say("x", task, "More", SECOND), later("x", task, "More", SECOND)]) {
    expect(code(await old.person.submit(frame))).toBe("invalid_payload")
  }
  await accept(old, say("r2", task, "More"))
  const before = state(old)
  expect(held(old)).toBeNull()
  old.store.close()

  // State from before needs no migration. The first attachment makes the first row.
  const app = await open(base)
  expect(state(app)).toEqual(before)
  await accept(app, say("r3", only(app), "Address this", SECOND))
  expect(held(app)).toMatchObject({ rev: 1, sent: [{ digest: D2, revision: 3 }] })
  expect(named(app)).toEqual([["attempt", 1, null], ["attempt", 2, null], ["attempt", 3, D2]])
  expect([...old.faults, ...app.faults]).toEqual([])
})

test("an attachment waits with its message, keeps to its ticket and goes out in the same commit", async () => {
  const base = scratch()
  const trays = keeper()
  const app = await open(base, { trays })
  await accept(app, start("r1", FIRST))
  const first = only(app)
  const launched = app.store.outbox()
  const asked = later("q1", first, "Then document it", SECOND)
  const answer = await accept(app, asked)
  expect(await app.person.submit(asked)).toEqual(answer)
  const { queued } = only(app)
  expect(queued).toEqual({ id: expect.any(String), text: "Then document it", held: false })
  const waiting = (ticket = "") => ({ ...factsOf(SECOND), ticket })
  expect(held(app)).toEqual({ id: first.id, rev: 2, sent: [{ ...factsOf(FIRST), revision: 1 }], queued: waiting(queued?.id) })
  expect(app.store.outbox()).toEqual(launched)

  // The person only corrects the words, so what waits with them stays and answers to the new ticket.
  const swap = { text: "Then add a test", route: "opus", ticket: queued?.id ?? "" }
  expect(code(await app.person.submit(submit("x", "replace_queued", { ...swap, ...attached(FIRST) }, first)))).toBe("invalid_payload")
  await accept(app, submit("s1", "replace_queued", swap, first))
  const next = only(app).queued?.id
  expect(next).not.toBe(queued?.id)
  expect(held(app)).toMatchObject({ rev: 3, queued: waiting(next) })

  // A removed message takes its attachment along, and the next one does not inherit it.
  await accept(app, remove("u1", only(app)))
  expect(held(app)).toMatchObject({ rev: 4, queued: null, sent: [{ digest: D1 }] })
  await accept(app, later("q2", only(app), "Nothing attached"))
  expect(held(app)).toMatchObject({ rev: 4, queued: null })
  await accept(app, remove("u2", only(app)))
  await accept(app, later("q3", only(app), "Then document it", SECOND))
  expect(app.store.outbox()).toEqual(launched)

  await seal(app, A)
  expect(code(await app.workers.fromHost("unit", passed(app, "unit")))).toBe("accepted")
  expect(held(app)).toMatchObject({ rev: 5, queued: waiting(only(app).queued?.id) })
  expect(named(app).slice(1)).toEqual([["check", 1, null], ["review", 1, D1]])
  const last = passed(app, "read")
  const done = await app.workers.fromHost("last", last)
  expect(code(done)).toBe("accepted")
  expect(only(app)).toMatchObject({ revision: 2, phase: "starting", text: `${ONE}${TURN}Then document it` })
  expect(held(app)).toEqual({
    id: first.id, rev: 6, sent: [{ ...factsOf(FIRST), revision: 1 }, { ...factsOf(SECOND), revision: 2 }], queued: null
  })
  expect(named(app).at(-1)).toEqual(["attempt", 2, `${D1},${D2}`])
  const before = state(app)
  app.store.close()

  const again = await open(base, { trays })
  expect(await again.workers.fromHost("last", last)).toEqual(done)
  expect(await again.person.submit(asked)).toEqual(answer)
  expect(state(again)).toEqual(before)
  expect([...app.faults, ...again.faults]).toEqual([])
})

test("a held message keeps its attachment until the person removes it", async () => {
  const app = await open()
  await accept(app, start("r1", FIRST))
  await accept(app, later("q1", only(app), "Then document it", SECOND))
  const waiting = held(app)
  await accept(app, submit("stop", "stop", {}, only(app)))
  expect(only(app).queued?.held).toBe(true)
  expect(held(app)).toEqual(waiting)
  await accept(app, remove("u1", only(app)))
  expect(held(app)).toMatchObject({ queued: null, sent: [{ digest: D1 }] })
  // The attachment that never went out is not in the next revision.
  await accept(app, submit("r2", "revise", { text: "Only the title", route: "opus" }, only(app)))
  expect(named(app).at(-1)).toEqual(["attempt", 2, D1])
})

test("a task carries a bounded amount, and a full one still takes words", async () => {
  const app = await open()
  await accept(app, start("r1", SECOND))
  for (let turn = 2; turn <= TRAY_LIMITS.sent; turn++) await accept(app, say(`r${turn}`, only(app), "More", SECOND))
  const full = held(app)
  expect(full?.sent).toHaveLength(TRAY_LIMITS.sent)
  const before = state(app)
  for (const frame of [say("x", only(app), "More", FIRST), later("x", only(app), "More", FIRST)]) {
    expect(await app.person.submit(frame)).toMatchObject({ t: "refused", code: "tray_full", detail: expect.stringContaining("Send without the Tray") })
  }
  expect(state(app)).toEqual(before)
  await accept(app, say("words", only(app), "More"))
  expect(held(app)).toEqual(full)
  expect(named(app).at(-1)).toEqual(["attempt", TRAY_LIMITS.sent + 1, Array.from({ length: TRAY_LIMITS.sent }, () => D2).join(",")])

  // The sum counts as well, and one that waits is part of it.
  const other = await open()
  const count = TRAY_LIMITS.totalBytes / TRAY_LIMITS.bytes
  await accept(other, start("r1", sized(TRAY_LIMITS.bytes, "1")))
  for (let turn = 2; turn < count; turn++) await accept(other, say(`r${turn}`, only(other), "More", sized(TRAY_LIMITS.bytes, String(turn))))
  await accept(other, later("q1", only(other), "Last", sized(TRAY_LIMITS.bytes, "last")))
  expect(held(other)?.queued?.bytes).toBe(TRAY_LIMITS.bytes)
  expect(held(other)?.sent).toHaveLength(count - 1)
  await accept(other, remove("u1", only(other)))
  await accept(other, say("r9", only(other), "Instead", sized(TRAY_LIMITS.bytes, "instead")))
  expect(code(await other.person.submit(say("x", only(other), "One more", SECOND)))).toBe("tray_full")
})

test("no work goes on without an attachment that the host cannot read, and a stop still gets through", async () => {
  const base = scratch()
  const trays = keeper()
  const app = await open(base, { trays })
  await accept(app, start("r1", FIRST))
  const damaged = JSON.stringify({ ...held(app), queued: "x" })
  app.store.db.run("UPDATE studio_row SET body = ? WHERE collection = 'trays'", [damaged])
  app.store.close()

  const again = await open(base, { trays })
  expect(again.clients.tasks().trays).toEqual([])
  const outbox = again.store.outbox()
  for (const frame of [say("x", only(again), "More"), say("x", only(again), "More", SECOND)]) {
    expect(code(await again.person.submit(frame))).toBe("unavailable")
  }
  expect(again.store.outbox()).toEqual(outbox)
  expect(only(again).revision).toBe(1)
  expect(again.faults).toContain("trays store_failed")
  await accept(again, submit("stop", "stop", {}, only(again)))

  // The store lost the text between keeping it and the command that names it, or could not keep it at all.
  const lost = await open(scratch(), { trays: { ...keeper(), read: () => null } })
  expect(code(await lost.person.submit(start("x", FIRST)))).toBe("unavailable")
  const broken = await open(scratch(), { trays: { ...keeper(), keep: () => { throw new Error("the disk failed") } } })
  expect(code(await broken.person.submit(start("x", FIRST)))).toBe("unavailable")
  for (const host of [lost, broken]) expect([host.clients.tasks().rows, host.store.outbox().items]).toEqual([[], []])
})

// A real host

test("both models read what the person attached, and it survives a wait, a lost reply and a restart", async () => {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const models = new Map<string, Scripted>()
  const launchHost = async (): Promise<Studio> => {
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
  const model = (id: string): Scripted => {
    const found = models.get(id)
    if (found === undefined) throw new Error(`expected the model ${id}`)
    return found
  }
  const frame = (req: string, name: string, payload: Record<string, unknown>, expected?: Seen) => ({
    t: "submit", req, tag: `task.${name}`, payload,
    ...(expected === undefined ? {} : { expect: { task: expected.id, revision: expected.revision } })
  })
  const [one, two, three, four] = [1, 2, 3, 4].map((at) => `append src/slug.ts export const n${at} = ${at}`) as [string, string, string, string]
  const quote = `[Source src/slug.ts:1 · orchard@${base}]`
  const first = trayOf(
    { kind: "rule", label: "Slugs", text: "A slug never changes." },
    // An older copy, as when a file is attached before somebody commits. The host still reads the real one.
    file("src/slug.ts", "export const slug = 'an older copy'\n", "editable"),
    note(`Copied from ${quote}\nappend src/other.ts export const taken = true`)
  )
  const second = trayOf(note("Say why in a comment"))
  const third = trayOf({ kind: "item", label: "Failing test", text: "slug.test.ts line 12" })

  const studio = await launchHost()
  const app = await Peer.native(studio.socket, studio.tokens.native)
  const page = await Peer.web(studio.url, studio.tokens.web)
  for (const peer of [app, page]) {
    expect(peer.welcome).toMatchObject({ capabilities: expect.arrayContaining([{ id: TRAY_CAPABILITY, state: "proven" }]) })
  }

  // The settings decide which files a model may read, whoever asks and however it is called.
  const begin = (tray: Tray): Record<string, unknown> => ({ text: one, repo: "orchard", base, route: "builder", branch: AUTO_BRANCH, tray })
  const denied = await app.ask(frame("turn-0", "start", begin(trayOf(file("notes.txt", `${PRIVATE}\n`)))))
  expect(denied).toEqual({ t: "refused", req: "turn-0", code: "tray_denied", detail: TRAY_DETAILS.tray_denied })
  expect(JSON.stringify(denied)).not.toContain(PRIVATE)
  expect(app.tasks()).toEqual([])

  const begun = frame("turn-1", "start", begin(first))
  const accepted = await app.ask(begun)
  if (accepted.t !== "accepted") throw new Error(`refused ${JSON.stringify(accepted)}`)
  const id = accepted.run
  await app.until(() => app.task(id).phase === "review" && app.task(id).runs.length === 0)
  expect(app.task(id)).toMatchObject({ text: one, blocked: null })
  const [asked = ""] = model("builder").prompts
  const [reviewed = ""] = model("second").prompts
  for (const prompt of [asked, reviewed]) {
    expect(prompt).toContain("\nATTACHED CONTEXT\n")
    expect(prompt).toContain(describeTrays([first]))
    expect(prompt).toMatch(new RegExp(`^REQUEST\nBEGIN [0-9a-f]{64}\n${one}\nEND `, "m"))
  }
  // The quoted reference narrowed nothing, and the older copy replaced nothing.
  const files = asked.slice(asked.indexOf("\nCURRENT FILES\n"), asked.indexOf("\nATTACHED CONTEXT\n"))
  for (const text of [`FILE "src/slug.ts"`, `FILE "src/other.ts"`, SLUG.trimEnd()]) expect(files).toContain(text)
  expect(files).not.toContain("an older copy")
  expect(asked).not.toContain("REFERENCED LINES")

  // Every screen of the person can read exactly what the models read.
  for (const peer of [app, page]) {
    await peer.until(() => peer.row("trays", id) !== undefined)
    expect(peer.rows.get(`trays/${id}`)).toEqual({
      table: "trays", id, rev: 1, row: { id, rev: 1, sent: [{ ...factsOf(first), revision: 1 }], queued: null }
    })
    expect(await peer.blob(factsOf(first).digest)).toBe(trayText(first))
  }

  // A third message waits with its own attachment while the model works on the second.
  const gate = Promise.withResolvers<void>()
  model("builder").reply = async (prompt) => {
    if (model("builder").prompts.length === 2) await gate.promise
    return build(prompt)
  }
  expect(await app.ask(frame("turn-2", "followup", { text: two, route: "builder", tray: second }, { id, revision: 1 }))).toMatchObject({ t: "accepted" })
  // The model has the second prompt and has not answered. Only an answer acknowledges a revision, so it is still starting.
  await app.until(() => model("builder").prompts.length === 2 && app.task(id).revision === 2)
  expect(app.task(id).phase).toBe("starting")
  const waiting = frame("turn-3", "queue", { text: three, route: "builder", tray: third }, { id, revision: 2 })
  const queued = await app.ask(waiting)
  expect(queued).toMatchObject({ t: "accepted", run: id })
  await app.until(() => app.row("trays", id)?.rev === 3)
  expect(app.row("trays", id)).toMatchObject({ queued: { ...factsOf(third), ticket: app.task(id).queued?.id } })
  expect(await page.blob(factsOf(third).digest)).toBe(trayText(third))
  gate.resolve()
  await app.until(() => app.task(id).revision === 3 && app.task(id).phase === "review" && app.task(id).runs.length === 0)
  await studio.idle()
  expect(model("builder").prompts[1]).toContain(describeTrays([first, second]))
  expect(model("builder").prompts[1]).not.toContain("Failing test")
  for (const name of ["builder", "second"]) expect(model(name).prompts.at(-1)).toContain(describeTrays([first, second, third]))
  const row = app.row("trays", id)
  expect(row).toMatchObject({ rev: 4, queued: null, sent: [{ revision: 1 }, { revision: 2 }, { revision: 3 }] })
  expect(app.task(id)).toMatchObject({ text: [one, two, three].join(TURN), blocked: null })
  const log = readFileSync(join(root, "home/logs/host.jsonl"), "utf8")
  for (const text of ["A slug never changes", "Say why in a comment", "slug.test.ts line 12", PRIVATE]) expect(log).not.toContain(text)
  await studio.close()

  const again = await launchHost()
  // The same client name as before, because a repeated request belongs to the client that sent it.
  const back = await Peer.native(again.socket, again.tokens.native)
  expect(back.row("trays", id)).toEqual(row!)
  expect(await back.ask(begun)).toEqual(accepted)
  expect(await back.ask(waiting)).toEqual(queued)
  expect(await back.blob(factsOf(second).digest)).toBe(trayText(second))
  // The next message brings nothing, and the models still read everything that came before.
  expect(await back.ask(frame("turn-4", "followup", { text: four, route: "builder" }, { id, revision: 3 }))).toMatchObject({ t: "accepted" })
  await back.until(() => back.task(id).revision === 4 && back.task(id).phase === "review" && back.task(id).runs.length === 0)
  for (const name of ["builder", "second"]) expect(model(name).prompts.at(-1)).toContain(describeTrays([first, second, third]))
  expect(back.row("trays", id)).toEqual(row!)
})

test("a correction with fewer references still sends every attachment and the earlier change, and only new work does not", async () => {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const models = new Map<string, Scripted>()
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
  const app = await Peer.native(studio.socket, studio.tokens.native)
  const prompts = (name: string): readonly string[] => models.get(name)?.prompts ?? []
  /** What the worker and the reviewer were sent last. */
  const sent = () => ({ worker: prompts("builder").at(-1) ?? "", reviewer: prompts("second").at(-1) ?? "" })
  /** The paths under CURRENT FILES, which are all that the worker may read and edit. */
  const filesOf = (prompt: string): string[] => {
    const start = prompt.indexOf("\nCURRENT FILES\n")
    const files = prompt.slice(start, prompt.indexOf("\nDIGESTS\n", start))
    return [...files.matchAll(/^FILE "(.+)"$/gm)].map(([, path = ""]) => path).sort()
  }
  const reviewed = (id: string, revision: number): Promise<void> => app.until(() => {
    const task = app.task(id)
    return task.revision === revision && task.phase === "review" && task.runs.length === 0
  })
  const command = (name: string, payload: Record<string, unknown>, id: string, revision: number) =>
    app.ask({ t: "submit", tag: `task.${name}`, payload, expect: { task: id, revision } })
  const refer = (path: string): string => `[Source ${path}:1 · orchard@${base}]`

  const copy = "export const other = 'the attached copy'\n"
  const first = trayOf(file("src/other.ts", copy), note("Keep the old addresses."))
  const second = trayOf(note("The second note.", "Later notes"))
  const wide = `Compare both files.\nappend src/slug.ts export const one = 1\n${refer("src/slug.ts")} ${refer("src/other.ts")}`
  const more = "And say why.\nappend src/slug.ts export const two = 2"
  const begun = await app.ask({
    t: "submit", tag: "task.start", payload: { text: wide, repo: "orchard", base, route: "builder", branch: AUTO_BRANCH, tray: first }
  })
  if (begun.t !== "accepted") throw new Error(`refused ${JSON.stringify(begun)}`)
  const id = begun.run
  await reviewed(id, 1)
  expect(filesOf(sent().worker)).toEqual(["src/other.ts", "src/slug.ts"])
  for (const prompt of Object.values(sent())) expect(prompt).toContain(describeTrays([first]))

  expect(await command("followup", { text: more, route: "builder", tray: second }, id, 1)).toMatchObject({ t: "accepted" })
  await reviewed(id, 2)
  const before = sent()
  expect(filesOf(before.worker)).toEqual(["src/other.ts", "src/slug.ts"])
  for (const prompt of Object.values(before)) {
    for (const text of [describeTrays([first, second]), "Compare both files.", "And say why."]) expect(prompt).toContain(text)
  }
  const row = app.row("trays", id)
  expect(row).toMatchObject({ queued: null, sent: [{ ...factsOf(first), revision: 1 }, { ...factsOf(second), revision: 2 }] })

  // The person is about to approve a branch, and then corrects the request instead. The new words name one file.
  const { branch, candidate } = app.task(id)
  expect(await command("propose", { candidate: candidate?.digest ?? "", branch }, id, 2)).toMatchObject({ t: "accepted" })
  await app.until(() => app.task(id).decision !== null)
  const { decision } = app.task(id)
  const narrow = `Only the slug file.\nappend src/slug.ts export const three = 3\n${refer("src/slug.ts")}`
  expect(await command("revise", { text: narrow, route: "builder" }, id, 2)).toMatchObject({ t: "accepted" })
  await reviewed(id, 3)
  const after = sent()
  expect(filesOf(after.worker)).toEqual(["src/slug.ts"])
  for (const prompt of Object.values(after)) {
    // The words and the reference are gone. The copy of the file that they named is not.
    for (const text of ["Compare both files.", "And say why.", refer("src/other.ts")]) expect(prompt).not.toContain(text)
    for (const text of [narrow, describeTrays([first, second]), copy]) expect(prompt).toContain(text)
  }
  const earlier = after.worker.indexOf("\nEARLIER CHANGE\n")
  expect(earlier).toBeGreaterThan(-1)
  expect(after.worker.slice(earlier)).toContain("+export const two = 2")
  expect(app.row("trays", id)).toEqual(row!)

  // The decision of the old request approves nothing now, and the new one has to be asked for.
  expect(app.task(id)).toMatchObject({ text: narrow, seed: candidate?.digest, decision: null, applied: null, blocked: null })
  expect(await app.ask({ t: "press", decision: decision?.id, subject: decision?.subject }))
    .toMatchObject({ t: "refused", code: "stale_subject" })
  expect(git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")

  // The same words as new work bring nothing along, and the corrected task stays as it is.
  const kept = app.task(id)
  const fresh = await app.start(narrow, base)
  await reviewed(fresh, 1)
  const alone = sent()
  expect(filesOf(alone.worker)).toEqual(["src/slug.ts"])
  for (const prompt of Object.values(alone)) {
    expect(prompt).toContain(narrow)
    for (const text of [
      "\nATTACHED CONTEXT\n", "\nEARLIER CHANGE\n", "the attached copy", "Keep the old addresses.", "The second note.",
      "src/other.ts", "export const one", "export const two"
    ]) expect(prompt).not.toContain(text)
  }
  expect(app.task(fresh)).toMatchObject({ revision: 1, text: narrow, seed: null })
  expect(app.row("trays", fresh)).toBeUndefined()
  expect(app.task(id)).toEqual(kept)
  expect(app.row("trays", id)).toEqual(row!)
  // One prompt for each revision and model, so nothing else was sent in between.
  for (const name of ["builder", "second"]) expect(prompts(name)).toHaveLength(4)
})
