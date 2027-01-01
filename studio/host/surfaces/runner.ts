/**
 * The runner of Surface flows.
 *
 * The native app starts it as `main.ts surfaces --home PATH` with a scrubbed environment and speaks
 * JSON lines on standard input and output. The host wire never carries a flow, so the paired
 * browser sees nothing of it.
 *
 *   app → runner   {"t":"call", session?, execution, instance, surface, hash, flow, base, seq, input, task, workspace, asked?}
 *                  {"t":"answer", execution, step, approved, exit?, log?, reason?}
 *   runner → app   {"t":"ready"}
 *                  {"t":"ask", execution, step, title, command}
 *                  {"t":"done", execution, ok, patch, reason?}
 *                  {"t":"refused", execution, code, detail}
 *
 * What runs
 * - A flow is a typed declaration in `flows/<id>.json` of an installed bundle. This trusted program
 *   interprets it. No file of a bundle is ever imported, evaluated or executed, and an installed
 *   bundle that holds any other kind of file is refused as a whole.
 * - Each step needs a grant that the person approved for the bundle's exact hash in
 *   `app/surfaces/lock.json`. The steps get a capability object that holds only granted services,
 *   so an ungranted service does not exist for them.
 * - `terminal.run` asks the app, which shows the literal command to the person. Only a click on
 *   Run starts it, in a native terminal tab. Only the exit code and a short label come back.
 * - `files.read` reads one literal path inside the repository checkout. `task.read` returns the
 *   summary that the app sent, which it sends only with that grant. There is no network or model.
 *
 * Idempotence
 * - Each call is one Smithers execution whose id is sha256("<instance>\n<base>\n<seq>"). The
 *   runner recomputes it and refuses a call that does not match.
 * - The engine stores the outcome under that id with the digest of the call that produced it, so
 *   a repeated call after a crash replays the stored patch instead of asking or running again. A
 *   different call with the same id is refused, never answered with another call's patch.
 * - `session` names one run of the app and is part of that digest. When the app lost its state and
 *   counts an id again, the call is refused instead of answered with the end of an older flow.
 * - The engine stores ids, a digest and the outcome, which is the patch that the app keeps in its
 *   own private state anyway. Prompts, credentials and file text of other steps never reach it.
 *
 * Restarts
 * - While the app runs, it starts a runner that stopped again and resends every open call. The
 *   engine resumes that execution from its first step, so files are read and questions asked
 *   again, and the app sends an answer that it kept instead of asking the person twice.
 * - Before each question the runner records a digest of what the earlier steps returned, never
 *   their text. When a resumed execution reads something else before that question, the step
 *   fails, so a kept answer is never paired with other file contents. A record that is empty,
 *   damaged or out of step with the flow's questions fails the step too.
 * - A resent call names in `asked` the questions that reached the app. One of them without its
 *   record means that the record was deleted, which fails the step as well. `asked` only makes a
 *   call more careful, so it is no part of the digest.
 *
 * Closing
 * - When the app closes the input, no question is answered any more. Each action that waits for
 *   one ends with the runtime and stores nothing. Only a flow that really ended stores its end.
 * - A flow lasts one session of the app. The app forgets its open calls and answers when it
 *   quits and never sends them again. The engine starts such an execution again in the next
 *   runner, where it does nothing but wait for its call. After ten minutes without one it ends as
 *   failed. The app resends its open calls at once, so none of them ever waits that long.
 * - A flow that takes longer than an hour ends as failed. Its open question is taken back, and an
 *   answer that comes later starts no further step.
 * - Ends are kept for a week, far longer than any call is repeated, and then removed.
 *
 * Budgets
 * - Building a patch pays before it copies or keeps: fuel as Studio's expressions spend it, and the
 *   UTF-8 bytes that the patch keeps, never more than its JSON takes. Joined text pays for what it
 *   became, so no template repeats or expands a read into a large string or JSON.
 * - Only a command that ended by itself has an exit code. `allowFailure` accepts an ordinary
 *   non-zero exit, never a missing or negative one.
 *
 * Memory
 * - The runner stays open as long as the app, so its peak counts. turns.ts lets one flow at a time
 *   read and build, and a long call is not even parsed while another flow does. `fits`, `measure`, `fill`
 *   and `fillPath` visit every value of a call, so they make no list and no closure per value.
 * - A flow that waits for a person keeps its call, its declaration and what it read as text, and all
 *   such flows together at most 8 MiB of it. The question that would pass this is not asked, and its
 *   flow fails.
 * - The engine is imported from the packages that hold it. `@smthrs/flows` would also load telemetry,
 *   sync and time travel, which no flow uses.
 *
 * A slow engine
 * - What a flow does in its turn never waits, except for the engine: before it starts the action and
 *   while it stores the end. So a flow that keeps its turn for ten seconds waits for the engine, and no
 *   other flow may read meanwhile. If its action has not begun, no step of it runs any more and it ends
 *   as failed as soon as the engine goes on. An end that is already built is stored and counts.
 * - The engine is not asked to cancel it. That is one more write to the store that does not answer, and
 *   it would wait behind the write that hangs.
 * - If the flow still has its turn five seconds later, its call is refused, and then this process ends
 *   with an error. Nothing else frees what the engine holds. The app starts another runner and sends the
 *   open calls again, as after a crash. The refused call is not among them, so it cannot do this twice.
 */
import * as Retention from "@smthrs/engine-store/Retention"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { BunRuntime } from "@smthrs/platform-bun"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { createHash } from "node:crypto"
import {
  lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, type Stats, writeFileSync
} from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { type Line, linesOf } from "./lines.ts"
import { spellingOf } from "./spelling.ts"
import { openTurns, type Turn } from "./turns.ts"

const ENGINE_HOST = "studio-surfaces"
const MAX_LINE = 1024 * 1024
/**
 * A longer line is parsed only once every flow before it has read and built. So is a shorter one when the
 * parsed calls that wait for their first turn would become longer than this together.
 */
const LONG_LINE = 64 * 1024
/** What one flow leaves behind whatever its size, counted as bytes that it read. */
const FLOW_BYTES = 32 * 1024
/**
 * How much all flows that wait for a person keep together, in bytes of text. Seven of the largest calls fit,
 * or about 250 small ones.
 */
const MAX_KEPT = 8 * 1024 * 1024
const MAX_RESULT = 256 * 1024
const MAX_FILE = 64 * 1024
const MAX_BUNDLE = 1024 * 1024
const MAX_LOCK = 256 * 1024
const MAX_ERROR = 300
/** Fuel for one patch, the same as for one binding in Studio's expressions. */
const FUEL = 50_000
/** The longest text that `$concat` or a filled path builds, as in Studio's expressions. */
const MAX_TEXT = 64 * 1024
/** A record of what an execution had read when it asked. Eight steps fit in far less. */
const MAX_ASKED = 4096
/** A record this old belongs to a flow that ended with an earlier session of the app. */
const ASKED_MS = 7 * 24 * 60 * 60_000
const FLOW_MS = 60 * 60_000
/** How long an execution waits for its call. Only one of an earlier session of the app waits at all. */
const ABANDONED_MS = 10 * 60_000
/** How long the engine keeps the end of a flow. */
const ENDS_MS = 7 * 24 * 60 * 60_000
/** Old ends are removed this long after a start, so they never delay the first flow. */
const TIDY_MS = 10_000
/** The most steps of one flow. */
const MAX_STEPS = 8
/** How long closing waits for the runtime to end its actions. The app kills the runner after a second anyway. */
const CLOSE_MS = 3_000
const ID = /^[a-z][a-z0-9-]{0,39}$/
const DIGEST = /^[0-9a-f]{64}$/
/** 32 hexadecimal digits that the app draws once for each of its runs. */
const SESSION = /^[0-9a-f]{32}$/
/** `{input.x}` or `{steps.id.field}` in the path of a patch. Plain ASCII, and no brace but the outer two. */
const PLACEHOLDER = /\{(?:input|steps)\.[A-Za-z0-9_.-]+\}/g
/** A leading dash would read as an option of the shell's `exec`, not as a program. */
const PROGRAM = /^[A-Za-z0-9._+][A-Za-z0-9._+-]{0,63}$/
/** The only files that a bundle can hold, as Studio's bundle reader accepts them. */
const BUNDLE_FILE = /^(?:surface\.json|README\.md|(?:views|flows)\/[a-z][a-z0-9-]{0,39}\.json)$/
const GRANTS = ["task.read", "files.read", "terminal.run"] as const
type GrantName = (typeof GRANTS)[number]

/** C0 and C1 controls and DEL, the same set as Rust's `char::is_control`. */
const control = (code: number): boolean => code <= 0x1f || (code >= 0x7f && code <= 0x9f)
/**
 * Marks that reorder text or break a line: the Arabic letter mark, both direction marks, the line and
 * paragraph separators, the embeddings and overrides, and the isolates. Numbers keep this source plain ASCII.
 */
const mark = (code: number): boolean =>
  code === 0x61c || code === 0x200e || code === 0x200f || (code >= 0x2028 && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069)
const holds = (text: string, test: (code: number) => boolean): boolean => {
  for (const char of text) if (test(char.codePointAt(0) ?? 0)) return true
  return false
}
/** Anything that a person cannot read literally: the same rule as Studio's `ir::hidden`. */
const hidden = (code: number): boolean => control(code) || mark(code)
/**
 * Inclusive ranges of what draws nothing or looks like an ordinary space: soft hyphens, fillers, joiners,
 * selectors, tags, a byte order mark and every space but U+0020. The same set as Studio's `ir::unseen`.
 */
const UNSEEN: ReadonlyArray<readonly [number, number]> = [
  [0xa0, 0xa0], [0xad, 0xad], [0x34f, 0x34f], [0x115f, 0x1160], [0x1680, 0x1680], [0x17b4, 0x17b5], [0x180b, 0x180f],
  [0x2000, 0x200d], [0x202f, 0x202f], [0x205f, 0x206f], [0x2800, 0x2800], [0x3000, 0x3000], [0x3164, 0x3164],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff]
]
const unseen = (code: number): boolean => code >= 0xa0 && UNSEEN.some(([from, to]) => code >= from && code <= to)

// These definitions are pinned. A change to a name, payload or body needs a new version beside the
// old one, which stays registered until its executions have ended.
const payload = { execution: Schema.String, digest: Schema.String }
const RunSurfaceFlowV1 = Action.make("studio/RunSurfaceFlowV1", { payload, success: Schema.String })
const SurfaceFlowV1 = Flow.make("studio/SurfaceFlowV1", {
  payload,
  success: Schema.String,
  body: (input) => RunSurfaceFlowV1.call(input)
})

export interface Call {
  readonly t: "call"
  readonly session?: string
  readonly execution: string
  readonly instance: string
  readonly surface: string
  readonly hash: string
  readonly flow: string
  readonly base: number
  readonly seq: number
  readonly input: unknown
  readonly task: unknown
  readonly workspace: string | null
}

export interface AnswerMessage {
  readonly t: "answer"
  readonly execution: string
  readonly step: string
  readonly approved: boolean
  readonly exit?: number
  readonly log?: string
  readonly reason?: string
}

export type Out =
  | { readonly t: "ready" }
  | { readonly t: "ask"; readonly execution: string; readonly step: string; readonly title: string; readonly command: readonly string[] }
  | { readonly t: "done"; readonly execution: string; readonly ok: boolean; readonly patch: readonly unknown[]; readonly reason?: string }
  | { readonly t: "refused"; readonly execution: string; readonly code: RefusalCode; readonly detail: string }

export type RefusalCode =
  | "invalid_call" | "not_installed" | "bundle_damaged" | "invalid_flow" | "not_granted" | "invalid_input"
  | "engine_failed"

type Step =
  | { readonly id: string; readonly title: string; readonly run: "terminal.run"; readonly command: readonly string[]; readonly allowFailure: boolean }
  | { readonly id: string; readonly title: string; readonly run: "files.read"; readonly path: string }
  | { readonly id: string; readonly title: string; readonly run: "task.read" }

interface Operation {
  readonly op: "add" | "remove" | "replace" | "move" | "copy" | "test"
  readonly path: string
  readonly from?: string
  readonly value?: unknown
  readonly hasValue: boolean
}

export interface FlowSpec {
  readonly id: string
  readonly title: string
  readonly input: unknown
  readonly steps: readonly Step[]
  readonly success: readonly Operation[]
  readonly failure: readonly Operation[]
}

/** Said when a call reuses the execution id of another call. */
const CONFLICT = "Another call used this execution."
/** Said when a patch would pass the largest result. */
const LARGE = "The result is larger than 256 KiB."
const LONG_TEXT = "Joined text is longer than 64 KiB."
const LONG_PATH = "A filled path is longer than 64 KiB."
/**
 * Said with every end that can come after a command. An answer can be lost with its runner, and a command can
 * outlast its flow. So this runner never says whether a command ran, only where the person can see it.
 */
const CHECK = "If you approved a command, it may have run or may still be running. Check its terminal tab and its effects before you try again."
/**
 * Said when a flow ends without a patch for a reason that says nothing about its commands. `UNAPPLIED` in
 * crates/ui/src/surface/runtime.rs has the same words, and a test compares the two.
 */
export const UNAPPLIED = `This flow did not change the layout. ${CHECK}`
/** Said when a resumed execution read something else than before its question. Its failure patch still applies. */
const CHANGED = `A file that this flow read changed while the flow was interrupted. ${CHECK}`
/** Said when the record of what an execution had read cannot be its own. Its failure patch still applies. */
const UNSURE = `Studio cannot tell what this flow read before it stopped, so it did not go on. ${CHECK}`
const LATE = `The flow took longer than an hour, so it ended. ${UNAPPLIED}`
/** The end of an execution whose app is gone. Nobody reads it. */
const ABANDONED = "The flow ended with an earlier session of Studio."
/** Said when the engine kept a flow waiting in its turn for too long. */
export const SLOW = `The flow engine did not answer in time, so the flow ended. ${UNAPPLIED}`
/** Said instead of a question when the flows that wait for a person keep too much already. */
export const CROWDED = "Too many flows with large data wait for an answer. Answer one of them, then try again."

/** A promise that never settles. An action that waits on it ends only with the runtime. */
const never = <T>(): Promise<T> => new Promise<T>(() => {})

const sha256 = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex")

/** The same digest as Studio's `execution_id`. */
export const executionId = (instance: string, base: number, seq: number): string => sha256(`${instance}\n${base}\n${seq}`)

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Text that a person reads, with the same rule as Studio's `plain_text`. */
export const plain = (text: unknown, max: number): text is string =>
  typeof text === "string" && text.trim() !== "" && Buffer.byteLength(text) <= max && !holds(text, hidden)

/**
 * A relative path inside the repository, without parent steps, controls or reordering marks. `/` is the
 * only separator, so a backslash or a drive such as `C:` is refused, as in Studio's `safe_path`.
 */
export const safePath = (path: unknown): path is string =>
  typeof path === "string" && path !== "" && Buffer.byteLength(path) <= 256 && !path.startsWith("/") &&
  !path.includes("\\") && !/^[A-Za-z]:/.test(path) &&
  !holds(path, hidden) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..")

/**
 * A plain program name and literal arguments. No shell reads them. The person reads them on the
 * consent sheet, so no argument may hold a mark that reorders or breaks the line, or a character that
 * cannot be seen there. Two commands that look the same are the same.
 */
export const validCommand = (words: unknown): words is readonly string[] =>
  Array.isArray(words) && words.length >= 1 && words.length <= 16 && words.every((w) => typeof w === "string") &&
  PROGRAM.test(words[0] as string) &&
  words.slice(1).every((w) => Buffer.byteLength(w as string) <= 256 && !holds(w as string, (code) => hidden(code) || unseen(code)))

/**
 * sha256 over the sorted files, the same canonical form as Studio's `canonical_hash`. Names sort by their
 * UTF-8 bytes. JavaScript's own order compares UTF-16 units and differs beyond the first plane.
 */
export function canonicalHash(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash("sha256")
  for (const name of [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const bytes = files.get(name) as Uint8Array
    hash.update(`file ${JSON.stringify(name)} ${bytes.length}\0`)
    hash.update(bytes)
  }
  return hash.digest("hex")
}

/** Reads an installed bundle folder without following links. */
export function readBundle(root: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>()
  let total = 0
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue
      const full = join(dir, name)
      const found = lstatSync(full)
      if (found.isDirectory() && prefix === "" && (name === "views" || name === "flows")) {
        visit(full, `${name}/`)
        continue
      }
      if (!found.isFile()) throw new Error("unsafe entry")
      total += found.size
      if (total > MAX_BUNDLE || files.size >= 64) throw new Error("too large")
      files.set(`${prefix}${name}`, readFileSync(full))
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error("unsafe entry")
  visit(root, "")
  return files
}

function operation(value: unknown): Operation | null {
  if (!isObject(value)) return null
  const { op, path, from } = value
  const kinds = ["add", "remove", "replace", "move", "copy", "test"]
  if (typeof op !== "string" || !kinds.includes(op) || typeof path !== "string") return null
  if ((op === "move" || op === "copy") && typeof from !== "string") return null
  return {
    op: op as Operation["op"], path, ...(typeof from === "string" ? { from } : {}),
    value: value.value, hasValue: "value" in value
  }
}

/** The deepest nesting of lists and objects that Studio's JSON parser reads. */
const MAX_DEPTH = 127
/**
 * How many members the objects in this value have, or -1 if Studio's JSON parser would not read it.
 * `JSON.parse` also takes deeper nesting, a number that is too large and reads as infinite, and half of a
 * surrogate pair, and Studio refuses all three.
 */
function portable(value: unknown, depth = 1): number {
  if (typeof value === "number") return Number.isFinite(value) ? 0 : -1
  if (typeof value === "string") return value.isWellFormed() ? 0 : -1
  if (typeof value !== "object" || value === null) return 0
  if (depth > MAX_DEPTH) return -1
  let members = 0
  if (Array.isArray(value)) {
    for (const item of value as readonly unknown[]) {
      const inner = portable(item, depth + 1)
      if (inner < 0) return -1
      members += inner
    }
    return members
  }
  const object = value as Record<string, unknown>
  // A parsed object inherits nothing that this loop could visit.
  for (const key in object) {
    const inner = key.isWellFormed() ? portable(object[key], depth + 1) : -1
    if (inner < 0) return -1
    members += 1 + inner
  }
  return members
}

const FLOW_KEYS: ReadonlySet<string> = new Set(["flow", "id", "title", "input", "steps", "success", "failure"])
const STEP_KEYS: ReadonlySet<string> = new Set(["id", "run", "title", "command", "path", "allowFailure"])
const SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "type", "title", "description", "default", "enum", "properties", "required", "additionalProperties", "items", "minItems",
  "maxItems", "minLength", "maxLength", "minimum", "maximum", "format"
])
const onlyKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).every((key) => allowed.has(key))

/** A schema of the subset of SURFACES.md, with the same rules as Studio's `reduce::lint`. */
function isSchema(schema: unknown, depth = 0): boolean {
  if (depth > 16 || !isObject(schema) || !onlyKeys(schema, SCHEMA_KEYS)) return false
  const { items, properties, required } = schema
  if (Array.isArray(required) && !required.every((key) => typeof key === "string")) return false
  if (isObject(properties) && !Object.values(properties).every((each) => isSchema(each, depth + 1))) return false
  return items === undefined || isSchema(items, depth + 1)
}

/**
 * Reads a flow declaration with the same rules as Studio's bundle reader. Null when invalid. The bytes of
 * a file must be UTF-8 without a byte order mark, no object may name a member twice, and the version is
 * written as `1`. `protocol/surfaces-v1.json` holds cases for both readers.
 */
export function parseFlow(id: string, source: string | Uint8Array): FlowSpec | null {
  let text: string
  let parsed: unknown
  try {
    text = typeof source === "string" ? source : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source)
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(parsed) || !onlyKeys(parsed, FLOW_KEYS)) return null
  const members = portable(parsed)
  const written = spellingOf(text, "flow")
  // The file writes down more members than were kept only if one of them has the name of another.
  if (members < 0 || written.members !== members || written.value !== "1") return null
  const value: Record<string, unknown> = parsed
  const title = value.title
  if (value.flow !== 1 || value.id !== id || !plain(title, 64)) return null
  const rawSteps = value.steps
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > MAX_STEPS) return null
  const steps: Step[] = []
  const ids = new Set<string>()
  for (const raw of rawSteps) {
    if (!isObject(raw) || !onlyKeys(raw, STEP_KEYS)) return null
    if (typeof raw.id !== "string" || !ID.test(raw.id) || ids.has(raw.id) || !plain(raw.title, 64)) return null
    ids.add(raw.id)
    if (raw.run === "terminal.run" && validCommand(raw.command)) {
      steps.push({ id: raw.id, title: raw.title, run: "terminal.run", command: [...raw.command], allowFailure: raw.allowFailure === true })
    } else if (raw.run === "files.read" && safePath(raw.path)) {
      steps.push({ id: raw.id, title: raw.title, run: "files.read", path: raw.path })
    } else if (raw.run === "task.read") {
      steps.push({ id: raw.id, title: raw.title, run: "task.read" })
    } else {
      return null
    }
  }
  const list = (key: "success" | "failure"): Operation[] | null => {
    const raw = value.failure === undefined && key === "failure" ? [] : value[key]
    if (!Array.isArray(raw) || raw.length > 64) return null
    const ops = raw.map(operation)
    return ops.every((o) => o !== null) ? ops as Operation[] : null
  }
  const success = list("success")
  const failure = list("failure")
  if (success === null || failure === null) return null
  // An input schema is an object of the subset. Anything else would check nothing, or less than it says.
  if (value.input !== undefined && !isSchema(value.input)) return null
  return { id, title, input: value.input ?? { type: "object" }, steps, success, failure }
}

/** Equal as JSON, with the same rule as Studio's `expr::equal`: the order of an object's keys never counts. */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, at) => same(item, b[at]))
  if (!isObject(a) || !isObject(b)) return a === b
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
}

/** How many characters a text has, the same number as `[...text].length` without a list of them. */
export function characters(text: string): number {
  let count = text.length
  for (let at = 1; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code < 0xdc00 || code > 0xdfff) continue
    const before = text.charCodeAt(at - 1)
    if (before >= 0xd800 && before <= 0xdbff) count -= 1
  }
  return count
}

const accepts = (type: unknown, kind: string): boolean => type === kind || (type === "number" && kind === "integer")
const acceptsOne = (types: readonly unknown[], kind: string): boolean => types.some((type) => accepts(type, kind))
const chosen = (options: readonly unknown[], value: unknown): boolean => options.some((option) => same(option, value))
const NO_PROPERTIES: Readonly<Record<string, unknown>> = {}

/**
 * The schema subset of SURFACES.md, for a flow's input. Only a schema object accepts anything,
 * and only a value's own members count, so no name of an object's prototype passes for one.
 */
export function fits(schema: unknown, value: unknown, depth = 0): boolean {
  if (depth > 16 || !isObject(schema)) return false
  const type = schema.type
  const kind = value === null ? "null" : Array.isArray(value) ? "array"
    : typeof value === "number" ? (Number.isInteger(value) ? "integer" : "number") : typeof value
  if (typeof type === "string" && !accepts(type, kind)) return false
  if (Array.isArray(type) && !acceptsOne(type, kind)) return false
  if (Array.isArray(schema.enum) && !chosen(schema.enum, value)) return false
  if (typeof value === "string" && (typeof schema.minLength === "number" || typeof schema.maxLength === "number")) {
    const length = characters(value)
    if (typeof schema.minLength === "number" && length < schema.minLength) return false
    if (typeof schema.maxLength === "number" && length > schema.maxLength) return false
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false
    if (typeof schema.maximum === "number" && value > schema.maximum) return false
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false
    if (schema.items !== undefined) {
      for (const item of value as readonly unknown[]) if (!fits(schema.items, item, depth + 1)) return false
    }
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : NO_PROPERTIES
    if (Array.isArray(schema.required)) {
      for (const key of schema.required as readonly unknown[]) if (typeof key !== "string" || !Object.hasOwn(value, key)) return false
    }
    // A parsed object inherits nothing that this loop could visit.
    for (const key in value) {
      if (Object.hasOwn(properties, key)) {
        if (!fits(properties[key], value[key], depth + 1)) return false
      } else if (schema.additionalProperties === false) {
        return false
      }
    }
  }
  return true
}

interface Scope {
  readonly input: unknown
  readonly steps: Readonly<Record<string, unknown>>
  readonly error: string
}

function pointer(root: unknown, at: string): unknown {
  if (at === "") return root
  if (!at.startsWith("/")) return null
  let here: unknown = root
  for (const raw of at.slice(1).split("/")) {
    const part = raw.replaceAll("~1", "/").replaceAll("~0", "~")
    if (Array.isArray(here) && /^(0|[1-9]\d*)$/.test(part)) here = here[Number(part)]
    else if (isObject(here) && Object.hasOwn(here, part)) here = here[part]
    else return null
  }
  return here ?? null
}

const words = (value: unknown): string =>
  value === null || value === undefined ? "" : typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value)

interface Measured {
  readonly values: number
  readonly bytes: number
}

/**
 * Counts the values in `value` and the UTF-8 bytes of its text and keys. Their sum is never more than
 * its JSON takes. Counting stops as soon as `enough` holds. It remembers only the lists and objects
 * around the value that it counts, so a long list costs nothing before that.
 */
function measure(value: unknown, enough: (values: number, bytes: number) => boolean): Measured {
  let values = 0
  let bytes = 0
  const around: Array<{ readonly of: unknown; readonly keys: readonly string[] | null; left: number }> = []
  let here = value
  while (!enough(values, bytes)) {
    values += 1
    if (typeof here === "string") {
      bytes += Buffer.byteLength(here)
    } else if (Array.isArray(here)) {
      if (here.length > 0) around.push({ of: here, keys: null, left: here.length })
    } else if (isObject(here)) {
      const keys = Object.keys(here)
      for (const key of keys) bytes += Buffer.byteLength(key)
      if (keys.length > 0) around.push({ of: here, keys, left: keys.length })
    }
    // From the last one to the first.
    const inner = around.at(-1)
    if (inner === undefined) break
    inner.left -= 1
    here = inner.keys === null
      ? (inner.of as readonly unknown[])[inner.left]
      : (inner.of as Record<string, unknown>)[inner.keys[inner.left] as string]
    if (inner.left === 0) around.pop()
  }
  return { values, bytes }
}

/**
 * The `words` of a value that must fit in `left` bytes. A value that cannot fit fails with `long`
 * before it is serialized. Escaping can still make the text longer, so the caller counts it too.
 */
function worded(value: unknown, left: number, long: string): string {
  const over = (values: number, bytes: number): boolean => values - 1 + bytes > left
  const { values, bytes } = measure(value, over)
  if (over(values, bytes)) throw new Error(long)
  return words(value)
}

/**
 * What building one patch may still spend. Fuel is one unit per value and per 64 bytes of text, as
 * in Studio's expressions. Room counts no more than the patch's JSON will take, so it refuses only
 * a patch that the 256 KiB result would refuse anyway. A copy is paid for before it is made, and a
 * joined text or a filled path before it is kept, so no template repeats or expands a read into a
 * large patch.
 */
export class Budget {
  constructor(private readonly tank = { fuel: FUEL }, private room = MAX_RESULT) {}

  /** The same fuel without the room, for parts that end inside a text and never reach the patch themselves. */
  passing(): Budget {
    return new Budget(this.tank, Number.POSITIVE_INFINITY)
  }

  pay(values: number, bytes: number): void {
    this.tank.fuel -= values + Math.floor(bytes / 64)
    this.room -= values + bytes
    if (this.room < 0) throw new Error(LARGE)
    if (this.tank.fuel < 0) throw new Error("The patch ran out of fuel. Simplify the flow or its data.")
  }

  /** Pays for one copy of `value` and says what it cost. Counting stops as soon as the budget is spent. */
  payFor(value: unknown): Measured {
    const cost = typeof value === "object" && value !== null
      ? measure(value, (values, bytes) => values + Math.floor(bytes / 64) > this.tank.fuel || values + bytes > this.room)
      : { values: 1, bytes: typeof value === "string" ? Buffer.byteLength(value) : 0 }
    this.pay(cost.values, cost.bytes)
    return cost
  }
}

/** The same value again, once it is paid for. */
function paid(value: unknown, budget: Budget): unknown {
  budget.payFor(value)
  return value
}

/** Values of a patch: `$input`, `$step`, `$error`, `$concat` and `$lit`. Everything else is literal. */
export function fill(template: unknown, scope: Scope, budget = new Budget(), depth = 0): unknown {
  if (depth > 32) throw new Error("nested too deeply")
  if (Array.isArray(template)) {
    budget.pay(1, 0)
    const list: unknown[] = []
    for (const item of template as readonly unknown[]) list.push(fill(item, scope, budget, depth + 1))
    return list
  }
  if (!isObject(template)) return paid(template, budget)
  const keys = Object.keys(template)
  const only = keys[0]
  if (keys.length === 1 && only !== undefined && only.startsWith("$")) {
    const argument = template[only]
    switch (only) {
      case "$lit": return paid(argument, budget)
      case "$input": return paid(pointer(scope.input, String(argument)), budget)
      case "$step": return paid(pointer(scope.steps, String(argument)), budget)
      case "$error": return paid(scope.error, budget)
      case "$concat": return joined(argument, scope, budget, depth)
      default: throw new Error(`${only} is not available in a flow patch`)
    }
  }
  let names = 0
  for (const key of keys) names += Buffer.byteLength(key)
  budget.pay(1, names)
  const object: Record<string, unknown> = {}
  for (const key of keys) {
    const value = fill(template[key], scope, budget, depth + 1)
    // Only defining it makes this name a member. Setting it would change the prototype instead.
    if (key === "__proto__") Object.defineProperty(object, key, { value, configurable: true, enumerable: true, writable: true })
    else object[key] = value
  }
  return object
}

/**
 * `$concat`. Its parts pay fuel when they are read, and the text stops at 64 KiB before it grows. The
 * text then pays for itself, as in Studio's expressions, because serializing a list or an object into
 * it can make it much longer than its parts, again at every level of nesting.
 */
function joined(parts: unknown, scope: Scope, budget: Budget, depth: number): string {
  const passing = budget.passing()
  let out = ""
  let bytes = 0
  for (const part of Array.isArray(parts) ? parts : []) {
    const piece = worded(fill(part, scope, passing, depth + 1), MAX_TEXT - bytes, LONG_TEXT)
    bytes += Buffer.byteLength(piece)
    if (bytes > MAX_TEXT) throw new Error(LONG_TEXT)
    out += piece
  }
  budget.pay(1, bytes)
  return out
}

/**
 * `{input.fromLane}` and `{steps.tests.exit}` in a path become escaped pointer segments. The limit
 * counts the UTF-8 bytes of the path as filled: the text around the placeholders and what replaced them.
 * A path can name one value many thousand times. Each time costs the same, and only the first one reads it.
 */
export function fillPath(path: string, scope: Scope, budget = new Budget()): string {
  const passing = budget.passing()
  const known = new Map<string, { readonly cost: Measured; readonly piece: string; readonly size: number }>()
  // `test` moves `lastIndex` behind each placeholder. An error can leave it anywhere, so it is set first.
  let bytes = Buffer.byteLength(path)
  PLACEHOLDER.lastIndex = 0
  while (PLACEHOLDER.test(path)) bytes -= PLACEHOLDER.lastIndex - path.lastIndexOf("{", PLACEHOLDER.lastIndex - 1)
  let filled = ""
  let from = 0
  PLACEHOLDER.lastIndex = 0
  while (PLACEHOLDER.test(path)) {
    const end = PLACEHOLDER.lastIndex
    const start = path.lastIndexOf("{", end - 1)
    const placeholder = path.slice(start, end)
    let found = known.get(placeholder)
    if (found === undefined) {
      const [root, ...names] = placeholder.slice(1, -1).split(".")
      const value = pointer(root === "input" ? scope.input : scope.steps, `/${names.join("/")}`)
      const cost = passing.payFor(value)
      const piece = worded(value, MAX_TEXT - bytes, LONG_PATH).replaceAll("~", "~0").replaceAll("/", "~1")
      found = { cost, piece, size: Buffer.byteLength(piece) }
      known.set(placeholder, found)
    } else {
      passing.pay(found.cost.values, found.cost.bytes)
    }
    bytes += found.size
    if (bytes > MAX_TEXT) throw new Error(LONG_PATH)
    filled += path.slice(from, start) + found.piece
    from = end
  }
  if (bytes > MAX_TEXT) throw new Error(LONG_PATH)
  budget.pay(1, bytes)
  return filled + path.slice(from)
}

/** One budget pays for the whole patch, its paths and its values. */
function patchOf(operations: readonly Operation[], scope: Scope): unknown[] {
  const budget = new Budget()
  return operations.map((o) => {
    budget.pay(1, o.op.length)
    return {
      op: o.op,
      path: fillPath(o.path, scope, budget),
      ...(o.from === undefined ? {} : { from: fillPath(o.from, scope, budget) }),
      ...(o.hasValue ? { value: fill(o.value, scope, budget) } : {})
    }
  })
}

/** The exit code of a command that ended by itself, or -1 when there is none, for example after a signal. */
const exitOf = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : -1

interface Lock {
  readonly id: string
  readonly hash: string
  readonly grants: readonly string[]
}

/** The app's list of approved bundles. Only a small regular file counts, never a link. */
export function readLock(home: string): readonly Lock[] {
  try {
    const file = join(home, "app", "surfaces", "lock.json")
    const found = lstatSync(file)
    if (!found.isFile() || found.size > MAX_LOCK) return []
    const value: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!isObject(value) || value.version !== 1 || !Array.isArray(value.surfaces)) return []
    return value.surfaces.filter((entry): entry is Lock =>
      isObject(entry) && typeof entry.id === "string" && typeof entry.hash === "string" && Array.isArray(entry.grants) &&
      entry.grants.every((g) => typeof g === "string"))
  } catch {
    return []
  }
}

/** A call without what its flow reads and builds from, so it is small however large the call was. */
type Head = Omit<Call, "input" | "task">

interface Values {
  readonly input: unknown
  readonly task: unknown
  /** Null until the call is admitted. */
  flow: FlowSpec | null
}

/**
 * What one flow reads and builds from. These are values only while the flow has the turn, and text while it
 * waits for a person, because values take many times as much. Nothing else refers to them. The functions that
 * wait for a flow live as long as it does, so none of them may hold one of these values in a variable.
 */
class Work {
  private values: Values | null
  private text: Buffer | null = null
  /** How much of `MAX_KEPT` this flow uses, from its first question until it ends. */
  kept = 0

  constructor(input: unknown, task: unknown) {
    this.values = { input, task, flow: null }
  }

  /** The values. Only a flow that has the turn may ask for them. */
  private open(): Values {
    return this.values ??= JSON.parse(String(this.text)) as Values
  }

  get input(): unknown {
    return this.open().input
  }

  get task(): unknown {
    return this.open().task
  }

  get flow(): FlowSpec {
    const { flow } = this.open()
    if (flow === null) throw new Error("This call was not admitted.")
    return flow
  }

  admit(flow: FlowSpec): void {
    this.open().flow = flow
  }

  /** How many bytes of text become values when the flow goes on. */
  get folded(): number {
    return this.values === null && this.text !== null ? this.text.length : 0
  }

  /**
   * Turns the values into text, forgets them and returns the length of the text in bytes. They came from JSON,
   * so they come back the same. The text stays afterwards, and the next question does not write it again.
   */
  fold(): number {
    this.text ??= Buffer.from(JSON.stringify(this.open()))
    this.values = null
    return this.text.length
  }
}

/** Only granted services exist. A step that needs a missing one fails with "not granted". */
interface Capabilities {
  readonly task?: () => unknown
  readonly files?: (path: string) => string
  readonly terminal?: (step: Extract<Step, { run: "terminal.run" }>, over: AbortSignal) => Promise<AnswerMessage>
}

class Refused extends Error {
  constructor(readonly code: RefusalCode, readonly detail: string) {
    super(code)
  }
}

/** An admitted call, offered to the action of its execution. `conflict` refuses it without an outcome. */
interface Offer {
  readonly execution: string
  readonly work: Work
  readonly capabilities: Capabilities
  readonly digest: string
  /** The questions that reached the app before this call was sent again. */
  readonly asked: ReadonlySet<string>
  /** Held while the flow reads and builds. Only memory depends on it, never what the flow does. */
  readonly turn: Turn
  /** Ends when the flow kept its turn too long. An action that begins after this runs no step. */
  readonly stop: AbortSignal
  readonly conflict: PromiseWithResolvers<never>
}

/** How far one action came. It holds nothing of the call or the declaration, because it lasts while a person decides. */
interface Progress {
  readonly results: Record<string, unknown>
  /** The step to go on with. */
  next: number
  /** What the person decided about that step, if it has asked. */
  answer: AnswerMessage | null
  /** How much the files that it read take at most, in bytes. */
  read: number
}

/** The outcome of a flow that ends without a patch. */
const failed = (reason: string, digest: string): string => JSON.stringify({ ok: false, patch: [], reason, digest })

export interface RunnerOptions {
  readonly home: string
  readonly send: (message: Out) => void
  /** Shorter limits for tests. */
  readonly flowMs?: number
  readonly abandonedMs?: number
  readonly holdMs?: number
  readonly stopMs?: number
}

export interface Runner {
  readonly receive: (message: unknown) => void
  /** Settles once no flow reads or builds. Flows that wait for a person do not count. */
  readonly settled: () => Promise<void>
  /** Settles once a line of this many bytes may be parsed. It never waits for a person. */
  readonly room: (bytes: number) => Promise<void>
  /**
   * Settles when a flow kept its turn although it was told to stop. Its call is refused by then, and the runner
   * takes no message any more. The process has to end, because nothing else frees what the flow holds.
   */
  readonly lost: Promise<void>
  /** Removes the ends of flows that ended before a time, a week ago by default. Returns how many. */
  readonly tidy: (before?: number) => Promise<number>
  readonly close: () => Promise<void>
}

/** Whether the engine knows this execution id under another payload, which is another call's digest. */
const reused = (error: unknown): boolean => isObject(error) && error._tag === "@smthrs/engine/ExecutionIdentityConflict"

function parseCall(message: Record<string, unknown>): Call | null {
  const { session, execution, instance, surface, hash, flow, base, seq, workspace } = message
  const named = session === undefined || (typeof session === "string" && SESSION.test(session))
  const ok = named && typeof execution === "string" && /^[0-9a-f]{64}$/.test(execution) && typeof instance === "string" &&
    instance.length <= 256 && typeof surface === "string" && ID.test(surface) && typeof hash === "string" &&
    /^[0-9a-f]{64}$/.test(hash) && typeof flow === "string" && ID.test(flow) && Number.isSafeInteger(base) &&
    Number.isSafeInteger(seq) && (workspace === null || workspace === undefined || typeof workspace === "string")
  if (!ok) return null
  // An input of null stays null, so a schema that wants an object refuses it.
  return {
    t: "call", execution, instance, surface, hash, flow, base: base as number, seq: seq as number,
    input: Object.hasOwn(message, "input") ? message.input : {}, task: message.task ?? null,
    workspace: (workspace as string | null | undefined) ?? null, ...(session === undefined ? {} : { session: session as string })
  }
}

/** The steps that a resent call names as asked. Null when they cannot be the steps of a flow. */
function parseAsked(asked: unknown): ReadonlySet<string> | null {
  if (asked === undefined) return new Set()
  if (!Array.isArray(asked) || asked.length > MAX_STEPS) return null
  return asked.every((step) => typeof step === "string" && ID.test(step)) ? new Set(asked as string[]) : null
}

/** Reads one literal file inside the checkout. Any failure is one sentence that names only `path`. */
function readInside(workspace: string, path: string): string {
  const unreadable = (): Error => new Error(`${path} cannot be read.`)
  let full: string
  let way: string
  try {
    const base = realpathSync(workspace)
    full = realpathSync(join(base, path))
    way = relative(base, full)
  } catch {
    throw unreadable()
  }
  if (way === ".." || way.startsWith("../") || isAbsolute(way)) throw new Error(`${path} is outside the repository.`)
  let found: Stats
  try {
    found = lstatSync(full)
  } catch {
    throw unreadable()
  }
  if (!found.isFile() || found.size > MAX_FILE) throw new Error(`${path} is not a file of at most 64 KiB.`)
  try {
    return readFileSync(full, "utf8")
  } catch {
    throw unreadable()
  }
}

/** Opens the engine and answers calls until `close`. */
export async function openRunner(options: RunnerOptions): Promise<Runner> {
  const { home, send, flowMs = FLOW_MS, abandonedMs = ABANDONED_MS, holdMs, stopMs } = options
  const root = join(home, "app", "surfaces", "engine")
  const asked = join(root, "asked")
  for (const path of [join(root, "state"), join(root, "workspace"), asked]) mkdirSync(path, { recursive: true, mode: 0o700 })
  // A record outlives its flow only when the app quit while the flow was open. Nothing resumes that flow.
  for (const name of readdirSync(asked)) {
    try {
      if (Date.now() - lstatSync(join(asked, name)).mtimeMs > ASKED_MS) rmSync(join(asked, name), { force: true })
    } catch {
      // A record that stays only makes that execution more careful.
    }
  }
  const askedFile = (execution: string): string => join(asked, `${execution}.json`)
  const offers = new Map<string, PromiseWithResolvers<Offer>>()
  const answers = new Map<string, PromiseWithResolvers<AnswerMessage>>()
  /** Running calls by execution id, with the digest of each call. */
  const active = new Map<string, { readonly work: Promise<void>; readonly digest: string }>()
  const closing = new AbortController()
  const lost = Promise.withResolvers<void>()
  const turns = openTurns({ ...(holdMs === undefined ? {} : { holdMs }), ...(stopMs === undefined ? {} : { stopMs }) })
  /** The length of the calls that were parsed and wait for their first turn. */
  let arrived = 0
  /** How much of `MAX_KEPT` is used. */
  let kept = 0

  const offer = (execution: string): PromiseWithResolvers<Offer> => {
    const slot = offers.get(execution) ?? Promise.withResolvers<Offer>()
    offers.set(execution, slot)
    return slot
  }

  /** Asks the app. `over` ends with the action, and then nobody waits for this answer any more. */
  const ask = (execution: string, step: Extract<Step, { run: "terminal.run" }>, over: AbortSignal): Promise<AnswerMessage> => {
    // Nobody sees a question once the app has gone. It is never answered, so the action ends with
    // the runtime, stores nothing and asks again only if the same call comes to a restarted runner.
    if (closing.signal.aborted || over.aborted) return never<AnswerMessage>()
    const key = `${execution}\n${step.id}`
    const slot = Promise.withResolvers<AnswerMessage>()
    answers.set(key, slot)
    over.addEventListener("abort", () => {
      if (answers.get(key) === slot) answers.delete(key)
    }, { once: true })
    send({ t: "ask", execution, step: step.id, title: step.title, command: step.command })
    return slot.promise
  }

  /**
   * What earlier runners of an execution recorded before its questions, by step. `bind` adds one digest
   * per question in the flow's order, so a real record names the first questions of `questions` and
   * nothing else. Any other content, also an empty object, is damage and never counts as unasked.
   */
  const askedOf = (execution: string, questions: readonly string[]): Record<string, unknown> => {
    const file = askedFile(execution)
    try {
      const found = lstatSync(file, { throwIfNoEntry: false })
      if (found === undefined) return {}
      if (found.isFile() && found.size <= MAX_ASKED) {
        const value: unknown = JSON.parse(readFileSync(file, "utf8"))
        const entries = isObject(value) ? Object.entries(value) : []
        const real = entries.every(([step, digest], at) => step === questions[at] && typeof digest === "string" && DIGEST.test(digest))
        if (entries.length > 0 && real) return Object.fromEntries(entries)
      }
    } catch {
      // Unreadable or damaged, so what was read before is unknown.
    }
    throw new Error(UNSURE)
  }

  /**
   * Binds a question to what the earlier steps of its execution returned, before anyone sees it. A
   * resumed execution reads its files again, so a different result fails the step instead of
   * pairing the answer that the app kept with other contents. Only a digest is kept, never text.
   * `questions` are the flow's questions that follow another step. A first step has read nothing.
   * `asked` are those that reached the app before. Each had a record then, so one without it now
   * lost what it was asked for, and its kept answer fits nothing.
   */
  const bind = (
    { asked, execution }: Offer, questions: readonly string[], step: string, results: Readonly<Record<string, unknown>>
  ): void => {
    const at = questions.indexOf(step)
    if (at < 0) return
    const digest = sha256(JSON.stringify(results))
    const before = askedOf(execution, questions)
    if (Object.hasOwn(before, step)) {
      if (before[step] !== digest) throw new Error(CHANGED)
      return
    }
    // This run already bound every earlier question, so a new one comes right after them in the record.
    if (asked.has(step) || Object.keys(before).length !== at) throw new Error(UNSURE)
    const file = askedFile(execution)
    try {
      writeFileSync(`${file}.new`, JSON.stringify({ ...before, [step]: digest }), { mode: 0o600 })
      renameSync(`${file}.new`, file)
    } catch {
      throw new Error("Studio could not record this step, so the command did not run.")
    }
  }

  /** Drops the records of an execution once the engine has stored its end. */
  const forget = (execution: string): void => {
    try {
      rmSync(askedFile(execution), { force: true })
    } catch {
      // A record that stays only makes a repeat of this call more careful.
    }
  }

  const capabilitiesOf = ({ execution, workspace }: Head, work: Work, granted: ReadonlySet<string>): Capabilities => ({
    ...(granted.has("task.read") ? { task: () => work.task } : {}),
    ...(granted.has("files.read") && workspace !== null
      ? {
        files: (path: string) => {
          const text = readInside(workspace, path)
          turns.spend(text.length)
          return text
        }
      }
      : {}),
    ...(granted.has("terminal.run")
      ? { terminal: (step: Extract<Step, { run: "terminal.run" }>, over: AbortSignal) => ask(execution, step, over) }
      : {})
  })

  /**
   * Turns what a flow works with into text before it waits for a person. `read` is what the files take that it
   * read so far. A flow that does not fit beside the others that wait fails here, before it asks.
   */
  const keep = (work: Work, read: number): void => {
    const more = FLOW_BYTES + work.fold() + read - work.kept
    if (kept + more > MAX_KEPT) throw new Error(CROWDED)
    kept += more
    work.kept += more
  }

  /**
   * Goes on with a flow until its next question or its end. It returns the answer to come or the outcome, so
   * every real end is stored. The outcome names the digest of its call, so a replay answers only that call.
   * Nothing here waits. So the values of the call and the declaration are gone with this function's stack, and
   * no time limit can pass while they are in use.
   */
  const proceed = (offered: Offer, progress: Progress, over: AbortSignal): Promise<AnswerMessage> | string => {
    const { capabilities, digest, work } = offered
    const { flow, input } = work
    const { results } = progress
    let failure: string | null = null
    try {
      for (; progress.next < flow.steps.length; progress.next += 1) {
        const step = flow.steps[progress.next] as Step
        if (step.run === "task.read") {
          const read = capabilities.task
          if (read === undefined) throw new Error("task.read is not granted.")
          // Looked up in the call each time, so this result holds nothing of it while a person decides.
          results[step.id] = {
            get task() {
              return read()
            }
          }
        } else if (step.run === "files.read") {
          if (capabilities.files === undefined) throw new Error("files.read is not granted or there is no repository.")
          const text = capabilities.files(step.path)
          // A text takes one or two bytes for each of its units.
          progress.read += 2 * text.length
          results[step.id] = { text, bytes: Buffer.byteLength(text) }
        } else if (progress.answer === null) {
          if (capabilities.terminal === undefined) throw new Error("terminal.run is not granted.")
          const questions = flow.steps.slice(1).filter((each) => each.run === "terminal.run").map((each) => each.id)
          bind(offered, questions, step.id, results)
          // Last before the question, because the record above still reads the values.
          keep(work, progress.read)
          return capabilities.terminal(step, over)
        } else {
          const { approved, exit: code, log = "", reason } = progress.answer
          progress.answer = null
          if (!approved) throw new Error(reason ?? "You declined the command.")
          const exit = exitOf(code)
          results[step.id] = { exit, log }
          const shown = step.command.join(" ")
          // `allowFailure` accepts an ordinary non-zero exit. A command without an exit code never passes.
          if (exit < 0) throw new Error(`${shown} ended without an exit code.`)
          if (exit !== 0 && !step.allowFailure) throw new Error(`${shown} exited with code ${exit}.`)
        }
      }
    } catch (error) {
      failure = (error instanceof Error ? error.message : "The step failed.").slice(0, MAX_ERROR)
    }
    const scope: Scope = { input, steps: results, error: failure ?? "" }
    let outcome: { ok: boolean; patch: unknown[]; reason?: string; digest: string }
    try {
      outcome = failure === null
        ? { ok: true, patch: patchOf(flow.success, scope), digest }
        : { ok: false, patch: patchOf(flow.failure, scope), reason: failure, digest }
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, MAX_ERROR) : "The patch failed."
      outcome = { ok: false, patch: [], reason, digest }
    }
    // The budget kept this text to a few MiB at most. The exact size decides.
    const text = JSON.stringify(outcome)
    return Buffer.byteLength(text) > MAX_RESULT ? failed(LARGE, digest) : text
  }

  /**
   * Runs the declared steps and waits for the person between them. Once `over` ends, no step starts, so an
   * answer that comes too late reads, records and asks nothing.
   */
  const perform = async (offered: Offer, over: AbortSignal): Promise<string> => {
    const { turn, work } = offered
    const progress: Progress = { results: {}, next: 0, answer: null, read: 0 }
    for (;;) {
      // The first time the flow usually still has its turn. It has none if the engine starts this action again.
      await turn.resume(over)
      if (over.aborted) return never<string>()
      turns.spend(work.folded)
      const found = proceed(offered, progress, over)
      if (typeof found === "string") return found
      // Other flows go on while the person decides. This one reads and builds only in its turn.
      turn.rest()
      progress.answer = await found
    }
  }

  /**
   * The action body. The engine enters it only for an execution without a stored outcome. A call
   * whose digest differs from the execution's is refused without an outcome, so the execution stays
   * open for its own call. Interrupted, it returns nothing, so nothing is stored. However it ends,
   * its timer, its listener and its open question end with it.
   */
  const enter = async (execution: string, digest: string, interrupted: AbortSignal): Promise<string> => {
    const over = new AbortController()
    const stopped = Promise.withResolvers<null>()
    const stop = (): void => {
      over.abort()
      stopped.resolve(null)
    }
    interrupted.addEventListener("abort", stop, { once: true })
    if (interrupted.aborted) stop()
    let timer: ReturnType<typeof setTimeout> | undefined
    /** A failed end after this long. Only the newest limit of this action counts. */
    const within = (ms: number, reason: string): Promise<string> => new Promise<string>((done) => {
      clearTimeout(timer)
      timer = setTimeout(() => done(failed(reason, digest)), ms)
    })
    try {
      const abandoned = within(abandonedMs, ABANDONED)
      for (;;) {
        const slot = offer(execution)
        const found = await Promise.race([slot.promise, stopped.promise, abandoned])
        if (found === null || interrupted.aborted) return never<string>()
        if (typeof found === "string") {
          if (offers.get(execution) === slot) offers.delete(execution)
          return found
        }
        if (found.digest !== digest) {
          if (offers.get(execution) === slot) offers.delete(execution)
          found.conflict.reject(new Refused("invalid_call", CONFLICT))
          continue
        }
        // The engine began too late, so nothing of the flow runs. This end is stored like any other.
        if (found.stop.aborted) return failed(SLOW, digest)
        const late = within(flowMs, LATE)
        return await Promise.race([perform(found, over.signal), late, stopped.promise]) ?? never<string>()
      }
    } finally {
      clearTimeout(timer)
      interrupted.removeEventListener("abort", stop)
      over.abort()
    }
  }

  const register = Interpreter.layer(SurfaceFlowV1).pipe(
    Layer.provideMerge(
      RunSurfaceFlowV1.toLayer(({ digest, execution }) => Effect.promise((interrupted) => enter(execution, digest, interrupted)))
    ),
    Layer.provideMerge(Action.layerImplementations)
  )
  const runtime = ManagedRuntime.make(
    BunRuntime.layerHost({
      filename: join(root, "state", "engine.db"),
      workspaceRoot: join(root, "workspace"),
      owner: { hostId: ENGINE_HOST }
    }, register).pipe(Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None")))
  )
  await runtime.runPromise(Effect.void)

  /** Checks a call against the lock and the installed files. Nothing here trusts the app's words. */
  const admit = (call: Head, work: Work): Capabilities => {
    if (executionId(call.instance, call.base, call.seq) !== call.execution) {
      throw new Refused("invalid_call", "The execution id does not match its instance, revision and sequence.")
    }
    const locked = readLock(home).find((entry) => entry.id === call.surface)
    if (locked === undefined || locked.hash !== call.hash) {
      throw new Refused("not_installed", "This version of the layout is not installed.")
    }
    let files: Map<string, Uint8Array>
    try {
      files = readBundle(join(home, "app", "surfaces", "installed", call.hash))
    } catch {
      throw new Refused("bundle_damaged", "The installed files cannot be read.")
    }
    if (canonicalHash(files) !== call.hash) throw new Refused("bundle_damaged", "The installed files no longer match their hash.")
    if (![...files.keys()].every((name) => BUNDLE_FILE.test(name))) {
      throw new Refused("bundle_damaged", "The installed layout holds a file that Studio never runs.")
    }
    const source = files.get(`flows/${call.flow}.json`)
    for (const bytes of files.values()) turns.spend(bytes.length)
    // The bytes as they are, so a file that is no UTF-8 is refused here as Studio's reader refuses it.
    const flow = source === undefined ? null : parseFlow(call.flow, source)
    if (flow === null) throw new Refused("invalid_flow", `flows/${call.flow}.json is missing or invalid.`)
    const granted = new Set(locked.grants.filter((g): g is GrantName => (GRANTS as readonly string[]).includes(g)))
    const needs = (step: Step): GrantName => step.run
    const missing = flow.steps.map(needs).find((grant) => !granted.has(grant))
    if (missing !== undefined) throw new Refused("not_granted", `${missing} is not granted to this layout.`)
    if (!fits(flow.input, work.input)) throw new Refused("invalid_input", "The flow's input does not fit its schema.")
    work.admit(flow)
    return capabilitiesOf(call, work, granted)
  }

  /** `size` is the length of the call as JSON. */
  const run = async (call: Head, work: Work, digest: string, told: ReadonlySet<string>, size: number): Promise<void> => {
    const { execution } = call
    const stop = new AbortController()
    let open = true
    /** Tells the app how the call ended, once. */
    const end = (message: Out): void => {
      if (open) send(message)
      open = false
    }
    const turn = await turns.take({
      late: () => stop.abort(),
      stuck: () => {
        if (closing.signal.aborted) return
        // First, so the app does not send this call again to the next runner.
        end({ t: "refused", execution, code: "engine_failed", detail: SLOW })
        closing.abort()
        lost.resolve()
      }
    })
    arrived -= size
    // Nobody waits for this call any more. It did nothing, so it may come again to the next runner.
    if (closing.signal.aborted) return turn.end()
    turns.spend(FLOW_BYTES + size)
    let capabilities: Capabilities
    try {
      capabilities = admit(call, work)
    } catch (error) {
      const refused = error instanceof Refused ? error : new Refused("invalid_call", "The call was refused.")
      end({ t: "refused", execution, code: refused.code, detail: refused.detail })
      return turn.end()
    }
    const conflict = Promise.withResolvers<never>()
    const slot = offer(execution)
    slot.resolve({ execution, work, capabilities, digest, asked: told, turn, stop: stop.signal, conflict })
    try {
      const text = await Promise.race([
        runtime.runPromise(Effect.scoped(SurfaceFlowV1.execute({ execution, digest }, { executionId: execution }))),
        conflict.promise
      ])
      const outcome: unknown = JSON.parse(text)
      if (!isObject(outcome) || typeof outcome.ok !== "boolean" || !Array.isArray(outcome.patch)) throw new Error("bad outcome")
      // A stored end answers only the call that produced it.
      if (outcome.digest !== digest) throw new Refused("invalid_call", CONFLICT)
      forget(execution)
      end({
        t: "done", execution, ok: outcome.ok, patch: outcome.patch,
        ...(typeof outcome.reason === "string" ? { reason: outcome.reason } : {})
      })
    } catch (error) {
      if (error instanceof Refused) {
        end({ t: "refused", execution, code: error.code, detail: error.detail })
      } else if (reused(error)) {
        end({ t: "refused", execution, code: "invalid_call", detail: CONFLICT })
      } else if (!closing.signal.aborted) {
        end({ t: "refused", execution, code: "engine_failed", detail: `The flow engine failed. ${UNAPPLIED}` })
      }
    } finally {
      if (offers.get(execution) === slot) offers.delete(execution)
      kept -= work.kept
      turn.end()
    }
  }

  const room = (bytes: number): Promise<void> =>
    bytes > LONG_LINE || (arrived > 0 && arrived + bytes > LONG_LINE) ? turns.settled() : Promise.resolve()

  const receive = (message: unknown): void => {
    if (closing.signal.aborted || !isObject(message)) return
    if (message.t === "call") {
      const call = parseCall(message)
      const told = parseAsked(message.asked)
      if (call === null || told === null) {
        const execution = typeof message.execution === "string" ? message.execution : ""
        send({ t: "refused", execution, code: "invalid_call", detail: "The call is malformed." })
        return
      }
      const text = JSON.stringify(call)
      const digest = sha256(text)
      // A repeated call while the first still runs joins it. After it ends, the engine replays.
      // Another call with the same id is refused at once.
      const running = active.get(call.execution)
      if (running !== undefined) {
        if (running.digest !== digest) send({ t: "refused", execution: call.execution, code: "invalid_call", detail: CONFLICT })
        return
      }
      // From here on only `Work` refers to the input and the task. The functions below last as long as the flow.
      const { input, task, ...head } = call
      arrived += text.length
      const work = run(head, new Work(input, task), digest, told, text.length).finally(() => active.delete(head.execution))
      active.set(head.execution, { work, digest })
    } else if (message.t === "answer" && typeof message.execution === "string" && typeof message.step === "string") {
      const slot = answers.get(`${message.execution}\n${message.step}`)
      if (slot === undefined) return
      slot.resolve({
        t: "answer", execution: message.execution, step: message.step, approved: message.approved === true,
        ...(typeof message.exit === "number" ? { exit: message.exit } : {}),
        ...(typeof message.log === "string" ? { log: message.log.slice(0, 200) } : {}),
        ...(typeof message.reason === "string" ? { reason: message.reason.slice(0, MAX_ERROR) } : {})
      })
    }
  }

  /**
   * The engine never forgets on its own. Only ends are removed, never an execution that can still
   * run, and a pass that fails or is cut short removes nothing, so the next start tries again.
   */
  const tidy = async (before = Date.now() - ENDS_MS): Promise<number> => {
    try {
      const { runs } = await runtime.runPromise(Retention.collect({ olderThanMs: before }), { signal: closing.signal })
      return runs.length
    } catch {
      return 0
    }
  }

  let closed: Promise<void> | undefined
  /**
   * No open question is answered now. The runtime ends every action that waits for one, and none
   * stores an end. Only a runner that the app starts again while it runs gets those calls again.
   */
  const close = (): Promise<void> => closed ??= (async () => {
    closing.abort()
    const waited = new Promise<void>((done) => {
      setTimeout(done, CLOSE_MS).unref()
    })
    await Promise.race([runtime.dispose().catch(() => undefined), waited])
  })()

  send({ t: "ready" })
  return { receive, settled: turns.settled, room, lost: lost.promise, tidy, close }
}

/**
 * The execution id of a line that is too long to read, if its start names one. Only a call can be
 * that long, and its keys may come in any order, so only an answer is told apart.
 */
export function longCall(start: string): string | null {
  if (/"t"\s*:\s*"answer"/.test(start)) return null
  return /"execution"\s*:\s*"([0-9a-f]{64})"/.exec(start)?.[1] ?? null
}

/**
 * `main.ts surfaces`: JSON lines on standard input and output until the app closes the input. It fails when the
 * runner is lost, and then the program has to end at once.
 */
export async function serveSurfaces(home: string): Promise<void> {
  const send = (message: Out): void => void process.stdout.write(`${JSON.stringify(message)}\n`)
  /** Settles once every line before it has reached the app. */
  const sent = (): Promise<void> => new Promise<void>((done) => process.stdout.write("", () => done()))
  const runner = await openRunner({ home, send })
  // Loading the engine left much behind. The first flow starts without it.
  Bun.gc(true)
  const tidying = setTimeout(() => void runner.tidy(), TIDY_MS)
  const decoder = new TextDecoder()
  // A function of its own, so nothing of a line outlives it here while the next one is on its way.
  const take = ({ bytes, whole }: Line): void => {
    const text = decoder.decode(bytes)
    if (!whole) {
      // A call that is too long is refused by its id, so the app never waits for it.
      const execution = longCall(text)
      if (execution !== null) send({ t: "refused", execution, code: "invalid_call", detail: "The call is larger than 1 MiB." })
      return
    }
    try {
      runner.receive(JSON.parse(text))
    } catch {
      // A line that is not JSON says nothing.
    }
  }
  const read = async (): Promise<boolean> => {
    for await (const line of linesOf(process.stdin, MAX_LINE)) {
      // An answer behind a long call waits only for flows that read and build, never for a person.
      await runner.room(line.bytes.length)
      take(line)
    }
    return true
  }
  // A lost runner never has room again, so its end cannot wait for the next line.
  const whole = await Promise.race([read(), runner.lost.then(() => false)])
  clearTimeout(tidying)
  if (!whole) {
    process.stderr.write("The flow engine kept one flow waiting for too long. This runner ends, and the app starts another one.\n")
    // The refusal must reach the app, but nothing may hold this process open. It is not closed in order either,
    // because that would wait for the same engine. To the next runner it looks like one that was killed.
    await Promise.race([sent(), new Promise<void>((done) => setTimeout(done, CLOSE_MS))])
    throw new Error("The flow engine did not answer in time.")
  }
  await runner.close()
  // The last answers must reach the app before the process exits.
  await sent()
}
