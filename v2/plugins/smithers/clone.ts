/**
 * Copies whole folders without copying what is in them.
 *
 * APFS clones a folder in one system call, so a dependency folder with 20,000 files takes about a second
 * and no disk until something in it changes. `cp -c` makes one call for each file and is many times slower.
 * The call holds its thread until it ends, so it runs in a program of its own: this file, started by `clone`.
 * Linux has no such call for folders, so `cp` shares each file there.
 *
 * A disk that cannot share gets a real copy when there is room, and the result says so.
 */
import { dlopen, FFIType, read } from "bun:ffi"
import { lstatSync, rmSync, statfsSync } from "node:fs"
import { dirname } from "node:path"
import { run } from "./programs.ts"

export type Copy = { from: string; to: string; how: "clone" | "copy" | "none"; why?: string }
const NOFOLLOW = 1, NO_ROOM = "There is not enough room for a copy on this disk."

/** Copies each folder to a place that does not exist yet. */
export async function clone(pairs: readonly (readonly [from: string, to: string])[]): Promise<Copy[]> {
  if (pairs.length === 0) return []
  const r = await run([process.execPath, import.meta.path], { cwd: "/", env: { BUN_BE_BUN: "1" }, input: JSON.stringify(pairs) })
  try { return JSON.parse(r.out) as Copy[] } catch { throw new Error(r.error.trim().split("\n").at(-1) || "the copy did not finish") }
}

function apple(): (from: string, to: string) => number {
  const { symbols: c } = dlopen("/usr/lib/libSystem.B.dylib", { clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 }, __error: { args: [], returns: FFIType.ptr } })
  const path = (s: string) => Buffer.from(`${s}\0`)
  return (from, to) => c.clonefile(path(from), path(to), NOFOLLOW) === 0 ? 0 : read.i32(c.__error()!, 0)
}
async function one(from: string, to: string, share: ((from: string, to: string) => number) | undefined): Promise<Copy> {
  // What is there belongs to somebody. From here on, everything at `to` is ours.
  if (lstatSync(to, { throwIfNoEntry: false })) return { from, to, how: "none", why: `There is something at ${to} already.` }
  if (!lstatSync(from, { throwIfNoEntry: false })) return { from, to, how: "none", why: `There is nothing at ${from}.` }
  let why = "This disk cannot share files between folders"
  if (share) {
    const code = share(from, to)
    if (code === 0) return { from, to, how: "clone" }
    if (code === 18) why = "The two folders are on different disks"
    else if (code !== 45) why = `The disk refused to share the files (error ${code})`
  } else if ((await run(["cp", "-a", "--reflink=always", from, to], { cwd: "/" })).code === 0) return { from, to, how: "clone" }
  rmSync(to, { recursive: true, force: true })
  const need = Number((await run(["du", "-sk", from], { cwd: "/" })).out.split("\t")[0]) * 1024, disk = statfsSync(dirname(to))
  if (!(need * 1.1 + 200e6 < disk.bavail * disk.bsize)) return { from, to, how: "none", why: NO_ROOM }
  const made = await run(["cp", process.platform === "darwin" ? "-Rp" : "-a", from, to], { cwd: "/" })
  if (made.code === 0) return { from, to, how: "copy", why: `${why}, so ${Math.ceil(need / 1e6)} MB were copied.` }
  rmSync(to, { recursive: true, force: true })
  return { from, to, how: "none", why: made.error.trim().split("\n")[0] ?? "The copy failed." }
}

if (import.meta.main) {
  const pairs = JSON.parse(await Bun.stdin.text()) as [string, string][], share = process.platform === "darwin" ? apple() : undefined, out: Copy[] = []
  for (const [from, to] of pairs) out.push(await one(from, to, share))
  console.log(JSON.stringify(out))
}
