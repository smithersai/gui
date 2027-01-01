/**
 * Files that a model deletes, from one line of its reply to the branch. protocol/FILE-EDITS.md holds the rules. Each
 * deletion happens in a private checkout, so most tests also prove that nothing else is gone.
 */
import { Database } from "bun:sqlite"
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openStudio } from "../src/app.ts"
import { CHANGE_LIMITS, ChangeError, type ChangeErrorCode, type EarlierChange, type Plan, SourceChange } from "../src/changes.ts"
import type { Candidate } from "../src/domain.ts"
import { openEnactment } from "../src/enact.ts"
import { EvidenceStore } from "../src/evidence.ts"
import type { TerminalReport } from "../src/flows.ts"
import { GitWorkspaces } from "../src/git.ts"
import type { WorkerRoute } from "../src/worker.ts"
import { marksOf, type Part, replyTo } from "./support/reply.ts"
import { fingerprint, git, judge, makeProject, makeSettings, Peer, type Scripted, scripted, SLUG } from "./support/scripted.ts"

setDefaultTimeout(120_000)

const root = await realpath(await mkdtemp(join(tmpdir(), "studio-delete-")))
afterAll(() => rm(root, { recursive: true, force: true }))
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Texts = Record<string, string>

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex")

/** The digest that the prompt gives for a current file. A file that it does not list gets one that fits nothing. */
function digestIn(prompt: string, path: string): string {
  const rows = prompt.slice(prompt.indexOf("\nDIGESTS\n")).split("\n")
  return rows.find((row) => row.endsWith(` ${JSON.stringify(path)}`))?.slice(0, 64) ?? "0".repeat(64)
}

/** Puts whole lines just before the end line of a reply. */
function withRows(prompt: string, rows: readonly string[], parts: readonly Part[] = [], note = "Done."): string {
  const end = `@@@ ${marksOf(prompt).mark} end\n`
  return replyTo(prompt, parts, note).replace(end, () => rows.map((row) => `${row}\n`).join("") + end)
}

/** The reply of a careful model that edits some files and deletes others. */
function answer(prompt: string, parts: readonly Part[], deleted: readonly string[] = []): string {
  const { mark } = marksOf(prompt)
  return withRows(prompt, deleted.map((path) => `@@@ ${mark} delete ${JSON.stringify(path)} ${digestIn(prompt, path)}`), parts)
}

// One change in a checkout that is laid out as GitWorkspaces leaves it, without running Git

let made = 0
async function checkoutWith(files: Texts) {
  const stateDir = join(root, `state-${made++}`)
  const project = join(root, "project")
  const checkout = join(stateDir, "checkouts", "one")
  const adminDir = join(project, ".git", "worktrees", "one")
  await mkdir(join(stateDir, "scratch"), { recursive: true })
  await mkdir(checkout, { recursive: true })
  await writeFile(join(checkout, ".git"), `gitdir: ${adminDir}\n`)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(checkout, path)), { recursive: true })
    await writeFile(join(checkout, path), text)
  }
  return { stateDir, workspace: { project, checkout, adminDir } }
}

/** Every regular file except the link to the repository. */
async function onDisk(checkout: string): Promise<Texts> {
  const found: Texts = {}
  for (const name of await readdir(checkout, { recursive: true })) {
    const path = join(checkout, name)
    if (name !== ".git" && (await lstat(path)).isFile()) found[name] = await readFile(path, "utf8")
  }
  return found
}

/** Returns the refusal code and checks that its message is fixed text. */
async function refusal(work: () => unknown): Promise<string> {
  try {
    await work()
  } catch (error) {
    if (!(error instanceof ChangeError)) throw error
    expect(error.message).toMatch(/^[a-z_]+(?: \([A-Za-z0-9 -]+\))?$/)
    return error.code
  }
  return "accepted"
}

test("a deleted file leaves the private checkout, and nothing else does", async () => {
  const at = await checkoutWith({ "src/a.ts": "a\n", "src/old/b.ts": "b\n", "src/$&.ts": "", "src/near.ts": "near\n" })
  const { checkout } = at.workspace
  const files = ["src/old/b.ts", "src/a.ts", "src/$&.ts"]
  const change = await SourceChange.open({ ...at, request: "r", files, create: [] })
  expect(change.prompt).toContain(`\nDIGESTS\nThe SHA-256 of each current file. Only a delete line needs it.\n${[
    `${sha256("")} "src/$&.ts"`, `${sha256("a\n")} "src/a.ts"`, `${sha256("b\n")} "src/old/b.ts"`
  ].join("\n")}\n`)

  const plan = change.plan(answer(change.prompt, [{ path: "src/a.ts", kind: "replace", content: "A\n" }], ["src/old/b.ts", "src/$&.ts"]))
  expect(plan.files).toEqual([
    { path: "src/$&.ts", kind: "deleted", before: sha256(""), after: null, bytes: 0 },
    { path: "src/a.ts", kind: "modified", before: sha256("a\n"), after: sha256("A\n"), bytes: 2 },
    { path: "src/old/b.ts", kind: "deleted", before: sha256("b\n"), after: null, bytes: 0 }
  ])
  expect(await change.apply(plan)).toEqual({ kind: "applied", files: plan.files })
  expect(await onDisk(checkout)).toEqual({ "src/a.ts": "A\n", "src/near.ts": "near\n" })
  // Git records no folder, so the empty one is left alone.
  expect((await lstat(join(checkout, "src/old"))).isDirectory()).toBe(true)
  expect(await readdir(join(at.stateDir, "scratch"))).toEqual([])
})

test("a deletion without the exact digest, outside the scope or next to other text is refused as a whole", async () => {
  const at = await checkoutWith({
    "src/a.ts": "a\n", "src/b.ts": "b\n", "src/near.ts": "near\n", "src/logo.png": "png\n", "package.json": "{}\n"
  })
  const { checkout } = at.workspace
  await symlink("a.ts", join(checkout, "src/soft.ts"))
  const change = await SourceChange.open({
    ...at, request: "r", files: ["src/a.ts", "src/b.ts"], create: ["src/new.ts"], createIn: ["src/"]
  })
  const { prompt } = change
  const before = await onDisk(checkout)
  const line = (rest: string): string => `@@@ ${marksOf(prompt).mark} ${rest}`
  const row = (path: string, digest: string): string => line(`delete ${JSON.stringify(path)} ${digest}`)
  const [a, b] = [sha256("a\n"), sha256("b\n")]
  const good = row("src/a.ts", a)
  expect(await refusal(() => change.plan(withRows(prompt, [good])))).toBe("accepted")

  const replies: Array<[ChangeErrorCode, string[]]> = [
    ["bad_reply", [
      ...[
        [line('delete "src/a.ts"')], [line(`delete ${a}`)], [line("delete")], [line(`delete "src/a.ts ${a}`)], [`${good} now`],
        // The digest of another file, of other text and in another spelling
        [row("src/a.ts", b)], [row("src/a.ts", sha256("A\n"))], [row("src/a.ts", a.toUpperCase())], [row("src/a.ts", a.slice(1))],
        [good, "a"], [good, good], [good, line("old"), "a", line("new"), "b"], [line('edit "src/b.ts"'), good],
        Array.from({ length: CHANGE_LIMITS.edits + 1 }, (_, at) => row(`src/n${at}.ts`, a))
      ].map((rows) => withRows(prompt, rows)),
      // One file cannot be both changed and deleted.
      withRows(prompt, [good], [{ path: "src/a.ts", kind: "replace", content: "A\n" }])
    ]],
    ["out_of_scope", [
      row("src/near.ts", sha256("near\n")), row("src/logo.png", sha256("png\n")), row("package.json", sha256("{}\n")),
      ...["src/soft.ts", "src/new.ts", "src/A.ts", "src", "src/", "./src/a.ts", ".git", "../a.ts", "/etc/hosts", "__proto__"]
        .map((path) => row(path, a))
    ].map((bad) => withRows(prompt, [row("src/b.ts", b), bad]))]
  ]
  for (const [code, texts] of replies) {
    for (const text of texts) expect([text, await refusal(() => change.plan(text))]).toEqual([text, code])
  }
  expect(await onDisk(checkout)).toEqual(before)
})

test("a file that is no longer the one the model read is never deleted", async () => {
  const outside = join(root, "outside")
  await mkdir(outside)
  await writeFile(join(outside, "old.ts"), "old\n")
  const disturbances: Array<[code: ChangeErrorCode, why: string, disturb: (src: string) => Promise<unknown>]> = [
    ["stale_base", "other text", (src) => writeFile(join(src, "old.ts"), "mine\n")],
    ["stale_base", "another mode", (src) => chmod(join(src, "old.ts"), 0o755)],
    ["unsafe_file", "already gone", (src) => rm(join(src, "old.ts"))],
    ["unsafe_file", "a second name", (src) => link(join(src, "old.ts"), join(src, "twin.ts"))],
    ["unsafe_file", "a link to the same text", async (src) => {
      await rm(join(src, "old.ts"))
      await symlink(join(outside, "old.ts"), join(src, "old.ts"))
    }],
    ["unsafe_file", "a folder", async (src) => {
      await rm(join(src, "old.ts"))
      await mkdir(join(src, "old.ts"))
      await writeFile(join(src, "old.ts/inner.ts"), "inner\n")
    }],
    ["unsafe_file", "a linked folder above it", async (src) => {
      await rename(src, `${src}-moved`)
      await symlink(outside, src)
    }]
  ]
  for (const [code, why, disturb] of disturbances) {
    const at = await checkoutWith({ "src/old.ts": "old\n" })
    const { checkout } = at.workspace
    const change = await SourceChange.open({ ...at, request: "r", files: ["src/old.ts"], create: [] })
    const plan = change.plan(answer(change.prompt, [], ["src/old.ts"]))
    await disturb(join(checkout, "src"))
    const before = await onDisk(checkout)
    expect([why, await refusal(() => change.apply(plan))]).toEqual([why, code])
    expect([why, await onDisk(checkout)]).toEqual([why, before])
    expect(await readdir(join(at.stateDir, "scratch"))).toEqual([])
  }
  expect(await onDisk(outside)).toEqual({ "old.ts": "old\n" })
})

// The superuser ignores directory permissions, so this failure cannot be produced as root.
test.skipIf(process.getuid?.() === 0)("a deletion that fails midway is reported, and every byte is still on disk", async () => {
  const at = await checkoutWith({ "lib/a.ts": "a\n", "src/b.ts": "b\n", "web/c.ts": "c\n" })
  const { checkout } = at.workspace
  const files = ["lib/a.ts", "src/b.ts", "web/c.ts"]
  const change = await SourceChange.open({ ...at, request: "r", files, create: [] })
  const plan = change.plan(answer(change.prompt, [], files))
  await chmod(join(checkout, "src"), 0o555)
  const outcome = await change.apply(plan)
  await chmod(join(checkout, "src"), 0o755)
  expect(outcome.kind).toBe("incomplete")
  expect(outcome.files).toMatchObject([
    { path: "lib/a.ts", state: "after" }, { path: "src/b.ts", state: "before" }, { path: "web/c.ts", state: "before" }
  ])
  expect(await onDisk(checkout)).toEqual({ "src/b.ts": "b\n", "web/c.ts": "c\n" })
  const [staging = ""] = await readdir(join(at.stateDir, "scratch"))
  expect(await onDisk(join(at.stateDir, "scratch", staging))).toEqual({ "0": "a\n" })
})

const START: Texts = { "src/a.ts": "a\n", "src/b.ts": "b\n", "src/old/c.ts": "c\n" }
const NEW = ["src/new.ts", "src/old/new.ts"]
const listed = ({ files }: Plan): EarlierChange["files"] =>
  files.map(({ kind, path }) => ({ path, change: kind === "created" ? "added" : kind }))
/** What Git would list for these files, compared with the starting commit. */
const changesOf = (texts: Texts): EarlierChange["files"] =>
  [...new Set([...Object.keys(START), ...Object.keys(texts)])].sort().filter((path) => texts[path] !== START[path])
    .map((path) => ({ path, change: texts[path] === undefined ? "deleted" : START[path] === undefined ? "added" : "modified" }))

test("random turns that delete, restore and rewrite files always give the whole difference from the start", async () => {
  let state = 5
  const random = (limit: number): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
  for (let task = 1; task <= 6; task += 1) {
    // The oracle. It never asks changes.ts what a turn should give.
    let tree = START
    let earlier: EarlierChange | undefined
    for (let turn = 1; turn <= 25; turn += 1) {
      const at = await checkoutWith(START)
      const change = await SourceChange.open({
        ...at, request: `Turn ${turn}`, files: Object.keys(START), create: [], createIn: ["src/"], earlier
      })
      const next = { ...tree }
      const parts: Part[] = []
      const deleted: string[] = []
      for (const path of [...Object.keys(START), ...NEW].filter(() => random(3) === 0)) {
        const [now, first] = [tree[path], START[path]]
        if (now !== undefined && random(2) === 0) {
          deleted.push(path)
          delete next[path]
          continue
        }
        const content = first !== undefined && first !== now && random(2) === 0 ? first : `row ${random(1e9)}\n`
        parts.push({ path, kind: now === undefined ? "create" : "replace", content })
        next[path] = content
      }
      const reply = answer(change.prompt, parts, deleted)
      const files = changesOf(next)
      if (parts.length + deleted.length === 0 || files.length === 0) {
        expect([task, turn, await refusal(() => change.plan(reply))]).toEqual([task, turn, "no_change"])
        continue
      }
      const plan = change.plan(reply)
      expect([task, turn, listed(plan)]).toEqual([task, turn, files])
      expect((await change.apply(plan)).kind).toBe("applied")
      expect([task, turn, await onDisk(at.workspace.checkout)]).toEqual([task, turn, next])
      tree = next
      earlier = { folder: at.workspace.checkout, files }
    }
  }
})

// Turns on a real repository, sealed by Git and enacted without the rest of the host

const ROUTE: WorkerRoute = {
  id: "builder", provider: "anthropic", family: "opus", account: "work", payer: "plan",
  destination: "anthropic", model: "fixture-build-1", effort: "xhigh"
}
const KEEP = "export const keep = 1\n"
const LEGACY = "\ufeffexport const legacy = 1\r\nexport const kept = 'é'"
/** In a diff, these removed lines read like file headers and an old conflict. */
const QUERY = "-- one\n++ two\n<<<<<<< old\n"

async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-delete-turns-")))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const project = join(home, "project")
  const stateDir = join(home, "git-state")
  mkdirSync(join(project, "src/old"), { recursive: true })
  mkdirSync(stateDir, { mode: 0o700 })
  git(project, "init", "--quiet", "--initial-branch=main")
  for (const [path, text] of [["src/keep.ts", KEEP], ["src/old/legacy.ts", LEGACY], ["src/query.sql", QUERY]] as const) {
    writeFileSync(join(project, path), text)
  }
  chmodSync(join(project, "src/old/legacy.ts"), 0o755)
  git(project, "add", "--all")
  git(project, "commit", "--quiet", "--message", "fixture")
  const base = git(project, "rev-parse", "HEAD")

  const db = new Database(":memory:")
  cleanups.push(() => db.close())
  const builder = scripted(ROUTE, () => "")
  const { enact } = await openEnactment({
    grant: {
      repos: [{ id: "orchard", project, files: [], create: [], folders: ["src/"] }],
      routes: [{ role: "build", route: ROUTE }],
      author: { name: "Test Person", email: "person@example.invalid" }
    },
    workers: [builder], git: await GitWorkspaces.open({ git: "/usr/bin/git", stateDir }), stateDir,
    evidence: new EvidenceStore(db), baseOf: () => base
  })
  const notes: string[] = []
  let revision = 0
  /** The next turn of the one task, on top of the given change. */
  const run = (
    seed: Candidate | null, parts: readonly Part[], deleted: readonly string[] = [], text = "Change it"
  ): Promise<TerminalReport> => {
    builder.reply = (prompt) => answer(prompt, parts, deleted)
    revision += 1
    return enact({
      flow: "attempt", run: `run-${revision}`, task: "task-1", revision, repo: "orchard", base, route: "builder",
      text, seed: seed?.digest ?? null
    }, new AbortController().signal, () => {}, {
      acknowledge: async () => ({ ok: true, task: "task-1", seq: 1 }),
      progress: async (note) => {
        notes.push(note)
        return { ok: true, task: "task-1", seq: 1 }
      }
    })
  }
  return {
    project, base, notes, run,
    prompt: (): string => builder.prompts.at(-1) ?? "",
    scratch: (): string[] => readdirSync(join(stateDir, "scratch")),
    seals: (): number => db.query("SELECT run FROM evidence_seal").all().length,
    changed: ({ tree }: Candidate): string => git(project, "diff", "--no-renames", "--name-status", base, tree),
    /** Mode and name of the exact bytes. */
    entry: (tree: string, path: string): string => git(project, "ls-tree", tree, path),
    idOf: (text: string): string => {
      writeFileSync(join(home, "expected"), text)
      return git(project, "hash-object", "--no-filters", join(home, "expected"))
    }
  }
}

const candidateOf = (report: TerminalReport): Candidate => {
  if (report.t !== "candidate") throw new Error(`expected a candidate and got ${JSON.stringify(report)}`)
  return report.candidate
}
const keep = (from: number, to: number): Part =>
  ({ path: "src/keep.ts", kind: "edit", pairs: [[`export const keep = ${from}`, `export const keep = ${to}`]] })
const create = (path: string, content: string): Part => ({ path, kind: "create", content })

test("later turns remove a file of an earlier turn and files of the starting commit, and the deletions stay", async () => {
  const f = await fixture()
  const before = fingerprint(f.project)
  const first = candidateOf(await f.run(null, [keep(1, 2), create("src/draft.ts", "draft\n"), create("src/spare.ts", "spare\n")]))
  expect(f.changed(first)).toBe("A\tsrc/draft.ts\nM\tsrc/keep.ts\nA\tsrc/spare.ts")

  // The file of the earlier turn is simply not part of the change any more.
  const second = candidateOf(await f.run(first, [], ["src/draft.ts"]))
  expect(f.changed(second)).toBe("M\tsrc/keep.ts\nA\tsrc/spare.ts")

  const third = candidateOf(await f.run(second, [{ path: "src/spare.ts", kind: "replace", content: "more\n" }], [
    "src/old/legacy.ts", "src/query.sql"
  ]))
  const deleted = "M\tsrc/keep.ts\nD\tsrc/old/legacy.ts\nD\tsrc/query.sql\nA\tsrc/spare.ts"
  expect(f.changed(third)).toBe(deleted)

  // This turn says nothing about the deleted files. The sealed tree has no folder for one of them any more.
  const fourth = candidateOf(await f.run(third, [keep(2, 3)]))
  expect(f.changed(fourth)).toBe(deleted)
  const prompt = f.prompt()
  expect(prompt).not.toContain('\nFILE "src/old/legacy.ts"\n')
  expect(prompt).toContain('\nNEW FILES\n"src/old/legacy.ts", which the earlier change deleted. Create it only to bring it back\n')
  expect(prompt.slice(prompt.indexOf("\nEARLIER CHANGE\n"))).toContain("\ndeleted file mode 100755\n")
  expect(await f.run(fourth, [], ["src/query.sql"])).toMatchObject({ t: "settled", outcome: "ended", code: "out_of_scope" })

  // A file that comes back with its lines gets its starting bytes and mode, so it leaves the change.
  const fifth = candidateOf(await f.run(fourth, [create("src/old/legacy.ts", "export const legacy = 1\nexport const kept = 'é'\n")]))
  expect(f.changed(fifth)).toBe("M\tsrc/keep.ts\nD\tsrc/query.sql\nA\tsrc/spare.ts")
  expect(f.entry(fifth.tree, "src/old/legacy.ts")).toBe(f.entry(f.base, "src/old/legacy.ts"))
  // With other text it keeps its style and its mode, and it counts as modified.
  const sixth = candidateOf(await f.run(fourth, [create("src/old/legacy.ts", "x\ny\n")]))
  expect(f.changed(sixth)).toBe("M\tsrc/keep.ts\nM\tsrc/old/legacy.ts\nD\tsrc/query.sql\nA\tsrc/spare.ts")
  expect(f.entry(sixth.tree, "src/old/legacy.ts")).toBe(`100755 blob ${f.idOf("\ufeffx\r\ny")}\tsrc/old/legacy.ts`)

  expect(f.scratch()).toEqual([])
  expect(fingerprint(f.project)).toEqual(before)
})

test("a file moves by being created and deleted, and a turn that leaves no difference keeps the change before it", async () => {
  const f = await fixture()
  const only = candidateOf(await f.run(null, [create("src/only.ts", "only\n")]))
  f.notes.length = 0
  expect(await f.run(only, [], ["src/only.ts"])).toMatchObject({ t: "settled", outcome: "ended", code: "no_change" })
  expect([f.notes, f.seals()]).toEqual([["Done."], 1])

  const moved = candidateOf(await f.run(only, [create("src/moved.ts", "only\n")], ["src/only.ts"]))
  expect(f.changed(moved)).toBe("A\tsrc/moved.ts")
  expect(f.scratch()).toEqual([])
})

test("a request with references can delete only the files that it names", async () => {
  const f = await fixture()
  const text = `Remove the query [Source src/query.sql:1 · orchard@${f.base}]`
  expect(await f.run(null, [], ["src/keep.ts"], text)).toMatchObject({ t: "settled", outcome: "ended", code: "out_of_scope" })
  expect(f.seals()).toBe(0)
  const first = candidateOf(await f.run(null, [], ["src/query.sql"], text))
  expect(f.changed(first)).toBe("D\tsrc/query.sql")

  // Nothing new can be created with a reference. The deleted file is still one of the approved ones.
  expect(await f.run(first, [create("src/new.ts", "new\n")], [], text)).toMatchObject({ outcome: "ended", code: "out_of_scope" })
  expect(f.prompt()).toContain(
    '\nNEW FILES\n"src/query.sql", which the earlier change deleted. Create it only to bring it back\n\nCURRENT FILES\n'
  )
  const back = candidateOf(await f.run(first, [create("src/query.sql", "-- new\n")], [], text))
  expect(f.changed(back)).toBe("M\tsrc/query.sql")
})

test("a follow-up deletes files up to the branch, and the person's own copies stay", async () => {
  const { project, root: home } = makeProject()
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(project, "src/query.sql"), QUERY)
  git(project, "add", "src/query.sql")
  git(project, "commit", "--quiet", "--message", "query", "--", "src/query.sql")
  const base = git(project, "rev-parse", "HEAD")
  // The person edits the same file. The other one that gets deleted has staged work already.
  writeFileSync(join(project, "src/query.sql"), "mine\n")
  const before = fingerprint(project)

  const trimmed = SLUG.replace("text.toLowerCase", "text.trim().toLowerCase")
  const slug = (from: string, to: string): Part => ({ path: "src/slug.ts", kind: "edit", pairs: [[from, to]] })
  const turns: ReadonlyArray<readonly [parts: readonly Part[], deleted: readonly string[]]> = [
    [[slug(SLUG, trimmed), create("src/draft.ts", "export const draft = 1\n")], []],
    [[], ["src/draft.ts", "src/other.ts", "src/query.sql"]],
    [[slug(trimmed, trimmed.replace(".trim()", ".trimEnd()"))], []]
  ]
  const prompts: string[] = []
  const models = new Map<string, Scripted>()
  const studio = await openStudio({
    home: join(home, "home"), settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html>"]]),
    connect: ({ route }) => {
      const known = models.get(route.id) ?? scripted(route, route.id !== "builder" ? judge : (prompt) => {
        const [parts, deleted] = turns[prompts.push(prompt) - 1] ?? [[], []]
        return answer(prompt, parts, deleted)
      })
      models.set(route.id, known)
      return known
    }
  })
  cleanups.push(() => studio.close())
  await studio.idle()
  const page = await Peer.web(studio.url, studio.tokens.web)
  const id = await page.start("Trim slugs and sketch a draft", base)
  /** The files that a revision changed, once all of its checks have passed. */
  const reviewed = async (revision: number): Promise<string> => {
    await page.until(() => {
      const task = page.task(id)
      return task.revision === revision && task.phase === "review" && task.runs.length === 0
    })
    await studio.idle()
    expect(page.task(id)).toMatchObject({ blocked: null, problem: null, evidence: { label: "verified" } })
    return git(project, "diff", "--no-renames", "--name-status", base, page.task(id).candidate?.tree ?? "")
  }
  const followUp = async (revision: number, text: string): Promise<void> => {
    expect(await page.ask({
      t: "submit", tag: "task.followup", payload: { text, route: "builder" }, expect: { task: id, revision }
    })).toMatchObject({ t: "accepted", run: id })
  }

  expect(await reviewed(1)).toBe("A\tsrc/draft.ts\nM\tsrc/slug.ts")
  await followUp(1, "Remove the draft, src/other.ts and src/query.sql")
  const whole = "D\tsrc/other.ts\nD\tsrc/query.sql\nM\tsrc/slug.ts"
  expect(await reviewed(2)).toBe(whole)

  // The person and the reviewer see each deletion in full, and the check still counts only added lines.
  const diff = await page.blob(page.task(id).candidate?.diff ?? "")
  expect(diff).toContain("diff --git a/src/query.sql b/src/query.sql\ndeleted file mode 100644\n")
  expect(diff).toContain("\n+++ /dev/null\n@@ -1,3 +0,0 @@\n--- one\n-++ two\n-<<<<<<< old\n")
  expect(diff).not.toContain("draft")
  expect(models.get("second")?.prompts[1]).toContain(diff)
  const log = page.task(id).proofs.find((proof) => proof.id === "merge-markers")?.log ?? ""
  expect(await page.blob(log)).toContain("1 added lines read, 0 with a marker")

  await followUp(2, "Trim only the end")
  expect(await reviewed(3)).toBe(whole)
  expect((await page.approve(id)).t).toBe("accepted")
  await page.until(() => page.task(id).phase === "applied")
  const { branch } = page.task(id)
  expect(git(project, "diff", "--no-renames", "--name-status", base, branch)).toBe(whole)
  expect(git(project, "ls-tree", "-r", "--name-only", branch)).toBe("notes.txt\nsrc/slug.ts")
  expect(prompts).toHaveLength(3)
  expect(fingerprint(project)).toEqual(before)
})
