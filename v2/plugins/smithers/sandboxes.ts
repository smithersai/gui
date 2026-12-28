/**
 * Runs a command in many isolated places at once.
 *
 * A place is a backend: something that takes a folder and a command and gives back a verdict. Two of them
 * are sandboxes on other computers. The third is a fenced copy on this one, and it is never called a
 * sandbox, because a process in it still sees this computer.
 *
 * Nothing that opens a door goes along. The files are chosen here, one by one, and what looks like a key
 * stays behind and is named. No backend ever gets a variable of this environment.
 */
import { accessSync, copyFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { clone } from "./clone.ts"
import { No, type Tool } from "./mcp.ts"
import { count, each, type Ended, fence, follow, git, inFence, json, time, top, which } from "./shell.ts"

export type Shard = { n: number; title: string; command: string; state: "queued" | "working" | "done" | "failed" | "lost"; code?: number; ms?: number; tail: string }
export type Job = { title: string; script: string }
type Work = { folder: string; signal: AbortSignal; /** Called when the shard has its place. */ on(tail: string): void }
export interface Backend {
  id: "cfbox" | "smthrs" | "here"
  /** What a person reads: "in 4 sandboxes on Cloudflare". */
  place: string
  /** How many run at the same time. */
  width: number
  /** Why it cannot be used, and what to do. Undefined when it can. */
  lacks(folder: string): Promise<string | undefined>
  /** Runs one script in a place of its own and removes the place. `folder` holds exactly the files that may go. */
  run(script: string, n: number, work: Work): Promise<Ended>
}

// --- cfbox: containers on Cloudflare

const cfboxPath = (): string | null => which("cfbox") ?? [join(homedir(), ".vibe-orch/bin/cfbox")].find(existsSync) ?? null
const cfbox: Backend = {
  id: "cfbox", place: "sandboxes on Cloudflare", width: 16,
  lacks: async () => cfboxPath() ? undefined : "cfbox is not installed. It runs commands in Cloudflare containers: put it on your PATH, then try again.",
  async run(script, n, { folder, signal, on }) {
    // Our own id finds the box again. A client that is stopped only lets go of its box, and the box would run on.
    const id = `smithers-${crypto.randomUUID().slice(0, 13)}-${n}`, env = { CFBOX_OWNER: "smithers" }, quiet = { cwd: folder, env, signal: AbortSignal.timeout(30_000) }
    try {
      const r = await follow([cfboxPath()!, "run", "-q", "--job-id", id, folder, "--", script], { cwd: folder, env, signal, on })
      if (r.code === 125) throw new No(`cfbox could not start it: ${r.tail.split("\n").at(-1)}`)
      // The stream broke and the box did not. Its verdict is still there.
      return r.code === 255 ? await follow([cfboxPath()!, "attach", id], { cwd: folder, env, signal, on }) : r
    } catch (e) { if (signal.aborted) await follow([cfboxPath()!, "stop", id], quiet).catch(() => {}); throw e }
  }
}

// --- smthrs: workspaces of Smithers Cloud

const smthrs: Backend = {
  id: "smthrs", place: "workspaces of Smithers Cloud", width: 8,
  async lacks(folder) {
    if (which("smthrs") === null) return "smthrs is not installed. Install it with npm install -g @smthrs/cli, then run smthrs login."
    const { error } = await json(["smthrs", "workspace", "list", "--format", "json"], folder)
    return error === "" ? undefined : `Smithers Cloud cannot be used here: ${error}`
  },
  async run(script, n, { folder, signal, on }) {
    const cli = async (args: string[], ms: number) => { const r = await json(["smthrs", ...args, "--format", "json"], folder, ms); if (r.error) throw new No(`Smithers Cloud refused: ${r.error}`); return r.value }
    const at = "/home/developer/workspace/smithers-run", made = await cli(["workspace", "create", "--name", `smithers-${crypto.randomUUID().slice(0, 8)}-${n}`, "--wait"], 11 * 60_000), id = String(made?.id ?? "")
    if (!/^[\w-]{1,128}$/.test(id)) throw new No("Smithers Cloud gave no workspace.")
    try {
      if (signal.aborted) throw new No("It was stopped.")
      await cli(["cp", folder, `${id}:${at}`], 10 * 60_000)
      const r = await follow(["smthrs", "exec", id, "--cwd", at, "--exec-id", `smithers-${n}`, "--command", script, "--format", "json"], { cwd: folder, signal, on })
      let said: any
      try { said = JSON.parse(r.tail) } catch { return r }
      return { ...r, code: Number.isInteger(said?.exit_code) ? said.exit_code : r.code, tail: `${said?.stdout ?? ""}${said?.stderr ?? ""}`.trim() || r.tail }
    } finally { await json(["smthrs", "workspace", "delete", id, "--yes", "--format", "json"], folder, 60_000) }
  }
}

// --- here: a fenced copy on this computer

const here: Backend = {
  id: "here", place: `${fence === "none" ? "copies" : "fenced copies"} on this computer`, width: Math.max(2, Math.floor(navigator.hardwareConcurrency / 4)),
  lacks: async () => undefined,
  async run(script, n, { folder, signal, on }) {
    const home = realpathSync(mkdtempSync(nearby(folder))), copy = join(home, basename(folder)), tmp = join(home, "tmp")
    try {
      const [c] = await clone([[folder, copy]])
      if (c!.how === "none") throw new No(`Copy ${n} could not be made. ${c!.why}`)
      mkdirSync(tmp)
      return await inFence(script, [home], { cwd: copy, signal, on, env: { TMPDIR: tmp, CI: "true" } })
      // The verdict does not wait for thousands of files to be deleted.
    } finally { Bun.spawn(["rm", "-rf", home], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref() }
  }
}
/** A clone shares its files only on the same disk, so a folder on another disk gets its copy beside it. */
function nearby(folder: string): string {
  const beside = dirname(folder)
  try { if (statSync(tmpdir()).dev !== statSync(folder).dev) { accessSync(beside, constants.W_OK); return join(beside, ".smithers-copy-") } } catch { /* it cannot be beside it */ }
  return join(tmpdir(), "smithers-copy-")
}
export const BACKENDS: readonly Backend[] = [cfbox, smthrs, here]

/** The first place away from this computer that can be used, or the one that was asked for. */
export async function choose(where: string, folder: string): Promise<{ backend: Backend; note?: string }> {
  if (where !== "away") {
    const backend = BACKENDS.find((b) => b.id === where), lacks = await backend?.lacks(folder)
    if (!backend) throw new No(`There is no place named ${where}.`)
    if (lacks) throw new No(lacks)
    return { backend }
  }
  const why: string[] = []
  for (const backend of [cfbox, smthrs]) { const lacks = await backend.lacks(folder); if (!lacks) return { backend }; why.push(lacks) }
  throw new No(`There is no sandbox to use. ${why.join(" ")} To run it in copies on this computer instead, say where: here.`)
}

// --- What goes along

const KEYS = /^(\.env(\..+)?|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx|jks|keystore|kdbx)|credentials(\.json)?|service-?account.*\.json|secrets?\.(json|ya?ml|toml))$/i
const HARMLESS = /\.(example|sample|template|dist)$|\.pub$/i
const TOKEN = /_authToken\s*=|_password\s*=|_auth\s*=/
const looksLikeKey = (full: string): boolean => {
  const name = basename(full)
  if (/^\.(npmrc|yarnrc|yarnrc\.yml)$/.test(name)) return TOKEN.test(readFileSync(full, "utf8")) || /npmAuthToken/.test(readFileSync(full, "utf8"))
  return KEYS.test(name) && !HARMLESS.test(name)
}
/**
 * Puts the files that may go into a folder of their own: what Git knows and what is new, without what Git
 * ignores. The backend gets that folder, so it cannot pick up anything else.
 */
export async function pack(root: string, only: string[] | undefined): Promise<{ folder: string; files: number; bytes: number; left: string[]; remove(): void }> {
  const all = [...new Set((await git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean))], globs = only?.map((g) => new Bun.Glob(g.replace(/\/$/, "/**")))
  const home = realpathSync(mkdtempSync(join(tmpdir(), "smithers-pack-"))), folder = join(home, basename(root)), left: string[] = []
  const remove = () => rmSync(home, { recursive: true, force: true })
  let files = 0, bytes = 0
  try {
    mkdirSync(folder)
    for (const path of all) {
      if (globs && !globs.some((g) => g.match(path)) && !only!.includes(path)) continue
      const from = join(root, path), to = join(folder, path), info = lstatSync(from, { throwIfNoEntry: false })
      if (!info || info.isDirectory()) continue
      if (info.isSymbolicLink()) { const goal = readlinkSync(from); if (goal.startsWith("/") || join(dirname(path), goal).startsWith("..")) { left.push(path); continue } mkdirSync(dirname(to), { recursive: true }); symlinkSync(goal, to); files++; continue }
      if (!info.isFile()) continue
      if (looksLikeKey(from)) { left.push(path); continue }
      mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to, constants.COPYFILE_FICLONE); files++; bytes += statSync(from).size
    }
    if (files === 0) throw new No(only ? `No file matches ${only.join(", ")}.` : "There are no files to send.")
    return { folder, files, bytes, left, remove }
  } catch (e) { remove(); throw e }
}

/** Runs every job in a place of its own and reports each one as it ends. */
export async function fanOut(backend: Backend, folder: string, jobs: readonly Job[], signal: AbortSignal, on: (shards: Shard[]) => void): Promise<Shard[]> {
  const shards = jobs.map((j, i): Shard => ({ n: i + 1, title: j.title, command: j.script, state: "queued", tail: "" })), show = () => on(shards)
  let next = 0
  show()
  await each(jobs, backend.width, async (job, i) => {
    const s = shards[i]!, at = performance.now()
    s.state = "working"; show()
    try {
      const r = await backend.run(job.script, i + 1, { folder, signal, on: (tail) => { s.tail = tail.slice(-2000); if (performance.now() > next) { next = performance.now() + 250; show() } } })
      Object.assign(s, { state: r.code === 0 ? "done" : "failed", code: r.code, ms: Math.round(r.ms), tail: r.tail.slice(-4000) })
    } catch (e) {
      if (signal.aborted) throw e
      // No verdict is not a bad verdict. It is told apart, because running it again can help.
      Object.assign(s, { state: "lost", ms: Math.round(performance.now() - at), tail: (e as Error).message })
    }
    show()
  })
  return shards
}

const FOLDER = { type: "string", description: "The full path of the folder. Leave it out for the current one." }
export const tools: Tool[] = [
  {
    name: "sandbox_run", title: "Run in sandboxes", page: "sandboxes",
    description: "Runs a shell command in isolated sandboxes on other computers, many at once, and tells each verdict as it comes. The files of the folder go along without keys and without what Git ignores, so the command must install what it needs. Use it for work that is heavy, that can be split, or that should not touch this computer. {shard} and {shards} in the command become the number of the part and how many there are.",
    input: { folder: FOLDER, command: { type: "string", description: "The shell command, such as npm ci && npx vitest run --shard={shard}/{shards}." }, shards: { type: "integer", minimum: 1, maximum: 64, description: "How many parts run at once. One when it is left out." }, files: { type: "array", items: { type: "string" }, maxItems: 200, description: "Only these files, as paths or patterns such as src/**." }, where: { type: "string", enum: ["away", "cfbox", "smthrs", "here"], description: "Leave it out for a sandbox on another computer. here means fenced copies on this computer." } }, required: ["command"],
    // It sends files to another computer, so an agent does not decide it alone.
    hints: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }, smithers: { key: ["folder", "command"], long: true },
    async run({ folder, command, shards = 1, files, where = "away" }, { signal, grow }) {
      const root = await top(folder), at = performance.now(), { backend } = await choose(where, root)
      const packed = await pack(root, files), facts = { folder: root, command, where: backend.id, place: backend.place, fence: backend.id === "here" ? fence : undefined, files: packed.files, bytes: packed.bytes, left: packed.left }
      const jobs = Array.from({ length: shards }, (_, i): Job => ({ title: shards === 1 ? command : `Part ${i + 1} of ${shards}`, script: `export SHARD=${i + 1} SHARDS=${shards}\n${String(command).replaceAll("{shard}", String(i + 1)).replaceAll("{shards}", String(shards))}` }))
      try {
        const all = await fanOut(backend, packed.folder, jobs, signal, (s) => grow({ ...facts, shards: s })), bad = all.filter((s) => s.state === "failed"), lost = all.filter((s) => s.state === "lost"), ms = Math.round(performance.now() - at)
        const text = [
          bad.length + lost.length === 0 ? `${shards === 1 ? "It passed" : `All ${shards} parts passed`} in ${time(ms)}, in ${backend.place}.` : [bad.length > 0 ? `${bad.length} of ${count(shards, "part")} failed` : "", lost.length > 0 ? `${count(lost.length, "part")} gave no verdict` : ""].filter(Boolean).join(" and ") + ` after ${time(ms)}, in ${backend.place}.`,
          ...[...bad, ...lost].slice(0, 8).map((s) => `${s.title}${s.code === undefined ? "" : ` ended with code ${s.code}`}:\n${s.tail.slice(-1500)}`),
          ...(shards === 1 && bad.length + lost.length === 0 && all[0]!.tail ? [all[0]!.tail.slice(-3000)] : []),
          ...(packed.left.length > 0 ? [`These files stayed here, because they look like keys or lead out of the folder: ${packed.left.slice(0, 20).join(", ")}.`] : []),
          ...(backend.id === "here" && fence === "none" ? ["This computer has no fence, so the command could also change files outside its copy."] : [])
        ].join("\n\n")
        return { text, data: { ...facts, shards: all, ms }, failed: bad.length + lost.length > 0 }
      } finally { packed.remove() }
    }
  }
]
