import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isReport } from "../src/domain.ts"
import { type Apply, type Attempt, countFiles, EvidenceError, EvidenceStore, LIMITS } from "../src/evidence.ts"
import { type Candidate as Snapshot, type ChangedFile, GitWorkspaces, type Work } from "../src/git.ts"
import { StateStore } from "../src/store.ts"

const GIT = "/usr/bin/git"

const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

const base = "a".repeat(40)
const tree = "b".repeat(40)
const commit = "e".repeat(40)
const elsewhere = "f".repeat(40)
const digest = sha("candidate")
const work: Work = { project: "/work/orchard", workId: "a1" }

let directory: string
let db: Database
let store: EvidenceStore

const open = (): Database =>
  new Database(join(directory, "state.db"), { create: true, readwrite: true, strict: true })

function reopen(): void {
  db.close()
  db = open()
  store = new EvidenceStore(db)
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "evidence-"))
  db = open()
  store = new EvidenceStore(db)
})

afterEach(() => {
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

const attempt = (change: Partial<Attempt> = {}): Attempt => ({
  flow: "attempt",
  run: "a1",
  task: "t1",
  revision: 1,
  repo: "orchard",
  base,
  route: "opus",
  text: "Make project slugs unique",
  seed: null,
  ...change
})

const apply = (change: Partial<Apply> = {}): Apply => ({
  flow: "apply",
  run: "p1",
  task: "t1",
  revision: 1,
  repo: "orchard",
  base,
  candidate: digest,
  tree,
  branch: "smithers/t1-r1",
  decision: "d1",
  subject: sha("subject"),
  by: "person-1",
  ...change
})

const file = (path: string, change: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  change: "modified",
  before: { mode: "100644", blob: "c".repeat(40) },
  after: { mode: "100644", blob: "d".repeat(40) },
  lines: { added: 1, deleted: 1 },
  ...change
})

const patchOf = (files: readonly ChangedFile[], added = "new"): Uint8Array =>
  bytes(
    files
      .map(({ path }) => {
        const [before, after] = [JSON.stringify(`a/${path}`), JSON.stringify(`b/${path}`)]
        return `diff --git ${before} ${after}\n--- ${before}\n+++ ${after}\n@@ -1 +1 @@\n-old\n+${added}\n`
      })
      .join("")
  )

function snapshot(change: Partial<Snapshot> = {}): Snapshot {
  const files = change.files ?? [file("src/slug.ts")]
  return {
    digest,
    base,
    tree,
    files,
    patch: patchOf(files),
    blockers: [],
    staged: 0,
    headMoved: false,
    ignored: { count: 0, paths: [] },
    ...change
  }
}

/** Runs a call that should be refused. Every message is also checked for leaked values. */
function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (!(error instanceof EvidenceError)) throw error
    expect(error.message).toMatch(/^[a-z_]+(?: \(SQLITE_[A-Z0-9_]+\))?$/)
    expect(error.cause).toBeUndefined()
    return error.code
  }
  return "accepted"
}

/** Calls a method with values that its types would reject. */
const call = (method: Function, ...values: unknown[]): unknown => Reflect.apply(method, store, values)

const textOf = (stored: string): string => new TextDecoder().decode(store.read(stored) ?? new Uint8Array())

const rows = (): unknown =>
  db
    .query(
      `SELECT (SELECT count(*) FROM evidence_blob) AS blobs, (SELECT count(*) FROM evidence_seal) AS seals,
        (SELECT count(*) FROM evidence_plan) AS plans`
    )
    .get()

test("seals a snapshot and finds it again", () => {
  const input = snapshot()
  const sealed = store.seal(attempt(), work, input)
  const summary = "modified 100644 100644 +1 -1 src/slug.ts\n"

  expect(sealed).toEqual({ digest, tree, diff: sha(input.patch), files: sha(summary) })
  expect(isReport({ t: "candidate", task: "t1", revision: 1, run: "a1", candidate: sealed })).toBe(true)
  expect(store.read(sealed.diff)).toEqual(new Uint8Array(input.patch))
  expect(textOf(sealed.files)).toBe(summary)
  expect(store.find("t1", "orchard", base, digest, 1)).toEqual({
    revision: 1,
    work,
    candidate: sealed,
    files: [{ change: "modified", path: "src/slug.ts" }]
  })
  expect(store.read(sha("never stored"))).toBeNull()
})

test("keeps the diff byte for byte", () => {
  const byteOrderMark = String.fromCodePoint(0xfeff)
  const text = `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\r\n+${byteOrderMark}é\r\n+diff --git a/y b/y\n`
  const patch = Buffer.from(text)
  const sealed = store.seal(attempt(), work, snapshot({ files: [file("x")], patch }))
  expect(store.read(sealed.diff)).toEqual(new Uint8Array(patch))
})

test("summarizes files in one canonical and readable form", () => {
  const override = String.fromCodePoint(0x202e)
  const tag = String.fromCodePoint(0xe0001)
  const files = [
    file("with space.ts"),
    file("src/run.ts", {
      after: { mode: "100755", blob: "d".repeat(40) },
      lines: { added: 2, deleted: 1 }
    }),
    file("名前.ts"),
    file("a.ts", { change: "added", before: null, lines: { added: 3, deleted: 0 } }),
    file("line\nbreak.ts"),
    file('quote".ts'),
    file(`evil${override}txt.ts`),
    file(`tag${tag}.ts`),
    file("old.ts", { change: "deleted", after: null, lines: { added: 0, deleted: 4 } })
  ]
  const sealed = store.seal(attempt(), work, snapshot({ files }))
  expect(textOf(sealed.files).split("\n")).toEqual([
    "added none 100644 +3 -0 a.ts",
    'modified 100644 100644 +1 -1 "evil\\u202etxt.ts"',
    'modified 100644 100644 +1 -1 "line\\nbreak.ts"',
    "deleted 100644 none +0 -4 old.ts",
    'modified 100644 100644 +1 -1 "quote\\".ts"',
    "modified 100644 100755 +2 -1 src/run.ts",
    'modified 100644 100644 +1 -1 "tag\\udb40\\udc01.ts"',
    'modified 100644 100644 +1 -1 "with space.ts"',
    'modified 100644 100644 +1 -1 "名前.ts"',
    ""
  ])
  expect(store.find("t1", "orchard", base, digest, 1)?.files.map(({ path }) => path)).toEqual(files.map(({ path }) => path).sort())

  // The order in which files arrive does not change the stored text.
  const again = store.seal(
    attempt({ run: "a2", revision: 2 }),
    { ...work, workId: "a2" },
    snapshot({ files: [...files].reverse() })
  )
  expect(again.files).toBe(sealed.files)
})

test("counts each file of a sealed change once and gives no total beside a kind that it does not know", () => {
  const files = [
    // Its path reads like another line of the summary.
    file("deleted 100644 none +0 -4 old.ts\nadded"),
    file("a.ts", { change: "added", before: null, lines: { added: 3, deleted: 0 } }),
    file("b.ts"),
    file("old.ts", { change: "deleted", after: null, lines: { added: 0, deleted: 4 } })
  ]
  store.seal(attempt(), work, snapshot({ files }))
  const sealed = store.find("t1", "orchard", base, digest, 1)?.files ?? []
  expect(countFiles(sealed)).toEqual({ added: 1, modified: 2, deleted: 1 })
  for (const change of ["retyped", "renamed", "constructor", ""]) {
    expect(countFiles([...sealed, { change, path: "link" }])).toBeNull()
  }
})

test("refuses every snapshot that a person could not review completely", () => {
  const one = [file("a.ts")]
  const two = [file("a.ts"), file("b.ts")]
  const blob = "d".repeat(40)
  const many = Array.from({ length: LIMITS.changedFiles + 1 }, (_, index) => file(`f${index}.ts`))
  const refused: ReadonlyArray<readonly [string, Partial<Snapshot>]> = [
    ["base_mismatch", { base: elsewhere }],
    ["head_moved", { headMoved: true }],
    ["staged_changes", { staged: 1 }],
    ["ignored_changes", { ignored: { count: 1, paths: ["dist/"] } }],
    ["not_reviewable", { blockers: ["empty"] }],
    ["not_reviewable", { blockers: ["binary"] }],
    ["not_reviewable", { blockers: ["symlink"] }],
    ["not_reviewable", { files: [] }],
    ["not_reviewable", { files: [file("logo.png", { lines: null })] }],
    ["not_reviewable", { files: [file("link", { after: { mode: "120000", blob } })] }],
    ["not_reviewable", { files: [file("nested", { after: { mode: "160000", blob } })] }],
    ["not_reviewable", { files: [file("link", { change: "retyped" })] }],
    ["not_reviewable", { patch: new Uint8Array() }],
    ["not_reviewable", { patch: bytes("+new\n") }],
    ["not_reviewable", { files: one, patch: Buffer.concat([patchOf(one), Buffer.from([0xff])]) }],
    ["not_reviewable", { files: one, patch: Buffer.concat([patchOf(one), Buffer.from([0])]) }],
    ["not_reviewable", { files: two, patch: patchOf(one) }],
    ["not_reviewable", { files: one, patch: patchOf(two) }],
    ["too_large", { patch: new Uint8Array(LIMITS.blobBytes + 1) }],
    ["too_large", { files: many }]
  ]
  const codes = refused.map(([, change]) => refusal(() => store.seal(attempt(), work, snapshot(change))))
  expect(codes).toEqual(refused.map(([code]) => code))
  expect(rows()).toEqual({ blobs: 0, seals: 0, plans: 0 })
})

test("refuses malformed launches, work and snapshots", () => {
  const malformed: ReadonlyArray<readonly unknown[]> = [
    [],
    [attempt({ revision: 0 }), work, snapshot()],
    [attempt({ task: "../t1" }), work, snapshot()],
    [attempt({ repo: "" }), work, snapshot()],
    [attempt({ base: "main" }), work, snapshot()],
    [{ ...attempt(), extra: true }, work, snapshot()],
    [apply(), work, snapshot()],
    [attempt(), null, snapshot()],
    [attempt(), { project: "work/orchard", workId: "a1" }, snapshot()],
    [attempt(), { project: "/work/../orchard", workId: "a1" }, snapshot()],
    [attempt(), { project: "/work/orchard", workId: " " }, snapshot()],
    [attempt(), { project: "/work/orchard", workId: "a\n1" }, snapshot()],
    [attempt(), { project: "/work/orchard", workId: "a".repeat(LIMITS.workIdBytes + 1) }, snapshot()],
    [attempt(), { project: "/work/orchard", workId: 1 }, snapshot()],
    [attempt(), work, null],
    [attempt(), work, { ...snapshot(), digest: digest.toUpperCase() }],
    [attempt(), work, { ...snapshot(), digest: [digest] }],
    [attempt(), work, { ...snapshot(), tree: "b".repeat(64) }],
    [attempt(), work, { ...snapshot(), staged: -1 }],
    [attempt(), work, { ...snapshot(), headMoved: undefined }],
    [attempt(), work, { ...snapshot(), ignored: undefined }],
    [attempt(), work, { ...snapshot(), blockers: undefined }],
    [attempt(), work, { ...snapshot(), patch: "diff --git a/x b/x\n" }],
    [attempt(), work, { ...snapshot(), files: "src/slug.ts" }],
    [attempt(), work, { ...snapshot(), files: [null] }],
    [attempt(), work, { ...snapshot(), files: new Array(1) }],
    [attempt(), work, snapshot({ files: [file("")] })],
    [attempt(), work, snapshot({ files: [file("a\0b")] })],
    [attempt(), work, snapshot({ files: [file("a".repeat(LIMITS.pathBytes + 1))] })],
    [attempt(), work, snapshot({ files: [file("a.ts"), file("a.ts")] })],
    [attempt(), work, snapshot({ files: [file("a.ts", { before: null })] })],
    [attempt(), work, snapshot({ files: [file("a.ts", { change: "added" })] })],
    [attempt(), work, snapshot({ files: [file("a.ts", { lines: { added: 0.5, deleted: 0 } })] })],
    [attempt(), work, snapshot({ files: [file("a.ts", { after: { mode: "100644", blob: "d" } })] })]
  ]
  const codes = malformed.map((values) => refusal(() => call(store.seal, ...values)))
  expect(codes).toEqual(malformed.map(() => "invalid_input"))
  expect(rows()).toEqual({ blobs: 0, seals: 0, plans: 0 })
})

test("refuses malformed lookups", () => {
  const malformed: ReadonlyArray<readonly unknown[]> = [
    [],
    ["t 1", "orchard", base, digest, 1],
    ["t1", null, base, digest, 1],
    ["t1", "orchard", "HEAD", digest, 1],
    ["t1", "orchard", base, digest.slice(1), 1],
    ["t1", "orchard", base, null, 1],
    ["t1", "orchard", base, digest, 0],
    ["t1", "orchard", base, digest, 1.5],
    ["t1", "orchard", base, digest, "1"]
  ]
  expect(malformed.map((values) => refusal(() => call(store.find, ...values)))).toEqual(
    malformed.map(() => "invalid_input")
  )
  for (const value of [undefined, null, "", "src/slug.ts", digest.toUpperCase(), [digest], 7]) {
    expect(refusal(() => call(store.read, value))).toBe("invalid_input")
  }
})

test("accepts an exact repeat and refuses any difference", () => {
  const sealed = store.seal(attempt(), work, snapshot())
  const before = rows()
  expect(before).toEqual({ blobs: 2, seals: 1, plans: 0 })
  expect(store.seal(attempt(), work, snapshot())).toEqual(sealed)
  // A prepared workspace has more fields and still names the same work.
  expect(store.seal(attempt(), Object.assign({ checkout: "/private/a1" }, work), snapshot())).toEqual(sealed)
  expect(rows()).toEqual(before)

  const other = { ...work, workId: "a2" }
  const moved = { ...work, project: "/work/other" }
  const conflicts: ReadonlyArray<readonly [Attempt, Work, Snapshot]> = [
    // The same run with something changed.
    [attempt({ text: "Something else" }), work, snapshot()],
    [attempt({ route: "astra" }), work, snapshot()],
    [attempt({ revision: 2 }), work, snapshot()],
    [attempt(), other, snapshot()],
    [attempt(), work, snapshot({ digest: sha("other") })],
    [attempt(), work, snapshot({ tree: elsewhere })],
    [attempt(), work, snapshot({ patch: patchOf([file("src/slug.ts")], "changed") })],
    [attempt({ task: "t2" }), other, snapshot()],
    // A new run that claims another task's checkout.
    [attempt({ run: "a2", task: "t2" }), work, snapshot()],
    // A new run that moves the task to another source.
    [attempt({ run: "a2", repo: "meadow" }), other, snapshot()],
    [attempt({ run: "a2", base: elsewhere }), other, snapshot({ base: elsewhere })],
    [attempt({ run: "a2" }), moved, snapshot()]
  ]
  expect(conflicts.map((values) => refusal(() => store.seal(...values)))).toEqual(conflicts.map(() => "conflict"))
  // Texts written before the conflict was found are rolled back with it.
  expect(rows()).toEqual(before)
  expect(store.find("t1", "orchard", base, digest, 9)?.candidate).toEqual(sealed)
})

test("keeps the same digest separate between tasks and revisions", () => {
  const first = store.seal(attempt(), work, snapshot())
  const otherPatch = patchOf([file("src/slug.ts")], "same tree shown differently")
  const second = store.seal(
    attempt({ run: "a2", task: "t2" }),
    { ...work, workId: "a2" },
    snapshot({ patch: otherPatch })
  )
  store.seal(attempt({ run: "a3", revision: 3, seed: digest }), { ...work, workId: "a3" }, snapshot())
  store.seal(attempt({ run: "a4", task: "t4", revision: 2 }), { ...work, workId: "a4" }, snapshot())

  const find = (task: string, revision: number) => store.find(task, "orchard", base, digest, revision)
  expect(find("t1", 1)).toMatchObject({ revision: 1, work: { workId: "a1" }, candidate: first })
  expect(find("t1", 2)).toMatchObject({ revision: 1, work: { workId: "a1" } })
  expect(find("t1", 3)).toMatchObject({ revision: 3, work: { workId: "a3" } })
  expect(find("t1", 9)).toMatchObject({ revision: 3, work: { workId: "a3" } })
  expect(find("t2", 9)).toMatchObject({ revision: 1, work: { workId: "a2" }, candidate: second })
  expect(second.diff).not.toBe(first.diff)

  expect(find("t4", 1)).toBeNull()
  expect(find("t3", 9)).toBeNull()
  expect(store.find("t1", "meadow", base, digest, 9)).toBeNull()
  expect(store.find("t1", "orchard", elsewhere, digest, 9)).toBeNull()
  expect(store.find("t1", "orchard", base, sha("other"), 9)).toBeNull()

  // A late result of an old revision joins the history and does not replace a newer one.
  store.seal(attempt({ run: "a5", revision: 2 }), { ...work, workId: "a5" }, snapshot())
  expect(find("t1", 2)).toMatchObject({ revision: 2, work: { workId: "a5" } })
  expect(find("t1", 9)).toMatchObject({ revision: 3, work: { workId: "a3" } })
  // Within one revision the last seal wins.
  store.seal(attempt({ run: "a6", revision: 3 }), { ...work, workId: "a6" }, snapshot())
  expect(find("t1", 9)).toMatchObject({ revision: 3, work: { workId: "a6" } })
})

test("shares no memory with its callers", () => {
  const input = snapshot()
  const original = new Uint8Array(input.patch)
  const item = { ...work }
  const sealed = store.seal(attempt(), item, input)
  input.patch.fill(0)
  item.project = "/work/other"
  const read = store.read(sealed.diff)
  expect(read).toEqual(original)
  read?.fill(0)
  expect(store.read(sealed.diff)).toEqual(original)
  const [one, two] = [1, 1].map((revision) => store.find("t1", "orchard", base, digest, revision))
  expect(one).toEqual(two)
  expect(one).not.toBe(two)
  expect(one?.files).not.toBe(two?.files)
  expect(one?.work).toEqual(work)
})

test("stores bounded UTF-8 logs once", () => {
  const text = "12 passed\nnaïve 名前 🎉\n"
  expect(store.log(text)).toBe(sha(text))
  expect(store.log(text)).toBe(sha(text))
  expect(textOf(sha(text))).toBe(text)
  expect(rows()).toEqual({ blobs: 1, seals: 0, plans: 0 })

  expect(store.log("")).toBe(sha(""))
  expect(store.log("")).toBe(sha(""))
  expect(store.read(sha(""))).toEqual(new Uint8Array())

  expect(refusal(() => store.log(`cut ${"🎉".slice(0, 1)}`))).toBe("invalid_input")
  expect(refusal(() => call(store.log, undefined))).toBe("invalid_input")
  expect(refusal(() => call(store.log, bytes("text")))).toBe("invalid_input")
})

test("limits a text by its encoded size", () => {
  const largest = "é".repeat(LIMITS.blobBytes / 2)
  const stored = store.log(largest)
  expect(store.read(stored)?.length).toBe(LIMITS.blobBytes)
  expect(refusal(() => store.log(`${largest}a`))).toBe("too_large")
  expect(refusal(() => store.log("a".repeat(LIMITS.blobBytes + 1)))).toBe("too_large")
  expect(rows()).toEqual({ blobs: 1, seals: 0, plans: 0 })
})

test("plans one commit for one approved launch", () => {
  store.seal(attempt(), work, snapshot())
  expect(store.planned(apply())).toBeNull()
  store.plan(apply(), commit)
  store.plan(apply(), commit)
  expect(store.planned(apply())).toBe(commit)
  expect(rows()).toEqual({ blobs: 2, seals: 1, plans: 1 })

  expect(refusal(() => store.plan(apply(), elsewhere))).toBe("conflict")
  expect(refusal(() => store.plan(apply({ subject: sha("other") }), commit))).toBe("conflict")
  expect(refusal(() => store.plan(apply({ by: "person-2" }), commit))).toBe("conflict")
  expect(refusal(() => store.plan(apply({ run: "p2" }), commit))).toBe("conflict")
  expect(refusal(() => store.plan(apply({ decision: "d2" }), commit))).toBe("conflict")

  // Only the exact launch learns about the commit.
  const different: ReadonlyArray<Partial<Apply>> = [
    { run: "p2" },
    { subject: sha("other") },
    { decision: "d2" },
    { by: "person-2" },
    { branch: "smithers/t1-r2" },
    { revision: 2 },
    { tree: elsewhere },
    { repo: "meadow" }
  ]
  expect(different.map((change) => store.planned(apply(change)))).toEqual(different.map(() => null))

  // A new press after a proven absence is a new launch and may use the same commit.
  store.plan(apply({ run: "p2", decision: "d2" }), commit)
  expect(store.planned(apply({ run: "p2", decision: "d2" }))).toBe(commit)
})

test("refuses a plan that does not match its sealed candidate", () => {
  store.seal(attempt(), work, snapshot())
  store.seal(attempt({ run: "a2", task: "T.2" }), { ...work, workId: "a2" }, snapshot())
  const refused: ReadonlyArray<readonly [string, Partial<Apply>]> = [
    ["wrong_branch", { branch: "main" }],
    ["wrong_branch", { branch: "smithers/t1" }],
    ["wrong_branch", { branch: "smithers/t1-r2" }],
    ["wrong_branch", { branch: "smithers/t2-r1" }],
    ["wrong_branch", { branch: "refs/heads/smithers/t1-r1" }],
    ["wrong_branch", { task: "T.2", branch: "smithers/T.2-r1" }],
    // The candidate was sealed for revision 1 only, so this evidence is stale.
    ["not_sealed", { revision: 2, branch: "smithers/t1-r2" }],
    ["not_sealed", { task: "t3", branch: "smithers/t3-r1" }],
    ["not_sealed", { candidate: sha("other") }],
    ["not_sealed", { tree: elsewhere }],
    ["not_sealed", { repo: "meadow" }],
    ["not_sealed", { base: elsewhere }]
  ]
  const codes = refused.map(([, change]) => refusal(() => store.plan(apply(change), commit)))
  expect(codes).toEqual(refused.map(([code]) => code))

  const malformed: ReadonlyArray<readonly unknown[]> = [
    [],
    [attempt(), commit],
    [{ ...apply(), extra: 1 }, commit],
    [apply({ subject: "approved" }), commit],
    [apply({ branch: "smithers/../main" }), commit],
    [apply({ decision: "" }), commit],
    [apply(), undefined],
    [apply(), "main"],
    [apply(), commit.toUpperCase()],
    [apply(), commit.slice(1)],
    [apply(), "e".repeat(64)],
    [apply(), [commit]],
    [apply(), base],
    [apply(), tree]
  ]
  expect(malformed.map((values) => refusal(() => call(store.plan, ...values)))).toEqual(
    malformed.map(() => "invalid_input")
  )
  expect(refusal(() => call(store.planned, attempt()))).toBe("invalid_input")
  expect(refusal(() => call(store.planned, null))).toBe("invalid_input")
  expect(rows()).toEqual({ blobs: 2, seals: 2, plans: 0 })
  expect(store.planned(apply())).toBeNull()
})

test("reports damage and never returns it", () => {
  const sealed = store.seal(attempt(), work, snapshot())
  store.plan(apply(), commit)
  const find = () => store.find("t1", "orchard", base, digest, 9)
  const damaged = (sql: string, values: (string | number)[], read: () => unknown): string => {
    db.run("BEGIN")
    try {
      db.run(sql, values)
      return refusal(read)
    } finally {
      db.run("ROLLBACK")
    }
  }

  for (const column of ["run", "project", "work", "launch", "tree", "diff", "files", "checksum"]) {
    expect([column, damaged(`UPDATE evidence_seal SET ${column} = ?`, ["changed"], find)]).toEqual([column, "corrupt"])
  }
  expect(damaged("UPDATE evidence_seal SET revision = ?", [2], find)).toBe("corrupt")

  const overwrite = "UPDATE evidence_blob SET body = CAST('changed' AS BLOB) WHERE digest = ?"
  expect(damaged(overwrite, [sealed.files], find)).toBe("corrupt")
  expect(damaged(overwrite, [sealed.diff], () => store.read(sealed.diff))).toBe("corrupt")
  for (const lost of [sealed.files, sealed.diff]) {
    expect(damaged("DELETE FROM evidence_blob WHERE digest = ?", [lost], find)).toBe("corrupt")
  }
  for (const column of ["decision", "launch", "target", "checksum"]) {
    const code = damaged(`UPDATE evidence_plan SET ${column} = ?`, ["changed"], () => store.planned(apply()))
    expect([column, code]).toEqual([column, "corrupt"])
  }
  expect(find()?.candidate).toEqual(sealed)
  expect(store.planned(apply())).toBe(commit)

  // Writes check what they build on as well.
  db.run(overwrite, [sealed.diff])
  expect(refusal(() => store.seal(attempt(), work, snapshot()))).toBe("corrupt")
  db.run("UPDATE evidence_seal SET tree = ?", [elsewhere])
  expect(refusal(() => store.plan(apply({ run: "p2", decision: "d2", tree: elsewhere }), commit))).toBe("corrupt")
})

test("rolls back a failed write and succeeds on retry", () => {
  const fail = (table: string): void => {
    db.run(
      `CREATE TRIGGER fail_write BEFORE INSERT ON ${table}
       BEGIN SELECT RAISE(ABORT, 'secret /work/orchard'); END`
    )
  }
  fail("evidence_seal")
  expect(refusal(() => store.seal(attempt(), work, snapshot()))).toBe("store_failed")
  expect(db.inTransaction).toBe(false)
  expect(rows()).toEqual({ blobs: 0, seals: 0, plans: 0 })
  db.run("DROP TRIGGER fail_write")
  store.seal(attempt(), work, snapshot())

  fail("evidence_plan")
  expect(refusal(() => store.plan(apply(), commit))).toBe("store_failed")
  expect(store.planned(apply())).toBeNull()
  db.run("DROP TRIGGER fail_write")
  store.plan(apply(), commit)
  expect(store.planned(apply())).toBe(commit)
})

test("refuses to join a transaction", () => {
  store.seal(attempt(), work, snapshot())
  const writes: ReadonlyArray<() => unknown> = [
    () => new EvidenceStore(db),
    () => store.seal(attempt(), work, snapshot()),
    () => store.log("output"),
    () => store.plan(apply(), commit)
  ]
  db.transaction(() => {
    expect(writes.map(refusal)).toEqual(writes.map(() => "nested_transaction"))
    expect(db.inTransaction).toBe(true)
  })()
  expect(rows()).toEqual({ blobs: 2, seals: 1, plans: 0 })
})

test("survives reopening", () => {
  const sealed = store.seal(attempt(), work, snapshot())
  const log = store.log("12 passed\n")
  store.plan(apply(), commit)
  const found = store.find("t1", "orchard", base, digest, 1)
  const before = rows()

  reopen()
  expect(rows()).toEqual(before)
  expect(store.find("t1", "orchard", base, digest, 1)).toEqual(found)
  expect(store.planned(apply())).toBe(commit)
  expect(textOf(log)).toBe("12 passed\n")
  expect(store.seal(attempt(), work, snapshot())).toEqual(sealed)
  store.plan(apply(), commit)
  expect(refusal(() => store.plan(apply(), elsewhere))).toBe("conflict")
  expect(rows()).toEqual(before)
})

test("refuses unknown tables under its own name", () => {
  db.run("CREATE TABLE evidence_later (id INTEGER PRIMARY KEY) STRICT")
  expect(refusal(() => new EvidenceStore(db))).toBe("schema_unsupported")
  db.run("DROP TABLE evidence_later")
  expect(refusal(() => new EvidenceStore(db))).toBe("accepted")
  db.run("ALTER TABLE evidence_plan ADD COLUMN extra TEXT")
  expect(refusal(() => new EvidenceStore(db))).toBe("schema_unsupported")
})

test("reports a closed database without details", () => {
  const log = store.log("output")
  db.close()
  expect(refusal(() => store.read(log))).toBe("store_failed")
  db = open()
})

test("lives beside the studio journal and leaves it unchanged", () => {
  const options = { directory: join(directory, "studio"), outside: [], workspace: "w1", owner: "person-1" }
  const state = (studio: StateStore) => ({
    schema: studio.db.query("SELECT name, sql FROM sqlite_schema WHERE name GLOB 'studio_*' ORDER BY name").all(),
    pragmas: ["user_version", "journal_mode", "synchronous", "foreign_keys"].map((name) =>
      studio.db.query(`PRAGMA ${name}`).get()
    ),
    cursor: studio.cursor()
  })

  const first = StateStore.open(options)
  const before = state(first)
  const sealed = new EvidenceStore(first.db).seal(attempt(), work, snapshot())
  expect(state(first)).toEqual(before)
  first.close()

  const second = StateStore.open(options)
  try {
    expect(state(second)).toEqual(before)
    const found = new EvidenceStore(second.db).find("t1", "orchard", base, digest, 1)
    expect(found?.candidate).toEqual(sealed)
  } finally {
    second.close()
  }
})

test("records a real Git candidate from seal to apply", async () => {
  const root = realpathSync(directory)
  const project = join(root, "project")
  const stateDir = join(root, "git-state")
  for (const path of [project, stateDir]) mkdirSync(path, { mode: 0o700 })
  const setup = (...values: string[]): void => {
    const { exitCode } = Bun.spawnSync(
      [GIT, "-C", project, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...values],
      {
        env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        stdout: "ignore",
        stderr: "ignore"
      }
    )
    if (exitCode !== 0) throw new Error("Git setup failed")
  }
  setup("init", "--quiet", "--initial-branch=main")
  writeFileSync(join(project, "slug.ts"), "export const slug = 1\n")
  setup("add", "--all")
  setup("commit", "--quiet", "-m", "Start")

  const git = await GitWorkspaces.open({ git: GIT, stateDir })
  const { head } = await git.inspect(project)
  const launch = attempt({ base: head })
  const item: Work = { project, workId: launch.run }
  const { checkout } = await git.prepare(item, head)
  writeFileSync(join(checkout, "slug.ts"), "export const slug = 2\n")
  writeFileSync(join(checkout, "release notes.md"), "Slugs are unique.\n")

  const real = await git.seal(item)
  const sealed = store.seal(launch, item, real)
  expect(store.read(sealed.diff)).toEqual(new Uint8Array(real.patch))
  expect(textOf(sealed.files)).toBe(
    'added none 100644 +1 -0 "release notes.md"\nmodified 100644 100644 +1 -1 slug.ts\n'
  )
  const found = store.find("t1", "orchard", head, real.digest, 1)
  expect(found).toEqual({
    revision: 1,
    work: item,
    candidate: sealed,
    files: [{ change: "added", path: "release notes.md" }, { change: "modified", path: "slug.ts" }]
  })

  const target = await git.commit(item, sealed.digest, {
    message: "Make project slugs unique",
    name: "Person",
    email: "person@example.invalid",
    at: 1_767_000_000
  })
  const approved = apply({ base: head, candidate: sealed.digest, tree: sealed.tree })
  store.plan(approved, target)

  // A restart between the plan and the ref update recovers the same commit.
  reopen()
  expect(store.planned(approved)).toBe(target)
  const outcome = await git.apply(item, { digest: sealed.digest, commit: target, task: "t1", revision: 1, branch: approved.branch })
  expect(outcome).toEqual({ kind: "applied", ref: `refs/heads/${approved.branch}`, commit: target })
}, 60_000)
