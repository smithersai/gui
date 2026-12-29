/**
 * The local record of what the host did. One JSON object per line, for a person who asks why
 * something is slow, stuck or refused.
 *
 *   {"at":1767000000000,"event":"launch.ended","run":"a1","task":"t1","flow":"attempt","code":"candidate","ms":8123}
 *
 * It holds identifiers, fixed codes and durations. Requests, prompts, replies, source, paths, names,
 * addresses and tokens never enter it, because every text value must match one narrow pattern. The
 * file stays on this computer. Nothing here opens a connection. MONITORING.md explains how to read it.
 */
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"

export const MAX_LOG_BYTES = 4 * 1024 * 1024
const FILE = "host.jsonl"
const OLDER = "host.1.jsonl"
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
/** Stricter than SAFE for the fields of a model request, because none of them may hold a slash. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const CODE = /^[a-z_]{1,40}$/

export type Detail = Readonly<Record<string, string | number | boolean | null | undefined>>

/**
 * How one call to a model client ended.
 * - `answered` An answer came back and the host proved its model and effort.
 * - `not_sent` The call ended before the prompt was handed over.
 * - `lost`     The client had the prompt and gave no accepted answer. The prompt may have left.
 * - `rejected` An answer came back and the host did not accept it.
 * - `unknown`  The client failed after it was admitted and did not say whether the prompt left.
 */
export type RequestOutcome = "answered" | "not_sent" | "lost" | "rejected" | "unknown"

/** One call to a model client. `task` and `run` are the ones of its launch. */
export interface ModelRequest {
  readonly task: string
  readonly run: string
  readonly revision: number
  readonly role: "builder" | "alternate" | "reviewer"
  /** The route that the task or the requirement names. */
  readonly requestedRoute: string
  /** The route that this call went to. */
  readonly selectedRoute: string
  /** Why the requested route did not do the work. Only an alternate has one. */
  readonly reason?: string
  /** What this call asked of the selected route. */
  readonly model: string
  readonly effort: string
  /** Present together, and only when `outcome` is "answered". */
  readonly servedModel?: string
  readonly servedEffort?: string
  readonly outcome: RequestOutcome
  /** Present unless `outcome` is "answered". */
  readonly code?: string
  readonly ms: number
}

export interface Totals {
  readonly events: number
  readonly faults: number
  /** Lines that could not be written. A full disk stops the log and never the work. */
  readonly dropped: number
}

export interface Monitor {
  readonly record: (event: string, detail?: Detail) => void
  /** Records the listed fields as one `model.request` line and ignores every other field. */
  readonly request: (request: ModelRequest) => void
  readonly fault: (where: string, code: string) => void
  readonly totals: () => Totals
}

/** Replaces a value that could carry private text, so a careless caller cannot leak it. */
const safe = (value: string | number | boolean | null): string | number | boolean | null =>
  typeof value === "string" && !SAFE.test(value) ? "withheld" : value
const only = (pattern: RegExp, value: string | undefined): string | undefined =>
  value === undefined || pattern.test(value) ? value : "withheld"

/** Opens `directory/host.jsonl`. It keeps one older file, so the log never exceeds twice the limit. */
export function openMonitor(directory: string, now: () => number = Date.now, limit = MAX_LOG_BYTES): Monitor {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const file = join(directory, FILE)
  let size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
  let events = 0
  let faults = 0
  let dropped = 0

  const record = (event: string, detail: Detail = {}): void => {
    const line: Record<string, unknown> = { at: now(), event: safe(event) }
    for (const [name, value] of Object.entries(detail)) if (value !== undefined) line[name] = safe(value)
    const text = `${JSON.stringify(line)}\n`
    events += 1
    try {
      if (size + text.length > limit && size > 0) {
        renameSync(file, join(directory, OLDER))
        size = 0
      }
      appendFileSync(file, text, { mode: 0o600 })
      size += text.length
    } catch {
      dropped += 1
    }
  }
  return {
    record,
    request: (request) => record("model.request", {
      task: only(NAME, request.task), run: only(NAME, request.run), revision: request.revision,
      role: only(CODE, request.role),
      requestedRoute: only(NAME, request.requestedRoute), selectedRoute: only(NAME, request.selectedRoute),
      reason: only(CODE, request.reason),
      model: only(NAME, request.model), effort: only(NAME, request.effort),
      servedModel: only(NAME, request.servedModel), servedEffort: only(NAME, request.servedEffort),
      outcome: only(CODE, request.outcome), code: only(CODE, request.code), ms: request.ms
    }),
    fault: (where, code) => {
      faults += 1
      record("fault", { where, code })
    },
    totals: () => ({ events, faults, dropped })
  }
}
