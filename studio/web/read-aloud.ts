import type { TaskRow } from "../host/src/domain.ts";

// Status output is separate from microphone permission and dictation. Only
// phrases from this vocabulary and validated counts may reach the browser.
type Status =
  | { kind: "unpaired" | "connecting" | "offline" | "missing" | "pending" }
  | { kind: "overview"; total: number; attention: number; running: number }
  | { kind: "recap"; counts: { files: number; added: number; removed: number } | null }
  | { kind: "task"; phase: string; blocked: string | null; queue?: "queued" | "held"; passedMarkersOnly?: boolean };

export function taskStatus(task: Pick<TaskRow, "phase" | "blocked" | "candidate" | "proofs" | "evidence" | "queued">): Status {
  const { phase, blocked, candidate, proofs, evidence, queued } = task;
  const [proof] = proofs;
  const passedMarkersOnly = (phase === "review" || phase === "deciding") && candidate != null &&
    proofs.length === 1 && proof?.kind === "check" && proof.id === "merge-markers" &&
    proof.verdict === "passed" && evidence.label === "verified" &&
    evidence.checks === 1 && evidence.passed === 1 && evidence.consistent === 0 &&
    evidence.reviews === 0 && evidence.independent === 0 &&
    // A successful recheck retains failures from earlier attempts.
    Number.isSafeInteger(proof.failures) && proof.failures >= 0 && evidence.failures === proof.failures;
  const status: Status = { kind: "task", phase, blocked, passedMarkersOnly };
  if (queued) status.queue = queued.held ? "held" : "queued";
  return status;
}

const UNAVAILABLE = "Current status is unavailable.";
const NO_RECAP = "No change summary is ready.";

export function spokenStatus(status: Status): string {
  switch (status.kind) {
    case "unpaired": return "Connect a host to check your work.";
    case "connecting": return "Syncing. Current status is unavailable.";
    case "offline": return "Offline. Current status is unavailable.";
    case "missing": return "This task is no longer listed.";
    case "pending": return "Waiting for the host to confirm.";
    case "recap": {
      if (!status.counts) return NO_RECAP;
      const { files, added, removed } = status.counts;
      // Bound the vocabulary to the diff index and the verified blob limit.
      if (![files, added, removed].every(n => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0)) ||
          files < 1 || files > 8192 || added + removed > 8 * 1024 * 1024) return NO_RECAP;
      return `${files} ${files === 1 ? "file" : "files"} changed. ` +
        `${added} ${added === 1 ? "line" : "lines"} added. ` +
        `${removed} ${removed === 1 ? "line" : "lines"} removed.`;
    }
    case "overview": {
      const { total, attention, running } = status;
      if (![total, attention, running].every(n => Number.isSafeInteger(n) && n >= 0 && n <= total)) return UNAVAILABLE;
      if (!total) return "No tasks yet.";
      const needs = !attention ? "No tasks need" : attention === 1 ? "One task needs" : `${attention} tasks need`;
      const active = !running ? "" : running === 1 ? " One task is in progress." : ` ${running} tasks are in progress.`;
      return `${needs} your attention.${active}`;
    }
    case "task": {
      if (status.queue === "queued" || status.queue === "held") {
        const { queue, ...task } = status;
        // Announce the queue separately. Its block leaves the review result intact.
        if (task.phase === "review" && task.blocked === "queue_pending") task.blocked = null;
        const phase = spokenStatus(task);
        if (phase === UNAVAILABLE) return phase;
        return phase + (queue === "held" ? " A follow-up is on hold and needs your attention." :
          " A follow-up is queued.");
      }
      // This page cannot know about tests that a person ran in the Mac app, so it speaks for the host alone.
      const coverage = status.blocked === null && status.passedMarkersOnly === true ?
        " No new merge markers. The host ran no tests." : "";
      switch (status.phase) {
        case "starting": return "This task is starting.";
        case "working": return "This task is in progress.";
        case "checking": return "Checking the changes.";
        case "review":
          if (status.blocked === "proof_failed") return "Required evidence failed.";
          if (status.blocked === "proof_missing") return "Required evidence is incomplete.";
          if (status.blocked === "busy") return "Earlier work is still running.";
          return "This task needs review." + coverage;
        case "deciding": return "This task needs your decision." + coverage;
        case "applying": return "Creating a local branch.";
        case "applied": return "A local branch was created.";
        case "stopping": return "Waiting for this task to stop.";
        case "stopped": return "This task was stopped.";
        case "failed": return "This task was interrupted.";
        case "unknown": return "The outcome of this task is unknown.";
      }
    }
  }
  return UNAVAILABLE;
}

type Engine = Pick<SpeechSynthesis, "getVoices" | "speak" | "cancel" | "paused" | "pending" | "speaking" |
  "addEventListener" | "removeEventListener">;
type Later = (work: () => void, ms: number) => () => void;
type Reading = { utterance: SpeechSynthesisUtterance; deadline: () => void };

function eligible(voice: SpeechSynthesisVoice): boolean {
  return voice.localService === true && /^en(?:-[a-z0-9]{1,8})*$/i.test(voice.lang);
}

/** The browser's localService flag is its declaration that this voice runs on
 * device. Never use the default voice or retry with another service. */
export class StatusReader {
  readonly #engine: Engine;
  readonly #make: (text: string) => SpeechSynthesisUtterance;
  readonly #later: Later;
  #reading: Reading | null = null;
  #available = false;
  #closed = false;
  onChange: (failed: boolean) => void = () => {};

  constructor(engine: Engine, make: (text: string) => SpeechSynthesisUtterance, later: Later) {
    this.#engine = engine;
    this.#make = make;
    this.#later = later;
    engine.addEventListener("voiceschanged", this.#refresh);
    this.#refresh();
  }

  get available(): boolean { return this.#available; }
  get active(): boolean { return this.#reading !== null; }

  #refresh = (): SpeechSynthesisVoice | undefined => {
    if (this.#closed) return;
    let voices: SpeechSynthesisVoice[] = [];
    try { voices = this.#engine.getVoices().filter(eligible); }
    catch { /* Without a verified voice, leave the control hidden. */ }
    const changed = this.#available !== (voices.length > 0);
    this.#available = voices.length > 0;
    const active = this.#reading?.utterance.voice;
    if (this.#reading && (!active || !voices.includes(active))) this.stop();
    else if (changed) this.onChange(false);
    return voices[0];
  };

  /** Called only from an explicit gesture. Do not queue behind unrelated audio. */
  start(status: Status): void {
    if (this.#closed || this.#reading) return;
    const voice = this.#refresh();
    if (!voice) return;
    try {
      if (this.#engine.paused || this.#engine.pending || this.#engine.speaking) {
        this.onChange(true);
        return;
      }
      const utterance = this.#make(spokenStatus(status));
      utterance.lang = voice.lang;
      utterance.voice = voice;
      if (utterance.voice !== voice || !eligible(voice)) {
        this.#available = false;
        this.onChange(true);
        return;
      }
      const reading: Reading = { utterance, deadline: () => {} };
      this.#reading = reading;
      utterance.onend = () => this.#finish(reading, false, false);
      utterance.onerror = () => this.#finish(reading, false, true);
      reading.deadline = this.#later(() => this.#finish(reading, true, true), 30_000);
      this.#engine.speak(utterance);
      if (this.#reading === reading) this.onChange(false);
    } catch {
      if (this.#reading) this.#finish(this.#reading, true, true);
      else this.onChange(true);
    }
  }

  #finish(reading: Reading, cancel: boolean, failed: boolean): void {
    if (reading !== this.#reading) return;
    // Retire first. cancel() can finish synchronously or long after the next start.
    this.#reading = null;
    reading.deadline();
    reading.utterance.onend = null;
    reading.utterance.onerror = null;
    if (cancel) {
      try { this.#engine.cancel(); }
      catch { failed = true; }
    }
    if (!this.#closed) this.onChange(failed);
  }

  stop(): void {
    if (this.#reading) this.#finish(this.#reading, true, false);
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.stop();
    this.#engine.removeEventListener("voiceschanged", this.#refresh);
    this.#available = false;
    this.onChange = () => {};
  }
}

export function browserStatusReader(later: Later): StatusReader | null {
  try {
    const engine = window.speechSynthesis;
    const Utterance = window.SpeechSynthesisUtterance;
    if (!engine || typeof Utterance !== "function" || typeof engine.speak !== "function" ||
        typeof engine.cancel !== "function" || typeof engine.getVoices !== "function") return null;
    return new StatusReader(engine, text => new Utterance(text), later);
  } catch {
    return null;
  }
}
