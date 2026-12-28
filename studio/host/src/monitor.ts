/**
 * The local record of what the host did. One JSON object per line, for a person who asks why
 * something is slow, stuck or refused.
 *
 *   {"at":1767000000000,"event":"launch.ended","run":"a1","task":"t1","flow":"attempt","code":"candidate","ms":8123}
 *
 * It holds identifiers, fixed codes and durations. Requests, prompts, replies, source, paths, names,
 * addresses and tokens never enter it, because every text value must match one narrow pattern. The
 * file stays on this computer. Nothing here opens a connection.
 */
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"

export const MAX_LOG_BYTES = 4 * 1024 * 1024
const FILE = "host.jsonl"
const OLDER = "host.1.jsonl"
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export type Detail = Readonly<Record<string, string | number | boolean | null | undefined>>

export interface Totals {
  readonly events: number
  readonly faults: number
  /** Lines that could not be written. A full disk stops the log and never the work. */
  readonly dropped: number
}

export interface Monitor {
  readonly record: (event: string, detail?: Detail) => void
  readonly fault: (where: string, code: string) => void
  readonly totals: () => Totals
}

/** Replaces a value that could carry private text, so a careless caller cannot leak it. */
const safe = (value: string | number | boolean | null): string | number | boolean | null =>
  typeof value === "string" && !SAFE.test(value) ? "withheld" : value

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
    fault: (where, code) => {
      faults += 1
      record("fault", { where, code })
    },
    totals: () => ({ events, faults, dropped })
  }
}
