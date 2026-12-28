/**
 * What is going on, what went wrong and where the time went.
 *
 * `watch` answers for the whole host and `trace` for one run. Both read what the store keeps anyway, so
 * nothing is recorded twice. Only the durations of operations and of the host's own pauses live in
 * memory, in arrays of counters: noting one costs a few nanoseconds and no memory.
 */
import { statSync } from "node:fs"
import type { Op } from "./ops.ts"
import type { Meter } from "./meter.ts"
import { fields } from "./schema.ts"
import type { Store } from "./store.ts"
import { isOver, type Item, type Json, type Run } from "./wire.ts"

/** Counts by size. Each step is 19 % wider than the one before, from 10 µs to 3 hours. */
const SIZES = 120, FIRST = 0.01, STEP = Math.log(2) / 4
export class Times {
  readonly counts = new Uint32Array(SIZES)
  count = 0; failed = 0
  add(ms: number, ok = true): void {
    this.count++; if (!ok) this.failed++
    this.counts[Math.min(Math.max(Math.ceil(Math.log(Math.max(ms, FIRST) / FIRST) / STEP), 0), SIZES - 1)]!++
  }
  /** The time that this part of all stayed under, at most 19 % too high. */
  at(part: number): number {
    if (this.count === 0) return 0
    let left = Math.ceil(this.count * part)
    for (let i = 0; i < SIZES; i++) if ((left -= this.counts[i]!) <= 0) return tidy(FIRST * Math.exp(i * STEP))
    return tidy(FIRST * Math.exp((SIZES - 1) * STEP))
  }
}
const tidy = (ms: number): number => Number(ms.toPrecision(3))
const middle = (sorted: number[], part: number): number | null => sorted.length === 0 ? null : sorted[Math.min(Math.ceil(sorted.length * part), sorted.length) - 1]!

const TICK = 1_000, HOUR = 3_600_000
export class Watch {
  readonly #ops = new Map<string, Times>()
  readonly #pauses = new Times()
  readonly #start = Date.now()
  readonly #timer: Timer
  constructor(readonly o: { store: Store; meter: Meter; file: string; version: string; clients: () => number }) {
    // A timer that comes late shows how long the host could not answer anybody.
    let due = performance.now() + TICK
    this.#timer = setInterval(() => { const now = performance.now(); this.#pauses.add(Math.max(now - due, 0)); due = now + TICK }, TICK)
    this.#timer.unref()
  }
  op(name: string, ms: number, ok: boolean): void { let t = this.#ops.get(name); if (!t) this.#ops.set(name, t = new Times()); t.add(ms, ok) }
  close(): void { clearInterval(this.#timer) }

  report(hours: number): Json {
    const { store, meter, file } = this.o, since = Date.now() - hours * HOUR, runs = store.all("run"), recent = runs.filter(([, r]) => (r.end ?? r.at) >= since)
    const count = (state: Run["state"]) => recent.filter(([, r]) => r.state === state).length, took = recent.filter(([, r]) => r.state === "done").map(([, r]) => r.end! - r.at).sort((a, b) => a - b)
    return {
      now: runs.filter(([, r]) => !isOver(r.state)).map(([run, r]) => ({ run, space: r.space, title: r.title, state: r.state, at: r.at, done: r.steps.filter((s) => isOver(s.state)).length, steps: r.steps.length, doing: r.steps.filter((s) => s.state === "working" || s.state === "waiting").map((s) => s.note ?? s.title) })),
      waiting: store.all("ask").filter(([, a]) => a.state === "open").map(([ask, a]) => ({ ask, space: a.space, title: a.title, at: a.at, ...(a.run ? { run: a.run } : {}) })),
      runs: { hours, done: count("done"), failed: count("failed"), stopped: count("stopped"), half: middle(took, 0.5), most: middle(took, 0.95) },
      failures: recent.filter(([, r]) => r.state === "failed").sort((a, b) => b[1].end! - a[1].end!).slice(0, 10).map(([run, r]) => { const s = r.steps.find((s) => s.state === "failed"); return { run, title: r.title, at: r.end!, step: s?.title ?? null, why: s?.note ?? r.note ?? null } }),
      turns: meter.totals(since) as unknown as Json,
      agents: store.all("agent").map(([agent, a]) => ({ agent, name: a.name, state: a.state, used: a.used ?? null, until: a.until ?? null, why: a.why ?? null })),
      host: {
        version: this.o.version, at: this.#start, clients: this.o.clients(), memory: process.memoryUsage.rss(), file: statSync(file, { throwIfNoEntry: false })?.size ?? 0,
        pause: { half: this.#pauses.at(0.5), most: this.#pauses.at(0.99) },
        ops: [...this.#ops].map(([op, t]) => ({ op, count: t.count, failed: t.failed, half: t.at(0.5), most: t.at(0.99) })).sort((a, b) => b.count * b.half - a.count * a.half).slice(0, 20)
      }
    }
  }

  #tools(scope: string): Item[] {
    const out: Item[] = []
    for (let before: number | undefined, page = 0; page < 5; page++) { const p = this.o.store.page(scope, before); out.unshift(...p.items.map((i) => i[2]).filter((i) => i.kind === "tool")); if (!p.more) break; before = p.items[0]![2].n }
    return out
  }

  /** One run as bars on a clock. `from` and `to` count in milliseconds from the start of the run. */
  trace(id: string, run: Run): Json {
    const { store } = this.o, zero = run.at, from = (at: number) => Math.max(at - zero, 0)
    const turns = store.db.query<{ scope: string; at: number; agent: string; model: string; first: number | null; ms: number; tin: number; tout: number; usd: number; fault: string | null }, [string, string]>("SELECT scope, at, agent, model, first, ms, tin, tout, usd, fault FROM turn WHERE scope >= ? AND scope < ? ORDER BY at").all(`${id}/`, `${id}0`)
    const end = run.end ?? Date.now()
    return {
      run: id, title: run.title, state: run.state, at: zero, ms: end - zero, usd: Math.round(turns.reduce((n, t) => n + t.usd, 0) * 10_000) / 10_000,
      steps: run.steps.map((s) => {
        const scope = `${id}/${s.id}`, tools = this.#tools(scope)
        const asks = store.all("ask").filter(([, a]) => a.run === id && a.step === s.id)
        return {
          step: s.id, title: s.title, state: s.state, needs: s.needs, from: s.at === undefined ? null : from(s.at), to: s.at === undefined ? null : from(s.end ?? end), note: s.note ?? null,
          turns: turns.filter((t) => t.scope === scope).map((t) => ({ from: from(t.at), to: from(t.at + t.ms), first: t.first, agent: t.agent, model: t.model, in: t.tin, out: t.tout, usd: t.usd, ...(t.fault ? { fault: t.fault } : {}) })),
          tools: tools.map((t) => ({ from: from(t.at), to: t.meta?.ms === undefined ? null : from(t.at + Number(t.meta.ms)), name: String(t.meta?.name ?? ""), title: String(t.meta?.title ?? "").slice(0, 200), ok: t.meta?.ok ?? null })),
          asks: asks.map(([, a]) => ({ from: from(a.at), to: a.done === undefined ? null : from(a.done), title: a.title, answer: a.answer ?? null }))
        }
      })
    } as unknown as Json
  }

  ops(find: (run: string) => Run): Op[] {
    return [
      { name: "watch", title: "Show what is going on", who: ["person", "talk", "outside"], reads: true, args: fields({ hours: { type: "number", minimum: 0, maximum: 8784 } }), about: "Everything about the host now and in the last hours: runs that work, questions that wait, failures with their reasons, what each model did and cost, the limits of each agent, and whether the host itself is well.", run: ({ hours = 24 }) => this.report(hours) },
      { name: "trace", title: "Show where the time went", who: ["person", "talk", "outside"], reads: true, args: fields({ run: { type: "string", description: "The run." } }, ["run"]), about: "One run on a clock: when each step, model turn, tool and question started and ended, with tokens, money and faults. Use it to say why a run was slow or failed.", run: ({ run }) => this.trace(run, find(run)) }
    ]
  }
}
