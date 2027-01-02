import { Principal } from "@smthrs/app-core";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_BRANCH, type PlanRequest } from "../src/catalog.ts";
import type { Delegation } from "../src/cloud-delegation.ts";
import type { Round, Schedule } from "../src/cloud-schedule.ts";
import { type Candidate, isLaunch, type Launch, type Plan, type TaskRow } from "../src/domain.ts";
import { Operations } from "../src/operations.ts";
import type { PressCommand, SubmitCommand } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import type { JsonObject, Row } from "../src/wire.ts";
import { openWorkspace, SCHEDULE_PENDING, type WorkspaceEnact, type WorkspaceOptions } from "../src/workspace.ts";

setDefaultTimeout(60_000);

const OWNER = "owner";
const PLUGIN = "helper";
const PERSON = { session: "person-secret", actor: "person-1" };
const FRAME = { session: "frame-secret", plugin: PLUGIN, actor: PLUGIN };
const BASE = "0123456789abcdef0123456789abcdef01234567";
const COMMIT = "89abcdef0123456789abcdef0123456789abcdef";
const hex = (digit: string): string => digit.repeat(64);
const CANDIDATE: Candidate = { digest: hex("b"), tree: COMMIT, diff: hex("c"), files: hex("d") };

const grants: Record<string, Principal.Grant> = {
  [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] },
  [FRAME.session]: {
    kind: "gui", door: "frame", plugin: PLUGIN, subject: OWNER, session: "frame", capabilities: [],
  },
};

const REPO: Row = {
  table: "repo", id: "orchard", rev: 1,
  row: {
    id: "orchard", name: "Orchard", base: BASE, branch: "main", excluded: 0, where: "This Mac", ready: true,
    reason: null,
  },
};
const route = (id: string, role: string): Row => ({
  table: "route", id, rev: 1,
  row: {
    id, name: id, provider: "anthropic", model: id, effort: "high", account: "Work", payer: "Plan",
    destination: "Anthropic", role, ready: true, reason: null,
  },
});
const ROWS = [REPO, route("opus", "build"), route("second", "review")];

const planWith = (...checks: string[]) => ({ base, repo, route: id }: PlanRequest): Plan => ({
  repo, base, route: { id, provider: "anthropic" },
  requirements: checks.map((check) => ({ kind: "check", id: check, spec: hex("a") })),
});

/** Every launch succeeds, and the attempt acknowledges its scope first. */
const happy: WorkspaceEnact = async (launch, _signal, accept, channel) => {
  const { run, task } = launch;
  switch (launch.flow) {
    case "attempt":
      await channel?.acknowledge();
      return { t: "candidate", task, revision: launch.revision, run, candidate: CANDIDATE };
    case "check":
    case "review":
      return { t: "proved", task, run, candidate: launch.candidate, verdict: "passed", log: hex("e") };
    case "apply":
      accept(COMMIT);
      return { t: "applied", task, run, commit: COMMIT };
  }
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const scratch = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-workspace-")));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
};

const open = async (base: string, enact: WorkspaceEnact = happy, options: Partial<WorkspaceOptions> = {}) => {
  const directory = join(base, "state");
  const store = StateStore.open({ directory, outside: [], workspace: "orchard", owner: OWNER });
  cleanups.push(() => store.close());
  const calls: Launch[] = [];
  const faults: string[] = [];
  const waiting: Array<() => void> = [];
  const workspace = await openWorkspace({
    store,
    directory,
    credentials: Principal.make({ verify: Principal.sessions(grants, { [PLUGIN]: [] }) }),
    person: PERSON,
    resolve: planWith("unit"),
    rows: ROWS,
    readBlob: () => null,
    enact: (launch, ...rest) => {
      calls.push(launch);
      for (const check of waiting) check();
      return enact(launch, ...rest);
    },
    onFault: (where, code) => faults.push(`${where}/${code}`),
    ...options,
  });
  cleanups.push(() => workspace.close());
  /** Resolves once this many launches have been enacted. */
  const called = (count: number): Promise<void> =>
    new Promise((resolve) => {
      const check = (): void => {
        if (calls.length >= count) resolve();
      };
      waiting.push(check);
      check();
    });
  const shut = async (): Promise<void> => {
    expect(await workspace.close()).toBe(true);
    store.close();
  };
  return { ...workspace, store, calls, faults, called, shut };
};
type App = Awaited<ReturnType<typeof open>>;

const caller = (req: string) => ({ via: "web" as const, client: "window", req });
const start = (req: string, changes: JsonObject = {}): SubmitCommand => ({
  ...caller(req), tag: "task.start",
  payload: { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH, ...changes },
});
const stop = (req: string, { id, revision }: TaskRow): SubmitCommand =>
  ({ ...caller(req), tag: "task.stop", payload: {}, expect: { task: id, revision } });

const tasks = (app: App): TaskRow[] =>
  app.service.view().rows.filter(({ table }) => table === "task").map(({ row }) => row as unknown as TaskRow);
const taskAt = (app: App, index = 0): TaskRow => {
  const found = tasks(app)[index];
  if (found === undefined) throw new Error("expected a task");
  return found;
};

const until = (app: App, holds: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    const check = (): void => {
      if (!holds()) return;
      off();
      resolve();
    };
    const off = app.onCommit(check);
    check();
  });

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

/** Runs a new task up to an open decision that a delegate proposed. */
const decide = async (app: App): Promise<PressCommand> => {
  expect(await app.service.submit(start("r1"))).toMatchObject({ ok: true });
  await app.idle();
  const { branch, id, revision } = taskAt(app);
  const proposed = await app.frame(FRAME, "window").submit({
    t: "submit", req: "r2", tag: "task.propose", payload: { candidate: CANDIDATE.digest, branch },
    expect: { task: id, revision },
  });
  expect(proposed.t).toBe("accepted");
  const { decision } = taskAt(app);
  if (decision === null) throw new Error("expected a decision");
  return { ...caller("r3"), decision: decision.id, subject: decision.subject };
};

test("a task runs from submit to a confirmed branch and a lost reply is replayed", async () => {
  const base = scratch();
  const app = await open(base);
  let published = "";
  app.onCommit(() => {
    published = app.service.view().cursor;
  });
  app.start();
  const press = await decide(app);
  expect(taskAt(app)).toMatchObject({ phase: "deciding", evidence: { label: "verified" }, workersUpdated: true });

  const before = app.store.cursor();
  expect(await app.service.replay(press)).toBeNull();
  expect(await app.service.press({ ...press, subject: hex("0") })).toEqual({ ok: false, code: "stale_subject" });
  expect(app.store.cursor()).toEqual(before);

  const pressed = await app.service.press(press);
  expect(pressed).toMatchObject({ ok: true, run: taskAt(app).id });
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "applied", applied: { commit: COMMIT, decision: press.decision } });
  const final = app.service.view();
  expect(published).toBe(final.cursor);

  expect(await app.service.replay(press)).toEqual(pressed);
  expect(await app.service.replay({ ...press, subject: hex("0") })).toEqual({ ok: false, code: "identity_conflict" });
  expect(await app.service.replay({ ...press, via: "native" })).toBeNull();
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check", "apply"]);
  expect(app.store.outbox().items).toEqual([]);
  expect(new Operations(app.store.db).page("undelivered").items).toEqual([]);
  expect(app.faults).toEqual([]);
  await app.shut();

  const again = await open(base);
  again.start();
  expect(await again.service.replay(press)).toEqual(pressed);
  await again.idle();
  expect(again.service.view()).toEqual(final);
  expect(again.calls).toEqual([]);
});

test("a frame can ask and can never approve", async () => {
  const app = await open(scratch());
  app.start();
  const press = await decide(app);
  const frame = app.frame(FRAME, "window");
  expect(Object.keys(frame)).toEqual(["submit"]);
  const { decision, subject } = press;
  expect(await frame.submit({ t: "submit", req: "x1", tag: "task.press", payload: { decision, subject } }))
    .toMatchObject({ t: "refused", code: "unknown_tag" });
  expect(() => app.frame({ ...FRAME, actor: PERSON.actor }, "window")).toThrow("invalid_input");

  // A delegate that used the same client and request names does not turn a first press into a repeat.
  const { payload, tag } = start("unused");
  expect(await frame.submit({ t: "submit", req: press.req, tag, payload })).toMatchObject({ t: "accepted" });
  expect(await app.service.replay(press)).toBeNull();
  await app.idle();
  expect(app.calls.some(({ flow }) => flow === "apply")).toBe(false);
});

test("dispatch is bounded and shared between tasks", async () => {
  const held: Array<() => void> = [];
  let holding = true;
  let running = 0;
  let peak = 0;
  const app = await open(scratch(), async (launch, ...rest) => {
    peak = Math.max(peak, ++running);
    if (holding && launch.flow === "check") await new Promise<void>((resolve) => held.push(resolve));
    running--;
    return happy(launch, ...rest);
  }, { concurrency: 2, resolve: planWith("one", "two", "three") });
  app.start();
  await app.service.submit(start("r1"));
  await app.called(3);
  await app.service.submit(start("r2"));
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check", "check"]);

  // The third check is older, but its task already has a running check.
  held.shift()?.();
  await app.called(4);
  expect(app.calls[3]).toMatchObject({ flow: "attempt", task: taskAt(app, 1).id });
  holding = false;
  for (const release of held.splice(0)) release();
  await app.idle();
  expect(peak).toBe(2);
  expect(app.calls).toHaveLength(8);
  expect(tasks(app).map(({ phase }) => phase)).toEqual(["review", "review"]);
});

test("stop ends queued work without a slot and aborts running work", async () => {
  const app = await open(scratch(), async ({ run, task }, signal) => {
    await aborted(signal);
    return { t: "settled", task, run, outcome: "ended", code: "stopped" };
  }, { concurrency: 1 });
  app.start();
  await app.service.submit(start("r1"));
  await app.called(1);
  await app.service.submit(start("r2"));
  await app.service.submit(stop("r3", taskAt(app, 1)));
  await until(app, () => taskAt(app, 1).phase === "stopped");
  expect(taskAt(app).phase).toBe("starting");

  await app.service.submit(stop("r4", taskAt(app)));
  await app.idle();
  expect(tasks(app).map(({ phase }) => phase)).toEqual(["stopped", "stopped"]);
  expect(app.calls).toHaveLength(1);
  expect(app.store.outbox().items).toEqual([]);
  expect(app.unresolved()).toEqual([]);
});

test("a late or unacknowledged result is archived and never published", async () => {
  let acknowledges = false;
  const app = await open(scratch(), async ({ revision, run, task }, signal, _accept, channel) => {
    if (acknowledges) {
      await channel?.acknowledge();
      await channel?.progress("Reading");
      await aborted(signal);
    }
    return { t: "candidate", task, revision, run, candidate: CANDIDATE };
  });
  app.start();
  await app.service.submit(start("r1"));
  await app.idle();
  expect(taskAt(app)).toMatchObject({
    phase: "failed", problem: "result_refused", candidate: null, runs: [], workersUpdated: false,
  });

  acknowledges = true;
  await app.service.submit(start("r2"));
  await until(app, () => taskAt(app, 1).note === "Reading");
  expect(taskAt(app, 1).phase).toBe("working");
  await app.service.submit(stop("r3", taskAt(app, 1)));
  await app.idle();
  expect(taskAt(app, 1)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
  expect(app.faults).toEqual(["refused_result/not_acknowledged", "refused_result/stale_run"]);
  expect(app.store.db.query("SELECT run FROM studio_flow_report").all()).toHaveLength(2);
  expect(app.store.outbox().items).toEqual([]);
});

test("an unknown branch outcome is never repeated and closes only with evidence", async () => {
  const base = scratch();
  const app = await open(base, async (launch, ...rest) => {
    const report = await happy(launch, ...rest);
    if (launch.flow === "apply") throw new Error("lost reply");
    return report;
  });
  app.start();
  await app.service.press(await decide(app));
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "unknown", problem: "enact_failed" });
  const { rev } = taskAt(app);
  const [found] = app.unresolved();
  expect(found).toMatchObject({ flow: "apply", code: "enact_failed", reconcilable: true });
  const run = found?.run ?? "";
  app.retry(run);
  await app.idle();
  expect(app.calls).toHaveLength(3);
  await app.shut();

  const again = await open(base);
  again.start();
  await again.idle();
  expect(taskAt(again)).toMatchObject({ rev, phase: "unknown" });
  expect(again.unresolved().map((item) => item.run)).toEqual([run]);
  expect(() => again.reconcile(run, { commit: "main", evidence: "ref-check" })).toThrow("invalid_input");
  again.reconcile(run, { commit: COMMIT, evidence: "ref-check" });
  await again.idle();
  expect(taskAt(again)).toMatchObject({ phase: "applied", applied: { commit: COMMIT }, runs: [] });
  expect(again.unresolved()).toEqual([]);
  expect(again.store.outbox().items).toEqual([]);
  expect(again.calls).toEqual([]);
});

test("work admitted by a lost host is held as unknown and not started", async () => {
  const app = await open(scratch());
  await app.service.submit(start("r1"));
  const launch: unknown = app.store.outbox().items[0]?.input;
  if (!isLaunch(launch)) throw new Error("expected a launch");
  const { revision, run, task } = launch;
  // This is the durable state that a crash right after the grant leaves behind.
  const ledger = new Operations(app.store.db);
  ledger.prepare({ id: run, task, revision, effect: `attempt/${run}`, input: launch });
  expect(ledger.admit(run, { task, revision }, "lost-host").kind).toBe("granted");

  app.start();
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "unknown", problem: "host_lost" });
  expect(app.store.outbox().items).toHaveLength(1);
  app.reconcile(run, { commit: null, evidence: "process-group-empty" });
  await app.idle();
  // The person needs the reason, not the fact that the host closed the question.
  expect(taskAt(app)).toMatchObject({ phase: "failed", problem: "host_lost", runs: [] });
  expect(app.store.outbox().items).toEqual([]);
  expect(app.calls).toEqual([]);
});

test("shutdown is bounded and the next host continues with what was not started", async () => {
  const base = scratch();
  const gate = Promise.withResolvers<void>();
  const app = await open(base, async (...call) => {
    await gate.promise;
    return happy(...call);
  });
  app.start();
  await app.service.submit(start("r1"));
  await app.called(1);
  expect(await app.close(1)).toBe(false);
  expect(await app.service.submit(start("r2"))).toEqual({ ok: false, code: "unavailable" });
  gate.resolve();
  expect(await app.close()).toBe(true);
  expect(tasks(app).map(({ phase }) => phase)).toEqual(["checking"]);
  expect(app.store.outbox().items.map(({ kind }) => kind)).toEqual(["check"]);
  expect(app.calls).toHaveLength(1);
  await app.shut();

  const again = await open(base);
  again.start();
  await again.idle();
  expect(taskAt(again).phase).toBe("review");
  expect(again.calls.map(({ flow }) => flow)).toEqual(["check"]);
});

test("the view reuses rows, covers its configuration and offers only usable routes", async () => {
  const bad: Row[][] = [
    [{ ...REPO, row: { ...REPO.row, path: "/private" } }],
    [{ ...REPO, id: "meadow" }],
    [route("opus", "owner")],
    [{ ...REPO, table: "secret" }],
    [REPO, REPO],
  ];
  for (const rows of bad) await expect(open(scratch(), happy, { rows })).rejects.toThrow();
  await expect(open(scratch(), happy, { concurrency: 0 })).rejects.toThrow("invalid_input");

  const base = scratch();
  const app = await open(base);
  const first = app.service.view();
  expect(first.rows).toEqual(ROWS);
  expect(app.service.view()).toBe(first);
  expect(await app.service.submit(start("r0", { route: "second" }))).toEqual({ ok: false, code: "plan_mismatch" });

  const started = await app.service.submit(start("r1"));
  expect(await app.service.submit(start("r1"))).toEqual(started);
  const second = app.service.view();
  expect(second.epoch).toBe(first.epoch);
  expect(second.cursor).not.toBe(first.cursor);
  await app.service.submit({ ...start("r1"), via: "native" });
  const third = app.service.view();
  expect(third.rows).toHaveLength(ROWS.length + 2);
  for (const [index, row] of second.rows.entries()) expect(third.rows[index]).toBe(row);
  expect(JSON.stringify(third)).not.toContain(PERSON.session);
  expect(app.calls).toEqual([]);
  await app.shut();

  const again = await open(base, happy, { rows: ROWS.slice(0, 2) });
  expect(again.service.view().cursor).toBe(third.cursor);
  expect(again.service.view().epoch).not.toBe(third.epoch);
});

interface Ask {
  readonly kind: string;
  readonly run: string;
  readonly receipt: string | undefined;
}
type Answering = (said: boolean, ask: Ask, signal: AbortSignal) => boolean | Promise<boolean>;

/**
 * A sandbox that outlives every host. It parks each run once and keeps its first receipt for good, so a second
 * job or a changed receipt gets a no. `reply` decides what the host hears after that was recorded.
 */
const cloud = (reply: Answering = (said) => said) => {
  const asks: Ask[] = [];
  const kept = new Map<string, string | null>();
  const delegation: Delegation = {
    sandbox: "sb-0a1b2c3d",
    location: "local",
    dispatch: async (kind, run, receipt, signal) => {
      const ask: Ask = { kind, run, receipt };
      asks.push(ask);
      const held = kept.get(run);
      const said = receipt === undefined ? held === undefined : held === null || held === receipt;
      if (said) kept.set(run, receipt ?? null);
      return reply(said, ask, signal);
    },
  };
  /** What was sent for the oldest run. Undefined stands for the parking itself. */
  const first = () => asks.filter(({ run }) => run === asks[0]?.run).map(({ receipt }) => receipt);
  return { asks, delegation, first };
};

/** Holds the first confirmation until the host gives up, so its yes is late. `later` answers the others. */
const slowCloud = (later: () => boolean = () => true) => {
  const asked = Promise.withResolvers<void>();
  let holding = true;
  const remote = cloud(async (said, { receipt }, signal) => {
    if (receipt === undefined) return said;
    if (!holding) return said && later();
    holding = false;
    asked.resolve();
    await aborted(signal);
    return said;
  });
  return { ...remote, asked: asked.promise };
};

const PENDING = { code: "cloud_receipt_pending", reconcilable: false };

test("a sandbox parks each job first, confirms it before it is shown and never hears of an apply", async () => {
  const seen: unknown[] = [];
  const remote = cloud((said, { kind, receipt }) => {
    const { candidate, phase } = taskAt(app);
    const shown = kind === "attempt" ? candidate !== null : phase !== "checking";
    seen.push([receipt === undefined ? "park" : "confirm", kind, app.calls.length, shown]);
    return said;
  });
  const app: App = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  await app.service.press(await decide(app));
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "applied", applied: { commit: COMMIT } });
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check", "apply"]);
  expect(seen).toEqual([
    ["park", "attempt", 0, false],
    ["confirm", "attempt", 1, false],
    ["park", "check", 1, false],
    ["confirm", "check", 2, false],
  ]);
  expect(app.faults).toEqual([]);

  // Only a kind and opaque digests ever leave this host.
  for (const { receipt, run } of remote.asks) {
    for (const value of [run, receipt ?? run]) expect(value).toMatch(/^[0-9a-f]{64}$/);
  }
  const sent = JSON.stringify(remote.asks);
  for (const secret of [CANDIDATE.digest, ...app.calls.flatMap(({ run, task }) => [run, task])]) {
    expect(sent).not.toContain(secret);
  }
});

test("a job that the sandbox does not park never starts here and the queue continues", async () => {
  const replies: Array<() => boolean> = [() => false, () => {
    throw new Error("offline");
  }];
  const remote = cloud((said) => said && (replies.shift()?.() ?? true));
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await app.service.submit(start("r2"));
  await app.idle();
  for (const task of tasks(app)) {
    expect(task).toMatchObject({ phase: "failed", problem: "cloud_not_started", candidate: null, runs: [] });
  }
  expect(app.calls).toEqual([]);
  expect(remote.asks).toHaveLength(2);
  expect(app.unresolved()).toEqual([]);
  expect(app.store.outbox().items).toEqual([]);

  await app.service.submit(start("r3"));
  await app.idle();
  expect(taskAt(app, 2).phase).toBe("review");
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check"]);
});

test("a stop while the sandbox parks a job starts nothing here", async () => {
  const asked = Promise.withResolvers<void>();
  const remote = cloud(async (said, _ask, signal) => {
    asked.resolve();
    await aborted(signal);
    return said;
  });
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await asked.promise;
  await app.service.submit(stop("r2", taskAt(app)));
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
  expect(app.calls).toEqual([]);
  expect(remote.asks).toHaveLength(1);
  expect(app.store.outbox().items).toEqual([]);
});

test("a lost confirmation waits for the next host, which asks again without repeating the work", async () => {
  const base = scratch();
  const replies = [true, false, false];
  const remote = cloud((said) => said && (replies.shift() ?? true));
  const options = { concurrency: 1, delegation: remote.delegation };
  const app = await open(base, happy, options);
  app.start();
  await app.service.submit(start("r1"));
  await app.idle();
  const [found] = app.unresolved();
  expect(found).toMatchObject({ flow: "attempt", ...PENDING });
  expect(taskAt(app).candidate).toBeNull();
  expect(taskAt(app).phase).not.toBe("unknown");

  // An inspection cannot stand in for the sandbox, and a retry asks it exactly once.
  const run = found?.run ?? "";
  for (const commit of [null, COMMIT]) {
    expect(() => app.reconcile(run, { commit, evidence: "process-group-empty" })).toThrow("not_found");
  }
  app.retry(run);
  await app.idle();
  expect(app.unresolved()).toMatchObject([{ run, ...PENDING }]);
  expect(app.faults).toEqual(["unresolved/cloud_receipt_pending", "unresolved/cloud_receipt_pending"]);
  expect(app.calls).toHaveLength(1);
  expect(remote.asks).toHaveLength(3);

  // The parked result does not keep the only slot.
  await app.service.submit(start("r2"));
  await app.idle();
  expect(taskAt(app, 1).phase).toBe("review");
  expect(taskAt(app).candidate).toBeNull();
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "attempt", "check"]);
  expect(app.store.outbox().items.map(({ id }) => id)).toEqual([run]);
  await app.shut();

  const again = await open(base, happy, options);
  again.start();
  await again.idle();
  expect(tasks(again).map(({ phase }) => phase)).toEqual(["review", "review"]);
  expect(again.calls.map(({ flow, task }) => [flow, task])).toEqual([["check", taskAt(again).id]]);
  const [, receipt] = remote.first();
  expect(remote.first()).toEqual([undefined, receipt, receipt, receipt]);
  expect(again.unresolved()).toEqual([]);
  expect(again.store.outbox().items).toEqual([]);
  await again.shut();

  const last = await open(base, happy, options);
  last.start();
  await last.idle();
  expect(last.calls).toEqual([]);
  expect(remote.asks).toHaveLength(10);
});

test("closing during a confirmation hides the result until the same sandbox confirms it", async () => {
  const base = scratch();
  const remote = slowCloud();
  const app = await open(base, happy, { delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await remote.asked;
  expect(await app.close()).toBe(true);
  expect(app.unresolved()[0]).toMatchObject(PENDING);
  expect(taskAt(app).candidate).toBeNull();
  await app.shut();

  const strangers: Array<Partial<WorkspaceOptions>> = [
    {},
    { delegation: { ...remote.delegation, sandbox: "sb-99999999" } },
  ];
  for (const options of strangers) {
    const other = await open(base, happy, options);
    other.start();
    await other.idle();
    const [found] = other.unresolved();
    expect(found).toMatchObject({ code: "archive_damaged", reconcilable: false });
    expect(() => other.reconcile(found?.run ?? "", { commit: null, evidence: "process-group-empty" }))
      .toThrow("not_found");
    expect(taskAt(other).candidate).toBeNull();
    expect(other.calls).toEqual([]);
    await other.shut();
  }
  expect(remote.asks).toHaveLength(2);

  const again = await open(base, happy, { delegation: remote.delegation });
  again.start();
  await again.idle();
  expect(taskAt(again).phase).toBe("review");
  expect(again.calls.map(({ flow }) => flow)).toEqual(["check"]);
  const [, receipt] = remote.first();
  expect(remote.first()).toEqual([undefined, receipt, receipt]);
});

test("interrupted work is never confirmed, repeated or inspected into a success", async () => {
  const base = scratch();
  const remote = cloud();
  const options = { delegation: remote.delegation };
  const app = await open(base, async (_launch, signal) => {
    await aborted(signal);
    throw new Error("lost worker");
  }, options);
  app.start();
  await app.service.submit(start("r1"));
  await app.called(1);
  await app.shut();

  const again = await open(base, happy, options);
  again.start();
  await again.idle();
  expect(taskAt(again)).toMatchObject({ phase: "unknown", problem: "aborted", candidate: null });
  const [found] = again.unresolved();
  expect(found).toMatchObject({ flow: "attempt", reconcilable: true });
  const run = found?.run ?? "";
  again.retry(run);
  await again.idle();
  expect(taskAt(again).phase).toBe("unknown");
  expect(() => again.reconcile(run, { commit: COMMIT, evidence: "process-group-empty" })).toThrow("invalid_input");
  again.reconcile(run, { commit: null, evidence: "process-group-empty" });
  await again.idle();
  expect(taskAt(again)).toMatchObject({ phase: "failed", candidate: null, runs: [] });
  expect(again.calls).toEqual([]);
  expect(remote.first()).toEqual([undefined]);
  expect(remote.asks).toHaveLength(1);

  await again.service.submit(start("r2"));
  await again.idle();
  expect(taskAt(again, 1).phase).toBe("review");
  expect(again.store.outbox().items).toEqual([]);
});

test("a stop during the confirmation ends the task and never shows its result", async () => {
  const remote = slowCloud();
  const app = await open(scratch(), happy, { concurrency: 1, delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await remote.asked;
  await app.service.submit(start("r2"));
  await app.service.submit(stop("r3", taskAt(app)));
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
  expect(app.faults).toEqual([]);
  // The stop is recorded here and the sandbox is not asked a second time.
  expect(remote.first()).toHaveLength(2);
  const ledger = new Operations(app.store.db);
  expect(ledger.page("failed").items).toMatchObject([
    { id: app.calls[0]?.run, state: "failed", evidence: "withdrawn" },
  ]);
  expect(ledger.page("undelivered").items).toEqual([]);

  expect(taskAt(app, 1).phase).toBe("review");
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "attempt", "check"]);
  expect(app.unresolved()).toEqual([]);
  expect(app.store.outbox().items).toEqual([]);
});

test("a stop ends a result here while its sandbox is away, during the receipt and after parking", async () => {
  const base = scratch();
  let away = true;
  const remote = slowCloud(() => !away);
  const options = { delegation: remote.delegation };
  const app = await open(base, happy, options);
  app.start();
  await app.service.submit(start("r1"));
  await remote.asked;
  await app.service.submit(stop("r2", taskAt(app)));
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
  expect(remote.first()).toHaveLength(2);

  // This result is already parked when its stop arrives.
  await app.service.submit(start("r3"));
  await app.idle();
  expect(app.unresolved()).toMatchObject([PENDING]);
  await app.service.submit(stop("r4", taskAt(app, 1)));
  await app.idle();
  expect(taskAt(app, 1)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
  expect(app.unresolved()).toEqual([]);
  expect(app.store.outbox().items).toEqual([]);
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "attempt"]);
  expect(remote.asks).toHaveLength(4);

  // The same host takes new work once the sandbox is back.
  away = false;
  await app.service.submit(start("r5"));
  await app.idle();
  expect(taskAt(app, 2).phase).toBe("review");
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "attempt", "attempt", "check"]);
  const final = app.service.view();
  await app.shut();

  const again = await open(base, happy, options);
  again.start();
  await again.idle();
  expect(again.service.view()).toEqual(final);
  expect(again.calls).toEqual([]);
  expect(again.unresolved()).toEqual([]);
  expect(remote.asks).toHaveLength(8);
});

test("an explicit retry asks only for the receipt and never repeats the local work", async () => {
  let away = true;
  const remote = cloud((said, { receipt }) => said && (receipt === undefined || !away));
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await app.idle();
  const run = app.unresolved()[0]?.run ?? "";

  // While the sandbox is away, each retry asks once and then waits again.
  for (const asked of [3, 4]) {
    app.retry(run);
    await app.idle();
    expect(app.unresolved()).toMatchObject([{ run, ...PENDING }]);
    expect(remote.asks).toHaveLength(asked);
  }
  expect(taskAt(app).candidate).toBeNull();
  expect(app.calls).toHaveLength(1);

  away = false;
  app.retry(run);
  await app.idle();
  expect(taskAt(app).phase).toBe("review");
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check"]);
  const [, receipt] = remote.first();
  expect(remote.first()).toEqual([undefined, receipt, receipt, receipt, receipt]);
  expect(app.unresolved()).toEqual([]);
  expect(app.store.outbox().items).toEqual([]);
  expect(() => app.retry(run)).toThrow("not_found");
});

test("the next host ends a stopped result while its sandbox is away and replays a recorded stop", async () => {
  for (const recorded of [false, true]) {
    const base = scratch();
    const remote = cloud((said, { receipt }) => said && receipt === undefined);
    const options = { delegation: remote.delegation };
    const app = await open(base, happy, options);
    app.start();
    await app.service.submit(start("r1"));
    await app.idle();
    const run = app.unresolved()[0]?.run ?? "";
    await app.shut();

    const again = await open(base, happy, options);
    await again.service.submit(stop("r2", taskAt(again)));
    if (recorded) {
      // This is the durable state that a crash leaves behind right after the ledger closed the run.
      const ledger = new Operations(again.store.db);
      const recovery = ledger.recover(run, "lost-host");
      if (recovery.kind !== "claimed") throw new Error("expected a claim");
      ledger.reconcile(recovery.claim, { outcome: "failed", receipt: "withdrawn", evidence: "withdrawn" });
    }
    again.start();
    await again.idle();
    expect(taskAt(again)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
    expect(again.calls).toEqual([]);
    expect(again.unresolved()).toEqual([]);
    expect(again.store.outbox().items).toEqual([]);
    // The first host parked the job and asked for its receipt once. The stop adds nothing to that.
    expect(remote.asks).toHaveLength(2);
  }
});

test("a stop before the next host starts sends nothing for that run while other receipts are recovered", async () => {
  const gone = (): boolean => {
    throw new Error("offline");
  };
  for (const healthy of [true, false]) {
    const base = scratch();
    let later = (): boolean => false;
    const remote = cloud((said, { receipt }) => said && (receipt === undefined || later()));
    /** How often the sandbox was asked about each run. */
    const counts = (): number[] =>
      [...new Set(remote.asks.map(({ run }) => run))]
        .map((run) => remote.asks.filter((ask) => ask.run === run).length)
        .sort();
    const options = { delegation: remote.delegation };
    const app = await open(base, happy, options);
    app.start();
    await app.service.submit(start("r1"));
    await app.service.submit(start("r2"));
    await app.idle();
    expect(app.unresolved()).toMatchObject([PENDING, PENDING]);
    expect(counts()).toEqual([2, 2]);
    await app.shut();

    later = healthy ? () => true : gone;
    const again = await open(base, happy, options);
    await again.service.submit(stop("r3", taskAt(again)));
    again.start();
    await again.idle();
    expect(taskAt(again)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
    expect(new Operations(again.store.db).page("failed").items).toMatchObject([
      { state: "failed", evidence: "withdrawn" },
    ]);
    // Only the other attempt is asked about a third time. Its check follows once the receipt is confirmed.
    expect(counts()).toEqual(healthy ? [2, 2, 3] : [2, 3]);
    expect(again.calls.map(({ flow }) => flow)).toEqual(healthy ? ["check"] : []);
    expect(taskAt(again, 1).candidate === null).toBe(!healthy);
    expect(again.unresolved()).toMatchObject(healthy ? [] : [{ task: taskAt(again, 1).id, ...PENDING }]);
    expect(again.store.outbox().items).toHaveLength(healthy ? 0 : 1);
  }
});

/**
 * Lets this sandbox choose what runs next. `reply` gets the number of the round and may hold it open. When it
 * returns undefined, the oldest jobs are chosen.
 */
const choosing = (reply: (turn: number, signal: AbortSignal) => unknown = () => undefined, remote = cloud()) => {
  const rounds: Round[] = [];
  const schedule: Schedule = async (round, signal) => {
    const said = await reply(rounds.push(round), signal);
    return (said === undefined ? [...round.queue.keys()].slice(0, round.slots) : said) as readonly number[] | null;
  };
  const delegation: Delegation = { ...remote.delegation, location: "cloud", schedule };
  return { ...remote, delegation, rounds };
};
const phases = (app: App) => tasks(app).map(({ phase }) => phase);

/** The rounds of one task alone with the usual three slots. Its attempt still counts when its check is queued. */
const ATTEMPT: Round = { slots: 3, busy: [0], queue: [0] };
const CHECK: Round = { slots: 2, busy: [1], queue: [0] };

test("the sandbox chooses what runs next from numbers alone, one round at a time", async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const choices = [[0], [0], [0], [1]];
  const remote = choosing(async (turn) => {
    if (turn === 2) {
      asked.resolve();
      await answer.promise;
    }
    return choices[turn - 1];
  });
  const held: Array<() => void> = [];
  let holding = true;
  let running = 0;
  let peak = 0;
  const app = await open(scratch(), async (launch, ...rest) => {
    peak = Math.max(peak, ++running);
    if (holding && launch.flow === "check") await new Promise<void>((resolve) => held.push(resolve));
    running--;
    return happy(launch, ...rest);
  }, { concurrency: 2, delegation: remote.delegation, resolve: planWith("one", "two", "three") });
  app.start();
  await app.service.submit(start("r1"));
  await asked.promise;
  await app.service.submit(start("r2"));
  expect(remote.rounds).toHaveLength(2);
  expect(app.calls).toHaveLength(1);

  // The host itself would take the second task here, because the first one already has a running check.
  answer.resolve();
  await app.called(3);
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check", "check"]);
  held.shift()?.();
  await app.called(4);
  expect(app.calls[3]).toMatchObject({ flow: "attempt", task: taskAt(app, 1).id });
  // With one free slot, each task shows only its oldest job.
  const shared = { slots: 1, busy: [1, 0], queue: [0, 1] };
  expect(remote.rounds).toStrictEqual([
    { slots: 2, busy: [0], queue: [0] }, { slots: 1, busy: [1], queue: [0] }, shared, shared,
  ]);

  holding = false;
  for (const release of held.splice(0)) release();
  await app.idle();
  expect(peak).toBe(2);
  expect(phases(app)).toEqual(["review", "review"]);
  expect(app.calls).toHaveLength(8);
  expect(remote.asks).toHaveLength(16);
  expect(app.faults).toEqual([]);
});

test("a stop during a round beats the choice and newer work waits for a round of its own", async () => {
  const answer = Promise.withResolvers<void>();
  let wait: (signal: AbortSignal) => unknown = () => answer.promise;
  const remote = choosing((_turn, signal) => wait(signal));
  const app = await open(scratch(), happy, { concurrency: 2, delegation: remote.delegation });
  for (const req of ["r1", "r2", "r3"]) await app.service.submit(start(req));
  app.start();
  await app.service.submit(stop("r4", taskAt(app)));
  await app.service.submit(start("r5"));
  expect(remote.rounds).toHaveLength(1);
  answer.resolve();
  await app.idle();
  // No round shows more idle tasks than it has free slots.
  expect(remote.rounds.slice(0, 2)).toStrictEqual([
    { slots: 2, busy: [0, 0], queue: [0, 1] }, { slots: 1, busy: [0], queue: [0] },
  ]);
  expect(phases(app)).toEqual(["stopped", "review", "review", "review"]);
  expect(app.calls).toHaveLength(6);

  // The host gives up on a round once all of its jobs were stopped. The late choice starts nothing.
  const before = remote.rounds.length;
  wait = (signal) => {
    wait = () => undefined;
    return aborted(signal);
  };
  await app.service.submit(start("r6"));
  await app.service.submit(start("r7"));
  expect(remote.rounds).toHaveLength(before + 1);
  await app.service.submit(stop("r8", taskAt(app, 4)));
  await app.idle();
  const alone = { slots: 2, busy: [0], queue: [0] };
  expect(remote.rounds.slice(before)).toStrictEqual([alone, alone, { slots: 1, busy: [1], queue: [0] }]);
  expect(phases(app)).toEqual(["stopped", "review", "review", "review", "stopped", "review"]);
  expect(app.calls).toHaveLength(8);
  expect(app.store.outbox().items).toEqual([]);
});

test("closing ends the round and the next host asks again about the same job", async () => {
  // The sandbox can still send its choice or nothing at all after the host gave up.
  for (const late of [undefined, null]) {
    const base = scratch();
    const remote = choosing(async (turn, signal) => {
      if (turn > 1) return undefined;
      await aborted(signal);
      return late;
    });
    const options = { delegation: remote.delegation };
    const app = await open(base, happy, options);
    app.start();
    await app.service.submit(start("r1"));
    const waiting = app.store.outbox().items;
    const shown = tasks(app);
    expect(await app.close()).toBe(true);
    expect(app.store.outbox().items).toEqual(waiting);
    expect(tasks(app)).toEqual(shown);
    expect(app.calls).toEqual([]);
    expect(remote.asks).toEqual([]);
    await app.shut();

    const again = await open(base, happy, options);
    again.start();
    await again.idle();
    expect(phases(again)).toEqual(["review"]);
    expect(again.calls.map(({ flow, run }) => [flow, run === waiting[0]?.id]))
      .toEqual([["attempt", true], ["check", false]]);
    expect(remote.rounds).toStrictEqual([ATTEMPT, ATTEMPT, CHECK]);
    expect(remote.asks).toHaveLength(4);
    await again.shut();
  }
});

const UNSCHEDULED = { code: SCHEDULE_PENDING, reconcilable: false };
/** What the host logs once for each group that starts to wait. */
const STALLED = `unresolved/${SCHEDULE_PENDING}`;
/** The runs that the outbox still holds, oldest first. */
const queued = (app: App): string[] => app.store.outbox().items.map(({ id }) => id);
/** The attempts that were enacted, sorted because jobs of one round may start in any order. */
const attempts = (app: App): string[] =>
  app.calls.filter(({ flow }) => flow === "attempt").map(({ run }) => run).sort();

test("without a usable choice nothing starts or is reported and the sandbox is asked only once", async () => {
  const replies: Array<() => unknown> = [
    () => null,
    () => {
      throw new Error("offline");
    },
    () => "01", () => [0], () => [0, 1, 1], () => new Array(2), () => [1, 1], () => [0, 2], () => [-1, 0],
    () => [0, 0.5],
  ];
  const bare = cloud();
  const silent = {
    ...bare, delegation: { ...bare.delegation, location: "cloud" as const }, rounds: [] as Round[],
  };
  for (const { asks, delegation, rounds } of [silent, ...replies.map((reply) => choosing(reply))]) {
    const app = await open(scratch(), happy, { concurrency: 2, delegation });
    await app.service.submit(start("r1"));
    await app.service.submit(start("r2"));
    const shown = app.service.view();
    const waiting = queued(app);
    expect(waiting).toHaveLength(2);
    app.start();
    await app.idle();
    expect(app.unresolved()).toMatchObject(waiting.map((run) => ({ run, flow: "attempt", ...UNSCHEDULED })));
    expect(queued(app)).toEqual(waiting);
    expect(app.service.view()).toEqual(shown);
    expect(rounds).toStrictEqual(
      delegation === silent.delegation ? [] : [{ slots: 2, busy: [0, 0], queue: [0, 1] }],
    );
    expect(asks).toEqual([]);
    expect(app.calls).toEqual([]);
    expect(app.faults).toEqual([STALLED]);
    // Nothing was admitted, so there is nothing that an inspection could close.
    const ledger = new Operations(app.store.db);
    for (const run of waiting) {
      expect(ledger.get(run)).toBeNull();
      expect(() => app.reconcile(run, { commit: null, evidence: "process-group-empty" })).toThrow("not_found");
    }
    await app.shut();
  }
});

test("work that arrives during or after a refused round waits and is offered again as one group", async () => {
  const answer = Promise.withResolvers<null>();
  const remote = choosing((turn) => {
    if (turn === 1) return answer.promise;
    return turn < 4 ? null : undefined;
  });
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await app.service.submit(start("r2"));
  answer.resolve(null);
  await app.idle();
  await app.service.submit(start("r3"));
  await app.idle();
  const waiting = queued(app);
  const shown = app.service.view();
  const expectWaiting = (rounds: number): void => {
    expect(remote.rounds).toHaveLength(rounds);
    expect(app.unresolved()).toMatchObject(waiting.map((run) => ({ run, ...UNSCHEDULED })));
    expect(queued(app)).toEqual(waiting);
  };
  expectWaiting(1);

  // Every retry makes one round about all of the work, even when it names a single job.
  expect(app.retrySchedule()).toBe(3);
  await app.idle();
  expectWaiting(2);
  const last = waiting[2] ?? "";
  app.retry(last);
  // That round is still open, so nothing is left to offer.
  expect(app.retrySchedule()).toBe(0);
  expect(() => app.retry(last)).toThrow("not_found");
  await app.idle();
  expectWaiting(3);
  expect(app.service.view()).toEqual(shown);
  expect(app.calls).toEqual([]);
  expect(remote.asks).toEqual([]);
  expect(app.faults).toEqual([STALLED, STALLED, STALLED, STALLED]);

  // Once the sandbox answers, each waiting run starts exactly once.
  expect(app.retrySchedule()).toBe(3);
  await app.idle();
  const group: Round = { slots: 3, busy: [0, 0, 0], queue: [0, 1, 2] };
  expect(remote.rounds.slice(0, 4)).toStrictEqual([ATTEMPT, group, group, group]);
  expect(attempts(app)).toEqual([...waiting].sort());
  expect(phases(app)).toEqual(["review", "review", "review"]);
  expect(app.calls).toHaveLength(6);
  expect(remote.asks).toHaveLength(12);
  expect(app.unresolved()).toEqual([]);
  expect(queued(app)).toEqual([]);
  expect(app.retrySchedule()).toBe(0);
});

test("the pause ends by itself once all of its work was stopped", async () => {
  const remote = choosing((turn) => (turn === 1 ? null : undefined));
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await app.idle();
  await app.service.submit(start("r2"));
  await app.service.submit(stop("r3", taskAt(app)));
  await app.idle();
  // The second job joined the pause, so it still holds back the third one.
  await app.service.submit(start("r4"));
  await app.idle();
  expect(taskAt(app).phase).toBe("stopped");
  expect(app.unresolved()).toMatchObject([
    { task: taskAt(app, 1).id, ...UNSCHEDULED }, { task: taskAt(app, 2).id, ...UNSCHEDULED },
  ]);
  expect(remote.rounds).toHaveLength(1);

  await app.service.submit(stop("r5", taskAt(app, 1)));
  await app.service.submit(stop("r6", taskAt(app, 2)));
  await app.idle();
  expect(phases(app)).toEqual(["stopped", "stopped", "stopped"]);
  expect(app.unresolved()).toEqual([]);
  expect(queued(app)).toEqual([]);
  expect(app.retrySchedule()).toBe(0);
  expect(app.calls).toEqual([]);
  expect(remote.asks).toEqual([]);
  expect(remote.rounds).toHaveLength(1);

  // Nobody has to retry for work that arrives after that.
  await app.service.submit(start("r7"));
  await app.idle();
  expect(taskAt(app, 3).phase).toBe("review");
  expect(app.calls).toHaveLength(2);
  expect(remote.rounds).toStrictEqual([ATTEMPT, ATTEMPT, CHECK]);
});

test("stopped work beyond the withdrawal limit needs no retry and ends without the sandbox", async () => {
  const unconfirmed = cloud((said, { receipt }) => said && receipt === undefined);
  // Each case lists the local calls, the requests about a run and the rounds that were made before the stops.
  const cases = [
    { remote: choosing(() => null), expected: UNSCHEDULED, made: [0, 0, 1] },
    { remote: choosing(undefined, unconfirmed), expected: PENDING, made: [3, 6, 3] },
  ];
  for (const { expected, made, remote } of cases) {
    const app = await open(scratch(), happy, { concurrency: 1, delegation: remote.delegation });
    const counts = (): number[] => [app.calls.length, remote.asks.length, remote.rounds.length];
    for (const req of ["r1", "r2", "r3"]) await app.service.submit(start(req));
    app.start();
    await app.idle();
    expect(app.unresolved()).toMatchObject([expected, expected, expected]);
    expect(counts()).toEqual(made);

    // The single slot ends these one after another. None of them still waits for a person.
    const stops = tasks(app).map((task, index) => app.service.submit(stop(`s${index}`, task)));
    for (const answer of await Promise.all(stops)) expect(answer).toMatchObject({ ok: true });
    expect(app.unresolved()).toEqual([]);
    expect(app.retrySchedule()).toBe(0);
    await app.idle();
    expect(phases(app)).toEqual(["stopped", "stopped", "stopped"]);
    expect(app.unresolved()).toEqual([]);
    expect(queued(app)).toEqual([]);
    expect(counts()).toEqual(made);
  }
});

test("each new host asks once about the same waiting runs until a usable choice drains them", async () => {
  const base = scratch();
  const remote = choosing((turn) => (turn < 3 ? null : undefined));
  const options = { delegation: remote.delegation };
  const first = await open(base, happy, options);
  await first.service.submit(start("r1"));
  await first.service.submit(start("r2"));
  const waiting = queued(first);
  await first.shut();

  for (const turn of [1, 2]) {
    const refused = await open(base, happy, options);
    refused.start();
    await refused.idle();
    expect(remote.rounds).toHaveLength(turn);
    expect(refused.unresolved()).toMatchObject(waiting.map((run) => ({ run, ...UNSCHEDULED })));
    expect(queued(refused)).toEqual(waiting);
    expect(refused.calls).toEqual([]);
    await refused.shut();
  }
  expect(remote.asks).toEqual([]);

  const last = await open(base, happy, options);
  last.start();
  await last.idle();
  const pair: Round = { slots: 3, busy: [0, 0], queue: [0, 1] };
  expect(remote.rounds.slice(0, 3)).toStrictEqual([pair, pair, pair]);
  expect(attempts(last)).toEqual([...waiting].sort());
  expect(phases(last)).toEqual(["review", "review"]);
  expect(last.calls).toHaveLength(4);
  expect(remote.asks).toHaveLength(8);
  expect(last.unresolved()).toEqual([]);
  expect(queued(last)).toEqual([]);
});

test("work that a lost host only prepared is scheduled like new work and a stop still ends it", async () => {
  const remote = choosing((turn) => (turn === 1 ? null : undefined));
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  await app.service.submit(start("r1"));
  await app.service.submit(start("r2"));
  // This is the durable state that a crash right before the grant leaves behind.
  const ledger = new Operations(app.store.db);
  for (const { input } of app.store.outbox().items) {
    const launch: unknown = input;
    if (!isLaunch(launch)) throw new Error("expected a launch");
    const { revision, run, task } = launch;
    ledger.prepare({ id: run, task, revision, effect: `attempt/${run}`, input: launch });
  }
  const waiting = queued(app);
  app.start();
  await app.idle();
  expect(app.unresolved()).toMatchObject(waiting.map((run) => ({ run, ...UNSCHEDULED })));
  for (const run of waiting) expect(ledger.get(run)?.state).toBe("prepared");

  await app.service.submit(stop("r3", taskAt(app)));
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
  expect(queued(app)).toEqual(waiting.slice(1));
  expect(app.calls).toEqual([]);
  expect(remote.asks).toEqual([]);

  expect(app.retrySchedule()).toBe(1);
  await app.idle();
  expect(phases(app)).toEqual(["stopped", "review"]);
  expect(attempts(app)).toEqual(waiting.slice(1));
  expect(app.calls).toHaveLength(2);
  expect(app.unresolved()).toEqual([]);
  expect(queued(app)).toEqual([]);
});

test("a choice made before a new task arrived gives way to it once and never twice in a row", async () => {
  const gate = () => ({ asked: Promise.withResolvers<void>(), answer: Promise.withResolvers<unknown>() });
  const unaware = gate();
  const informed = gate();
  const gates = new Map([[3, unaware], [4, informed]]);
  const remote = choosing((turn) => {
    const held = gates.get(turn);
    held?.asked.resolve();
    return held?.answer.promise;
  });
  const checks = Promise.withResolvers<void>();
  const app = await open(scratch(), async (launch, ...rest) => {
    if (launch.flow === "check") await checks.promise;
    return happy(launch, ...rest);
  }, { concurrency: 2, delegation: remote.delegation, resolve: planWith("one", "two") });
  app.start();
  await app.service.submit(start("r1"));
  await unaware.asked.promise;
  await app.called(2);

  // The first task already runs a check. Its second one must not take the last slot from the new task unseen.
  await app.service.submit(start("r2"));
  unaware.answer.resolve([0]);
  await informed.asked.promise;
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check"]);

  // Now the sandbox has seen the second task and still prefers the check. A third task cannot undo that.
  await app.service.submit(start("r3"));
  informed.answer.resolve([0]);
  await app.called(3);
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check", "check"]);
  const alone: Round = { slots: 1, busy: [1], queue: [0] };
  expect(remote.rounds).toStrictEqual([
    { slots: 2, busy: [0], queue: [0] }, alone, alone, { slots: 1, busy: [1, 0], queue: [0, 1] },
  ]);

  checks.resolve();
  await app.idle();
  expect(phases(app)).toEqual(["review", "review", "review"]);
  expect(app.calls).toHaveLength(9);
  expect(app.faults).toEqual([]);
});

test("a choice waits when an approval took its slot during the round", async () => {
  const answer = Promise.withResolvers<void>();
  const remote = choosing((turn) => (turn === 3 ? answer.promise : undefined));
  const branch = Promise.withResolvers<void>();
  let running = 0;
  let peak = 0;
  const app = await open(scratch(), async (launch, ...rest) => {
    peak = Math.max(peak, ++running);
    try {
      if (launch.flow === "apply") await branch.promise;
      return await happy(launch, ...rest);
    } finally {
      running--;
    }
  }, { concurrency: 1, delegation: remote.delegation });
  app.start();
  const press = await decide(app);
  await app.service.submit(start("r4"));
  expect(remote.rounds).toHaveLength(3);
  expect(await app.service.press(press)).toMatchObject({ ok: true });
  await app.called(3);
  answer.resolve();
  await app.service.submit(start("r5"));
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check", "apply"]);

  branch.resolve();
  await app.idle();
  expect(peak).toBe(1);
  expect(phases(app)).toEqual(["applied", "review", "review"]);
  expect(app.calls).toHaveLength(7);
  expect(app.unresolved()).toEqual([]);
  expect(queued(app)).toEqual([]);
});

test("an approved branch is applied while new work waits for the scheduler", async () => {
  const remote = choosing((turn) => (turn === 3 ? null : undefined));
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  const press = await decide(app);
  await app.service.submit(start("r4"));
  await app.idle();
  const waiting = [{ task: taskAt(app, 1).id, ...UNSCHEDULED }];
  expect(app.unresolved()).toMatchObject(waiting);

  expect(await app.service.press(press)).toMatchObject({ ok: true });
  await app.idle();
  expect(taskAt(app)).toMatchObject({ phase: "applied", applied: { commit: COMMIT } });
  expect(app.calls.map(({ flow }) => flow)).toEqual(["attempt", "check", "apply"]);
  // The approval neither ends the pause nor asks the sandbox.
  expect(app.unresolved()).toMatchObject(waiting);
  expect(remote.rounds).toStrictEqual([ATTEMPT, CHECK, ATTEMPT]);
});

test("a pending receipt and an apply go on without a round", async () => {
  const base = scratch();
  const answer = Promise.withResolvers<void>();
  let away = true;
  const remote = choosing(
    (turn) => (turn === 3 ? answer.promise : undefined),
    cloud((said, { receipt }) => said && (receipt === undefined || !away)),
  );
  const options = { delegation: remote.delegation };
  const app = await open(base, happy, options);
  app.start();
  await app.service.submit(start("r1"));
  await app.idle();
  const run = app.unresolved()[0]?.run ?? "";
  app.retry(run);
  await app.idle();
  expect(app.unresolved()).toMatchObject([{ run, ...PENDING }]);
  expect(app.calls).toHaveLength(1);
  expect(remote.rounds).toStrictEqual([ATTEMPT]);
  await app.shut();

  away = false;
  const again = await open(base, happy, options);
  again.start();
  const press = await decide(again);
  expect(remote.rounds).toStrictEqual([ATTEMPT, CHECK]);

  // The apply ends while the round of another task is still open.
  await again.service.submit(start("r4"));
  expect(remote.rounds).toHaveLength(3);
  expect(await again.service.press(press)).toMatchObject({ ok: true });
  await until(again, () => taskAt(again).phase === "applied");
  expect(again.calls.map(({ flow }) => flow)).toEqual(["check", "apply"]);
  answer.resolve();
  await again.idle();
  expect(phases(again)).toEqual(["applied", "review"]);
  expect(again.calls.map(({ flow }) => flow)).toEqual(["check", "apply", "attempt", "check"]);
  expect(remote.rounds).toStrictEqual([ATTEMPT, CHECK, ATTEMPT, CHECK]);
  expect(remote.asks).toHaveLength(10);
});

test("a local storage failure after a stop waits for a retry and never loops", async () => {
  const remote = cloud((said, { receipt }) => said && receipt === undefined);
  const app = await open(scratch(), happy, { delegation: remote.delegation });
  app.start();
  await app.service.submit(start("r1"));
  await app.idle();
  const run = app.unresolved()[0]?.run ?? "";

  const release = app.store.acknowledge.bind(app.store);
  let failures = 0;
  app.store.acknowledge = () => {
    failures++;
    throw new Error("disk full");
  };
  await app.service.submit(stop("r2", taskAt(app)));
  await app.idle();
  expect(failures).toBe(1);
  expect(app.unresolved()).toMatchObject([{ run, code: "unexpected", reconcilable: false }]);
  expect(taskAt(app)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });

  // The report was already committed, so the retry repeats it and only then releases the outbox.
  app.store.acknowledge = release;
  app.retry(run);
  await app.idle();
  expect(app.unresolved()).toEqual([]);
  expect(app.store.outbox().items).toEqual([]);
  expect(taskAt(app)).toMatchObject({ phase: "stopped", candidate: null, runs: [] });
  expect(app.calls).toHaveLength(1);
  expect(remote.asks).toHaveLength(2);
});
