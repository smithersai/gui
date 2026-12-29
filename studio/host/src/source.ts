/**
 * Lets the person browse committed source, so a request can point at a file and a line.
 * protocol/SOURCE.md defines the two queries, their limits and their refusals.
 *
 *   const reader = openSource({ git, home: stateDir, repositories, baseOf, signal })
 *   const server = await StudioServer.start({ ...options, reader })
 *
 * What keeps it inside its scope
 * - The list of one commit holds only regular files that settings let a model read. A requested path is
 *   looked up in that list and goes nowhere else, so no spelling of a path can leave the scope.
 * - Git receives the folders and files from settings and object ids. It never receives a request's text.
 * - Only Git objects are read. The checkout, the index and local edits have no effect, and nothing is
 *   written. The bytes of a file must hash to the object id that the commit names.
 * - The base must be the commit that the ready repo row shows, both before and after the read.
 *
 * Nothing runs before the first request. Errors hold fixed text only and never a path or content.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { isSourcePath, isWithin } from "./changes.ts"
import { GitError } from "./git.ts"
import { type Page, StudioRefusal, type StudioReader } from "./server.ts"
import type { RepositorySettings } from "./settings.ts"
import type { Json } from "./wire.ts"

export const SOURCE_CAPABILITY = "repo.read"

export const SOURCE_LIMITS = {
  /** Rows in one reply of repo.files. */
  rows: 100,
  filterBytes: 160,
  pathBytes: 512,
  textBytes: 128 * 1024,
  /** Git's list of one commit, before and after the path rules. */
  listingBytes: 16 * 1024 * 1024,
  indexedFiles: 100_000,
  /** Repositories whose list stays in memory. Each has the list of one commit. */
  indexes: 4,
  /** Requests in progress for all peers together. */
  active: 8,
  /** For each Git process. A request runs at most three. */
  commandMs: 10_000
} as const

export type SourceLimits = { readonly [K in keyof typeof SOURCE_LIMITS]: number }

type Place = Pick<RepositorySettings, "files" | "folders" | "id" | "path">

export interface SourceOptions {
  /** The program that GitWorkspaces.open accepted. */
  readonly git: string
  /** An existing private folder outside every repository. Git starts there and writes nothing. */
  readonly home: string
  readonly repositories: readonly Place[]
  /** The commit in the repo row while that row is ready, otherwise null. */
  readonly baseOf: (repo: string) => string | null
  /** Ends the reading of a list, which several peers can share. */
  readonly signal: AbortSignal
  readonly limits?: Partial<SourceLimits>
}

/** In Git's order, which is the byte order of the paths. */
type Index = ReadonlyMap<string, { readonly blob: string; readonly folded: string }>

/** The same isolation as in git.ts. These commands run no hook, filter, pager or remote helper. */
const ENVIRONMENT = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_ALLOW_PROTOCOL: "none"
} as const

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
/** A regular file. Symbolic links and submodules have other modes. */
const FILE = /^100\d{3} blob ([0-9a-f]{40,64})\t(.+)$/s
/** Entries that are checked before other work of the host gets a turn. */
const BATCH = 5_000

const invalid = (): StudioRefusal => new StudioRefusal("invalid_payload")

export function openSource(options: SourceOptions): StudioReader {
  const { baseOf, git, home, repositories, signal: closing } = options
  const limits: SourceLimits = { ...SOURCE_LIMITS, ...options.limits }
  const held = new Map<string, { readonly base: string; readonly index: Promise<Index> }>()
  let active = 0

  async function run(project: string, args: readonly string[], maxBytes: number, signal: AbortSignal): Promise<Buffer> {
    const gitDir = join(project, ".git")
    // Settings hold the canonical path, so a link that replaced any part of it since then shows here.
    if ((await realpath(gitDir).catch(() => null)) !== gitDir) throw new GitError("unsafe_path", "repository directory")
    return runGit(git, [`--git-dir=${gitDir}`, `--work-tree=${home}`, ...args], home, maxBytes, limits.commandMs, signal)
  }

  async function readIndex({ files, folders, path: project }: Place, base: string): Promise<Index> {
    const index = new Map<string, { blob: string; folded: string }>()
    // Without a path Git lists the whole commit, which is right only for the folder that means everything.
    if (files.length + folders.length === 0) return index
    const scope = folders.includes("./") ? [] : [...folders, ...files]
    const listing = decode(await run(
      project, ["ls-tree", "-r", "-z", "--full-tree", base, "--", ...scope], limits.listingBytes, closing
    ))
    if (listing === null) throw new GitError("unsupported", "names that are not UTF-8")
    const named = new Set(files)
    for (const [at, entry] of listing.split("\0").entries()) {
      if (at % BATCH === BATCH - 1) await new Promise<void>((next) => setImmediate(next))
      const [, blob, path] = FILE.exec(entry) ?? []
      if (blob === undefined || path === undefined) continue
      if (!(named.has(path) || isWithin(path, folders)) || !isSourcePath(path)) continue
      if (index.size === limits.indexedFiles) throw new StudioRefusal("over_limit")
      index.set(path, { blob, folded: fold(path) })
    }
    return index
  }

  /** Peers that ask at the same time share one list. A new base replaces the list of the earlier one. */
  function indexOf(place: Place, base: string): Promise<Index> {
    const known = held.get(place.id)
    let index = known?.base === base ? known.index : undefined
    if (index === undefined) {
      const fresh = readIndex(place, base)
      fresh.catch(() => {
        if (held.get(place.id)?.index === fresh) held.delete(place.id)
      })
      index = fresh
    }
    // The end of the map is the repository that was used last, so the first one is dropped.
    held.delete(place.id)
    held.set(place.id, { base, index })
    const [oldest] = held.keys()
    if (held.size > limits.indexes && oldest !== undefined) held.delete(oldest)
    return index
  }

  async function textOf({ path: project }: Place, index: Index, path: string, signal: AbortSignal): Promise<Page> {
    const blob = index.get(path)?.blob
    if (blob === undefined) throw new StudioRefusal("not_found")
    // The size comes first, because Git loads a whole object before it prints any of it.
    const size = Number((await run(project, ["cat-file", "-s", blob], 64, signal)).toString("latin1"))
    if (size > limits.textBytes) throw new StudioRefusal("over_limit")
    const bytes = await run(project, ["cat-file", "blob", blob], limits.textBytes, signal)
    if (blobId(bytes, blob.length) !== blob) throw new GitError("git_failed", "an object does not match its id")
    const text = decode(bytes)
    if (text === null || text.includes("\0")) throw new StudioRefusal("not_found")
    return { rows: [{ table: "source", id: sha256(path), rev: 1, row: { path, text } }] }
  }

  /** Runs one read against the list of the pinned commit. */
  async function pinned(
    repo: string, base: string, use: (place: Place, index: Index) => Page | Promise<Page>
  ): Promise<Page> {
    if (!COMMIT.test(base)) throw invalid()
    const place = repositories.find(({ id }) => id === repo)
    if (place === undefined) throw new StudioRefusal("not_found")
    const requireCurrent = (): void => {
      if (baseOf(repo) !== base) throw new StudioRefusal("stale_subject")
    }
    requireCurrent()
    if (active >= limits.active) throw new StudioRefusal("over_limit")
    active += 1
    try {
      const page = await use(place, await indexOf(place, base))
      // The repository can move or become unsupported while Git reads.
      requireCurrent()
      return page
    } finally {
      active -= 1
    }
  }

  return {
    capability: SOURCE_CAPABILITY,
    read: async ({ args, limit, query }, signal) => {
      switch (query) {
        case "repo.files": {
          const { base, filter, repo } = strings(args, "base", "filter", "repo")
          if (limit > limits.rows || Buffer.byteLength(filter) > limits.filterBytes) throw invalid()
          return pinned(repo, base, (_, index) => search(index, filter, limit))
        }
        case "repo.text": {
          const { base, path, repo } = strings(args, "base", "path", "repo")
          if (limit !== 1 || path === "" || Buffer.byteLength(path) > limits.pathBytes) throw invalid()
          return pinned(repo, base, (place, index) => textOf(place, index, path, signal))
        }
        default:
          return null
      }
    }
  }
}

/** Accepts an object with exactly these fields, all of them strings. */
function strings<K extends string>(value: Json, ...names: readonly K[]): Record<K, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid()
  const exact = Object.keys(value).length === names.length && names.every((name) => typeof value[name] === "string")
  if (!exact) throw invalid()
  return value as Record<K, string>
}

function search(index: Index, filter: string, limit: number): Page {
  const wanted = fold(filter)
  const rows: Page["rows"] = []
  for (const [path, { folded }] of index) {
    if (!folded.includes(wanted)) continue
    if (rows.length === limit) return { rows, next: "more" }
    rows.push({ table: "file", id: sha256(path), rev: 1, row: { path } })
  }
  return { rows }
}

/** Runs one Git process without a shell. Its error output is dropped because it can hold paths. */
function runGit(
  program: string, args: readonly string[], home: string, maxBytes: number, timeoutMs: number, signal: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new GitError("git_failed", "cancelled"))
    const child = spawn(program, ["--no-pager", ...args], {
      cwd: home, env: { ...ENVIRONMENT, HOME: home }, stdio: ["ignore", "pipe", "ignore"]
    })
    const chunks: Buffer[] = []
    let size = 0
    let failure: Error | null = null
    const stop = (error: Error): void => {
      failure ??= error
      child.kill("SIGKILL")
    }
    const cancel = (): void => stop(new GitError("git_failed", "cancelled"))
    const timer = setTimeout(() => stop(new GitError("timed_out", "source")), timeoutMs)
    signal.addEventListener("abort", cancel, { once: true })
    const release = (): void => {
      clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
    }
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) stop(new StudioRefusal("over_limit"))
      else chunks.push(chunk)
    })
    child.on("error", () => {
      release()
      reject(new GitError("git_unavailable", "source"))
    })
    child.on("close", (code) => {
      release()
      if (failure !== null) reject(failure)
      else if (code !== 0) reject(new GitError("git_failed", "source"))
      else resolve(Buffer.concat(chunks))
    })
  })
}

/** Null when the bytes are not UTF-8. A byte order mark stays in the text. */
function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

function fold(text: string): string {
  return text.normalize("NFC").toLowerCase()
}

/** Git's own name for these bytes. The length of a known id tells which hash the repository uses. */
function blobId(bytes: Uint8Array, length: number): string {
  return createHash(length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}
