/**
 * What the host does with Git.
 *
 * Every change that an agent makes is a pair of snapshots: before and after. A snapshot is a commit of
 * the whole folder, new files included, made with an index of its own. The user's index, branch, HEAD
 * and stash are never touched. A folder that is not a repository gets a repository beside the host's
 * data, so undo works there too.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { childEnv } from "./agents/child.ts"
import { Refusal } from "./wire.ts"

/** A repository can name programs to run. None of them runs for the host. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "diff.external=", "-c", "commit.gpgSign=false", "-c", "gc.auto=0", "-c", "protocol.ext.allow=never"]
const ENV = {
  GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", GIT_EDITOR: "true", GIT_PAGER: "cat", GIT_ASKPASS: "/usr/bin/false", SSH_ASKPASS: "/usr/bin/false",
  GIT_AUTHOR_NAME: "Smithers", GIT_AUTHOR_EMAIL: "smithers@localhost", GIT_COMMITTER_NAME: "Smithers", GIT_COMMITTER_EMAIL: "smithers@localhost"
}

export type FileChange = { path: string; from?: string; kind: "added" | "deleted" | "modified" | "renamed"; add: number; del: number; binary: boolean }
export type Applied = { files: string[] }

export class GitError extends Error {
  override readonly name = "GitError"
  constructor(readonly args: readonly string[], readonly code: number, readonly stderr: string) { super(stderr.trim().split("\n").slice(-3).join("\n") || `git ${args[0]} ended with code ${code}`) }
}

async function exec(cwd: string, args: readonly string[], options: { env?: Record<string, string>; input?: string | Uint8Array; ok?: readonly number[] } = {}): Promise<{ code: number; bytes: Uint8Array; stderr: string }> {
  const p = Bun.spawn(["git", ...SAFE, ...args], { cwd, env: childEnv({ ...ENV, ...options.env }), stdin: options.input === undefined ? "ignore" : new Blob([options.input as BlobPart]), stdout: "pipe", stderr: "pipe" })
  const [bytes, stderr, code] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).text(), p.exited])
  if (!(options.ok ?? [0]).includes(code)) throw new GitError(args, code, stderr)
  return { code, bytes, stderr }
}
const text = async (...a: Parameters<typeof exec>): Promise<string> => Buffer.from((await exec(...a)).bytes).toString("utf8").trimEnd()

let indexes = 0
/** Two snapshots of one repository at once would each pay for the other's lock, so they take turns. */
const turns = new Map<string, Promise<unknown>>()
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (turns.get(key) ?? Promise.resolve()).then(work, work)
  turns.set(key, next.catch(() => {}))
  return next
}

export class Repo {
  /** Finds the repository of a folder, or makes one beside the host's data. */
  static async open(folder: string, data: string): Promise<Repo> {
    if (!existsSync(folder)) throw new Refusal("missing", `The folder ${folder} does not exist.`)
    const root = await exec(folder, ["rev-parse", "--show-toplevel", "--absolute-git-dir"], { ok: [0, 128] })
    if (root.code === 0) { const [top, dir] = Buffer.from(root.bytes).toString().trim().split("\n"); return new Repo(top!, dir!, false) }
    const dir = join(data, "folders", createHash("sha256").update(folder).digest("hex").slice(0, 16))
    if (!existsSync(join(dir, "HEAD"))) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      await exec(folder, ["init", "--quiet", "--bare", dir])
      await exec(folder, [`--git-dir=${dir}`, "config", "core.bare", "false"])
    }
    return new Repo(folder, dir, true)
  }
  private constructor(readonly root: string, readonly dir: string, /** True when the host made the repository. */ readonly own: boolean) {}

  #args(args: readonly string[]): string[] { return this.own ? [`--git-dir=${this.dir}`, `--work-tree=${this.root}`, ...args] : [...args] }
  run(args: readonly string[], options?: Parameters<typeof exec>[2]): Promise<string> { return text(this.root, this.#args(args), options) }
  #exec(args: readonly string[], options?: Parameters<typeof exec>[2]) { return exec(this.root, this.#args(args), options) }

  async branch(): Promise<string> {
    if (this.own) return ""
    const name = await this.run(["symbolic-ref", "--quiet", "--short", "HEAD"], { ok: [0, 1] })
    return name || (await this.run(["rev-parse", "--short", "HEAD"], { ok: [0, 128] }))
  }

  /** Saves the folder as it is now. Two snapshots of the same content are the same tree. */
  snapshot(name: string): Promise<string> {
    return inTurn(this.dir, async () => {
      const index = join(tmpdir(), `smithers-index-${process.pid}-${++indexes}`), env = { GIT_INDEX_FILE: index }
      try {
        const head = await this.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { ok: [0, 1, 128] })
        // Starting from the user's index keeps the file times that it knows, so only changed files are read.
        if (existsSync(join(this.dir, "index"))) await Bun.write(index, Bun.file(join(this.dir, "index")))
        else if (head) await this.#exec(["read-tree", head], { env })
        await this.#exec(["add", "--all", "--ignore-errors", "--", "."], { env, ok: [0, 1] })
        const tree = await this.run(["write-tree"], { env })
        const commit = await this.run(["commit-tree", tree, "-m", `Smithers ${name}`, ...(head ? ["-p", head] : [])])
        await this.#exec(["update-ref", `refs/smithers/${name}`, commit])
        return commit
      } finally { rmSync(index, { force: true }); rmSync(`${index}.lock`, { force: true }) }
    })
  }
  async forget(name: string): Promise<void> { await this.#exec(["update-ref", "-d", `refs/smithers/${name}`], { ok: [0, 1] }) }
  async same(a: string, b: string): Promise<boolean> { return (await this.#exec(["diff", "--quiet", a, b], { ok: [0, 1] })).code === 0 }

  async changes(from: string, to: string): Promise<FileChange[]> {
    const raw = Buffer.from((await this.#exec(["diff", "--no-ext-diff", "--no-textconv", "-M", "-z", "--raw", "--numstat", from, to])).bytes).toString("utf8").split("\0")
    const files = new Map<string, FileChange>(), kinds: Record<string, FileChange["kind"]> = { A: "added", D: "deleted", R: "renamed" }
    for (let i = 0; i < raw.length; i++) {
      const line = raw[i]!
      if (line.startsWith(":")) {
        const kind = kinds[line.split(" ")[4]![0]!] ?? "modified", first = raw[++i]!, path = kind === "renamed" ? raw[++i]! : first
        files.set(path, { path, kind, add: 0, del: 0, binary: false, ...(kind === "renamed" ? { from: first } : {}) })
      } else if (line !== "") {
        const [add = "", del = "", name = ""] = line.split("\t"), path = name === "" ? (i++, raw[++i]!) : name, file = files.get(path)
        if (file) { file.binary = add === "-"; file.add = Number(add) || 0; file.del = Number(del) || 0 }
      }
    }
    return [...files.values()]
  }
  /** The change as a patch that people read. One path keeps it small. */
  patch(from: string, to: string, path?: string, context = 3): Promise<string> {
    return this.run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", `-U${context}`, from, to, ...(path === undefined ? [] : ["--", path])])
  }
  async file(commit: string, path: string): Promise<string | undefined> {
    const r = await this.#exec(["show", `${commit}:${path}`], { ok: [0, 128] })
    return r.code === 0 ? Buffer.from(r.bytes).toString("utf8") : undefined
  }

  /**
   * Puts the change between two commits on the folder as it is now. Either every file changes or none
   * does. A place that somebody else changed since is a refusal that names the files.
   */
  async apply(from: string, to: string): Promise<Applied> {
    const { bytes: patch } = await this.#exec(["diff", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", from, to])
    if (patch.length === 0) return { files: [] }
    const files = (await this.changes(from, to)).map((f) => f.path)
    return inTurn(`${this.root} files`, async () => {
      const at = ["apply", "--whitespace=nowarn", ...(this.own ? [] : [])]
      const check = await this.#exec([...at, "--check", "-"], { input: patch, ok: [0, 1, 128] })
      if (check.code !== 0) {
        const clash = [...new Set([...check.stderr.matchAll(/^error: (?:patch failed: )?(.+?)(?::\d+|: .*)$/gm)].map((m) => m[1]!))]
        throw new Refusal("clash", `${clash.length === 1 ? `${clash[0]} has` : `${clash.length || "Some"} files have`} changed since. Nothing was changed.${clash.length > 1 ? ` The files: ${clash.slice(0, 8).join(", ")}.` : ""}`)
      }
      await this.#exec([...at, "-"], { input: patch })
      return { files }
    })
  }

  /**
   * Joins two changes that start from the same commit. `clashes` names the files where both changed the
   * same lines. Those files hold both versions between conflict marks.
   */
  async merge(base: string, ours: string, theirs: string): Promise<{ commit: string; clashes: string[] }> {
    // Git before 2.40 cannot be told the base. Two commits on top of it say the same.
    const [a, b] = await Promise.all([ours, theirs].map((c) => this.run(["commit-tree", `${c}^{tree}`, "-m", "Smithers side", "-p", base])))
    const r = await this.#exec(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", a!, b!], { ok: [0, 1] })
    const [tree, ...clashes] = Buffer.from(r.bytes).toString("utf8").split("\0").filter(Boolean)
    return { commit: await this.run(["commit-tree", tree!, "-m", "Smithers merge", "-p", ours]), clashes }
  }
  /** Makes the folder exactly what a commit holds. Only for a worktree that the host made. */
  async reset(commit: string): Promise<void> { await this.#exec(["reset", "--hard", "--quiet", commit]); await this.#exec(["clean", "-fdq"]) }

  /** Makes a separate folder at a commit. It shares the repository's objects, so it costs only its files. */
  async addWorktree(folder: string, at: string): Promise<Repo> {
    await inTurn(this.dir, () => this.#exec(["worktree", "add", "--detach", "--force", "--quiet", folder, at]))
    const dir = await text(folder, ["rev-parse", "--absolute-git-dir"])
    return new Repo(folder, dir, false)
  }
  static async worktree(folder: string): Promise<Repo> { return new Repo(folder, await text(folder, ["rev-parse", "--absolute-git-dir"]), false) }
  async dropWorktree(folder: string): Promise<void> {
    await inTurn(this.dir, async () => {
      const r = await this.#exec(["worktree", "remove", "--force", folder], { ok: [0, 128] })
      if (r.code !== 0) { rmSync(folder, { recursive: true, force: true }); await this.#exec(["worktree", "prune"]) }
    })
  }
}
