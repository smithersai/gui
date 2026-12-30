import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  LIMITS, applySubject, isCommand, isLaunch, isPress, isReport, isTask, phase, readCommand, step, taskRow,
} from "../src/domain.ts";
import type { Candidate, Door, Input, Plan, Run, Step, Task } from "../src/domain.ts";
import { canonical, decodeClient } from "../src/wire.ts";

type Accepted = Extract<Step, { ok: true }>;
const DOORS: Door[] = ["person", "frame", "worker", "host"];
const hex = (letter: string, length = 64) => letter.repeat(length);
const seal = (letter: string): Candidate =>
  ({ digest: hex(letter), tree: hex(letter, 40), diff: hex(letter), files: hex(letter) });
const A = seal("a");
const B = seal("b");
const COMMIT = hex("d", 40);
const unit = { kind: "check" as const, id: "unit", spec: hex("1") };
const second = { kind: "review" as const, id: "second", spec: hex("2"), route: { id: "astra", provider: "openai" } };
const solo: Plan = {
  repo: "orchard", base: hex("0", 40), route: { id: "opus", provider: "anthropic" }, requirements: [],
};
const checked: Plan = { ...solo, requirements: [unit] };
const strict: Plan = { ...solo, requirements: [unit, second] };
const start: Input = {
  t: "start", text: "Make slugs unique", repo: "orchard", base: solo.base, route: "opus", branch: "smithers/slugs",
};

const hash = (value: unknown) =>
  value === null ? null : createHash("sha256").update(canonical(value)).digest("hex");

/** Plays the host. It supplies fresh IDs and recomputes the subject from the stored task. */
function send(task: Task | null, input: Input, door: Door, plan: Plan | null = solo): Step {
  const ids = Array.from({ length: LIMITS.requirements }, (_, index) => `x${task?.rev ?? 0}-${index}`);
  let subject: string | null = null;
  if (task !== null && input.t === "propose") subject = hash(applySubject(task, `x${task.rev}-0`, input.branch));
  if (task !== null && input.t === "press") subject = hash(applySubject(task, input.decision));
  const actor = door === "worker" && "run" in input ? input.run : "p1";
  return step(task, input, { at: 1, door, actor, ids, plan, subject });
}

function ok(...args: Parameters<typeof send>): Accepted {
  const result = send(...args);
  if (!result.ok) throw new Error(`${args[1].t} refused as ${result.code}`);
  return result;
}

function code(...args: Parameters<typeof send>): string {
  const result = send(...args);
  return result.ok ? "accepted" : result.code;
}

const at = (task: Task) => ({ task: task.id, revision: task.revision });
const live = (task: Task, flow: Run["flow"]) =>
  task.runs.find((run) => run.flow === flow && !run.withdrawn)?.id ?? "none";
const acknowledge = (task: Task) =>
  ok(task, { t: "acknowledge", ...at(task), run: live(task, "attempt") }, "worker").task;
const working = (plan: Plan = solo) => acknowledge(ok(null, start, "person", plan).task);
const publish = (task: Task, candidate = A) =>
  ok(task, { t: "candidate", ...at(task), run: live(task, "attempt"), candidate }, "host");
const prove = (task: Task, flow: "check" | "review", verdict: "passed" | "consistent" | "failed") =>
  ok(task, {
    t: "proved", task: task.id, run: live(task, flow), candidate: task.candidate?.digest ?? "", verdict, log: hex("c"),
  }, "host").task;
const proposal = (task: Task): Input =>
  ({ t: "propose", ...at(task), candidate: task.candidate?.digest ?? "", branch: "smithers/slugs" });
const press = (task: Task): Input =>
  ({ t: "press", task: task.id, decision: task.decision?.id ?? "none", subject: task.decision?.subject ?? hex("0") });
const revise = (task: Task): Input => ({ t: "revise", ...at(task), text: "Unique per tenant", route: "opus" });
const followup = (task: Task): Input => ({ t: "followup", ...at(task), text: "Also per tenant", route: "opus" });
const settle = (task: Task, run: string, outcome: "ended" | "unknown", reason = "exited") =>
  ok(task, { t: "settled", task: task.id, run, outcome, code: reason }, "host").task;

test("one consented model reaches Apply through a person's press", () => {
  const first = ok(null, start, "person");
  expect(first.launches).toEqual([{
    flow: "attempt", run: "x0-1", task: "x0-0", revision: 1, repo: "orchard", base: solo.base,
    route: "opus", text: "Make slugs unique", seed: null,
  }]);
  expect(taskRow(first.task)).toMatchObject({ phase: "starting", workersUpdated: false });

  const ready = publish(working()).task;
  expect(taskRow(ready)).toMatchObject({
    phase: "review", blocked: null, workersUpdated: true, evidence: { label: "unchecked", checks: 0, passed: 0 },
  });
  const asked = ok(ready, proposal(ready), "frame").task;
  for (const door of ["frame", "worker", "host"] as const) expect(code(asked, press(asked), door)).toBe("forbidden");
  expect(code(asked, { t: "press", task: asked.id, decision: `x${ready.rev}-0`, subject: hex("9") }, "person"))
    .toBe("stale_subject");

  const pressed = ok(asked, press(asked), "person");
  expect(pressed.launches).toEqual([{
    flow: "apply", run: `x${asked.rev}-0`, task: "x0-0", revision: 1, repo: "orchard", base: solo.base,
    candidate: A.digest, tree: A.tree, branch: "smithers/slugs", decision: `x${ready.rev}-0`,
    subject: asked.decision?.subject ?? "", by: "p1",
  }]);
  expect(pressed.launches.every((launch) => isLaunch(launch))).toBe(true);
  expect(code(pressed.task, press(asked), "person")).toBe("decision_closed");

  const run = live(pressed.task, "apply");
  const done = ok(pressed.task, { t: "applied", task: "x0-0", run, commit: COMMIT }, "host").task;
  expect(taskRow(done)).toMatchObject({
    phase: "applied", blocked: "already_applied", applied: { revision: 1, candidate: A.digest, commit: COMMIT },
  });
});

test("the host must resolve the route and base that were named", () => {
  expect(code(null, start, "person", null)).toBe("plan_mismatch");
  expect(code(null, start, "person", { ...solo, base: hex("9", 40) })).toBe("plan_mismatch");
  expect(code(null, start, "frame", { ...solo, route: { id: "other", provider: "openai" } })).toBe("plan_mismatch");
});

test("required proof gates Apply and is counted honestly", () => {
  const { task, launches } = publish(working(strict));
  expect(launches.map((launch) => launch.flow)).toEqual(["check", "review"]);
  expect(code(task, proposal(task), "person")).toBe("busy");
  expect(code(task, {
    t: "proved", task: task.id, run: live(task, "review"), candidate: A.digest, verdict: "consistent", log: hex("c"),
  }, "host")).toBe("invalid_verdict");

  const failed = prove(prove(task, "review", "passed"), "check", "failed");
  expect(code(failed, proposal(failed), "person")).toBe("proof_failed");
  const again = ok(failed, { t: "recheck", ...at(failed), candidate: A.digest }, "frame");
  expect(again.launches.map((launch) => launch.flow)).toEqual(["check"]);

  const missing = settle(again.task, live(again.task, "check"), "ended", "command_missing");
  expect(taskRow(missing)).toMatchObject({ blocked: "proof_missing", problem: "command_missing" });

  const mixed = prove(again.task, "check", "consistent");
  expect(taskRow(mixed).evidence).toEqual({
    label: "consistent", checks: 1, passed: 0, consistent: 1, reviews: 1, independent: 1, failures: 1,
  });
  expect(code(mixed, proposal(mixed), "person")).toBe("accepted");

  const sameVendor: Plan = { ...solo, requirements: [{ ...second, route: solo.route }] };
  const reviewed = prove(publish(working(sameVendor)).task, "review", "passed");
  expect(taskRow(reviewed).evidence).toMatchObject({ label: "unchecked", reviews: 1, independent: 0 });
});

test("a correction withdraws old work and waits for a real acknowledgement", () => {
  const before = working(checked);
  const old = live(before, "attempt");
  const { task, launches, halts } = ok(before, revise(before), "frame", checked);
  expect(halts).toEqual([old]);
  expect(launches).toHaveLength(1);
  expect(taskRow(task)).toMatchObject({ revision: 2, phase: "starting", workersUpdated: false });
  expect(code(task, { t: "candidate", task: task.id, revision: 1, run: old, candidate: A }, "host")).toBe("stale_subject");
  expect(code(task, { t: "candidate", ...at(task), run: old, candidate: A }, "host")).toBe("stale_run");
  expect(code(task, { t: "acknowledge", ...at(task), run: old }, "worker")).toBe("stale_run");
  const early: Input = { t: "candidate", ...at(task), run: live(task, "attempt"), candidate: B };
  expect(code(task, early, "host")).toBe("not_acknowledged");

  const updated = acknowledge(task);
  expect(taskRow(updated).workersUpdated).toBe(true);
  const passed = prove(publish(updated, B).task, "check", "passed");
  expect(code(passed, proposal(passed), "person")).toBe("busy");
  const quiet = settle(passed, old, "ended");
  const asked = ok(quiet, proposal(quiet), "person").task;
  const third = ok(asked, revise(asked), "person", checked);
  expect(third.launches[0]).toMatchObject({ flow: "attempt", revision: 3, seed: B.digest });
  expect(code(third.task, press(asked), "person")).toBe("decision_closed");
});

test("an edit expires evidence, the open decision and running checks", () => {
  const { task } = publish(working(checked));
  const running = live(task, "check");
  const edited: Input = { t: "edited", ...at(task), previous: A.digest, candidate: B };
  const during = ok(task, edited, "host");
  expect(during.halts).toEqual([running]);
  expect(code(during.task, {
    t: "proved", task: task.id, run: running, candidate: A.digest, verdict: "passed", log: hex("c"),
  }, "host")).toBe("stale_run");

  const passed = prove(task, "check", "passed");
  const asked = ok(passed, proposal(passed), "person").task;
  const after = ok(asked, edited, "host").task;
  expect(taskRow(after)).toMatchObject({ phase: "checking", decision: null, evidence: { label: "unchecked", passed: 0 } });
  expect(code(after, press(asked), "person")).toBe("decision_closed");
});

test("Stop is confirmed or unknown, and a new revision leads back", () => {
  const task = working();
  const run = live(task, "attempt");
  const stopping = ok(task, { t: "stop", ...at(task) }, "frame");
  expect([phase(stopping.task), stopping.halts]).toEqual(["stopping", [run]]);
  expect(code(stopping.task, { t: "candidate", ...at(task), run, candidate: A }, "host")).toBe("stale_run");
  const lost = settle(stopping.task, run, "unknown");
  expect(phase(lost)).toBe("unknown");
  expect(code(lost, revise(lost), "person")).toBe("outcome_unknown");
  const stopped = settle(lost, run, "ended");
  expect(phase(stopped)).toBe("stopped");
  expect(code(stopped, proposal(stopped), "person")).toBe("stopped");
  const back = ok(stopped, revise(stopped), "person").task;
  expect(back.revision).toBe(2);
  expect(code(back, { t: "stop", task: back.id, revision: 1 }, "person")).toBe("accepted");

  const failed = settle(task, run, "ended", "route_mismatch");
  expect(taskRow(failed)).toMatchObject({ phase: "failed", problem: "route_mismatch", blocked: "no_candidate" });
  expect(code(failed, revise(failed), "person")).toBe("accepted");
});

test("the note of an attempt stays readable until the next attempt", () => {
  const task = working();
  const noted = ok(task, { t: "progress", ...at(task), run: live(task, "attempt"), note: "An alternate does this." }, "worker").task;
  const sealed = ok(noted, { t: "candidate", ...at(noted), run: live(noted, "attempt"), candidate: A }, "host").task;
  expect(sealed).toMatchObject({ note: "An alternate does this.", candidate: { digest: A.digest } });
  expect(ok(sealed, revise(sealed), "person").task.note).toBeNull();
});

test("the reason for an unknown outcome survives the report that closes it", () => {
  const task = working();
  const run = live(task, "attempt");
  const lost = settle(task, run, "unknown", "timeout");
  expect(lost.problem).toBe("timeout");
  expect(settle(lost, run, "unknown", "service_failed").problem).toBe("service_failed");
  const closed = settle(lost, run, "ended", "confirmed_ended");
  expect(taskRow(closed)).toMatchObject({ phase: "failed", problem: "timeout" });
  // A new revision starts without the old problem.
  expect(ok(closed, revise(closed), "person").task.problem).toBeNull();
});

test("an unknown Apply blocks everything until the host has evidence", () => {
  const ready = publish(working()).task;
  const asked = ok(ready, proposal(ready), "person").task;
  const applying = ok(asked, press(asked), "person").task;
  const run = live(applying, "apply");
  expect(code(applying, revise(applying), "person")).toBe("busy");
  const lost = settle(applying, run, "unknown", "host_lost");
  for (const input of [revise(lost), proposal(lost)]) expect(code(lost, input, "person")).toBe("outcome_unknown");
  expect(phase(ok(lost, { t: "applied", task: lost.id, run, commit: COMMIT }, "host").task)).toBe("applied");
  const absent = settle(lost, run, "ended", "branch_absent");
  expect(code(absent, press(asked), "person")).toBe("decision_closed");
  expect(code(absent, proposal(absent), "person")).toBe("accepted");
});

test("live runs stay bounded with room for every proof", () => {
  const requirements = Array.from({ length: LIMITS.requirements }, (_, index) => ({ ...unit, id: `c${index}` }));
  const plan: Plan = { ...solo, requirements };
  let task = ok(null, start, "person", plan).task;
  let last = "accepted";
  for (let round = 0; round < LIMITS.runs; round++) {
    const result = send(task, revise(task), "person", plan);
    last = result.ok ? "accepted" : result.code;
    if (result.ok) task = result.task;
  }
  expect(last).toBe("over_limit");
  expect(isTask(publish(acknowledge(task)).task)).toBe(true);
});

const S = { task: "x0-0", revision: 1 };
const samples: Input[] = [
  start,
  { t: "revise", ...S, text: "Unique per tenant", route: "opus" },
  { t: "followup", ...S, text: "Also per tenant", route: "opus" },
  { t: "queue", ...S, text: "Then document it", route: "opus" },
  { t: "replace_queued", ...S, text: "Then test it", route: "opus", ticket: "q1" },
  { t: "unqueue", ...S, ticket: "q1" },
  { t: "stop", ...S },
  { t: "recheck", ...S, candidate: A.digest },
  { t: "propose", ...S, candidate: A.digest, branch: "smithers/slugs" },
  { t: "deny", ...S, decision: "d1" },
  { t: "press", task: "x0-0", decision: "d1", subject: A.digest },
  { t: "acknowledge", ...S, run: "x0-1" },
  { t: "progress", ...S, run: "x0-1", note: "Reading the schema" },
  { t: "candidate", ...S, run: "x0-1", candidate: A },
  { t: "edited", ...S, previous: A.digest, candidate: B },
  { t: "proved", task: "x0-0", run: "x0-1", candidate: A.digest, verdict: "passed", log: hex("c") },
  { t: "applied", task: "x0-0", run: "x0-1", commit: COMMIT },
  { t: "settled", task: "x0-0", run: "x0-1", outcome: "ended", code: "exited" },
];
const asking: Door[] = ["person", "frame"];
const allowed: Record<Input["t"], Door[]> = {
  start: asking, revise: asking, followup: asking, queue: asking, replace_queued: asking, unqueue: asking, stop: asking,
  recheck: asking, propose: asking, deny: asking,
  press: ["person"],
  acknowledge: ["worker"], progress: ["worker"],
  candidate: ["host"], edited: ["host"], proved: ["host"], applied: ["host"], settled: ["host"],
};

test("each input has fixed doors and never crosses tasks or revisions", () => {
  const { task } = ok(null, start, "person");
  for (const sample of samples) {
    for (const door of DOORS) {
      const forbidden = code(task, sample, door) === "forbidden";
      expect([sample.t, door, forbidden]).toEqual([sample.t, door, !allowed[sample.t].includes(door)]);
    }
    const door = allowed[sample.t][0] ?? "host";
    if (sample.t === "start") continue;
    expect(code(task, { ...sample, task: "other" }, door)).toBe("not_found");
    expect(code(null, sample, door)).toBe("not_found");
    if (!("revision" in sample)) continue;
    expect(code(task, { ...sample, revision: 7 }, door)).toBe(sample.t === "stop" ? "accepted" : "stale_subject");
  }
  const forged = step(task, { t: "acknowledge", ...S, run: "x0-1" }, {
    at: 1, door: "worker", actor: "x9-9", ids: [], plan: null, subject: null,
  });
  expect(forged).toEqual({ ok: false, code: "forbidden" });
});

test("validators accept exact shapes only", () => {
  const isInput = (value: unknown) => isCommand(value) || isPress(value) || isReport(value);
  for (const sample of samples) {
    expect(isInput(sample)).toBe(true);
    expect(isInput({ ...sample, extra: 1 })).toBe(false);
    for (const key of Object.keys(sample)) {
      expect(isInput({ ...sample, [key]: null })).toBe(false);
      expect(isInput(Object.fromEntries(Object.entries(sample).filter(([name]) => name !== key)))).toBe(false);
    }
  }
  expect(samples.filter((sample) => isCommand(sample))).toHaveLength(10);
  expect(samples.filter((sample) => isReport(sample))).toHaveLength(7);

  const branches = (names: string[]) => names.map((branch) => isCommand({ ...start, branch }));
  expect(branches(["smithers/slugs", "v1.2", "a_b"])).toEqual([true, true, true]);
  const bad = ["", "/a", "a/", "a//b", "a..b", "a.lock", "a/b.lock/c", "a.", "-a", "a b", "a~1", "@{u}", hex("a", 201)];
  expect(branches(bad)).toEqual(bad.map(() => false));
  const texts = [" ", "\ud800", "é".repeat(LIMITS.textBytes / 2 + 1), "é".repeat(LIMITS.textBytes / 2)];
  expect(texts.map((text) => isCommand({ ...start, text }))).toEqual([false, false, false, true]);

  expect(readCommand("task.stop", {}, S)).toEqual({ t: "stop", ...S });
  expect(readCommand("task.stop", { task: "x0-0" }, S)).toBeNull();
  expect(readCommand("task.press", { decision: "d1", subject: A.digest }, S)).toBeNull();
  expect(readCommand("task.applied", { run: "x0-1", commit: COMMIT }, S)).toBeNull();

  // A replacement always names its message. A missing or damaged ticket never turns it into a plain queue, and a
  // plain queue never takes a ticket, not even an undefined one.
  const next = { text: "Then test it", route: "opus" };
  const named = { ...next, ticket: "q1" };
  expect(readCommand("task.replace_queued", named, S)).toEqual({ t: "replace_queued", ...S, ...named });
  expect(readCommand("task.replace_queued", named)).toBeNull();
  expect(readCommand("task.replace_queued", next, S)).toBeNull();
  expect(readCommand("task.queue", named, S)).toBeNull();
  const tickets: unknown[] = [
    undefined, null, "", " ", "q 1", "-q1", "q1\n", hex("q", LIMITS.idLength + 1), 1, true, ["q1"], { id: "q1" },
  ];
  for (const ticket of tickets) {
    for (const tag of ["task.replace_queued", "task.queue"]) {
      expect([tag, ticket, readCommand(tag, { ...next, ticket }, S)]).toEqual([tag, ticket, null]);
    }
  }

  const task = working(checked);
  const decision = { id: "d1", subject: A.digest, by: "p1", at: 1 };
  expect([task, { ...task, updated: 9 }, { ...task, decision }, { ...task, extra: 1 }].map((value) => isTask(value)))
    .toEqual([true, false, false, false]);

  // A task from before messages could wait has no such field, and nothing adds an empty one.
  expect(Object.hasOwn(taskRow(task), "queued")).toBe(false);
  const queued = { id: "q1", text: "Then document it", held: false };
  const waits = [queued, { ...queued, held: true }];
  expect(waits.map((value) => isTask({ ...task, queued: value }))).toEqual([true, true]);
  expect(taskRow({ ...task, queued }).queued).toEqual(queued);
  const damaged: unknown[] = [
    null, undefined, [], [queued], "q1", {}, { ...queued, at: 1 }, { ...queued, id: "" }, { ...queued, text: " " },
    { ...queued, text: "a".repeat(LIMITS.textBytes + 1) }, { ...queued, held: null }, { id: "q1", text: "More" },
  ];
  for (const value of damaged) expect([value, isTask({ ...task, queued: value })]).toEqual([value, false]);
  // Nobody is asked about a branch while a message waits.
  const ready = prove(publish(task).task, "check", "passed");
  expect([isTask({ ...ready, decision }), isTask({ ...ready, decision, queued })]).toEqual([true, false]);
});

test("every documented example is canonical and accepted", async () => {
  const same = (line: string) => canonical(JSON.parse(line)) === line;
  const checks: Record<string, (line: string) => boolean> = {
    submit: (line) => {
      const frame = decodeClient(line);
      return frame.t === "submit" && readCommand(frame.tag, frame.payload, frame.expect) !== null;
    },
    press: (line) => decodeClient(line).t === "press",
    report: (line) => same(line) && isReport(JSON.parse(line)),
    launch: (line) => same(line) && isLaunch(JSON.parse(line)),
    row: (line) => {
      const { phase: _phase, evidence: _evidence, blocked: _blocked, workersUpdated: _updated, ...task }:
        Record<string, unknown> = JSON.parse(line);
      return isTask(task) && canonical(taskRow(task)) === line;
    },
  };
  const text = await Bun.file(new URL("../../protocol/TASKS.md", import.meta.url)).text();
  const seen = new Set<string>();
  for (const [, kind = "", body = ""] of text.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)) {
    seen.add(kind);
    for (const line of body.trim().split("\n")) expect([line, checks[kind]?.(line)]).toEqual([line, true]);
  }
  expect([...seen].sort()).toEqual(Object.keys(checks).sort());
});

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) for (const item of Object.values(value)) freeze(item);
  Object.freeze(value);
  return value;
}

/**
 * Names a state without its counters, so equal states reached by different paths meet. A revision and a
 * follow-up differ only in the text, which decides no later step.
 */
function key(task: Task): string {
  const names: string[] = [];
  const decision = task.decision === null ? null : { ...task.decision, subject: "" };
  return canonical({ ...task, rev: 0, text: "", decision }).replace(/x\d+-\d+/g, (found) => {
    if (!names.includes(found)) names.push(found);
    return `x${names.indexOf(found)}`;
  });
}

function inputs(task: Task): Input[] {
  const candidate = task.candidate?.digest ?? A.digest;
  const decision = task.decision?.id ?? "none";
  const found: Input[] = [
    revise(task),
    { t: "revise", task: task.id, revision: task.revision - 1, text: "Old", route: "opus" },
    followup(task),
    { t: "stop", ...at(task) },
    { t: "recheck", ...at(task), candidate },
    proposal(task),
    { t: "deny", ...at(task), decision },
    { t: "edited", ...at(task), previous: A.digest, candidate: B },
    press(task),
    { t: "press", task: task.id, decision, subject: B.digest },
  ];
  for (const { id: run } of task.runs) {
    found.push(
      { t: "acknowledge", ...at(task), run },
      { t: "candidate", ...at(task), run, candidate: task.revision === 1 ? A : B },
      { t: "proved", task: task.id, run, candidate, verdict: "passed", log: hex("c") },
      { t: "proved", task: task.id, run, candidate, verdict: "failed", log: hex("c") },
      { t: "applied", task: task.id, run, commit: COMMIT },
      { t: "settled", task: task.id, run, outcome: "ended", code: "exited" },
      { t: "settled", task: task.id, run, outcome: "unknown", code: "exited" },
    );
  }
  return found;
}

/** States the rules again without calling the production helpers. */
function audit(before: Task, input: Input, door: Door, { task, launches }: Accepted): string[] {
  const after = new Map(task.runs.map((run) => [run.id, run]));
  const named = door === "host" && "run" in input ? input.run : null;
  const changed = task.candidate?.digest !== before.candidate?.digest;
  const applies = launches.filter((launch) => launch.flow === "apply");
  const rules: Record<string, boolean> = {
    "only a person's matching press applies": applies.every((launch) =>
      door === "person" && input.t === "press" && input.subject === before.decision?.subject &&
      launch.decision === before.decision?.id),
    "apply runs alone on the sealed bytes": applies.every((launch) =>
      before.runs.length === 0 && !before.stopRequested && launch.revision === before.revision &&
      launch.candidate === before.candidate?.digest && launch.tree === before.candidate?.tree),
    "apply has every required pass": applies.length === 0 || before.plan.requirements.every((item) =>
      before.proofs.some((proof) => proof.id === item.id && proof.verdict === "passed")),
    "no attempt follows an unknown run": launches.every((launch) =>
      launch.flow !== "attempt" || before.runs.every((run) => run.status !== "unknown")),
    "every launch is recorded": launches.every((launch) => after.get(launch.run)?.status === "requested"),
    "a run ends only when the host names it": before.runs.every((run) => after.has(run.id) || run.id === named),
    "unknown and withdrawn are never cleared in place": before.runs.every((run) => {
      const next = after.get(run.id);
      return next === undefined ||
        ((run.status !== "unknown" || next.status === "unknown") && (!run.withdrawn || next.withdrawn));
    }),
    "only a correction advances the revision":
      task.revision === before.revision + (input.t === "revise" || input.t === "followup" ? 1 : 0),
    "a follow-up adds to open work and starts one attempt": input.t !== "followup" || (
      task.text === `${before.text}\n\nFollow-up:\n${input.text}` &&
      task.seed === (before.candidate?.digest ?? before.seed) &&
      !before.stopRequested && before.decision === null && before.runs.every((run) => run.flow !== "apply") &&
      (before.candidate === null || before.applied?.candidate !== before.candidate.digest) &&
      launches.map((launch) => launch.flow).join() === "attempt" &&
      task.runs.filter((run) => !run.withdrawn).length === 1),
    "workers update only by acknowledgement": task.updated === before.updated ||
      (door === "worker" && input.t === "acknowledge" && task.updated === task.revision),
    "a decision opens only by proposal":
      task.decision === null || task.decision.id === before.decision?.id || input.t === "propose",
    "a new candidate starts without evidence":
      !changed || (task.decision === null && task.proofs.every((proof) => proof.verdict === null)),
    "withdrawn work never publishes": !changed || input.t !== "candidate" ||
      before.runs.some((run) => run.id === named && !run.withdrawn && run.revision === before.revision),
    "applied is a host fact": task.applied === before.applied || (door === "host" && input.t === "applied"),
  };
  return Object.keys(rules).filter((rule) => !rules[rule]).map((rule) => `${rule} (${input.t})`);
}

// Bounds are two revisions, two live runs, two candidates, one required check and one failure.
test("every state reachable within the bounds keeps the rules", () => {
  const queue = [freeze(ok(null, start, "person", checked).task)];
  const seen = new Set(queue.map(key));
  const phases = new Set<string>();
  const broken: string[] = [];
  for (const task of queue) {
    phases.add(phase(task));
    if (!isTask(JSON.parse(canonical(task)))) broken.push(`invalid ${phase(task)}`);
    for (const input of inputs(task)) {
      for (const door of DOORS) {
        const result = send(task, input, door, checked);
        if (!result.ok) continue;
        broken.push(...audit(task, input, door, result));
        const next = result.task;
        if (next.revision > 2 || next.runs.length > 2 || next.proofs.some((proof) => proof.failures > 1)) continue;
        const found = key(next);
        if (seen.has(found)) continue;
        seen.add(found);
        queue.push(freeze(next));
      }
    }
    if (broken.length > 0) break;
  }
  expect(broken).toEqual([]);
  expect([...phases].sort()).toEqual([
    "applied", "applying", "checking", "deciding", "failed", "review",
    "starting", "stopped", "stopping", "unknown", "working",
  ]);
}, 60_000);
