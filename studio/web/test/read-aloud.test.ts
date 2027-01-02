import { expect, test } from "bun:test";
import { taskRow, type Proof } from "../../host/src/domain.ts";
import { spokenStatus, StatusReader, taskStatus } from "../read-aloud.ts";

const voice = (lang: string, localService: boolean): SpeechSynthesisVoice =>
  ({ lang, localService, default: !localService, name: "Private voice name", voiceURI: "fixture" });

class Engine extends EventTarget {
  voices = [voice("en-US", false), voice("fr-FR", true)];
  pending = false;
  speaking = false;
  paused = false;
  spoken: SpeechSynthesisUtterance[] = [];
  cancelled = 0;
  getVoices() { return this.voices; }
  speak(item: SpeechSynthesisUtterance) { this.spoken.push(item); }
  cancel() { this.cancelled++; }
  change(voices: SpeechSynthesisVoice[]) {
    this.voices = voices;
    this.dispatchEvent(new Event("voiceschanged"));
  }
}

const overview = { kind: "overview", total: 3, running: 1, attention: 2 } as const;
const holdNotice = " A follow-up is on hold. It won’t run automatically. Copy what you need before removing it.";
const coverage = " No new merge markers. The host ran no project tests.";
const marker = { id: "merge-markers", kind: "check", independent: false, verdict: "passed", log: null, failures: 0 } as const;
const review = { ...marker, id: "private-review", kind: "review", independent: true } as const;

function published(proofs: Proof[]) {
  const spec = "0".repeat(64);
  return taskRow({
    id: "one", rev: 2, at: 1, revision: 1, updated: 1, text: "private request", branch: "private-branch",
    seed: null, stopRequested: false, problem: null, note: "private note", runs: [], proofs, decision: null, applied: null,
    plan: { repo: "orchard", base: "a".repeat(40), route: { id: "worker", provider: "first" },
      requirements: proofs.map(({ kind, id, independent }) => kind === "check" ? { kind, id, spec } :
        { kind, id, spec, route: { id: "reviewer", provider: independent ? "second" : "first" } }) },
    candidate: { digest: "a".repeat(64), tree: "b".repeat(40), diff: "c".repeat(64), files: "d".repeat(64) },
  });
}

function setup() {
  const engine = new Engine();
  const timers: Array<() => void> = [];
  const reader = new StatusReader(
    engine, text => ({ text } as SpeechSynthesisUtterance),
    work => { timers.push(work); return () => {}; },
  );
  const failures: boolean[] = [];
  reader.onChange = failed => failures.push(failed);
  return { engine, reader, timers, failures };
}

test("only fixed phrases and counts reach speech, including stale or unavailable status", () => {
  expect(spokenStatus(overview)).toBe("2 tasks need your attention. One task is in progress.");
  expect(spokenStatus({ ...overview, attention: 0, running: 0 })).toBe("No tasks need your attention.");
  expect(spokenStatus({ ...overview, attention: 1, running: 2 })).toBe("One task needs your attention. 2 tasks are in progress.");
  expect(spokenStatus({ ...overview, attention: NaN })).toBe("Current status is unavailable.");
  expect(spokenStatus({ kind: "offline" })).toBe("Offline. Current status is unavailable.");
  expect(spokenStatus({ kind: "connecting" })).toBe("Syncing. Current status is unavailable.");
  expect(spokenStatus({ kind: "missing" })).toBe("This task is no longer listed.");
  expect(spokenStatus({ kind: "task", phase: "review", blocked: "proof_failed" })).toBe("Required evidence failed.");
  expect(spokenStatus({ kind: "task", phase: "private request", blocked: "private reason" })).toBe("Current status is unavailable.");
  const task = { kind: "task", phase: "working", blocked: null, text: "private request", note: "private log" } as const;
  expect(spokenStatus(task)).toBe("This task is in progress.");
  expect(spokenStatus({ ...task, queue: "queued" })).toBe("This task is in progress. A follow-up is queued.");
  expect(spokenStatus({ ...task, phase: "stopped", queue: "held" }))
    .toBe("This task was stopped." + holdNotice);
  expect(spokenStatus({ ...task, phase: "private", queue: "held" })).toBe("Current status is unavailable.");
});

test("a Cloud pause explains both retry paths without guessing which jobs started", () => {
  const retry = "In the terminal running Studio, type RETRY in all caps, " +
    "then press Return. This can start queued jobs without repeating finished work.";
  const here = `Cloud scheduling or result confirmation is paused for this repository. ${retry}`;
  const task = published([marker]);
  for (const phase of ["starting", "working"] as const)
    expect(spokenStatus(taskStatus({ ...task, phase }, true))).toBe(here + " This task is unfinished.");
  expect(spokenStatus(taskStatus({ ...task, phase: "checking" }, true))).toBe(here + " This task is unfinished." + coverage);
  expect(spokenStatus(taskStatus({ ...task, phase: "applying" }, true))).toBe(here + " Creating a local branch.");
  expect(spokenStatus(taskStatus(task, true))).toBe(here + " This task needs review." + coverage);
  expect(spokenStatus({ ...overview, total: 0, attention: 0, running: 0, pausedRepos: 1 }))
    .toBe(`Cloud scheduling or result confirmation is paused for one repository. ${retry}`);
  expect(spokenStatus({ ...overview, pausedRepos: 1, attention: 0, running: 3 }))
    .toBe(`Cloud scheduling or result confirmation is paused for one repository. ${retry} 3 tasks are unfinished.`);
  expect(spokenStatus({ ...overview, pausedRepos: 2 }))
    .toBe(`Cloud scheduling or result confirmation is paused for 2 repositories. ${retry} 2 tasks need your attention. One task is unfinished.`);
  for (const pausedRepos of [-1, 0.5, NaN, Infinity])
    expect(spokenStatus({ ...overview, pausedRepos })).toBe("Current status is unavailable.");
});

test("a verified marker-only result stays audible through a held follow-up or branch decision", () => {
  const evidence = { label: "verified", checks: 1, passed: 1, consistent: 0, reviews: 0, independent: 0, failures: 0 } as const;
  const task = published([marker]);
  const say = (changes: Partial<typeof task> = {}) => spokenStatus(taskStatus({ ...task, ...changes }));
  const review = "This task needs review.";
  const decision = "This task needs your decision.";
  const warning = review + coverage;
  expect(say()).toBe(warning);
  const rechecked = { ...marker, failures: 2 };
  const afterRecheck = { ...task, proofs: [rechecked], evidence: { ...evidence, failures: 2 }, text: "private request" };
  expect(spokenStatus(taskStatus(afterRecheck))).toBe(warning);
  const { engine, reader } = setup();
  engine.change([voice("en", true)]);
  reader.start(taskStatus(afterRecheck));
  expect(engine.spoken.map(item => item.text)).toEqual([warning]);
  reader.dispose();
  expect(say({ proofs: [rechecked] })).toBe(review);
  expect(say({ proofs: [rechecked], evidence: { ...evidence, failures: 1 } })).toBe(review);
  const queued = { id: "follow-up", text: "private follow-up", held: false };
  const held = { ...queued, held: true };
  expect(say({ blocked: "queue_pending", queued })).toBe(warning + " A follow-up is queued.");
  expect(say({ blocked: "queue_pending", queued: held })).toBe(warning + holdNotice);
  expect(say({ blocked: "queue_pending" })).toBe(review);
  expect(spokenStatus({ kind: "task", phase: "review", blocked: "private reason", queue: "held",
    results: [{ kind: "marker", verdict: "passed" }] }))
    .toBe(review + holdNotice);
  expect(say({ blocked: "busy", queued: held })).toBe("Earlier work is still running." + holdNotice);
  expect(say({ phase: "deciding" })).toBe(decision + coverage);
  expect(say({ phase: "deciding", proofs: [{ ...marker, id: "tests" }] })).toBe(decision + " One required check passed.");
  expect(say({ candidate: null })).toBe(review);
  expect(say({ proofs: [{ ...marker, id: "private-check" }] })).toBe(review + " One required check passed.");
  expect(say({ proofs: [{ ...marker, kind: "review" }] })).toBe(review);
  expect(say({
    proofs: [marker, { ...marker, id: "reviewer", kind: "review", independent: true }],
    evidence: { ...evidence, reviews: 1, independent: 1 },
  })).toBe(warning + " One independent review passed.");
  expect(say({ proofs: [marker, { ...marker, id: "tests" }], evidence: { ...evidence, checks: 2, passed: 2 } }))
    .toBe(review + " 2 required checks passed.");
  expect(say({
    proofs: [{ ...marker, verdict: "consistent" }],
    evidence: { ...evidence, label: "consistent", passed: 0, consistent: 1 },
  })).toBe(review + " One required check passed with limited coverage.");
  for (const mismatch of [
    { checks: 2 }, { passed: 0 }, { consistent: 1 }, { reviews: 1 }, { independent: 1 }, { failures: 1 },
  ]) {
    expect(say({ evidence: { ...evidence, ...mismatch } })).toBe(review);
  }
  expect(say({ proofs: [{ ...marker, verdict: null }] })).toBe(review);
  expect(say({ proofs: [], blocked: "proof_missing", evidence: { ...evidence, label: "unchecked", checks: 0, passed: 0 } }))
    .toBe("Required evidence is incomplete.");
  expect(say({
    blocked: "proof_failed", proofs: [{ ...marker, verdict: "failed", failures: 1 }],
    evidence: { ...evidence, label: "failed", passed: 0, failures: 1 },
  })).toBe("The merge marker check failed. The host ran no project tests. Open Evidence to recheck.");
  expect(say({ blocked: "busy" })).toBe("Earlier work is still running.");
  expect(say({ phase: "unknown" })).toBe("The outcome of this task is unknown.");
  expect(spokenStatus({ kind: "pending" })).toBe("Waiting for the host to confirm.");
});

test("status distinguishes independent and shared reviews from scans and project checks", () => {
  const failed = { ...review, verdict: "failed", failures: 1 } as const;
  const missing = { ...review, id: "missing", verdict: null } as const;
  const shared = { ...review, id: "shared", independent: false } as const;
  const check = { ...marker, id: "private-command" };
  const say = (proofs: Proof[]) => spokenStatus(taskStatus(published(proofs)));
  const inspect = " Open Evidence to recheck.";
  const success = "This task needs review." + coverage;
  expect(say([review])).toBe("This task needs review. One independent review passed. No project checks were required.");
  expect(say([review, marker])).toBe(success + " One independent review passed.");
  expect(say([marker, shared])).toBe(success + " One review by the worker’s provider passed.");
  expect(say([marker, { ...review, failures: 2 }])).toBe(success + " One independent review passed.");
  expect(say([marker, failed])).toBe("One independent review failed." + coverage + inspect);
  expect(say([marker, missing])).toBe("One independent review has no result." + coverage + inspect);
  expect(say([{ ...check, verdict: "failed", failures: 1 }, failed, missing, shared]))
    .toBe("One required check failed. One independent review failed. One independent review has no result." +
      " One review by the worker’s provider passed." + inspect);
  expect(say([{ ...check, verdict: null }, { ...shared, verdict: "failed", failures: 1 }]))
    .toBe("One review by the worker’s provider failed. One required check has no result." + inspect);
  expect(say([marker, check, review, { ...review, id: "another" }]))
    .toBe("This task needs review. 2 required checks passed. 2 independent reviews passed.");
  const queued = { id: "q", text: "private held message", held: true };
  const held = published([marker, missing]);
  expect(spokenStatus(taskStatus({ ...held, queued })))
    .toBe("One independent review has no result." + coverage + " Open Evidence for details." + holdNotice);
  expect(spokenStatus(taskStatus({ ...held, phase: "checking", blocked: "busy" })))
    .toBe("Checking the changes. One independent review has no result yet." + coverage);
  const passed = published([marker, review]);
  expect(spokenStatus(taskStatus({ ...passed, phase: "deciding" })))
    .toBe("This task needs your decision." + coverage + " One independent review passed.");
  expect(spokenStatus(taskStatus({ ...passed, evidence: { ...passed.evidence, independent: 0 } })))
    .toBe("This task needs review.");
  expect(spokenStatus(taskStatus({ ...passed, phase: "unknown" })))
    .toBe("The outcome of this task is unknown.");
});

test("recaps speak only bounded counts and use the existing interruptible local reader", () => {
  const { engine, reader } = setup();
  const counts = { files: 2, added: 3, removed: 1, path: "private.ts", text: "private source" };
  engine.change([voice("en", true)]);
  reader.start({ kind: "recap", counts });
  expect(engine.spoken.map(item => item.text)).toEqual(["2 files changed. 3 lines added. 1 line removed."]);
  reader.stop();
  expect(engine.cancelled).toBe(1);
  expect(spokenStatus({ kind: "recap", counts: { files: 1, added: 1, removed: 0 } }))
    .toBe("1 file changed. 1 line added. 0 lines removed.");
  expect(spokenStatus({ kind: "recap", counts: { files: 1, added: 0, removed: 0 } }))
    .toBe("1 file changed. 0 lines added. 0 lines removed.");
  const unavailable = "No change summary is ready.";
  expect(spokenStatus({ kind: "recap", counts: null })).toBe(unavailable);
  for (const invalid of [
    { files: 0 }, { files: 8193 }, { removed: -1 }, { added: -0 }, { added: NaN },
    { added: 1.5 }, { removed: Infinity }, { added: 8 * 1024 * 1024 },
    { files: "private content" as unknown as number },
  ]) {
    expect(spokenStatus({ kind: "recap", counts: { ...counts, ...invalid } })).toBe(unavailable);
  }
});

test("voice discovery never speaks, never uses a remote default, and rechecks on each press", () => {
  const { engine, reader } = setup();
  expect(reader.available).toBe(false);
  reader.start(overview);
  expect(engine.spoken).toHaveLength(0);
  const local = voice("en-GB", true);
  engine.change([...engine.voices, local]);
  expect(reader.available).toBe(true);
  expect(engine.spoken).toHaveLength(0);
  reader.start(overview);
  expect(engine.spoken[0]?.voice).toBe(local);
  expect(engine.spoken[0]?.lang).toBe("en-GB");
  engine.change([voice("en", false)]);
  expect(reader.active).toBe(false);
  expect(reader.available).toBe(false);
  expect(engine.cancelled).toBe(1);
  engine.change([local]);
  engine.voices = [voice("en-US", false)];
  reader.start(overview);
  expect(reader.available).toBe(false);
  expect(engine.spoken).toHaveLength(1);
});

test("late end, error and timeout belong to one reading and never cancel its successor", () => {
  const { engine, reader, timers } = setup();
  engine.change([voice("en", true)]);
  reader.start(overview);
  const first = engine.spoken[0]!;
  const end = first.onend!;
  const error = first.onerror!;
  reader.stop();
  reader.stop();
  reader.start(overview);
  end.call(first, {} as SpeechSynthesisEvent);
  error.call(first, {} as SpeechSynthesisErrorEvent);
  timers[0]!();
  expect(engine.cancelled).toBe(1);
  expect(reader.active).toBe(true);
  expect(engine.spoken).toHaveLength(2);
  reader.dispose();
  timers[1]!();
  engine.change([voice("en-US", true)]);
  reader.start(overview);
  expect(reader.active).toBe(false);
  expect(reader.available).toBe(false);
  expect(engine.cancelled).toBe(2);
  expect(engine.spoken).toHaveLength(2);
});

test("a hung or failed voice is retired and other speech is left alone", () => {
  const { engine, reader, timers, failures } = setup();
  engine.change([voice("en", true)]);
  engine.pending = true;
  reader.start(overview);
  reader.stop();
  expect(engine.cancelled).toBe(0);
  expect(engine.spoken).toHaveLength(0);
  engine.pending = false;
  reader.start(overview);
  timers[0]!();
  expect(reader.active).toBe(false);
  expect(engine.cancelled).toBe(1);
  expect(failures.at(-1)).toBe(true);
  reader.start(overview);
  engine.spoken[1]!.onerror!({} as SpeechSynthesisErrorEvent);
  expect(reader.active).toBe(false);
  expect(failures.at(-1)).toBe(true);
  reader.start(overview);
  engine.spoken[2]!.onend!({} as SpeechSynthesisEvent);
  expect(reader.active).toBe(false);
  expect(failures.at(-1)).toBe(false);
  expect(engine.cancelled).toBe(1);
});
