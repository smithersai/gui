import { Principal } from "@smthrs/app-core";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActiveRun, AUTO_BRANCH, type CatalogOptions, openCatalog, type Outcome, type PlanRequest, type PressFrame,
  type Reply, type SubmitFrame,
} from "../src/catalog.ts";
import { taskBranch } from "../src/branch.ts";
import { applySubject, type Candidate, isLaunch, LIMITS, type Plan, type TaskRow } from "../src/domain.ts";
import { type Hold, HOLD_DETAILS, type HoldCode, type ProposalIdentity } from "../src/proposal-hold.ts";
import { StateStore } from "../src/store.ts";
import { canonical, decodeHost, encodeHost, type JsonObject } from "../src/wire.ts";

const AT = 1_767_000_000_000;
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

const resolve = ({ base, repo, route }: PlanRequest): Plan | null =>
  repo === "orchard" && route === "opus"
    ? {
      repo, base, route: { id: route, provider: "anthropic" },
      requirements: [{ kind: "check", id: "unit", spec: hex("a") }],
    }
    : null;

const scratches: string[] = [];
const stores: StateStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of scratches.splice(0)) rmSync(path, { recursive: true, force: true });
});

const scratch = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "studio-catalog-")));
  scratches.push(path);
  return path;
};

const open = async (base: string, options: Partial<CatalogOptions> = {}) => {
  const store = StateStore.open({ directory: join(base, "state"), outside: [], workspace: "orchard", owner: OWNER });
  stores.push(store);
  const faults: string[][] = [];
  const catalog = await openCatalog({
    store,
    credentials: Principal.make({ verify: Principal.sessions(grants, { [PLUGIN]: [] }) }),
    person: PERSON,
    resolve,
    now: () => AT,
    onFault: (...fault) => faults.push(fault),
    ...options,
  });
  return {
    ...catalog, store, faults,
    person: catalog.clients.person("window"),
    frame: catalog.clients.frame(FRAME, "window"),
  };
};
type App = Awaited<ReturnType<typeof open>>;

const submit = (req: string, name: string, payload: JsonObject, seen?: { id: string; revision: number }): SubmitFrame => ({
  t: "submit", req, tag: `task.${name}`, payload,
  ...(seen === undefined ? {} : { expect: { task: seen.id, revision: seen.revision } }),
});
const start = (req: string, changes: JsonObject = {}): SubmitFrame =>
  submit(req, "start", {
    text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH, ...changes,
  });

const code = (reply: Reply | Outcome): string => {
  if ("ok" in reply) return reply.ok ? "accepted" : reply.code;
  return reply.t === "refused" ? reply.code : reply.t;
};

const only = (app: App): TaskRow => {
  const { rows } = app.clients.tasks();
  const [found] = rows;
  if (found === undefined || rows.length !== 1) throw new Error(`expected one task and found ${rows.length}`);
  return found.row;
};

const live = (app: App): ActiveRun => {
  const run = app.workers.runs().find(({ withdrawn }) => !withdrawn);
  if (run === undefined) throw new Error("expected a live run");
  return run;
};

const acknowledge = (app: App, { id: run, revision, task }: ActiveRun) =>
  app.workers.fromWorker(run, "ack", { t: "acknowledge", task, revision, run });

/** Takes the live attempt to a sealed change whose check passed. */
const seal = async (app: App): Promise<void> => {
  const attempt = live(app);
  const { id: run, revision, task } = attempt;
  expect(code(await acknowledge(app, attempt))).toBe("accepted");
  expect(code(await app.workers.fromHost(`${run}:sealed`, {
    t: "candidate", task, revision, run, candidate: CANDIDATE,
  }))).toBe("accepted");
  const check = live(app).id;
  expect(code(await app.workers.fromHost(`${check}:proved`, {
    t: "proved", task, run: check, candidate: CANDIDATE.digest, verdict: "passed", log: hex("e"),
  }))).toBe("accepted");
};

const proposal = (req: string, task: TaskRow): SubmitFrame =>
  submit(req, "propose", { candidate: CANDIDATE.digest, branch: task.branch }, task);

const pressFor = (req: string, { decision }: TaskRow): PressFrame => {
  if (decision === null) throw new Error("expected an open decision");
  return { t: "press", req, decision: decision.id, subject: decision.subject };
};

test("a task runs from start to a created branch", async () => {
  const app = await open(scratch());
  const started = await app.person.submit(start("r1"));
  const first = only(app);
  expect(started).toEqual({ t: "accepted", req: "r1", run: first.id, seq: 1 });
  expect(first).toMatchObject({ phase: "starting", branch: taskBranch(first.id, 1, first.text), at: AT, rev: 1 });

  const [attempt] = app.store.outbox().items;
  expect(isLaunch(attempt?.input)).toBe(true);
  expect(attempt).toMatchObject({
    id: live(app).id, kind: "attempt", input: { flow: "attempt", task: first.id, text: first.text, base: BASE },
  });

  await seal(app);
  expect(only(app)).toMatchObject({ phase: "review", workersUpdated: true, evidence: { label: "verified" } });
  expect(code(await app.frame.submit(proposal("r2", only(app))))).toBe("accepted");
  const deciding = only(app);
  const press = pressFor("r3", deciding);
  expect(deciding.decision?.by).toBe(PLUGIN);
  expect(press.subject)
    .toBe(createHash("sha256").update(canonical(applySubject(deciding, press.decision))).digest("hex"));

  expect(await app.person.press(press)).toMatchObject({ t: "accepted", req: "r3", run: first.id });
  const apply = app.store.outbox().items.at(-1);
  expect(isLaunch(apply?.input)).toBe(true);
  expect(apply).toMatchObject({
    id: live(app).id, kind: "apply",
    input: { branch: first.branch, decision: press.decision, subject: press.subject, by: PERSON.actor },
  });
  expect(code(await app.workers.fromHost("applied", {
    t: "applied", task: first.id, run: live(app).id, commit: COMMIT,
  }))).toBe("accepted");
  expect(only(app)).toMatchObject({ phase: "applied", runs: [], applied: { commit: COMMIT, decision: press.decision } });
  expect(app.faults).toEqual([]);
});

test("a lost reply returns the first answer after a restart", async () => {
  const base = scratch();
  const app = await open(base);
  const repeats = await Promise.all(Array.from({ length: 8 }, () => app.person.submit(start("r1"))));
  expect(new Set(repeats.map((reply) => JSON.stringify(reply))).size).toBe(1);
  await seal(app);
  const proposed = proposal("r2", only(app));
  await app.person.submit(proposed);
  const press = pressFor("r3", only(app));
  const pressed = await app.person.press(press);
  await app.workers.fromHost("applied", { t: "applied", task: only(app).id, run: live(app).id, commit: COMMIT });
  const [tasks, launches] = [app.clients.tasks(), app.store.outbox()];
  app.store.close();

  // The route is no longer offered, which must not change an answer already given.
  const again = await open(base, { resolve: () => null });
  expect(await again.person.submit(start("r1"))).toEqual(repeats[0]!);
  expect(code(await again.person.submit(proposed))).toBe("accepted");
  expect(await again.person.press(press)).toEqual(pressed);

  expect(code(await again.person.submit(start("r1", { text: "Something else" })))).toBe("identity_conflict");
  expect(code(await again.person.submit(submit("r3", "stop", {}, only(again))))).toBe("identity_conflict");
  expect(code(await again.person.press({ ...press, subject: hex("0") }))).toBe("identity_conflict");
  expect(code(await again.person.press({ ...press, req: "r4" }))).toBe("decision_closed");
  expect(code(await again.person.submit(start("r5")))).toBe("plan_mismatch");
  expect(again.clients.tasks()).toEqual(tasks);
  expect(again.store.outbox()).toEqual(launches);
});

test("one simultaneous correction wins and withdrawal survives a restart", async () => {
  const base = scratch();
  const app = await open(base);
  await app.person.submit(start("r1"));
  const [before, old] = [only(app), live(app)];
  const revise = (text: string) => submit("r2", "revise", { text, route: "opus" }, before);
  const replies = await Promise.all([app.person.submit(revise("one")), app.frame.submit(revise("two"))]);
  expect(replies.map(code).sort()).toEqual(["accepted", "stale_subject"]);
  const words = code(replies[0]!) === "accepted" ? "one" : "two";
  expect(only(app)).toMatchObject({
    revision: 2, text: words, branch: taskBranch(before.id, 2, words),
  });
  expect(app.store.outbox().items.map(({ id }) => id)).toEqual([old.id, live(app).id]);
  app.store.close();

  const again = await open(base);
  const current = live(again);
  expect(again.workers.runs().map(({ id, withdrawn }) => [id, withdrawn])).toEqual([[old.id, true], [current.id, false]]);
  expect(code(await acknowledge(again, old))).toBe("stale_subject");

  // Stop works from a screen that still shows revision 1.
  expect(code(await again.person.submit(submit("r3", "stop", {}, before)))).toBe("accepted");
  expect(again.workers.runs().every(({ withdrawn }) => withdrawn)).toBe(true);
  expect(only(again).phase).toBe("stopping");
  expect(code(await acknowledge(again, current))).toBe("stale_run");
  for (const { id: run, task } of [old, current]) {
    const ended = { t: "settled", task, run, outcome: "ended", code: "stopped" } as const;
    expect(code(await again.workers.fromHost(`${run}:ended`, ended))).toBe("accepted");
  }
  expect(only(again)).toMatchObject({ phase: "stopped", runs: [] });
});

test("only the person approves and only the exact subject", async () => {
  const app = await open(scratch());
  await app.person.submit(start("r1"));
  await seal(app);
  const ready = only(app);
  const propose = (req: string, changes: JsonObject, revision = 1) =>
    app.person.submit(submit(req, "propose", {
      candidate: CANDIDATE.digest, branch: ready.branch, ...changes,
    }, { id: ready.id, revision }));
  expect(code(await propose("r2", { branch: "main" }))).toBe("invalid_payload");
  expect(code(await propose("r2", { branch: taskBranch(ready.id, 2, ready.text) }, 2))).toBe("stale_subject");
  // The tail is right and the words are not the ones on the task.
  expect(code(await propose("r2", { branch: taskBranch(ready.id, 1, "Something else") }))).toBe("stale_subject");
  expect(code(await propose("r2", { candidate: hex("9") }))).toBe("stale_subject");
  expect(code(await propose("r2", {}))).toBe("accepted");

  const press = pressFor("p1", only(app));
  const launched = app.store.outbox().items.length;
  expect(code(await app.person.press({ ...press, subject: hex("0") }))).toBe("stale_subject");
  expect(code(await app.person.press({ ...press, decision: "missing" }))).toBe("not_found");
  const payload = { decision: press.decision, subject: press.subject };
  expect(code(await app.frame.submit(submit("p1", "press", payload)))).toBe("unknown_tag");
  expect(code(await app.frame.submit(submit("p2", "deny", { decision: press.decision }, ready)))).toBe("accepted");
  expect(code(await app.person.press(press))).toBe("decision_closed");
  expect(app.store.outbox().items).toHaveLength(launched);

  expect(code(await propose("r3", {}))).toBe("accepted");
  expect(code(await app.person.press({ ...press, req: "p3" }))).toBe("decision_closed");
  expect(code(await app.person.press(pressFor("p1", only(app))))).toBe("accepted");
});

test("credentials open only their own door", async () => {
  const app = await open(scratch());
  for (const wrong of [{ session: PERSON.session }, { plugin: "other" }, { session: "unknown" }]) {
    const client = app.clients.frame({ ...FRAME, ...wrong }, "window");
    expect(code(await client.submit(start("r1")))).toBe("unauthenticated");
  }
  expect(app.clients.tasks().rows).toEqual([]);
  expect(() => app.clients.frame({ ...FRAME, actor: "not an id" }, "window")).toThrow("invalid_input");
  await expect(open(scratch(), { person: { ...PERSON, session: FRAME.session } })).rejects.toThrow();

  // The same client name and request stay separate for the person and a delegate.
  const mine = await app.person.submit(start("r1"));
  const theirs = await app.frame.submit(start("r1"));
  expect([mine, theirs].map(code)).toEqual(["accepted", "accepted"]);
  expect(app.clients.tasks().rows).toHaveLength(2);
});

test("a worker speaks only for its own run", async () => {
  const app = await open(scratch());
  await app.person.submit(start("r1"));
  const { id: run, revision, task } = live(app);
  const own = { task, revision, run };
  const { workers } = app;
  expect(code(await workers.fromWorker("other", "w1", { t: "acknowledge", ...own }))).toBe("forbidden");
  expect(code(await workers.fromHost("h1", { t: "acknowledge", ...own }))).toBe("forbidden");
  expect(code(await workers.fromWorker(run, "w2", { t: "progress", ...own, note: "Early" }))).toBe("not_acknowledged");
  expect(code(await workers.fromWorker(run, "w3", { t: "candidate", ...own, candidate: CANDIDATE }))).toBe("forbidden");
  expect(code(await workers.fromWorker(run, "w4", { t: "acknowledge", ...own, extra: true }))).toBe("invalid_payload");
  expect(only(app).rev).toBe(1);

  const first = await workers.fromWorker(run, "w5", { t: "acknowledge", ...own });
  expect(await workers.fromWorker(run, "w5", { t: "acknowledge", ...own })).toEqual(first);
  expect(code(await workers.fromWorker(run, "w6", { t: "progress", ...own, note: "Reading" }))).toBe("accepted");
  expect(only(app)).toMatchObject({ rev: 3, phase: "working", note: "Reading", workersUpdated: true });
});

test("a failed write keeps the task, its halts and its launches unchanged", async () => {
  const app = await open(scratch());
  await app.person.submit(start("r1"));
  const [tasks, runs, launches] = [app.clients.tasks(), app.workers.runs(), app.store.outbox()];
  const revise = submit("r2", "revise", { text: "Per tenant", route: "opus" }, only(app));

  // The launch is written last, after the revised task with its withdrawn run.
  app.store.db.run(
    "CREATE TEMP TRIGGER broken BEFORE INSERT ON studio_outbox BEGIN SELECT RAISE(ABORT, 'injected'); END",
  );
  expect(code(await app.person.submit(revise))).toBe("unavailable");
  expect(app.faults).toEqual([["task/revise", "store_failed"]]);
  expect(app.clients.tasks()).toEqual(tasks);
  expect(app.workers.runs()).toEqual(runs);
  expect(app.store.outbox()).toEqual(launches);

  app.store.db.run("DROP TRIGGER broken");
  expect(code(await app.person.submit(revise))).toBe("accepted");
  expect(app.workers.runs().map(({ withdrawn }) => withdrawn)).toEqual([true, false]);
});

test("a superseded host recovers when the request is repeated", async () => {
  const base = scratch();
  const first = await open(base);
  const second = await open(base);
  expect(code(await first.person.submit(start("r1")))).toBe("unavailable");
  expect(first.faults).toEqual([["task/start", "stale_engine"]]);
  expect(second.clients.tasks().rows).toEqual([]);
  expect(code(await first.person.submit(start("r1")))).toBe("accepted");
  expect(second.clients.tasks()).toEqual(first.clients.tasks());
});

test("clients send allowed input and see only task rows", async () => {
  const app = await open(scratch());
  const replacement = { text: "More", route: "opus", ticket: "q1" };
  const refused: [SubmitFrame, string][] = [
    [submit("x", "erase", {}), "unknown_tag"],
    [submit("x", "settled", {}), "unknown_tag"],
    [{ ...start("x"), tag: "repo.start" }, "unknown_tag"],
    [start("x", { branch: "smithers/mine" }), "invalid_payload"],
    [start("x", { plan: {} }), "invalid_payload"],
    [start("x", { text: "a".repeat(LIMITS.textBytes + 1) }), "invalid_payload"],
    [{ ...start("x"), expect: { task: "t1", revision: 1 } }, "invalid_payload"],
    [start("x", { repo: "meadow" }), "plan_mismatch"],
    [submit("x", "stop", {}, { id: "missing", revision: 1 }), "not_found"],
    [submit("x", "queue", { text: "More", route: "opus" }, { id: "missing", revision: 1 }), "not_found"],
    [submit("x", "queue", { text: "More", route: "opus" }), "invalid_payload"],
    [submit("x", "replace_queued", replacement, { id: "missing", revision: 1 }), "not_found"],
    [submit("x", "replace_queued", replacement), "invalid_payload"],
    [submit("x", "replace_queued", { text: "More", route: "opus" }, { id: "missing", revision: 1 }), "invalid_payload"],
    // Only the exact name is a command. A host from before `task.replace_queued` gives the same answer to it.
    [submit("x", "replace", replacement, { id: "missing", revision: 1 }), "unknown_tag"],
    [submit("x", "replace-queued", replacement, { id: "missing", revision: 1 }), "unknown_tag"],
    [submit("x", "unqueue", {}, { id: "missing", revision: 1 }), "invalid_payload"],
    [submit("x", "unqueue", { ticket: "q1" }, { id: "missing", revision: 1 }), "not_found"],
  ];
  for (const [frame, expected] of refused) expect(code(await app.person.submit(frame))).toBe(expected);
  expect(app.store.cursor().seq).toBe(0);

  // Quotes double in size when encoded, and the full text limit still holds.
  expect(code(await app.person.submit(start("x", { text: '"'.repeat(LIMITS.textBytes) })))).toBe("accepted");
  await seal(app);
  await app.person.submit(proposal("r2", only(app)));

  const { cursor, rows } = app.clients.tasks();
  expect(cursor).toEqual(app.store.cursor());
  expect(app.store.changes(null).changes.map(({ table }) => table).sort()).toEqual(["decision", "task"]);
  expect(rows.map(({ id, rev, table }) => [table, id, rev])).toEqual([["task", only(app).id, only(app).rev]]);
  const snapshot = encodeHost({
    t: "snapshot", epoch: cursor.epoch, cursor: String(cursor.seq), part: 0, parts: 1, rows,
  });
  expect(decodeHost(snapshot)).toMatchObject({ t: "snapshot", rows: [{ table: "task", row: { phase: "deciding" } }] });
  for (const secret of [PERSON.session, FRAME.session]) expect(snapshot).not.toContain(secret);
});

test("a full disk records nothing, says so and takes the same request once there is space", async () => {
  const app = await open(scratch());
  const pages = Number(Object.values(app.store.db.query("PRAGMA page_count").get() as object)[0]);
  app.store.db.run(`PRAGMA max_page_count = ${pages}`);
  // Longer than the free part of any page, so the write needs a page that the disk does not have.
  const request = start("r1", { text: "Make slugs unique. ".repeat(800) });
  const refused = await app.person.submit(request);
  expect(refused).toMatchObject({ t: "refused", code: "disk_full" });
  expect(refused.t === "refused" && refused.detail).toContain("Free some space");
  expect(app.clients.tasks().rows).toEqual([]);
  app.store.db.run("PRAGMA max_page_count = 4294967294");
  expect(code(await app.person.submit(request))).toBe("accepted");
  expect(only(app).revision).toBe(1);
});

test("a held proposal is neither proposed nor approved, and the same requests count once nothing holds it", async () => {
  const base = scratch();
  const asked: ProposalIdentity[] = [];
  let held: HoldCode | null = "proposal_unresolved";
  const hold: Hold = (proposal) => {
    asked.push(proposal);
    return held;
  };
  const app = await open(base, { hold });
  await app.person.submit(start("r1"));
  await seal(app);
  const ready = only(app);
  const before = app.store.cursor();
  // A person and an agent get the same fixed words. They name no result of a test.
  for (const client of [app.person, app.frame]) {
    expect(await client.submit(proposal("r2", ready))).toEqual({
      t: "refused", req: "r2", code: "proposal_unresolved", detail: HOLD_DETAILS.proposal_unresolved,
    });
  }
  const exact = { repo: "orchard", task: ready.id, revision: 1, base: BASE, candidate: CANDIDATE.digest, tree: CANDIDATE.tree };
  expect(asked.splice(0)).toEqual([exact, exact]);
  // What is wrong with the request itself comes first, and then nobody looks for a test.
  const other = submit("r3", "propose", { candidate: hex("9"), branch: ready.branch }, ready);
  expect(code(await app.person.submit(other))).toBe("stale_subject");
  expect(asked).toEqual([]);
  expect(app.store.cursor()).toEqual(before);

  held = null;
  expect(code(await app.person.submit(proposal("r2", ready)))).toBe("accepted");
  const press = pressFor("p1", only(app));
  const launched = app.store.outbox().items.length;
  for (const why of ["proposal_testing", "proposal_unresolved", "proposal_unreadable"] as const) {
    held = why;
    expect(code(await app.person.press(press))).toBe(why);
  }
  expect(only(app)).toMatchObject({ phase: "deciding", runs: [] });
  expect(app.store.outbox().items).toHaveLength(launched);
  app.store.close();

  const again = await open(base, { hold });
  expect(code(await again.person.press(press))).toBe("proposal_unreadable");
  held = null;
  const pressed = await again.person.press(press);
  expect(code(pressed)).toBe("accepted");
  expect(again.store.outbox().items).toHaveLength(launched + 1);

  // An answer that was given stays, whatever a later test says. Repeating it starts nothing.
  held = "proposal_unresolved";
  expect(await again.person.press(press)).toEqual(pressed);
  expect(code(await again.person.submit(proposal("r2", ready)))).toBe("accepted");
  expect(again.store.outbox().items).toHaveLength(launched + 1);
  expect([...app.faults, ...again.faults]).toEqual([]);
});

test("a person declines a held decision and then asks for the fix", async () => {
  let held: HoldCode | null = null;
  const app = await open(scratch(), { hold: () => held });
  await app.person.submit(start("r1"));
  await seal(app);
  await app.person.submit(proposal("r2", only(app)));
  held = "proposal_unresolved";
  const deciding = only(app);
  const fix = submit("r3", "followup", { text: "Handle tenants", route: "opus" }, deciding);
  expect(code(await app.person.submit(fix))).toBe("decision_open");
  const decision = deciding.decision?.id ?? "";
  expect(code(await app.person.submit(submit("r4", "deny", { decision }, deciding)))).toBe("accepted");
  expect(only(app)).toMatchObject({ phase: "review", decision: null });
  expect(code(await app.person.submit(fix))).toBe("accepted");
  expect(only(app)).toMatchObject({ revision: 2, phase: "starting" });
});
