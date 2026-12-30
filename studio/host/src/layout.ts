/**
 * How a person wants to see one task. A view names the blocks of protocol/APPS.md in an order, and nothing else.
 * This module is pure and synchronous. It decides and catalog.ts stores.
 *
 *   const command = readLayoutCommand("task.layout", { version: 0, blocks: "proofs,changes" }, { task, revision })
 *   const next = arrange(stored, revision, command, { door, actor })
 *
 * Two commands, and neither starts, stops or changes work
 * - `task.layout` saves a view. Only the person may send it. `version` is the `rev` of the view that they saw, or 0
 *   while there is none, so two windows never overwrite each other silently. Undo saves `previous`, a reset saves "",
 *   and dismissing a suggestion saves `blocks` again.
 * - `task.suggest` proposes a view and changes nothing that is shown. Only the voice frame may send it, and one
 *   suggestion waits at a time. The person uses or dismisses it with `task.layout`.
 *
 * The row
 * - It has a table of its own, so a task, its `rev` and its history stay exactly as they are. A host without this
 *   module leaves the table alone, and a client without it ignores the rows.
 * - It belongs to the task and not to one revision, so a view and a suggestion outlive every correction.
 * - Without a row the view is the default with version 0. A row is never removed.
 * - It is for the person alone. No frame ever receives it, and a refusal never repeats it.
 */
import { isCommand, TAG_PREFIX } from "./domain.ts";
import type { Subject } from "./wire.ts";

/** A host with this capability takes both commands and publishes the table. */
export const LAYOUT_CAPABILITY = "task.layout";
export const LAYOUT_TABLE = "layouts";
/** The one frame that may suggest a view. It equals VOICE_ACTOR, and a test holds the two together. */
export const SUGGESTER = "voice";
/** Everything that a view can show. The order here means nothing. */
export const BLOCKS = ["request", "branch", "runs", "proofs", "changes", "evidence", "activity"] as const;
/** No valid view is longer, because no block repeats. */
const MAX_LENGTH = BLOCKS.join(",").length;

/** The stored and the published row. "" is the default view. */
export type Layout = {
  id: string;
  /** Counts accepted commands. It is also the wire `rev`. */
  rev: number;
  blocks: string;
  /** What `blocks` held before its last change, or null while it never changed. */
  previous: string | null;
  suggestion: string | null;
};
export type LayoutCommand =
  | { t: "layout"; task: string; revision: number; version: number; blocks: string }
  | { t: "suggest"; task: string; revision: number; blocks: string };
/** Who sent a command. Both facts come from the authenticated connection and never from a payload. */
export type Sender = { door: "person" | "frame"; actor: string };
export type LayoutStep =
  | { ok: true; layout: Layout }
  | { ok: false; code: "forbidden" | "stale_subject" | "busy" };

const DEFAULT = { rev: 0, blocks: "", previous: null, suggestion: null } as const;

function hasExactly(value: unknown, ...names: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}

/** The domain owns the rules for an id and a positive count. Stop is the command that holds nothing else. */
const isSubject = (task: unknown, revision: unknown): boolean => isCommand({ t: "stop", task, revision });
const isVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

/** 1 to 7 different blocks with a comma between them. Each view has exactly one spelling. */
export function isBlocks(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_LENGTH) return false;
  const names = value.split(",");
  return new Set(names).size === names.length && names.every((name) => BLOCKS.some((block) => block === name));
}
const isView = (value: unknown): value is string => value === "" || isBlocks(value);

export function isLayout(value: unknown): value is Layout {
  return hasExactly(value, "id", "rev", "blocks", "previous", "suggestion") &&
    isSubject(value.id, value.rev) && isView(value.blocks) &&
    (value.previous === null || isView(value.previous)) &&
    (value.suggestion === null || isBlocks(value.suggestion));
}

export function isLayoutCommand(value: unknown): value is LayoutCommand {
  if (hasExactly(value, "t", "task", "revision", "version", "blocks")) {
    return value.t === "layout" && isSubject(value.task, value.revision) && isVersion(value.version) &&
      isView(value.blocks);
  }
  return hasExactly(value, "t", "task", "revision", "blocks") && value.t === "suggest" &&
    isSubject(value.task, value.revision) && isBlocks(value.blocks);
}

/** Joins the parts of a submit frame, as `readCommand` does. The payload may not restate t, task or revision. */
export function readLayoutCommand(tag: string, payload: unknown, expect?: Subject): LayoutCommand | null {
  if (!tag.startsWith(TAG_PREFIX) || typeof payload !== "object" || payload === null) return null;
  if (["t", "task", "revision"].some((key) => Object.hasOwn(payload, key))) return null;
  const command: unknown = { ...payload, ...expect, t: tag.slice(TAG_PREFIX.length) };
  return isLayoutCommand(command) ? command : null;
}

/**
 * Decides one command. `layout` is the stored row of the task or null, and `revision` is the current one of the
 * task. A refusal changes nothing, and the row passed in is never modified.
 */
export function arrange(layout: Layout | null, revision: number, command: LayoutCommand, sender: Sender): LayoutStep {
  const { blocks, previous, rev, suggestion } = layout ?? DEFAULT;
  const isAllowed = command.t === "layout"
    ? sender.door === "person"
    : sender.door === "frame" && sender.actor === SUGGESTER;
  if (!isAllowed) return { ok: false, code: "forbidden" };
  if (command.revision !== revision) return { ok: false, code: "stale_subject" };
  const next = { id: command.task, rev: rev + 1 };
  if (command.t === "suggest") {
    return suggestion === null
      ? { ok: true, layout: { ...next, blocks, previous, suggestion: command.blocks } }
      : { ok: false, code: "busy" };
  }
  if (command.version !== rev) return { ok: false, code: "stale_subject" };
  // Saving the same view only answers a suggestion, so it must not use up the way back.
  const isChanged = command.blocks !== blocks;
  return {
    ok: true,
    layout: { ...next, blocks: command.blocks, previous: isChanged ? blocks : previous, suggestion: null },
  };
}
