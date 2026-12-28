/**
 * Which model does what.
 *
 * A role names a kind of work and an ordered list of models from different providers. The router gives
 * the first one that can work now. When a provider fails, the router remembers for how long, and the
 * work moves to the next one. A person never picks a model to get started, and can pin one at any time.
 */
import type { AgentPort } from "./agents/port.ts"
import type { Store } from "./store.ts"
import type { AgentRow, Fault, Route, Use } from "./wire.ts"

const MINUTE = 60_000
/** How long a provider rests after a fault, when it does not say itself. */
const REST: Partial<Record<Fault, number>> = { limit: 15 * MINUTE, busy: MINUTE, network: MINUTE / 2, crash: MINUTE / 2 }

/**
 * `model` is an exact id or a part of a name, because vendors rename models more often than we ship.
 * The order inside one role crosses providers early, so one outage never uses up the list.
 */
export const DEFAULT_ROUTES: Record<string, { title: string; use: Use[] }> = {
  talk: { title: "Talks to you", use: [{ agent: "claude", model: "haiku", effort: "low" }, { agent: "gemini", model: "hydrogen", effort: "low" }, { agent: "codex", model: "luna", effort: "low" }, { agent: "claude", model: "sonnet", effort: "low" }, { agent: "opencode", model: "" }] },
  look: { title: "Reads and answers", use: [{ agent: "claude", model: "sonnet", effort: "medium" }, { agent: "gemini", model: "carbon", effort: "medium" }, { agent: "codex", model: "sol", effort: "medium" }, { agent: "cursor", model: "" }, { agent: "opencode", model: "" }] },
  build: { title: "Writes code", use: [{ agent: "claude", model: "opus", effort: "high" }, { agent: "codex", model: "sol", effort: "high" }, { agent: "gemini", model: "neon", effort: "high" }, { agent: "cursor", model: "" }, { agent: "opencode", model: "" }] },
  think: { title: "Plans and hard problems", use: [{ agent: "claude", model: "opus", effort: "xhigh" }, { agent: "codex", model: "astra", effort: "xhigh" }, { agent: "gemini", model: "neon", effort: "xhigh" }] },
  review: { title: "Checks the work", use: [{ agent: "codex", model: "astra", effort: "high" }, { agent: "claude", model: "opus", effort: "high" }, { agent: "gemini", model: "neon", effort: "high" }, { agent: "cursor", model: "" }] }
}
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

export type Pick = { port: AgentPort; use: Use }
export type NoPick = { why: string; /** When the first provider can work again. */ until?: number; /** True when nothing is left to wait for. */ spent?: boolean }

export class Router {
  readonly #ports: Map<string, AgentPort>
  readonly #timers = new Map<string, Timer>()
  readonly #looks = new Set<Promise<void>>()
  constructor(readonly store: Store, ports: readonly AgentPort[], readonly now: () => number = Date.now) {
    this.#ports = new Map(ports.map((p) => [p.id, p]))
    store.change((tx) => {
      for (const p of ports) if (!store.get("agent", p.id)) tx.put("agent", p.id, { name: p.name, at: now(), state: "checking", models: [] })
      for (const [id, r] of Object.entries(DEFAULT_ROUTES)) if (!store.get("route", id)?.pinned) tx.put("route", id, { title: r.title, use: r.use, pinned: false, at: now() })
    })
    for (const [id, row] of store.all("agent")) if (row.state === "cooling") this.#wake(id, row.until ?? now())
  }

  /** Asks every installed agent what it has. Each row is written as soon as it is known. */
  async detect(only?: string): Promise<void> {
    await Promise.all([...this.#ports.values()].filter((p) => only === undefined || p.id === only).map((p) => {
      const look: Promise<void> = this.#look(p).finally(() => { this.#looks.delete(look) })
      this.#looks.add(look)
      return look
    }))
  }
  async #look(p: AgentPort): Promise<void> {
    const found = await p.detect().catch((e): Omit<AgentRow, "at"> => ({ name: p.name, state: "missing", models: [], why: String(e?.message ?? e) }))
    const before = this.store.get("agent", p.id), cooling = found.state === "ready" && before?.state === "cooling" && (before.until ?? 0) > this.now()
    const row: AgentRow = { ...found, at: this.now(), ...(cooling ? { state: "cooling" as const, ...(before!.until ? { until: before!.until } : {}), ...(before!.why ? { why: before!.why } : {}) } : {}) }
    const { at: _, ...a } = row, { at: __, ...b } = before ?? row
    if (!before || !Bun.deepEquals(a, b)) this.store.change((tx) => tx.put("agent", p.id, row))
  }

  /** Like `pick`. While agents are still being looked for, it waits for them before it says that nobody can work. */
  async find(role: string, options: Parameters<Router["pick"]>[1]): Promise<Pick | NoPick> {
    for (;;) {
      const found = this.pick(role, options)
      if ("port" in found || this.#looks.size === 0) return found
      await Promise.race(this.#looks)
    }
  }

  route(role: string): Route { return this.store.get("route", role) ?? this.store.get("route", "build")! }

  /** The model of this provider that a name means, or undefined when it has none. */
  #model(row: AgentRow, wanted: string): AgentRow["models"][number] | undefined {
    const name = wanted.toLowerCase()
    return row.models.find((m) => m.id === wanted) ?? row.models.find((m) => m.id.toLowerCase().includes(name) || m.name.toLowerCase().includes(name))
  }

  /**
   * The first model of a role that can work now. `tried` holds what has failed already in this piece of
   * work. `not` puts one provider last, so that a review comes from somebody other than the author.
   */
  pick(role: string, options: { tried?: ReadonlySet<string>; not?: string; want?: Use } = {}): Pick | NoPick {
    const route = this.route(role), list = options.want ? [options.want, ...route.use] : [...route.use]
    if (options.not) list.sort((a, b) => Number(a.agent === options.not) - Number(b.agent === options.not))
    const why: string[] = []
    let until: number | undefined, spent = false
    for (const use of list) {
      const port = this.#ports.get(use.agent), row = this.store.get("agent", use.agent)
      if (!port || !row) continue
      if (row.state === "cooling") {
        const at = row.until ?? this.now()
        if (at > this.now()) { until = Math.min(until ?? at, at); why.push(`${row.name}: ${row.why ?? "resting"}`); continue }
      } else if (row.state !== "ready") { why.push(`${row.name}: ${row.why ?? row.state}`); continue }
      const model = this.#model(row, use.model)
      if (!model) { why.push(`${row.name} has no model named ${use.model}`); continue }
      if (options.tried?.has(`${use.agent} ${model.id}`)) { spent = true; continue }
      const effort = this.#effort(use.effort, model.efforts)
      return { port, use: { agent: use.agent, model: model.id, ...(effort ? { effort } : {}) } }
    }
    return { why: [...new Set(why)].join("\n") || "No model is set up for this.", ...(until === undefined ? { spent } : { until }) }
  }
  /** The wanted effort, or the highest one below it that the model has. */
  #effort(wanted: string | undefined, has: readonly string[]): string | undefined {
    if (wanted === undefined || has.length === 0) return undefined
    if (has.includes(wanted)) return wanted
    const at = EFFORTS.indexOf(wanted)
    return [...has].filter((e) => EFFORTS.indexOf(e) <= at).sort((a, b) => EFFORTS.indexOf(b) - EFFORTS.indexOf(a))[0] ?? has[0]
  }

  /** Remembers why a provider failed. Returns true when other work should avoid it for now. */
  failed(agent: string, fault: Fault, text: string, until?: number): boolean {
    const row = this.store.get("agent", agent)
    if (!row) return false
    if (fault === "signin" || fault === "missing") {
      this.store.change((tx) => tx.edit("agent", agent, { state: fault === "signin" ? "signedout" : "missing", why: text.slice(0, 200), at: this.now() }))
      return true
    }
    const rest = REST[fault]
    if (rest === undefined) return false
    // A crash is often about one task. It rests the provider only when it repeats at once.
    if (fault === "crash") { const last = this.#crash.get(agent) ?? 0; this.#crash.set(agent, this.now()); if (this.now() - last > MINUTE) return false }
    const end = Math.max(until ?? 0, this.now() + (until ? 0 : rest))
    this.store.change((tx) => tx.edit("agent", agent, { state: "cooling", until: end, why: WHY[fault] ?? text.slice(0, 200), at: this.now() }))
    this.#wake(agent, end)
    return true
  }
  readonly #crash = new Map<string, number>()

  /** Keeps how much of the plan's limit is gone, so that people see it before it ends. */
  used(agent: string, used: number): void {
    const row = this.store.get("agent", agent)
    if (row && Math.abs((row.used ?? 0) - used) >= 0.01) this.store.change((tx) => tx.edit("agent", agent, { used: Math.round(used * 100) / 100 }))
  }

  worked(agent: string): void {
    this.#crash.delete(agent)
    if (this.store.get("agent", agent)?.state === "cooling") this.#ready(agent)
  }
  #ready(agent: string): void {
    const row = this.store.get("agent", agent)
    if (row?.state !== "cooling") return
    const { until: _, why: __, ...rest } = row
    this.store.change((tx) => tx.put("agent", agent, { ...rest, state: "ready", at: this.now() }))
  }
  #wake(agent: string, at: number): void {
    clearTimeout(this.#timers.get(agent))
    // A timer holds at most 24.8 days. A longer rest wakes early, sees the time and rests again.
    const timer = setTimeout(() => { const row = this.store.get("agent", agent); if (row?.state === "cooling") (row.until ?? 0) > this.now() ? this.#wake(agent, row.until!) : this.#ready(agent) }, Math.min(Math.max(at - this.now(), 0), 2 ** 31 - 1))
    timer.unref()
    this.#timers.set(agent, timer)
  }

  set(role: string, use: Use[] | undefined): void {
    const d = DEFAULT_ROUTES[role]
    this.store.change((tx) => tx.put("route", role, { title: this.store.get("route", role)?.title ?? d?.title ?? role, use: use ?? d?.use ?? [], pinned: use !== undefined, at: this.now() }))
  }
  close(): void { for (const t of this.#timers.values()) clearTimeout(t) }
}
const WHY: Partial<Record<Fault, string>> = { limit: "The plan's limit is used up", busy: "Too busy right now", network: "Cannot be reached", crash: "Stopped unexpectedly" }

/** One sentence for a person about why work moved to another model. */
export function movedBecause(from: string, fault: Fault, to: string): string {
  const why: Record<Fault, string> = {
    limit: `${from} reached its limit`, busy: `${from} is too busy`, signin: `${from} is signed out`, missing: `${from} is not installed`, network: `${from} cannot be reached`,
    context: `${from} ran out of room`, model: `${from} does not have that model`, refused: `${from} refused`, stopped: `${from} was stopped`, crash: `${from} stopped unexpectedly`
  }
  return `${why[fault]}. ${to} continues.`
}
