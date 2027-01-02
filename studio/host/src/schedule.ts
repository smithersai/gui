/**
 * The host's side of one scheduling round. It turns the queue into numbers that name nobody and turns the
 * answer back into entries. It makes no choice of its own.
 */
import type { Round } from "./cloud-schedule.ts";

interface Queued {
  readonly launch: { readonly task: string };
}

export interface Snapshot<T extends Queued> {
  /** All that the sandbox sees. A task number means nothing outside this round. */
  readonly round: Round;
  /** The entry behind each position of `round.queue`. */
  readonly queue: readonly T[];
}

/**
 * Describes the waiting work in outbox order and leaves out only what no fair choice can reach. An idle task
 * goes before every busy one, so at most `slots` idle tasks matter. One task never gets more than `slots`
 * entries. `shares` holds the running work of each task.
 */
export function snapshotOf<T extends Queued>(
  waiting: readonly T[],
  shares: ReadonlyMap<string, number>,
  slots: number,
): Snapshot<T> {
  const tasks = new Map<string, { readonly index: number; kept: number }>();
  const busy: number[] = [];
  const numbers: number[] = [];
  const queue: T[] = [];
  let idle = 0;
  for (const entry of waiting) {
    const { task } = entry.launch;
    let seen = tasks.get(task);
    if (seen === undefined) {
      const share = shares.get(task) ?? 0;
      if (share === 0 && idle >= slots) continue;
      if (share === 0) idle++;
      seen = { index: busy.length, kept: 0 };
      tasks.set(task, seen);
      busy.push(share);
    }
    if (seen.kept >= slots) continue;
    seen.kept++;
    numbers.push(seen.index);
    queue.push(entry);
  }
  return { round: { slots, busy, queue: numbers }, queue };
}

/**
 * Returns the chosen entries in the order of the reply. Returns null unless the reply names exactly as many
 * different positions as the round can fill.
 */
export function chosenFrom<T extends Queued>({ queue, round }: Snapshot<T>, reply: unknown): readonly T[] | null {
  if (!Array.isArray(reply) || reply.length !== Math.min(round.slots, queue.length)) return null;
  const chosen = new Set<T>();
  // Counting the positions also visits a hole, which reads as undefined and is refused.
  for (let at = 0; at < reply.length; at++) {
    const index: unknown = reply[at];
    const entry = typeof index === "number" && Number.isSafeInteger(index) ? queue[index] : undefined;
    if (entry === undefined || chosen.has(entry)) return null;
    chosen.add(entry);
  }
  return [...chosen];
}
