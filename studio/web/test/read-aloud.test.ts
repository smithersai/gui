import { expect, test } from "bun:test";
import { spokenStatus, StatusReader } from "../read-aloud.ts";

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
    .toBe("This task was stopped. A follow-up is on hold and needs your attention.");
  expect(spokenStatus({ ...task, phase: "private", queue: "held" })).toBe("Current status is unavailable.");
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
