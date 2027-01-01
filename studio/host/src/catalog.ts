/**
 * The commands of one workspace. This module joins the task rules in domain.ts and the view rules in
 * layout.ts to app-core and the durable store, and it is the only writer of tasks and of their views.
 *
 *   const catalog = await openCatalog({ store, credentials, person, resolve })
 *   const person = catalog.clients.person(hello.client)
 *   send(await person.submit(frame))
 *   publish(catalog.clients.tasks())
 *
 * `clients` is for the owner of client connections.
 * - Every method answers with the exact frame to send. `accepted.run` is always the task id.
 * - Authenticate the connection first. Speech, models, MCP and subapps use `frame`, which has no
 *   way to press or to save a view. Before `press`, check the acknowledged cursor and the focus lockout.
 * - Repeating a request with the same content returns its first answer, even after a restart.
 *   `unavailable` leaves the outcome open, so repeat the same request. A person presses again.
 * - Only the person can attach context to a message. tray.ts holds its rules, and the text is stored before the
 *   command that names it by digest.
 *
 * `workers` is for the launcher and must never reach a connection.
 * - `store.outbox()` holds each launch with its run as `id`, its flow as `kind` and the complete
 *   Launch as `input`.
 * - A halt is the `withdrawn` mark in `runs()`. It commits with the task and stays listed until a
 *   report ends the run. Check it before delivering a launch and again after a restart.
 * - A report that completes the work also starts a message that waited for it, in the same commit. When that
 *   attempt cannot be recorded, the report is recorded without it and the message is held.
 */
import { Core, Principal } from "@smthrs/app-core";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { createHash, randomUUID } from "node:crypto";
import {
  applySubject, type Command, continued, type Door, type Input, isCommand, isPress, isReport, isTask, LIMITS,
  type Plan, readCommand, type Report, type Run, step, TAG_PREFIX, type Task, TASK_TABLE, type TaskRow, taskRow,
} from "./domain.ts";
import { ownsBranch, taskBranch } from "./branch.ts";
import { ContextError, referencesIn } from "./context.ts";
import {
  arrange, isLayout, isLayoutCommand, type Layout, LAYOUT_TABLE, type LayoutCommand, readLayoutCommand, SUGGESTER,
} from "./layout.ts";
import { type Hold, HOLD_DETAILS, type HoldCode } from "./proposal-hold.ts";
import { bindRequest, type Cursor, type Flow, type StateStore, StoreError, type Tx } from "./store.ts";
import {
  carry, isTrayRow, readTray, splitTray, summaryOf, type Tray, TRAY_DETAILS, TRAY_TABLE, type TrayRow, type TrayStore,
  trayText, withTrays,
} from "./tray.ts";
import { canonical, type ClientFrame, type HostFrame } from "./wire.ts";

/** Leaves the name to the host. `task.start` accepts nothing else. */
export const AUTO_BRANCH = "smithers/auto";
/** A host that takes `task.followup` announces it under the same name. See protocol/FOLLOWUP.md. */
export const FOLLOWUP_CAPABILITY = "task.followup";
/**
 * A host with this capability takes both `task.queue` and `task.unqueue`. It says nothing about
 * `task.replace_queued`, which an older host with the same capability refuses as `unknown_tag`.
 */
export const QUEUE_CAPABILITY = "task.queue";

export type SubmitFrame = Extract<ClientFrame, { t: "submit" }>;
export type PressFrame = Extract<ClientFrame, { t: "press" }>;
export type Reply = Extract<HostFrame, { t: "accepted" | "refused" }>;
/**
 * `continues` is set only when a person revises or adds to a task, and `base` is then the commit that the task started
 * from. The repository may have moved on since. Everything else needs its current commit. See protocol/BASE.md.
 */
export type PlanRequest = { repo: string; base: string; route: string; continues?: boolean };
/** Fits the wire's `Row`. `rev` equals the task's own `rev`. */
export type TaskEnvelope = { table: string; id: string; rev: number; row: TaskRow };
/** The view of the task with the same `id`. `rev` equals the view's own `rev` and says nothing about the task. */
export type LayoutEnvelope = { table: string; id: string; rev: number; row: Layout };
/** What a person attached to the task with the same `id`. `rev` equals the row's own `rev`. */
export type TrayEnvelope = { table: string; id: string; rev: number; row: TrayRow };
export type ActiveRun = Run & { task: string };
/** The answer to a report. `code` is exact and may name a host fault. */
export type Outcome = { ok: true; task: string; seq: number } | { ok: false; code: string };

export interface PersonCredential {
  readonly session: string;
  /** The public identifier recorded as `by`. It must not reveal the session. */
  readonly actor: string;
}

export interface FrameCredential extends PersonCredential {
  readonly plugin: string;
}

export interface CatalogOptions {
  readonly store: StateStore;
  readonly credentials: Principal.Credentials;
  readonly person: PersonCredential;
  /** Returns the approved plan for a known repository, base and consented route, or null. */
  readonly resolve: (request: PlanRequest) => Plan | null;
  /** Keeps what a person attaches to a message. Without it every attachment is refused, as by an older host. */
  readonly trays?: TrayStore;
  /**
   * Why no branch of this exact proposal may be proposed or approved now, or null. The product always gives one, see
   * proposal-hold.ts. Without it nothing is held, as by an older host.
   */
  readonly hold?: Hold;
  readonly now?: () => number;
  /** Must never return the same identifier twice. */
  readonly newId?: () => string;
  /** Receives the failures that a client only sees as `unavailable`. */
  readonly onFault?: (operation: string, code: string) => void;
}

export interface FrameClient {
  readonly submit: (frame: SubmitFrame) => Promise<Reply>;
}

export interface PersonClient extends FrameClient {
  /** Approves exactly the decision and subject that the person saw. */
  readonly press: (frame: PressFrame) => Promise<Reply>;
}

export interface Clients {
  readonly person: (client: string) => PersonClient;
  readonly frame: (credential: FrameCredential, client: string) => FrameClient;
  /**
   * Every public task and the journal position it reflects. Treat the rows as read only. `layouts` holds the views
   * that a person saved or was offered, and `trays` what they attached. Both are for the person's own clients and
   * never for a frame.
   */
  readonly tasks: () => { cursor: Cursor; rows: TaskEnvelope[]; layouts: LayoutEnvelope[]; trays: TrayEnvelope[] };
}

export interface Workers {
  /** Records a worker's message. `run` is the identity its connection was issued for. */
  readonly fromWorker: (run: string, request: string, report: unknown) => Promise<Outcome>;
  /** Records what the host itself observed. */
  readonly fromHost: (request: string, report: Report) => Promise<Outcome>;
  /** Every run that has not ended. */
  readonly runs: () => ActiveRun[];
}

export interface Catalog {
  readonly clients: Clients;
  readonly workers: Workers;
}

type Send = (
  engine: Core.Engine,
  intent: Core.Intent,
) => Effect.Effect<Core.Requested, Core.CoreError | Principal.AuthRefused>;

/** Internal rows that map a decision to its task. They never enter the public projection. */
const DECISIONS = "decision";
const PRESS = "task/press";
const REPORT = "task/report";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const COMMANDS: Record<Command["t"], { readonly title: string; readonly fields: readonly string[] }> = {
  start: { title: "Start a task", fields: ["text", "repo", "base", "route", "branch"] },
  revise: { title: "Revise a task", fields: ["task", "revision", "text", "route"] },
  followup: { title: "Add to a task", fields: ["task", "revision", "text", "route"] },
  queue: { title: "Add to a task once its work is done", fields: ["task", "revision", "text", "route"] },
  replace_queued: { title: "Replace the waiting follow-up", fields: ["task", "revision", "text", "route", "ticket"] },
  unqueue: { title: "Remove the waiting follow-up", fields: ["task", "revision", "ticket"] },
  stop: { title: "Stop a task", fields: ["task", "revision"] },
  recheck: { title: "Run open checks again", fields: ["task", "revision", "candidate"] },
  propose: { title: "Ask to create the branch", fields: ["task", "revision", "candidate", "branch"] },
  deny: { title: "Decline the branch", fields: ["task", "revision", "decision"] },
};

/** These change how a task is shown. They never reach the task rules, write a task or launch anything. */
const LAYOUTS: Record<
  LayoutCommand["t"], { readonly title: string; readonly fields: readonly string[]; readonly personOnly?: string }
> = {
  layout: {
    title: "Save the view of a task", fields: ["task", "revision", "version", "blocks"],
    personOnly: "Only the person chooses how a task is shown.",
  },
  suggest: { title: "Suggest a view of a task", fields: ["task", "revision", "blocks"] },
};

/** A message that joins the request of its task, at once or when its turn comes. */
type Message = Extract<Input, { t: "followup" | "queue" | "replace_queued" }>;
const isMessage = (input: Input): input is Message =>
  input.t === "followup" || input.t === "queue" || input.t === "replace_queued";

/** Codes from app-core and the store that a client knows by another name. */
const ALIASES: Readonly<Record<string, string>> = {
  request_conflict: "identity_conflict",
  person_only: "forbidden",
  receipt_required: "forbidden",
  capability_exceeded: "forbidden",
  unauthorized: "forbidden",
  commit_too_large: "over_limit",
  workspace_full: "over_limit",
  outbox_full: "over_limit",
};

/** The refusals a client may see. Any other code is a host fault and reads as `unavailable`. */
const DETAILS: Readonly<Record<string, string>> = {
  disk_full: "This disk is full, so nothing was recorded. Free some space, then try again.",
  unauthenticated: "This connection is no longer signed in.",
  forbidden: "This connection cannot do that.",
  unknown_tag: "This version does not know that command.",
  invalid_payload: "The request is incomplete, too large or not allowed.",
  identity_conflict: "This request was already used for something else.",
  reply_expired: "This request was accepted earlier and its reply has expired.",
  over_limit: "A limit was reached. Let current work finish first.",
  not_found: "That task or decision does not exist.",
  stale_subject: "The task changed. Review it again.",
  plan_mismatch: "That repository, base or route is not available.",
  outcome_unknown: "The outcome of an earlier run is unknown and must be resolved first.",
  busy: "Current work must end first.",
  stopped: "The task is stopped. Revise it to continue.",
  nothing_running: "Nothing is running.",
  nothing_to_check: "No check needs another run.",
  no_candidate: "There is no finished change yet.",
  already_applied: "This change already has a branch.",
  proof_failed: "A required check or review failed.",
  proof_missing: "A required check or review has no result yet.",
  decision_open: "A decision is already open.",
  decision_closed: "That decision is closed.",
  queue_pending: "A follow-up already waits on this task. Remove it before you change anything else.",
  ...TRAY_DETAILS,
  ...HOLD_DETAILS,
};
const UNAVAILABLE = "Smithers could not confirm this request. Try it again.";
/** `busy` speaks of running work everywhere else, and here work may be running or not. */
const SUGGESTION_WAITS = "A suggested view already waits on this task. The person has to use or dismiss it first.";

const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
const failed = (code: string): Core.Failed => new Core.Failed(code, code);

const strings = (...names: string[]): Core.Flow["payload"] => ({
  type: "object",
  properties: Object.fromEntries(names.map((name) => [name, { type: "string" as const }])),
  required: names,
  additionalProperties: false,
});
/**
 * The same fields and at most the digest of an attachment. app-core bounds a payload to less than an attachment can
 * hold, and a command without one keeps the exact payload, and so the identity, that it always had.
 */
const withTray = (schema: Core.Flow["payload"]): Core.Flow["payload"] =>
  ({ ...schema, properties: { ...schema.properties, tray: { type: "string" as const } } });

function checkedActor(actor: string): string {
  if (!IDENTIFIER.test(actor)) throw new StoreError("invalid_input", "actor");
  return actor;
}

function readTask(value: unknown): Task {
  if (!isTask(value)) throw new StoreError("store_failed", TASK_TABLE);
  return value;
}

function taskOf(output: Core.Json): string {
  const task = typeof output === "object" && output !== null && "task" in output ? output.task : undefined;
  if (typeof task !== "string") throw new StoreError("store_failed", "output");
  return task;
}

function subjectOf(task: Task | null, decision: string): string | null {
  const subject = task === null ? null : applySubject(task, decision);
  return subject === null ? null : digest(subject);
}

/** The host names every branch. A name from an old revision passes here and is refused as stale. */
function branchAllowed(command: Command | LayoutCommand): boolean {
  if (command.t === "start") return command.branch === AUTO_BRANCH;
  if (command.t === "propose") {
    return command.branch === AUTO_BRANCH || ownsBranch(command.branch, command.task, command.revision);
  }
  return true;
}

/**
 * True when `after`, which continues `before`, points at the same source. A reference decides what a model
 * receives, so one more could widen or narrow that. A damaged one points nowhere and never passes.
 */
function keepsSource(before: string, after: string): boolean {
  try {
    return referencesIn(after).length === referencesIn(before).length;
  } catch (error) {
    if (error instanceof ContextError) return false;
    throw error;
  }
}

function codeOf(error: unknown): string {
  if (error instanceof Principal.AuthRefused) return "unauthenticated";
  if (error instanceof StoreError) return error.code;
  if (!(error instanceof Core.CoreError)) return "unexpected";
  return error.reason === "operation_failed" ? error.code ?? "unexpected" : error.reason;
}

/** Restores all state and takes over the store. Rejects when the person session is not the owner's. */
export async function openCatalog(options: CatalogOptions): Promise<Catalog> {
  const { credentials, resolve, store, trays } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  const actor = checkedActor(options.person.actor);
  const { session } = options.person;
  const evidence: Principal.PersonEvidence = { kind: "gui", door: "strip", session };

  const owner = credentials.authority(await Effect.runPromise(credentials.mint(evidence)));
  if (owner === undefined) {
    throw new Principal.AuthRefused({ reason: "not_a_person", detail: "the person session has no authority" });
  }

  // Reports act through an issuer that only this closure holds. The capability is new each time,
  // so no configured credential can carry it.
  const capability = `${REPORT}:${randomUUID()}`;
  const issuer = Principal.make({
    verify: () => Effect.succeed({ subject: owner.subject, session: "host", capabilities: [capability] }),
  });
  const host = await Effect.runPromise(issuer.mint({ kind: "sdk", runCredential: Redacted.make(capability) }));

  /** Runs whose report has just tried to start a waiting message. `report` reads and clears them. */
  const tried = new Set<string>();
  /** Runs whose report is being recorded without the waiting message. */
  const alone = new Set<string>();

  /** The route that this input could start work on, or null when it cannot start any. */
  function routeFor(task: Task, input: Input): string | null {
    if (input.t === "revise" || isMessage(input)) return input.route;
    // Any report can be the last one that a waiting message needs. Without a plan the message is held.
    const isDue = "run" in input && task.queued?.held === false && !alone.has(input.run);
    return isDue ? task.plan.route.id : null;
  }

  function planFor(task: Task | null, input: Input, door: Door): Plan | null {
    if (input.t === "start") return resolve({ repo: input.repo, base: input.base, route: input.route });
    const route = task === null ? null : routeFor(task, input);
    if (task === null || route === null) return null;
    const request = { repo: task.plan.repo, base: task.plan.base, route };
    // These are sent to run now, so the person decides at this moment. A waiting message would run later, when they
    // may have committed since, and agents and voice only ever work on the commit that the repository is at.
    const isDecided = door === "person" && (input.t === "revise" || input.t === "followup");
    return resolve(isDecided ? { ...request, continues: true } : request);
  }

  /** An attachment that was stored before its command, read again and named by the digest that was asked for. */
  interface Brought {
    readonly digest: string;
    readonly tray: Tray;
  }
  function broughtBy(digest: string): Brought | null {
    const text = trays?.read(digest) ?? null;
    const tray = text === null ? null : readTray(text);
    return tray === null ? null : { digest, tray };
  }

  /** The row of attachments after this step, or the code that refuses it. */
  function trayAfter(tx: Tx, before: Task | null, after: Task, brought: Brought | null): TrayRow | null | Core.Failed {
    const held = tx.get(TRAY_TABLE, after.id);
    // A damaged row would hide what the person attached, so no work goes on without it.
    if (held !== undefined && !isTrayRow(held)) return failed("store_failed");
    const isAllowed = brought === null || brought.tray.entries.every((entry) =>
      entry.kind !== "file" || trays?.allows(after.plan.repo, entry) === true);
    if (!isAllowed) return failed("tray_denied");
    const carried = carry(held ?? null, before, after, brought === null ? null : summaryOf(brought.tray, brought.digest));
    if (!carried.ok) return failed(carried.code);
    if (carried.row !== null && carried.row !== held) tx.put(TRAY_TABLE, carried.row.id, carried.row);
    return carried.row;
  }

  /** Asks about the stored proposal and never about values of a request. */
  function heldBy({ candidate, id, plan: { base, repo }, revision }: Task): HoldCode | null {
    if (candidate === null || options.hold === undefined) return null;
    return options.hold({ repo, task: id, revision, base, candidate: candidate.digest, tree: candidate.tree });
  }

  /** Runs inside one app-core commit. Everything written here becomes durable together or not at all. */
  function decide(
    tx: Tx, door: Door, by: string, asked: Input, brought: Brought | null = null,
  ): Core.Json | Core.Failed {
    // Agents and voice may ask for work. Only the person adds to what a model reads beside the request.
    if (brought !== null && door !== "person") return failed("forbidden");
    const first = newId();
    const ids = [first, ...Array.from({ length: LIMITS.requirements - 1 }, () => newId())];
    const stored = tx.get(TASK_TABLE, asked.t === "start" ? first : asked.task);
    const task = stored === undefined ? null : readTask(stored);
    const input = asked.t === "propose" && asked.branch === AUTO_BRANCH && task !== null
      ? { ...asked, branch: task.branch }
      : asked;
    const decided = step(task, input, {
      at: now(),
      door,
      actor: by,
      ids,
      plan: planFor(task, input, door),
      subject: input.t === "propose" ? subjectOf(task, first)
        : input.t === "press" ? subjectOf(task, input.decision)
        : null,
    });
    if (!decided.ok) return failed(decided.code);
    if (input.t === "propose" && input.branch !== task?.branch) return failed("stale_subject");
    // Every other refusal comes first, and declining is always possible. A refusal is not stored, so the same request
    // counts once the hold is gone. A repeated one that was accepted before is answered without coming here.
    if (task !== null && (input.t === "propose" || input.t === "press")) {
      const code = heldBy(task);
      if (code !== null) return failed(code);
    }
    // A waiting message is judged here with the request that it will join, because nobody is asked again later.
    if (isMessage(input) && task !== null && !keepsSource(task.text, continued(task.text, input.text))) {
      return failed("invalid_payload");
    }
    if ("run" in input && decided.task.revision !== task?.revision) tried.add(input.run);
    // Every new revision gets its own name.
    const next: Task = decided.task.revision === task?.revision
      ? decided.task
      : { ...decided.task, branch: taskBranch(decided.task.id, decided.task.revision, decided.task.text) };
    if (!isTask(next)) return failed("bad_context");
    // A stop or a report that starts nothing never depends on what was attached, so it always gets through.
    const isCarried = brought !== null || next.queued?.id !== task?.queued?.id ||
      decided.launches.some(({ flow }) => flow === "attempt" || flow === "review");
    const row = isCarried ? trayAfter(tx, task, next, brought) : null;
    if (row instanceof Core.Failed) return row;
    // Every run in `decided.halts` is stored in this task as withdrawn, which is the halt instruction.
    tx.put(TASK_TABLE, next.id, next);
    if (next.decision !== null) tx.put(DECISIONS, next.decision.id, next.id);
    for (const launch of decided.launches) {
      tx.launch({ id: launch.run, kind: launch.flow, input: withTrays(launch, row) });
    }
    return { task: next.id };
  }

  /** Also runs inside one commit. It reads the task and writes only the row of its view. */
  function show(tx: Tx, by: string, command: LayoutCommand): Core.Json | Core.Failed {
    const task = tx.get(TASK_TABLE, command.task);
    if (task === undefined) return failed("not_found");
    const stored = tx.get(LAYOUT_TABLE, command.task);
    if (stored !== undefined && !isLayout(stored)) return failed("store_failed");
    const door = tx.act === undefined ? "person" : "frame";
    const arranged = arrange(stored ?? null, readTask(task).revision, command, { door, actor: by });
    if (!arranged.ok) return failed(arranged.code);
    tx.put(LAYOUT_TABLE, arranged.layout.id, arranged.layout);
    return { task: arranged.layout.id };
  }

  const flows: Flow[] = [
    ...Object.entries(COMMANDS).map(([t, { fields, title }]): Flow => ({
      tag: `task/${t}`,
      title,
      payload: withTray(strings("actor", ...fields)),
      run: ({ actor: by, tray, ...rest }, tx) => {
        const revision = rest.revision === undefined ? {} : { revision: Number(rest.revision) };
        const command: unknown = { ...rest, ...revision, t };
        if (!isCommand(command)) return failed("invalid_payload");
        const brought = tray === undefined ? null : broughtBy(String(tray));
        // The text was stored just before this commit, so it can only be missing because the store failed.
        if (tray !== undefined && brought === null) return failed("store_failed");
        return decide(tx, tx.act === undefined ? "person" : "frame", String(by), command, brought);
      },
    })),
    ...Object.entries(LAYOUTS).map(([t, { fields, ...about }]): Flow => ({
      ...about,
      tag: `task/${t}`,
      payload: strings("actor", ...fields),
      run: ({ actor: by, ...rest }, tx) => {
        const version = rest.version === undefined ? {} : { version: Number(rest.version) };
        const command: unknown = { ...rest, ...version, revision: Number(rest.revision), t };
        return isLayoutCommand(command) ? show(tx, String(by), command) : failed("invalid_payload");
      },
    })),
    {
      tag: PRESS,
      title: "Create the local branch",
      payload: strings("actor", "decision", "subject"),
      personOnly: "Only the person approves a branch.",
      protected: true,
      run: ({ actor: by, decision, subject }, tx) => {
        const press: unknown = { t: "press", task: tx.get(DECISIONS, String(decision)), decision, subject };
        // An unknown decision has no task, so it does not decode.
        return isPress(press) ? decide(tx, "person", String(by), press) : failed("not_found");
      },
    },
    {
      tag: REPORT,
      title: "Record what a run did",
      payload: strings("door", "actor", "report"),
      capabilities: [capability],
      run: ({ actor: by, door, report }, tx) => {
        const input: unknown = JSON.parse(String(report));
        if (!isReport(input)) return failed("invalid_payload");
        return decide(tx, door === "worker" ? "worker" : "host", String(by), input);
      },
    },
  ];

  let mounted: Promise<Core.Engine> | undefined;
  const mount = (): Promise<Core.Engine> =>
    Effect.runPromise(store.mount({
      credentials: {
        ...credentials,
        authority: (principal) => issuer.authority(principal) ?? credentials.authority(principal),
      },
      flows,
    })).catch((error: unknown) => {
      mounted = undefined;
      throw error;
    });

  async function call(
    client: string, request: string, operation: string, payload: Core.Fields, send: Send,
  ): Promise<Outcome> {
    const intent = bindRequest(client, request, { operation, payload });
    const using = mounted ??= mount();
    let outcome: Outcome;
    try {
      outcome = await Effect.runPromise(Effect.match(send(await using, intent), {
        onFailure: (error): Outcome => ({ ok: false, code: codeOf(error) }),
        onSuccess: ({ journalSeq, output }): Outcome => ({ ok: true, task: taskOf(output), seq: journalSeq }),
      }));
    } catch (error) {
      outcome = { ok: false, code: codeOf(error) };
    }
    // The next call mounts again. This one is not repeated, because a press needs the person.
    if (!outcome.ok && outcome.code === "stale_engine" && mounted === using) mounted = undefined;
    return outcome;
  }

  function reply(operation: string, req: string, outcome: Outcome): Reply {
    if (outcome.ok) return { t: "accepted", req, run: outcome.task, seq: outcome.seq };
    const code = ALIASES[outcome.code] ?? outcome.code;
    const detail = operation === "task/suggest" && code === "busy" ? SUGGESTION_WAITS : DETAILS[code];
    if (detail !== undefined) return { t: "refused", req, code, detail };
    options.onFault?.(operation, outcome.code);
    return { t: "refused", req, code: "unavailable", detail: UNAVAILABLE };
  }

  // The actor is part of the client identity, so delegates that pick the same client name stay apart.
  const submitAs = (by: string, client: string, send: Send, door: "person" | "frame"): FrameClient["submit"] => {
    const identity = digest([by, client]);
    return async ({ expect, payload, req, tag }) => {
      const name = tag.startsWith(TAG_PREFIX) ? tag.slice(TAG_PREFIX.length) : "";
      const isView = Object.hasOwn(LAYOUTS, name);
      if (!isView && !Object.hasOwn(COMMANDS, name)) return reply(tag, req, { ok: false, code: "unknown_tag" });
      const split = splitTray(tag, payload);
      const command = split === null ? null
        : isView ? readLayoutCommand(tag, split.rest, expect) : readCommand(tag, split.rest, expect);
      if (split === null || command === null || !branchAllowed(command)) {
        return reply(tag, req, { ok: false, code: "invalid_payload" });
      }
      const { t, ...fields } = command;
      const operation = `task/${t}`;
      const text = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, String(value)]));
      if (split.tray === null) return reply(operation, req, await call(identity, req, operation, { ...text, actor: by }, send));
      // Nothing of a delegate is stored, not even for a command that would be refused later.
      if (door !== "person") return reply(operation, req, { ok: false, code: "forbidden" });
      if (trays === undefined) return reply(operation, req, { ok: false, code: "invalid_payload" });
      let tray: string;
      try {
        // It is durable before the command that names it. After a refusal the text stays behind and nothing uses it.
        tray = trays.keep(trayText(split.tray));
      } catch (error) {
        return reply(operation, req, { ok: false, code: codeOf(error) });
      }
      return reply(operation, req, await call(identity, req, operation, { ...text, tray, actor: by }, send));
    };
  };

  const asPerson: Send = (engine, intent) =>
    Effect.flatMap(engine.openPerson({ session }), (core) => core.submit(intent));
  const asPress: Send = (engine, intent) =>
    Effect.gen(function* () {
      const core = yield* engine.openPerson({ session });
      const receipt = yield* engine.confirm(evidence, intent);
      return yield* core.submit({ ...intent, receipt });
    });
  const asHost: Send = (engine, intent) => engine.bind(host).submit(intent);

  async function report(door: "worker" | "host", by: string, request: string, input: unknown): Promise<Outcome> {
    if (!isReport(input)) return { ok: false, code: "invalid_payload" };
    const send = (): Promise<Outcome> =>
      call(digest([door, by]), request, REPORT, { door, actor: by, report: canonical(input) }, asHost);
    const first = await send();
    if (!("run" in input) || !tried.delete(input.run) || first.ok || first.code === "stale_engine") return first;
    // The next attempt could not be recorded, for example because the outbox is full. What the run did is a fact
    // that must not wait for that, so it is recorded alone. The content is the same, so a later repeat matches.
    options.onFault?.(REPORT, first.code);
    alone.add(input.run);
    try {
      return await send();
    } finally {
      alone.delete(input.run);
    }
  }

  // Follows the journal. No row is ever removed, so the epoch holds and `seen` stays valid.
  const view = new Map<string, TaskEnvelope>();
  const layouts = new Map<string, LayoutEnvelope>();
  const attached = new Map<string, TrayEnvelope>();
  let seen: Cursor | null = null;
  function refresh(): Cursor {
    for (;;) {
      const page = store.changes(seen);
      for (const { id, row, table } of page.changes) {
        if (table === LAYOUT_TABLE) {
          // It is only a preference, so a damaged one is left out and never hides the tasks.
          if (isLayout(row) && row.id === id) layouts.set(id, { table, id, rev: row.rev, row });
          else options.onFault?.(LAYOUT_TABLE, "store_failed");
        }
        if (table === TRAY_TABLE) {
          // A damaged one cannot be shown. `trayAfter` then also refuses to start more work for that task.
          if (isTrayRow(row) && row.id === id) attached.set(id, { table, id, rev: row.rev, row });
          else options.onFault?.(TRAY_TABLE, "store_failed");
        }
        if (table !== TASK_TABLE) continue;
        const task = readTask(row);
        view.set(task.id, { table, id: task.id, rev: task.rev, row: taskRow(task) });
      }
      seen = page.to;
      if (page.done) return page.to;
    }
  }

  mounted = mount();
  await Effect.runPromise((await mounted).openPerson({ session }));

  return {
    clients: {
      person: (client) => ({
        submit: submitAs(actor, client, asPerson, "person"),
        press: async ({ decision, req, subject }) =>
          reply(PRESS, req, await call(digest([actor, client]), req, PRESS, { actor, decision, subject }, asPress)),
      }),
      frame: (credential, client) => {
        // app-core proves which plugin a session belongs to and takes the actor on trust. This ties the one name
        // that may suggest a view to its own plugin, so no other session can carry it.
        if (credential.actor === SUGGESTER && credential.plugin !== SUGGESTER) {
          throw new StoreError("invalid_input", "actor");
        }
        const from = { session: credential.session, plugin: credential.plugin };
        return {
          submit: submitAs(checkedActor(credential.actor), client, (engine, intent) =>
            Effect.flatMap(engine.openFrame(from), (core) => core.submit(intent)), "frame"),
        };
      },
      tasks: () => {
        const cursor = refresh();
        return { cursor, rows: [...view.values()], layouts: [...layouts.values()], trays: [...attached.values()] };
      },
    },
    workers: {
      fromWorker: (run, request, input) => report("worker", run, request, input),
      fromHost: (request, input) => report("host", "host", request, input),
      runs: () => {
        refresh();
        return [...view.values()].flatMap(({ id, row }) => row.runs.map((run): ActiveRun => ({ ...run, task: id })));
      },
    },
  };
}
