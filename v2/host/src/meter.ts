/** What every turn and every operation cost: time, tokens, money and how it ended. Kept in the host's own file. */
import type { Store } from "./store.ts"
import type { Fault } from "./wire.ts"

export type Turn = { role: string; agent: string; model: string; scope: string; at: number; first?: number; end: number; in: number; out: number; usd: number; fault?: Fault }
export class Meter {
  constructor(readonly store: Store) {
    store.db.run(`CREATE TABLE IF NOT EXISTS turn (at INTEGER NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, scope TEXT NOT NULL,
      first INTEGER, ms INTEGER NOT NULL, tin INTEGER NOT NULL, tout INTEGER NOT NULL, usd REAL NOT NULL, fault TEXT) STRICT`)
    store.db.run("CREATE INDEX IF NOT EXISTS turn_at ON turn (at)")
  }
  turn(t: Turn): void {
    this.store.db.query("INSERT INTO turn VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(t.at, t.role, t.agent, t.model, t.scope, t.first === undefined ? null : t.first - t.at, t.end - t.at, t.in, t.out, t.usd, t.fault ?? null)
  }
  /** Totals for each role and model since a time. `first` is the median wait for the first word, in milliseconds. */
  totals(since: number): { role: string; agent: string; model: string; turns: number; failed: number; first: number | null; ms: number; in: number; out: number; usd: number }[] {
    return this.store.db.query<any, [number]>(`WITH t AS (SELECT *, row_number() OVER (PARTITION BY role, agent, model ORDER BY first) r, count(first) OVER (PARTITION BY role, agent, model) c FROM turn WHERE at >= ?)
      SELECT role, agent, model, count(*) turns, count(fault) failed, max(CASE WHEN first IS NOT NULL AND r = (count_all - c) + (c + 1) / 2 THEN first END) first, cast(avg(ms) AS INTEGER) ms, sum(tin) "in", sum(tout) "out", round(sum(usd), 4) usd
      FROM (SELECT t.*, count(*) OVER (PARTITION BY role, agent, model) count_all FROM t) GROUP BY role, agent, model ORDER BY turns DESC`).all(since)
  }
}
