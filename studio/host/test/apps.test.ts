import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { APP_LIMITS, APPS_CAPABILITY, APPS_QUERY, type AppView, openApps } from "../src/apps.ts"
import { StudioRefusal, type StudioReader } from "../src/server.ts"
import type { HostFrame, Json } from "../src/wire.ts"
import { build, judge, makeProject, makeSettings, Peer, type Scripted, scripted } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const EXAMPLE = readFileSync(join(import.meta.dir, "../../examples/handoff.json"), "utf8")
const NEXT = "Next: read the changes, then open the evidence for every check that failed or has a limit. " +
  "Decide in the task itself. This page approves nothing."
/** Written by hand, so a change of the example or of the loader has to be repeated here. */
const HANDOFF: AppView = {
  id: "handoff/project",
  title: "Project handoff",
  blocks: [
    { kind: "request" }, { kind: "branch" }, { kind: "runs" }, { kind: "proofs" }, { kind: "text", text: NEXT },
    { kind: "changes" }, { kind: "evidence" }, { kind: "activity" }
  ]
}

const view = (id: string, changes: object = {}) => ({
  id, title: "Main", scope: "app", path: "", sizes: ["full"], minimum: "anyone",
  render: { kind: "blocks", blocks: [{ kind: "request" }] }, ...changes
})
const app = (id: string, changes: object = {}, ...views: object[]) => ({
  apiVersion: 1, id, version: "1.0.0", title: "Fixture", description: "A fixture.", requires: { api: "^1.0.0" }, capabilities: [],
  contributes: { views: views.length === 0 ? [view(`${id}/main`)] : views }, ...changes
})
const blocks = (...items: unknown[]) => app("one", {}, view("one/main", { render: { kind: "blocks", blocks: items } }))
const says = (text: string) => blocks({ kind: "text", text })

function makeFolder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-views-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, "apps")
  mkdirSync(folder, { mode: 0o700 })
  return folder
}
const put = (folder: string, name: string, content: unknown): void =>
  writeFileSync(join(folder, name), typeof content === "string" || content instanceof Uint8Array ? content : JSON.stringify(content), { mode: 0o600 })

async function load(folder: string) {
  const problems: string[] = []
  const reader = await openApps(folder, (where, code) => problems.push(`${where} ${code}`))
  const page = await reader?.read({ query: APPS_QUERY, args: {}, limit: 1 }, new AbortController().signal)
  const views = page === undefined || page === null ? null : page.rows[0]?.row.views as unknown as AppView[]
  return { reader, page, views, problems }
}
async function loadOne(content: unknown) {
  const folder = makeFolder()
  put(folder, "one.json", content)
  return load(folder)
}

test("the example installs as it is and answers with exactly one row", async () => {
  const folder = makeFolder()
  put(folder, "handoff.json", EXAMPLE)
  const { page, problems, reader } = await load(folder)
  expect(problems).toEqual([])
  expect(reader?.capability).toBe(APPS_CAPABILITY)
  expect(page).toEqual({ rows: [{ table: "views", id: "local", rev: 1, row: { views: [HANDOFF] } }] })
})

test("a host without apps has no reader, reports nothing and creates nothing", async () => {
  const folder = makeFolder()
  expect(await load(folder)).toMatchObject({ reader: null, problems: [] })
  // Neither a note nor a file that macOS leaves behind is an app.
  for (const name of ["README.md", ".DS_Store", "._handoff.json", ".draft.json"]) put(folder, name, "not an app")
  expect(await load(folder)).toMatchObject({ reader: null, problems: [] })
  rmSync(folder, { recursive: true })
  expect(await load(folder)).toMatchObject({ reader: null, problems: [] })
  expect(existsSync(folder)).toBe(false)
})

test("only a private folder is opened", async () => {
  const folder = makeFolder()
  put(folder, "handoff.json", EXAMPLE)
  for (const mode of [0o755, 0o770, 0o701]) {
    chmodSync(folder, mode)
    expect(await load(folder)).toMatchObject({ reader: null, problems: ["apps folder_unsafe"] })
  }
  chmodSync(folder, 0o700)
  const link = join(folder, "../link")
  symlinkSync(folder, link)
  expect(await load(link)).toMatchObject({ reader: null, problems: ["apps folder_unsafe"] })
  expect(await load(join(folder, "handoff.json"))).toMatchObject({ reader: null, problems: ["apps folder_unsafe"] })

  for (let index = 1; index < APP_LIMITS.entries; index += 1) put(folder, `note-${index}.txt`, "")
  expect((await load(folder)).views).toEqual([HANDOFF])
  put(folder, "one-too-many.txt", "")
  expect(await load(folder)).toMatchObject({ reader: null, problems: ["apps too_many_entries"] })
})

test("a link, a pipe, a shared file and a large file are refused, and the good app still loads", async () => {
  const folder = makeFolder()
  const outside = join(folder, "../outside.json")
  writeFileSync(outside, JSON.stringify(app("outside")), { mode: 0o600 })
  symlinkSync(outside, join(folder, "a-link.json"))
  // Opening a pipe without a writer would wait for ever.
  execFileSync("/usr/bin/mkfifo", ["-m", "600", join(folder, "b-pipe.json")])
  mkdirSync(join(folder, "c-folder.json"), { mode: 0o700 })
  put(folder, "d-shared.json", app("shared"))
  chmodSync(join(folder, "d-shared.json"), 0o644)
  linkSync(outside, join(folder, "e-second-name.json"))
  put(folder, "f-large.json", `${JSON.stringify(app("large"))}${" ".repeat(APP_LIMITS.fileBytes)}`)
  put(folder, "handoff.json", EXAMPLE)
  const { problems, views } = await load(folder)
  expect(problems).toEqual([
    "apps/a-link not_regular", "apps/b-pipe not_regular", "apps/c-folder not_regular", "apps/d-shared not_private",
    "apps/e-second-name linked", "apps/f-large too_large"
  ])
  expect(views).toEqual([HANDOFF])
})

test("a file may use every byte it is allowed and must be UTF-8", async () => {
  const text = JSON.stringify(app("one"))
  const full = `${text}${" ".repeat(APP_LIMITS.fileBytes - text.length)}`
  expect((await loadOne(full)).problems).toEqual([])
  expect((await loadOne(`${full} `)).problems).toEqual(["apps/one too_large"])
  // The byte 0xff inside a title never occurs in UTF-8.
  const bytes = Buffer.from(text)
  bytes[text.indexOf("Main")] = 0xff
  expect((await loadOne(bytes)).problems).toEqual(["apps/one not_text"])
})

test("a name that cannot enter the log is refused without being repeated", async () => {
  const folder = makeFolder()
  put(folder, "secret plan.json", app("one"))
  put(folder, `${"n".repeat(65)}.json`, app("two"))
  expect(await load(folder)).toMatchObject({ reader: null, problems: ["apps name_invalid", "apps name_invalid"] })
})

test("a manifest that asks for more than plain views is refused as a whole", async () => {
  const one = (changes: object) => app("one", {}, view("one/main", changes))
  const cases: Array<[content: unknown, code: string]> = [
    ["", "manifest_invalid"], ["not json", "manifest_invalid"], ["[]", "manifest_invalid"], ["null", "manifest_invalid"],
    ["[".repeat(20_000), "manifest_invalid"], [app("one", { apiVersion: 2 }), "manifest_invalid"],
    [app("one", { theme: "dark" }), "manifest_invalid"], [app("One"), "manifest_invalid"], [one({ html: "<b>" }), "manifest_invalid"],
    [app("run"), "id_reserved"], [app("core"), "id_reserved"],
    [app("one", { requires: { api: ">=2.0.0" } }), "api_unsupported"], [app("one", { requires: { api: "*" } }), "api_unsupported"],
    [app("one", { requires: { api: "^1.0.0", plugins: { other: "^1.0.0" } } }), "unsupported_field"],
    [app("one", { capabilities: ["net:example.invalid"] }), "capability_requested"],
    ...[
      { uses: ["run/answer"] }, { flows: ["flows/a.ts"] }, { skills: ["skills/a.md"] }, { owns: ["one"] }, { userOnly: {} },
      { egress: { secrets: [], origins: ["https://example.invalid"] } }, { $defs: {} },
      { contributes: { views: [view("one/main")], commands: [] } }, { contributes: { views: [view("one/main")], slots: [] } }
    ].map((changes): [unknown, string] => [app("one", changes), "unsupported_field"]),
    [one({ reads: ["core/waits"] }), "unsupported_field"], [one({ events: [{ name: "go", local: true }] }), "unsupported_field"],
    ...[
      { kind: "view", module: "view.ts" }, { kind: "app", module: "app.ts" }, { kind: "component", export: "Main" }
    ].map((render): [unknown, string] => [one({ render }), "code_refused"]),
    [app("one", { contributes: undefined }), "view_invalid"], [app("one", { contributes: { views: [] } }), "view_invalid"],
    [one({ scope: "repository" }), "view_invalid"], [one({ sizes: [] }), "view_invalid"], [one({ sizes: ["inline", "full"] }), "view_invalid"],
    [app("one", {}, view("other/main")), "view_invalid"], [app("one", {}, view("one/a/b")), "view_invalid"],
    [app("one", {}, view("one/a.b")), "view_invalid"], [app("one", {}, view(`one/${"a".repeat(41)}`)), "view_invalid"],
    [app("one", {}, view("one/a"), view("one/b")), "view_invalid"],
    [app("one", {}, view("one/a"), view("one/a", { path: "b" })), "view_invalid"]
  ]
  for (const [content, code] of cases) {
    const { problems, reader } = await loadOne(content)
    expect([problems, reader], JSON.stringify(content).slice(0, 400)).toEqual([[`apps/one ${code}`], null])
  }
})

test("a block is one of the listed kinds with no other field", async () => {
  const wrong: unknown[] = [
    null, "request", 1, [], {}, { kind: "html" }, { kind: "Request" }, { kind: "request", limit: 1 }, { kind: "request", text: "x" },
    { kind: "text" }, { kind: "text", text: "x", href: "https://example.invalid" }, { text: "x" }, { kind: ["request"] }
  ]
  for (const block of wrong) expect((await loadOne(blocks(block))).problems, JSON.stringify(block)).toEqual(["apps/one block_invalid"])
  expect((await loadOne(blocks())).problems).toEqual(["apps/one block_invalid"])
  const many = Array.from({ length: APP_LIMITS.blocks }, () => ({ kind: "runs" }))
  expect((await loadOne(blocks(...many))).views).toEqual([{ id: "one/main", title: "Main", blocks: many as AppView["blocks"] }])
  expect((await loadOne(blocks(...many, { kind: "runs" }))).problems).toEqual(["apps/one block_invalid"])
})

test("text is literal, bounded in bytes and free of hidden characters", async () => {
  const { textBytes, titleBytes } = APP_LIMITS
  // Three bytes each, so counting characters would accept too much.
  const wide = "\u20ac"
  const good = [
    "x", " padded ", "<script>alert(1)</script>", "[link](https://example.invalid) **bold**", "caf\u00e9 \u{1f333}", "\u00a0",
    "a".repeat(textBytes), wide.repeat(textBytes / 3)
  ]
  for (const text of good) expect((await loadOne(says(text))).views?.[0]?.blocks).toEqual([{ kind: "text", text }])

  const hidden = [
    0x01, 0x09, 0x0a, 0x1f, 0x7f, 0x85, 0x9f, 0x061c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069
  ].map((point) => `a${String.fromCodePoint(point)}b`)
  for (const text of ["", " ", "    ", ...hidden, "a".repeat(textBytes + 1), wide.repeat(textBytes / 3 + 1)]) {
    expect((await loadOne(says(text))).problems, JSON.stringify(text)).toEqual(["apps/one text_invalid"])
  }
  // The neighbours of every range stay allowed.
  for (const point of [0x20, 0x7e, 0xa0, 0x061b, 0x061d, 0x200d, 0x2010, 0x2027, 0x202f, 0x2065, 0x206a]) {
    expect((await loadOne(says(`a${String.fromCodePoint(point)}b`))).problems, point.toString(16)).toEqual([])
  }

  const titled = (title: string) => loadOne(app("one", {}, view("one/main", { title })))
  for (const title of ["a".repeat(titleBytes), `${wide.repeat(21)}a`]) expect((await titled(title)).views?.[0]?.title).toBe(title)
  for (const title of ["a".repeat(titleBytes + 1), wide.repeat(22), "   ", "a\u202eb"]) {
    expect((await titled(title)).problems).toEqual(["apps/one text_invalid"])
  }
  // U+0000 and half of a surrogate pair are no text at all. The core or this host may be the first to refuse them.
  for (const none of ["\u0000", "\ud83c", "\udf33"]) {
    const { problems, reader } = await loadOne(says(`a${none}b`))
    expect(reader).toBeNull()
    expect(["apps/one text_invalid", "apps/one manifest_invalid"]).toContain(problems.join())
  }
})

test("the views of several apps have a fixed order and a shared limit", async () => {
  const several = (id: string, count: number) =>
    app(id, {}, ...Array.from({ length: count }, (_, index) => view(`${id}/v${index}`, { path: `v${index}` })))
  const ids = (views: readonly AppView[] | null): string[] | undefined => views?.map(({ id }) => id)

  const folder = makeFolder()
  // Written against the order of their names.
  put(folder, "c.json", several("aa", 1))
  put(folder, "b.json", several("bb", 7))
  put(folder, "a.json", several("cc", 2))
  const first = await load(folder)
  expect(first.problems).toEqual(["apps/b over_limit"])
  expect(ids(first.views)).toEqual(["cc/v0", "cc/v1", "aa/v0"])
  expect((await load(folder)).views).toEqual(first.views)

  // Nobody owns an id that two files claim, whatever their names are.
  put(folder, "d.json", several("cc", 1))
  const claimed = await load(folder)
  expect(claimed.problems).toEqual(["apps/a id_conflict", "apps/d id_conflict"])
  expect(ids(claimed.views)).toEqual([...Array.from({ length: 7 }, (_, index) => `bb/v${index}`), "aa/v0"])

  const crowded = makeFolder()
  for (let index = 0; index <= APP_LIMITS.files; index += 1) put(crowded, `app-${index}.json`, app(`app-${index}`))
  const eight = await load(crowded)
  expect(eight.problems).toEqual([`apps/app-${APP_LIMITS.files} over_limit`])
  expect(eight.views).toHaveLength(APP_LIMITS.views)
})

// A reader that stays open while the folder changes

const titled = (id: string, title: string) => app(id, {}, view(`${id}/main`, { title }))
const shown = (id: string, title = "Main"): AppView => ({ id: `${id}/main`, title, blocks: [{ kind: "request" }] })
/** Replaces a file in one step, as an editor does. The draft has a name that the host ignores. */
const swap = (folder: string, name: string, content: unknown): void => {
  put(folder, ".draft", content)
  renameSync(join(folder, ".draft"), join(folder, name))
}
/** The views that the folder gives now, or the code of the refusal. */
async function ask(reader: StudioReader | null, signal = new AbortController().signal) {
  if (reader === null) throw new Error("expected an installed app")
  try {
    const page = await reader.read({ query: APPS_QUERY, args: {}, limit: 1 }, signal)
    expect(page).toEqual({ rows: [{ table: "views", id: "local", rev: 1, row: { views: expect.any(Array) } }] })
    return page?.rows[0]?.row.views as unknown as AppView[]
  } catch (error) {
    if (error instanceof StudioRefusal) return error.message
    throw error
  }
}

test("every question shows the folder as it is now", async () => {
  const folder = makeFolder()
  put(folder, "handoff.json", EXAMPLE)
  const { problems, reader } = await load(folder)
  put(folder, ".draft", titled("one", "First"))
  expect(await ask(reader)).toEqual([HANDOFF])
  renameSync(join(folder, ".draft"), join(folder, "one.json"))
  expect(await ask(reader)).toEqual([HANDOFF, shown("one", "First")])
  swap(folder, "one.json", titled("one", "Other"))
  expect(await ask(reader)).toEqual([HANDOFF, shown("one", "Other")])
  // An edit in place that keeps the size counts as well.
  put(folder, "one.json", titled("one", "Third"))
  expect(await ask(reader)).toEqual([HANDOFF, shown("one", "Third")])
  rmSync(join(folder, "handoff.json"))
  expect(await ask(reader)).toEqual([shown("one", "Third")])

  // Without a view the question is refused, and the same reader recovers.
  rmSync(join(folder, "one.json"))
  expect(await ask(reader)).toBe("not_found")
  rmSync(folder, { recursive: true })
  expect(await ask(reader)).toBe("not_found")
  expect(existsSync(folder)).toBe(false)
  mkdirSync(folder, { mode: 0o700 })
  put(folder, "handoff.json", EXAMPLE)
  expect(await ask(reader)).toEqual([HANDOFF])
  expect(problems).toEqual([])
})

test("an app that turns unsafe or asks for more is gone at the next question and returns once it is repaired", async () => {
  const folder = makeFolder()
  const outside = join(folder, "../outside.json")
  writeFileSync(outside, JSON.stringify(app("one")), { mode: 0o600 })
  const path = join(folder, "one.json")
  put(folder, "one.json", app("one"))
  const { problems, reader } = await load(folder)
  const render = { kind: "view", module: "view.ts" }
  const changes: Array<[change: () => void, problem: string]> = [
    [() => put(folder, "one.json", `{"id":"${BROKEN_WORDS}`), "apps/one manifest_invalid"],
    [() => swap(folder, "one.json", app("one", { capabilities: ["net:example.invalid"] })), "apps/one capability_requested"],
    [() => swap(folder, "one.json", app("one", { flows: ["flows/a.ts"] })), "apps/one unsupported_field"],
    [() => swap(folder, "one.json", app("one", {}, view("one/main", { render }))), "apps/one code_refused"],
    [() => swap(folder, "one.json", says(`${BROKEN_WORDS}\n`)), "apps/one text_invalid"],
    [() => swap(folder, "one.json", " ".repeat(APP_LIMITS.fileBytes + 1)), "apps/one too_large"],
    [() => chmodSync(path, 0o644), "apps/one not_private"],
    [() => {
      rmSync(path)
      symlinkSync(outside, path)
    }, "apps/one not_regular"],
    [() => {
      rmSync(path)
      linkSync(outside, path)
    }, "apps/one linked"],
    [() => swap(folder, "two.json", app("one")), "apps/one id_conflict,apps/two id_conflict"],
    [() => chmodSync(folder, 0o755), "apps folder_unsafe"],
    [() => {
      renameSync(folder, join(folder, "../moved"))
      symlinkSync(join(folder, "../moved"), folder)
    }, "apps folder_unsafe"]
  ]
  for (const [change, problem] of changes) {
    change()
    // The refusal is only its code, and asking twice reports the problem once.
    expect([await ask(reader), await ask(reader)], problem).toEqual(["not_found", "not_found"])
    expect(problems.splice(0).join()).toBe(problem)
    rmSync(folder, { recursive: true, force: true })
    rmSync(join(folder, "../moved"), { recursive: true, force: true })
    mkdirSync(folder, { mode: 0o700 })
    put(folder, "one.json", app("one"))
    expect(await ask(reader), problem).toEqual([shown("one")])
    expect(problems).toEqual([])
  }
  // Neither a removed link nor a removed second name touched the file outside.
  expect(readFileSync(outside, "utf8")).toBe(JSON.stringify(app("one")))
})

test("a problem is reported when it appears, and again only after it was gone", async () => {
  const folder = makeFolder()
  put(folder, "handoff.json", EXAMPLE)
  put(folder, "one.json", "broken")
  const { problems, reader } = await load(folder)
  const asked = async () => {
    // Many questions at once are no reason for many lines either.
    for (const views of await Promise.all(Array.from({ length: 16 }, () => ask(reader)))) expect(views).toContainEqual(HANDOFF)
    return problems.splice(0)
  }
  expect(await asked()).toEqual(["apps/one manifest_invalid"])
  expect(await asked()).toEqual([])
  swap(folder, "one.json", app("run"))
  put(folder, "two.json", "broken")
  expect(await asked()).toEqual(["apps/one id_reserved", "apps/two manifest_invalid"])
  rmSync(join(folder, "two.json"))
  swap(folder, "one.json", app("one"))
  expect(await asked()).toEqual([])
  swap(folder, "one.json", app("run"))
  expect(await asked()).toEqual(["apps/one id_reserved"])
})

test("a question never gets a view that was replaced before it was asked", async () => {
  const folder = makeFolder()
  for (let index = 0; index < APP_LIMITS.files; index += 1) put(folder, `app-${index}.json`, app(`app-${index}`))
  const { reader } = await load(folder)
  // Each round changes the first file at another moment of the look that already runs.
  for (let turns = 0; turns <= APP_LIMITS.files; turns += 1) {
    const early = ask(reader)
    for (let turn = 0; turn < turns; turn += 1) await new Promise<void>((next) => setImmediate(next))
    swap(folder, "app-0.json", titled("app-0", `Round ${turns}`))
    const late = await Promise.all([ask(reader), ask(reader)])
    for (const views of late) expect(views[0]).toEqual(shown("app-0", `Round ${turns}`))
    expect(await early).toHaveLength(APP_LIMITS.views)
  }
})

test("a question that is cancelled ends alone", async () => {
  const folder = makeFolder()
  put(folder, "handoff.json", EXAMPLE)
  const { problems, reader } = await load(folder)
  const endOf = (question: Promise<unknown>) => question.then(() => "answered", (error: Error) => error.name)
  // Nobody waits for this one, so it does not even open the folder.
  put(folder, "one.json", "broken")
  expect(await endOf(ask(reader, AbortSignal.abort()))).toBe("AbortError")
  expect(problems).toEqual([])

  const leaving = new AbortController()
  const [left, stayed] = [endOf(ask(reader, leaving.signal)), ask(reader)]
  leaving.abort()
  expect(await left).toBe("AbortError")
  expect(await stayed).toEqual([HANDOFF])
  expect(await ask(reader)).toEqual([HANDOFF])
  expect(problems).toEqual(["apps/one manifest_invalid"])
})

// A whole host with real connections

const REQUEST = "append src/slug.ts export const limit = 40"
const BROKEN_WORDS = "BROKEN-WORDS-91d2"
const read = (args: Json = {}, limit = 1) => ({ t: "read", query: APPS_QUERY, args, limit })
const refused = (code: string): HostFrame => ({ t: "refused", req: expect.any(String), code, detail: expect.any(String) })
const rows = (...views: AppView[]): HostFrame => ({
  t: "rows", req: expect.any(String), rows: [{ table: "views", id: "local", rev: 1, row: { views: views as unknown as Json } }]
})

function desk() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const folder = join(home, "apps")
  mkdirSync(home, { mode: 0o700 })
  const models = new Map<string, Scripted>()
  const open = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html>"]]),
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
  const enter = (studio: Studio): Promise<Peer[]> => Promise.all([
    Peer.native(studio.socket, studio.tokens.native), Peer.web(studio.url, studio.tokens.web)
  ])
  const prompts = (): string => [...models.values()].flatMap((model) => model.prompts).join("\n")
  const log = (): string => readFileSync(join(home, "logs/host.jsonl"), "utf8")
  return { base, home, folder, open, enter, prompts, log }
}
/** Every capability that the host announced, by id. */
const announced = ({ welcome }: Peer): string[] =>
  welcome?.t === "welcome" ? welcome.capabilities.map(({ id, state }) => `${id} ${state}`) : []

test("a real host serves an installed app to both clients until it is removed", async () => {
  const f = desk()
  mkdirSync(f.folder, { mode: 0o700 })
  put(f.folder, "handoff.json", EXAMPLE)
  put(f.folder, "broken.json", says(`${BROKEN_WORDS}\n`))
  const studio = await f.open()
  const peers = await f.enter(studio)
  const wrong: Json[] = [null, [], "", 0, { task: "t1" }, { path: "/etc/passwd" }]
  for (const peer of peers) {
    expect(announced(peer)).toContain("studio.apps proven")
    // No task exists yet and none is needed.
    expect(await peer.ask(read())).toEqual(rows(HANDOFF))
    for (const args of wrong) expect(await peer.ask(read(args))).toEqual(refused("invalid_payload"))
    expect(await peer.ask(read({}, 2))).toEqual(refused("invalid_payload"))
    // The other queries keep their own answers.
    expect(await peer.ask({ ...read(), query: "studio.other" })).toEqual(refused("unknown_tag"))
    expect(await peer.ask({ ...read({ task: "none", revision: 1 }), query: "task.request" })).toEqual(refused("not_found"))
  }

  // An app is no part of a task, its prompts or the view that every client holds.
  const [peer] = peers
  if (peer === undefined) throw new Error("expected a client")
  const id = await peer.start(REQUEST, f.base)
  await peer.until(() => peer.task(id).phase === "review")
  await studio.idle()
  expect([...new Set([...peer.rows.values()].map(({ table }) => table))].sort()).toEqual(["repo", "route", "task"])
  expect(f.prompts()).toContain(REQUEST)
  for (const words of ["Project handoff", NEXT, BROKEN_WORDS]) {
    expect(f.prompts()).not.toContain(words)
    expect(JSON.stringify([...peer.rows.values()])).not.toContain(words)
    expect(f.log()).not.toContain(words)
  }
  const faults = () => f.log().trimEnd().split("\n").map((line): Record<string, unknown> => JSON.parse(line))
    .filter(({ where }) => /^(?:apps|server)/.test(String(where)))
  const broken = { at: expect.any(Number), event: "fault", where: "apps/broken", code: "text_invalid" }
  expect(faults()).toEqual([broken])

  // The running host follows the folder. Both clients keep their connection and only ask again.
  const second = shown("second")
  const bothGet = async (answer: HostFrame) => {
    for (const each of peers) expect(await each.ask(read())).toEqual(answer)
  }
  put(f.folder, "second.json", app("second"))
  await bothGet(rows(HANDOFF, second))
  rmSync(join(f.folder, "handoff.json"))
  await bothGet(rows(second))
  rmSync(f.folder, { recursive: true })
  await bothGet(refused("not_found"))
  expect(existsSync(f.folder)).toBe(false)
  mkdirSync(f.folder, { mode: 0o700 })
  put(f.folder, "handoff.json", EXAMPLE)
  await bothGet(rows(HANDOFF))
  // All these questions added nothing to the log, and a refusal is no fault of the server.
  expect(faults()).toEqual([broken])
  await studio.close()

  const again = await f.open()
  for (const back of await f.enter(again)) expect(await back.ask(read())).toEqual(rows(HANDOFF))
  await again.close()

  rmSync(f.folder, { recursive: true })
  const bare = await f.open()
  const late = await f.enter(bare)
  for (const back of late) {
    // Everything a host announces without an app. A new built-in capability has to be added here by hand.
    expect(announced(back).sort()).toEqual([
      "repo.read proven", "task.followup proven", "task.history proven", "task.layout proven", "task.queue proven",
      "task.tray proven"
    ])
    expect(await back.ask(read())).toEqual(refused("unknown_tag"))
    expect(back.task(id).phase).toBe("review")
  }
  expect(existsSync(f.folder)).toBe(false)
  // A host that announced no apps never starts to serve them.
  mkdirSync(f.folder, { mode: 0o700 })
  put(f.folder, "handoff.json", EXAMPLE)
  for (const back of late) expect(await back.ask(read())).toEqual(refused("unknown_tag"))
})

test("no state of the apps folder keeps a host from starting", async () => {
  const f = desk()
  const states: Array<[make: () => void, problem: string]> = [
    [() => writeFileSync(f.folder, "a file", { mode: 0o600 }), "apps folder_unsafe"],
    [() => symlinkSync(join(f.home, "run"), f.folder), "apps folder_unsafe"],
    [() => {
      mkdirSync(f.folder)
      // Set apart from the umask of whoever runs this.
      chmodSync(f.folder, 0o755)
    }, "apps folder_unsafe"],
    [() => {
      mkdirSync(f.folder, { mode: 0o700 })
      put(f.folder, "handoff.json", EXAMPLE.slice(0, -40))
    }, "apps/handoff manifest_invalid"]
  ]
  for (const [make, problem] of states) {
    make()
    const studio = await f.open()
    const [peer] = await f.enter(studio)
    expect(peer?.row("repo", "orchard"), problem).toMatchObject({ ready: true })
    expect(peer === undefined ? [] : announced(peer)).not.toContain("studio.apps proven")
    expect(await peer?.ask(read())).toEqual(refused("unknown_tag"))
    await studio.close()
    const [where, code] = problem.split(" ")
    expect(f.log()).toContain(`"where":"${where}","code":"${code}"`)
    rmSync(f.folder, { recursive: true, force: true })
    rmSync(join(f.home, "logs"), { recursive: true })
  }
})
