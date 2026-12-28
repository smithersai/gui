/**
 * What the other files of this plugin need from programs: a command with its last words, Git, JSON, and a
 * few helpers for text. The environment is the short one that the host gave, so no command here can see a
 * key of the person.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import { No } from "./mcp.ts"
import { fence, fenced, run, start, which } from "./programs.ts"

export { fence, which }
/** Build tools keep what they downloaded here. Without it each command downloads it again. */
const CACHES = [".cache", ".bun", ".npm", ".cargo", ".rustup", ".gradle", ".m2", ".zvm", "go", "Library/Caches", "Library/pnpm", ".local/share/pnpm"].map((p) => join(homedir(), p))
const TAIL = 8000

export type Ended = { code: number; ms: number; tail: string }
export type Running = { cwd: string; env?: Record<string, string>; signal: AbortSignal; ms?: number; /** The last words so far. */ on?: (tail: string) => void }

/** Runs a program to its end and keeps the end of what it printed. */
export async function follow(command: string[], o: Running): Promise<Ended> {
  if (o.signal.aborted) throw new No("It was stopped.")
  const at = performance.now(), decoder = new TextDecoder()
  let tail = "", late = false
  const child = start(command, { cwd: o.cwd, ...(o.env ? { env: o.env } : {}), out: (b) => { tail = (tail + decoder.decode(b, { stream: true })).slice(-TAIL); o.on?.(tail) } })
  const { stop } = child, timer = setTimeout(() => { late = true; stop() }, o.ms ?? 30 * 60_000)
  o.signal.addEventListener("abort", stop, { once: true })
  const exit = await child.exited
  clearTimeout(timer); o.signal.removeEventListener("abort", stop)
  if (o.signal.aborted) throw new No("It was stopped.")
  return { code: exit.code, ms: performance.now() - at, tail: `${tail}${exit.error ? `\n${exit.error}` : ""}${late ? "\nIt took too long and was ended." : ""}`.trim().slice(-TAIL) }
}
/** Runs a shell command that can change only these folders. */
export const inFence = (script: string, write: string[], o: Running, shell = ["/bin/sh", "-e"]): Promise<Ended> => follow(fenced([...shell, "-c", `exec 2>&1\n${script}`], [...write, ...CACHES]), o)

/** A repository can name programs to run. None of them runs for this plugin. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "gc.auto=0", "-c", "protocol.ext.allow=never"]
const ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", GIT_EDITOR: "true", GIT_PAGER: "cat" }
export async function git(cwd: string, args: string[], ok: number[] = [0]): Promise<string> {
  const r = await run(["git", ...SAFE, ...args], { cwd, env: ENV })
  if (!ok.includes(r.code)) throw new No(r.error.trim().split("\n").at(-1)?.replace(/^(fatal|error): /, "Git says: ") || `git ${args[0]} ended with code ${r.code}.`)
  return r.code === 0 ? r.out : ""
}
/** The top of the repository of a folder. */
export async function top(folder: unknown): Promise<string> {
  if (typeof folder !== "string" || !folder.startsWith("/")) throw new No("Give the full path of the folder.")
  const r = await run(["git", "rev-parse", "--show-toplevel"], { cwd: folder, env: ENV }).catch(() => ({ code: 1, out: "", error: "" }))
  if (r.code !== 0) throw new No(`${folder} is not in a Git repository.`)
  return r.out.trim()
}
/** Runs a program that answers in JSON. Undefined means that it did not. */
export async function json(command: string[], cwd: string, ms = 20_000): Promise<{ value?: any; error: string }> {
  const r = await run(command, { cwd, ms, env: { NO_COLOR: "1", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } }).catch((e) => ({ code: 1, out: "", error: String(e?.message ?? e) }))
  let value: any
  try { value = JSON.parse(r.out) } catch { /* it said something else */ }
  if (r.code !== 0 || value === undefined) return { error: (typeof value?.message === "string" ? value.message : r.error.trim().split("\n")[0] || r.out.trim().split("\n")[0] || `${command[0]} ended with code ${r.code}`).slice(0, 300) }
  return { value, error: "" }
}
/** Works on each item, some at the same time. */
export async function each<T>(items: readonly T[], most: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(most, items.length) }, async () => { while (next < items.length) { const i = next++; await work(items[i]!, i) } }))
}
export const time = (ms: number): string => ms < 950 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round(ms % 60_000 / 1000)} s`
export const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`
