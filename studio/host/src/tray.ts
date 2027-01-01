/**
 * Context that a person attaches to one message. protocol/TRAY.md explains the rules to people.
 * This module is pure and synchronous. It decides, catalog.ts stores and enact.ts shows the text to a model.
 *
 *   const split = splitTray(frame.tag, frame.payload)      // the command without its attachment
 *   const digest = trays.keep(trayText(split.tray))        // the whole attachment as one stored text
 *   const next = carry(held, before, after, summaryOf(split.tray, digest))
 *
 * What an attachment is
 * - It travels beside the words of a message and never inside them, so the words keep their own limit.
 * - Its text is data. Nothing here or later looks for a source reference in it, so a quoted one opens no file,
 *   narrows nothing and refuses nothing. What a model may edit still comes from the settings and the words alone.
 * - A client sends the text and never a digest. The host names every stored attachment itself, so nobody can point
 *   at a text that they did not send.
 *
 * The row
 * - It has a table of its own, as the views of layout.ts do, so a task, its `rev` and its history stay as they are.
 *   A client without this module ignores the rows.
 * - It only grows. An attachment belongs to the revision that it came with and goes along with every later one.
 * - It names what was attached. The text itself is read by digest, like a diff or a log.
 */
import { isCommand, type Launch, TAG_PREFIX, type Task } from "./domain.ts";
import { canonical } from "./wire.ts";

/** A host with this capability takes `tray` on the three tags below and publishes the table. */
export const TRAY_CAPABILITY = "task.tray";
export const TRAY_TABLE = "trays";

export const TRAY_LIMITS = {
  /**
   * One attachment as canonical JSON. The longest words need at most 96 KiB on the wire, so both always fit in one
   * frame of 256 KiB.
   */
  bytes: 128 * 1024,
  /** What a Tray can hold, which is 256 files and 64 texts. */
  entries: 320,
  /** Attachments of one task, including one that waits. */
  sent: 16,
  /** All attachments of one task together. They go into every later prompt. */
  totalBytes: 512 * 1024,
  pathBytes: 512,
  labelBytes: 160,
  /** How many entries a row names. The text names all of them. */
  names: 8,
} as const;

export type TrayRefusal = "tray_denied" | "tray_full";
/**
 * What a person is told when an attachment cannot go. The catalog and the server both take the words from here, because
 * a code that the server does not know reaches the person as `unavailable`, and trying again never helps with these.
 */
export const TRAY_DETAILS: Readonly<Record<TrayRefusal, string>> = {
  tray_denied: "A file in the Tray cannot go to a model under your settings. Exclude it, then send again.",
  tray_full: "This task already carries as much attached context as it can. Send without the Tray, or start new work.",
};

const ROLES = { editable: "Editable", reference: "Reference", signatures: "Signatures" } as const;
const KINDS = { rule: "Rule", note: "Note", item: "Item", other: "Context" } as const;

export type TrayFile = { kind: "file"; role: keyof typeof ROLES; path: string; text: string };
export type TrayBlock = { kind: keyof typeof KINDS; label: string; text: string };
export type TrayEntry = TrayFile | TrayBlock;
/** The order is the order in which a model reads the entries. */
export type Tray = { version: 1; entries: TrayEntry[] };

/** What the row says about one attachment. `bytes` counts the stored text. */
export type TraySummary = { digest: string; bytes: number; files: number; blocks: number; names: string[] };
/** `revision` is the one that the attachment came with. */
export type SentTray = TraySummary & { revision: number };
/** `ticket` names the waiting message that this belongs to. */
export type WaitingTray = TraySummary & { ticket: string };
/** The stored and the published row. `rev` counts its changes and says nothing about the task. */
export type TrayRow = { id: string; rev: number; sent: SentTray[]; queued: WaitingTray | null };

/** The host side of an attachment. See `openEnactment` for the rules behind `allows`. */
export interface TrayStore {
  /** Makes the text durable before it returns, and answers with its SHA-256. */
  readonly keep: (text: string) => string;
  readonly read: (digest: string) => string | null;
  /** True when a model may read this file of this repository under the person's settings. */
  readonly allows: (repo: string, file: TrayFile) => boolean;
}

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;
const DIGEST = /^[0-9a-f]{64}$/;
/** Controls and the invisible marks that can make a name read as something else. */
const UNSAFE = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
/** Everything else replaces the request or answers a decision, and neither brings context. */
const CARRIERS: ReadonlySet<string> = new Set(["start", "followup", "queue"].map((name) => `${TAG_PREFIX}${name}`));

function hasExactly(value: unknown, ...names: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

/** One line that shows completely and holds nothing invisible. */
const isLabel = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value.trim() === value && value.isWellFormed() && !UNSAFE.test(value) &&
  bytesOf(value) <= TRAY_LIMITS.labelBytes;

/** A relative path inside the repository with one spelling. Whether a model may read the file is decided by `allows`. */
const isTrayPath = (value: unknown): value is string =>
  typeof value === "string" && value.isWellFormed() && !UNSAFE.test(value) && !value.includes("\\") &&
  bytesOf(value) <= TRAY_LIMITS.pathBytes &&
  value.split("/").every((part) => part !== "" && !part.startsWith(".") && part.trim() === part);

const isBody = (value: unknown): value is string =>
  typeof value === "string" && value.isWellFormed() && !value.includes("\0");

function isEntry(value: unknown): value is TrayEntry {
  if (hasExactly(value, "kind", "role", "path", "text")) {
    return value.kind === "file" && typeof value.role === "string" && Object.hasOwn(ROLES, value.role) &&
      isTrayPath(value.path) && isBody(value.text);
  }
  return hasExactly(value, "kind", "label", "text") && typeof value.kind === "string" &&
    Object.hasOwn(KINDS, value.kind) && isLabel(value.label) && isBody(value.text);
}

const isFile = (entry: TrayEntry): entry is TrayFile => entry.kind === "file";

/** A complete attachment. A digest, a reference or any other field in place of a text fails. */
export function isTray(value: unknown): value is Tray {
  if (!hasExactly(value, "version", "entries") || value.version !== 1 || !Array.isArray(value.entries)) return false;
  const entries: unknown[] = value.entries;
  if (entries.length === 0 || entries.length > TRAY_LIMITS.entries || !entries.every(isEntry)) return false;
  // Two texts for one path would leave open which of them the person meant.
  const paths = entries.filter(isFile).map(({ path }) => path);
  return new Set(paths).size === paths.length && bytesOf(canonical(value)) <= TRAY_LIMITS.bytes;
}

/**
 * Takes the attachment out of a submit payload, so the rest reads exactly as it did before attachments existed.
 * Null means that the payload holds one that is damaged, too large or does not belong to this tag.
 */
export function splitTray(tag: string, payload: unknown): { rest: unknown; tray: Tray | null } | null {
  if (typeof payload !== "object" || payload === null || !Object.hasOwn(payload, "tray")) return { rest: payload, tray: null };
  const { tray, ...rest } = payload as Record<string, unknown>;
  return CARRIERS.has(tag) && isTray(tray) ? { rest, tray } : null;
}

/**
 * The one stored text of an attachment. It always starts with a brace. The evidence store also holds the notices
 * that prove what a person was told, and none of them does, so an attachment can never stand in for one.
 */
export const trayText = (tray: Tray): string => canonical(tray);

/** Reads a stored text again. Null means that it is no attachment. */
export function readTray(text: string): Tray | null {
  try {
    const value: unknown = JSON.parse(text);
    return isTray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Keeps the end, because that is the part of a path that tells two files apart. */
function shortened(name: string): string {
  if (bytesOf(name) <= TRAY_LIMITS.labelBytes) return name;
  let kept = "";
  for (const character of [...name].reverse()) {
    if (bytesOf(`…${character}${kept}`) > TRAY_LIMITS.labelBytes) break;
    kept = `${character}${kept}`;
  }
  return `…${kept.trimStart()}`;
}

export function summaryOf(tray: Tray, digest: string): TraySummary {
  const files = tray.entries.filter(isFile).length;
  return {
    digest, bytes: bytesOf(trayText(tray)), files, blocks: tray.entries.length - files,
    names: tray.entries.slice(0, TRAY_LIMITS.names).map((entry) => shortened(isFile(entry) ? entry.path : entry.label)),
  };
}

function isSummary(value: Record<string, unknown>): boolean {
  const { blocks, bytes, digest, files, names } = value;
  if (!isCount(files) || !isCount(blocks) || !isCount(bytes) || !Array.isArray(names)) return false;
  const entries = files + blocks;
  return typeof digest === "string" && DIGEST.test(digest) && bytes > 0 && bytes <= TRAY_LIMITS.bytes &&
    entries > 0 && entries <= TRAY_LIMITS.entries &&
    names.length === Math.min(entries, TRAY_LIMITS.names) && names.every(isLabel);
}
const SUMMARY = ["digest", "bytes", "files", "blocks", "names"] as const;
/** The domain owns the rules for an id and a positive count. Stop is the command that holds nothing else. */
const isSubject = (task: unknown, revision: unknown): boolean => isCommand({ t: "stop", task, revision });

const sizeOf = (sent: readonly TraySummary[], queued: TraySummary | null): { count: number; bytes: number } => {
  const all = queued === null ? sent : [...sent, queued];
  return { count: all.length, bytes: all.reduce((sum, { bytes }) => sum + bytes, 0) };
};
const fits = (sent: readonly TraySummary[], queued: TraySummary | null): boolean => {
  const { bytes, count } = sizeOf(sent, queued);
  return count <= TRAY_LIMITS.sent && bytes <= TRAY_LIMITS.totalBytes;
};

/** Validates a stored row, including the order of its revisions. */
export function isTrayRow(value: unknown): value is TrayRow {
  if (!hasExactly(value, "id", "rev", "sent", "queued") || !isSubject(value.id, value.rev)) return false;
  const { queued, sent } = value;
  const isSent = (item: unknown): item is SentTray =>
    hasExactly(item, ...SUMMARY, "revision") && isSubject(value.id, item.revision) && isSummary(item);
  const isWaiting = (item: unknown): item is WaitingTray =>
    hasExactly(item, ...SUMMARY, "ticket") && isSubject(item.ticket, 1) && isSummary(item);
  if (!Array.isArray(sent) || !sent.every(isSent) || !(queued === null || isWaiting(queued))) return false;
  return sent.every(({ revision }, at) => at === 0 || revision > (sent[at - 1]?.revision ?? 0)) && fits(sent, queued);
}

export type TrayStep = { ok: true; row: TrayRow | null } | { ok: false; code: "tray_full" };

/**
 * What becomes of the attachments of a task in the step that turned `before` into `after`. `brought` came with that
 * step. The answer is the row to show from now on, and it is `held` itself when nothing changed.
 *
 * - An attachment of a message that goes out at once belongs to the new revision.
 * - One of a waiting message waits under its ticket. It goes out with the message, leaves with it, and stays when the
 *   person only corrects the words.
 * - A revision keeps everything, because the person replaces the words and may not think of the rest.
 */
export function carry(held: TrayRow | null, before: Task | null, after: Task, brought: TraySummary | null): TrayStep {
  const past = held?.sent ?? [];
  const waited = held?.queued ?? null;
  let sent = past;
  // A ticket that the task does not know is from a message that another version of the host already handled.
  let queued = waited !== null && before?.queued?.id === waited.ticket ? waited : null;
  const isNew = after.queued !== undefined && after.queued.id !== before?.queued?.id;
  if (queued !== null && after.queued?.id !== queued.ticket) {
    const { ticket: _ticket, ...summary } = queued;
    if (after.revision > (before?.revision ?? 0)) sent = [...sent, { ...summary, revision: after.revision }];
    queued = after.queued === undefined ? null : { ...summary, ticket: after.queued.id };
  }
  if (brought !== null) {
    if (isNew && after.queued !== undefined) queued = { ...brought, ticket: after.queued.id };
    else sent = [...sent, { ...brought, revision: after.revision }];
    if (!fits(sent, queued)) return { ok: false, code: "tray_full" };
  }
  if (sent === past && queued === waited) return { ok: true, row: held };
  return { ok: true, row: { id: after.id, rev: (held?.rev ?? 0) + 1, sent, queued } };
}

/** Names the attachments that a model has to read for this launch. Without any the launch stays as it was. */
export function withTrays(launch: Launch, row: TrayRow | null): Launch {
  const isRead = launch.flow === "attempt" || launch.flow === "review";
  return isRead && row !== null && row.sent.length > 0
    ? { ...launch, tray: row.sent.map(({ digest }) => digest).join(",") }
    : launch;
}

/** A fence that is longer than every run of backticks in the text, so no text can close it early. */
function fenceFor(text: string): string {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

function framed(entry: TrayEntry): string {
  const [title, name] = entry.kind === "file" ? [ROLES[entry.role], entry.path] : [KINDS[entry.kind], entry.label];
  const fence = fenceFor(entry.text);
  const body = entry.text === "" || entry.text.endsWith("\n") ? entry.text : `${entry.text}\n`;
  return `${title}: ${name}\n${fence}\n${body}${fence}\n`;
}

/** What a model reads, oldest attachment first. */
export const describeTrays = (trays: readonly Tray[]): string =>
  trays.map(({ entries }, at) =>
    [`Attachment ${at + 1} of ${trays.length}`, "", ...entries.map(framed)].join("\n")).join("\n");
