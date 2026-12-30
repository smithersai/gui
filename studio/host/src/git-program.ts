/**
 * Finds the real program behind the system's Git, so that later calls skip Apple's launcher.
 *
 *   const program = await findGit()   // "/Library/Developer/CommandLineTools/usr/bin/git"
 *
 * On a Mac it asks in this order and starts the next program only when the one before gave no safe answer.
 * 1. `xcode-select` reads which developer tools are selected. It needs no cache, so a first start, CI and a
 *    sandbox are as fast as any other. Only Apple's usual places count, and only root may change them.
 * 2. `xcrun` knows every other setup. Without a usable cache it takes seconds.
 * 3. `/usr/bin/git`, the launcher itself.
 *
 * A person who names tools in the environment gets the answer of `xcrun`, which follows that choice.
 */
import { execFile } from "node:child_process"
import { constants, lstatSync, realpathSync } from "node:fs"
import { dirname } from "node:path"

/** On a Mac this is Apple's launcher. It finds the real program again on every call. */
export const GIT = "/usr/bin/git"

/** Each of these can make `xcrun` choose other tools than the selected ones. */
const CHOICES = ["DEVELOPER_DIR", "SDKROOT", "TOOLCHAINS"] as const
/** The whole answer of `xcode-select`. People keep several versions of Xcode under names of their own. */
const SELECTED = /^(\/Applications\/Xcode[\w .-]*\.app\/Contents\/Developer|\/Library\/Developer\/CommandLineTools)\n?$/
/** The group of administrators on every Mac. */
const ADMIN = 80

export interface RunOptions {
  readonly timeout: number
  readonly maxBuffer?: number
  readonly killSignal?: "SIGKILL"
  /** Replaces the environment of this process. */
  readonly env?: Readonly<Record<string, string>>
}

export interface FileInfo {
  readonly mode: number
  readonly uid: number
  readonly gid: number
}

/** What the search needs from the computer. Tests replace it and the product never does. */
export interface GitHost {
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
  /** Resolves with the output of a program that ended well, and rejects in every other case. */
  readonly run: (program: string, args: readonly string[], options: RunOptions) => Promise<string>
  readonly realpath: (path: string) => string
  /** Describes a link itself and never its target. */
  readonly lstat: (path: string) => FileInfo
}

export const SYSTEM: GitHost = {
  platform: process.platform,
  env: process.env,
  run: (program, args, options) => new Promise((resolve, reject) => {
    execFile(program, [...args], { ...options, encoding: "utf8" }, (error, out) => (error === null ? resolve(out) : reject(error)))
  }),
  realpath: (path) => realpathSync(path),
  lstat: (path) => lstatSync(path)
}

/** True for a regular program that only root can change. */
const isSafeProgram = ({ mode, uid }: FileInfo): boolean =>
  (mode & constants.S_IFMT) === constants.S_IFREG && uid === 0 && (mode & 0o022) === 0 && (mode & 0o111) !== 0

/**
 * True for a real folder in which only root can replace an entry. macOS also lets administrators write in
 * `/Applications`. What one of them puts there belongs to that person, so the next folder is then refused.
 */
function isSafeFolder(path: string, { gid, mode, uid }: FileInfo): boolean {
  const others = path === "/Applications" && gid === ADMIN ? 0o002 : 0o022
  return (mode & constants.S_IFMT) === constants.S_IFDIR && uid === 0 && (mode & others) === 0
}

async function selectedGit({ env, lstat, run }: GitHost): Promise<string | null> {
  if (CHOICES.some((name) => env[name] !== undefined)) return null
  const answer = await run("/usr/bin/xcode-select", ["--print-path"], {
    env: {}, timeout: 1_000, maxBuffer: 4_096, killSignal: "SIGKILL"
  })
  const developer = SELECTED.exec(answer)?.[1]
  if (developer === undefined) return null
  const program = `${developer}/usr/bin/git`
  // No part of the path may be a link, so this is also the real path.
  for (let at = program; at !== "/";) {
    at = dirname(at)
    if (!isSafeFolder(at, lstat(at))) return null
  }
  return isSafeProgram(lstat(program)) ? program : null
}

async function launchedGit({ lstat, realpath, run }: GitHost): Promise<string | null> {
  const program = realpath((await run("/usr/bin/xcrun", ["--find", "git"], { timeout: 10_000 })).trim())
  return isSafeProgram(lstat(program)) ? program : null
}

/** The program that runs Git here. It never rejects, and `GitWorkspaces.open` still checks the version. */
export async function findGit(host: GitHost = SYSTEM): Promise<string> {
  if (host.platform !== "darwin") return GIT
  for (const find of [selectedGit, launchedGit]) {
    const program = await find(host).catch(() => null)
    if (program !== null) return program
  }
  return GIT
}
