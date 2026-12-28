/**
 * Starts programs, ends them with all that they started, and keeps a command inside its folders.
 *
 * The plugin ships as a folder of its own, so it cannot use the files of the host. The fence is therefore
 * here a second time. A test compares it with the fence of the host, so the two cannot drift apart.
 */
import { existsSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

/** The host gives this plugin a full PATH. Programs start from it, so they are looked for in it and nowhere else. */
export const which = (name: string): string | null => Bun.which(name, { PATH: process.env.PATH ?? "" })
/** This variable makes a packed host act as Bun. It is for this plugin and not for what it starts. */
const { BUN_BE_BUN: _, ...env } = process.env as Record<string, string>

export type Started = { exited: Promise<{ code: number; error: string }>; stop(): void }
export type Setup = { cwd: string; env?: Record<string, string>; input?: string }
/** Each program leads a group of its own, so a stop also reaches what it started. */
export function start(command: string[], o: Setup & { out: (bytes: Uint8Array) => void }): Started {
  const p = Bun.spawn(command, { cwd: o.cwd, env: { ...env, ...o.env }, stdin: o.input === undefined ? "ignore" : Buffer.from(o.input), stdout: "pipe", stderr: "pipe", detached: true })
  const kill = (signal: NodeJS.Signals) => { try { process.kill(-p.pid, signal) } catch { /* nothing of it is left */ } }
  let error = "", over = false
  const decoder = new TextDecoder(), reading = Promise.all([
    (async () => { for await (const b of p.stdout) o.out(b) })(),
    (async () => { for await (const b of p.stderr) error = (error + decoder.decode(b, { stream: true })).slice(-8192) })()
  ]).catch(() => {})
  return {
    exited: p.exited.then(async (code) => {
      over = true; kill("SIGTERM")
      // Something that it started can hold the pipe open. Its output is not worth a wait.
      await Promise.race([reading, Bun.sleep(500)])
      return { code: p.signalCode === null ? code : -1, error: error.trim() }
    }),
    stop() { if (over) return; kill("SIGTERM"); setTimeout(() => { if (!over) kill("SIGKILL") }, 1000).unref() }
  }
}
/** Runs a program to its end and gives all that it printed. */
export async function run(command: string[], o: Setup & { ms?: number }): Promise<{ code: number; out: string; error: string }> {
  const parts: Uint8Array[] = [], p = start(command, { ...o, out: (b) => { parts.push(b) } }), timer = o.ms === undefined ? undefined : setTimeout(p.stop, o.ms)
  const { code, error } = await p.exited
  clearTimeout(timer)
  return { code, out: Buffer.concat(parts).toString(), error }
}

// --- The fence

export type Fence = "seatbelt" | "bubblewrap" | "none"
export const fence: Fence = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? "seatbelt" : process.platform === "linux" && which("bwrap") ? "bubblewrap" : "none"
/** Keys that no build and no test needs to read. */
const SECRETS = [".ssh", ".aws", ".gnupg", ".kube", ".config/gcloud", ".azure", ".netrc", ".password-store", "Library/Keychains"].map((p) => join(homedir(), p))
const real = (path: string): string => { try { return realpathSync(path) } catch { return path } }
const paths = (list: readonly string[]): string => [...new Set(list.map(real))].map((p) => `(subpath "${p.replace(/[\\"]/g, (c) => `\\${c}`)}")`).join(" ")

/** The command that runs this command so that it changes only these folders and temporary ones. */
export function fenced(command: readonly string[], write: readonly string[]): string[] {
  switch (fence) {
    case "seatbelt": return ["/usr/bin/sandbox-exec", "-p", ["(version 1)", "(allow default)", "(deny file-write*)", `(allow file-write* ${paths([...write, tmpdir(), "/tmp", "/private/tmp", "/private/var/folders"])} (subpath "/dev"))`, `(deny file-read* file-write* ${paths(SECRETS)})`].join("\n"), ...command]
    case "bubblewrap": return [which("bwrap")!, "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", tmpdir(), tmpdir(), ...(tmpdir() === "/tmp" ? [] : ["--bind", "/tmp", "/tmp"]), ...write.filter(existsSync).flatMap((p) => ["--bind", p, p]), ...SECRETS.filter(existsSync).flatMap((p) => ["--tmpfs", p]), "--", ...command]
    case "none": return [...command]
  }
}
