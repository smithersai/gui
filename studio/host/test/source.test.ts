import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { MAX_READS, type Page, StudioServer, type StudioReader } from "../src/server.ts"
import { openSource, SOURCE_LIMITS, type SourceOptions } from "../src/source.ts"
import type { HostFrame, Json } from "../src/wire.ts"
import { build, fingerprint, git, makeProject, makeSettings, Peer, PRIVATE, scripted, SLUG } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const GIT = "/usr/bin/git"
const ACCENTED = "src/deep/\u00e9t\u00e9.ts"
const EDGE = "a".repeat(SOURCE_LIMITS.textBytes)
const GUIDE = "\ufeff# Guide\r\n\r\n\"caf\u00e9\" \u{1f333}\r\n"
/** Committed files that the reader has to list, in the byte order of their paths. */
const LISTED = [
  "docs/guide.md", "src/binary.ts", ACCENTED, "src/edge.ts", "src/escaped.ts", "src/large.ts", "src/latin.ts",
  "src/other.ts", "src/slug.ts"
]

const idOf = (path: string): string => createHash("sha256").update(path).digest("hex")
const filesIn = (base: string, filter = "", limit = 100) => ({ query: "repo.files", args: { repo: "orchard", base, filter }, limit })
const textIn = (base: string, path: string) => ({ query: "repo.text", args: { repo: "orchard", base, path }, limit: 1 })
const listOf = (paths: readonly string[]) => paths.map((path) => ({ table: "file", id: idOf(path), rev: 1, row: { path } }))
const sourceOf = (path: string, text: string) => [{ table: "source", id: idOf(path), rev: 1, row: { path, text } }]

function commit(project: string, files: Record<string, string | Uint8Array>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true })
    writeFileSync(join(project, path), content)
  }
  git(project, "add", "--", ...Object.keys(files))
  git(project, "commit", "--quiet", "--message", "more")
  return git(project, "rev-parse", "HEAD")
}

function place() {
  const { project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { project, root }
}

/** A whole host over a repository whose scope is the folder src/ and one file outside it. */
async function desk() {
  const { project, root } = place()
  const base = commit(project, {
    "docs/guide.md": GUIDE, "docs/new.md": "a path that a model may only create\n", "docs/other.md": "outside\n",
    [ACCENTED]: "export {}\n", "src/edge.ts": EDGE, "src/large.ts": `${EDGE}a`, "src/escaped.ts": "\u0001".repeat(60_000),
    "src/binary.ts": "a\0b", "src/latin.ts": new Uint8Array([0x61, 0xff, 0x62]),
    "src/secrets.ts": `export const key = "${PRIVATE}"\n`, "src/settings.json": "{}\n", "src/.hidden.ts": "export {}\n"
  })
  const home = join(root, "home")
  const studio = await openStudio({
    home, assets: new Map([["/index.html", "<!doctype html>"]]),
    settings: makeSettings(project, {
      repositories: [{
        id: "orchard", name: "Orchard", path: project, folders: ["src/"], files: ["docs/guide.md"], create: ["docs/new.md"]
      }]
    }),
    connect: ({ route }) => scripted(route, build)
  })
  cleanups.push(() => studio.close())
  await studio.idle()
  return { project, home, base, studio, log: () => readFileSync(join(home, "logs/host.jsonl"), "utf8") }
}

const read = (peer: Peer, request: { query: string; args: Json; limit: number }): Promise<HostFrame> => peer.ask({ t: "read", ...request })
const enter = (studio: Studio): Promise<Peer> => Peer.native(studio.socket, studio.tokens.native)

test("the person browses committed source of the pinned base from both apps", async () => {
  const f = await desk()
  const before = fingerprint(f.project)
  const app = await enter(f.studio)
  const page = await Peer.web(f.studio.url, f.studio.tokens.web)
  for (const peer of [app, page]) {
    expect(peer.welcome).toMatchObject({ door: "person", capabilities: expect.arrayContaining([{ id: "repo.read", state: "proven" }]) })
    const all = await read(peer, filesIn(f.base))
    expect(all).toEqual({ t: "rows", req: expect.any(String), rows: listOf(LISTED) })
    expect("next" in all).toBe(false)
    // The checkout holds an unfinished edit of this file, and the commit does not.
    expect(readFileSync(join(f.project, "src/slug.ts"), "utf8")).toContain("half finished")
    const slug = await read(peer, textIn(f.base, "src/slug.ts"))
    expect(slug).toEqual({ t: "rows", req: expect.any(String), rows: sourceOf("src/slug.ts", SLUG) })
    expect("next" in slug).toBe(false)
    expect(await read(peer, textIn(f.base, "docs/guide.md"))).toMatchObject({ rows: sourceOf("docs/guide.md", GUIDE) })
    expect(await read(peer, textIn(f.base, "src/edge.ts"))).toMatchObject({ rows: sourceOf("src/edge.ts", EDGE) })
  }
  expect(await read(app, filesIn(f.base, "SLUG"))).toMatchObject({ rows: listOf(["src/slug.ts"]) })
  expect(await read(app, filesIn(f.base, "\u00c9T\u00c9"))).toMatchObject({ rows: listOf([ACCENTED]) })
  expect(await read(app, filesIn(f.base, "", 2))).toMatchObject({ rows: listOf(LISTED.slice(0, 2)), next: "more" })
  expect(fingerprint(f.project)).toEqual(before)
  expect(git(f.project, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main")
})

test("a real host refuses everything else with a fixed code and records none of it", async () => {
  const f = await desk()
  const peer = await enter(f.studio)
  const { base } = f
  const args = { repo: "orchard", base, path: "src/slug.ts" }
  const cases: Array<[code: string, requests: Array<{ query: string; args: Json; limit: number }>]> = [
    ["unknown_tag", [{ query: "history", args: {}, limit: 1 }, { ...textIn(base, "src/slug.ts"), query: "repo.write" }]],
    ["invalid_payload", [
      { query: "repo.text", args: null, limit: 1 }, { query: "repo.text", args: ["orchard"], limit: 1 },
      { query: "repo.text", args: { repo: "orchard", base }, limit: 1 },
      { query: "repo.text", args: { ...args, line: "1" }, limit: 1 },
      { query: "repo.text", args: { ...args, path: 1 }, limit: 1 },
      { query: "repo.text", args, limit: 2 },
      textIn(base, ""), textIn(base, "\u00e9".repeat(257)),
      textIn(base.slice(0, 12), "src/slug.ts"), textIn("HEAD", "src/slug.ts"), textIn(base.toUpperCase(), "src/slug.ts"),
      filesIn(base, "", 101), filesIn(base, "\u00e9".repeat(81)), { ...filesIn(base), args }
    ]],
    ["stale_subject", [filesIn("0".repeat(40)), textIn(git(f.project, "rev-parse", "HEAD^"), "src/slug.ts")]],
    ["not_found", [
      { query: "repo.text", args: { ...args, repo: "meadow" }, limit: 1 },
      // Outside the scope, untracked, private by name, of another type, or absent. The reply does not say which.
      ...[
        "notes.txt", "scratch.txt", "docs/other.md", "docs/new.md", "src/secrets.ts", "src/settings.json", "src/.hidden.ts",
        "src/missing.ts", "src", "src/", ".git/config", "/etc/hosts", join(f.project, "src/slug.ts"), "./src/slug.ts",
        "src/../src/slug.ts", "src/../notes.txt", "../orchard/src/slug.ts", "src\\slug.ts", "src/slug.ts\n", "--help",
        `${base}:notes.txt`, ":(top)src/slug.ts", "SRC/slug.ts"
      ].map((path) => textIn(base, path)),
      // In the scope and listed, but not text.
      textIn(base, "src/binary.ts"), textIn(base, "src/latin.ts")
    ]],
    // One byte too long, and one whose escapes do not fit in a frame.
    ["over_limit", [textIn(base, "src/large.ts"), textIn(base, "src/escaped.ts")]]
  ]
  for (const [code, requests] of cases) {
    for (const request of requests) {
      const reply = await read(peer, request)
      expect([request, reply]).toEqual([request, { t: "refused", req: expect.any(String), code, detail: expect.any(String) }])
      expect(JSON.stringify(reply)).not.toMatch(/slug|notes|secrets|orchard|[0-9a-f]{40}/)
    }
  }
  // A list never hints at what it leaves out.
  for (const filter of ["notes", "secrets", "hidden", "docs/new", "scratch"]) {
    expect(await read(peer, filesIn(base, filter))).toMatchObject({ t: "rows", rows: [] })
  }
  expect(await read(peer, textIn(base, "src/slug.ts"))).toMatchObject({ rows: sourceOf("src/slug.ts", SLUG) })
  const log = f.log()
  for (const text of ["server/read", "repo.text", "slug", "src/", "secrets", PRIVATE, base]) expect(log).not.toContain(text)
})

test("a new base replaces the old one, and a repository that stops being ready is closed", async () => {
  const f = await desk()
  const peer = await enter(f.studio)
  expect((await read(peer, filesIn(f.base))).t).toBe("rows")
  const next = commit(f.project, { "src/fresh.ts": "export const fresh = 1\n" })
  await peer.until(() => peer.row("repo", "orchard")?.base === next)
  expect(await read(peer, filesIn(f.base))).toMatchObject({ t: "refused", code: "stale_subject" })
  expect(await read(peer, filesIn(next, "fresh"))).toMatchObject({ rows: listOf(["src/fresh.ts"]) })

  symlinkSync("../notes.txt", join(f.project, "src/link.ts"))
  git(f.project, "add", "src/link.ts")
  git(f.project, "commit", "--quiet", "--message", "link")
  await peer.until(() => peer.row("repo", "orchard")?.ready === false)
  for (const base of [next, git(f.project, "rev-parse", "HEAD")]) {
    expect(await read(peer, textIn(base, "src/fresh.ts"))).toMatchObject({ t: "refused", code: "stale_subject" })
  }
})

// The reader alone, on real Git, where a test controls the row and watches every Git process.

/** Records the arguments of each call. A `script` can act before the real Git takes over. */
function program(root: string, script = "") {
  const file = join(root, "git-spy")
  const record = join(root, "calls")
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${record}'\n${script}\nexec ${GIT} "$@"\n`)
  chmodSync(file, 0o755)
  const calls = (): string[] => (existsSync(record) ? readFileSync(record, "utf8").split("\n").slice(0, -1) : [])
  return { file, calls }
}

function reader(root: string, project: string, base: string, more: Partial<SourceOptions> = {}): StudioReader {
  const home = join(root, "reader")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return openSource({
    git: GIT, home, baseOf: () => base, signal: new AbortController().signal,
    repositories: [{ id: "orchard", path: project, folders: ["src/"], files: [] }], ...more
  })
}

const never = new AbortController().signal
const pathsOf = (page: Page | null): unknown[] => page?.rows.map(({ row }) => row.path) ?? []
async function codeOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(() => "served", (error: { code?: unknown }) => error.code)
}

test("links, submodules and replaced objects cannot change what a commit shows", async () => {
  const { project, root } = place()
  symlinkSync("../notes.txt", join(project, "src/link.ts"))
  git(project, "add", "src/link.ts")
  git(project, "update-index", "--add", "--cacheinfo", `160000,${git(project, "rev-parse", "HEAD")},src/module.ts`)
  const head = commit(project, { "src/plain.ts": "export {}\n" })
  const tree = git(project, "ls-tree", "-r", head)
  expect(tree).toMatch(/^120000 blob .*\tsrc\/link\.ts$/m)
  expect(tree).toMatch(/^160000 commit .*\tsrc\/module\.ts$/m)
  // Everyday Git would now show the private note in place of this file.
  git(project, "replace", git(project, "rev-parse", `${head}:src/slug.ts`), git(project, "rev-parse", `${head}:notes.txt`))
  expect(git(project, "show", `${head}:src/slug.ts`)).toBe(PRIVATE)

  const source = reader(root, project, head)
  expect(pathsOf(await source.read(filesIn(head), never))).toEqual(["src/other.ts", "src/plain.ts", "src/slug.ts"])
  for (const path of ["src/link.ts", "src/module.ts"]) expect(await codeOf(source.read(textIn(head, path), never))).toBe("not_found")
  expect((await source.read(textIn(head, "src/slug.ts"), never))?.rows).toEqual(sourceOf("src/slug.ts", SLUG))

  // Bytes that do not belong to the object id are never shown, whoever produced them.
  const forged = program(root, `case "$*" in *"cat-file blob"*) printf tampered; exit 0;; esac`)
  expect(await codeOf(reader(root, project, head, { git: forged.file }).read(textIn(head, "src/slug.ts"), never))).toBe("git_failed")
  // The folder was replaced by a link after settings accepted it.
  const moved = join(root, "moved")
  symlinkSync(project, moved)
  const linked = reader(root, project, head, { repositories: [{ id: "orchard", path: moved, folders: ["src/"], files: [] }] })
  expect(await codeOf(linked.read(filesIn(head), never))).toBe("unsafe_path")
})

test("one list serves a base, Git never sees a requested path, and nothing runs before a request", async () => {
  const { project, root } = place()
  const many = Object.fromEntries(Array.from({ length: 101 }, (_, at) => [`src/many/f${String(at).padStart(3, "0")}.ts`, "export {}\n"]))
  let base = commit(project, many)
  const { calls, file } = program(root)
  const source = reader(root, project, base, { git: file, baseOf: () => base })
  expect(calls()).toEqual([])
  const lists = (): number => calls().filter((line) => line.includes("ls-tree")).length

  const [first, second] = await Promise.all([source.read(filesIn(base, "many/"), never), source.read(filesIn(base, "MANY/F0"), never)])
  expect([first?.rows.length, first?.next]).toEqual([100, "more"])
  // Exactly one hundred matches leave nothing out.
  expect([second?.rows.length, second !== null && "next" in second]).toEqual([100, false])
  expect(pathsOf(await source.read(filesIn(base, "many/f10"), never))).toEqual(["src/many/f100.ts"])
  await source.read(textIn(base, "src/many/f042.ts"), never)
  expect(await codeOf(source.read(textIn(base, "notes.txt"), never))).toBe("not_found")
  expect(lists()).toBe(1)
  expect(calls().join("\n")).not.toMatch(/f042\.ts|notes/)

  base = commit(project, { "src/later.ts": "export {}\n" })
  expect(pathsOf(await source.read(filesIn(base, "later"), never))).toEqual(["src/later.ts"])
  expect(lists()).toBe(2)

  // A scope that only creates files has nothing to read, so Git is not asked for the whole commit.
  const empty = reader(root, project, base, { git: file, repositories: [{ id: "orchard", path: project, folders: [], files: [] }] })
  expect(await empty.read(filesIn(base), never)).toEqual({ rows: [] })
  expect(lists()).toBe(2)
  const whole = reader(root, project, base, { repositories: [{ id: "orchard", path: project, folders: ["./"], files: [] }] })
  expect(pathsOf(await whole.read(filesIn(base, "notes"), never))).toEqual(["notes.txt"])
})

test("a move during a read, a limit, a slow Git and a departed peer all end without content", async () => {
  const { project, root } = place()
  const base = git(project, "rev-parse", "HEAD")
  let asked = 0
  const moving = reader(root, project, base, { baseOf: () => (asked++ === 0 ? base : null) })
  expect(await codeOf(moving.read(filesIn(base), never))).toBe("stale_subject")

  for (const limits of [{ listingBytes: 10 }, { indexedFiles: 1 }]) {
    expect(await codeOf(reader(root, project, base, { limits }).read(filesIn(base), never))).toBe("over_limit")
  }
  const single = reader(root, project, base, { limits: { active: 1 } })
  const both = [single.read(filesIn(base), never), single.read(filesIn(base), never)]
  expect(await Promise.all(both.map(codeOf))).toEqual(["served", "over_limit"])
  expect(await codeOf(single.read(filesIn(base), never))).toBe("served")

  const slow = program(root, `case "$*" in *"cat-file"*) exec /bin/sleep 30;; esac`)
  const started = performance.now()
  const late = reader(root, project, base, { git: slow.file, limits: { commandMs: 1_500 } })
  expect(await codeOf(late.read(textIn(base, "src/slug.ts"), never))).toBe("timed_out")
  const gone = new AbortController()
  const left = codeOf(reader(root, project, base, { git: slow.file }).read(textIn(base, "src/slug.ts"), gone.signal))
  const waiting = slow.calls().length
  while (slow.calls().length < waiting + 2) await Bun.sleep(5)
  gone.abort()
  expect(await left).toBe("git_failed")
  expect(performance.now() - started).toBeLessThan(20_000)

  // A failed list is not kept, so the next request reads it again.
  const flaky = program(root, `if [ ! -e '${join(root, "broken")}' ]; then : > '${join(root, "broken")}'; exit 1; fi`)
  const again = reader(root, project, base, { git: flaky.file })
  expect(await codeOf(again.read(filesIn(base), never))).toBe("git_failed")
  expect(pathsOf(await again.read(filesIn(base), never))).toEqual(["src/other.ts", "src/slug.ts"])
})

// The server boundary, with and without a reader.

async function serve(source?: StudioReader) {
  const home = mkdtempSync(join(tmpdir(), "s-"))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const faults: string[] = []
  const tokens = { web: "w".repeat(43), native: "n".repeat(43) }
  const unused = (): never => {
    throw new Error("a read reached the service")
  }
  const server = await StudioServer.start({
    tokens, socket: join(home, "s"), assets: new Map(), onFault: (where) => void faults.push(where),
    service: { view: () => ({ epoch: "e1", cursor: "c1", rows: [] }), submit: unused, replay: unused, press: unused, blob: unused },
    ...(source === undefined ? {} : { reader: source })
  })
  cleanups.push(() => server.stop())
  return { faults, peer: await Peer.native(join(home, "s"), tokens.native) }
}

test("a host without a reader keeps refusing every query and announces nothing", async () => {
  const { faults, peer } = await serve()
  expect(peer.welcome).toMatchObject({ capabilities: [] })
  for (const request of [filesIn("0".repeat(40)), textIn("0".repeat(40), "src/slug.ts")]) {
    expect(await read(peer, request)).toMatchObject({ t: "refused", code: "unknown_tag" })
  }
  expect(faults).toEqual([])
})

test("the server bounds waiting queries and hides why one failed", async () => {
  const gate = Promise.withResolvers<void>()
  let answer = async (): Promise<Page | null> => {
    await gate.promise
    return { rows: [] }
  }
  const { faults, peer } = await serve({ capability: "repo.read", read: () => answer() })
  const asked = Array.from({ length: MAX_READS + 1 }, () => read(peer, filesIn("0".repeat(40))))
  expect(await asked.at(-1)).toMatchObject({ t: "refused", code: "over_limit" })
  gate.resolve()
  for (const reply of await Promise.all(asked.slice(0, -1))) expect(reply.t).toBe("rows")

  answer = async () => null
  expect(await read(peer, filesIn(""))).toMatchObject({ t: "refused", code: "unknown_tag" })
  answer = async () => ({ rows: sourceOf("src/a.ts", "\n".repeat(140_000)) })
  expect(await read(peer, filesIn(""))).toMatchObject({ t: "refused", code: "over_limit" })
  expect(faults).toEqual([])
  answer = async () => {
    throw new Error("/private/path")
  }
  const hidden = await read(peer, filesIn(""))
  expect(hidden).toMatchObject({ t: "refused", code: "unavailable" })
  expect(JSON.stringify(hidden)).not.toContain("private")
  expect(faults).toEqual(["read"])
})
