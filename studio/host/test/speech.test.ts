import { expect, test } from "bun:test";
import {
  LIMITS, begin, charges, classify, diagnostics, nextDeadline, proposals, step,
  type AskReason, type Intent, type LiveTask, type Outcome, type Source, type SpeechEffect, type SpeechEvent,
  type SpeechState, type Stamp,
} from "../src/speech.ts";

const TASKS: readonly LiveTask[] = [
  { id: "t1", name: "Tenant slugs", revision: 1 },
  { id: "t2", name: "Billing export", revision: 4 },
];
const stamp = (over: Partial<Stamp> = {}): Stamp => ({
  task: "t1", revision: 1, repository: "r1", branch: "main", selection: "s1", openQuestion: null, context: "c1", ...over,
});
const onset = (item: string, startMs: number, over: Partial<Stamp> = {}, source: Source = "direct", epoch = 1): SpeechEvent =>
  ({ t: "onset", at: 0, epoch, item, startMs, source, stamp: stamp(over) });
const final = (item: string, startMs: number, endMs: number, text: string, revision = 1, epoch = 1): SpeechEvent =>
  ({ t: "final", at: 1_000, epoch, item, revision, startMs, endMs, text });
const interim = (item: string, seq: number, text: string, at = 500): SpeechEvent =>
  ({ t: "interim", at, epoch: 1, item, seq, text });
const delegated = (id: string, offsetMs: number, epoch = 1): SpeechEvent => ({ t: "delegated", at: 0, epoch, id, offsetMs });
const link = (t: "connected" | "disconnected" | "session_ended", epoch: number, at = 0): SpeechEvent => ({ t, epoch, at });
const granted: SpeechEvent = { t: "capture", at: 0, status: "granted" };

function run(start: SpeechState, ...events: readonly SpeechEvent[]) {
  let state = start;
  const effects: SpeechEffect[] = [];
  const outcomes: Outcome[] = [];
  for (const event of events) {
    const result = step(state, event);
    state = result.state;
    effects.push(...result.effects);
    outcomes.push(result.outcome);
  }
  return { state, effects, outcomes };
}
const live = (tasks: readonly LiveTask[] = TASKS) =>
  run(begin(0), granted, link("connected", 1), { t: "tasks", at: 0, live: tasks }).state;
const say = (text: string, source: Source = "direct", over: Partial<Stamp> = {}, tasks = TASKS) =>
  run(live(tasks), onset("u", 0, over, source), final("u", 0, 900, text));
type Ask = Extract<SpeechEffect, { readonly do: "ask" }>;
const ask = (about: Ask["about"], reason: AskReason, tasks: readonly string[], utterance = "1/u"): Ask =>
  ({ do: "ask", about, reason, utterance, tasks });
const CLOSE = [{ do: "stop_capture" }, { do: "silence" }, { do: "end_session", epoch: 1 }];

test("classifies only the closed command set", () => {
  const cases: readonly (readonly [Intent, readonly string[]])[] = [
    [{ kind: "stop_talking", rest: false }, ["Stop talking.", "Okay, stop talking now", "stop explaining, please"]],
    [{ kind: "stop_talking", rest: true }, [
      "Stop explaining, leave the build running, and narrow slugs", "Stop explaining, then rename `stop work`"]],
    [{ kind: "end_voice" }, ["End voice", "please close the voice session"]],
    [{ kind: "stop_work", name: null }, ["Stop work!", "stop the work now"]],
    [{ kind: "stop_work", name: "tenant slugs" }, ["Stop working on Tenant-Slugs!", "cancel task tenant slugs"]],
    [{ kind: "stop_work", name: "release now" }, ["stop work on release now"]],
    [{ kind: "unclear_stop" }, [
      "Stop", "Please stop", "stop it", "stop the build", "stop all work", "stop work?", "Stop bitte",
      "stop por favor", "stop vork", "wait", "hold on"]],
    [{ kind: "text" }, [
      "Don't stop", "do not stop work", "Don’t end voice", "never stop talking", "\"stop work\"", "`stop`",
      "‘end voice’", "'stop work'", "stop();", "the log says stop work", "stop talking about tenants in the README",
      "yes, approve and push", "para", "arrête le travail", "停止", "", "unstoppable", `stop${" ".repeat(300)}work`]],
  ];
  for (const [intent, phrases] of cases) {
    for (const phrase of phrases) expect([phrase, classify(phrase)]).toEqual([phrase, intent]);
  }
});

function* permutations<T>(items: readonly T[]): Generator<readonly T[]> {
  if (items.length === 0) yield [];
  for (const [i, item] of items.entries()) {
    for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [item, ...rest];
  }
}

test("all 5040 arrival orders give the same drafts and no effects", () => {
  const events = [
    onset("a", 0), final("a", 0, 900, "Make slugs unique"), final("a", 0, 900, "Make  project slugs unique ", 2),
    delegated("d1", 1_000), onset("b", 2_000, { task: "t2" }), final("b", 2_000, 2_900, "Show the schema"),
    delegated("d2", 3_000),
  ];
  const ready = (id: string, item: string, revision: number, startMs: number, seen: Stamp, text: string) => ({
    id, epoch: 1, status: "ready", changed: false,
    options: [{
      text, stamp: seen, incomplete: false,
      parts: [{ epoch: 1, item, revision, startMs, endMs: startMs + 900, stamp: seen, text }],
    }],
  });
  const expected = JSON.stringify([
    ready("d1", "a", 2, 0, stamp(), "Make  project slugs unique "),
    ready("d2", "b", 1, 2_000, stamp({ task: "t2" }), "Show the schema"),
  ].map((p) => sorted(p)));
  let orders = 0;
  for (const order of permutations(events)) {
    const { state, effects } = run(live(), ...order);
    expect(effects).toEqual([]);
    expect(JSON.stringify(proposals(state, 100).map((p) => sorted(p)))).toBe(expected);
    orders += 1;
  }
  expect(orders).toBe(5_040);
});

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]));
}

test("the onset stamp survives focus changes, caller mutation and later speech", () => {
  const seen = { ...stamp() } as { -readonly [K in keyof Stamp]: Stamp[K] };
  const first = run(live(), { t: "onset", at: 0, epoch: 1, item: "a", startMs: 0, source: "direct", stamp: seen });
  seen.task = "t2";
  const after = run(first.state, onset("a", 0, { task: "t2" }), onset("a", 0), onset("b", 2_000, { task: "t2" }));
  expect(after.outcomes).toEqual(["conflict", "duplicate", "applied"]);
  expect(after.state.utterances.map((u) => u.onset?.stamp.task)).toEqual(["t1", "t2"]);
});

test("a delegation waits, reports missing text, then accepts late text", () => {
  const { state } = run(live(), delegated("d", 1_000));
  expect(nextDeadline(state, 0)).toBe(LIMITS.joinWaitMs);
  expect(proposals(state, 4_999)[0]?.status).toBe("waiting");
  expect(proposals(state, 5_000)[0]?.status).toBe("unresolved");
  const late = run(state, onset("a", 0), final("a", 0, 900, "Late words")).state;
  expect(proposals(late, 9_000)[0]).toMatchObject({ status: "ready", options: [{ text: "Late words" }] });
  const partial = run(late, onset("b", 950)).state;
  expect(proposals(partial, 0)[0]).toMatchObject({ status: "waiting", options: [] });
  expect(proposals(partial, 9_000)[0]).toMatchObject({ status: "ready", options: [{ text: "Late words", incomplete: true }] });
});

test("pauses up to 12 seconds stay in one request", () => {
  const texts = (pause: number) => {
    const start = 1_000 + pause;
    const { state } = run(live(), onset("a", 0), final("a", 0, 1_000, "First"),
      onset("b", start), final("b", start, start + 500, "second"), delegated("d", start + 600));
    return proposals(state, 0).map((p) => p.options.map((o) => o.text));
  };
  for (let pause = 3_000; pause <= 12_000; pause += 500) expect(texts(pause)).toEqual([["First\nsecond"]]);
  expect(texts(12_001)).toEqual([["second"]]);
});

test("different targets or a shared offset need a choice", () => {
  const speech = [onset("a", 0), final("a", 0, 400, "Fix this"), onset("b", 500, { task: "t2" }), final("b", 500, 900, "and that")];
  const { state } = run(live(), ...speech, delegated("d", 1_000));
  expect(proposals(state, 0)[0]).toMatchObject({
    status: "ambiguous", options: [{ text: "Fix this", stamp: { task: "t1" } }, { text: "and that", stamp: { task: "t2" } }],
  });
  const tied = run(live(), ...speech.slice(0, 2), delegated("d", 1_000), delegated("e", 1_000)).state;
  expect(proposals(tied, 0).map((p) => p.status)).toEqual(["ambiguous", "ambiguous"]);
});

test("a taken draft is frozen and a later correction is only flagged", () => {
  const { state, outcomes } = run(live(), onset("a", 0), final("a", 0, 900, "Rename slug"), delegated("d", 1_000),
    { t: "taken", at: 1, id: "d", option: 0 }, { t: "taken", at: 2, id: "d", option: 0 },
    final("a", 0, 900, "changed", 1), final("a", 0, 900, "Rename slugs", 2));
  expect(outcomes.slice(3)).toEqual(["applied", "duplicate", "conflict", "applied"]);
  expect(proposals(state, 9_000)[0]).toMatchObject({ status: "taken", changed: true, options: [{ text: "Rename slug" }] });
  expect(state.utterances[0]?.finals.map((f) => f.text)).toEqual(["Rename slug", "Rename slugs"]);
});

test("stop talking, stop work and end voice stay distinct", () => {
  expect(say("Stop talking").effects).toEqual([{ do: "silence" }]);
  expect(say("Stop work").effects).toEqual([{ do: "stop_work", task: "t1", revision: 1, request: "1/u" }]);
  expect(say("Stop work on billing export").effects).toEqual([{ do: "stop_work", task: "t2", revision: 4, request: "1/u" }]);
  expect(say("Stop work", "direct", { task: "gone" }).effects).toEqual([ask("stop_work", "no_single_match", ["t1", "t2"])]);
  expect(say("Stop work", "direct", { task: null }).effects).toEqual([ask("stop_work", "no_single_match", ["t1", "t2"])]);
  expect(say("Stop").effects).toEqual([{ do: "silence" }, ask("unclear_stop", "unclear", ["t1", "t2"])]);
  const ended = say("End voice");
  expect(ended.effects).toEqual(CLOSE as SpeechEffect[]);
  expect([ended.state.phase, ended.state.reason, charges(ended.state)]).toEqual(["ending", "person", "unknown"]);
});

test("interim text can silence once and nothing more", () => {
  const { effects } = run(live(), onset("u", 0), interim("u", 2, "stop talking"), interim("u", 1, "stop work"),
    interim("u", 3, "stop talking"), final("u", 0, 900, "stop talking"));
  expect(effects).toEqual([{ do: "silence" }]);
  expect(run(live(), onset("u", 0), interim("u", 1, "stop work"), interim("u", 2, "end voice")).effects).toEqual([]);
});

test("a multi-action interruption silences, keeps work and keeps every word", () => {
  const text = "Stop explaining, leave the build running, and narrow slugs to each tenant.";
  const { state, effects } = say(text);
  expect(effects).toEqual([{ do: "silence" }]);
  expect(proposals(run(state, delegated("d", 1_000)).state, 0)[0]?.options[0]?.text).toBe(text);
});

test("speech never approves, and commands are not drafted", () => {
  const { state, effects } = say("yes, approve and push it", "direct", { openQuestion: "q1" });
  expect(effects).toEqual([]);
  expect(proposals(run(state, delegated("d", 1_000)).state, 0)[0]).toMatchObject({
    status: "ready", options: [{ text: "yes, approve and push it", stamp: { openQuestion: "q1" } }],
  });
  expect(proposals(run(say("Stop work").state, delegated("d", 1_000)).state, 0)[0]?.status).toBe("control");
});

test("open microphones ask and side speech does nothing", () => {
  expect(say("Stop work", "open").effects).toEqual([ask("stop_work", "unaddressed", ["t1"])]);
  expect(say("End voice", "open").effects).toEqual([ask("end_voice", "unaddressed", [])]);
  for (const text of ["Stop", "Stop talking", "Stop work", "End voice", "stop work on billing export", "Approve it"]) {
    const { state, effects } = say(text, "side");
    expect(effects).toEqual([]);
    expect(state.lastActive).toBe(0);
    expect(proposals(run(state, delegated("d", 1_000)).state, 5_000)[0]).toMatchObject({ status: "unresolved", options: [] });
  }
});

const NAMES = [
  "tenant slugs", "billing export", "schema diagram", "login redirect", "payment retries", "search indexing",
  "audit timeline", "invoice rounding", "café menus", "naïve parser", "данные импорт", "検索インデックスの修正",
];

test("648 confusable-name stops always ask", () => {
  let cases = 0;
  for (const name of NAMES) {
    for (let i = 0; i < 9; i += 1) {
      const [head, char, tail] = [name.slice(0, i), name.charAt(i), name.slice(i + 1)];
      for (const variant of [head + tail, `${head}é${tail}`, head + char + char + tail]) {
        const pair = [{ id: "A", name, revision: 1 }, { id: "B", name: variant, revision: 1 }];
        for (const spoken of [name, variant]) {
          expect(say(`stop work on ${spoken}`, "direct", { task: "A" }, pair).effects)
            .toEqual([ask("stop_work", "no_single_match", ["A", "B"])] as SpeechEffect[]);
          cases += 1;
        }
      }
    }
  }
  expect(cases).toBe(648);
});

test("distinct names in several scripts stop exactly their own task", () => {
  const tasks = NAMES.map((name, i) => ({ id: `n${i}`, name, revision: i }));
  for (const [i, name] of NAMES.entries()) {
    expect(say(`Stop work on ${name}.`, "direct", {}, tasks).effects)
      .toEqual([{ do: "stop_work", task: `n${i}`, revision: i, request: "1/u" }]);
  }
});

test("late or corrected commands ask instead of acting", () => {
  const heard = run(live(), onset("u", 0)).state;
  const at = (ms: number) => step(heard, { ...final("u", 0, 900, "Stop work"), at: ms }).effects;
  expect(at(10_000)).toEqual([{ do: "stop_work", task: "t1", revision: 1, request: "1/u" }]);
  expect(at(10_001)).toEqual([ask("stop_work", "late", ["t1"])] as SpeechEffect[]);
  const fixed = step(say("Stop work").state, final("u", 0, 900, "Don't stop work", 2));
  expect(fixed.effects).toEqual([ask("text", "corrected", ["t1", "t2"])] as SpeechEffect[]);
  const swapped = run(heard, final("u", 0, 900, "Stop work", 2), final("u", 0, 900, "Stop work", 1));
  expect(swapped.effects).toEqual([ask("stop_work", "late", ["t1"])] as SpeechEffect[]);
});

test("reconnect replays change nothing and old speech cannot act", () => {
  const old = [onset("a", 0), final("a", 0, 900, "Make slugs unique"), delegated("d", 1_000)];
  const dropped = run(run(live(), ...old).state, link("disconnected", 1));
  expect(dropped.effects).toEqual([{ do: "end_session", epoch: 1 }, { do: "open_session", epoch: 2 }]);
  const again = run(dropped.state, link("connected", 2)).state;
  expect(charges(again)).toBe("unknown");
  const settled = run(again, link("session_ended", 1)).state;
  expect(charges(settled)).toBe("running");
  const replay = run(settled, ...old, delegated("d", 50, 2));
  expect(replay.outcomes).toEqual(["duplicate", "duplicate", "duplicate", "duplicate"]);
  expect(replay.state).toBe(settled);
  const stop = run(settled, onset("z", 2_000), final("z", 2_000, 2_900, "Stop work"));
  expect(stop.effects).toEqual([ask("stop_work", "late", ["t1"], "1/z")] as SpeechEffect[]);
  expect(stop.state.utterances.at(-1)?.finals[0]?.late).toBe(true);
  expect(step(settled, delegated("x", 0, 3)).outcome).toBe("unknown_epoch");
});

test("reconnecting is bounded and every session must be settled", () => {
  let state = live();
  for (let epoch = 1; epoch <= LIMITS.epochs; epoch += 1) state = step(state, link("disconnected", epoch)).state;
  expect([state.phase, state.reason, state.unsettled]).toEqual(["ending", "reconnect_limit", [1, 2, 3, 4, 5]]);
  for (let epoch = 1; epoch <= LIMITS.epochs; epoch += 1) {
    expect(charges(state)).toBe("unknown");
    state = step(state, link("session_ended", epoch)).state;
  }
  expect([state.phase, charges(state)]).toEqual(["ended", "ended"]);
});

test("denied, lost and late capture end cleanly", () => {
  const denied = run(begin(0), { t: "capture", at: 1, status: "denied" }).state;
  expect([denied.phase, denied.capture, denied.reason, charges(denied)]).toEqual(["ended", "denied", "denied", "none"]);
  expect(step(denied, granted)).toEqual({ state: denied, effects: [{ do: "stop_capture" }], outcome: "closed" });
  const lost = run(live(), { t: "capture", at: 1, status: "lost" });
  expect(lost.effects).toEqual(CLOSE as SpeechEffect[]);
  expect([lost.state.phase, lost.state.capture, charges(lost.state)]).toEqual(["ending", "lost", "unknown"]);
  const early = run(begin(0), granted, { t: "end", at: 1 }).state;
  expect(step(early, link("connected", 1))).toEqual({ state: early, effects: [{ do: "end_session", epoch: 1 }], outcome: "stale" });
});

test("idle ends at 30 seconds and charges stay unknown until acknowledged", () => {
  const start = live();
  expect(nextDeadline(start, 0)).toBe(30_000);
  expect(step(start, { t: "tick", at: 29_999 })).toEqual({ state: start, effects: [], outcome: "stale" });
  const spoke = run(start, onset("u", 0), interim("u", 1, "Make", 10_000)).state;
  expect(step(spoke, { t: "tick", at: 30_000 }).outcome).toBe("stale");
  const idle = step(spoke, { t: "tick", at: 40_000 });
  expect(idle.effects).toEqual(CLOSE as SpeechEffect[]);
  expect([idle.state.reason, nextDeadline(idle.state, 40_000)]).toEqual(["idle", 50_000]);
  const overdue = step(idle.state, { t: "tick", at: 50_000 }).state;
  expect([overdue.overdue, overdue.phase, charges(overdue)]).toEqual([true, "ending", "unknown"]);
  expect(step(overdue, { t: "end", at: 50_001 }).effects).toEqual([{ do: "end_session", epoch: 1 }]);
  const done = run(overdue, final("u", 0, 900, "Make it"), link("session_ended", 1)).state;
  expect([done.phase, charges(done), done.utterances[0]?.finals[0]?.text]).toEqual(["ended", "ended", "Make it"]);
  expect(nextDeadline(done, 60_000)).toBeNull();
});

test("out-of-bounds input is refused without changing state", () => {
  const state = live();
  const bad: readonly SpeechEvent[] = [
    { t: "tick", at: Number.NaN }, { t: "tick", at: -1 }, onset("", 0), onset("x".repeat(129), 0), onset("a b", 0),
    onset("a", LIMITS.sessionMs + 1), onset("a", 0, { branch: "x".repeat(513) }), final("a", 5, 4, "x"),
    final("a", 0, 1, "x", 0), final("a", 0, 1, "x".repeat(LIMITS.textChars + 1)), delegated("d", 1.5), link("connected", 0),
    { t: "tasks", at: 0, live: [{ id: "a", name: "x", revision: 1 }, { id: "a", name: "y", revision: 1 }] },
  ];
  for (const event of bad) {
    const result = step(state, event);
    expect([result.outcome, result.effects]).toEqual(["invalid", []]);
    expect(result.state).toBe(state);
  }
});

test("reaching the utterance limit ends the session visibly", () => {
  let state = live();
  for (let i = 0; i < LIMITS.utterances; i += 1) state = step(state, onset(`u${i}`, i)).state;
  expect(state.phase).toBe("live");
  const over = step(state, onset("extra", 9_999));
  expect([over.outcome, over.state.phase, over.state.reason, over.state.utterances.length])
    .toEqual(["full", "ending", "limit", LIMITS.utterances]);
});

test("diagnostics carry no text, names or identifiers", () => {
  const canary = "CANARY";
  const { state } = run(live([{ id: canary, name: canary, revision: 1 }]), onset(canary, 0, { task: canary, selection: canary }),
    final(canary, 0, 900, canary), delegated(canary, 1_000));
  expect(proposals(state, 0)[0]?.options[0]?.text).toBe(canary);
  expect(JSON.stringify(diagnostics(state))).not.toContain(canary);
  expect(diagnostics(state)).toMatchObject({ phase: "live", charges: "running", utterances: 1, delegations: 1 });
});
