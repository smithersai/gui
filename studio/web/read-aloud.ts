import { evidence, type Proof, type TaskRow } from "../host/src/domain.ts";

type Result = { kind: "marker" | "check" | "independent" | "shared"; verdict: Proof["verdict"] };
type TaskStatus = {
  kind: "task";
  phase: string;
  blocked: string | null;
  repoPaused?: boolean;
  queue?: "queued" | "held";
  results?: Result[];
};

// Status output is separate from microphone permission and dictation. Only
// phrases from this vocabulary and validated counts may reach the browser.
type Status =
  | { kind: "unpaired" | "connecting" | "offline" | "missing" | "pending" }
  | { kind: "overview"; total: number; attention: number; running: number; pausedRepos?: number }
  | { kind: "recap"; counts: { files: number; added: number; removed: number } | null }
  | TaskStatus;

// Keep the host's current verdicts separate from failure counts, which
// include earlier attempts. Neither names nor log contents enter speech.
function currentResults(task: TaskRow): Result[] | undefined {
  const expected = evidence(task);
  for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
    if (expected[key] !== task.evidence[key]) return;
  }
  const results: Result[] = [];
  for (const proof of task.proofs) {
    const { verdict } = proof;
    if (!Number.isSafeInteger(proof.failures) || proof.failures < 0) return;
    if (proof.kind === "check") {
      const marker = expected.checks === 1 && proof.id === "merge-markers" && verdict !== "consistent";
      results.push({ kind: marker ? "marker" : "check", verdict });
    } else if (proof.kind === "review" && verdict !== "consistent") {
      results.push({ kind: proof.independent ? "independent" : "shared", verdict });
    } else return;
  }
  return results;
}

export function taskStatus(task: TaskRow, repoPaused = false): Status {
  const { phase, blocked, candidate, queued } = task;
  const status: Status = { kind: "task", phase, blocked };
  if (repoPaused) status.repoPaused = true;
  if (candidate && (phase === "review" || phase === "deciding" || phase === "checking")) {
    status.results = currentResults(task);
  }
  if (queued) status.queue = queued.held ? "held" : "queued";
  return status;
}

function spokenResults({ results = [], phase }: TaskStatus): string {
  const pending = phase === "checking" ? " yet" : "";
  const parts: string[] = [];
  // Lead with what needs attention, even if other checks or reviews passed.
  for (const verdict of ["failed", null, "consistent", "passed"] as const) {
    const group = results.filter(result => result.verdict === verdict);
    if (group.some(result => result.kind === "marker")) {
      parts.push(verdict === "passed" ? "No new merge markers." :
        verdict === "failed" ? "The merge marker check failed." : `The merge marker check has no result${pending}.`);
      parts.push("The host ran no project tests.");
    }
    for (const kind of ["check", "independent", "shared"] as const) {
      const count = group.filter(result => result.kind === kind).length;
      if (!count) continue;
      const noun = kind === "check" ? "required check" : kind === "independent" ? "independent review" : "review";
      const subject = (count === 1 ? `One ${noun}` : `${count} ${noun}s`) +
        (kind === "shared" ? " by the worker’s provider" : "");
      const outcome = verdict === null ? `${count === 1 ? "has" : "have"} no result${pending}` :
        verdict === "consistent" ? "passed with limited coverage" : verdict;
      parts.push(`${subject} ${outcome}.`);
    }
  }
  if (results.length && results.every(result => result.kind === "independent" || result.kind === "shared"))
    parts.push("No project checks were required.");
  return parts.join(" ");
}

const UNAVAILABLE = "Current status is unavailable.";
const NO_RECAP = "No change summary is ready.";
const cloudNotice = (scope: string) =>
  `Cloud scheduling or result confirmation is paused for ${scope}. In the terminal running Studio, type RETRY in all caps, ` +
  "then press Return. This can start queued jobs without repeating finished work.";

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
      const { total, attention, running, pausedRepos = 0 } = status;
      if (![total, attention, running].every(n => Number.isSafeInteger(n) && n >= 0 && n <= total)) return UNAVAILABLE;
      if (!Number.isSafeInteger(pausedRepos) || pausedRepos < 0) return UNAVAILABLE;
      if (!total && !pausedRepos) return "No tasks yet.";
      const needs = !attention ? "No tasks need" : attention === 1 ? "One task needs" : `${attention} tasks need`;
      const parts: string[] = [];
      if (pausedRepos) {
        const scope = pausedRepos === 1 ? "one repository" : `${pausedRepos} repositories`;
        parts.push(cloudNotice(scope));
      }
      if (!pausedRepos || attention) parts.push(`${needs} your attention.`);
      const state = pausedRepos ? "unfinished" : "in progress";
      if (running) parts.push(running === 1 ? `One task is ${state}.` : `${running} tasks are ${state}.`);
      return parts.join(" ");
    }
    case "task": {
      const state = spokenTask(status);
      if (state === UNAVAILABLE) return state;
      const message = status.repoPaused ? `${cloudNotice("this repository")} ${state}` : state;
      if (status.queue === "held") return message +
        " A follow-up is on hold. It won’t run automatically. Copy what you need before removing it.";
      return status.queue === "queued" ? message + " A follow-up is queued." : message;
    }
  }
  return UNAVAILABLE;
}

function spokenTask(status: TaskStatus): string {
  const { phase, blocked, queue } = status;
  if (status.repoPaused && (phase === "starting" || phase === "working" || phase === "checking"))
    return ["This task is unfinished.", spokenResults(status)].join(" ").trimEnd();
  switch (phase) {
    case "starting": return "This task is starting.";
    case "working": return "This task is in progress.";
    case "checking": return ["Checking the changes.", spokenResults(status)].join(" ").trimEnd();
    case "review":
    case "deciding": {
      if (blocked === "proof_failed" || blocked === "proof_missing") {
        const failed = blocked === "proof_failed";
        if (!status.results?.some(result => result.verdict === (failed ? "failed" : null)))
          return failed ? "Required evidence failed." : "Required evidence is incomplete.";
        // A queued message disables Recheck until the person removes it.
        return spokenResults(status) + (queue ? " Open Evidence for details." : " Open Evidence to recheck.");
      }
      if (blocked === "busy") return "Earlier work is still running.";
      const need = phase === "review" ? "This task needs review." : "This task needs your decision.";
      if (blocked !== null && !(blocked === "queue_pending" && queue)) return need;
      return [need, spokenResults(status)].join(" ").trimEnd();
    }
    case "applying": return "Creating a local branch.";
    case "applied": return "A local branch was created.";
    case "stopping": return "Waiting for this task to stop.";
    case "stopped": return "This task was stopped.";
    case "failed": return "This task was interrupted.";
    case "unknown": return "The outcome of this task is unknown.";
    default: return UNAVAILABLE;
  }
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
