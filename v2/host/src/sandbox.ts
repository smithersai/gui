/**
 * Runs a command that can write only where it should.
 *
 * macOS uses Seatbelt and Linux uses bubblewrap. On a computer with neither, `fence` is "none" and a
 * person is asked before each command, because a fence that is quietly absent is worse than none. A
 * cloud workspace is a machine of its own that holds nothing else, so there the machine is the fence.
 */
import { spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { which } from "./agents/child.ts"

const HOME = homedir()
/** Keys that no build, test or agent needs to read. */
export const SECRETS: readonly string[] = [".ssh", ".aws", ".gnupg", ".kube", ".config/gcloud", ".azure", ".netrc", ".password-store", "Library/Keychains"].map((p) => join(HOME, p))
/** Build tools keep what they downloaded here. A check without them would download it all again. */
export const CACHES: readonly string[] = [".cache", ".bun", ".npm", ".cargo", ".rustup", ".gradle", ".m2", ".zvm", ".pub-cache", "go", "Library/Caches", "Library/pnpm", ".local/share/pnpm", "Library/Developer"].map((p) => join(HOME, p))
const real = (path: string): string => { try { return realpathSync(path) } catch { return path } }

export type Fence = "seatbelt" | "bubblewrap" | "machine" | "none"
/** Some Linux systems install bubblewrap and then forbid what it needs, so this tries it. */
const bubbles = (): boolean => { const bwrap = which("bwrap"); return bwrap !== undefined && bwrap !== null && spawnSync(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], { stdio: "ignore", timeout: 5000 }).status === 0 }
export let fence: Fence = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? "seatbelt" : process.platform === "linux" && bubbles() ? "bubblewrap" : "none"

/** Says that this whole machine is only for Smithers. */
export const ownMachine = (): void => { if (fence === "none") fence = "machine" }

export type Limits = {
  /** Folders that the command can change. Temporary folders are always included. */
  write: readonly string[]
  /** Folders under `write` that stay as they are, such as a repository's own data. */
  keep?: readonly string[]
  network?: boolean
}

const quote = (s: string): string => `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`
export function profile({ write, keep = [], network = true }: Limits): string {
  const paths = (list: readonly string[]) => [...new Set(list.map(real))].map((p) => `(subpath ${quote(p)})`).join(" ")
  const lines = ["(version 1)", "(allow default)", "(deny file-write*)"]
  lines.push(`(allow file-write* ${paths([...write, tmpdir(), "/tmp", "/private/tmp", "/private/var/folders"])} (subpath "/dev"))`)
  if (keep.length > 0) lines.push(`(deny file-write* ${paths(keep)})`)
  lines.push(`(deny file-read* file-write* ${paths(SECRETS)})`)
  if (!network) lines.push("(deny network*)", `(allow network* (local ip "localhost:*") (remote ip "localhost:*") (remote unix-socket))`)
  return lines.join("\n")
}

export function fenced(command: readonly string[], limits: Limits): string[] {
  switch (fence) {
    case "seatbelt": return ["/usr/bin/sandbox-exec", "-p", profile(limits), ...command]
    case "bubblewrap": return [
      which("bwrap")!, "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", tmpdir(), tmpdir(), ...(tmpdir() === "/tmp" ? [] : ["--bind", "/tmp", "/tmp"]),
      ...limits.write.filter(existsSync).flatMap((p) => ["--bind", p, p]), ...(limits.keep ?? []).filter(existsSync).flatMap((p) => ["--ro-bind", p, p]),
      ...SECRETS.filter(existsSync).flatMap((p) => ["--tmpfs", p]), ...(limits.network === false ? ["--unshare-net"] : []), "--", ...command]
    case "machine": case "none": return [...command]
  }
}
