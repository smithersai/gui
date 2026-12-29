/**
 * Reads the personal apps that someone put into the `apps` folder of this host. An app is one Smithers
 * plugin manifest that holds nothing but views made of plain blocks. protocol/APPS.md defines the query,
 * the blocks and every code below.
 *
 *   const apps = await openApps(join(home, "apps"), monitor.fault)   // once, before the server starts
 *   const page = await apps?.read({ query: APPS_QUERY, args: {}, limit: 1 }, signal)   // reads the folder again
 *
 * What it never does
 * - Run code, follow a link, open an address or read a second file. A manifest that asks for any of it is
 *   refused as a whole, because showing the rest would hide what it wanted.
 * - Stop the host. A missing folder is normal, and every other problem is one fixed code for the log.
 *   A code never carries text from the file.
 * - Answer from memory. Every question repeats every check, so a view ends with its file. Nothing watches
 *   the folder in between.
 *
 * The manifest parser of the core is loaded only when there is a file for it. Give the reader only to
 * StudioServer, whose peers are all the authenticated person.
 */
import type * as Manifest from "@smthrs/plugin/Manifest"
import * as Effect from "effect/Effect"
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs"
import { join } from "node:path"
import { StudioRefusal, type StudioReader } from "./server.ts"
import type { Row } from "./wire.ts"

export const APPS_CAPABILITY = "studio.apps"
export const APPS_QUERY = "studio.views"
export const APP_LIMITS = {
  /** Everything in the folder counts, so a wrong folder is noticed before any file is opened. */
  entries: 64,
  files: 8,
  fileBytes: 65_536,
  views: 8,
  blocks: 8,
  titleBytes: 64,
  textBytes: 384
} as const

/** Blocks without content of their own. The client fills the first four from the task and links the rest. */
const LIVE_KINDS = ["request", "branch", "runs", "proofs", "changes", "activity", "evidence"] as const
export type AppBlock = { readonly kind: "text"; readonly text: string } | { readonly kind: typeof LIVE_KINDS[number] }
export type AppView = { readonly id: string; readonly title: string; readonly blocks: AppBlock[] }

export type AppProblem =
  // About the folder
  | "folder_unsafe" | "folder_unreadable" | "too_many_entries" | "loader_failed"
  // About one file
  | "name_invalid" | "not_regular" | "not_yours" | "not_private" | "linked" | "too_large" | "unreadable" | "not_text"
  // About one manifest
  | "manifest_invalid" | "id_reserved" | "id_conflict" | "api_unsupported" | "unsupported_field" | "capability_requested"
  | "code_refused" | "view_invalid" | "block_invalid" | "text_invalid" | "over_limit"

/** The only range that is accepted, so the host never has to interpret one. */
const API = "^1.0.0"
const MANIFEST_FIELDS = ["apiVersion", "id", "version", "title", "description", "requires", "capabilities", "contributes"]
const VIEW_FIELDS = ["id", "title", "scope", "path", "sizes", "minimum", "render"]
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.json$/
const VIEW_ID = /^[a-z][a-z0-9-]{1,39}\/[a-z][a-z0-9-]{0,39}$/
/** Control characters, line separators and marks that change the direction of the text around them. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/

class Refused extends Error {
  readonly code: AppProblem
  constructor(code: AppProblem) {
    super(code)
    this.code = code
  }
}

type OnProblem = (where: string, code: AppProblem) => void

/**
 * Returns the reader, or null when there is no app to show now. It never rejects, and `onProblem` must not
 * throw. A problem is reported when it appears and not again until a look at the folder no longer meets it.
 */
export async function openApps(folder: string, onProblem: OnProblem): Promise<StudioReader | null> {
  let known = new Set<string>()
  const look = async (): Promise<AppView[]> => {
    const met = new Set<string>()
    const views = await viewsIn(folder, (where, code) => {
      const problem = `${where} ${code}`
      met.add(problem)
      if (!known.has(problem)) onProblem(where, code)
    })
    known = met
    return views
  }
  return (await look()).length === 0 ? null : readerOf(look)
}

/** Every view that the folder holds now. It never rejects. */
async function viewsIn(folder: string, onProblem: OnProblem): Promise<AppView[]> {
  let names: string[]
  try {
    names = listFiles(folder)
  } catch (error) {
    onProblem("apps", error instanceof Refused ? error.code : "folder_unreadable")
    return []
  }
  if (names.length === 0) return []
  let core: typeof Manifest
  try {
    core = await import("@smthrs/plugin/Manifest")
  } catch {
    onProblem("apps", "loader_failed")
    return []
  }

  const found: Array<{ where: string; id: string; views: AppView[] }> = []
  for (const [index, name] of names.entries()) {
    // The host serves its other work between two files.
    if (index > 0) await new Promise<void>((next) => setImmediate(next))
    const named = FILE_NAME.test(name)
    // Only a plain name can enter the log.
    const where = named ? `apps/${name.slice(0, -".json".length)}` : "apps"
    try {
      if (!named) throw new Refused("name_invalid")
      if (index >= APP_LIMITS.files) throw new Refused("over_limit")
      // The parser's own detail can name a field of the file, so it is dropped.
      const manifest = await Effect.runPromise(Effect.match(core.parse(readPrivate(join(folder, name))), {
        onFailure: () => null,
        onSuccess: (parsed) => parsed
      }))
      if (manifest === null) throw new Refused("manifest_invalid")
      found.push({ where, id: manifest.id, views: viewsOf(manifest, core.RESERVED) })
    } catch (error) {
      onProblem(where, error instanceof Refused ? error.code : "unreadable")
    }
  }

  const views: AppView[] = []
  for (const { id, views: own, where } of found) {
    // As in the core, two personal plugins with one id both lose it. The order of the files decides nothing.
    if (found.filter((other) => other.id === id).length > 1) onProblem(where, "id_conflict")
    else if (views.length + own.length > APP_LIMITS.views) onProblem(where, "over_limit")
    else views.push(...own)
  }
  return views
}

function readerOf(look: () => Promise<AppView[]>): StudioReader {
  let running: Promise<unknown> = Promise.resolve()
  let next: Promise<AppView[]> | null = null
  // One look runs at a time. Questions that arrive meanwhile share the one after it, because the running
  // look may already have passed a file that changed since.
  const fresh = (): Promise<AppView[]> => {
    next ??= running.then(() => {
      next = null
      const views = look()
      running = views
      return views
    })
    return next
  }
  return {
    capability: APPS_CAPABILITY,
    read: async ({ args, limit, query }, signal) => {
      if (query !== APPS_QUERY) return null
      const isEmpty = typeof args === "object" && args !== null && !Array.isArray(args) && Object.keys(args).length === 0
      if (!isEmpty || limit !== 1) throw new StudioRefusal("invalid_payload")
      signal.throwIfAborted()
      const views = await fresh()
      signal.throwIfAborted()
      if (views.length === 0) throw new StudioRefusal("not_found")
      // Both clients accept no other revision than 1, also after a change.
      const row: Row = { table: "views", id: "local", rev: 1, row: { views } }
      return { rows: [row] }
    }
  }
}

/** The app files in the order of their names, which does not depend on the file system. */
function listFiles(folder: string): string[] {
  const info = lstatSync(folder, { throwIfNoEntry: false })
  if (info === undefined) return []
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Refused("folder_unsafe")
  const names = readdirSync(folder)
  if (names.length > APP_LIMITS.entries) throw new Refused("too_many_entries")
  return names.filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort()
}

/** Reads a regular file that only this user can open. It never waits for a pipe and never follows a link. */
function readPrivate(path: string): string {
  if (!lstatSync(path).isFile()) throw new Refused("not_regular")
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let bytes: Buffer
  try {
    // The name can point at something else by now, so only the open file counts.
    const info = fstatSync(file)
    if (!info.isFile()) throw new Refused("not_regular")
    if (info.uid !== process.getuid?.()) throw new Refused("not_yours")
    if ((info.mode & 0o077) !== 0) throw new Refused("not_private")
    // A second name could sit in a project, where an agent may write.
    if (info.nlink !== 1) throw new Refused("linked")
    if (info.size > APP_LIMITS.fileBytes) throw new Refused("too_large")
    // One byte more than expected shows that the file grew.
    bytes = Buffer.alloc(info.size + 1)
    let held = 0
    while (held < bytes.length) {
      const got = readSync(file, bytes, held, bytes.length - held, null)
      if (got === 0) break
      held += got
    }
    if (held !== info.size) throw new Refused("unreadable")
    bytes = bytes.subarray(0, held)
  } finally {
    closeSync(file)
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Refused("not_text")
  }
}

/** Accepts only listed fields, so a field that a later core adds is refused until someone decides about it. */
const hasOnly = (value: object, fields: readonly string[]): boolean =>
  Object.entries(value).every(([name, item]) => item === undefined || fields.includes(name))

function viewsOf(manifest: Manifest.Manifest, reserved: readonly string[]): AppView[] {
  const { capabilities, id, requires } = manifest
  const contributes = manifest.contributes ?? {}
  if (reserved.includes(id)) throw new Refused("id_reserved")
  if (!hasOnly(manifest, MANIFEST_FIELDS) || !hasOnly(requires, ["api"]) || !hasOnly(contributes, ["views"])) {
    throw new Refused("unsupported_field")
  }
  if (capabilities.length > 0) throw new Refused("capability_requested")
  if (requires.api !== API) throw new Refused("api_unsupported")
  const views = contributes.views ?? []
  // The core refuses a repeated id or path as well.
  const isDistinct = [views.map((view) => view.id), views.map((view) => view.path)]
    .every((values) => new Set(values).size === views.length)
  if (views.length === 0 || !isDistinct) throw new Refused("view_invalid")
  return views.map((view) => viewOf(view, id))
}

function viewOf(view: Manifest.View, plugin: string): AppView {
  if (!hasOnly(view, VIEW_FIELDS)) throw new Refused("unsupported_field")
  const { id, render, scope, sizes, title } = view
  const isFull = sizes.length === 1 && sizes[0] === "full"
  if (!VIEW_ID.test(id) || !id.startsWith(`${plugin}/`) || scope !== "app" || !isFull) throw new Refused("view_invalid")
  if (!isText(title, APP_LIMITS.titleBytes)) throw new Refused("text_invalid")
  if (render.kind !== "blocks") throw new Refused("code_refused")
  const { blocks } = render
  if (blocks.length === 0 || blocks.length > APP_LIMITS.blocks) throw new Refused("block_invalid")
  return { id, title, blocks: blocks.map((block) => blockOf(block)) }
}

function blockOf(value: unknown): AppBlock {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused("block_invalid")
  const { kind, text, ...others }: { kind?: unknown; text?: unknown } = value
  if (Object.keys(others).length > 0) throw new Refused("block_invalid")
  if (kind === "text" && text !== undefined) {
    if (!isText(text, APP_LIMITS.textBytes)) throw new Refused("text_invalid")
    return { kind, text }
  }
  const live = LIVE_KINDS.find((known) => known === kind)
  if (live === undefined || text !== undefined) throw new Refused("block_invalid")
  return { kind: live }
}

/** Text that a client can draw as it is. Both clients apply the same rules again. */
const isText = (value: unknown, maxBytes: number): value is string =>
  typeof value === "string" && !/^ *$/.test(value) && !HIDDEN.test(value) && value.isWellFormed() &&
  Buffer.byteLength(value) <= maxBytes
