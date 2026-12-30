/**
 * Follows a change over many turns. Every turn gets a new checkout at the starting commit and the files that the turn
 * before left on disk, as enact.ts does it. The oracle is a list of rows for each file. It never asks changes.ts what a
 * turn should give, so a row that is lost, doubled or moved shows up in the turn that caused it.
 */
import { afterAll, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ChangeError, type ChangeOptions, type EarlierChange, type Plan, SourceChange } from "../src/changes.ts"
import { type Part, replyTo } from "./support/reply.ts"

const TASKS = 10
const TURNS = 40

/**
 * A file as its rows and the way they are written. The last row is never blank. No turn changes the way, not even
 * one that leaves no row, so the next rows of an emptied file are written as those of the starting commit.
 */
interface Text {
  readonly bom: string
  readonly eol: string
  /** Whether the last row ends in a line break too. */
  readonly closed: boolean
  readonly rows: readonly string[]
}
type Tree = ReadonlyMap<string, Text>
type Texts = Record<string, string>
type Random = (limit: number) => number

const row = (name: string, at: number): string => `  ${name} ${at} é𝒜 `
/** Brackets and blank rows repeat, as they do in code. */
const rowsOf = (name: string): string[] =>
  Array.from({ length: 30 }, (_, at) => at % 4 === 2 ? "}" : at % 4 === 3 ? "" : row(name, at))

const DOC = "docs/日本語.md"
const BASE: Tree = new Map<string, Text>([
  ["src/plain.ts", { bom: "", eol: "\n", closed: true, rows: rowsOf("plain") }],
  ["src/windows.ts", { bom: "\ufeff", eol: "\r\n", closed: true, rows: rowsOf("windows") }],
  ["src/open.ts", { bom: "", eol: "\n", closed: false, rows: rowsOf("open") }],
  ["src/legacy.ts", { bom: "\ufeff", eol: "\r\n", closed: false, rows: rowsOf("legacy") }],
  [DOC, { bom: "", eol: "\n", closed: true, rows: rowsOf("doc") }]
])
/** One new file is approved by name and the other by its folder. */
const NEW = ["docs/new.md", "src/new.ts"]
const GRANT = { files: [...BASE.keys()], create: ["docs/new.md"], createIn: ["src/"] }

const textsOf = (tree: Tree): Texts => Object.fromEntries(
  [...tree].map(([path, { bom, closed, eol, rows }]) => [path, bom + rows.join(eol) + (closed && rows.length > 0 ? eol : "")]))
const START = textsOf(BASE)

/** What Git would list for these files, compared with the starting commit. */
const changesOf = (texts: Texts): EarlierChange["files"] =>
  Object.keys(texts).sort().filter((path) => texts[path] !== START[path])
    .map((path) => ({ path, change: BASE.has(path) ? "modified" : "added" }))
const listed = ({ files }: Plan): EarlierChange["files"] =>
  files.map(({ kind, path }) => ({ path, change: kind === "created" ? "added" : kind }))

const root = await realpath(await mkdtemp(join(tmpdir(), "studio-continue-")))
afterAll(() => rm(root, { recursive: true, force: true }))

type Place = Pick<ChangeOptions, "workspace" | "stateDir">

let made = 0
/** A new checkout at the starting commit, laid out as GitWorkspaces leaves it. */
async function prepare(): Promise<Place> {
  const stateDir = join(root, `state-${made++}`)
  const project = join(root, "project")
  const checkout = join(stateDir, "checkouts", "one")
  const adminDir = join(project, ".git", "worktrees", "one")
  for (const folder of [join(stateDir, "scratch"), join(checkout, "src"), join(checkout, "docs")]) {
    await mkdir(folder, { recursive: true })
  }
  await writeFile(join(checkout, ".git"), `gitdir: ${adminDir}\n`)
  for (const [path, text] of Object.entries(START)) await writeFile(join(checkout, path), text)
  return { stateDir, workspace: { project, checkout, adminDir } }
}

const open = (at: Place, earlier?: EarlierChange, changes: Partial<ChangeOptions> = {}): Promise<SourceChange> =>
  SourceChange.open({ ...at, ...GRANT, request: "r", earlier, ...changes })

/** Every file of a checkout, so one too many is noticed as well. */
async function onDisk(checkout: string): Promise<Texts> {
  const found: Texts = {}
  for (const name of await readdir(checkout, { recursive: true })) {
    const path = join(checkout, name)
    if (name !== ".git" && (await lstat(path)).isFile()) found[name] = await readFile(path, "utf8")
  }
  return found
}

async function refusal(work: () => unknown): Promise<string> {
  try {
    await work()
  } catch (error) {
    if (error instanceof ChangeError) return error.code
    throw error
  }
  return "accepted"
}

// The random model. It answers as a careful model would and knows which rows each file must hold afterwards.

function generator(seed: number): Random {
  let state = Math.imul(seed, 2_654_435_761)
  return (limit) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
}

const lines = (rows: readonly string[]): string => rows.map((text) => `${text}\n`).join("")
/** The same letter in both Unicode forms must stay as it was written. */
const fresh = (random: Random): string => `  row ${random(1e9)} é e\u0301 🧵 `

/** Nothing, some rows of the starting commit, or new rows. */
function someRows(random: Random, start: readonly string[]): string[] {
  const kind = random(3)
  if (kind === 0) return []
  if (kind === 1 && start.length > 0) {
    const from = random(start.length)
    return start.slice(from, from + 1 + random(4))
  }
  return Array.from({ length: 1 + random(6) }, () => ["}", ""][random(6)] ?? fresh(random))
}

/** The end of the shortest passage of at least `size` rows that occurs only once, because a model has to quote one. */
function passageEnd(rows: readonly string[], at: number, size: number): number | undefined {
  for (let end = at + size; end <= rows.length; end += 1) {
    const passage = rows.slice(at, end)
    const places = rows.filter((_, from) => passage.every((text, index) => rows[from + index] === text))
    if (places.length === 1) return end
  }
  return undefined
}

/** Creates a file, or rewrites it, takes it back, empties it or edits several places of it. */
function revise(path: string, now: Text | undefined, random: Random): { part: Part; text: Text } {
  const start = BASE.get(path)?.rows ?? []
  if (now === undefined) {
    const rows = [...someRows(random, start), fresh(random)]
    return { part: { path, kind: "create", content: lines(rows) }, text: { bom: "", eol: "\n", closed: true, rows } }
  }
  /** Sends all rows at once, as a whole file or as one edit. An empty file has no row that an edit could quote. */
  const sendAll = (rows: readonly string[], asEdit: boolean): { part: Part; text: Text } => {
    const text = { ...now, rows }
    if (asEdit && now.rows.length > 0) return { part: { path, kind: "edit", pairs: [[lines(now.rows), lines(rows)]] }, text }
    // The prompt shows the byte order mark, so a model may copy it.
    return { part: { path, kind: "replace", content: (random(2) === 0 ? now.bom : "") + lines(rows) }, text }
  }
  const move = random(now.rows.length === 0 ? 2 : 8)
  if (move === 1 && start.length > 0) return sendAll(start, random(2) === 0)
  if (move === 2) return sendAll([], random(2) === 0)
  if (move === 0 || now.rows.length === 0) {
    return sendAll([...now.rows.slice(0, random(now.rows.length + 1)), ...someRows(random, start), fresh(random)], false)
  }

  const rows: string[] = []
  const pairs: Array<[string, string]> = []
  for (let at = 0; at < now.rows.length;) {
    const end = random(5) === 0 ? passageEnd(now.rows, at, 1 + random(3)) : undefined
    const next = end === undefined ? now.rows.slice(at, at + 1) : someRows(random, start)
    if (end === now.rows.length) next.push(fresh(random))
    rows.push(...next)
    // The order of the pairs has no meaning, so it is random.
    if (end !== undefined) pairs.splice(random(pairs.length + 1), 0, [lines(now.rows.slice(at, end)), lines(next)])
    at = end ?? at + 1
  }
  if (pairs.length === 0) {
    rows.push(fresh(random))
    pairs.push([lines(now.rows), lines(rows)])
  }
  return { part: { path, kind: "edit", pairs }, text: { ...now, rows } }
}

/** Touches one to three files and says nothing about the others. */
function nextTurn(tree: Tree, random: Random): { parts: Part[]; next: Tree } {
  const parts: Part[] = []
  const next = new Map(tree)
  const left = [...BASE.keys(), ...NEW]
  for (let count = 1 + random(3); count > 0; count -= 1) {
    const [path = ""] = left.splice(random(left.length), 1)
    const { part, text } = revise(path, tree.get(path), random)
    parts.push(part)
    next.set(path, text)
  }
  return { parts, next }
}

test("many random turns never lose, double or move a line", async () => {
  const seen = new Set<string>()
  for (let task = 1; task <= TASKS; task += 1) {
    const random = generator(task)
    let tree = BASE
    let earlier: EarlierChange | undefined
    let reply = ""
    for (let turn = 1; turn <= TURNS; turn += 1) {
      const at = await prepare()
      const change = await open(at, earlier, { request: `Turn ${turn}` })
      const before = textsOf(tree)
      for (const [path, text] of Object.entries(before)) {
        const shown = `FILE ${JSON.stringify(path)}\nBEGIN ${change.brief}\n${text}\nEND ${change.brief}\n`
        expect([task, turn, path, change.prompt.includes(shown)]).toEqual([task, turn, path, true])
      }
      // The answer to an older turn comes too late, because it was written for other text.
      expect(await refusal(() => change.plan(reply))).toBe("bad_reply")

      const { next, parts } = nextTurn(tree, random)
      const after = textsOf(next)
      const files = changesOf(after)
      const written = replyTo(change.prompt, parts)
      reply = random(2) === 0 ? written : written.replaceAll("\n", "\r\n")
      if (files.length === 0 || parts.some(({ path }) => after[path] === before[path])) {
        expect([task, turn, await refusal(() => change.plan(reply))]).toEqual([task, turn, "no_change"])
        seen.add("nothing new")
        // The next turn still continues the last change that was finished.
        continue
      }
      if (earlier !== undefined) {
        const touched = parts.map(({ path }) => path)
        if (earlier.files.some(({ path }) => !touched.includes(path))) seen.add("left out and kept")
        if (earlier.files.some(({ path }) => after[path] === START[path])) seen.add("taken back")
        if (parts.some(({ kind, path }) => kind !== "create" && NEW.includes(path))) seen.add("new file changed again")
        if (parts.some(({ path }) => BASE.has(path) && tree.get(path)?.rows.length === 0)) seen.add("emptied and filled again")
        // The host removes the finished files as soon as they were read.
        await rm(earlier.folder, { recursive: true, force: true })
      }

      const plan = change.plan(reply)
      expect([task, turn, listed(plan)]).toEqual([task, turn, files])
      expect((await change.apply(plan)).kind).toBe("applied")
      const { checkout } = at.workspace
      expect([task, turn, await onDisk(checkout)]).toEqual([task, turn, after])
      tree = next
      earlier = { folder: checkout, files }
    }
  }
  expect([...seen].sort()).toEqual([
    "emptied and filled again", "left out and kept", "new file changed again", "nothing new", "taken back"
  ])
}, 60_000)

// Turns that a person would recognise

const edit = (path: string, ...pairs: Array<[before: string, after: string]>): Part => ({ path, kind: "edit", pairs })
const swapped = (path: string, before: string, after: string): string => (START[path] ?? "").replace(before, after)

/** One whole turn. What it returns is what the next one continues. */
async function finish(parts: readonly Part[], earlier?: EarlierChange): Promise<EarlierChange> {
  const at = await prepare()
  const change = await open(at, earlier)
  const plan = change.plan(replyTo(change.prompt, parts))
  expect((await change.apply(plan)).kind).toBe("applied")
  return { folder: at.workspace.checkout, files: listed(plan) }
}

test("a person can take back one place, then a file, and never loses the rest", async () => {
  const [top, middle, after, last] = [row("plain", 0), row("windows", 4), row("windows", 5), row("plain", 29)]
  const first = await finish([edit("src/plain.ts", [top, "a\nb"], [last, "z"]), edit("src/windows.ts", [middle, ""])])
  const second = await finish([
    edit("src/plain.ts", ["a\nb", top]), edit("src/windows.ts", [after, `${middle}\n${after}`])
  ], first)
  // The second file has its starting bytes again, so it is no longer part of the change.
  expect(second.files).toEqual([{ path: "src/plain.ts", change: "modified" }])
  const kept = { ...START, "src/plain.ts": swapped("src/plain.ts", last, "z") }
  expect(await onDisk(second.folder)).toEqual(kept)

  const change = await open(await prepare(), second)
  const undo = replyTo(change.prompt, [edit("src/plain.ts", ["z", last])])
  expect(await refusal(() => change.plan(undo))).toBe("no_change")
  const third = await finish([{ path: "docs/new.md", kind: "create", content: "new\n" }], second)
  expect(await onDisk(third.folder)).toEqual({ ...kept, "docs/new.md": "new\n" })
})

test("files that were emptied, filled and extended keep their style, and taking them back gives the starting bytes", async () => {
  const whole = (path: string, content: string): Part => ({ path, kind: "replace", content })
  const [windows, legacy, added] = ["src/windows.ts", "src/legacy.ts", "src/new.ts"] as const
  const startOf = (path: string): string => lines(BASE.get(path)?.rows ?? [])

  const emptied = await finish([whole(windows, ""), whole(legacy, ""), { path: added, kind: "create", content: "one\ntwo\n" }])
  expect(await onDisk(emptied.folder)).toEqual({ ...START, [windows]: "\ufeff", [legacy]: "\ufeff", [added]: "one\ntwo\n" })

  const filled = await finish([whole(windows, "x\ny\n"), whole(legacy, "x\ny\n"), whole(added, "")], emptied)
  expect(await onDisk(filled.folder)).toEqual({ ...START, [windows]: "\ufeffx\r\ny\r\n", [legacy]: "\ufeffx\r\ny", [added]: "" })

  const extended = await finish([edit(windows, ["y", "y\nz"]), edit(legacy, ["y", "y\nz"]), whole(added, "1\n2\n")], filled)
  const now = { [windows]: "\ufeffx\r\ny\r\nz\r\n", [legacy]: "\ufeffx\r\ny\r\nz", [added]: "1\n2\n" }
  expect(await onDisk(extended.folder)).toEqual({ ...START, ...now })

  // One file comes back as a whole and the other through an edit. Only the new file is left of the change.
  const back = await finish([whole(windows, startOf(windows)), edit(legacy, ["x\ny\nz", startOf(legacy)])], extended)
  expect(back.files).toEqual([{ path: added, change: "added" }])
  expect(await onDisk(back.folder)).toEqual({ ...START, [added]: "1\n2\n" })
  // The file without a last line break also comes back when it is sent as a whole.
  const legacyBack = await finish([whole(legacy, startOf(legacy))], extended)
  expect(await onDisk(legacyBack.folder)).toEqual({ ...START, ...now, [legacy]: START[legacy] ?? "" })
})

test("a turn that does not fit its approval or its base is refused and costs nothing", async () => {
  const top = row("windows", 0)
  const first = await finish([
    edit("src/windows.ts", [top, "first 🧵"]), { path: "src/new.ts", kind: "create", content: "one\ntwo\n" }
  ])
  const also = (path: string, change: string): Partial<ChangeOptions> =>
    ({ earlier: { ...first, files: [...first.files, { path, change }] } })
  const scopes: Array<[why: string, code: string, changes: Partial<ChangeOptions>]> = [
    ["the edited file lost its approval", "out_of_scope", { files: ["src/plain.ts", "src/open.ts", DOC] }],
    ["the folder of the new file lost its approval", "out_of_scope", { createIn: [] }],
    ["another folder is approved instead", "out_of_scope", { createIn: ["docs/"] }],
    ["a deletion cannot be continued", "out_of_scope", also("src/plain.ts", "deleted")],
    ["a finished file is missing and must not be skipped", "unsafe_file", also("src/gone.ts", "added")]
  ]
  for (const [why, code, changes] of scopes) {
    const at = await prepare()
    expect([why, await refusal(() => open(at, first, changes))]).toEqual([why, code])
  }

  const change = await open(await prepare(), first)
  const replies: Array<[why: string, code: string, part: Part]> = [
    ["the new file exists already", "out_of_scope", { path: "src/new.ts", kind: "create", content: "three\n" }],
    ["the first turn replaced this line", "bad_reply", edit("src/windows.ts", [top, "second"])]
  ]
  for (const [why, code, part] of replies) {
    expect([why, await refusal(() => change.plan(replyTo(change.prompt, [part])))]).toEqual([why, code])
  }

  // The reply touches only the document. The other files are left alone, carried over or new.
  const reply = edit(DOC, [row("doc", 0), "second"])
  const moves: Array<[path: string, code: string]> = [
    ["src/plain.ts", "stale_base"], ["src/windows.ts", "stale_base"], ["src/new.ts", "unsafe_file"]
  ]
  for (const [path, code] of moves) {
    const at = await prepare()
    const { checkout } = at.workspace
    const moved = await open(at, first)
    const plan = moved.plan(replyTo(moved.prompt, [reply]))
    await writeFile(join(checkout, path), "mine\n")
    const before = await onDisk(checkout)
    expect([path, await refusal(() => moved.apply(plan))]).toEqual([path, code])
    expect(await onDisk(checkout)).toEqual(before)
  }

  const last = await finish([reply], first)
  expect(await onDisk(last.folder)).toEqual({
    ...START,
    [DOC]: swapped(DOC, row("doc", 0), "second"),
    "src/new.ts": "one\ntwo\n",
    "src/windows.ts": swapped("src/windows.ts", top, "first 🧵")
  })
})
