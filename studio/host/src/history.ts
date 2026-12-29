/**
 * Keeps the last requests of each task, so the person can read what they asked for earlier.
 * protocol/HISTORY.md defines the query, its answers and how long a request is kept.
 *
 *   const store = StateStore.open(options)
 *   const history = openHistory(store.db)     // before the first command
 *   const page = await history.read({ query: HISTORY_QUERY, args: { task, revision }, limit: 1 }, signal)
 *
 * How a request gets here
 * - Only a start or a revise launches an attempt, and each one makes one new revision. A trigger on the
 *   outbox copies the text of that launch, so the text commits with its command or neither does.
 * - The same trigger drops what is older than the last KEPT_REQUESTS revisions of that task.
 * - Nothing else runs for a command, and a snapshot, a delta and the pump never read this table.
 *
 * Who can read it
 * - Give this reader only to StudioServer, whose peers are all the authenticated person. Never pass it to an
 *   attachment, a prompt or the monitor. Errors hold fixed text only and never a request.
 * - The database belongs to one workspace of one owner. No query here can name another.
 */
import type { Database } from "bun:sqlite"
import { LIMITS, TASK_TABLE } from "./domain.ts"
import { StudioRefusal, type StudioReader } from "./server.ts"
import { StoreError } from "./store.ts"
import type { Json } from "./wire.ts"

export const HISTORY_CAPABILITY = "task.history"
export const HISTORY_QUERY = "task.request"
/** For each task, with the current request. The stored trigger holds this number, so a new one needs an upgrade. */
export const KEPT_REQUESTS = 32

const ROW_TABLE = "request"
const TASK = /^(?!(?:constructor|prototype)$)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/**
 * `text` is a JSON string as `->` returns it. SQLite can cut a plain value at U+0000, and JSON escapes that.
 * The names are fixed. An older host leaves them alone, and the trigger goes on recording under it.
 */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS studio_history (
    task TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), text TEXT NOT NULL,
    PRIMARY KEY (task, revision)) STRICT`,
  `CREATE TRIGGER IF NOT EXISTS studio_history_fixed BEFORE UPDATE ON studio_history BEGIN
    SELECT RAISE(ABORT, 'a kept request never changes');
  END`,
  `CREATE TRIGGER IF NOT EXISTS studio_history_keep AFTER INSERT ON studio_outbox WHEN NEW.kind = 'attempt' BEGIN
    INSERT INTO studio_history (task, revision, text)
      VALUES (NEW.input ->> '$.task', NEW.input ->> '$.revision', NEW.input -> '$.text');
    DELETE FROM studio_history
      WHERE task = (NEW.input ->> '$.task') AND revision <= (NEW.input ->> '$.revision') - ${KEPT_REQUESTS};
  END`
]
const INSTALLED = `SELECT count(*) AS total FROM sqlite_schema
  WHERE name IN ('studio_history', 'studio_history_fixed', 'studio_history_keep')`

/** What an earlier version still holds: the current request of each task, and those of launches that have not ended. */
const BACKFILL = [
  `INSERT OR IGNORE INTO studio_history (task, revision, text)
    SELECT name, body ->> '$.revision', body -> '$.text' FROM studio_row
    WHERE collection = '${TASK_TABLE}' AND body IS NOT NULL`,
  `INSERT OR IGNORE INTO studio_history (task, revision, text)
    SELECT input ->> '$.task', input ->> '$.revision', input -> '$.text' FROM studio_outbox
    WHERE kind IN ('attempt', 'review')`,
  // An old launch can outlive many revisions.
  `DELETE FROM studio_history WHERE revision <=
    (SELECT max(newer.revision) FROM studio_history AS newer WHERE newer.task = studio_history.task) - ${KEPT_REQUESTS}`
]

/** One statement, so the current revision and the kept text come from the same moment. */
const READ = `SELECT task.body ->> '$.revision' AS current, kept.text AS text
  FROM studio_row AS task LEFT JOIN studio_history AS kept ON kept.task = task.name AND kept.revision = ?
  WHERE task.collection = '${TASK_TABLE}' AND task.name = ? AND task.body IS NOT NULL`

/** Adds the table on the first start of this version, in one transaction, and returns the reader. */
export function openHistory(db: Database): StudioReader {
  db.transaction(() => {
    if (db.query<{ total: number }, []>(INSTALLED).get()?.total === SCHEMA.length) return
    for (const statement of [...SCHEMA, ...BACKFILL]) db.run(statement)
  }).immediate()

  return {
    capability: HISTORY_CAPABILITY,
    read: async ({ args, limit, query }) => {
      if (query !== HISTORY_QUERY) return null
      const { revision, task } = subjectOf(args)
      if (limit !== 1) throw new StudioRefusal("invalid_payload")
      const found = db.query<{ current: unknown; text: string | null }, [number, string]>(READ).get(revision, task)
      if (found === null) throw new StudioRefusal("not_found")
      if (!isRevision(found.current)) throw new StoreError("store_failed", "task revision")
      if (revision > found.current) throw new StudioRefusal("not_found")
      // The revision existed and its text is gone. No row says so, and nothing is guessed.
      if (found.text === null) return { rows: [] }
      return { rows: [{ table: ROW_TABLE, id: task, rev: revision, row: { revision, text: textOf(found.text) } }] }
    }
  }
}

const isRevision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0

/** Accepts an object with exactly these two fields. */
function subjectOf(args: Json): { readonly task: string; readonly revision: number } {
  if (typeof args === "object" && args !== null && !Array.isArray(args) && Object.keys(args).length === 2) {
    const { revision, task } = args
    if (typeof task === "string" && TASK.test(task) && isRevision(revision)) return { task, revision }
  }
  throw new StudioRefusal("invalid_payload")
}

/** Applies the rules of a request again. The parser's own message can quote the text, so it is dropped. */
function textOf(stored: string): string {
  let text: unknown
  try {
    text = JSON.parse(stored)
  } catch {
    text = null
  }
  const valid = typeof text === "string" && text.trim() !== "" && text.isWellFormed() &&
    Buffer.byteLength(text) <= LIMITS.textBytes
  if (!valid) throw new StoreError("store_failed", "history")
  return text as string
}
