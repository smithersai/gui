// The browser's connection, projection and drafts. Nothing here touches the page.
//
// Assumptions for the paired local case. One origin serves one workspace for one person, so a new
// pairing token on the same origin belongs to the same person. An accepted token stays in the storage
// of its tab, so a reload connects again, and a refused one is removed. A new tab starts without it, and
// no other origin can read it. The browser may keep it on disk to restore a closed tab. A cookie would
// reach every server on this computer, because cookies ignore the port. Drafts are plain text in this browser profile's storage. Stored drafts stay hidden
// until the host accepts a person session, so the UI should read draft(key) again when status first
// becomes "online".
//
// A command is sent once. If its answer is lost the error is marked uncertain, because the host may
// have acted. Only the projection can show what happened.
import { applySubject, isTask, readCommand, taskRow, type Command, type TaskRow } from "../host/src/domain.ts";
import { isTrayRow, type TrayRow } from "../host/src/tray.ts";
import {
  canonical, decodeHost, encodeClient, HELLO_REQUEST, MAX_BLOB_BYTES,
  type Change, type ClientFrame, type HostFrame, type Json, type JsonObject, type Row, type Subject,
} from "../host/src/wire.ts";
import type { Later, VoiceView } from "./dictation.ts";

export const LIMITS = {
  rows: 20_000,
  snapshotChars: 32 * 1024 * 1024,
  blobBytes: 8 * 1024 * 1024,
  pending: 64,
  /** Lookups that may wait at once. The nine sizes below are those of the native client. */
  lookups: 4,
  filterBytes: 160,
  paths: 100,
  pathBytes: 512,
  sourceBytes: 128 * 1024,
  requestBytes: 16 * 1024,
  apps: 8,
  appBlocks: 8,
  appTitleBytes: 64,
  appTextBytes: 384,
  connectMs: 15_000,
  replyMs: 30_000,
  stableMs: 10_000,
  retryMs: 500,
  retryMaxMs: 30_000,
  draftMs: 250,
  draftChars: 256 * 1024,
  keptDrafts: 8,
} as const;
const BUILD = "studio-web-1";
const AUTO_BRANCH = "smithers/auto";
const PAIRING = "studio.pairing.v1";
/** A host that keeps earlier requests lists this capability as proven. No other host is asked. */
const HISTORY = "task.history";
const FOLLOWUP = "task.followup";
const QUEUE = "task.queue";
const LAYOUT = "task.layout";
/** A host with at least one installed view lists this capability as proven. No other host is asked. */
const APPS = "studio.apps";
/** The live parts of a task that an installed view can name. This page draws or opens each itself. */
const SECTIONS = ["request", "branch", "runs", "proofs", "changes", "activity", "evidence"] as const;

export type RepoRow = Readonly<{
  id: string; name: string; base: string; branch: string | null; excluded: number;
  where: string; ready: boolean; reason: string | null;
}>;
export type RouteRow = Readonly<{
  id: string; name: string; provider: string; model: string; effort: string; account: string;
  payer: string; destination: string; role: "lead" | "build" | "ui" | "review";
  ready: boolean; reason: string | null;
}>;
export type Status = "unpaired" | "connecting" | "online" | "offline";
/** Words of the view's author, which are never evidence, or the name of a live part of the task on screen. */
export type AppBlock =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: (typeof SECTIONS)[number] }>;
/** A personal view installed on the host. It is data, so show its title and texts as literal text. */
export type AppView = Readonly<{ id: string; title: string; blocks: readonly AppBlock[] }>;
export type LayoutRow = Readonly<{
  id: string; rev: number; blocks: string; previous: string | null; suggestion: string | null;
}>;
export type View = Readonly<{
  status: Status; notice: string | null; repos: readonly RepoRow[]; routes: readonly RouteRow[];
  tasks: readonly TaskRow[]; voice: VoiceView;
  /** True only while a person is online with a host that has installed views. Show no way to them otherwise. */
  apps?: boolean;
  /** Absent unless a person is online and the host proves task.layout. No row means the built-in view. */
  layouts?: readonly LayoutRow[];
  /**
   * Context that a person attached beside the words of a task, by task. This page cannot attach any. Show it
   * where a person reads or approves a request, because the models read it too. blob(digest) has the exact text.
   */
  trays?: readonly Readonly<TrayRow>[];
  /** Appending a turn is independent of the older, full replacement command. */
  followup?: boolean;
  /** An older queue host can still refuse task.replace_queued with unknown_tag. */
  queue?: boolean;
}>;
/** revision is the task revision the text edits, and zero under the key "new". */
export type Draft = Readonly<{ text: string; anchor: number; head: number; revision: number }>;
export type Accepted = { task: string; seq: number };

export interface Port {
  subscribe(callback: (view: View) => void): () => void;
  connect(token: string): Promise<void>;
  reconnect(): Promise<void>;
  submit(tag: string, payload: Json, expect?: Subject): Promise<Accepted>;
  press(decision: string, subject: string): Promise<Accepted>;
  blob(digest: string): Promise<string>;
  /**
   * Lists committed files whose path contains the filter in any case. Take repo and base from the row
   * on screen. With more set, only a narrower filter shows the rest. A host that cannot answer rejects
   * with the code unknown_tag, and a repository that moved meanwhile with stale_subject.
   */
  files?(repo: string, base: string, filter: string): Promise<{ paths: string[]; more: boolean }>;
  /** Reads one whole committed file. Show paths and text as literal text. */
  source?(repo: string, base: string, path: string): Promise<string>;
  /**
   * Reads what a person asked for in one revision of a listed task, from 1 to the current one. Call it
   * only when a person wants to see it. Show the text as literal text, and never send or restore it on
   * its own. Null means that the revision existed and the host no longer keeps its text. A host without
   * history rejects with the code unknown_tag, and an unknown task or revision with not_found.
   */
  request?(task: string, revision: number): Promise<string | null>;
  /**
   * Reads the views installed on this host, of which there is at least one. Call it only when a person
   * opens them. The question names no task, so the caller must drop the answer once the task or revision
   * on screen has changed or the person has closed the views. A host without views rejects with the code
   * unknown_tag, and a connection that is lost or catching up with offline.
   */
  apps?(): Promise<readonly AppView[]>;
  draft(key: string): Draft | null;
  save(key: string, draft: Draft | null): void;
  allowMic(): Promise<void>;
  dictate(): Promise<string>;
  stopDictation(): void;
}

export interface SocketLike {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(text: string): void;
  close(): void;
}
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface Voice {
  readonly view: VoiceView;
  onchange: () => void;
  allowMic(): Promise<void>;
  dictate(): Promise<string>;
  stop(): void;
}
export interface SessionDeps {
  origin: string;
  open(url: string): SocketLike;
  storage: DraftStorage | null;
  /** The storage of this tab. It keeps the pairing token across a reload. */
  tab: DraftStorage | null;
  voice: Voice;
  later: Later;
  report(error: unknown): void;
}

/** Every rejection the UI sees. The message is safe to show. */
export class StudioError extends Error {
  readonly code: string;
  /** True when the host may have acted although no usable answer arrived. */
  readonly uncertain: boolean;
  constructor(code: string, message: string, uncertain = false) {
    super(message);
    this.name = "StudioError";
    this.code = code;
    this.uncertain = uncertain;
  }
}

const offline = () => new StudioError("offline", "The host is not connected. Reconnect, then try again.");
const changed = () =>
  new StudioError("stale_subject", "This changed since it was shown. Review the current version, then try again.");
const invalid = () => new StudioError("invalid_payload", "This request is not valid, so it was not sent.");
const damaged = () =>
  new StudioError("protocol", "The host sent data this page could not verify. Reload the page, then reconnect.");
const unreadable = () => new StudioError("unverified", "The host's answer could not be verified, so it is not shown.");
const busy = () => new StudioError("over_limit", "Too many requests are waiting. Try again shortly.");
const tooLarge = () => new StudioError("protocol", "The host sent more than this page can hold.");
const gap = () => new StudioError("gap", "This page fell out of step with the host and needs a fresh copy.");
const unknownOutcome = () => new StudioError(
  "unknown_outcome",
  "The host did not confirm this request. It may have been accepted. Check the task before sending it again.",
  true,
);
const refusal = ({ code, detail }: { code: string; detail: string }) => new StudioError(
  code, detail.replace(/[\p{C}\p{Z}]+/gu, " ").trim().slice(0, 300) || "The host declined this request.",
);

const encoder = new TextEncoder();
async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const within = (text: string, limit: number) => text.length <= limit && encoder.encode(text).length <= limit;

// Controls, invisible characters, characters that reorder text and the separators of other systems.
const UNSAFE_PATH = /[\p{Cc}\\:\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
/** The rule of the native client. The host decides which of these files a person may read. */
const isPath = (path: Json | undefined): path is string =>
  typeof path === "string" && within(path, LIMITS.pathBytes) && !UNSAFE_PATH.test(path) &&
  path.split("/").every((name) => name !== "" && name !== "." && name !== "..");

/** The path of a row in this table with this many fields. The row must be named after its path. */
async function pathOf({ table, id, rev, row }: Row, expected: "file" | "source", size: number): Promise<string> {
  const { path } = row;
  if (table !== expected || rev !== 1 || Object.keys(row).length !== size || !isPath(path)) throw unreadable();
  if (await sha256(encoder.encode(path)) !== id) throw unreadable();
  return path;
}

const APP_ID = /^[a-z][a-z0-9-]{1,39}\/[a-z][a-z0-9-]{0,39}$/;
// Controls, lone surrogates and characters that change the direction or the lines of the text around them.
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const isShown = (text: Json | undefined, limit: number): text is string =>
  typeof text === "string" && within(text, limit) && /[^ ]/.test(text) && !UNSAFE_TEXT.test(text);

function recordOf(value: Json): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw unreadable();
  return value;
}

/** A list that holds at least one item and at most limit. */
function listOf(value: Json | undefined, limit: number): Json[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > limit) throw unreadable();
  return value;
}

/** Only a text has a field besides its kind. */
function readBlock(value: Json): AppBlock {
  const block = recordOf(value);
  const { kind, text } = block;
  const size = Object.keys(block).length;
  if (kind === "text" && size === 2 && isShown(text, LIMITS.appTextBytes)) return { kind, text };
  const section = SECTIONS.find((name) => name === kind);
  if (section === undefined || size !== 1) throw unreadable();
  return { kind: section };
}

function readApp(value: Json): AppView {
  const view = recordOf(value);
  const { id, title, blocks } = view;
  if (Object.keys(view).length !== 3 || typeof id !== "string" || !APP_ID.test(id)) throw unreadable();
  if (!isShown(title, LIMITS.appTitleBytes)) throw unreadable();
  return { id, title, blocks: listOf(blocks, LIMITS.appBlocks).map((block) => readBlock(block)) };
}

/** Reads all installed views or none of them. */
function readApps(rows: readonly Row[], next: string | undefined): readonly AppView[] {
  const [found] = rows;
  if (found === undefined || rows.length > 1 || next !== undefined) throw unreadable();
  const { table, id, rev, row } = found;
  if (table !== "views" || id !== "local" || rev !== 1 || Object.keys(row).length !== 1) throw unreadable();
  const views = listOf(row.views, LIMITS.apps).map((view) => readApp(view));
  if (new Set(views.map((view) => view.id)).size !== views.length) throw unreadable();
  return freeze(views);
}

/** Only this page's own host, over TLS or IPv4 loopback. */
export function socketUrl(origin: string): string | null {
  if (!URL.canParse(origin)) return null;
  const { protocol, hostname, host } = new URL(origin);
  if (protocol === "https:") return `wss://${host}/ws`;
  return protocol === "http:" && hostname === "127.0.0.1" ? `ws://${host}/ws` : null;
}

type Check = (value: unknown) => boolean;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const label: Check = (value) => typeof value === "string" && value.length <= 1_024 && value.trim() !== "";
const flag: Check = (value) => typeof value === "boolean";
const reason: Check = (value) => value === null || (typeof value === "string" && value.length <= 1_024);
const REPO: Record<keyof RepoRow, Check> = {
  id: label, name: label, where: label, ready: flag, reason, excluded: count,
  base: (value) => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value),
  branch: (value) => value === null || label(value),
};
const ROUTE: Record<keyof RouteRow, Check> = {
  id: label, name: label, provider: label, model: label, effort: label, account: label, payer: label,
  destination: label, ready: flag, reason,
  role: (value) => value === "lead" || value === "build" || value === "ui" || value === "review",
};
function exact(row: object, shape: Record<string, Check>): boolean {
  const entries = Object.entries(row);
  return entries.length === Object.keys(shape).length &&
    entries.every(([key, value]) => Object.hasOwn(shape, key) && shape[key]?.(value) === true);
}
const isRepo = (row: object): row is RepoRow => exact(row, REPO);
const isRoute = (row: object): row is RouteRow => exact(row, ROUTE);
const readRepo = (row: JsonObject): RepoRow | null => (isRepo(row) ? row : null);
const readRoute = (row: JsonObject): RouteRow | null => (isRoute(row) ? row : null);

/** No normalization. Only an explicit reset can name the built-in view with an empty string. */
function layoutBlocks(value: unknown): value is string {
  if (typeof value !== "string" || value.length > SECTIONS.join().length) return false;
  if (value === "") return true;
  const names = value.split(",");
  return names.length <= SECTIONS.length && new Set(names).size === names.length &&
    names.every((name) => SECTIONS.some((section) => name === section));
}

function readLayout(row: JsonObject, version: number): LayoutRow | null {
  const { id, rev, blocks, previous, suggestion } = row;
  if (Object.keys(row).length !== 5 || typeof id !== "string" || rev !== version || rev < 1 ||
      !layoutBlocks(blocks) || (previous !== null && !layoutBlocks(previous)) ||
      (suggestion !== null && (!layoutBlocks(suggestion) || suggestion === ""))) return null;
  return { id, rev, blocks, previous, suggestion };
}

const readTrays = (row: JsonObject, rev: number): TrayRow | null => (isTrayRow(row) && row.rev === rev ? row : null);

/** Rebuilds the derived fields, so a row that contradicts the shared rules is refused. */
function readTask(row: JsonObject, rev: number): TaskRow | null {
  const { phase, evidence, blocked, workersUpdated, ...stored } = row;
  if (!isTask(stored) || stored.rev !== rev) return null;
  const derived = taskRow(stored);
  return canonical(derived) === canonical(row) ? derived : null;
}

function freeze<T extends object>(value: T): T {
  for (const item of Object.values(value)) if (typeof item === "object" && item !== null) freeze(item);
  Object.freeze(value);
  return value;
}

type Entry<T> = { rev: number; row: T };
class Table<T extends object> {
  rows: readonly T[] = Object.freeze([]);
  readonly #held = new Map<string, Entry<T>>();
  readonly #read: (row: JsonObject, rev: number) => T | null;
  constructor(read: (row: JsonObject, rev: number) => T | null) {
    this.#read = read;
  }

  /** Checks every change and touches no other row. The returned function installs them all. */
  stage(changes: readonly Change[], fresh: boolean): () => void {
    const staged = new Map<string, Entry<T> | null>();
    let size = fresh ? 0 : this.#held.size;
    for (const { table, id, rev, row } of changes) {
      if (staged.has(id)) throw damaged();
      if (row === null) {
        if (table === "layouts" || table === "trays") throw damaged();
        staged.set(id, null);
        continue;
      }
      const held = this.#held.get(id);
      if (!fresh && held !== undefined && rev < held.rev) throw damaged();
      if ((fresh || held === undefined) && ++size > LIMITS.rows) throw tooLarge();
      const same = held !== undefined && held.rev === rev && canonical(held.row) === canonical(row);
      if (!fresh && table === "layouts" && held?.rev === rev && !same) throw damaged();
      const next = same ? held.row : this.#read(row, rev);
      if (next === null || row.id !== id) throw damaged();
      staged.set(id, { rev, row: same ? next : freeze(next) });
    }
    return () => {
      if (!fresh && staged.size === 0) return;
      if (fresh) this.#held.clear();
      for (const [id, entry] of staged) {
        if (entry === null) this.#held.delete(id);
        else this.#held.set(id, entry);
      }
      const rows = Array.from(this.#held.values(), (entry) => entry.row);
      const unchanged = rows.length === this.rows.length && rows.every((row, index) => row === this.rows[index]);
      if (!unchanged) this.rows = Object.freeze(rows);
    };
  }
}

// Keep appended text out of the full-replacement slot, including on downgrade.
const DRAFT_KEY = /^(?:new|(?:task|followup)\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;
type Kept = { id: string; draft: Draft };
const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? { ...value } : {};
function toDraft(value: unknown): Draft | null {
  const { text, anchor, head, revision } = fieldsOf(value);
  if (typeof text !== "string" || !count(anchor) || !count(head) || !count(revision)) return null;
  const within = (offset: number) => Math.min(offset, text.length);
  return Object.freeze({ text, anchor: within(anchor), head: within(head), revision });
}

/**
 * Each key stores a short list of drafts with the newest last. A write replaces only the entry this
 * page last read or wrote, for the same task revision. Anything else stays in the list and returns
 * once the newer draft is cleared. Web storage has no transactions, so two tabs that write in the
 * same instant can still race.
 */
class Drafts {
  readonly #storage: DraftStorage | null;
  readonly #later: Later;
  readonly #changed: () => void;
  readonly #memory = new Map<string, Draft | null>();
  readonly #held = new Map<string, string>();
  readonly #dirty = new Set<string>();
  readonly #conflicts = new Set<string>();
  #open = false;
  #problem: string | null = null;
  #cancel: () => void = () => {};

  constructor(storage: DraftStorage | null, later: Later, changed: () => void) {
    this.#storage = storage;
    this.#later = later;
    this.#changed = changed;
  }

  get notice(): string | null {
    if (this.#problem !== null || this.#conflicts.size === 0) return this.#problem;
    return "Another draft of this text was kept. It returns after you send or clear the current one.";
  }

  /** Opens stored drafts to a person. Any other session keeps only text that is not yet stored. */
  allow(person: boolean): void {
    this.#open = person;
    if (person) return;
    this.flush();
    for (const key of [...this.#memory.keys()]) {
      if (this.#dirty.has(key)) continue;
      this.#memory.delete(key);
      this.#held.delete(key);
    }
  }

  get(key: string): Draft | null {
    const here = this.#memory.get(key);
    if (here !== undefined) return here;
    if (!this.#open || this.#storage === null || !DRAFT_KEY.test(key)) return null;
    try {
      const newest = this.#read(this.#storage, key).at(-1);
      if (newest === undefined) return null;
      this.#memory.set(key, newest.draft);
      this.#held.set(key, newest.id);
      return newest.draft;
    } catch {
      this.#problem = "Saved drafts could not be read from this browser.";
      queueMicrotask(this.#changed);
      return null;
    }
  }

  save(key: string, value: Draft | null): void {
    const draft = value === null ? null : toDraft(value);
    if (!DRAFT_KEY.test(key) || (value !== null && draft === null)) {
      throw new StudioError("invalid_draft", "This draft could not be read, so it was not saved.");
    }
    this.#memory.set(key, draft === null || draft.text === "" ? null : draft);
    this.#dirty.add(key);
    this.#cancel();
    this.#cancel = this.#later(() => this.flush(), LIMITS.draftMs);
  }

  flush(): void {
    this.#cancel();
    if (this.#dirty.size === 0) return;
    const before = this.notice;
    this.#problem = null;
    for (const key of [...this.#dirty]) {
      try {
        if (this.#storage === null) throw new Error("no storage");
        this.#write(this.#storage, key);
        this.#dirty.delete(key);
      } catch {
        this.#problem = "Your draft could not be saved in this browser. Keep this page open or copy the text.";
      }
    }
    if (this.notice !== before) this.#changed();
  }

  #write(storage: DraftStorage, key: string): void {
    const draft = this.#memory.get(key) ?? null;
    const kept = this.#read(storage, key);
    let at = kept.findIndex((item) => item.id === this.#held.get(key));
    if (at < 0) at = kept.findIndex((item) => item.draft.text === draft?.text);
    const old = kept[at];
    if (draft === null) {
      if (old !== undefined) kept.splice(at, 1);
      this.#store(storage, key, kept);
      this.#memory.delete(key);
      this.#held.delete(key);
      this.#conflicts.delete(key);
      return;
    }
    if (old !== undefined && (old.draft.revision === draft.revision || old.draft.text === draft.text)) {
      kept.splice(at, 1);
    } else if (kept.length > 0) this.#conflicts.add(key);
    if (kept.length >= LIMITS.keptDrafts || draft.text.length > LIMITS.draftChars) throw new Error("over limit");
    const id = crypto.randomUUID();
    this.#store(storage, key, [...kept, { id, draft }]);
    this.#held.set(key, id);
  }

  #store(storage: DraftStorage, key: string, kept: Kept[]): void {
    if (kept.length === 0) storage.removeItem(`studio.draft.v1/${key}`);
    else storage.setItem(`studio.draft.v1/${key}`, JSON.stringify(kept));
  }

  #read(storage: DraftStorage, key: string): Kept[] {
    const name = `studio.draft.v1/${key}`;
    const raw = storage.getItem(name);
    if (raw === null) return [];
    try {
      const value: unknown = JSON.parse(raw);
      const kept: Kept[] = [];
      for (const item of Array.isArray(value) ? value : [null]) {
        const { id, draft } = fieldsOf(item);
        const read = toDraft(draft);
        if (typeof id !== "string" || read === null) throw new Error("damaged");
        kept.push({ id, draft: read });
      }
      return kept;
    } catch {
      storage.setItem(`${name}.damaged`, raw); // Set aside, never overwritten by the next save.
      storage.removeItem(name);
      return [];
    }
  }
}

type Request = Extract<ClientFrame, { req: string }>;
type Reply = Extract<HostFrame, { req: string }>;
type Waiter = { resolve: () => void; reject: (error: StudioError) => void };
type Parts = { cursor: string; total: number; next: number; size: number; rows: Change[] };
type Link = {
  socket: SocketLike;
  epoch: string | null;
  door: "person" | "frame" | null;
  history: boolean;
  followup: boolean;
  queue: boolean;
  apps: boolean;
  layout: boolean;
  cursor: string | null;
  acked: string | null;
  parts: Parts | null;
  pending: Map<string, { settle: (reply: Reply) => void; lost: () => void }>;
  cancel: () => void;
};

export class Session {
  readonly port: Port;
  readonly #deps: SessionDeps;
  readonly #url: string | null;
  readonly #client = crypto.randomUUID();
  readonly #drafts: Drafts;
  readonly #listeners = new Set<(view: View) => void>();
  readonly #tables = {
    repo: new Table(readRepo), route: new Table(readRoute), task: new Table(readTask), layouts: new Table(readLayout),
    trays: new Table(readTrays),
  };
  #view: View;
  #status: Status = "unpaired";
  #notice: string | null = null;
  #token: string | null = null;
  #proven = false;
  #attempts = 0;
  #cancelRetry: () => void = () => {};
  #link: Link | null = null;
  #waiters: Waiter[] = [];
  #lookups = 0;

  constructor(deps: SessionDeps) {
    this.#deps = deps;
    this.#url = socketUrl(deps.origin);
    this.#drafts = new Drafts(deps.storage, deps.later, () => this.#publish());
    this.#view = this.#compose();
    deps.voice.onchange = () => this.#publish();
    const token = this.#remembered((tab) => tab.getItem(PAIRING));
    // The view reports a failure, so its rejection needs no second report.
    if (token) void this.#connect(token).catch(() => {});
    this.port = Object.freeze<Port>({
      subscribe: (callback) => {
        this.#listeners.add(callback);
        callback(this.#view);
        return () => void this.#listeners.delete(callback);
      },
      connect: (token) => this.#connect(token),
      reconnect: () => this.#reconnect(),
      submit: (tag, payload, expect) => this.#submit(tag, payload, expect),
      press: (decision, subject) => this.#press(decision, subject),
      blob: (digest) => this.#blob(digest),
      files: (repo, base, filter) => this.#files(repo, base, filter),
      source: (repo, base, path) => this.#source(repo, base, path),
      request: (task, revision) => this.#earlier(task, revision),
      apps: () => this.#apps(),
      draft: (key) => this.#drafts.get(key),
      save: (key, draft) => this.#drafts.save(key, draft),
      allowMic: () => deps.voice.allowMic(),
      dictate: () => deps.voice.dictate(),
      stopDictation: () => deps.voice.stop(),
    });
  }

  flush(): void {
    this.#drafts.flush();
  }

  dispose(): void {
    this.#drafts.flush();
    this.#listeners.clear();
    this.#cancelRetry();
    this.#detach(offline());
  }

  #compose(): View {
    const { repo, route, task, layouts, trays } = this.#tables;
    const notice = [this.#notice, this.#drafts.notice].filter((part) => part !== null).join(" ");
    return Object.freeze({
      status: this.#status, notice: notice === "" ? null : notice,
      repos: repo.rows, routes: route.rows, tasks: task.rows, voice: this.#deps.voice.view,
      apps: this.#status === "online" && this.#link?.door === "person" && this.#link.apps,
      ...(this.#status === "online" && this.#link?.layout ? { layouts: layouts.rows } : {}),
      ...(trays.rows.length > 0 ? { trays: trays.rows } : {}),
      followup: this.#status === "online" && this.#link?.door === "person" && this.#link.followup,
      queue: this.#status === "online" && this.#link?.door === "person" && this.#link.queue,
    });
  }

  /** Reports whether every listener took the view. A listener that threw has not shown it. */
  #publish(): boolean {
    this.#view = this.#compose();
    let shown = true;
    for (const listener of [...this.#listeners]) {
      try {
        listener(this.#view);
      } catch (error) {
        shown = false;
        this.#deps.report(error);
      }
    }
    return shown;
  }

  #show(status: Status, notice: string | null): boolean {
    this.#status = status;
    this.#notice = notice;
    return this.#publish();
  }

  /** A browser that blocks the storage of a tab only costs the person another pairing. */
  #remembered<T>(use: (tab: DraftStorage) => T): T | null {
    try {
      return this.#deps.tab === null ? null : use(this.#deps.tab);
    } catch {
      return null;
    }
  }

  #forget(): void {
    this.#token = null;
    this.#proven = false;
    this.#remembered((tab) => tab.removeItem(PAIRING));
  }

  #hello(token: string): string {
    return encodeClient({ t: "hello", proto: 1, build: BUILD, client: this.#client, token });
  }

  #connect(token: string): Promise<void> {
    const trimmed = token.trim();
    try {
      this.#hello(trimmed);
    } catch {
      return Promise.reject(new StudioError("invalid_token", "That pairing code is not valid. Copy it again."));
    }
    this.#token = trimmed;
    this.#proven = false;
    this.#attempts = 0;
    return this.#dial();
  }

  #reconnect(): Promise<void> {
    if (this.#token === null) return Promise.reject(new StudioError("unpaired", "Enter the pairing code first."));
    if (this.#link === null) return this.#dial();
    return this.#status === "online" ? Promise.resolve() : this.#wait();
  }

  #wait(): Promise<void> {
    return new Promise((resolve, reject) => void this.#waiters.push({ resolve, reject }));
  }

  #dial(): Promise<void> {
    this.#cancelRetry();
    this.#detach(new StudioError("superseded", "A newer connection attempt replaced this one."));
    const token = this.#token;
    if (this.#url === null || token === null) {
      const error = new StudioError("insecure", "Open Studio over HTTPS or at http://127.0.0.1 to connect.");
      this.#token = null;
      this.#show("unpaired", error.message);
      return Promise.reject(error);
    }
    const done = this.#wait();
    let socket: SocketLike;
    try {
      socket = this.#deps.open(this.#url);
    } catch {
      this.#drop(new StudioError("unreachable", "The browser could not open a connection to the host."), true);
      return done;
    }
    const link: Link = {
      socket, epoch: null, door: null, history: false, apps: false, followup: false, queue: false, layout: false,
      cursor: null, acked: null, parts: null,
      pending: new Map(), cancel: () => {},
    };
    this.#link = link;
    socket.onopen = () => this.#guard(link, () => socket.send(this.#hello(token)));
    socket.onmessage = (event) => this.#guard(link, () => this.#receive(link, event.data));
    socket.onclose = () => this.#guard(link, () => this.#ended(link));
    socket.onerror = () => this.#guard(link, () => this.#ended(link));
    this.#touch(link);
    this.#show("connecting", this.#proven ? "Reconnecting. Shown work may be out of date." : null);
    return done;
  }

  /** Runs work only for the current connection, so an abandoned socket can change nothing. */
  #guard(link: Link, work: () => void): void {
    if (this.#link !== link) return;
    try {
      work();
    } catch (error) {
      const known = error instanceof StudioError ? error : damaged();
      if (this.#link === link) this.#drop(known, known.code !== "protocol");
    }
  }

  #touch(link: Link): void {
    link.cancel();
    link.cancel = this.#deps.later(() => this.#guard(link, () => this.#ended(link)), LIMITS.connectMs);
  }

  #ended(link: Link): void {
    this.#drop(link.epoch === null
      ? new StudioError("unreachable", "The host could not be reached. Check that it is running, then reconnect.")
      : new StudioError("offline", "The connection to the host ended. Shown work may be out of date."), true);
  }

  #drop(error: StudioError, retry: boolean): void {
    this.#detach(error);
    if (retry && this.#proven) {
      const delay = Math.min(LIMITS.retryMaxMs, LIMITS.retryMs * 2 ** Math.min(this.#attempts++, 10));
      // The view already reports a failed retry, so its rejection needs no second report.
      this.#cancelRetry = this.#deps.later(() => void this.#dial().catch(() => {}), delay * (0.5 + Math.random() / 2));
    }
    this.#show(this.#token === null ? "unpaired" : "offline", error.message);
  }

  #detach(error: StudioError): void {
    const link = this.#link;
    this.#link = null;
    if (link !== null) {
      link.cancel();
      const { socket } = link;
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try {
        socket.close();
      } catch { /* It was already closed. */ }
      for (const pending of [...link.pending.values()]) pending.lost();
    }
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  #receive(link: Link, data: unknown): void {
    if (typeof data !== "string") throw damaged(); // Audio is never negotiated here.
    const frame = decodeHost(data);
    if (this.#status !== "online") this.#touch(link);
    if (link.epoch === null) {
      if (frame.t === "welcome") {
        link.epoch = frame.epoch;
        link.door = frame.door;
        const proven = (name: string) => frame.capabilities.some(({ id, state }) => id === name && state === "proven");
        link.history = proven(HISTORY);
        link.followup = proven(FOLLOWUP);
        link.queue = proven(QUEUE);
        link.apps = proven(APPS);
        link.layout = link.door === "person" && proven(LAYOUT);
        return;
      }
      if (frame.t !== "refused" || frame.req !== HELLO_REQUEST) throw damaged();
      if (frame.code === "unauthenticated" || frame.code === "forbidden") {
        this.#forget();
      }
      return this.#drop(refusal(frame), frame.code !== "unsupported_version");
    }
    switch (frame.t) {
      case "welcome":
        throw damaged();
      case "snapshot":
        return this.#snapshot(link, frame, data.length);
      case "delta":
        if (link.parts !== null || frame.epoch !== link.epoch || frame.from !== link.cursor) throw gap();
        return this.#install(link, frame.to, frame.changes, false);
      case "resync":
        link.parts = null;
        link.cursor = null;
        this.#touch(link);
        this.#show("connecting", "Catching up with the host. Shown work may be out of date.");
        return;
      default:
        link.pending.get(frame.req)?.settle(frame); // A reply nobody awaits any more is ignored.
    }
  }

  #snapshot(link: Link, frame: Extract<HostFrame, { t: "snapshot" }>, size: number): void {
    const parts = frame.part === 0
      ? { cursor: frame.cursor, total: frame.parts, next: 0, size: 0, rows: [] }
      : link.parts;
    if (
      parts === null || frame.epoch !== link.epoch || frame.part !== parts.next ||
      frame.parts !== parts.total || frame.cursor !== parts.cursor
    ) throw gap();
    parts.next++;
    parts.size += size;
    if (parts.size > LIMITS.snapshotChars) throw tooLarge();
    parts.rows.push(...frame.rows);
    link.parts = parts.next < parts.total ? parts : null;
    if (link.parts === null) this.#install(link, parts.cursor, parts.rows, true);
  }

  /** Validates everything, installs it, shows it, and only then acknowledges the cursor. */
  #install(link: Link, cursor: string, changes: readonly Change[], fresh: boolean): void {
    const commits = Object.entries(this.#tables).map(([name, table]) =>
      table.stage(name === "layouts" && !link.layout ? [] : changes.filter((change) => change.table === name), fresh));
    for (const commit of commits) commit();
    link.cursor = cursor;
    if (this.#status !== "online") {
      this.#proven = true;
      this.#remembered((tab) => tab.setItem(PAIRING, this.#token ?? ""));
      this.#drafts.allow(link.door === "person");
      link.cancel();
      link.cancel = this.#deps.later(() => { this.#attempts = 0; }, LIMITS.stableMs);
    }
    const shown = this.#show("online", null);
    if (this.#link !== link) return; // A listener replaced the connection.
    if (shown) {
      link.socket.send(encodeClient({ t: "ack", cursor }));
      link.acked = cursor;
    }
    for (const waiter of this.#waiters.splice(0)) waiter.resolve();
  }

  #request(frame: Request): Promise<Reply> {
    const link = this.#link;
    if (link === null || link.epoch === null) return Promise.reject(offline());
    if (link.pending.size >= LIMITS.pending) return Promise.reject(busy());
    let body: string;
    try {
      body = encodeClient(frame);
    } catch {
      return Promise.reject(invalid());
    }
    return new Promise((resolve, reject) => {
      const close = () => {
        cancel();
        link.pending.delete(frame.req);
      };
      const lost = () => {
        close();
        reject(frame.t === "submit" || frame.t === "press"
          ? unknownOutcome()
          : new StudioError("offline", "The host did not finish sending this. Open it again."));
      };
      const cancel = this.#deps.later(lost, LIMITS.replyMs);
      link.pending.set(frame.req, {
        lost,
        settle: (reply) => {
          close();
          if (reply.t === "refused") reject(refusal(reply));
          else resolve(reply);
        },
      });
      try {
        link.socket.send(body);
      } catch {
        close();
        reject(offline());
      }
    });
  }

  async #effect(frame: Extract<ClientFrame, { t: "submit" | "press" }>, task: string | null): Promise<Accepted> {
    const reply = await this.#request(frame);
    if (reply.t !== "accepted" || (task !== null && reply.run !== task)) throw unknownOutcome();
    return { task: reply.run, seq: reply.seq };
  }

  async #submit(tag: string, payload: Json, expect?: Subject): Promise<Accepted> {
    if (tag === LAYOUT) return this.#saveLayout(payload, expect);
    if (tag === "task.suggest") throw invalid(); // Only the focused voice frame may suggest a view.
    const command = readCommand(tag, payload, expect);
    if (command === null) throw invalid();
    // Stop may use an old page, because a race must not keep work alive.
    if (this.#status !== "online" && command.t !== "stop") throw offline();
    const objection = this.#objection(command);
    if (objection !== null) throw objection;
    const frame = { t: "submit" as const, req: crypto.randomUUID(), tag, payload };
    return this.#effect(expect === undefined ? frame : { ...frame, expect }, expect?.task ?? null);
  }

  /** Layout changes do not start work or consume a turn, even with a follow-up queued. */
  async #saveLayout(payload: Json, expect?: Subject): Promise<Accepted> {
    const link = this.#link;
    if (link === null || this.#status !== "online") throw offline();
    if (link.door !== "person") throw new StudioError("forbidden", "Only a person can save a task view.");
    if (!link.layout) throw new StudioError("unknown_tag", "This host does not support task views.");
    if (!expect || typeof expect.task !== "string" || !count(expect.revision) || expect.revision === 0 ||
        Object.keys(expect).length !== 2 || !payload || typeof payload !== "object" || Array.isArray(payload) ||
        Object.keys(payload).length !== 2 || !count(payload.version) || !layoutBlocks(payload.blocks)) throw invalid();
    const task = this.#tables.task.rows.find(({ id }) => id === expect.task);
    const layout = this.#tables.layouts.rows.find(({ id }) => id === expect.task);
    if (link.parts !== null || link.cursor === null || link.acked !== link.cursor ||
        task?.revision !== expect.revision || (layout?.rev ?? 0) !== payload.version) throw changed();
    return this.#effect({ t: "submit", req: crypto.randomUUID(), tag: LAYOUT, payload, expect }, expect.task);
  }

  /** Checks the command against the rows on screen. The host still decides. */
  #objection(command: Command): StudioError | null {
    const { repo: repos, route: routes, task: tasks } = this.#tables;
    if (command.t === "followup" && !this.#view.followup) {
      return new StudioError("unknown_tag", "This host does not accept follow-ups.");
    }
    if ((command.t === "queue" || command.t === "unqueue" || command.t === "replace_queued") && !this.#view.queue) {
      return new StudioError("unknown_tag", "This host does not support queued follow-ups.");
    }
    if ("route" in command) {
      const route = routes.rows.find((row) => row.id === command.route);
      if (route === undefined || !route.ready || (route.role !== "build" && route.role !== "ui")) {
        return new StudioError("unavailable", "That model is not available for this work. Choose another.");
      }
    }
    if (command.t === "start") {
      if (command.branch !== AUTO_BRANCH) return invalid();
      const repo = repos.rows.find((row) => row.id === command.repo);
      return repo !== undefined && repo.ready && repo.base === command.base ? null : changed();
    }
    const task = tasks.rows.find((row) => row.id === command.task);
    if (task === undefined) return new StudioError("not_found", "That task is no longer on this host.");
    if (command.t === "stop") return null;
    if (command.revision !== task.revision) return changed();
    if (command.t === "unqueue") return task.queued?.id === command.ticket ? null : changed();
    if (command.t === "replace_queued") {
      if (task.queued?.id !== command.ticket || task.queued.held) return changed();
    } else if (task.queued && command.t !== "deny") {
      return new StudioError("queue_pending", "Remove the queued follow-up first.");
    }
    if (command.t === "followup" || command.t === "queue" || command.t === "replace_queued") {
      if (task.stopRequested || task.phase === "applied" || task.decision || task.phase === "unknown" ||
          task.runs.some(run => run.flow === "apply") || command.route !== task.plan.route.id) return changed();
      if (command.t !== "followup") {
        if (!["starting", "working", "checking"].includes(task.phase)) {
          return new StudioError("nothing_running", "This work has finished. Review it before sending a follow-up.");
        }
        if (task.problem || !task.runs.some(run => !run.withdrawn && run.revision === task.revision) ||
            task.proofs.some(proof => proof.verdict === "failed" || proof.verdict === "consistent") ||
            !repos.rows.some(repo => repo.id === task.plan.repo && repo.ready && repo.base === task.plan.base) ||
            !routes.rows.some(route => route.id === command.route && route.provider === task.plan.route.provider)) return changed();
      }
      if (/\[Source\s|·\s*[A-Za-z0-9][\w.:-]*@[0-9a-f]{40}/.test(command.text) ||
          !within(task.text + "\n\nFollow-up:\n" + command.text, LIMITS.requestBytes)) return invalid();
    }
    const current = (!("candidate" in command) || command.candidate === task.candidate?.digest) &&
      (!("decision" in command) || command.decision === task.decision?.id) &&
      (!("branch" in command) || command.branch === task.branch);
    return current ? null : changed();
  }

  async #press(decision: string, subject: string): Promise<Accepted> {
    const task = this.#approvable(decision, subject);
    // Recomputing the digest proves that the approval covers exactly the row on screen.
    if (await sha256(encoder.encode(canonical(applySubject(task, decision)))) !== subject) throw changed();
    if (this.#approvable(decision, subject) !== task) throw changed();
    return this.#effect({ t: "press", req: crypto.randomUUID(), decision, subject }, task.id);
  }

  #approvable(decision: string, subject: string): TaskRow {
    const link = this.#link;
    if (link === null || this.#status !== "online") throw offline();
    if (link.door !== "person") {
      throw new StudioError("forbidden", "This connection cannot approve changes. Pair as a person first.");
    }
    if (link.parts !== null || link.cursor === null || link.acked !== link.cursor) throw changed();
    const task = this.#tables.task.rows.find((row) => row.decision?.id === decision);
    if (task === undefined || task.decision?.subject !== subject || task.blocked !== null) throw changed();
    return task;
  }

  async #files(repo: string, base: string, filter: string): Promise<{ paths: string[]; more: boolean }> {
    if (!within(filter, LIMITS.filterBytes)) {
      throw new StudioError("over_limit", "This filter is too long. Use fewer letters.");
    }
    const current = () => this.#requireBase(repo, base);
    return this.#lookup("repo.files", { repo, base, filter }, LIMITS.paths, current, async (rows, next) => {
      if (rows.length > LIMITS.paths || (next !== undefined && next !== "more")) throw unreadable();
      return { paths: await Promise.all(rows.map((row) => pathOf(row, "file", 1))), more: next === "more" };
    });
  }

  async #source(repo: string, base: string, path: string): Promise<string> {
    if (!isPath(path)) throw new StudioError("invalid_payload", "This is not a file in the repository.");
    const current = () => this.#requireBase(repo, base);
    return this.#lookup("repo.text", { repo, base, path }, 1, current, async (rows, next) => {
      const [row] = rows;
      if (row === undefined || rows.length > 1 || next !== undefined) throw unreadable();
      if (await pathOf(row, "source", 2) !== path) throw unreadable();
      const { text } = row.row;
      if (typeof text !== "string" || text.includes("\0") || !within(text, LIMITS.sourceBytes)) throw unreadable();
      return text;
    });
  }

  /**
   * Reads one earlier request. A newer revision does not outdate the answer, because the text of a
   * revision never changes. Another connection or a task that is gone does.
   */
  async #earlier(task: string, revision: number): Promise<string | null> {
    if (!count(revision) || revision < 1) throw invalid();
    const link = this.#link;
    const current = () => {
      if (link === null || this.#link !== link) throw offline();
      if (!link.history) throw new StudioError("unknown_tag", "This host does not keep earlier requests.");
      const row = this.#tables.task.rows.find(({ id }) => id === task);
      if (row === undefined) throw new StudioError("not_found", "That task is no longer on this host.");
      if (revision > row.revision) throw new StudioError("not_found", "This task does not have that request.");
    };
    return this.#lookup("task.request", { task, revision }, 1, current, async (rows, next) => {
      if (rows.length > 1 || next !== undefined) throw unreadable();
      const [found] = rows;
      if (found === undefined) return null;
      const { table, id, rev, row } = found;
      if (table !== "request" || id !== task || rev !== revision) throw unreadable();
      const { text } = row;
      if (row.revision !== revision || Object.keys(row).length !== 2) throw unreadable();
      if (typeof text !== "string" || text.trim() === "" || !within(text, LIMITS.requestBytes)) throw unreadable();
      return text;
    });
  }

  /** Reads the installed views. Only the connection that was asked can answer, and only while it is online. */
  async #apps(): Promise<readonly AppView[]> {
    const link = this.#link;
    const current = () => {
      if (link === null || this.#link !== link || this.#status !== "online") throw offline();
      if (!link.apps) throw new StudioError("unknown_tag", "This host has no installed views.");
    };
    return this.#lookup("studio.views", {}, 1, current, async (rows, next) => readApps(rows, next));
  }

  /** Asks once. An answer counts only while the check that allowed the question still passes. */
  async #lookup<T>(
    query: "repo.files" | "repo.text" | "task.request" | "studio.views",
    args: JsonObject, limit: number, current: () => void,
    read: (rows: readonly Row[], next: string | undefined) => Promise<T>,
  ): Promise<T> {
    const link = this.#link;
    if (link === null || this.#status !== "online") throw offline();
    if (link.door !== "person") {
      throw new StudioError("forbidden", "Only a person can read this. Pair as a person first.");
    }
    current();
    if (this.#lookups >= LIMITS.lookups) throw busy();
    this.#lookups++;
    try {
      const reply = await this.#request({ t: "read", req: crypto.randomUUID(), query, args, limit });
      if (reply.t !== "rows") throw unreadable();
      const found = await read(reply.rows, reply.next);
      current();
      return found;
    } finally {
      this.#lookups--;
    }
  }

  #requireBase(id: string, base: string): void {
    const repo = this.#tables.repo.rows.find((row) => row.id === id);
    if (repo === undefined || !repo.ready) throw new StudioError("unavailable", "This repository is not ready.");
    if (repo.base !== base) throw changed();
  }

  async #blob(digest: string): Promise<string> {
    const unverified = () => new StudioError("unverified", "This content did not match its digest, so it is not shown.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let last = false; !last;) {
      const reply = await this.#request({
        t: "blob", req: crypto.randomUUID(), digest, offset: size, length: MAX_BLOB_BYTES,
      });
      if (reply.t !== "blobPart" || reply.offset !== size) throw unverified();
      const bytes = Uint8Array.from(atob(reply.bytes), (unit) => unit.charCodeAt(0));
      chunks.push(bytes);
      size += bytes.length;
      last = reply.last;
      if (size > LIMITS.blobBytes) throw new StudioError("over_limit", "This content is too large to show here.");
    }
    const whole = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      whole.set(chunk, offset);
      offset += chunk.length;
    }
    if (await sha256(whole) !== digest) throw unverified();
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(whole);
    } catch {
      throw new StudioError("not_text", "This content is not text, so it is not shown.");
    }
  }
}
