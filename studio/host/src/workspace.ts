/**
 * One open workspace. This module connects the catalog, the flow engine and the operation ledger, and
 * gives the transport a ready StudioService. It adds no execution engine and no transport of its own.
 *
 *   const store = StateStore.open({ directory, outside, workspace, owner });
 *   const workspace = await openWorkspace({ store, directory, credentials, person, resolve, rows, readBlob, enact });
 *   const server = await StudioServer.start({ service: workspace.service, tokens, socket, assets });
 *   workspace.onCommit(() => server.publish());
 *   workspace.start();
 *   // Later
 *   await server.stop();
 *   if (await workspace.close()) store.close();
 *
 * What the caller guarantees
 * - It holds an exclusive host lease for `directory` before opening and until the process ends. An
 *   admission by any earlier incarnation is then known to belong to a host that is gone.
 * - `directory` is the private directory that `store` was opened in.
 * - `rows` hold public values only. `configure` replaces them, for example when HEAD moves.
 * - `enact` follows the contract in flows.ts. An attempt must await `channel.acknowledge()` after its
 *   authenticated worker has read the scope. Without that its candidate is refused.
 *
 * How work moves
 * - Every launch comes from the durable outbox and runs through StudioFlows. It leaves the outbox only
 *   after its final report is committed, so a crash at any point repeats the delivery and not the effect.
 * - Each task gets a fair share of the slots. Withdrawn launches have their own slots, so a stop never
 *   waits for running work.
 * - With a cloud delegation, or any delegation that has a scheduler, the sandbox chooses which new work
 *   starts. It sees slots, counts and positions. One request is in flight at a time. An apply, a stop and
 *   work that was already admitted never wait for it.
 * - A choice is checked again right before it is used. Only work that is still wanted starts. A busy task gets
 *   no slot that is needed by a task which became idle during the wait. New jobs alone can set a choice aside
 *   once and never twice in a row, so a steady stream of them cannot hold up the queue.
 * - Without a usable answer all new work is parked as "cloud_schedule_pending", and so is new work that arrives
 *   later. Nothing is admitted or reported and the outbox keeps all of it. Only `retrySchedule`, a `retry` of
 *   that work or the next host asks again. The pause ends by itself once all of that work was stopped.
 * - Work with an unknown outcome is reported once and then parked. It stays in the outbox and in
 *   `unresolved()` across restarts. Inspect the outside world and call `reconcile` to close it.
 * - With a delegation, a finished result can still wait for its cloud receipt. It is parked without a
 *   claim and nothing is reported. `retry` and the next host ask for the receipt again and never repeat
 *   the work. A stop closes it here as failed, so a sandbox that is gone cannot hold a stopped task.
 *   No later host asks for the receipt of a stopped run either.
 * - Nothing polls. The pump wakes after a commit, after a delivery, after a scheduling round and on `start`,
 *   `retry`, `retrySchedule` and `reconcile`.
 *
 * If `close` returns false, some work ignored its abort. Wait again, or exit without closing the store.
 * The next host then reports that work as unknown.
 */
import type { Principal } from "@smthrs/app-core";
import { createHash, randomUUID } from "node:crypto";
import {
  type CatalogOptions, type FrameClient, type FrameCredential, openCatalog, type Outcome, type PersonCredential,
  type Reply,
} from "./catalog.ts";
import type { Delegation } from "./cloud-delegation.ts";
import { isLaunch, isTask, type Launch, type Report, TASK_TABLE } from "./domain.ts";
import { type Enact, openFlows, RECEIPT_PENDING, type TerminalReport } from "./flows.ts";
import { type Claim, type Finding, type Operation, Operations } from "./operations.ts";
import { chosenFrom, type Snapshot, snapshotOf } from "./schedule.ts";
import type { Outcome as Answer, PressCommand, Projection, StudioService, Transport } from "./server.ts";
import { type StateStore, StoreError } from "./store.ts";
import { canonical, decodeHost, encodeHost, type Row } from "./wire.ts";

export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 32;
export const CLOSE_LIMIT_MS = 10_000;

/** The code of new work that waits because the sandbox gave no usable choice. Nothing of it has started. */
export const SCHEDULE_PENDING = "cloud_schedule_pending";

/** Change this when the same journal position starts to produce different rows. */
const PROJECTION_VERSION = 3;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_CODE = /^[A-Za-z0-9_]{1,64}$/;
/** The run was withdrawn, replaced or never acknowledged, so its result cannot be used. */
const UNUSABLE: ReadonlySet<string> = new Set(["stale_run", "stale_subject", "not_acknowledged"]);
/** Ends a run that its task gave up. The ledger keeps it as evidence, so a repeat reports the same. */
const WITHDRAWN = "withdrawn";

/** Speaks for the worker of exactly one attempt. It stops working when `enact` returns. */
export interface AttemptChannel {
  /** Call once the worker has read this revision. Repeating it is safe. */
  readonly acknowledge: () => Promise<Outcome>;
  /** A short public note. Each one is a durable commit, so send milestones and not output. */
  readonly progress: (note: string) => Promise<Outcome>;
}

/** `flows.Enact` with a channel for attempts. Other launches have no worker and receive null. */
export type WorkspaceEnact = (
  launch: Launch,
  signal: AbortSignal,
  accept: (providerRef: string) => void,
  channel: AttemptChannel | null,
) => Promise<TerminalReport>;

export interface WorkspaceOptions {
  /** The caller closes it after `close` has returned true. */
  readonly store: StateStore;
  readonly directory: string;
  readonly credentials: Principal.Credentials;
  readonly person: PersonCredential;
  /** Asked only about a ready repository and a ready build or ui route from `rows`. */
  readonly resolve: CatalogOptions["resolve"];
  /** Keeps what the person attaches to a message. Without it every attachment is refused. */
  readonly trays?: CatalogOptions["trays"];
  /** Why no branch of a proposal may be proposed or approved now. Give `openEnactment` the same one. */
  readonly hold?: CatalogOptions["hold"];
  /** The public repo and route rows. */
  readonly rows: readonly Row[];
  /** Returns null unless the person may read the digest. */
  readonly readBlob: StudioService["blob"];
  readonly enact: WorkspaceEnact;
  /** Gates every launch except an apply on a run in this sandbox. Pin it to `directory` before opening. */
  readonly delegation?: Delegation;
  /** How many launches may be enacted at once. */
  readonly concurrency?: number;
  readonly now?: () => number;
  /** Must never return the same identifier twice. */
  readonly newId?: () => string;
  /** Receives a fixed place and an error code, never private text. It must not throw. */
  readonly onFault?: (where: string, code: string) => void;
}

/** A launch that will not continue by itself. */
export interface Unresolved {
  readonly run: string;
  readonly task: string;
  readonly flow: Launch["flow"];
  readonly launch: Launch;
  readonly code: string;
  /**
   * False when delivery failed on the host side. Use `retry` once the cause is gone. It is also false for
   * "cloud_receipt_pending", where the result is safe, and for "cloud_schedule_pending", where nothing has
   * started. Retry those two only when the person asks for it.
   */
  readonly reconcilable: boolean;
}

/** What an inspection proved. Make it after the run appeared in `unresolved()`. */
export interface Inspection {
  /** The commit of the created branch, or null when nothing is running and no result exists. */
  readonly commit: string | null;
  /** A short opaque reference to the check. */
  readonly evidence: string;
}

export interface Workspace {
  readonly service: StudioService;
  /** Delegated access for MCP, speech and subapps. It has no way to press. */
  readonly frame: (credential: FrameCredential, client: string) => FrameClient;
  /** Calls the listener after every committed change. Returns a function that removes it. */
  readonly onCommit: (listener: () => void) => () => void;
  /** Starts dispatch and recovers what an earlier host left. Commands are durable before this. */
  readonly start: () => void;
  /** Resolves when no command or delivery is in progress. Parked launches do not count. */
  readonly idle: () => Promise<void>;
  /** Replaces the public repo and route rows and tells every listener when something changed. */
  readonly configure: (rows: readonly Row[]) => void;
  readonly unresolved: () => Unresolved[];
  readonly reconcile: (run: string, inspection: Inspection) => void;
  /**
   * Offers a parked launch again. This never repeats an effect. A pending cloud receipt is asked for once. Work
   * that waits for the scheduler is only offered as a group, so for any of it this equals `retrySchedule`.
   */
  readonly retry: (run: string) => void;
  /**
   * Queues all work that waits for the scheduler and asks the sandbox once. Without a usable answer all of it is
   * parked again. Returns how many launches were waiting, and 0 after `close`.
   */
  readonly retrySchedule: () => number;
  /** Refuses new commands and aborts work. True means that everything ended within the limit. */
  readonly close: (limitMs?: number) => Promise<boolean>;
}

interface Entry {
  readonly launch: Launch;
  state: "queued" | "working" | "withdrawing" | "parked";
  controller: AbortController;
  code: string;
  claim: Claim | null;
  /** This host has seen the result wait for its cloud receipt. Never true for an apply. */
  staged: boolean;
  /** Nothing was ever admitted for it. Null until the ledger is asked, and again after each start. */
  fresh: boolean | null;
}

type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === "string" && value.trim() !== "";
const flag: Check = (value) => typeof value === "boolean";
const optional: Check = (value) => value === null || text(value);
const count: Check = (value) => typeof value === "number" && value >= 0;

const SHAPES: Readonly<Record<string, Readonly<Record<string, Check>>>> = {
  repo: {
    id: text, name: text, base: (value) => typeof value === "string" && OID.test(value), branch: optional,
    excluded: count, where: text, ready: flag, reason: optional,
  },
  route: {
    id: text, name: text, provider: text, model: text, effort: text, account: text, payer: text, destination: text,
    role: (value) => value === "lead" || value === "build" || value === "ui" || value === "review",
    ready: flag, reason: optional,
  },
};

/** Returns a private copy. The wire codec checks identifiers, repeats, integers and size. */
function checkedRows(rows: readonly Row[]): readonly Row[] {
  const frame = decodeHost(
    encodeHost({ t: "snapshot", epoch: "config", cursor: "0", part: 0, parts: 1, rows: [...rows] }),
  );
  const copy = frame.t === "snapshot" ? frame.rows : [];
  for (const { id, row, table } of copy) {
    const shape = Object.hasOwn(SHAPES, table) ? SHAPES[table] : undefined;
    const valid = shape !== undefined && row.id === id &&
      Object.keys(row).length === Object.keys(shape).length &&
      Object.entries(shape).every(([name, holds]) => Object.hasOwn(row, name) && holds(row[name]));
    if (!valid) throw new StoreError("invalid_input", "rows");
  }
  return copy;
}

const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");

function codeOf(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && SAFE_CODE.test(code) ? code : "unexpected";
}

const answerOf = (reply: Reply): Answer =>
  reply.t === "accepted" ? { ok: true, run: reply.run, seq: reply.seq } : { ok: false, code: reply.code };

const ended = ({ run, task }: Launch, code: string): TerminalReport =>
  ({ t: "settled", task, run, outcome: "ended", code });

/** True for new work that waits because the sandbox gave no usable choice. */
const isPaused = ({ code, state }: Entry): boolean => state === "parked" && code === SCHEDULE_PENDING;

/** Builds the report for a launch that was closed by an inspection. */
function reconciledReport(launch: Launch, { receipt, state }: Operation): TerminalReport {
  if (state !== "succeeded") return ended(launch, "confirmed_ended");
  if (launch.flow !== "apply") return ended(launch, "result_lost");
  // The branch exists, so an unreadable commit must not be reported as no result.
  if (receipt === null || !OID.test(receipt)) throw new StoreError("store_failed", "receipt");
  return { t: "applied", task: launch.task, run: launch.run, commit: receipt };
}

/** Opens the workspace without dispatching anything. The caller still owns and closes the store. */
export async function openWorkspace(options: WorkspaceOptions): Promise<Workspace> {
  const { delegation, person, store } = options;
  // Only a local delegation may leave the choice to this host. A cloud without a scheduler starts nothing new.
  const scheduled = delegation !== undefined &&
    (delegation.location !== "local" || delegation.schedule !== undefined);
  const limit = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CONCURRENCY) {
    throw new StoreError("invalid_input", "concurrency");
  }
  let config = checkedRows(options.rows);
  const initial = digest(config);
  const revisions = new Map(config.map(({ id, rev, table }) => [`${table}/${id}`, rev]));
  const incarnation = randomUUID();
  const operations = new Operations(store.db, options.now);
  operations.install();

  const entries = new Map<string, Entry>();
  const pending = new Set<Promise<void>>();
  const listeners = new Set<() => void>();
  let position = 0;
  let started = false;
  let closed = false;
  /** The scheduling round in flight. There is never a second one. */
  let round: { readonly asked: Snapshot<Entry>; readonly controller: AbortController } | null = null;

  const fault = (where: string, code: string): void => options.onFault?.(where, code);
  const offered = (table: string, id: string) =>
    config.find((item) => item.table === table && item.id === id && item.row.ready === true)?.row;

  const catalog = await openCatalog({
    store,
    credentials: options.credentials,
    person,
    trays: options.trays,
    hold: options.hold,
    now: options.now,
    newId: options.newId,
    onFault: fault,
    resolve: (request) => {
      const role = offered("route", request.route)?.role;
      const usable = offered("repo", request.repo) !== undefined && (role === "build" || role === "ui");
      return usable ? options.resolve(request) : null;
    },
  });
  let announced = store.cursor().seq;

  /** Lets `idle` and `close` wait for work that must not be cut off. */
  const track = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(() => {}, () => {});
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
    return work;
  };
  const idle = async (): Promise<void> => {
    while (pending.size > 0) await Promise.all(pending);
  };

  /** Reacts to anything committed since the last call. The pump goes first, so a stop acts at once. */
  const changed = (): void => {
    try {
      const { seq } = store.cursor();
      if (seq === announced) return;
      announced = seq;
    } catch (error) {
      return fault("store", codeOf(error));
    }
    pump();
    notify();
  };
  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        fault("listener", codeOf(error));
      }
    }
  }

  const commit = <T>(send: () => Promise<T>): Promise<T> => track(send().finally(changed));

  /** Reports are idempotent, so one is repeated after the catalog has to mount a new engine. */
  const record = (send: () => Promise<Outcome>): Promise<Outcome> =>
    commit(async () => {
      const first = await send();
      return !first.ok && first.code === "stale_engine" ? send() : first;
    });
  const tell = (request: string, report: Report): Promise<Outcome> =>
    record(() => catalog.workers.fromHost(request, report));

  /** The runs that the catalog still wants. Every other run was withdrawn or has already ended. */
  const liveRuns = () =>
    new Set(catalog.workers.runs().filter(({ withdrawn }) => !withdrawn).map(({ id }) => id));

  /** Runs inside the transaction that grants the work and reads what is committed there. */
  const isCurrent = (launch: Launch): boolean => {
    const found = store.db.query<{ body: string | null }, [string, string]>(
      "SELECT body FROM studio_row WHERE collection = ? AND name = ?",
    ).get(TASK_TABLE, launch.task);
    if (found === null || found.body === null) return false;
    const task: unknown = JSON.parse(found.body);
    if (!isTask(task)) throw new StoreError("store_failed", TASK_TABLE);
    return task.runs.some((run) =>
      run.id === launch.run && run.flow === launch.flow && run.revision === launch.revision &&
      run.status === "requested" && !run.withdrawn);
  };

  const enact: Enact = async (launch, signal, accept) => {
    if (launch.flow !== "attempt") return options.enact(launch, signal, accept, null);
    const { revision, run, task } = launch;
    let open = true;
    let notes = 0;
    const say = async (request: string, report: Report): Promise<Outcome> =>
      open ? record(() => catalog.workers.fromWorker(run, request, report)) : { ok: false, code: "stale_run" };
    try {
      return await options.enact(launch, signal, accept, {
        acknowledge: () => say("acknowledge", { t: "acknowledge", task, revision, run }),
        // An attempt is enacted at most once, so this counter never repeats a request.
        progress: (note) => say(`progress-${++notes}`, { t: "progress", task, revision, run, note }),
      });
    } finally {
      open = false;
    }
  };

  const flows = await openFlows({
    directory: options.directory,
    db: store.db,
    incarnation,
    isCurrent,
    enact,
    onWarning: (code) => fault("engine", code),
    ...(options.delegation === undefined ? {} : { delegation: options.delegation }),
  });

  const park = (entry: Entry, code: string): void => {
    entry.state = "parked";
    entry.code = code;
    fault("unresolved", code);
  };

  /**
   * Parks new work as a group. Nothing is admitted, reported or released. The pause has no flag of its own. It
   * lasts while one of these entries is parked and still wanted. One fault stands for the whole group.
   */
  const pause = (waiting: readonly Entry[]): void => {
    if (waiting.length === 0) return;
    for (const entry of waiting) {
      entry.state = "parked";
      entry.code = SCHEDULE_PENDING;
    }
    fault("unresolved", SCHEDULE_PENDING);
  };

  /** Commits the final report and only then releases the outbox record. */
  const finish = async (entry: Entry, report: TerminalReport): Promise<void> => {
    const { launch } = entry;
    const { run } = launch;
    let outcome = await tell(`${run}:result`, report);
    if (!outcome.ok && UNUSABLE.has(outcome.code)) {
      // The flow archive keeps the refused report. The code is fixed, so a repeat after a crash matches.
      fault("refused_result", outcome.code);
      outcome = await tell(`${run}:settled`, ended(launch, "result_refused"));
    }
    // A run that is no longer listed has already ended.
    if (!outcome.ok && outcome.code !== "stale_run") return park(entry, outcome.code);
    store.db.transaction(() => {
      if (typeof operations.get(run)?.settledAt === "number") operations.deliver(run);
      store.acknowledge(run);
    }).immediate();
    entries.delete(run);
  };

  /** Shows an unknown outcome once and takes over its investigation. The outbox keeps the launch. */
  const suspend = async (entry: Entry, code: string): Promise<void> => {
    const { run, task } = entry.launch;
    const listed = catalog.workers.runs().find(({ id }) => id === run);
    if (listed !== undefined && listed.status !== "unknown") {
      const outcome = await tell(`${run}:unknown`, { t: "settled", task, run, outcome: "unknown", code });
      if (!outcome.ok) return park(entry, outcome.code);
    }
    const recovery = operations.recover(run, incarnation);
    if (recovery.kind === "settled") {
      entry.state = "queued";
      return;
    }
    entry.claim = recovery.claim;
    park(entry, code);
  };

  /**
   * Closes the staged result of a withdrawn run without its sandbox. The ledger holds the failure first, so
   * a crash after that repeats this same report. A local failure parks the entry, so this never loops.
   */
  const retire = (entry: Entry): Promise<void> => {
    const { launch } = entry;
    store.db.transaction(() => {
      const recovery = operations.recover(launch.run, incarnation);
      if (recovery.kind === "settled") return;
      operations.reconcile(recovery.claim, { outcome: "failed", receipt: WITHDRAWN, evidence: WITHDRAWN });
    }).immediate();
    return finish(entry, ended(launch, WITHDRAWN));
  };

  /**
   * The result is staged on this host, so it is neither unknown nor lost. Nothing is told and no claim is
   * taken. Only the catalog can say that the run was withdrawn, because closing also cuts a confirmation
   * short. Every other launch waits for `retry` or the next host, so a failing sandbox never causes a loop.
   */
  const awaitReceipt = (entry: Entry): Promise<void> | void => {
    const { flow, run } = entry.launch;
    entry.staged = flow !== "apply";
    return entry.staged && !liveRuns().has(run) ? retire(entry) : park(entry, RECEIPT_PENDING);
  };

  const deliver = async (entry: Entry): Promise<void> => {
    const { launch } = entry;
    const recorded = operations.get(launch.run);
    const retired = recorded?.state === "failed" && recorded.evidence === WITHDRAWN;
    // A stopped result that waits for its receipt ends here, and the sandbox is not asked again.
    const stopped = entry.state === "withdrawing" && entry.staged && recorded?.settledAt === null;
    if (retired || stopped) return retire(entry);
    // After a restart only the flow store knows that a stopped run left a staged result. An aborted offer checks
    // that stage and sends nothing. Work that was never admitted still needs an open offer to reach its end.
    const admitted = recorded !== null && recorded.state !== "prepared";
    if (entry.state === "withdrawing" && admitted) entry.controller.abort();
    const result = await flows.run(launch, entry.controller.signal);
    switch (result.kind) {
      case "reported":
        return finish(entry, result.report);
      case "reconciled":
        return finish(entry, reconciledReport(launch, result.operation));
      case "withheld":
        if (result.reason === "withdrawn") return finish(entry, ended(launch, WITHDRAWN));
        // Nothing was granted. The next offer learns whether the run was withdrawn.
        entry.state = "queued";
        return;
      case "held":
        // Another call in this process may still be working, so its claim must not be taken.
        return result.owner === incarnation ? park(entry, "busy") : suspend(entry, "host_lost");
      case "unknown":
        return result.code === RECEIPT_PENDING ? awaitReceipt(entry) : suspend(entry, result.code);
    }
  };

  const begin = (entry: Entry, state: "working" | "withdrawing"): void => {
    entry.state = state;
    entry.claim = null;
    entry.fresh = null;
    entry.controller = new AbortController();
    void track(deliver(entry).catch((error: unknown) => park(entry, codeOf(error))).finally(pump));
  };

  /**
   * True for new work that may start now. An apply stays on this host. Work that was admitted before only needs
   * its result released or its outcome settled, so it is never scheduled again. The ledger of a queued entry
   * changes only through `begin`, so it is read once and not in every round.
   */
  const isReady = (entry: Entry, live: ReadonlySet<string>): boolean => {
    const { flow, run } = entry.launch;
    if (flow === "apply" || entry.state !== "queued" || !live.has(run)) return false;
    if (entry.fresh === null) {
      const operation = operations.get(run);
      entry.fresh = operation === null || operation.state === "prepared";
    }
    return entry.fresh;
  };
  const readyWork = (live: ReadonlySet<string>): Entry[] =>
    [...entries.values()].filter((entry) => isReady(entry, live));

  /** The running work of each task and the slots that are free beside it. An idle task is not listed. */
  const capacity = (): { readonly shares: Map<string, number>; readonly slots: number } => {
    const shares = new Map<string, number>();
    let slots = limit;
    for (const { launch, state } of entries.values()) {
      if (state !== "working") continue;
      slots--;
      shares.set(launch.task, (shares.get(launch.task) ?? 0) + 1);
    }
    return { shares, slots };
  };

  /** The tasks behind these entries that have no running work. */
  const idleAmong = (queue: readonly Entry[], shares: ReadonlyMap<string, number>): Set<string> =>
    new Set(queue.map(({ launch }) => launch.task).filter((task) => !shares.has(task)));

  /**
   * Asks the sandbox once and acts on its answer. The host kept working during the wait, so the choice is
   * checked against the jobs and slots of this moment. What does not fit stays queued for the next round.
   *
   * The first job of an idle task fits while any slot is free. A further job fits only when a slot remains for
   * every task that became idle unseen. The next round shows those tasks as idle. Only a stop or a change of the
   * slots can alter that, so new jobs alone never leave two rounds in a row without a start.
   *
   * Without a usable answer all new work is parked, so a failing sandbox never causes a loop. `before` holds
   * the running work of each task when the sandbox was asked.
   */
  const decide = async (
    asked: Snapshot<Entry>,
    before: ReadonlyMap<string, number>,
    signal: AbortSignal,
  ): Promise<void> => {
    let chosen: readonly Entry[] | null = null;
    try {
      chosen = chosenFrom(asked, await delegation?.schedule?.(asked.round, signal));
    } catch {
      // The error may hold private text, so it is never read. It counts as a missing answer.
    }
    // The host gave up on this round itself, so the answer says nothing. Nothing was admitted.
    if (closed || signal.aborted) return;
    const live = liveRuns();
    const ready = readyWork(live);
    if (chosen === null) return pause(ready);

    const { shares, slots } = capacity();
    const picked = chosen.filter((entry) => isReady(entry, live));
    const first = idleAmong(picked, shares);
    const known = idleAmong(asked.queue, before);
    const unseen = [...idleAmong(snapshotOf(ready, shares, slots).queue, shares)]
      .filter((task) => !known.has(task) && !first.has(task));
    let free = slots;
    let spare = slots - first.size - unseen.length;
    for (const entry of picked) {
      if (free <= 0) break;
      if (!first.delete(entry.launch.task) && spare-- <= 0) continue;
      free--;
      begin(entry, "working");
    }
  };

  const ask = (asked: Snapshot<Entry>, shares: ReadonlyMap<string, number>): void => {
    const controller = new AbortController();
    round = { asked, controller };
    void track(
      decide(asked, shares, controller.signal)
        .catch((error: unknown) => {
          // Only the local store can fail here. The pause keeps that from asking again in a loop.
          fault("schedule", codeOf(error));
          pause(asked.queue.filter(({ state }) => state === "queued"));
        })
        .finally(() => {
          round = null;
          pump();
        }),
    );
  };

  /** Reads only outbox records that were added since the last call. */
  const load = (): void => {
    for (let after: number | null = position; after !== null;) {
      const page = store.outbox({ after });
      for (const item of page.items) {
        position = item.position;
        const launch: unknown = item.input;
        if (isLaunch(launch) && launch.run === item.id) {
          entries.set(item.id, {
            launch, state: "queued", controller: new AbortController(), code: "", claim: null, staged: false,
            fresh: null,
          });
        } else {
          fault("outbox", "invalid_launch");
        }
      }
      after = page.next;
    }
  };

  function pump(): void {
    if (!started || closed) return;
    try {
      load();
      if (entries.size === 0) return;
      const live = liveRuns();
      // When everything it asks about was stopped, a round only delays newer work.
      if (round?.asked.queue.every(({ launch }) => !live.has(launch.run))) round.controller.abort();
      const { shares, slots } = capacity();
      let free = slots;
      let withdrawing = 0;
      let paused = false;
      for (const entry of entries.values()) {
        const wanted = live.has(entry.launch.run);
        if (entry.state === "withdrawing") withdrawing++;
        if (entry.state === "working" && !wanted) entry.controller.abort();
        // Stopped work does not hold the pause, even while it still waits for its own end.
        if (wanted && isPaused(entry)) paused = true;
      }
      // Admission refuses these, so they can never be enacted. They only need their end recorded.
      for (const entry of entries.values()) {
        // A stop also frees work that waits for the scheduler and a result that waits for its receipt. Neither
        // asks the sandbox. Any other parked launch stays parked.
        const waits = isPaused(entry) ||
          (entry.staged && entry.state === "parked" && entry.code === RECEIPT_PENDING);
        if ((entry.state !== "queued" && !waits) || live.has(entry.launch.run)) continue;
        // Beyond the limit a stopped run is queued for its end, so it is never listed or counted for a retry.
        entry.state = "queued";
        if (withdrawing >= limit) continue;
        withdrawing++;
        begin(entry, "withdrawing");
      }
      // The sandbox chooses among these. Everything else that is queued starts here without it.
      const undecided = new Set<Entry>(scheduled ? readyWork(live) : []);
      // The task with the least running work goes first, then the oldest launch.
      while (free > 0) {
        let next: Entry | undefined;
        let least = Infinity;
        for (const entry of entries.values()) {
          const share = shares.get(entry.launch.task) ?? 0;
          if (entry.state !== "queued" || share >= least || !live.has(entry.launch.run)) continue;
          if (undecided.has(entry)) continue;
          next = entry;
          least = share;
        }
        if (next === undefined) break;
        free--;
        shares.set(next.launch.task, least + 1);
        begin(next, "working");
      }
      if (undecided.size === 0) return;
      // New work joins a pause, so the sandbox is not asked again before a retry.
      if (paused) return pause([...undecided]);
      if (round === null && free > 0) ask(snapshotOf([...undecided], shares, free), shares);
    } catch (error) {
      fault("pump", codeOf(error));
    }
  }

  const issue = async (req: string, send: () => Promise<Reply>): Promise<Reply> =>
    closed ? { t: "refused", req, code: "unavailable", detail: "Smithers is closing." } : commit(send);

  // The catalog hashes this name together with the actor, so its length has no limit to respect.
  const clientName = (via: Transport, client: string): string => `${via}/${client}`;

  const press = async ({ client, decision, req, subject, via }: PressCommand): Promise<Answer> =>
    answerOf(await issue(req, () =>
      catalog.clients.person(clientName(via, client)).press({ t: "press", req, decision, subject })));

  /**
   * True when this person's client already has a committed request with this name. The store keeps those
   * names for good and answers them before any handler runs, so sending one again cannot act. The key
   * repeats the format of `bindRequest`. A mismatch would only make a repeat pass the normal checks.
   */
  const isCommitted = ({ client, req, via }: PressCommand): boolean => {
    const request = JSON.stringify([digest([person.actor, clientName(via, client)]), req]);
    return store.db.query<{ seq: number }, [string]>(
      "SELECT seq FROM studio_request WHERE act = 'person' AND request = ?",
    ).get(request) !== null;
  };

  let shown: { epoch: string; seq: number; projection: Projection } | undefined;
  /** Unchanged rows keep their identity. A changed or returning row moves past every earlier `rev`. */
  const configure = (rows: readonly Row[]): void => {
    const held = new Map(config.map((item) => [`${item.table}/${item.id}`, item]));
    const next = checkedRows(rows).map((item) => {
      const key = `${item.table}/${item.id}`;
      const before = held.get(key);
      if (before !== undefined && canonical(before.row) === canonical(item.row)) return before;
      const rev = Math.max(item.rev, (revisions.get(key) ?? 0) + (before === undefined ? 2 : 1));
      revisions.set(key, rev);
      return { ...item, rev };
    });
    if (next.length === config.length && next.every((item, index) => item === config[index])) return;
    config = next;
    if (shown !== undefined) shown = { ...shown, seq: -1 };
    notify();
  };
  const view = (): Projection => {
    const at = store.cursor();
    if (shown !== undefined && shown.seq === at.seq && shown.epoch === at.epoch) return shown.projection;
    const { cursor, layouts, rows, trays } = catalog.clients.tasks();
    // The first configuration is part of the epoch and a later one is part of the cursor, so one
    // cursor never names two different views and a change reaches connected clients as a delta.
    const epoch = shown?.epoch === cursor.epoch
      ? shown.projection.epoch
      : digest([PROJECTION_VERSION, cursor.epoch, initial]);
    const now = digest(config);
    const mark = now === initial ? String(cursor.seq) : `${cursor.seq}-${now.slice(0, 32)}`;
    const projection: Projection = { epoch, cursor: mark, rows: [...config, ...rows, ...layouts, ...trays] };
    shown = { ...cursor, projection };
    return projection;
  };

  const parked = (run: string): Entry => {
    const entry = entries.get(run);
    if (entry?.state !== "parked") throw new StoreError("not_found", "run");
    return entry;
  };
  const requeue = (entry: Entry): void => {
    entry.state = "queued";
    pump();
  };
  /** Queues the whole group before the pump runs, so the sandbox sees all of it in one round. */
  const retrySchedule = (): number => {
    if (closed) return 0;
    const waiting = [...entries.values()].filter(isPaused);
    for (const entry of waiting) entry.state = "queued";
    if (waiting.length > 0) pump();
    return waiting.length;
  };

  let drained: Promise<boolean> | undefined;

  return {
    service: {
      view,
      submit: async ({ client, via, ...frame }) =>
        answerOf(await issue(frame.req, () =>
          catalog.clients.person(clientName(via, client)).submit({ ...frame, t: "submit" }))),
      replay: async (command) => (isCommitted(command) ? press(command) : null),
      press,
      blob: (wanted, signal) => options.readBlob(wanted, signal),
    },
    frame: (credential, client) => {
      // A delegate must never be recorded as the person.
      if (credential.actor === person.actor) throw new StoreError("invalid_input", "frame actor");
      const delegate = catalog.clients.frame(credential, `frame/${client}`);
      return { submit: (frame) => issue(frame.req, () => delegate.submit(frame)) };
    },
    onCommit: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => {
      started = true;
      pump();
    },
    idle,
    configure,
    unresolved: () =>
      [...entries.values()].filter(({ state }) => state === "parked").map(({ claim, code, launch }) => ({
        run: launch.run, task: launch.task, flow: launch.flow, launch, code, reconcilable: claim !== null,
      })),
    reconcile: (run, { commit: created, evidence }) => {
      const entry = parked(run);
      if (entry.claim === null) throw new StoreError("not_found", "claim");
      const isApply = entry.launch.flow === "apply";
      if (created !== null && (!isApply || !OID.test(created))) throw new StoreError("invalid_input", "commit");
      let finding: Finding = { outcome: "failed", receipt: evidence, evidence };
      if (isApply) finding = { outcome: "absent", evidence };
      if (created !== null) finding = { outcome: "succeeded", receipt: created, evidence };
      // The ledger holds the finding first, so a crash after this line still delivers it.
      operations.reconcile(entry.claim, finding);
      requeue(entry);
    },
    retry: (run) => {
      const entry = parked(run);
      // One job alone would leave the rest of the pause in place, so the group is offered together.
      if (isPaused(entry)) retrySchedule();
      else requeue(entry);
    },
    retrySchedule,
    close: async (limitMs = CLOSE_LIMIT_MS) => {
      closed = true;
      round?.controller.abort();
      drained ??= flows.close().then(idle).then(() => true);
      const expiry = Promise.withResolvers<boolean>();
      const timer = setTimeout(() => expiry.resolve(false), limitMs);
      try {
        return await Promise.race([drained, expiry.promise]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
