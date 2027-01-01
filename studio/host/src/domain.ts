// The task state machine. step() is pure and synchronous. It decides and the host acts.
// protocol/TASKS.md documents every shape, host duty and refusal. protocol/FOLLOWUP.md documents the follow-up,
// now or once the current work is done.
import { canonical, type Subject } from "./wire.ts";

export const TASK_TABLE = "task";
export const TAG_PREFIX = "task.";
export const LIMITS = {
  textBytes: 16 * 1024,
  noteBytes: 2048,
  idLength: 128,
  nameLength: 64,
  branchLength: 200,
  requirements: 8,
  runs: 32,
} as const;
/** Stands between the request so far and a message that continues it. */
const FOLLOWUP = "\n\nFollow-up:\n";
/** The whole request once `message` continues `text`, whether it goes out at once or waits first. */
export const continued = (text: string, message: string): string => `${text}${FOLLOWUP}${message}`;

type Guard<T> = (value: unknown) => value is T;
type Infer<G> = G extends Guard<infer T> ? T : never;

const encoder = new TextEncoder();
const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const isObject: Guard<Record<string, unknown>> = (value): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** An exact object. A missing, extra or undefined field fails. */
function record<S extends Record<string, Guard<unknown>>>(shape: S): Guard<{ [K in keyof S]: Infer<S[K]> }> {
  const guards: Record<string, Guard<unknown>> = shape;
  const fields = Object.entries(guards);
  return (value): value is { [K in keyof S]: Infer<S[K]> } =>
    isObject(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(([key, guard]) => Object.hasOwn(value, key) && guard(value[key]));
}

function anyOf<G extends Guard<unknown>[]>(...guards: G): Guard<Infer<G[number]>> {
  return (value): value is Infer<G[number]> => guards.some((guard) => guard(value));
}

const oneOf = <T extends string>(...options: T[]): Guard<T> =>
  (value): value is T => options.some((option) => option === value);
const nullable = <T>(guard: Guard<T>): Guard<T | null> =>
  (value): value is T | null => value === null || guard(value);
const list = <T>(guard: Guard<T>, max: number): Guard<T[]> =>
  (value): value is T[] => Array.isArray(value) && value.length <= max && value.every((item: unknown) => guard(item));
const where = <T>(guard: Guard<T>, holds: (value: T) => boolean): Guard<T> =>
  (value): value is T => guard(value) && holds(value);
const matching = (pattern: RegExp, max: number): Guard<string> =>
  (value): value is string => typeof value === "string" && value.length <= max && pattern.test(value);
const prose = (maxBytes: number): Guard<string> =>
  (value): value is string =>
    typeof value === "string" && value.length <= maxBytes && value.trim() !== "" &&
    value.isWellFormed() && encoder.encode(value).length <= maxBytes;

const flag: Guard<boolean> = (value): value is boolean => typeof value === "boolean";
const count: Guard<number> = (value): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const revision = where(count, (value) => value > 0);
const id = matching(/^(?!(?:constructor|prototype)$)[A-Za-z0-9][A-Za-z0-9._:-]*$/, LIMITS.idLength);
const name = matching(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/, LIMITS.nameLength);
const digest = matching(/^[0-9a-f]{64}$/, 64);
const oid = matching(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 64);
// Stricter than Git. No component may start with a dot or dash, or end with a dot or ".lock".
const branch = matching(
  /^(?!.*(?:\.\.|\.(?:lock)?(?:\/|$)))[A-Za-z0-9_][\w.-]*(?:\/[A-Za-z0-9_][\w.-]*)*$/,
  LIMITS.branchLength,
);
const words = prose(LIMITS.textBytes);
const note = prose(LIMITS.noteBytes);

const isRoute = record({ id, provider: id });
const isRequirement = anyOf(
  record({ kind: oneOf("check"), id, spec: digest }),
  record({ kind: oneOf("review"), id, spec: digest, route: isRoute }),
);
export const isPlan = where(
  record({ repo: id, base: oid, route: isRoute, requirements: list(isRequirement, LIMITS.requirements) }),
  (plan) => unique(plan.requirements.map((requirement) => requirement.id)),
);
const isCandidate = record({ digest, tree: oid, diff: digest, files: digest });
const isRun = record({
  id,
  flow: oneOf("attempt", "check", "review", "apply"),
  revision,
  candidate: nullable(digest),
  ref: nullable(id),
  status: oneOf("requested", "acknowledged", "unknown"),
  withdrawn: flag,
  at: count,
});
const verdict = oneOf("passed", "consistent", "failed");
const isProof = record({
  id,
  kind: oneOf("check", "review"),
  independent: flag,
  verdict: nullable(verdict),
  log: nullable(digest),
  failures: count,
});
const isQueued = record({ id, text: words, held: flag });
const taskFields = record({
  id,
  rev: count,
  at: count,
  revision,
  updated: count,
  text: words,
  plan: isPlan,
  branch,
  seed: nullable(digest),
  stopRequested: flag,
  problem: nullable(name),
  note: nullable(note),
  runs: list(isRun, LIMITS.runs),
  candidate: nullable(isCandidate),
  proofs: list(isProof, LIMITS.requirements),
  decision: nullable(record({ id, subject: digest, by: id, at: count })),
  applied: nullable(record({ revision, candidate: digest, branch, commit: oid, decision: id })),
});

export type Plan = Infer<typeof isPlan>;
export type Candidate = Infer<typeof isCandidate>;
export type Run = Infer<typeof isRun>;
export type Proof = Infer<typeof isProof>;
/** One message that waits for the current work. A held one never goes out by itself again. */
export type Queued = Infer<typeof isQueued>;
/** `queued` is absent while nothing waits, never null, so a task from before it existed is still exact. */
export type Task = Infer<typeof taskFields> & { queued?: Queued };
const taskShape: Guard<Task> = (value): value is Task => {
  if (!isObject(value) || !Object.hasOwn(value, "queued")) return taskFields(value);
  const { queued, ...rest } = value;
  return isQueued(queued) && taskFields(rest);
};

const subject = { task: id, revision };
/** What a person or a delegated frame may submit. */
export const isCommand = anyOf(
  record({ t: oneOf("start"), text: words, repo: id, base: oid, route: id, branch }),
  record({ t: oneOf("revise"), ...subject, text: words, route: id }),
  record({ t: oneOf("followup"), ...subject, text: words, route: id }),
  record({ t: oneOf("queue"), ...subject, text: words, route: id }),
  record({ t: oneOf("replace_queued"), ...subject, text: words, route: id, ticket: id }),
  record({ t: oneOf("unqueue"), ...subject, ticket: id }),
  record({ t: oneOf("stop"), ...subject }),
  record({ t: oneOf("recheck"), ...subject, candidate: digest }),
  record({ t: oneOf("propose"), ...subject, candidate: digest, branch }),
  record({ t: oneOf("deny"), ...subject, decision: id }),
);
/** The only approval. It is separate so that no submitted command can decode as one. */
export const isPress = record({ t: oneOf("press"), task: id, decision: id, subject: digest });
/** Worker and host observations. Never decode these from a client frame. */
export const isReport = anyOf(
  record({ t: oneOf("acknowledge"), ...subject, run: id }),
  record({ t: oneOf("progress"), ...subject, run: id, note }),
  record({ t: oneOf("candidate"), ...subject, run: id, candidate: isCandidate }),
  record({ t: oneOf("edited"), ...subject, previous: digest, candidate: isCandidate }),
  record({ t: oneOf("proved"), task: id, run: id, candidate: digest, verdict, log: digest }),
  record({ t: oneOf("applied"), task: id, run: id, commit: oid }),
  record({ t: oneOf("settled"), task: id, run: id, outcome: oneOf("ended", "unknown"), code: name }),
);
export type Command = Infer<typeof isCommand>;
export type Press = Infer<typeof isPress>;
export type Report = Infer<typeof isReport>;
export type Input = Command | Press | Report;

const door = oneOf("person", "frame", "worker", "host");
const isContext = record({
  at: count,
  door,
  actor: id,
  ids: where(list(id, LIMITS.runs), unique),
  plan: nullable(isPlan),
  subject: nullable(digest),
});
export type Door = Infer<typeof door>;
export type Context = Infer<typeof isContext>;

const origin = { run: id, task: id, revision, repo: id, base: oid };
const sealed = { ...origin, candidate: digest, tree: oid };
const proving = { ...sealed, requirement: id, spec: digest };
const plainLaunch = anyOf(
  record({ flow: oneOf("attempt"), ...origin, route: id, text: words, seed: nullable(digest) }),
  record({ flow: oneOf("check"), ...proving }),
  record({ flow: oneOf("review"), ...proving, route: id, text: words }),
  record({ flow: oneOf("apply"), ...sealed, branch, decision: id, subject: digest, by: id }),
);
/** 1 to 16 digests with a comma between them, oldest first. See protocol/TRAY.md. */
const digests = matching(/^[0-9a-f]{64}(?:,[0-9a-f]{64}){0,15}$/, 16 * 65);
type WithTray<L> = L extends { flow: "attempt" | "review" } ? L & { tray?: string } : L;
/**
 * `tray` names the context that the person attached. It is absent without any, never null, so a launch from before it
 * existed is still exact. Only the two flows that send the request to a model can have it.
 */
export type Launch = WithTray<Infer<typeof plainLaunch>>;
export const isLaunch: Guard<Launch> = (value): value is Launch => {
  if (!isObject(value) || !Object.hasOwn(value, "tray")) return plainLaunch(value);
  const { tray, ...rest } = value;
  return digests(tray) && plainLaunch(rest) && (rest.flow === "attempt" || rest.flow === "review");
};

export type Refusal =
  | "bad_context" | "forbidden" | "invalid_payload" | "task_exists" | "not_found" | "stale_subject" | "plan_mismatch"
  | "outcome_unknown" | "busy" | "over_limit" | "stopped" | "nothing_running" | "nothing_to_check"
  | "no_candidate" | "already_applied" | "proof_failed" | "proof_missing" | "decision_open"
  | "decision_closed" | "stale_run" | "not_acknowledged" | "invalid_verdict" | "queue_pending";
export type Step =
  | { ok: true; task: Task; launches: Launch[]; halts: string[] }
  | { ok: false; code: Refusal };

const DOORS: Record<Input["t"], readonly Door[]> = {
  start: ["person", "frame"],
  revise: ["person", "frame"],
  followup: ["person", "frame"],
  queue: ["person", "frame"],
  replace_queued: ["person", "frame"],
  unqueue: ["person", "frame"],
  stop: ["person", "frame"],
  recheck: ["person", "frame"],
  propose: ["person", "frame"],
  deny: ["person", "frame"],
  press: ["person"],
  acknowledge: ["worker"],
  progress: ["worker"],
  candidate: ["host"],
  edited: ["host"],
  proved: ["host"],
  applied: ["host"],
  settled: ["host"],
};
/** All that would change the request or its work. A waiting message gives way only to Stop and to its own ticket. */
const CLOSED_BY_QUEUE: ReadonlySet<Input["t"]> =
  new Set<Input["t"]>(["revise", "followup", "queue", "recheck", "propose", "edited"]);

/** Joins the parts of a submit frame. The payload may not restate t, task or revision. */
export function readCommand(tag: string, payload: unknown, expect?: Subject): Command | null {
  if (!tag.startsWith(TAG_PREFIX) || !isObject(payload)) return null;
  if (["t", "task", "revision"].some((key) => Object.hasOwn(payload, key))) return null;
  const command: unknown = { ...payload, ...expect, t: tag.slice(TAG_PREFIX.length) };
  return isCommand(command) ? command : null;
}

/** Why Apply cannot be proposed or pressed now, or null when it can. */
export function applyBlock(task: Task): Refusal | null {
  if (task.runs.some((run) => run.status === "unknown")) return "outcome_unknown";
  if (task.stopRequested) return "stopped";
  if (task.runs.length > 0) return "busy";
  if (task.candidate === null) return "no_candidate";
  if (task.applied?.candidate === task.candidate.digest) return "already_applied";
  if (task.proofs.some((proof) => proof.verdict === "failed")) return "proof_failed";
  if (task.proofs.some((proof) => proof.verdict === null)) return "proof_missing";
  return task.queued === undefined ? null : "queue_pending";
}

/** Validates a stored task, including the relations between its fields. */
export const isTask: Guard<Task> = where(taskShape, (task) => {
  const required = task.candidate === null ? [] : task.plan.requirements;
  return task.updated <= task.revision &&
    unique(task.runs.map((run) => run.id)) &&
    task.runs.every((run) =>
      run.revision <= task.revision &&
      (run.candidate === null) === (run.flow === "attempt") &&
      (run.ref === null) === (run.flow === "attempt")) &&
    task.proofs.map((proof) => proof.id).join(" ") === required.map((item) => item.id).join(" ") &&
    (task.decision === null || applyBlock(task) === null);
});

export type Evidence = {
  label: "unchecked" | "failed" | "consistent" | "verified";
  checks: number;
  passed: number;
  consistent: number;
  reviews: number;
  independent: number;
  failures: number;
};

/** Counts evidence for the current candidate. A review never improves the label. */
export function evidence({ proofs }: Task): Evidence {
  const tally = (kind: Proof["kind"], ...verdicts: Proof["verdict"][]) =>
    proofs.filter((proof) => proof.kind === kind && verdicts.includes(proof.verdict));
  const checks = proofs.filter((proof) => proof.kind === "check").length;
  const passed = tally("check", "passed").length;
  const consistent = tally("check", "consistent").length;
  const reviews = tally("review", "passed");
  let label: Evidence["label"] = consistent > 0 ? "consistent" : "verified";
  if (checks === 0 || passed + consistent < checks) label = "unchecked";
  if (tally("check", "failed").length > 0) label = "failed";
  return {
    label, checks, passed, consistent,
    reviews: reviews.length,
    independent: reviews.filter((proof) => proof.independent).length,
    failures: proofs.reduce((sum, proof) => sum + proof.failures, 0),
  };
}

export type Phase =
  | "starting" | "working" | "checking" | "review" | "deciding" | "applying" | "applied"
  | "stopping" | "stopped" | "failed" | "unknown";

export function phase(task: Task): Phase {
  if (task.runs.some((run) => run.status === "unknown")) return "unknown";
  const active = task.runs.find((run) => !run.withdrawn);
  if (active?.flow === "apply") return "applying";
  if (active?.flow === "attempt") return active.status === "requested" ? "starting" : "working";
  if (active !== undefined) return "checking";
  if (task.stopRequested && task.runs.length > 0) return "stopping";
  if (task.candidate !== null && task.applied?.candidate === task.candidate.digest) return "applied";
  if (task.stopRequested) return "stopped";
  if (task.candidate === null) return "failed";
  return task.decision === null ? "review" : "deciding";
}

/** The published row. It adds derived fields so that no client repeats these rules. */
export function taskRow(task: Task) {
  return {
    ...task,
    phase: phase(task),
    evidence: evidence(task),
    blocked: applyBlock(task),
    workersUpdated: task.updated === task.revision,
  };
}
export type TaskRow = ReturnType<typeof taskRow>;

/** Exactly what a person approves. The host hashes its canonical JSON with SHA-256. */
export function applySubject(task: Task, decision: string, target: string = task.branch) {
  if (task.candidate === null) return null;
  const { digest: candidate, tree, diff } = task.candidate;
  return {
    kind: "apply", task: task.id, revision: task.revision, decision,
    repo: task.plan.repo, base: task.plan.base, branch: target,
    candidate, tree, diff, evidence: evidence(task),
  };
}

const refuse = (code: Refusal): Step => ({ ok: false, code });
const accept = (task: Task, context: Context, launches: Launch[] = [], halts: string[] = []): Step =>
  ({ ok: true, task: { ...task, rev: task.rev + 1, at: context.at }, launches, halts });

const originOf = (task: Task, run: string) =>
  ({ run, task: task.id, revision: task.revision, repo: task.plan.repo, base: task.plan.base });
const runIds = (task: Task): string[] => task.runs.map((run) => run.id);
const without = (task: Task, run: Run): Run[] => task.runs.filter((other) => other.id !== run.id);
const replaced = (task: Task, run: Run): Run[] => task.runs.map((other) => (other.id === run.id ? run : other));
const current = (task: Task, run: string, ...flows: Run["flow"][]): Run | undefined =>
  task.runs.find((found) => found.id === run && !found.withdrawn && flows.includes(found.flow));

/** Withdrawn runs stay listed until the host confirms their end. Their results never publish. */
const withdraw = (task: Task): Task =>
  ({ ...task, decision: null, runs: task.runs.map((run): Run => ({ ...run, withdrawn: true })) });

/** Why no replacement work may start, or null. The last rule keeps room for every proof run. */
function launchBlock(task: Task): Refusal | null {
  if (task.runs.some((run) => run.status === "unknown")) return "outcome_unknown";
  if (task.runs.some((run) => run.flow === "apply")) return "busy";
  return task.runs.length + LIMITS.requirements < LIMITS.runs ? null : "over_limit";
}

/** Why a message may not continue this task, or null. A stop, a decision and a branch wait for a clear choice. */
function followupBlock(task: Task): Refusal | null {
  const blocked = launchBlock(task);
  if (blocked !== null) return blocked;
  if (task.stopRequested) return "stopped";
  if (task.decision !== null) return "decision_open";
  return task.candidate !== null && task.applied?.candidate === task.candidate.digest ? "already_applied" : null;
}

/** True once the current work can no longer complete with everything passed and nothing left open. */
const isSpoiled = (task: Task): boolean =>
  task.stopRequested || task.problem !== null || task.runs.some((run) => run.status === "unknown") ||
  task.proofs.some((proof) => proof.verdict === "failed" || proof.verdict === "consistent");

/** Why no message may wait for this task, or null. It waits only for work that can still complete cleanly. */
function queueBlock(task: Task): Refusal | null {
  if (task.runs.some((run) => run.status === "unknown")) return "outcome_unknown";
  if (task.stopRequested) return "stopped";
  const active = task.runs.find((run) => !run.withdrawn);
  if (active === undefined) return "nothing_running";
  if (active.flow === "apply") return "busy";
  if (task.proofs.some((proof) => proof.verdict === "failed")) return "proof_failed";
  return isSpoiled(task) ? "proof_missing" : null;
}

/** Records each launch as a requested run, so the task and its outbox change together. */
function dispatch(task: Task, launches: Launch[], context: Context, halts: string[] = []): Step {
  const runs = launches.map((launch): Run => ({
    id: launch.run,
    flow: launch.flow,
    revision: launch.revision,
    candidate: launch.flow === "attempt" ? null : launch.candidate,
    ref: launch.flow === "attempt" ? null : launch.flow === "apply" ? launch.decision : launch.requirement,
    status: "requested",
    withdrawn: false,
    at: context.at,
  }));
  // The note belongs to the attempt that wrote the change, so checks and Apply leave it readable.
  const note = launches.some(({ flow }) => flow === "attempt") ? null : task.note;
  return accept({ ...task, problem: null, note, runs: [...task.runs, ...runs] }, context, launches, halts);
}

function attempt(task: Task, run: string | undefined, context: Context, halts: string[] = []): Step {
  if (run === undefined) return refuse("bad_context");
  const { text, seed, plan } = task;
  return dispatch(task, [{ flow: "attempt", ...originOf(task, run), route: plan.route.id, text, seed }], context, halts);
}

function prove(task: Task, candidate: Candidate, wanted: string[], context: Context, halts: string[] = []): Step {
  const launches: Launch[] = [];
  for (const requirement of task.plan.requirements) {
    if (!wanted.includes(requirement.id)) continue;
    const run = context.ids[launches.length];
    if (run === undefined) return refuse("bad_context");
    const common = {
      ...originOf(task, run), candidate: candidate.digest, tree: candidate.tree,
      requirement: requirement.id, spec: requirement.spec,
    };
    launches.push(requirement.kind === "check"
      ? { flow: "check", ...common }
      : { flow: "review", ...common, route: requirement.route.id, text: task.text });
  }
  const proofs = task.proofs.map((proof): Proof => (wanted.includes(proof.id) ? { ...proof, verdict: null } : proof));
  return dispatch({ ...task, proofs }, launches, context, halts);
}

/** Installs a candidate. All earlier evidence and any open decision expire with the old one. */
function publish(task: Task, candidate: Candidate, context: Context, halts: string[] = []): Step {
  const { requirements, route } = task.plan;
  const proofs = requirements.map((item): Proof => ({
    id: item.id,
    kind: item.kind,
    independent: item.kind === "review" && item.route.provider !== route.provider,
    verdict: null,
    log: null,
    failures: 0,
  }));
  return prove({ ...task, candidate, proofs, decision: null }, candidate, proofs.map((proof) => proof.id), context, halts);
}

function agreed(plan: Plan | null, repo: string, base: string, route: string): Plan | null {
  return plan !== null && plan.repo === repo && plan.base === base && plan.route.id === route ? plan : null;
}

function start(input: Extract<Input, { t: "start" }>, context: Context): Step {
  const plan = agreed(context.plan, input.repo, input.base, input.route);
  if (plan === null) return refuse("plan_mismatch");
  const [task, run] = context.ids;
  if (task === undefined) return refuse("bad_context");
  return attempt({
    id: task, rev: 0, at: context.at, revision: 1, updated: 0, text: input.text, plan, branch: input.branch,
    seed: null, stopRequested: false, problem: null, note: null, runs: [], candidate: null, proofs: [],
    decision: null, applied: null,
  }, run, context);
}

/** Starts the next revision from the last sealed change. Everything that still runs is withdrawn. */
function advance(task: Task, text: string, route: string, context: Context): Step {
  const plan = agreed(context.plan, task.plan.repo, task.plan.base, route);
  if (plan === null) return refuse("plan_mismatch");
  return attempt({
    ...withdraw(task), revision: task.revision + 1, text, plan,
    seed: task.candidate?.digest ?? task.seed, stopRequested: false, candidate: null, proofs: [],
  }, context.ids[0], context, runIds(task));
}

const isSamePlan = (plan: Plan | null, other: Plan): boolean =>
  plan !== null && canonical(plan) === canonical(other);

/** Lets a message wait under a new ticket, in place of any other. The work and the request must be able to take it. */
function defer(task: Task, { route, text }: { route: string; text: string }, context: Context): Step {
  const blocked = queueBlock(task);
  if (blocked !== null) return refuse(blocked);
  if (route !== task.plan.route.id || !isSamePlan(context.plan, task.plan)) return refuse("plan_mismatch");
  if (!words(continued(task.text, text))) return refuse("invalid_payload");
  const [ticket] = context.ids;
  // A reused ticket would let an old screen remove or replace words that it never showed.
  if (ticket === undefined || ticket === task.queued?.id) return refuse("bad_context");
  return accept({ ...task, queued: { id: ticket, text, held: false } }, context);
}

/**
 * Decides after each accepted step what becomes of a message that waits. It goes on waiting while the work is
 * clean, also for earlier runs that have not ended. Once nothing runs and everything passed under the same plan,
 * it goes out as the next revision, in this very step. In every other case it is held, and nothing releases a
 * held one, so no replay, restart or late report can send it. It never refuses the step that was accepted.
 */
function settleQueue(done: Extract<Step, { ok: true }>, context: Context): Step {
  const { queued, ...task } = done.task;
  if (queued === undefined || queued.held) return done;
  if (!isSpoiled(task)) {
    if (task.runs.length > 0) return done;
    const text = continued(task.text, queued.text);
    const isComplete = applyBlock(task) === null && task.decision === null && task.updated === task.revision;
    if (isComplete && words(text) && isSamePlan(context.plan, task.plan)) {
      const next = advance(task, text, task.plan.route.id, context);
      // Both changes are one accepted step.
      if (next.ok) return { ...next, task: { ...next.task, rev: task.rev } };
    }
  }
  return { ...done, task: { ...task, queued: { ...queued, held: true } } };
}

/** Decides one input. A refusal changes nothing. The task passed in is never modified. */
export function step(task: Task | null, input: Input, context: Context): Step {
  const done = decide(task, input, context);
  return done.ok ? settleQueue(done, context) : done;
}

function decide(task: Task | null, input: Input, context: Context): Step {
  if (!isContext(context)) return refuse("bad_context");
  if (!DOORS[input.t].includes(context.door)) return refuse("forbidden");
  if (input.t === "start") return task === null ? start(input, context) : refuse("task_exists");
  if (task === null || input.task !== task.id) return refuse("not_found");
  if (task.runs.some((run) => context.ids.includes(run.id))) return refuse("bad_context");
  // Stop also works from an old screen, because a race with a correction must not keep work alive.
  if (input.t !== "stop" && "revision" in input && input.revision !== task.revision) return refuse("stale_subject");
  if (task.queued !== undefined && CLOSED_BY_QUEUE.has(input.t)) return refuse("queue_pending");

  switch (input.t) {
    case "revise": {
      const blocked = launchBlock(task);
      return blocked === null ? advance(task, input.text, input.route, context) : refuse(blocked);
    }
    case "followup": {
      const blocked = followupBlock(task);
      if (blocked !== null) return refuse(blocked);
      if (input.route !== task.plan.route.id) return refuse("plan_mismatch");
      const text = continued(task.text, input.text);
      return words(text) ? advance(task, text, input.route, context) : refuse("invalid_payload");
    }
    case "queue":
      return defer(task, input, context);
    case "replace_queued": {
      // One step, so no failure can lose the old words without the new ones. A held message is never released here.
      const { queued } = task;
      if (queued === undefined || queued.held || queued.id !== input.ticket) return refuse("stale_subject");
      return defer(task, input, context);
    }
    case "unqueue": {
      // The ticket names one message, so an old screen cannot remove the one that came after it.
      const { queued, ...rest } = task;
      return queued?.id === input.ticket ? accept(rest, context) : refuse("stale_subject");
    }
    case "stop":
      if (task.runs.length === 0) return refuse("nothing_running");
      return accept({ ...withdraw(task), stopRequested: true }, context, [], runIds(task));
    case "recheck": {
      if (task.runs.length > 0) return refuse(launchBlock(task) ?? "busy");
      if (task.stopRequested) return refuse("stopped");
      if (task.candidate === null) return refuse("no_candidate");
      if (task.candidate.digest !== input.candidate) return refuse("stale_subject");
      const open = task.proofs.filter((proof) => proof.verdict === null || proof.verdict === "failed");
      if (open.length === 0) return refuse("nothing_to_check");
      return prove(task, task.candidate, open.map((proof) => proof.id), context);
    }
    case "propose": {
      if (task.decision !== null) return refuse("decision_open");
      const blocked = applyBlock(task);
      if (blocked !== null) return refuse(blocked);
      if (task.candidate?.digest !== input.candidate) return refuse("stale_subject");
      const [decision] = context.ids;
      if (decision === undefined || context.subject === null) return refuse("bad_context");
      return accept({
        ...task, branch: input.branch,
        decision: { id: decision, subject: context.subject, by: context.actor, at: context.at },
      }, context);
    }
    case "deny":
      if (task.decision?.id !== input.decision) return refuse("decision_closed");
      return accept({ ...task, decision: null }, context);
    case "press": {
      const { decision, candidate } = task;
      if (decision === null || candidate === null || decision.id !== input.decision) return refuse("decision_closed");
      if (input.subject !== decision.subject || context.subject !== decision.subject) return refuse("stale_subject");
      const blocked = applyBlock(task);
      if (blocked !== null) return refuse(blocked);
      const [run] = context.ids;
      if (run === undefined) return refuse("bad_context");
      return dispatch({ ...task, decision: null }, [{
        flow: "apply", ...originOf(task, run), candidate: candidate.digest, tree: candidate.tree,
        branch: task.branch, decision: decision.id, subject: decision.subject, by: context.actor,
      }], context);
    }
    case "acknowledge":
    case "progress": {
      if (input.run !== context.actor) return refuse("forbidden");
      const run = current(task, input.run, "attempt");
      if (run === undefined) return refuse("stale_run");
      if (input.t === "progress") {
        if (run.status !== "acknowledged") return refuse("not_acknowledged");
        return accept({ ...task, note: input.note }, context);
      }
      if (run.status !== "requested") return refuse("stale_run");
      const runs = replaced(task, { ...run, status: "acknowledged" });
      return accept({ ...task, updated: task.revision, runs }, context);
    }
    case "candidate": {
      const run = current(task, input.run, "attempt");
      if (run === undefined) return refuse("stale_run");
      if (task.updated !== task.revision) return refuse("not_acknowledged");
      return publish({ ...task, runs: without(task, run) }, input.candidate, context);
    }
    case "edited": {
      const blocked = launchBlock(task);
      if (blocked !== null) return refuse(blocked);
      if (task.stopRequested) return refuse("stopped");
      if (task.candidate === null) return refuse("no_candidate");
      if (task.candidate.digest !== input.previous) return refuse("stale_subject");
      return publish(withdraw(task), input.candidate, context, runIds(task));
    }
    case "proved": {
      const run = current(task, input.run, "check", "review");
      if (run === undefined) return refuse("stale_run");
      if (run.candidate !== input.candidate) return refuse("stale_subject");
      if (run.flow === "review" && input.verdict === "consistent") return refuse("invalid_verdict");
      const failed = input.verdict === "failed" ? 1 : 0;
      const proofs = task.proofs.map((proof): Proof => proof.id === run.ref
        ? { ...proof, verdict: input.verdict, log: input.log, failures: proof.failures + failed }
        : proof);
      return accept({ ...task, proofs, runs: without(task, run) }, context);
    }
    case "applied": {
      // A created branch is a fact, so it is recorded even after Stop or an unknown outcome.
      const run = task.runs.find((found) => found.id === input.run && found.flow === "apply");
      if (run === undefined || run.candidate === null || run.ref === null) return refuse("stale_run");
      const applied = {
        revision: run.revision, candidate: run.candidate, branch: task.branch,
        commit: input.commit, decision: run.ref,
      };
      return accept({ ...task, applied, problem: null, runs: without(task, run) }, context);
    }
    case "settled": {
      const run = task.runs.find((found) => found.id === input.run);
      if (run === undefined) return refuse("stale_run");
      const runs = input.outcome === "ended" ? without(task, run) : replaced(task, { ...run, status: "unknown" });
      // The first report of an unknown outcome says why. The report that closes it knows no better reason.
      const kept = run.withdrawn || (run.status === "unknown" && input.outcome === "ended" && task.problem !== null);
      return accept({ ...task, runs, problem: kept ? task.problem : input.code }, context);
    }
  }
}
