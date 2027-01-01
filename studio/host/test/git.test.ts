import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { type Blocker, explainBase, GitError, GitWorkspaces } from "../src/git.ts"

setDefaultTimeout(60_000)

const GIT = "/usr/bin/git"
const ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/var/empty",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid"
}
const DETAILS = {
  message: "Make slugs unique per tenant",
  name: "Test Person",
  email: "person@example.invalid",
  at: 1_700_000_000
}

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** An independent reader of repository state. It never runs the traps that a test sets. */
function git(
  cwd: string,
  args: readonly string[],
  options: { input?: Uint8Array; env?: Record<string, string> } = {}
): string {
  return execFileSync(GIT, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: { ...ENV, ...options.env },
    input: options.input ?? new Uint8Array(),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"]
  }).trimEnd()
}

async function put(root: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
}

function commitAll(project: string): string {
  git(project, ["add", "--all"])
  git(project, ["commit", "--quiet", "--message", "fixture"])
  return git(project, ["rev-parse", "HEAD"])
}

async function repository(extra: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "studio-git-")))
  roots.push(root)
  const project = join(root, "project")
  const stateDir = join(root, "state")
  await mkdir(project)
  await mkdir(stateDir, { mode: 0o700 })
  git(project, ["init", "--quiet", "--initial-branch=main"])
  await put(project, { "src/a.txt": "one\ntwo\n", ".gitignore": "*.log\ncache/\n", ...extra })
  const head = commitAll(project)
  const host = await GitWorkspaces.open({ git: GIT, stateDir })
  return { root, project, stateDir, head, host, work: { project, workId: "attempt-1" } }
}

async function failure(action: Promise<unknown>): Promise<GitError> {
  try {
    await action
  } catch (error) {
    if (error instanceof GitError) return error
    throw error
  }
  throw new Error("expected a GitError")
}

/** Every working file plus the repository state that belongs to the person. */
async function fingerprint(project: string): Promise<Record<string, string>> {
  const pinned = [".git/index", ".git/config", ".git/HEAD", ".git/refs/heads/main"]
  const seen: Record<string, string> = {}
  for (const path of (await readdir(project, { recursive: true })).sort()) {
    if (path.startsWith(".git/") && !pinned.includes(path)) continue
    const info = await lstat(join(project, path))
    const content = info.isFile() ? await readFile(join(project, path)) : ""
    seen[path] = `${info.mode} ${createHash("sha256").update(content).digest("hex")}`
  }
  for (const path of pinned) expect(seen).toHaveProperty([path])
  return seen
}

/** Configures programs that leave a marker if Git ever runs them. */
async function arm(project: string, marker: string): Promise<void> {
  const hooks = join(project, ".git", "armed")
  const names = ["post-checkout", "post-index-change", "reference-transaction", "pre-commit", "program"]
  for (const name of names) {
    await put(hooks, { [name]: `#!/bin/sh\n: > "${marker}"\n` })
    await chmod(join(hooks, name), 0o755)
  }
  git(project, ["config", "core.hooksPath", hooks])
  for (const key of ["core.fsmonitor", "core.pager", "diff.external", "diff.trap.textconv", "gpg.program"]) {
    git(project, ["config", key, join(hooks, "program")])
  }
  git(project, ["config", "commit.gpgSign", "true"])
  await put(project, { ".git/info/attributes": "*.txt diff=trap\n" })
}

test("a full run creates one branch, runs no hooks and leaves the person's checkout alone", async () => {
  const { root, project, head, host, work } = await repository()
  await put(project, { "src/a.txt": "staged\n", "notes.txt": "untracked\n", "debug.log": "ignored\n" })
  git(project, ["add", "src/a.txt"])
  await put(project, { "src/a.txt": "staged and edited\n" })
  const marker = join(root, "executed")
  await arm(project, marker)
  const before = await fingerprint(project)

  const source = await host.inspect(project)
  const excluded = { staged: 1, unstaged: 1, untracked: 1, ignored: 1, conflicted: 0 }
  expect(source).toEqual({ path: project, head, branch: "main", excluded })
  expect(explainBase(head, excluded)).toContain("not included (1 staged, 1 unstaged, 1 untracked, 1 ignored)")

  const { checkout } = await host.prepare(work, head)
  expect(await readFile(join(checkout, "src/a.txt"), "utf8")).toBe("one\ntwo\n")
  expect(existsSync(join(checkout, "notes.txt"))).toBe(false)
  await put(checkout, { "src/a.txt": "one\n2\n", "src/b.txt": "new\n" })

  const candidate = await host.seal(work)
  expect(candidate.files.map(({ path, change, lines }) => [path, change, lines])).toEqual([
    ["src/a.txt", "modified", { added: 1, deleted: 1 }],
    ["src/b.txt", "added", { added: 1, deleted: 0 }]
  ])
  expect(candidate).toMatchObject({ base: head, blockers: [], staged: 0, headMoved: false })

  const commit = await host.commit(work, candidate.digest, DETAILS)
  expect(await host.commit(work, candidate.digest, DETAILS)).toBe(commit)
  expect(git(project, ["for-each-ref", "--format=%(refname)"])).toBe("refs/heads/main")

  const target = { digest: candidate.digest, commit, task: "slugs", revision: 2, branch: "smithers/slugs-r2" }
  const ref = "refs/heads/smithers/slugs-r2"
  expect(await host.apply(work, target)).toEqual({ kind: "applied", ref, commit })
  expect(await host.apply(work, target)).toEqual({ kind: "already_applied", ref, commit })
  expect(git(project, ["cat-file", "commit", ref])).toBe([
    `tree ${candidate.tree}`,
    `parent ${head}`,
    "author Test Person <person@example.invalid> 1700000000 +0000",
    "committer Test Person <person@example.invalid> 1700000000 +0000",
    "",
    DETAILS.message
  ].join("\n"))
  expect(git(project, ["cat-file", "blob", `${ref}:src/a.txt`])).toBe("one\n2")
  expect(await readFile(join(checkout, "src/b.txt"), "utf8")).toBe("new\n")

  expect(existsSync(marker)).toBe(false)
  expect(await fingerprint(project)).toEqual(before)
  // The same repository does fire its traps when Git runs without protection.
  execFileSync(GIT, ["update-ref", "refs/heads/control", "HEAD"], { cwd: project, env: ENV })
  expect(existsSync(marker)).toBe(true)
})

test("unusual names, deletions and mode changes survive in the file list and the patch", async () => {
  const quoted = 'quo"te\tand\\slash.txt'
  const broken = "line\nbreak.txt"
  const { root, project, head, host, work } = await repository({ [quoted]: "q\n", [broken]: "b\n", "run.sh": "true\n" })
  const { checkout } = await host.prepare(work, head)
  await rm(join(checkout, quoted))
  await chmod(join(checkout, "run.sh"), 0o755)
  await put(checkout, { [broken]: "changed without newline", "é name.txt": "accent\n" })

  const candidate = await host.seal(work)
  expect(Object.fromEntries(candidate.files.map(({ path, change }) => [path, change]))).toEqual({
    [quoted]: "deleted",
    [broken]: "modified",
    "run.sh": "modified",
    "é name.txt": "added"
  })
  const script = candidate.files.find(({ path }) => path === "run.sh")
  expect([script?.before?.mode, script?.after?.mode]).toEqual(["100644", "100755"])
  expect(script?.before?.blob).toBe(script?.after?.blob ?? "")

  // Git itself replays the reviewed bytes and has to reach the sealed tree.
  const env = { GIT_INDEX_FILE: join(root, "replay.index") }
  git(project, ["read-tree", head], { env })
  git(project, ["apply", "--cached", "--whitespace=nowarn", "-"], { env, input: candidate.patch })
  expect(git(project, ["write-tree"], { env })).toBe(candidate.tree)
})

test("a rewritten .git link cannot redirect a seal, and hidden worker state is disclosed", async () => {
  const { project, head, host, work } = await repository()
  const decoy = await repository()
  const { checkout } = await host.prepare(work, head)
  await put(checkout, { "src/a.txt": "committed by the worker\n" })
  commitAll(checkout)
  await put(checkout, { "src/a.txt": "final\n", "x.log": "log\n", "cache/y": "cached\n" })
  await writeFile(join(checkout, ".git"), `gitdir: ${join(decoy.project, ".git")}\n`)

  const candidate = await host.seal(work)
  expect(candidate).toMatchObject({
    base: head,
    staged: 1,
    headMoved: true,
    ignored: { count: 2, paths: ["cache/", "x.log"] }
  })
  expect(git(project, ["cat-file", "blob", `${candidate.tree}:src/a.txt`])).toBe("final")
  expect(() => git(decoy.project, ["cat-file", "-e", candidate.tree])).toThrow()
  expect(await readFile(join(checkout, "x.log"), "utf8")).toBe("log\n")
})

test("a restarted host finds the same work, and a moved HEAD is reported", async () => {
  const { project, stateDir, head, host, work } = await repository()
  const prepared = await host.prepare(work, head)
  await put(prepared.checkout, { "src/a.txt": "kept\n" })
  const candidate = await host.seal(work)
  const commit = await host.commit(work, candidate.digest, DETAILS)
  await put(project, { "later.txt": "later\n" })
  const moved = commitAll(project)

  const restarted = await GitWorkspaces.open({ git: GIT, stateDir })
  expect(await restarted.prepare(work, head)).toEqual(prepared)
  expect(await restarted.resume(work)).toEqual(prepared)
  expect((await restarted.seal(work)).digest).toBe(candidate.digest)
  expect(await readFile(join(prepared.checkout, "src/a.txt"), "utf8")).toBe("kept\n")

  expect((await failure(restarted.prepare(work, moved))).code).toBe("identity_conflict")
  expect((await failure(restarted.prepare({ project, workId: "attempt-2" }, head))).code).toBe("head_moved")
  expect((await failure(restarted.resume({ project, workId: "attempt-3" }))).code).toBe("not_found")
  const ref = "refs/heads/smithers/slugs-r1"
  expect(await restarted.apply(work, { digest: candidate.digest, commit, task: "slugs", revision: 1, branch: "smithers/slugs-r1" }))
    .toEqual({ kind: "head_moved", ref, found: moved })
  expect(() => git(project, ["rev-parse", "--verify", ref])).toThrow()
})

test("a branch may start behind HEAD only for the commit that the person was told about", async () => {
  const { project, head, host, work } = await repository()
  // The person's checkout is dirty before and after their own commit.
  await put(project, { "mine.txt": "staged\n", "src/a.txt": "unstaged\n", "notes.txt": "untracked\n" })
  git(project, ["add", "mine.txt"])
  const { checkout } = await host.prepare(work, head)
  await put(checkout, { "src/b.txt": "agent\n" })
  expect(await host.compare(project, head)).toEqual({ head, contains: true })

  git(project, ["commit", "--quiet", "--message", "mine"])
  const moved = git(project, ["rev-parse", "HEAD"])
  const candidate = await host.seal(work)
  expect(candidate).toMatchObject({ base: head, headMoved: false, blockers: [] })
  expect(candidate.files.map(({ path }) => path)).toEqual(["src/b.txt"])
  const commit = await host.commit(work, candidate.digest, DETAILS)
  const target = { digest: candidate.digest, commit, task: "slugs", revision: 1, branch: "smithers/slugs-r1" }
  const ref = "refs/heads/smithers/slugs-r1"
  expect(await host.compare(project, head)).toEqual({ head: moved, contains: true })
  expect(await host.apply(work, target)).toEqual({ kind: "head_moved", ref, found: moved })
  expect(await host.apply(work, { ...target, head: commit })).toEqual({ kind: "head_moved", ref, found: moved })
  expect((await failure(host.apply(work, { ...target, head: "main" }))).code).toBe("invalid_input")

  // The person rewrites the commit that the work started from, so their history no longer contains it.
  git(project, ["reset", "--quiet", "--soft", head])
  git(project, ["commit", "--quiet", "--amend", "--message", "rewritten"])
  const rewritten = git(project, ["rev-parse", "HEAD"])
  expect(await host.compare(project, head)).toEqual({ head: rewritten, contains: false })
  expect(await host.apply(work, { ...target, head: moved })).toEqual({ kind: "head_moved", ref, found: rewritten })
  expect(await host.apply(work, { ...target, head: rewritten })).toEqual({ kind: "base_diverged", ref, found: rewritten })
  expect(await host.compare(project, "1".repeat(40))).toEqual({ head: rewritten, contains: false })
  expect(git(project, ["for-each-ref", "--format=%(refname)"])).toBe("refs/heads/main")

  git(project, ["reset", "--quiet", "--soft", moved])
  const before = await fingerprint(project)
  expect(await host.apply(work, { ...target, head: moved })).toEqual({ kind: "applied", ref, commit })
  expect(git(project, ["rev-parse", `${ref}^`])).toBe(head)
  expect(git(project, ["diff", "--name-only", head, ref])).toBe("src/b.txt")
  expect(await fingerprint(project)).toEqual(before)
})

test("later work starts at its pinned commit, and every other rule still holds there", async () => {
  const { project, stateDir, head, host, work } = await repository()
  // Studio cannot work on the new commit at all. The pinned one is as good as before.
  await symlink("/etc/hosts", join(project, "link"))
  const moved = commitAll(project)
  expect((await failure(host.inspect(project))).detail).toBe("tracked symbolic links")
  expect(await host.compare(project, head)).toEqual({ head: moved, contains: true })
  expect((await failure(host.prepare(work, head))).code).toBe("unsupported")
  const { base, checkout } = await host.prepare(work, head, { pinned: true })
  expect(base).toBe(head)
  expect(await readdir(checkout)).not.toContain("link")
  expect((await host.seal(work)).base).toBe(head)

  const other = { project, workId: "attempt-2" }
  expect((await failure(host.prepare(other, "1".repeat(40), { pinned: true }))).code).toBe("not_found")
  expect((await failure(host.prepare(other, moved, { pinned: true }))).detail).toBe("tracked symbolic links")
  // What the person changes in Git itself counts for the finished checkout as much as for a new one.
  const refused = async (detail: string) => {
    expect((await failure(host.prepare(work, head))).detail).toBe(detail)
    expect((await failure(host.prepare(other, head, { pinned: true }))).detail).toBe(detail)
  }
  git(project, ["config", "remote.origin.promisor", "true"])
  await refused("partial clone")
  expect((await failure(host.compare(project, head))).detail).toBe("partial clone")
  git(project, ["config", "--unset", "remote.origin.promisor"])
  await put(project, { ".git/info/attributes": "*.txt filter=trap\n" })
  await refused("content filters")
  await rm(join(project, ".git/info/attributes"))
  expect((await host.prepare(work, head)).checkout).toBe(checkout)
  expect(await readdir(join(stateDir, "checkouts"))).toHaveLength(1)
})

test("apply refuses edited candidates, foreign commits and occupied names", async () => {
  const { project, head, host, work } = await repository()
  const { checkout } = await host.prepare(work, head)
  await put(checkout, { "src/a.txt": "reviewed\n" })
  const { digest } = await host.seal(work)
  const commit = await host.commit(work, digest, DETAILS)
  const target = { digest, commit, task: "slugs", revision: 1, branch: "smithers/slugs-r1" }
  const ref = "refs/heads/smithers/slugs-r1"

  await put(checkout, { "src/a.txt": "tampered\n" })
  expect((await failure(host.apply(work, target))).code).toBe("candidate_changed")
  expect((await failure(host.commit(work, digest, DETAILS))).code).toBe("candidate_changed")
  await put(checkout, { "src/a.txt": "reviewed\n" })
  expect((await failure(host.apply(work, { ...target, commit: head }))).code).toBe("commit_mismatch")
  for (const change of [{ task: "../main" }, { task: "other" }, { revision: 2 }, { branch: "main" }, { branch: "smithers/../main" }]) {
    expect((await failure(host.apply(work, { ...target, ...change }))).code).toBe("invalid_input")
  }
  expect(git(project, ["for-each-ref", "--format=%(refname)"])).toBe("refs/heads/main")

  git(project, ["update-ref", ref, head])
  expect(await host.apply(work, target)).toEqual({ kind: "ref_conflict", ref, found: head })
  expect(git(project, ["rev-parse", ref])).toBe(head)

  git(project, ["update-ref", "-d", ref])
  git(project, ["update-ref", "refs/heads/smithers", head])
  expect(await host.apply(work, target)).toEqual({ kind: "ref_conflict", ref, found: null })
})

describe("unsupported repositories are refused with the reason", () => {
  const cases: Record<string, (project: string, head: string) => Promise<unknown>> = {
    "tracked symbolic links": async (project) => {
      await symlink("src/a.txt", join(project, "link"))
      commitAll(project)
    },
    submodules: async (project, head) => {
      git(project, ["update-index", "--add", "--cacheinfo", `160000,${head},vendor`])
      git(project, ["commit", "--quiet", "--message", "fixture"])
    },
    "content filters": async (project) => {
      await put(project, { ".gitattributes": "*.bin filter=lfs\n", "large.bin": "pointer\n" })
      commitAll(project)
    },
    "sparse checkout": async (project) => git(project, ["config", "core.sparseCheckout", "true"]),
    "partial clone": async (project) => git(project, ["config", "remote.origin.promisor", "true"]),
    "redirected worktree": async (project) => git(project, ["config", "core.worktree", "/tmp"])
  }
  for (const [reason, change] of Object.entries(cases)) {
    test(reason, async () => {
      const { project, stateDir, head, host, work } = await repository()
      await change(project, head)
      expect((await failure(host.inspect(project))).message).toBe(`unsupported (${reason})`)
      expect((await failure(host.prepare(work, head))).code).toBe("unsupported")
      expect(await readdir(join(stateDir, "checkouts"))).toEqual([])
    })
  }

  test("a filter program added after setup never runs", async () => {
    const { root, project, head, host, work } = await repository()
    const { checkout } = await host.prepare(work, head)
    const marker = join(root, "executed")
    git(project, ["config", "filter.trap.clean", `touch "${marker}"`])
    await put(checkout, { ".gitattributes": "* filter=trap\n", "src/a.txt": "edited\n" })
    expect((await failure(host.seal(work))).message).toBe("unsupported (content filters)")
    expect(existsSync(marker)).toBe(false)
  })

  test("unsafe locations", async () => {
    const { root, project, stateDir, host } = await repository()
    const reason = async (path: string) => (await failure(host.inspect(path))).message
    expect(await reason(join(project, "src"))).toBe("unsupported (no repository at this path)")
    await symlink(project, join(root, "alias"))
    expect(await reason(join(root, "alias"))).toBe("unsafe_path (project)")
    expect(await reason("project")).toBe("invalid_input (project)")
    git(project, ["worktree", "add", "--quiet", "--detach", join(root, "linked")])
    expect(await reason(join(root, "linked"))).toBe("unsupported (linked worktree)")
    await mkdir(join(root, "unborn"))
    git(join(root, "unborn"), ["init", "--quiet"])
    expect(await reason(join(root, "unborn"))).toBe("unsupported (repository without commits)")

    const inside = join(project, "state")
    await mkdir(inside, { mode: 0o700 })
    expect((await failure(GitWorkspaces.open({ git: GIT, stateDir: inside }))).code).toBe("unsafe_path")
    await chmod(stateDir, 0o755)
    expect((await failure(GitWorkspaces.open({ git: GIT, stateDir }))).code).toBe("unsafe_path")
  })
})

test("empty, binary and symlink changes are visible but cannot be committed", async () => {
  const { head, host, work } = await repository()
  const { checkout } = await host.prepare(work, head)
  const blocked = async (blocker: Blocker) => {
    const candidate = await host.seal(work)
    expect(candidate.blockers).toEqual([blocker])
    const error = await failure(host.commit(work, candidate.digest, DETAILS))
    expect(error.message).toBe(`not_reviewable (${blocker})`)
  }
  await blocked("empty")
  await put(checkout, { "logo.bin": new Uint8Array([0, 1, 2]) })
  await blocked("binary")
  await rm(join(checkout, "logo.bin"))
  await symlink("/etc/hosts", join(checkout, "link"))
  await blocked("symlink")
  await rm(join(checkout, "link"))

  // An attribute that asks Git to hide text has no effect on the review.
  await put(checkout, { ".gitattributes": "* -diff\n", "src/a.txt": "visible\n" })
  const shown = await host.seal(work)
  expect(shown.blockers).toEqual([])
  expect(Buffer.from(shown.patch).toString()).toContain("\n+visible\n")

  await mkdir(join(checkout, "vendor"))
  git(join(checkout, "vendor"), ["init", "--quiet"])
  expect((await failure(host.seal(work))).message).toBe("unsupported (nested repository)")
  expect(existsSync(join(checkout, "vendor/.git"))).toBe(true)
})

test("size limits stop a seal before large content reaches the repository", async () => {
  const { project, stateDir, head, host, work } = await repository()
  const { checkout } = await host.prepare(work, head)
  await put(checkout, { "big.txt": "x".repeat(100), "small.txt": "s\n" })
  const limited = async (limits: { changedBytes?: number; changedFiles?: number; patchBytes?: number }) => {
    const strict = await GitWorkspaces.open({ git: GIT, stateDir, limits })
    return (await failure(strict.seal(work))).message
  }
  expect(await limited({ changedBytes: 50 })).toBe("too_large (changed bytes)")
  expect(await limited({ changedFiles: 1 })).toBe("too_large (changed files)")
  const blob = git(checkout, ["hash-object", "big.txt"])
  expect(() => git(project, ["cat-file", "-e", blob])).toThrow()

  expect(await limited({ patchBytes: 10 })).toBe("too_large (diff-tree output)")
  expect((await host.seal(work)).files).toHaveLength(2)
  expect(await readdir(join(stateDir, "scratch"))).toEqual([])
})

test("a process that never stops is ended by the output limit and by the time limit", async () => {
  const { stateDir } = await repository()
  const endless = (limits: { listingBytes: number; commandMs: number }) =>
    failure(GitWorkspaces.open({ git: "/usr/bin/yes", stateDir, limits }))
  expect((await endless({ listingBytes: 4_096, commandMs: 30_000 })).code).toBe("too_large")
  expect((await endless({ listingBytes: Number.MAX_SAFE_INTEGER, commandMs: 50 })).code).toBe("timed_out")
  expect((await failure(GitWorkspaces.open({ git: "/nonexistent/git", stateDir }))).code).toBe("git_unavailable")
})

test("an interrupted setup is kept, reported without paths and never resumed", async () => {
  const { root, project, head, host, work } = await repository()
  await put(project, { ".git/worktrees": "blocks registration\n" })
  const before = await fingerprint(project)
  const error = await failure(host.prepare(work, head))
  expect(error.code).toBe("git_failed")
  expect(error.message).not.toContain(root)
  expect((await failure(host.prepare(work, head))).code).toBe("setup_incomplete")
  expect(await fingerprint(project)).toEqual(before)

  await rm(join(project, ".git/worktrees"))
  const fresh = { project, workId: "attempt-2" }
  const { adminDir, checkout } = await host.prepare(fresh, head)
  await put(checkout, { "src/a.txt": "valuable\n" })
  await rm(adminDir, { recursive: true })
  expect((await failure(host.seal(fresh))).code).toBe("workspace_damaged")
  expect(await readFile(join(checkout, "src/a.txt"), "utf8")).toBe("valuable\n")
})
