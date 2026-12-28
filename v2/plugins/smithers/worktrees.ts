/**
 * Worktrees that can work at once.
 *
 * `git worktree add` gives a folder without dependencies, so the first thing that an agent does there is
 * to wait for an install. Here the folders that a tool can make again, such as node_modules, come along
 * as clones that take no disk. When `smthrs worktrees` is installed it makes the folder and keeps its own
 * records. Otherwise plain Git does, and Git's own lock marks a folder that is not finished.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { run } from "./programs.ts"
import { clone } from "./clone.ts"
import { type Context, No, type Tool } from "./mcp.ts"
import { count, each, git, json, time, top, which } from "./shell.ts"

/** Folders that a tool makes again, with the file beside them that proves it. A venv proves itself. */
const WARM: Record<string, string[]> = {
  node_modules: ["package.json"], target: ["Cargo.toml"], ".venv": [], venv: [], "zig-cache": ["build.zig"], ".zig-cache": ["build.zig"], ".build": ["Package.swift"], Pods: ["Podfile"], vendor: ["composer.json", "Gemfile"], deps: ["mix.exs"], _build: ["mix.exs"]
}
/** Ignored folders and files that nobody misses. */
const OUTPUT = /^(dist|build|out|coverage|zig-out|\.next|\.turbo|\.parcel-cache|\.cache|__pycache__|\.pytest_cache|\.DS_Store|.*\.(log|pyc|tsbuildinfo))$/
const UNFINISHED = "smithers is making this folder"

export type Worktree = {
  folder: string; name: string; branch: string; at: string
  /** The folder of the repository itself. It cannot be dropped. */
  main?: true
  /** `unfinished` was cut off while it was made. `missing` has a record and no folder. */
  state: "ready" | "unfinished" | "missing"
  /** Files that are changed or new. */
  dirty: number
  /** Size of everything in it. Files that it shares with another folder count in both. */
  kb?: number
  /** The run and step that works there, and what the run is called. */
  owner?: string; title?: string
  made?: number
}
type Mark = { owner?: string; title?: string; made: number; branch?: string }

const markOf = (gitDir: string): Mark | undefined => { try { return JSON.parse(readFileSync(join(gitDir, "smithers.json"), "utf8")) as Mark } catch { return undefined } }
const gitDir = (folder: string): Promise<string> => git(folder, ["rev-parse", "--absolute-git-dir"]).then((s) => s.trim())

/**
 * `smthrs worktrees` is there when it answers in JSON. An old smthrs prints a sentence and ends with 0. To
 * ask can take seconds on a busy computer, so nobody waits for it. Git does the work until it is known.
 */
let smthrs: boolean | undefined
function hasSmthrs(root: string): boolean {
  if (smthrs === undefined) { smthrs = false; if (which("smthrs") !== null) void json(["smthrs", "worktrees", "list", "--root", root, "--format", "json"], root, 60_000).then(({ value }) => { smthrs = Array.isArray(value) || Array.isArray(value?.items) }) }
  return smthrs
}

export async function list(root: string, sizes = true, grow: (w: Worktree[]) => void = () => {}): Promise<Worktree[]> {
  const raw = (await git(root, ["worktree", "list", "--porcelain", "-z"])).split("\0\0").filter(Boolean)
  const all = raw.map((block, i): Worktree => {
    const f = Object.fromEntries(block.split("\0").filter(Boolean).map((l) => { const at = l.indexOf(" "); return at < 0 ? [l, ""] : [l.slice(0, at), l.slice(at + 1)] }))
    return {
      folder: f.worktree!, name: basename(f.worktree!), branch: f.branch?.replace("refs/heads/", "") ?? "", at: (f.HEAD ?? "").slice(0, 8), dirty: 0, ...(i === 0 ? { main: true as const } : {}),
      state: !existsSync(f.worktree!) ? "missing" : f.locked?.startsWith(UNFINISHED) && !alive(Number(f.locked.split(" ").at(-1))) ? "unfinished" : "ready"
    }
  }).filter((w) => !(w.main && raw[0]!.includes("\0bare")))
  await each(all, 8, async (w) => {
    if (w.state === "missing") return
    w.dirty = (await git(w.folder, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], [0, 128])).split("\0").filter((l) => /^.. /.test(l)).length
    const mark = markOf(await gitDir(w.folder).catch(() => ""))
    if (mark) { if (mark.owner) w.owner = mark.owner; if (mark.title) w.title = mark.title; w.made = mark.made }
    // The host names the folders that it makes itself after the run and the step.
    else if (/\/work\/r_[^/]+$/.test(w.folder)) w.owner = w.name
  })
  if (!sizes) return all
  grow(all)
  await each(all, 4, async (w) => {
    if (w.state === "missing") return
    const kb = Number((await run(["du", "-skx", w.folder], { cwd: "/", ms: 15_000 })).out.split("\t")[0])
    if (kb > 0) { w.kb = kb; grow(all) }
  })
  return all
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

/** The folders of a repository that can come along, as paths from its top. */
async function warm(root: string): Promise<{ take: string[]; links: string[]; secrets: string[] }> {
  const ignored = (await git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"])).split("\0").filter(Boolean).map((p) => p.replace(/\/$/, ""))
  const take: string[] = [], links: string[] = []
  for (const path of ignored) {
    const beside = Object.hasOwn(WARM, basename(path)) ? WARM[basename(path)] : undefined, full = join(root, path)
    if (!beside || (beside.length > 0 && !beside.some((f) => existsSync(join(dirname(full), f)))) || (beside.length === 0 && !existsSync(join(full, "pyvenv.cfg")))) continue
    if (lstatSync(full).isSymbolicLink()) links.push(path); else take.push(path)
  }
  return { take, links, secrets: ignored.filter((p) => /^\.env(\.|$)/.test(basename(p))) }
}
/** A Python environment writes down where it is. Its programs and links must name the new place. */
function moveVenv(folder: string, from: string, to: string): void {
  const swap = (file: string) => { try { if (lstatSync(file).isFile() && statSync(file).size < 256 * 1024) { const s = readFileSync(file, "utf8"); if (s.includes(from)) writeFileSync(file, s.replaceAll(from, to)) } } catch { /* a file that cannot be read has no path to change */ } }
  const inside = (d: string): string[] => { try { return readdirSync(d).map((f) => join(d, f)) } catch { return [] } }
  swap(join(folder, "pyvenv.cfg"))
  for (const f of inside(join(folder, "bin"))) { let head = ""; try { head = readFileSync(f).subarray(0, 2).toString("latin1") } catch { /* a link to nothing */ } if (head === "#!" || basename(f).toLowerCase().startsWith("activate")) swap(f) }
  for (const lib of inside(join(folder, "lib"))) for (const f of inside(join(lib, "site-packages"))) if (/\.pth$|^__editable__/.test(basename(f))) swap(f)
}

export type Made = { folder: string; branch: string; at: string; how: "smthrs" | "git"; warm: { path: string; how: string }[]; ms: number; notes: string[] }
export async function make(a: { folder: string; at?: string; name?: string; to?: string; owner?: string; title?: string }): Promise<Made> {
  const began = performance.now(), root = await top(a.folder), notes: string[] = [], ref = a.at ?? "HEAD"
  // Each question to Git starts a program, so those that do not need each other are asked at once.
  const viaSmthrs = hasSmthrs(root), [at, all, { take, links, secrets }] = await Promise.all([git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], [0, 1, 128]).then((s) => s.trim()), git(root, ["worktree", "list", "--porcelain", "-z"]), warm(root)])
  const home = all.slice("worktree ".length, all.indexOf("\0"))
  if (at === "") throw new No(ref === "HEAD" ? "This repository has no commit yet." : `There is no branch or commit ${ref}.`)
  if (a.name !== undefined && (await git(root, ["check-ref-format", "--branch", a.name], [0, 1, 128])) === "") throw new No(`"${a.name}" cannot be the name of a branch.`)
  if (a.to !== undefined && (!isAbsolute(a.to) || existsSync(a.to))) throw new No(existsSync(a.to) ? `There is a folder ${a.to} already.` : "Give the full path of the new folder.")
  let to = a.to ?? place(home, a.name?.replaceAll("/", "-") ?? `copy-${at.slice(0, 7)}`)
  const known = a.name !== undefined && (await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${a.name}`], [0, 1])) !== ""
  mkdirSync(dirname(to), { recursive: true })

  // What comes along is known before the folder exists, so both can be made at the same time.
  const parents = take.map((p) => dirname(p)).filter((p) => p !== "."), there = new Set(parents.length > 0 ? (await git(root, ["ls-tree", "-d", "--name-only", "-z", at, "--", ...new Set(parents)])).split("\0") : [])
  const paths = take.filter((p) => dirname(p) === "." || there.has(dirname(p)))
  let how: Made["how"] = "git", copies: Awaited<ReturnType<typeof clone>> = []
  const copy = async () => { for (const p of paths) mkdirSync(dirname(join(to, p)), { recursive: true }); copies = await clone(paths.map((p) => [join(root, p), join(to, p)] as const)) }
  if (viaSmthrs) {
    const { value, error } = await json(["smthrs", "worktrees", "create", a.name ?? basename(to), "--root", root, "--from", at, "--dir", dirname(to), ...(a.name ? [] : ["--detach"]), "--format", "json"], root, 10 * 60_000)
    if (value?.path && existsSync(value.path) && (a.to === undefined || value.path === to)) { how = "smthrs"; to = value.path; if (typeof value.storage === "string") notes.push(value.storage); await copy() }
    else notes.push(`smthrs could not make it, so Git did: ${error || "it gave no folder"}.`)
  }
  if (how === "git") {
    try {
      await git(root, ["worktree", "add", "--quiet", "--no-checkout", "--lock", "--reason", `${UNFINISHED} ${process.pid}`, ...(a.name === undefined ? ["--detach", to, at] : known ? [to, a.name] : ["--no-track", "-b", a.name, to, at])])
      const files = git(to, ["-c", "checkout.workers=0", "reset", "--hard", "--quiet"]), clones = copy()
      // A copy that still writes must end before a failed folder can go.
      await Promise.allSettled([files, clones]); await files; await clones
    } catch (e) {
      await git(root, ["worktree", "remove", "--force", "--force", to], [0, 128, 255])
      if (a.name !== undefined && !known) await git(root, ["branch", "-D", a.name], [0, 1])
      throw e
    }
  }
  for (const c of copies) { if (c.how !== "none" && existsSync(join(c.to, "pyvenv.cfg"))) moveVenv(c.to, root, to); if (c.why) notes.push(`${c.from.slice(root.length + 1)}: ${c.why}`) }
  for (const l of links) notes.push(`${l} is a link to ${readlinkSync(join(root, l))}. It was left out, because both folders would change the same files.`)
  if (secrets.length > 0) notes.push(`${secrets.join(", ")} did not come along, because it can hold keys.`)
  const [dir] = await Promise.all([gitDir(to), how === "git" ? git(root, ["worktree", "unlock", to]) : ""])
  writeFileSync(join(dir, "smithers.json"), JSON.stringify({ made: Date.now(), ...(a.owner ? { owner: a.owner } : {}), ...(a.title ? { title: a.title } : {}), ...(a.name && !known ? { branch: a.name } : {}) } satisfies Mark))
  return { folder: to, branch: a.name ?? "", at: (known ? (await git(to, ["rev-parse", "HEAD"])).trim() : at).slice(0, 8), how, warm: copies.filter((c) => c.how !== "none").map((c) => ({ path: c.from.slice(root.length + 1), how: c.how })), ms: Math.round(performance.now() - began), notes }
}
/** Beside the repository, as `smthrs worktrees` does it. */
function place(home: string, name: string): string {
  let parent = `${home}.worktrees`
  try { mkdirSync(parent, { recursive: true }) } catch { parent = join(homedir(), ".smithers/worktrees", basename(home)) }
  for (let n = 1; ; n++) { const to = join(parent, n === 1 ? name : `${name}-${n}`); if (!existsSync(to)) return to }
}

async function find(folder: string, name: unknown): Promise<{ root: string; w: Worktree }> {
  const root = await top(folder), all = await list(root, false), found = all.filter((w) => w.folder === name || w.name === name || (w.branch !== "" && w.branch === name))
  if (found.length === 0) throw new No(`There is no worktree ${name}. There are: ${all.filter((w) => !w.main).map((w) => w.name).join(", ") || "none"}.`)
  if (found.length > 1) throw new No(`More than one worktree is named ${name}. Give its full path.`)
  if (found[0]!.main) throw new No("That is the repository itself, not a worktree.")
  return { root: all[0]!.folder, w: found[0]! }
}
/** What would be gone with the folder, one sentence for each. */
export async function losses(w: Worktree): Promise<string[]> {
  if (w.state !== "ready") return []
  const out: string[] = [], lines = (await git(w.folder, ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal"])).split("\0").filter((l) => /^.. /.test(l))
  const some = (paths: string[]) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? " and more" : ""}`
  const changed = lines.filter((l) => !l.startsWith("!!")).map((l) => l.slice(3)), ignored = lines.filter((l) => l.startsWith("!!")).map((l) => l.slice(3).replace(/\/$/, "")).filter((p) => !Object.hasOwn(WARM, basename(p)) && !OUTPUT.test(basename(p)))
  if (changed.length > 0) out.push(`${count(changed.length, "file")} not committed: ${some(changed)}`)
  if (ignored.length > 0) out.push(`${count(ignored.length, "ignored file")}: ${some(ignored)}`)
  const loose = (await git(w.folder, ["rev-list", "HEAD", "--not", "--glob=refs/*"])).split("\n").filter(Boolean).length
  if (loose > 0) out.push(`${count(loose, "commit")} on no branch`)
  const dir = await gitDir(w.folder), half = [["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["BISECT_LOG", "bisect"]].find(([f]) => existsSync(join(dir, f!)))
  if (half) out.push(`a ${half[1]} that is not finished`)
  return out
}
export async function drop(a: { folder: string; worktree: string; force?: boolean }): Promise<{ folder: string; kept: string[] }> {
  const { root, w } = await find(a.folder, a.worktree), kept: string[] = []
  const lost = await losses(w)
  if (lost.length > 0 && a.force !== true) throw new No(`${w.name} was not removed. It holds ${lost.join("; ")}. Use force to remove it anyway.`)
  if (w.state !== "missing") {
    const dir = await gitDir(w.folder), mark = markOf(dir)
    // Commits cost nothing to keep, and nobody can make them again.
    if (lost.some((l) => l.endsWith("on no branch"))) { const ref = `refs/smithers/dropped/${w.name}-${Date.now().toString(36)}`; await git(w.folder, ["update-ref", ref, "HEAD"]); kept.push(`Its commits stay at ${ref}.`) }
    // The new name makes the folder gone at once. A large one takes seconds to delete, and nobody needs to wait.
    const trash = join(dirname(w.folder), `.removing-${w.name}-${Date.now().toString(36)}`)
    renameSync(w.folder, trash); sweep(dirname(w.folder))
    await git(root, ["worktree", "unlock", w.folder], [0, 128]); await git(root, ["worktree", "prune", "--expire=now"])
    if (mark?.branch && mark.branch === w.branch) {
      // A branch that this plugin made and nobody used goes with its folder.
      const others = (await git(root, ["for-each-ref", "--format=%(refname)", `--contains=refs/heads/${mark.branch}`])).split("\n").filter((r) => r && r !== `refs/heads/${mark.branch}`)
      if (others.length > 0) await git(root, ["branch", "-D", mark.branch], [0, 1]); else kept.push(`Its branch ${mark.branch} stays.`)
    }
  } else { await git(root, ["worktree", "unlock", w.folder], [0, 128]); await git(root, ["worktree", "prune", "--expire=now"]) }
  return { folder: w.folder, kept }
}
/** Deletes what was put aside, also what an earlier removal left when it was cut off. */
function sweep(parent: string): void {
  for (const f of readdirSync(parent)) if (f.startsWith(".removing-")) Bun.spawn(["rm", "-rf", join(parent, f)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref()
}

const FOLDER = { type: "string", description: "The full path of the repository. Leave it out for the current one." }
const say = (w: Worktree): string => `${w.name}: ${w.main ? "the repository, " : ""}${w.branch || `commit ${w.at}`}, ${w.state !== "ready" ? w.state : w.dirty === 0 ? "clean" : `${count(w.dirty, "changed file")}`}${w.owner ? `, used by ${w.owner}` : ""}${w.kb ? `, ${size(w.kb)}` : ""}\n  ${w.folder}`
const size = (kb: number): string => kb < 1024 ? `${kb} KB` : kb < 1024 * 1024 ? `${Math.round(kb / 1024)} MB` : `${(kb / 1024 / 1024).toFixed(1)} GB`

export const tools: Tool[] = [
  {
    name: "worktrees", title: "Show the worktrees", description: "Lists the worktrees of the repository with their branch, whether they have changes that are not committed, their size and which run works in them. Use it when the person asks about copies of the folder, or about what agents work on where.",
    input: { folder: FOLDER }, hints: { readOnlyHint: true }, page: "worktrees", smithers: { key: ["folder"] },
    run: async ({ folder }, { grow }: Context) => { const root = await top(folder), all = await list(root, true, (worktrees) => grow({ folder: root, worktrees })); return { text: all.map(say).join("\n"), data: { folder: root, worktrees: all } } }
  },
  {
    name: "worktree_make", title: "Make a worktree", description: "Makes a separate copy of the repository that can work at once: the files of a commit, with dependencies such as node_modules already there. Use it when the person wants to try something beside their own folder. Agents of a plan get such a copy by themselves.",
    input: { folder: FOLDER, at: { type: "string", description: "The branch or commit to start from. Leave it out for the current commit." }, name: { type: "string", description: "The branch to make or to open. Leave it out for a copy without a branch.", maxLength: 200 }, to: { type: "string", description: "The full path of the new folder. Leave it out to put it beside the repository." }, owner: { type: "string", description: "The run that will work there." }, title: { type: "string", description: "What that run is called." } },
    hints: { readOnlyHint: false, destructiveHint: false },
    run: async (a) => { const m = await make(a); return { text: [`Made ${m.folder} in ${time(m.ms)}, ${m.branch ? `on branch ${m.branch}` : `at commit ${m.at}`}.`, ...(m.warm.length > 0 ? [`${m.warm.map((w) => w.path).join(", ")} came along, so nothing needs to be installed.`] : []), ...m.notes].join("\n"), data: m } }
  },
  {
    name: "worktree_drop", title: "Remove a worktree", description: "Removes a worktree. It refuses when the folder holds work that exists nowhere else, and says what that is.",
    input: { folder: FOLDER, worktree: { type: "string", description: "Its name, branch or full path." }, force: { type: "boolean", description: "True to remove it although work in it would be lost. Commits are always kept." } }, required: ["worktree"],
    hints: { readOnlyHint: false, destructiveHint: true }, smithers: { before: "worktree_losses" },
    run: async (a) => { const { folder, kept } = await drop(a); return { text: [`Removed ${folder}.`, ...kept].join("\n"), data: { folder, kept } } }
  },
  {
    // It exists so that the question before a removal can say what would be lost.
    name: "worktree_losses", title: "Say what a removal would lose", description: "Says what would be gone with a worktree.", visibility: ["app"], hints: { readOnlyHint: true },
    input: { folder: FOLDER, worktree: { type: "string", description: "Its name, branch or full path." }, force: { type: "boolean" } }, required: ["worktree"],
    run: async (a) => { const { w } = await find(a.folder, a.worktree), lost = await losses(w); return { text: `${lost.length > 0 ? `${w.name} holds ${lost.join("; ")}.` : `Nothing is lost: ${w.name} holds no work of its own.`}${w.owner ? ` ${w.title ? `"${w.title}"` : w.owner} works there.` : ""}`, data: { lost } } }
  }
]
