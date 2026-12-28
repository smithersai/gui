/** What a coding agent is to the host. Each adapter turns one vendor's protocol into this. */
import type { AgentRow, Fault } from "../wire.ts"

export type AgentEvent =
  /** A new message of the agent begins. The words before it are complete. */
  | { t: "part" }
  | { t: "text"; s: string }
  | { t: "think"; s: string }
  | { t: "tool"; id: string; name: string; title: string }
  | { t: "out"; id: string; s: string }
  | { t: "end"; id: string; ok: boolean; s: string }
  | { t: "ref"; ref: string }
  | { t: "spent"; in: number; out: number; usd?: number }
  /** `used` is a fraction from 0 to 1. `until` is when the window starts again. */
  | { t: "limit"; used?: number; until?: number }

export type TurnEnd =
  | { ok: true; text: string }
  | { ok: false; fault: Fault; text: string; until?: number }

/** A tool call that the agent may not make alone. `true` lets it run once. `held` says that the agent's own sandbox holds the call. */
export type Approve = (call: { tool: string; title: string; input: unknown; held?: boolean }, signal: AbortSignal) => Promise<boolean>

export type Open = {
  cwd: string
  model: string
  effort?: string
  /** `none` gives the agent no tools of its own. `read` cannot change a file. `write` can change files under `cwd`. */
  hands: "none" | "read" | "write"
  system?: string
  /** A reference from an earlier `ref` event. The agent keeps what it knew. */
  resume?: string
  mcp?: { url: string; token: string }
  approve: Approve
}

export interface Session {
  /** Runs one turn. It never throws: every way to end is a TurnEnd. One turn at a time. */
  turn(input: string, on: (event: AgentEvent) => void, signal: AbortSignal): Promise<TurnEnd>
  /** Adds words to the turn that runs now. Returns false when the agent cannot take them. */
  steer(text: string): boolean
  readonly alive: boolean
  close(): void
}

export interface AgentPort {
  readonly id: string
  readonly name: string
  /** True when the host puts the whole agent in its own sandbox, because the agent has none. */
  readonly fenced: boolean
  /** Asks the installed program what it can do. It never spends tokens. */
  detect(): Promise<Omit<AgentRow, "at">>
  open(options: Open): Promise<Session>
}

/** Why `open` failed. */
export class AgentFault extends Error {
  override readonly name = "AgentFault"
  constructor(readonly fault: Fault, text: string, readonly until?: number) { super(text) }
}

const SIGNS: readonly (readonly [Fault, RegExp])[] = [
  ["context", /prompt is too long|context (window|length)|maximum context|too many tokens|contextWindowExceeded/i],
  ["signin", /\b401\b|unauthori[sz]ed|authenticat|not logged in|log ?in\b|sign ?in\b|invalid api key|oauth|credentials|api key/i],
  ["limit", /usage limit|hit your .{0,24}limit|limit reached|quota|\b429\b|rate.?limit|resource.?exhausted|out of credits|credit balance|billing/i],
  ["busy", /overloaded|\b529\b|\b503\b|\b502\b|\b500\b|temporarily unavailable|at capacity|server error|try again later/i],
  ["model", /model.{0,48}(not found|does not exist|not (available|supported)|may not exist|no access)|unknown model|invalid model|issue with the selected model/i],
  ["network", /ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|network|fetch failed|connection (error|failed|reset|refused)|socket hang up|disconnected|timed? ?out/i]
]
/** Reads a fault from words. Used only when the vendor gives no code. */
export function faultOf(text: string): Fault {
  for (const [fault, sign] of SIGNS) if (sign.test(text)) return fault
  return "crash"
}

/** Reads "resets 8pm", "resets at 1798516800" and "try again in 20s" from a limit message. */
export function untilOf(text: string, now = Date.now()): number | undefined {
  const epoch = /\b(1[7-9]\d{8})\b/.exec(text)
  if (epoch) return Number(epoch[1]) * 1000
  const wait = /(?:in|after) (\d+(?:\.\d+)?) ?(ms|s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text)
  if (wait) {
    const unit = wait[2]!.toLowerCase()
    return now + Number(wait[1]) * (unit === "ms" ? 1 : unit.startsWith("s") ? 1000 : unit.startsWith("m") ? 60_000 : 3_600_000)
  }
  const clock = /resets?(?: at)? (\d{1,2})(?::(\d{2}))? ?(am|pm)\b/i.exec(text)
  if (clock) {
    const at = new Date(now)
    at.setHours((Number(clock[1]) % 12) + (clock[3]!.toLowerCase() === "pm" ? 12 : 0), Number(clock[2] ?? 0), 0, 0)
    return at.getTime() <= now ? at.getTime() + 86_400_000 : at.getTime()
  }
  return undefined
}

/** One line that says what a tool call does, for any vendor's tool names. */
export function titleOf(tool: string, input: unknown): string {
  const x = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>
  const pick = (...keys: string[]) => { for (const k of keys) if (typeof x[k] === "string" && x[k] !== "") return (x[k] as string).split("\n", 1)[0]! }
  const file = pick("file_path", "filePath", "path", "notebook_path")
  const name = tool.replace(/^mcp__([^_]+(?:_[^_]+)*)__/, "$1 ")
  if (/^(bash|shell|exec|execute|terminal|run_shell)/i.test(tool)) return pick("command", "cmd") ?? name
  if (file !== undefined) return `${/^(read|view)/i.test(tool) ? "Read" : /^(write|create)/i.test(tool) ? "Write" : /^(edit|multiedit|notebookedit|patch|update)/i.test(tool) ? "Edit" : name} ${file}`
  if (tool === "SandboxNetworkAccess") return `Connect to ${pick("host") ?? "another computer"}`
  const about = pick("pattern", "query", "url", "description", "title", "goal", "text")
  return about === undefined ? name : `${name} ${about}`.slice(0, 200)
}
