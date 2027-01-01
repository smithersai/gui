/**
 * The runner of Surface flows.
 *
 * The native app starts it as `main.ts surfaces --home PATH` with a scrubbed environment and speaks
 * JSON lines on standard input and output. The host wire never carries a flow, so the paired
 * browser sees nothing of it.
 *
 *   app → runner   {"t":"call", execution, instance, surface, hash, flow, base, seq, input, task, workspace}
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
 *
 * Closing
 * - When the app closes the input, no question is answered any more. Each action that waits for
 *   one ends with the runtime and stores nothing. Only a flow that really ended stores its end.
 * - A flow lasts one session of the app. The app forgets its open calls and answers when it
 *   quits and never sends them again, so such an execution stays unfinished and starts nothing.
 *
 * Budgets
 * - Building a patch pays before it copies or keeps: fuel as Studio's expressions spend it, and the
 *   UTF-8 bytes that the patch keeps, never more than its JSON takes. Joined text pays for what it
 *   became, so no template repeats or expands a read into a large string or JSON.
 * - Only a command that ended by itself has an exit code. `allowFailure` accepts an ordinary
 *   non-zero exit, never a missing or negative one.
 */
import { Action, Flow, Interpreter } from "@smthrs/flows"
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

const ENGINE_HOST = "studio-surfaces"
const MAX_LINE = 1024 * 1024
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
/** How long closing waits for the runtime to end its actions. The app kills the runner after a second anyway. */
const CLOSE_MS = 3_000
const ID = /^[a-z][a-z0-9-]{0,39}$/
const DIGEST = /^[0-9a-f]{64}$/
/** `{input.x}` or `{steps.id.field}` in the path of a patch. */
const PLACEHOLDER = /\{(input|steps)\.([A-Za-z0-9_.-]+)\}/g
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
/** Said when a resumed execution read something else than before its question. */
const CHANGED = "A file that this flow read changed while the flow was interrupted."
/** Said when the record of what an execution had read cannot be its own. */
const UNSURE = "Studio cannot tell what this flow read before it stopped, so the command did not run."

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

/** A relative path inside the repository, without parent steps, controls or reordering marks. */
export const safePath = (path: unknown): path is string =>
  typeof path === "string" && path !== "" && Buffer.byteLength(path) <= 256 && !path.startsWith("/") &&
  !holds(path, hidden) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..")

/**
 * A plain program name and literal arguments. No shell reads them. The person reads them on the
 * consent sheet, so no argument may hold a mark that reorders or breaks the line.
 */
export const validCommand = (words: unknown): words is readonly string[] =>
  Array.isArray(words) && words.length >= 1 && words.length <= 16 && words.every((w) => typeof w === "string") &&
  PROGRAM.test(words[0] as string) &&
  words.slice(1).every((w) => Buffer.byteLength(w as string) <= 256 && !holds(w as string, hidden))

/** sha256 over the sorted files, the same canonical form as Studio's `canonical_hash`. */
export function canonicalHash(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash("sha256")
  for (const name of [...files.keys()].sort()) {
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

/** Reads a flow declaration with the same rules as Studio's bundle reader. Null when invalid. */
export function parseFlow(id: string, text: string): FlowSpec | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(parsed)) return null
  const value: Record<string, unknown> = parsed
  const title = value.title
  if (value.flow !== 1 || value.id !== id || !plain(title, 64)) return null
  const rawSteps = value.steps
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 8) return null
  const steps: Step[] = []
  const ids = new Set<string>()
  for (const raw of rawSteps) {
    if (!isObject(raw) || typeof raw.id !== "string" || !ID.test(raw.id) || ids.has(raw.id) || !plain(raw.title, 64)) return null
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
  // An input schema is an object. Anything else would check nothing.
  if (value.input !== undefined && !isObject(value.input)) return null
  return { id, title, input: value.input ?? { type: "object" }, steps, success, failure }
}

/**
 * The schema subset of SURFACES.md, for a flow's input. Only a schema object accepts anything,
 * and only a value's own members count, so no name of an object's prototype passes for one.
 */
export function fits(schema: unknown, value: unknown, depth = 0): boolean {
  if (depth > 16 || !isObject(schema)) return false
  const type = schema.type
  const kind = value === null ? "null" : Array.isArray(value) ? "array"
    : typeof value === "number" ? (Number.isInteger(value) ? "integer" : "number") : typeof value
  const accepts = (t: unknown): boolean => t === kind || (t === "number" && kind === "integer")
  if (typeof type === "string" && !accepts(type)) return false
  if (Array.isArray(type) && !type.some(accepts)) return false
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) return false
  if (typeof value === "string") {
    const length = [...value].length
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
    if (schema.items !== undefined && !value.every((item) => fits(schema.items, item, depth + 1))) return false
  }
  if (isObject(value)) {
    const properties: Record<string, unknown> = isObject(schema.properties) ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required : []
    if (!required.every((key) => typeof key === "string" && Object.hasOwn(value, key))) return false
    for (const [key, member] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        if (!fits(properties[key], member, depth + 1)) return false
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

/**
 * Counts the values in `value` and the UTF-8 bytes of its text and keys. Their sum is never more than
 * its JSON takes. Counting stops as soon as `enough` holds.
 */
function measure(value: unknown, enough: (values: number, bytes: number) => boolean): { values: number; bytes: number } {
  let values = 0
  let bytes = 0
  const stack: unknown[] = [value]
  while (stack.length > 0 && !enough(values, bytes)) {
    const here = stack.pop()
    values += 1
    if (typeof here === "string") {
      bytes += Buffer.byteLength(here)
    } else if (Array.isArray(here)) {
      for (const item of here) stack.push(item)
    } else if (isObject(here)) {
      for (const key of Object.keys(here)) {
        bytes += Buffer.byteLength(key)
        stack.push(here[key])
      }
    }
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

  /** Pays for one copy of `value`. Counting stops as soon as the budget is spent. */
  payFor(value: unknown): void {
    const { values, bytes } = measure(value, (values, bytes) =>
      values + Math.floor(bytes / 64) > this.tank.fuel || values + bytes > this.room)
    this.pay(values, bytes)
  }
}

/** Values of a patch: `$input`, `$step`, `$error`, `$concat` and `$lit`. Everything else is literal. */
export function fill(template: unknown, scope: Scope, budget = new Budget(), depth = 0): unknown {
  if (depth > 32) throw new Error("nested too deeply")
  if (Array.isArray(template)) {
    budget.pay(1, 0)
    return template.map((t) => fill(t, scope, budget, depth + 1))
  }
  if (!isObject(template)) {
    budget.payFor(template)
    return template
  }
  const keys = Object.keys(template)
  const [only] = keys
  if (keys.length === 1 && only !== undefined && only.startsWith("$")) {
    const argument = template[only]
    const copy = (value: unknown): unknown => {
      budget.payFor(value)
      return value
    }
    switch (only) {
      case "$lit": return copy(argument)
      case "$input": return copy(pointer(scope.input, String(argument)))
      case "$step": return copy(pointer(scope.steps, String(argument)))
      case "$error": return copy(scope.error)
      case "$concat": return joined(argument, scope, budget, depth)
      default: throw new Error(`${only} is not available in a flow patch`)
    }
  }
  budget.pay(1, keys.reduce((total, key) => total + Buffer.byteLength(key), 0))
  return Object.fromEntries(keys.map((key) => [key, fill(template[key], scope, budget, depth + 1)]))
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
 */
export function fillPath(path: string, scope: Scope, budget = new Budget()): string {
  const passing = budget.passing()
  let bytes = Buffer.byteLength(path.replace(PLACEHOLDER, ""))
  const filled = path.replace(PLACEHOLDER, (_, root: string, rest: string) => {
    const value = pointer(root === "input" ? scope.input : scope.steps, `/${rest.split(".").join("/")}`)
    passing.payFor(value)
    const piece = worded(value, MAX_TEXT - bytes, LONG_PATH).replaceAll("~", "~0").replaceAll("/", "~1")
    bytes += Buffer.byteLength(piece)
    if (bytes > MAX_TEXT) throw new Error(LONG_PATH)
    return piece
  })
  if (bytes > MAX_TEXT) throw new Error(LONG_PATH)
  budget.pay(1, bytes)
  return filled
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

/** Only granted services exist. A step that needs a missing one fails with "not granted". */
interface Capabilities {
  readonly task?: () => unknown
  readonly files?: (path: string) => string
  readonly terminal?: (step: Extract<Step, { run: "terminal.run" }>) => Promise<{ exit: number; log: string }>
}

class Refused extends Error {
  constructor(readonly code: RefusalCode, readonly detail: string) {
    super(code)
  }
}

interface Admitted {
  readonly call: Call
  readonly flow: FlowSpec
  readonly capabilities: Capabilities
}

/** An admitted call, offered to the action of its execution. `conflict` refuses it without an outcome. */
interface Offer extends Admitted {
  readonly digest: string
  readonly conflict: PromiseWithResolvers<never>
}

export interface RunnerOptions {
  readonly home: string
  readonly send: (message: Out) => void
}

export interface Runner {
  readonly receive: (message: unknown) => void
  readonly close: () => Promise<void>
}

function parseCall(message: Record<string, unknown>): Call | null {
  const { execution, instance, surface, hash, flow, base, seq, workspace } = message
  const ok = typeof execution === "string" && /^[0-9a-f]{64}$/.test(execution) && typeof instance === "string" &&
    instance.length <= 256 && typeof surface === "string" && ID.test(surface) && typeof hash === "string" &&
    /^[0-9a-f]{64}$/.test(hash) && typeof flow === "string" && ID.test(flow) && Number.isSafeInteger(base) &&
    Number.isSafeInteger(seq) && (workspace === null || workspace === undefined || typeof workspace === "string")
  if (!ok) return null
  // An input of null stays null, so a schema that wants an object refuses it.
  return {
    t: "call", execution, instance, surface, hash, flow, base: base as number, seq: seq as number,
    input: Object.hasOwn(message, "input") ? message.input : {}, task: message.task ?? null,
    workspace: (workspace as string | null | undefined) ?? null
  }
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
  const { home, send } = options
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

  const offer = (execution: string): PromiseWithResolvers<Offer> => {
    const slot = offers.get(execution) ?? Promise.withResolvers<Offer>()
    offers.set(execution, slot)
    return slot
  }

  const ask = (execution: string, step: Extract<Step, { run: "terminal.run" }>): Promise<AnswerMessage> => {
    // Nobody sees a question once the app has gone. It is never answered, so the action ends with
    // the runtime, stores nothing and asks again only if the same call comes to a restarted runner.
    if (closing.signal.aborted) return never<AnswerMessage>()
    const key = `${execution}\n${step.id}`
    const slot = answers.get(key) ?? Promise.withResolvers<AnswerMessage>()
    answers.set(key, slot)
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
   */
  const bind = (execution: string, questions: readonly string[], step: string, results: Readonly<Record<string, unknown>>): void => {
    const at = questions.indexOf(step)
    if (at < 0) return
    const digest = sha256(JSON.stringify(results))
    const before = askedOf(execution, questions)
    if (Object.hasOwn(before, step)) {
      if (before[step] !== digest) throw new Error(CHANGED)
      return
    }
    // This run already bound every earlier question, so a new one comes right after them in the record.
    if (Object.keys(before).length !== at) throw new Error(UNSURE)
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

  const capabilitiesOf = (call: Call, granted: ReadonlySet<string>): Capabilities => ({
    ...(granted.has("task.read") ? { task: () => call.task } : {}),
    ...(granted.has("files.read") && call.workspace !== null
      ? { files: (path: string) => readInside(call.workspace as string, path) }
      : {}),
    ...(granted.has("terminal.run") ? {
      terminal: async (step: Extract<Step, { run: "terminal.run" }>) => {
        const answer = await ask(call.execution, step)
        if (!answer.approved) throw new Error(answer.reason ?? "You declined the command.")
        return { exit: exitOf(answer.exit), log: answer.log ?? "" }
      }
    } : {})
  })

  /**
   * Runs the declared steps and answers with an outcome, so every real end is stored. The outcome
   * names the digest of its call, so a replay answers only that call.
   */
  const perform = async ({ call, flow, capabilities, digest }: Offer): Promise<string> => {
    const results: Record<string, unknown> = {}
    const questions = flow.steps.slice(1).filter((step) => step.run === "terminal.run").map((step) => step.id)
    let failure: string | null = null
    for (const step of flow.steps) {
      try {
        if (step.run === "task.read") {
          if (capabilities.task === undefined) throw new Error("task.read is not granted.")
          results[step.id] = { task: capabilities.task() }
        } else if (step.run === "files.read") {
          if (capabilities.files === undefined) throw new Error("files.read is not granted or there is no repository.")
          const text = capabilities.files(step.path)
          results[step.id] = { text, bytes: Buffer.byteLength(text) }
        } else {
          if (capabilities.terminal === undefined) throw new Error("terminal.run is not granted.")
          bind(call.execution, questions, step.id, results)
          const { exit, log } = await capabilities.terminal(step)
          results[step.id] = { exit, log }
          const shown = step.command.join(" ")
          // `allowFailure` accepts an ordinary non-zero exit. A command without an exit code never passes.
          if (exit < 0) throw new Error(`${shown} ended without an exit code.`)
          if (exit !== 0 && !step.allowFailure) throw new Error(`${shown} exited with code ${exit}.`)
        }
      } catch (error) {
        failure = (error instanceof Error ? error.message : "The step failed.").slice(0, MAX_ERROR)
        break
      }
    }
    const scope: Scope = { input: call.input, steps: results, error: failure ?? "" }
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
    return Buffer.byteLength(text) > MAX_RESULT ? JSON.stringify({ ok: false, patch: [], reason: LARGE, digest }) : text
  }

  /**
   * The action body. The engine enters it only for an execution without a stored outcome. A call
   * whose digest differs from the execution's is refused without an outcome, so the execution stays
   * open for its own call. Interrupted, it returns nothing, so nothing is stored.
   */
  const enter = async (execution: string, digest: string, interrupted: AbortSignal): Promise<string> => {
    const stopped = new Promise<null>((done) => interrupted.addEventListener("abort", () => done(null), { once: true }))
    for (;;) {
      const slot = offer(execution)
      const found = await Promise.race([slot.promise, stopped])
      if (found === null || interrupted.aborted) return never<string>()
      if (found.digest !== digest) {
        if (offers.get(execution) === slot) offers.delete(execution)
        found.conflict.reject(new Refused("invalid_call", CONFLICT))
        continue
      }
      const deadline = AbortSignal.timeout(FLOW_MS)
      const late = new Promise<string>((done) => deadline.addEventListener("abort", () =>
        done(JSON.stringify({ ok: false, patch: [], reason: "The flow took longer than an hour.", digest })), { once: true }))
      return Promise.race([perform(found), late])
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
  const admit = (call: Call): Admitted => {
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
    const flow = source === undefined ? null : parseFlow(call.flow, new TextDecoder().decode(source))
    if (flow === null) throw new Refused("invalid_flow", `flows/${call.flow}.json is missing or invalid.`)
    const granted = new Set(locked.grants.filter((g): g is GrantName => (GRANTS as readonly string[]).includes(g)))
    const needs = (step: Step): GrantName => step.run
    const missing = flow.steps.map(needs).find((grant) => !granted.has(grant))
    if (missing !== undefined) throw new Refused("not_granted", `${missing} is not granted to this layout.`)
    if (!fits(flow.input, call.input)) throw new Refused("invalid_input", "The flow's input does not fit its schema.")
    return { call, flow, capabilities: capabilitiesOf(call, granted) }
  }

  const run = async (call: Call, digest: string): Promise<void> => {
    let admitted: Admitted
    try {
      admitted = admit(call)
    } catch (error) {
      const refused = error instanceof Refused ? error : new Refused("invalid_call", "The call was refused.")
      send({ t: "refused", execution: call.execution, code: refused.code, detail: refused.detail })
      return
    }
    const conflict = Promise.withResolvers<never>()
    const slot = offer(call.execution)
    slot.resolve({ ...admitted, digest, conflict })
    try {
      const text = await Promise.race([
        runtime.runPromise(Effect.scoped(
          SurfaceFlowV1.execute({ execution: call.execution, digest }, { executionId: call.execution })
        )),
        conflict.promise
      ])
      const outcome: unknown = JSON.parse(text)
      if (!isObject(outcome) || typeof outcome.ok !== "boolean" || !Array.isArray(outcome.patch)) throw new Error("bad outcome")
      // A stored end answers only the call that produced it.
      if (outcome.digest !== digest) throw new Refused("invalid_call", CONFLICT)
      forget(call.execution)
      send({
        t: "done", execution: call.execution, ok: outcome.ok, patch: outcome.patch,
        ...(typeof outcome.reason === "string" ? { reason: outcome.reason } : {})
      })
    } catch (error) {
      if (error instanceof Refused) {
        send({ t: "refused", execution: call.execution, code: error.code, detail: error.detail })
      } else if (!closing.signal.aborted) {
        send({ t: "refused", execution: call.execution, code: "engine_failed", detail: "The flow engine failed. Nothing was applied." })
      }
    } finally {
      if (offers.get(call.execution) === slot) offers.delete(call.execution)
      for (const key of [...answers.keys()]) if (key.startsWith(`${call.execution}\n`)) answers.delete(key)
    }
  }

  const receive = (message: unknown): void => {
    if (closing.signal.aborted || !isObject(message)) return
    if (message.t === "call") {
      const call = parseCall(message)
      if (call === null) {
        const execution = typeof message.execution === "string" ? message.execution : ""
        send({ t: "refused", execution, code: "invalid_call", detail: "The call is malformed." })
        return
      }
      const digest = sha256(JSON.stringify(call))
      // A repeated call while the first still runs joins it. After it ends, the engine replays.
      // Another call with the same id is refused at once.
      const running = active.get(call.execution)
      if (running !== undefined) {
        if (running.digest !== digest) send({ t: "refused", execution: call.execution, code: "invalid_call", detail: CONFLICT })
        return
      }
      const work = run(call, digest).finally(() => active.delete(call.execution))
      active.set(call.execution, { work, digest })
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
  return { receive, close }
}

/**
 * The execution id of a line that is too long to read, if its start names one. Only a call can be
 * that long, and its keys may come in any order, so only an answer is told apart.
 */
export function longCall(start: string): string | null {
  if (/"t"\s*:\s*"answer"/.test(start)) return null
  return /"execution"\s*:\s*"([0-9a-f]{64})"/.exec(start)?.[1] ?? null
}

/** `main.ts surfaces`: JSON lines on standard input and output until the app closes the input. */
export async function serveSurfaces(home: string): Promise<void> {
  const send = (message: Out): void => void process.stdout.write(`${JSON.stringify(message)}\n`)
  const runner = await openRunner({ home, send })
  // A call that is too long is refused by its id, so the app never waits for it.
  const tooLong = (start: string): void => {
    const execution = longCall(start.slice(0, 4096))
    if (execution !== null) send({ t: "refused", execution, code: "invalid_call", detail: "The call is larger than 1 MiB." })
  }
  const decoder = new TextDecoder()
  let buffer = ""
  // Set while the rest of a line that was too long is still arriving.
  let skipping = false
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true })
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      if (skipping) {
        skipping = false
        continue
      }
      if (Buffer.byteLength(line) > MAX_LINE) {
        tooLong(line)
        continue
      }
      try {
        runner.receive(JSON.parse(line))
      } catch {
        // A line that is not JSON says nothing.
      }
    }
    if (!skipping && Buffer.byteLength(buffer) > MAX_LINE) {
      tooLong(buffer)
      buffer = ""
      skipping = true
    } else if (skipping) {
      buffer = ""
    }
  }
  await runner.close()
  // The last answers must reach the app before the process exits.
  await new Promise<void>((done) => process.stdout.write("", () => done()))
}
