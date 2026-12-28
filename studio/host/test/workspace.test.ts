import { Principal } from "@smthrs/app-core";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_BRANCH, type PlanRequest } from "../src/catalog.ts";
import { type Candidate, isLaunch, type Launch, type Plan, type TaskRow } from "../src/domain.ts";
import { Operations } from "../src/operations.ts";
import type { PressCommand, SubmitCommand } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import type { JsonObject, Row } from "../src/wire.ts";
import { openWorkspace, type WorkspaceEnact, type WorkspaceOptions } from "../src/workspace.ts";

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
