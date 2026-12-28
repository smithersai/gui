/**
 * Voice ingress for one attached session. Pure, with no I/O, clock, provider SDK or secrets.
 *
 * Integration surface for the adapter
 * - Call `begin(at)` once, pass every observation to `step`, then perform the effects in order.
 * - `at` is whole milliseconds from one monotonic host clock. `startMs`, `endMs` and `offsetMs`
 *   are positions in the audio of one provider session.
 * - Each provider session has an epoch, assigned here by `open_session`. Tag events with the epoch
 *   that produced them, including events delivered after a reconnect.
 * - Capture the stamp at speech onset and send it with `onset`. There is no focus event, so moving
 *   focus cannot retarget speech.
 * - `source` is "direct" only when the talk key was held or the speaker is otherwise established.
 *   Use "open" for an open microphone, "side" for another speaker or our own playback.
 * - `interim.text` is the whole text so far. `final.revision` starts at 1 and rises per correction.
 * - Report `session_ended` only on proof that the provider session closed or never opened.
 * - Arm one timer for `nextDeadline`, send `tick` when it fires, then read `proposals` again.
 *   An early or stale tick changes nothing.
 * - A proposal is an editable draft. Send `taken` when the person's draft adopts one. Nothing here
 *   can submit a draft or approve anything.
 * - `stop_work.request` is a stable idempotency key for host cancellation.
 * - Log only `outcome` and `diagnostics`. State and proposals contain private text.
 *
 * Command recognition is a small closed set of English phrases. Everything else stays text, so
 * visible stop controls must always be available.
 */

export const LIMITS = {
  idChars: 128,
  fieldChars: 512,
  nameChars: 120,
  textChars: 8_192,
  totalChars: 1_048_576,
  commandChars: 200,
  utterances: 512,
  revisions: 8,
  delegations: 128,
  liveTasks: 64,
  epochs: 5,
  sessionMs: 14_400_000,
  idleMs: 30_000,
  endAckMs: 10_000,
  joinGapMs: 12_000,
  joinWaitMs: 5_000,
  controlFreshMs: 10_000,
  confusableEdits: 2,
} as const;

export type Source = "direct" | "open" | "side";
export type Stamp = {
  readonly task: string | null;
  readonly revision: number | null;
  readonly repository: string | null;
  readonly branch: string | null;
  readonly selection: string | null;
  readonly openQuestion: string | null;
  readonly context: string | null;
};
export type LiveTask = { readonly id: string; readonly name: string; readonly revision: number };

type Spot = { readonly epoch: number; readonly item: string };
export type SpeechEvent = { readonly at: number } & (
  | { readonly t: "capture"; readonly status: "granted" | "denied" | "lost" }
  | { readonly t: "connected" | "disconnected" | "session_ended"; readonly epoch: number }
  | { readonly t: "tasks"; readonly live: readonly LiveTask[] }
  | (Spot & { readonly t: "onset"; readonly startMs: number; readonly source: Source; readonly stamp: Stamp })
  | (Spot & { readonly t: "interim"; readonly seq: number; readonly text: string })
  | (Spot & {
      readonly t: "final";
      readonly revision: number;
      readonly startMs: number;
      readonly endMs: number;
      readonly text: string;
    })
  | { readonly t: "delegated"; readonly epoch: number; readonly id: string; readonly offsetMs: number }
  | { readonly t: "taken"; readonly id: string; readonly option: number }
  | { readonly t: "playback" | "end" | "tick" }
);

export type Intent =
  | { readonly kind: "text" | "unclear_stop" | "end_voice" }
  | { readonly kind: "stop_talking"; readonly rest: boolean }
  | { readonly kind: "stop_work"; readonly name: string | null };
export type AskReason = "unclear" | "unaddressed" | "late" | "corrected" | "no_single_match";
export type SpeechEffect =
  | { readonly do: "open_session" | "end_session"; readonly epoch: number }
  | { readonly do: "stop_capture" | "silence" }
  | { readonly do: "stop_work"; readonly task: string; readonly revision: number; readonly request: string }
  | {
      readonly do: "ask";
      readonly about: Intent["kind"];
      readonly reason: AskReason;
      readonly utterance: string;
      readonly tasks: readonly string[];
    };

export type Onset = { readonly startMs: number; readonly source: Source; readonly stamp: Stamp };
export type Final = {
  readonly revision: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly receivedAt: number;
  /** Delivered after its provider session was replaced or closed. */
  readonly late: boolean;
};
export type Utterance = Spot & {
  readonly heardAt: number;
  readonly onset: Onset | null;
  readonly interim: { readonly seq: number; readonly text: string } | null;
  readonly finals: readonly Final[];
  readonly silenced: boolean;
};
export type Part = Spot & {
  readonly revision: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly stamp: Stamp;
  readonly text: string;
};
export type Draft = {
  readonly text: string;
  readonly stamp: Stamp;
  readonly parts: readonly Part[];
  /** Nearby speech never received final text. */
  readonly incomplete: boolean;
};
export type Delegation = {
  readonly id: string;
  readonly epoch: number;
  readonly offsetMs: number;
  readonly receivedAt: number;
  readonly taken: Draft | null;
};
export type Proposal = {
  readonly id: string;
  readonly epoch: number;
  readonly status: "waiting" | "ready" | "ambiguous" | "unresolved" | "control" | "taken";
  readonly options: readonly Draft[];
  /** The speech behind a taken draft has since changed. The taken text itself never does. */
  readonly changed: boolean;
};

export type EndReason =
  | "person" | "idle" | "denied" | "device_lost" | "provider_ended" | "reconnect_limit" | "limit";
export type SpeechState = {
  readonly phase: "starting" | "live" | "reconnecting" | "ending" | "ended";
  readonly capture: "off" | "on" | "denied" | "lost";
  readonly epoch: number;
  /** Provider sessions that may still be accruing charges. */
  readonly unsettled: readonly number[];
  readonly live: readonly LiveTask[];
  readonly utterances: readonly Utterance[];
  readonly delegations: readonly Delegation[];
  readonly chars: number;
  readonly lastActive: number;
  readonly endingAt: number;
  readonly overdue: boolean;
  readonly reason: EndReason | null;
};
export type Outcome =
  | "applied" | "duplicate" | "stale" | "conflict" | "unknown_epoch" | "invalid" | "full" | "closed";
export type Step = {
  readonly state: SpeechState;
  readonly effects: readonly SpeechEffect[];
  readonly outcome: Outcome;
};

export function begin(at: number): SpeechState {
  return {
    phase: "starting", capture: "off", epoch: 0, unsettled: [], live: [], utterances: [],
    delegations: [], chars: 0, lastActive: at, endingAt: 0, overdue: false, reason: null,
  };
}

const TEXT: Intent = { kind: "text" };
const QUOTED = /["“”„«»‹›‘`(){}=<>\\]|(?:^|\s)'/;
const HUSH = "(?:stop (?:talking|speaking|explaining)|be quiet|shut up)";
const HUSH_ONLY = new RegExp(`^${HUSH}$`);
const HUSH_FIRST = new RegExp(`^${HUSH}(?:[,.;]| and )`);

/** Comparison form only. Stored and proposed text is never normalized. */
function plain(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\-_]+/g, " ").trim().replace(/[ .!,]+$/, "");
}

export function classify(text: string): Intent {
  const command = text.length <= LIMITS.commandChars && !QUOTED.test(text);
  const said = plain(text.slice(0, LIMITS.commandChars)).replace(/^(?:(?:please|ok|okay|hey|smithers),? )+/, "");
  const bare = said.replace(/(?:,? (?:please|now))+$/, "");
  if (command && HUSH_ONLY.test(bare)) return { kind: "stop_talking", rest: false };
  if (HUSH_FIRST.test(said)) return { kind: "stop_talking", rest: true };
  if (!command) return TEXT;
  if (/^(?:end|close) (?:the )?voice(?: session| mode)?$/.test(bare)) return { kind: "end_voice" };
  if (/^stop (?:the )?work(?:ing)?$/.test(bare)) return { kind: "stop_work", name: null };
  // The name keeps trailing words, since "release now" and "release" can be different tasks.
  const name = /^(?:stop (?:the )?work(?:ing)? on|(?:stop|cancel) (?:the )?task) (.+)$/.exec(said)?.[1];
  if (name) return { kind: "stop_work", name };
  const short = /^(?:stop|cancel|abort|halt)\b/.test(bare) && bare.split(" ").length <= 3;
  return short || /^(?:wait|pause|hold on)$/.test(bare) ? { kind: "unclear_stop" } : TEXT;
}

function confusable(a: string, b: string): boolean {
  const x = [...a];
  const y = [...b];
  if (Math.abs(x.length - y.length) > LIMITS.confusableEdits) return false;
  let row = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (const [i, c] of x.entries()) {
    const below = [i + 1];
    for (const [j, d] of y.entries()) {
      below.push(Math.min((row[j] ?? 0) + (c === d ? 0 : 1), (row[j + 1] ?? 0) + 1, (below[j] ?? 0) + 1));
    }
    row = below;
  }
  return (row[y.length] ?? 0) <= LIMITS.confusableEdits;
}

/** A name matches only when it is exact and no other live name is within a few edits of it. */
function matchTask(live: readonly LiveTask[], stamp: Stamp, name: string | null) {
  const near = name !== null
    ? live.filter((t) => confusable(plain(t.name), name))
    : live.filter((t) => stamp.task === null || t.id === stamp.task);
  const only = near.length === 1 ? near[0] : undefined;
  const task = only && (name === null || plain(only.name) === name) ? only : null;
  return { task, candidates: near.length > 0 ? near : live };
}

const hold = (state: SpeechState, outcome: Outcome, effects: readonly SpeechEffect[] = []): Step =>
  ({ state, effects, outcome });
const next = (state: SpeechState, effects: readonly SpeechEffect[] = []): Step =>
  ({ state, effects, outcome: "applied" });
const isOpen = (state: SpeechState) => state.phase !== "ending" && state.phase !== "ended";
const later = (state: SpeechState, at: number) => Math.max(state.lastActive, at);

function finish(state: SpeechState, at: number, reason: EndReason): Step {
  return next(
    {
      ...state,
      phase: state.unsettled.length === 0 ? "ended" : "ending",
      capture: state.capture === "on" ? "off" : state.capture,
      endingAt: at,
      reason,
    },
    [
      { do: "stop_capture" },
      { do: "silence" },
      ...state.unsettled.map((epoch): SpeechEffect => ({ do: "end_session", epoch })),
    ],
  );
}

const full = (state: SpeechState, at: number): Step =>
  isOpen(state) ? { ...finish(state, at, "limit"), outcome: "full" } : hold(state, "full");

const isFresh = (state: SpeechState, u: Utterance, at: number) =>
  state.phase === "live" && u.epoch === state.epoch && at - u.heardAt <= LIMITS.controlFreshMs;

/** `was` is the intent before a correction. A correction can raise a question but never act. */
function react(state: SpeechState, u: Utterance, at: number, was: Intent | null): readonly SpeechEffect[] | "end" {
  const final = u.finals.at(-1);
  if (!u.onset || !final || u.onset.source === "side") return [];
  const intent = classify(final.text);
  const request = `${u.epoch}/${u.item}`;
  const ask = (reason: AskReason, tasks: readonly LiveTask[]): SpeechEffect =>
    ({ do: "ask", about: intent.kind, reason, utterance: request, tasks: tasks.map((t) => t.id) });
  if (was) {
    const matters = [was, intent].some((i) => i.kind !== "text" && i.kind !== "stop_talking");
    return matters && JSON.stringify(was) !== JSON.stringify(intent) ? [ask("corrected", state.live)] : [];
  }
  const fresh = final.revision === 1 && isFresh(state, u, at);
  const allowed = fresh && u.onset.source === "direct";
  const hush: readonly SpeechEffect[] = fresh && !u.silenced ? [{ do: "silence" }] : [];
  const refusal: AskReason = fresh ? "unaddressed" : "late";
  switch (intent.kind) {
    case "text": return [];
    case "stop_talking": return hush;
    case "unclear_stop": return [...hush, ask("unclear", state.live)];
    case "end_voice":
      if (!isOpen(state)) return [];
      return allowed ? "end" : [ask(refusal, [])];
    case "stop_work": {
      const { task, candidates } = matchTask(state.live, u.onset.stamp, intent.name);
      if (!allowed) return [ask(refusal, candidates)];
      if (!task) return [ask("no_single_match", candidates)];
      return [{ do: "stop_work", task: task.id, revision: task.revision, request }];
    }
  }
}

function place(state: SpeechState, u: Utterance, at: number): SpeechState {
  const same = (o: Utterance) => o.epoch === u.epoch && o.item === u.item;
  const active = u.epoch === state.epoch && u.onset?.source !== "side";
  return {
    ...state,
    lastActive: active ? later(state, at) : state.lastActive,
    utterances: state.utterances.some(same)
      ? state.utterances.map((o) => (same(o) ? u : o))
      : [...state.utterances, u],
  };
}

function settle(state: SpeechState, u: Utterance, at: number, was: Intent | null): Step {
  const effects = react(state, u, at, was);
  if (effects === "end") return finish(place(state, u, at), at, "person");
  const silenced = u.silenced || effects.some((e) => e.do === "silence");
  return next(place(state, { ...u, silenced }, at), effects);
}

function hear(state: SpeechState, e: Extract<SpeechEvent, { t: "onset" | "interim" | "final" }>): Step {
  if (e.epoch > state.epoch) return hold(state, "unknown_epoch");
  if (!isOpen(state) && e.t !== "final") return hold(state, "closed");
  const found = state.utterances.find((o) => o.epoch === e.epoch && o.item === e.item);
  if (!found && state.utterances.length >= LIMITS.utterances) return full(state, e.at);
  const u: Utterance = found ??
    { epoch: e.epoch, item: e.item, heardAt: e.at, onset: null, interim: null, finals: [], silenced: false };

  if (e.t === "onset") {
    const { task, revision, repository, branch, selection, openQuestion, context } = e.stamp;
    const stamp = { task, revision, repository, branch, selection, openQuestion, context };
    const onset: Onset = { startMs: e.startMs, source: e.source, stamp };
    if (u.onset) return hold(state, JSON.stringify(u.onset) === JSON.stringify(onset) ? "duplicate" : "conflict");
    return settle(state, { ...u, onset }, e.at, u.finals.length > 1 ? TEXT : null);
  }

  if (e.t === "interim") {
    if (u.finals.length > 0 || (u.interim && e.seq <= u.interim.seq)) return hold(state, "stale");
    const addressed = u.onset !== null && u.onset.source !== "side" && isFresh(state, u, e.at);
    const kind = classify(e.text).kind;
    // Pausing playback is harmless, so interim text may do that and nothing else.
    const quiet = addressed && !u.silenced && (kind === "stop_talking" || kind === "unclear_stop");
    const heard = { ...u, interim: { seq: e.seq, text: e.text }, silenced: u.silenced || quiet };
    return next(place(state, heard, e.at), quiet ? [{ do: "silence" }] : []);
  }

  const same = u.finals.find((f) => f.revision === e.revision);
  if (same) {
    const equal = same.text === e.text && same.startMs === e.startMs && same.endMs === e.endMs;
    return hold(state, equal ? "duplicate" : "conflict");
  }
  if (u.finals.length >= LIMITS.revisions) return hold(state, "full");
  if (state.chars + e.text.length > LIMITS.totalChars) return full(state, e.at);
  const before = u.finals.at(-1);
  const final: Final = {
    revision: e.revision, startMs: e.startMs, endMs: e.endMs, text: e.text,
    receivedAt: e.at, late: !isOpen(state) || e.epoch !== state.epoch,
  };
  const finals = [...u.finals, final].sort((a, b) => a.revision - b.revision);
  const heard: Utterance = { ...u, interim: null, finals };
  const counted = { ...state, chars: state.chars + e.text.length };
  if (before && before.revision > e.revision) return next(place(counted, heard, e.at));
  return settle(counted, heard, e.at, before ? classify(before.text) : null);
}

const startOf = (u: Utterance) => u.onset?.startMs ?? u.finals[0]?.startMs ?? -1;
const targetOf = (s: Stamp) => JSON.stringify([s.task, s.revision, s.repository, s.branch, s.openQuestion]);

/**
 * A delegation covers speech that began after the previous delegation and no later than its own
 * offset, walking back while pauses stay within `joinGapMs`. This depends only on what has been
 * received, never on arrival order.
 */
function join(state: SpeechState, d: Delegation) {
  const peers = state.delegations.filter((p) => p.epoch === d.epoch && p.id !== d.id);
  const floor = Math.max(-1, ...peers.map((p) => p.offsetMs).filter((ms) => ms < d.offsetMs));
  const newestFirst = state.utterances
    .filter((u) => u.epoch === d.epoch && u.onset?.source !== "side")
    .filter((u) => startOf(u) > floor && startOf(u) <= d.offsetMs)
    .sort((a, b) => startOf(b) - startOf(a) || (a.item < b.item ? 1 : -1));
  const parts: Part[] = [];
  let missing = false;
  let control = false;
  let following = d.offsetMs;
  for (const u of newestFirst) {
    const startMs = startOf(u);
    const final = u.finals.at(-1);
    if (following - (final?.endMs ?? startMs) > LIMITS.joinGapMs) break;
    following = startMs;
    if (!final || !u.onset) {
      missing = true;
      continue;
    }
    const { revision, endMs, text } = final;
    const intent = classify(text);
    if (intent.kind === "stop_work" || intent.kind === "end_voice" || (intent.kind === "stop_talking" && !intent.rest)) {
      control = true;
    } else if (text.trim() !== "") {
      parts.unshift({ epoch: u.epoch, item: u.item, revision, startMs, endMs, stamp: u.onset.stamp, text });
    }
  }
  const groups = new Map<string, Part[]>();
  for (const part of parts) {
    const key = targetOf(part.stamp);
    groups.set(key, [...(groups.get(key) ?? []), part]);
  }
  const options = [...groups.values()].flatMap((group): Draft[] => {
    const first = group[0];
    if (!first) return [];
    return [{ text: group.map((p) => p.text).join("\n"), stamp: first.stamp, parts: group, incomplete: missing }];
  });
  return { options, missing, control, tied: peers.some((p) => p.offsetMs === d.offsetMs) };
}

function propose(state: SpeechState, d: Delegation, now: number): Proposal {
  const { options, missing, control, tied } = join(state, d);
  const base = { id: d.id, epoch: d.epoch };
  if (d.taken) {
    const held = JSON.stringify(d.taken);
    const changed = !options.some((o) => JSON.stringify(o) === held);
    return { ...base, status: "taken", options: [d.taken], changed };
  }
  const expired = now >= d.receivedAt + LIMITS.joinWaitMs;
  let status: Proposal["status"] = expired ? "unresolved" : "waiting";
  if (!missing || expired) {
    if (options.length > 1 || (tied && options.length > 0)) status = "ambiguous";
    else if (options.length === 1) status = "ready";
    else if (control) status = "control";
  }
  return { ...base, status, options: status === "waiting" ? [] : options, changed: false };
}

/** Drafts in spoken order. Ambiguous proposals list one option per distinct target. */
export function proposals(state: SpeechState, now: number): readonly Proposal[] {
  return [...state.delegations]
    .sort((a, b) => a.epoch - b.epoch || a.offsetMs - b.offsetMs || (a.id < b.id ? -1 : 1))
    .map((d) => propose(state, d, now));
}

export function charges(state: SpeechState): "none" | "running" | "unknown" | "ended" {
  if (state.unsettled.length === 0) return state.epoch === 0 ? "none" : "ended";
  return state.phase === "live" && state.unsettled.length === 1 ? "running" : "unknown";
}

export function nextDeadline(state: SpeechState, now: number): number | null {
  const due = state.delegations
    .filter((d) => !d.taken)
    .map((d) => d.receivedAt + LIMITS.joinWaitMs)
    .filter((ms) => ms > now);
  if (isOpen(state)) due.push(state.lastActive + LIMITS.idleMs);
  if (state.phase === "ending" && !state.overdue) due.push(state.endingAt + LIMITS.endAckMs);
  return due.length > 0 ? Math.min(...due) : null;
}

/** Counts and codes only, safe for routine logs. */
export function diagnostics(state: SpeechState) {
  const { phase, capture, epoch, chars, overdue, reason } = state;
  return {
    phase, capture, epoch, chars, overdue, reason, charges: charges(state),
    utterances: state.utterances.length, delegations: state.delegations.length,
  };
}

const count = (n: number, max: number = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const validId = (id: string) => id.length <= LIMITS.idChars && /^[\x21-\x7e]+$/.test(id);
const validEpoch = (epoch: number) => count(epoch, LIMITS.epochs) && epoch > 0;

function validStamp(s: Stamp): boolean {
  const fields = [s.task, s.repository, s.branch, s.selection, s.openQuestion, s.context];
  return (s.revision === null || count(s.revision)) &&
    fields.every((f) => f === null || f.length <= LIMITS.fieldChars);
}

function valid(e: SpeechEvent): boolean {
  if (!count(e.at)) return false;
  switch (e.t) {
    case "connected":
    case "disconnected":
    case "session_ended":
      return validEpoch(e.epoch);
    case "tasks":
      return e.live.length <= LIMITS.liveTasks && new Set(e.live.map((t) => t.id)).size === e.live.length &&
        e.live.every((t) => validId(t.id) && count(t.revision) &&
          t.name.length <= LIMITS.nameChars && plain(t.name) !== "");
    case "onset":
      return validEpoch(e.epoch) && validId(e.item) && count(e.startMs, LIMITS.sessionMs) && validStamp(e.stamp);
    case "interim":
      return validEpoch(e.epoch) && validId(e.item) && count(e.seq) && e.text.length <= LIMITS.textChars;
    case "final":
      return validEpoch(e.epoch) && validId(e.item) && count(e.revision) && e.revision > 0 &&
        count(e.startMs, e.endMs) && count(e.endMs, LIMITS.sessionMs) && e.text.length <= LIMITS.textChars;
    case "delegated":
      return validEpoch(e.epoch) && validId(e.id) && count(e.offsetMs, LIMITS.sessionMs);
    default:
      return true;
  }
}

/** Every refusal returns the same state object with a code explaining why. */
export function step(state: SpeechState, e: SpeechEvent): Step {
  if (!valid(e)) return hold(state, "invalid");
  const open = isOpen(state);
  switch (e.t) {
    case "onset":
    case "interim":
    case "final":
      return hear(state, e);
    case "capture":
      if (!open) return hold(state, "closed", e.status === "granted" ? [{ do: "stop_capture" }] : []);
      if (e.status === "denied") return finish({ ...state, capture: "denied" }, e.at, "denied");
      if (e.status === "lost") return finish({ ...state, capture: "lost" }, e.at, "device_lost");
      if (state.capture === "on") return hold(state, "duplicate");
      return next(
        { ...state, capture: "on", epoch: 1, unsettled: [1], lastActive: later(state, e.at) },
        [{ do: "open_session", epoch: 1 }],
      );
    case "connected":
      if (e.epoch > state.epoch) return hold(state, "unknown_epoch");
      if (open && e.epoch === state.epoch) {
        if (state.phase === "live") return hold(state, "duplicate");
        return next({ ...state, phase: "live", lastActive: later(state, e.at) });
      }
      // A session that opens after we gave up on it still costs money, so close it again.
      return hold(state, "stale", state.unsettled.includes(e.epoch) ? [{ do: "end_session", epoch: e.epoch }] : []);
    case "disconnected": {
      if (e.epoch > state.epoch) return hold(state, "unknown_epoch");
      if (!open || e.epoch !== state.epoch) return hold(state, "stale");
      if (state.epoch >= LIMITS.epochs) return finish(state, e.at, "reconnect_limit");
      const epoch = state.epoch + 1;
      return next(
        { ...state, phase: "reconnecting", epoch, unsettled: [...state.unsettled, epoch] },
        [{ do: "end_session", epoch: e.epoch }, { do: "open_session", epoch }],
      );
    }
    case "session_ended": {
      if (e.epoch > state.epoch) return hold(state, "unknown_epoch");
      if (!state.unsettled.includes(e.epoch)) return hold(state, "duplicate");
      const settled = { ...state, unsettled: state.unsettled.filter((n) => n !== e.epoch) };
      if (open) return e.epoch === state.epoch ? finish(settled, e.at, "provider_ended") : next(settled);
      return next(settled.unsettled.length === 0 ? { ...settled, phase: "ended" } : settled);
    }
    case "tasks":
      return next({ ...state, live: e.live.map(({ id, name, revision }) => ({ id, name, revision })) });
    case "delegated": {
      if (e.epoch > state.epoch) return hold(state, "unknown_epoch");
      const seen = state.delegations.find((d) => d.id === e.id);
      // The first binding wins, because a reconnect may replay an ID at a new offset.
      if (seen) return hold(state, seen.epoch === e.epoch && seen.offsetMs !== e.offsetMs ? "conflict" : "duplicate");
      if (state.delegations.length >= LIMITS.delegations) return full(state, e.at);
      const added = { id: e.id, epoch: e.epoch, offsetMs: e.offsetMs, receivedAt: e.at, taken: null };
      return next({ ...state, delegations: [...state.delegations, added] });
    }
    case "taken": {
      const wanted = state.delegations.find((d) => d.id === e.id);
      if (wanted?.taken) return hold(state, "duplicate");
      const taken = wanted && propose(state, wanted, e.at).options[e.option];
      if (!taken) return hold(state, "stale");
      return next({ ...state, delegations: state.delegations.map((d) => (d === wanted ? { ...d, taken } : d)) });
    }
    case "playback":
      return state.phase === "live" ? next({ ...state, lastActive: later(state, e.at) }) : hold(state, "stale");
    case "end":
      if (open) return finish(state, e.at, "person");
      return hold(state, "stale", state.unsettled.map((epoch): SpeechEffect => ({ do: "end_session", epoch })));
    case "tick":
      if (open && e.at - state.lastActive >= LIMITS.idleMs) return finish(state, e.at, "idle");
      if (state.phase === "ending" && !state.overdue && e.at - state.endingAt >= LIMITS.endAckMs) {
        return next({ ...state, overdue: true });
      }
      return hold(state, "stale");
  }
}
