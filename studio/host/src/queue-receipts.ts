/**
 * Proves which ticket an accepted queue command got, and how the last message left the queue of a task. A caller that
 * looks again later can then tell a message that went out from one that was discarded or replaced.
 *
 *   const store = StateStore.open(options)
 *   const receipts = openQueueReceipts(store.db)     // before the first command
 *   const ticket = receipts.ticket(reply.run, reply.seq)
 *   const last = receipts.departure(task)
 *
 * How a receipt gets here
 * - Triggers write it inside the commit that changes the task, so both become durable or neither does. Nothing polls,
 *   and nothing is worked out later from two states that somebody happened to read.
 * - A receipt needs two facts from that one commit. The stored reply names the command, and the row of the task shows
 *   the change that only this command makes. If they do not fit together, there is no receipt.
 * - The words of a message are never read, compared or copied. Neither are the text and the files of a task.
 *
 * What is kept
 * - The ticket of an accepted `task.queue` or `task.replace_queued`, for exactly as long as the reply to it. A repeat of
 *   the command gets that reply and so the same ticket, also when the message is gone.
 * - The one latest departure of each task, without a time limit. A departure that cannot be proven still removes the one
 *   before it, because that is no longer the latest.
 * - Nothing from before the first start of this version. What was not recorded then is missing and never guessed.
 *
 * How it is installed
 * - The first start of this version adds both tables and their triggers in one transaction. Later starts change nothing.
 * - If its own names exist in any other form, it refuses with "schema_unsupported" and leaves everything as it was. That
 *   database can have missed a commit, so nothing in it is proof, and this code never repairs or drops it.
 * - Every other object is ignored, also when its name begins in the same way.
 *
 * This decides nothing about a task. The task rules, the replies and the rows are the same with and without it, and an
 * older host opens the same file and goes on recording. Both lookups check no permission, so ask only about a task that
 * the caller may see.
 */
import type { Database } from "bun:sqlite"
import { TASK_TABLE } from "./domain.ts"
import { StoreError } from "./store.ts"

/** `advanced` means that this message made the next revision. The other two mean that it left and never ran. */
export const DEPARTURES = ["advanced", "discarded", "replaced"] as const

export interface Departure {
  /** The ticket of the message that left. */
  readonly id: string
  readonly outcome: (typeof DEPARTURES)[number]
  /** The revision that the message waited in. An advanced one made the revision after it. */
  readonly revision: number
}

export interface QueueReceipts {
  /** The ticket that the command at this journal position gave its message. Null when there is no proof. */
  readonly ticket: (task: string, seq: number) => string | null
  /** The message that left the queue of this task last. A message that waits or is held has not left. */
  readonly departure: (task: string) => Departure | null
}

/**
 * A task row changes at most once in a commit, after the reply was written, and its `rev` is the position of that reply.
 * `nodeId` is the name of the flow in catalog.ts that ran.
 *
 * The store writes rows with an upsert, and SQLite then ignores OR REPLACE and OR IGNORE inside a trigger. A conflict
 * would refuse the person's command, so the old departure is deleted before the new one is added. For the same reason
 * no CHECK guards the values. The lookups do that.
 *
 * SQLite keeps this text, and a later start knows its own objects by it. Any change here needs an upgrade.
 */
const SCHEMA = [
  "CREATE TABLE studio_queue_ticket (seq INTEGER PRIMARY KEY, task TEXT NOT NULL, ticket TEXT NOT NULL) STRICT",
  `CREATE TABLE studio_queue_departure (
    task TEXT PRIMARY KEY, ticket TEXT NOT NULL, outcome TEXT NOT NULL, revision INTEGER NOT NULL) STRICT`,
  `CREATE TRIGGER studio_queue_accept AFTER UPDATE ON studio_row
    WHEN NEW.collection = '${TASK_TABLE}' AND (NEW.body ->> '$.queued.id') IS NOT NULL
      AND (NEW.body ->> '$.queued.id') IS NOT (OLD.body ->> '$.queued.id') BEGIN
    INSERT INTO studio_queue_ticket (seq, task, ticket)
      SELECT seq, NEW.name, NEW.body ->> '$.queued.id' FROM studio_reply
      WHERE seq = NEW.rev AND (receipt ->> '$.nodeId') IN ('task/queue', 'task/replace_queued');
  END`,
  `CREATE TRIGGER studio_queue_expire AFTER DELETE ON studio_reply BEGIN
    DELETE FROM studio_queue_ticket WHERE seq = OLD.seq;
  END`,
  `CREATE TRIGGER studio_queue_depart AFTER UPDATE ON studio_row
    WHEN NEW.collection = '${TASK_TABLE}' AND (OLD.body ->> '$.queued.id') IS NOT NULL
      AND (OLD.body ->> '$.queued.id') IS NOT (NEW.body ->> '$.queued.id') BEGIN
    DELETE FROM studio_queue_departure WHERE task = NEW.name;
    INSERT INTO studio_queue_departure (task, ticket, outcome, revision)
      SELECT NEW.name, OLD.body ->> '$.queued.id', outcome, OLD.body ->> '$.revision'
      FROM (
        SELECT CASE receipt ->> '$.nodeId'
          WHEN 'task/report' THEN 'advanced'
          WHEN 'task/unqueue' THEN 'discarded'
          WHEN 'task/replace_queued' THEN 'replaced'
        END AS outcome FROM studio_reply WHERE seq = NEW.rev)
      WHERE (outcome = 'replaced') = ((NEW.body ->> '$.queued.id') IS NOT NULL)
        AND (NEW.body ->> '$.revision') = (OLD.body ->> '$.revision') + (outcome = 'advanced')
        AND (outcome <> 'advanced' OR (OLD.body ->> '$.queued.held') = 0);
  END`
]
/** Exactly the names above. SQLite does not tell upper case from lower case in a name. */
const INSTALLED = `SELECT sql FROM sqlite_schema WHERE name COLLATE NOCASE IN (
  'studio_queue_ticket', 'studio_queue_departure', 'studio_queue_accept', 'studio_queue_expire', 'studio_queue_depart')`

const TICKET = "SELECT ticket FROM studio_queue_ticket WHERE seq = ? AND task = ?"
const DEPARTURE = "SELECT ticket AS id, outcome, revision FROM studio_queue_departure WHERE task = ?"

/** The same rule as for every id in domain.ts. Anything with a space, a slash, a quote or a line break is refused. */
const ID = /^(?!(?:constructor|prototype)$)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const isTicket = (value: unknown): value is string => typeof value === "string" && ID.test(value)
const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0

/**
 * Installs the receipts when none of their names exist, and otherwise accepts only exactly this version. A stored value
 * that breaks the rules of a receipt reads as no proof and is never repeated.
 */
export function openQueueReceipts(db: Database): QueueReceipts {
  db.transaction(() => {
    const held = db.query<{ sql: string | null }, []>(INSTALLED).all().map(({ sql }) => sql ?? "")
    if (held.length === 0) {
      for (const statement of SCHEMA) db.run(statement)
    } else if (held.sort().join("\n") !== [...SCHEMA].sort().join("\n")) {
      throw new StoreError("schema_unsupported", "queue receipts")
    }
  }).immediate()

  return {
    ticket: (task, seq) => {
      if (!isPositive(seq)) return null
      const found = db.query<{ ticket: unknown }, [number, string]>(TICKET).get(seq, task)?.ticket
      return isTicket(found) ? found : null
    },
    departure: (task) => {
      const found = db.query<{ id: unknown; outcome: unknown; revision: unknown }, [string]>(DEPARTURE).get(task)
      const outcome = DEPARTURES.find((known) => known === found?.outcome)
      if (found === null || outcome === undefined || !isTicket(found.id) || !isPositive(found.revision)) return null
      return { id: found.id, outcome, revision: found.revision }
    }
  }
}
