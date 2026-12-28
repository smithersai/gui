// On-device dictation through the browser's own recognizer.
//
// Limits. Few browsers offer local recognition, and only for languages already installed. Studio
// never asks for a download and never falls back to a network recognizer. It relies on the browser
// to honor processLocally and cannot inspect that itself. Microphone permission and speech
// recognition permission are separate, so either can fail alone. Audio is never read, stored or
// sent by this code. Typing and the operating system's dictation work without any of this.

export type VoiceState = "unavailable" | "off" | "requesting" | "ready" | "listening" | "ending";
export type VoiceView = Readonly<{ state: VoiceState; reason: string | null; partial: string; seconds: number }>;
/** Runs work once after a delay and returns a cancel function. */
export type Later = (work: () => void, ms: number) => () => void;

export const VOICE_LIMITS = {
  startMs: 10_000, listenMs: 120_000, endMs: 4_000, tickMs: 250, chars: 16_000,
} as const;

type Results = ArrayLike<ArrayLike<{ readonly transcript: string }> & { readonly isFinal: boolean }>;
type ResultEvent = { readonly results: Results };
export interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  processLocally: boolean;
  onstart: (() => void) | null;
  onresult: ((event: ResultEvent) => void) | null;
  onerror: ((event: { readonly error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
export interface RecognizerClass {
  new (): Recognizer;
  available(options: { langs: string[]; processLocally: boolean }): Promise<string>;
}
export interface DictationDeps {
  recognizer: RecognizerClass | null;
  secure: boolean;
  lang: string;
  /** Whether the browser is handling a recent user gesture. */
  gesture: () => boolean;
  openMic: () => Promise<{ stop(): void }[]>;
  /** Reads the microphone permission without prompting, then reports each change. */
  permission: (changed: (state: string) => void) => Promise<string>;
  onHidden: (hidden: () => void) => void;
  now: () => number;
  later: Later;
}

const ELSE = "You can type or use your system's dictation.";
const SAY = {
  checking: "Checking for on-device dictation.",
  insecure: `Dictation needs a secure page. ${ELSE}`,
  missing: `This browser has no on-device dictation. ${ELSE}`,
  language: `On-device dictation is not installed for this language. ${ELSE}`,
  gesture: "Use the microphone control to start dictation.",
  busy: "The microphone is already in use here.",
  off: "Allow the microphone first.",
  blocked: `The browser blocked the microphone. Allow it in the site settings. ${ELSE}`,
  noMic: "No working microphone was found.",
  recognition: `The browser refused speech recognition. This is separate from microphone access. ${ELSE}`,
  network: `The browser could not keep speech on this device, so dictation stopped. ${ELSE}`,
  silence: "No speech was recognized. Nothing was added.",
  hidden: "Dictation stopped because this page was hidden.",
  revoked: "Microphone access was removed, so dictation stopped.",
  stuck: "The speech recognizer did not start.",
  failed: "Dictation stopped unexpectedly.",
  closed: "This page closed.",
} as const;

type Failure = readonly [reason: string, next: VoiceState];
const FAILED: Failure = [SAY.failed, "ready"];
const FAILURES = new Map<string, Failure>([
  ["no-speech", [SAY.silence, "ready"]],
  ["audio-capture", [SAY.noMic, "ready"]],
  ["not-allowed", [SAY.recognition, "off"]],
  ["service-not-allowed", [SAY.recognition, "off"]],
  ["language-not-supported", [SAY.language, "unavailable"]],
  ["network", [SAY.network, "unavailable"]],
]);

type Take = {
  recognition: Recognizer;
  final: string;
  since: number | null;
  deadline: number;
  cancel: () => void;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
};

export class Dictation {
  onchange: () => void = () => {};
  readonly #deps: DictationDeps;
  #view: VoiceView = Object.freeze({ state: "unavailable", reason: SAY.checking, partial: "", seconds: 0 });
  #local = false;
  #closed = false;
  #take: Take | null = null;

  constructor(deps: DictationDeps) {
    this.#deps = deps;
    deps.onHidden(() => this.#finish(SAY.hidden));
  }

  get view(): VoiceView {
    return this.#view;
  }

  /** Safe on page load. It never prompts, downloads or opens the microphone. */
  async prepare(): Promise<void> {
    const { recognizer, secure, lang, permission } = this.#deps;
    if (!secure || recognizer === null) {
      return this.#patch({ state: "unavailable", reason: secure ? SAY.missing : SAY.insecure });
    }
    let found = "unavailable";
    try {
      found = await recognizer.available({ langs: [lang], processLocally: true });
    } catch { /* An unanswered check counts as unavailable. */ }
    if (this.#closed) return;
    if (found !== "available") return this.#patch({ state: "unavailable", reason: SAY.language });
    this.#local = true;
    this.#permission(await permission((state) => this.#permission(state)));
  }

  async allowMic(): Promise<void> {
    const { state, reason } = this.#view;
    if (state === "unavailable") throw new Error(reason ?? SAY.missing);
    if (state !== "off" && state !== "ready") throw new Error(SAY.busy);
    if (!this.#deps.gesture()) throw new Error(SAY.gesture);
    this.#patch({ state: "requesting", reason: null });
    try {
      for (const track of await this.#deps.openMic()) track.stop();
    } catch (error) {
      const missing = error instanceof Error && error.name === "NotFoundError";
      const why = missing ? SAY.noMic : SAY.blocked;
      this.#patch({ state: "off", reason: why });
      throw new Error(why);
    }
    this.#patch({ state: "ready", reason: null });
  }

  /** Starts within the caller's gesture. The promise belongs to this take and to no later one. */
  dictate(): Promise<string> {
    const { recognizer, lang, now, later } = this.#deps;
    const { state, reason } = this.#view;
    if (recognizer === null || state === "unavailable") return Promise.reject(new Error(reason ?? SAY.missing));
    if (state !== "ready") return Promise.reject(new Error(state === "off" ? SAY.off : SAY.busy));
    if (!this.#deps.gesture()) return Promise.reject(new Error(SAY.gesture));
    let recognition: Recognizer;
    try {
      recognition = new recognizer();
    } catch {
      return Promise.reject(new Error(SAY.stuck));
    }
    return new Promise((resolve, reject) => {
      const take: Take = {
        recognition, final: "", since: null, deadline: now() + VOICE_LIMITS.startMs, cancel: () => {}, resolve, reject,
      };
      this.#take = take;
      const current = () => this.#take === take;
      recognition.lang = lang;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.processLocally = true;
      if (!recognition.processLocally) return this.#finish(SAY.network, "unavailable");
      recognition.onstart = () => { if (current()) this.#started(take); };
      recognition.onresult = (event) => { if (current()) this.#heard(take, event.results); };
      recognition.onerror = (event) => { if (current()) this.#finish(...(FAILURES.get(event.error) ?? FAILED)); };
      recognition.onend = () => { if (current()) this.#finish(null); };
      try {
        recognition.start();
      } catch {
        return this.#finish(SAY.stuck);
      }
      take.cancel = later(() => this.#tick(take), VOICE_LIMITS.tickMs);
      this.#patch({ state: "requesting", reason: null, partial: "", seconds: 0 });
    });
  }

  /** Asks for the final text. Repeated calls and calls without a take do nothing. */
  stop(): void {
    const take = this.#take;
    if (take === null || this.#view.state === "ending") return;
    take.deadline = this.#deps.now() + VOICE_LIMITS.endMs;
    this.#patch({ state: "ending" });
    try {
      take.recognition.stop();
    } catch {
      this.#finish(null);
    }
  }

  dispose(): void {
    this.#finish(SAY.closed);
    this.#closed = true;
  }

  #patch(change: Partial<VoiceView>): void {
    if (this.#closed) return;
    this.#view = Object.freeze({ ...this.#view, ...change });
    this.onchange();
  }

  #permission(state: string): void {
    if (!this.#local) return;
    if (this.#take !== null) {
      if (state !== "granted") this.#finish(SAY.revoked, "off");
    } else if (this.#view.state !== "requesting") {
      this.#patch({ state: state === "granted" ? "ready" : "off", reason: state === "denied" ? SAY.blocked : null });
    }
  }

  #started(take: Take): void {
    if (this.#view.state === "ending") return take.recognition.stop(); // Released before it began.
    take.since = this.#deps.now();
    take.deadline = take.since + VOICE_LIMITS.listenMs;
    this.#patch({ state: "listening" });
  }

  #heard(take: Take, results: Results): void {
    let final = "";
    let interim = "";
    for (let index = 0; index < results.length; index++) {
      const result = results[index];
      const text = result?.[0]?.transcript ?? "";
      if (result?.isFinal === true) final += text;
      else interim += text;
    }
    if (final.length + interim.length > VOICE_LIMITS.chars) return this.stop();
    take.final = final;
    this.#patch({ partial: final + interim });
  }

  #tick(take: Take): void {
    if (this.#take !== take) return;
    const now = this.#deps.now();
    if (now >= take.deadline) {
      if (this.#view.state !== "listening") return this.#finish(this.#view.state === "ending" ? null : SAY.stuck);
      this.stop();
      if (this.#take !== take) return;
    }
    const seconds = take.since === null ? 0 : Math.floor((now - take.since) / 1_000);
    take.cancel = this.#deps.later(() => this.#tick(take), VOICE_LIMITS.tickMs);
    if (seconds !== this.#view.seconds) this.#patch({ seconds });
  }

  /** Ends the take once. Finished words survive a failure, and silence is always a rejection. */
  #finish(reason: string | null, next: VoiceState = "ready"): void {
    const take = this.#take;
    if (take === null) return;
    this.#take = null;
    take.cancel();
    const { recognition } = take;
    recognition.onstart = recognition.onresult = recognition.onerror = recognition.onend = null;
    try {
      recognition.abort();
    } catch { /* It had already ended. */ }
    if (next === "unavailable") this.#local = false;
    const text = take.final.trim();
    const why = reason ?? (text === "" ? SAY.silence : null);
    this.#patch({ state: next, reason: why, partial: "", seconds: 0 });
    if (text === "") take.reject(new Error(why ?? SAY.silence));
    else take.resolve(text);
  }
}

function isLocalRecognizer(value: unknown): value is RecognizerClass {
  if (typeof value !== "function" || !("available" in value) || typeof value.available !== "function") return false;
  const prototype: unknown = value.prototype;
  return typeof prototype === "object" && prototype !== null && "processLocally" in prototype;
}

/** Finds a recognizer that can promise local processing. An older cloud-only one does not count. */
export function findRecognizer(scope: object): RecognizerClass | null {
  const found: unknown = Reflect.get(scope, "SpeechRecognition") ?? Reflect.get(scope, "webkitSpeechRecognition");
  return isLocalRecognizer(found) ? found : null;
}

export function browserDictation(later: Later): Dictation {
  return new Dictation({
    recognizer: findRecognizer(globalThis),
    secure: globalThis.isSecureContext,
    lang: navigator.language || "en-US",
    gesture: () => navigator.userActivation?.isActive ?? false,
    openMic: async () => (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks(),
    permission: async (changed) => {
      try {
        const status = await navigator.permissions.query({ name: "microphone" });
        status.addEventListener("change", () => changed(status.state));
        return status.state;
      } catch {
        return "prompt"; // Some browsers cannot report it, so a person must allow it here.
      }
    },
    onHidden: (hidden) => document.addEventListener("visibilitychange", () => {
      if (document.hidden) hidden();
    }),
    now: () => performance.now(),
    later,
  });
}
