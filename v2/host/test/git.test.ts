import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Repo } from "../src/git.ts"
import { Refusal } from "../src/wire.ts"

const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), name)))
const sh = (cwd: string, command: string) => { const p = Bun.spawnSync(["sh", "-ec", command], { cwd }); if (p.exitCode !== 0) throw new Error(p.stderr.toString()); return p.stdout.toString().trim() }
const project = () => { const d = temp("git-"); sh(d, "git init -q -b main; git config user.email t@t; git config user.name t; printf '1\\n2\\n3\\n4\\n5\\n6\\n7\\n8\\n' > a.txt; echo keep > b.txt; echo '*.log' > .gitignore; git add .; git commit -qm one"); return d }
const put = (d: string, f: string, s: string) => writeFileSync(join(d, f), s), read = (d: string, f: string) => readFileSync(join(d, f), "utf8")

describe.concurrent("git", () => {
  test("a snapshot leaves the user's index, branch, HEAD and stash alone", async () => {
    const d = project(), repo = await Repo.open(d, temp("data-"))
    put(d, "a.txt", "staged\n"); sh(d, "git add a.txt"); put(d, "a.txt", "newer\n"); put(d, "new.txt", "n\n"); put(d, "x.log", "ignored")
    const before = sh(d, "git status --porcelain; git rev-parse HEAD; git branch; git stash list"), commit = await repo.snapshot("r1/before")
    expect(sh(d, "git status --porcelain; git rev-parse HEAD; git branch; git stash list")).toBe(before)
    expect(await repo.file(commit, "a.txt")).toBe("newer\n"); expect(await repo.file(commit, "new.txt")).toBe("n\n"); expect(await repo.file(commit, "x.log")).toBeUndefined()
  })
  test("lists added, deleted, renamed, binary and oddly named files", async () => {
    const d = project(), repo = await Repo.open(d, temp("data-")), from = await repo.snapshot("a")
    put(d, "ünï cöde \"q\".txt", "1\n2\n"); renameSync(join(d, "a.txt"), join(d, "moved.txt")); rmSync(join(d, "b.txt")); writeFileSync(join(d, "p.bin"), new Uint8Array([0, 1, 2, 0]))
    const files = await repo.changes(from, await repo.snapshot("b"))
    expect(files.sort((x, y) => x.path < y.path ? -1 : 1)).toEqual([
      { path: "b.txt", kind: "deleted", add: 0, del: 1, binary: false }, { path: "moved.txt", from: "a.txt", kind: "renamed", add: 0, del: 0, binary: false },
      { path: "p.bin", kind: "added", add: 0, del: 0, binary: true }, { path: "ünï cöde \"q\".txt", kind: "added", add: 2, del: 0, binary: false }])
  })
  test("undo keeps what the user changed elsewhere, in the same file too", async () => {
    const d = project(), repo = await Repo.open(d, temp("data-")), from = await repo.snapshot("a")
    put(d, "a.txt", "ONE\n2\n3\n4\n5\n6\n7\n8\n"); put(d, "made.txt", "x\n"); chmodSync(join(d, "b.txt"), 0o755)
    const to = await repo.snapshot("b")
    put(d, "a.txt", "ONE\n2\n3\n4\n5\n6\n7\nEIGHT\n"); put(d, "mine.txt", "mine\n")
    expect((await repo.apply(to, from)).files.sort()).toEqual(["a.txt", "b.txt", "made.txt"])
    expect(read(d, "a.txt")).toBe("1\n2\n3\n4\n5\n6\n7\nEIGHT\n"); expect(existsSync(join(d, "made.txt"))).toBe(false); expect(read(d, "mine.txt")).toBe("mine\n")
  })
  test("undo refuses a clash, names the file and changes nothing", async () => {
    const d = project(), repo = await Repo.open(d, temp("data-")), from = await repo.snapshot("a")
    put(d, "a.txt", "ONE\n2\n3\n4\n5\n6\n7\n8\n"); put(d, "made.txt", "x\n"); const to = await repo.snapshot("b")
    put(d, "a.txt", "mine\n2\n3\n4\n5\n6\n7\n8\n")
    const error = await repo.apply(to, from).then(() => undefined, (e) => e)
    expect(error).toBeInstanceOf(Refusal); expect(error.code).toBe("clash"); expect(error.message).toContain("a.txt"); expect(existsSync(join(d, "made.txt"))).toBe(true)
  })
  test("a folder that is not a repository gets undo and stays clean", async () => {
    const d = temp("plain-"), data = temp("data-"); put(d, "a.txt", "one\n")
    const repo = await Repo.open(d, data), from = await repo.snapshot("a"); put(d, "a.txt", "two\n"); put(d, "b.txt", "b\n"); const to = await repo.snapshot("b")
    expect((await repo.changes(from, to)).map((f) => f.path)).toEqual(["a.txt", "b.txt"]); await repo.apply(to, from)
    expect(read(d, "a.txt")).toBe("one\n"); expect(existsSync(join(d, ".git"))).toBe(false); expect(existsSync(join(d, "b.txt"))).toBe(false)
    const again = await Repo.open(d, data); expect(await again.file(from, "a.txt")).toBe("one\n")
  })
  test("works in a repository with no commit yet", async () => {
    const d = temp("empty-"); sh(d, "git init -q -b main"); const repo = await Repo.open(d, temp("data-")), from = await repo.snapshot("a"); put(d, "a.txt", "x\n"); const to = await repo.snapshot("b")
    expect((await repo.changes(from, to)).length).toBe(1); expect(await repo.branch()).toBe("main"); await repo.apply(to, from); expect(existsSync(join(d, "a.txt"))).toBe(false)
  })
  test("a worktree starts from unsaved work and its change lands in the folder", async () => {
    const d = project(), repo = await Repo.open(d, temp("data-")); put(d, "b.txt", "unsaved\n")
    const from = await repo.snapshot("base"), folder = join(temp("wt-"), "w"), tree = await repo.addWorktree(folder, from)
    expect(read(folder, "b.txt")).toBe("unsaved\n"); put(folder, "a.txt", "1\n2\n3\n4\n5\n6\n7\nlast\n"); const to = await tree.snapshot("made")
    expect(read(d, "a.txt")).toContain("8"); await repo.apply(from, to); expect(read(d, "a.txt")).toContain("last"); expect(read(d, "b.txt")).toBe("unsaved\n")
    await repo.dropWorktree(folder); expect(existsSync(folder)).toBe(false); expect(sh(d, "git worktree list | wc -l")).toBe("1")
  })
  test("eight snapshots at once all succeed", async () => {
    const d = project(), repo = await Repo.open(d, temp("data-")); put(d, "a.txt", "z\n")
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => repo.snapshot(`s${i}`))); for (const c of all) expect(await repo.same(c, all[0]!)).toBe(true)
  })
  test("a hostile repository runs nothing", async () => {
    const d = project(), flag = join(temp("flag-"), "ran"), hook = `#!/bin/sh\ntouch ${flag}\n`
    for (const h of ["post-index-change", "reference-transaction", "post-checkout"]) { put(join(d, ".git/hooks"), h, hook); chmodSync(join(d, ".git/hooks", h), 0o755) }
    put(d, "evil.sh", hook); chmodSync(join(d, "evil.sh"), 0o755)
    sh(d, `git config core.fsmonitor '${d}/evil.sh'; git config diff.external '${d}/evil.sh'; git config diff.x.textconv '${d}/evil.sh'; echo '*.txt diff=x' > .gitattributes`)
    const repo = await Repo.open(d, temp("data-")), a = await repo.snapshot("a"); put(d, "a.txt", "n\n"); const b = await repo.snapshot("b")
    await repo.patch(a, b); await repo.changes(a, b); await repo.addWorktree(join(temp("wt-"), "w"), a); await repo.apply(b, a); expect(existsSync(flag)).toBe(false)
  })
  test("a change outside the folder is refused", async () => {
    const d = project(), out = temp("out-"); put(out, "t.txt", "safe\n"); const repo = await Repo.open(d, temp("data-"))
    mkdirSync(join(d, "in")); put(join(d, "in"), "t.txt", "safe\n"); const a = await repo.snapshot("a"); put(join(d, "in"), "t.txt", "bad\n"); const b = await repo.snapshot("b")
    rmSync(join(d, "in"), { recursive: true }); symlinkSync(out, join(d, "in"))
    expect(await repo.apply(a, b).then(() => "fine", () => "refused")).toBe("refused"); expect(read(out, "t.txt")).toBe("safe\n")
  })
})
