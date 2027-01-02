/**
 * One local harness attached to one open workspace. It speaks the Model Context Protocol as JSON-RPC 2.0
 * over UTF-8 lines and offers a few plain tools on one repository, one base and one route.
 *
 *   const grant: Grant = {
 *     id: "grant-7", caller: "harness-1", repo: "orchard", base, route: "opus",
 *     may: ["start", "stop"], expiresAt: Date.now() + 3_600_000,
 *   };
 *   const revocation = new AbortController();
 *   const attachment = openAttachment({
 *     grant,
 *     client: workspace.frame(credential, grant.id),
 *     tasks: scopedTasks(() => workspace.service.view(), grant),
 *     signal: revocation.signal,
 *   });
 *   const reason = await attachment.serve(input, output);
 *
 * A harness then sends lines such as these.
 *
 *   {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"harness","version":"1"}}}
 *   {"jsonrpc":"2.0","method":"notifications/initialized"}
 *   {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"task__start","arguments":{"key":"unique-slugs-1","text":"Make project slugs unique"}}}
 *   {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"task__status","arguments":{}}}
 *
 * What the caller guarantees
 * - The peer is authenticated and a person approved this exact grant before the attachment is opened.
 * - Each connection gets its own attachment. A reconnect repeats the grant id, the caller, the frame
 *   credential and the client name, so a repeated key finds its first answer. A grant id is never reused.
 * - `input` and `output` are raw byte streams. `serve` owns them and closes both.
 *
 * What the harness can and cannot do
 * - It sees every task in its scope, including those a person started there. A task that a person moves
 *   to another route is out of reach at once.
 * - It cannot confirm or decline a branch, choose a repository, base, route or branch name, or reach
 *   settings, accounts, files or logs. Those tools do not exist here.
 * - `followup` is a permission of its own, and no other permission includes it. The harness sends only the
 *   new message. The host adds it to the request and never shows the harness what was asked before.
 * - `queue` and `unqueue` are two more, and `followup` includes neither. One message can wait for the running
 *   work of a task. The harness learns its id and whether it is held, and never its words, not even with `text`.
 * - Who has both of them can also replace that message. `task__queue` then takes its id as `ticket`, and the host swaps
 *   the two messages in one step or changes nothing. This is no permission of its own and no other tool.
 * - Who may follow up or queue also learns how many bytes the request can still take once that is little, or that it is
 *   full. No other access learns this, and the length of a queued message stays with the person.
 * - `suggest_view` is no permission. It exists only in a grant with a `focus`, and it only proposes which blocks a
 *   person sees of that task. The person uses or dismisses it, and the harness never learns the saved view.
 * - A `focus` also brings `changedFiles` to the status of that task. It says how many files the current change adds,
 *   modifies and deletes compared with the base, and never which ones. No permission brings it.
 * - While the current revision has no change, a `focus` can bring `priorChange` instead. It holds the revision of the
 *   earlier change that new work starts from and the same counts for it. It is a record and no result of this revision.
 * - `manualCloud` is no permission. Only `task__status` in a `focus` can hold it, after the person shared the exit code of
 *   one manual Cloud command for exactly the current change. It changes no count, and no other tool ever shows it.
 * - `cloudPaused` is no permission. A status or a wait holds it, always as true, while work of the current revision waits
 *   for Smithers Cloud. Either the work has not begun because Smithers Cloud did not choose it, or its result is saved here
 *   and not confirmed. The harness never learns which one. Only the person can let the task go on, so a wait ends at once
 *   and `nextStep` says what to ask of them.
 * - `receipts` is no permission either. A host that passes them lets the harness follow its queued message. An accepted
 *   `task__queue` then returns the `ticket` of that message, and a status can hold `lastQueue`, the last message that left
 *   the queue and how. `advanced` says that it made the next revision and not that a model received it.
 * - `task__status` without a name leaves out tasks whose branch was created. In a `focus` it does not, so the first call
 *   of a new conversation needs no arguments to find the one task. `after` pages by task id in both.
 * - The name in `clientInfo` is only a claim. It is ignored and never recorded as the model that ran.
 *
 * What goes on at the same time
 * - Messages are handled strictly one after another, except that one `task__wait` may stay open. Everything that
 *   arrives in the meantime is answered at once, so a correction or a stop never waits for it.
 * - A second wait does not queue up. It returns the status at once.
 * - `notifications/cancelled` with the exact id of the open wait ends it without an answer. That never reaches the
 *   task. No other request can be cancelled, and an unknown id or a malformed notification is ignored.
 * - No message is taken while an answer is on its way out. So a slow reader holds back new work, and at most two
 *   answers are in memory, one of them from the wait.
 *
 * Revocation closes the connection and stops new work. Work that the host already accepted continues, and
 * the person can stop it in Studio. An idle connection notices expiry at its next message.
 */
import { type Core, McpAdapter } from "@smthrs/app-core";
import { createHash } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { AUTO_BRANCH, type FrameClient, type Reply } from "./catalog.ts";
import type { CheckLimits } from "./checks.ts";
import type { ContextErrorCode } from "./context.ts";
import {
  continued, isCommand, isTask, LIMITS, type Phase, readCommand, TAG_PREFIX, type Task, TASK_TABLE, type TaskRow, taskRow,
} from "./domain.ts";
import { MERGE_MARKERS, type PriorChange } from "./enact.ts";
import type { FileCounts } from "./evidence.ts";
import { BLOCKS, isBlocks } from "./layout.ts";
import { DEPARTURES, type QueueReceipts } from "./queue-receipts.ts";
import { StoreError } from "./store.ts";
import type { JsonObject, Subject } from "./wire.ts";

/** Leaves room for the largest task text with every byte escaped. */
export const MAX_MESSAGE_BYTES = 128 * 1024;
export const PAGE_SIZE = 20;
/** The longest answer to one wait. It stays below the time after which common harnesses give up. */
export const WAIT_MS = 25_000;
/** How often a wait looks at its task. */
const POLL_MS = 100;
/** A higher exit code can come from a time limit, the shell or a signal, so it is no evidence. See cloud-check.ts. */
const MAX_CLOUD_EXIT = 123;
/** True for an exit code of a manual Cloud command that may be shared. */
export const isCloudExit = (code: unknown): code is number =>
  typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= MAX_CLOUD_EXIT;
/** What a person may allow in addition to reading status. Settings offer exactly these, so `suggest_view` stays out. */
export const PERMISSIONS = [
  "text", "start", "revise", "followup", "queue", "unqueue", "stop", "recheck", "propose",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export interface Grant {
  /** Scopes the keys of all changes, across every connection of this grant. */
  readonly id: string;
  /** The authenticated identity of the harness. It never comes from a message. */
  readonly caller: string;
  readonly repo: string;
  readonly base: string;
  readonly route: string;
  readonly may: readonly Permission[];
  /**
   * The id of the only task in reach. It alone brings `suggest_view`, `changedFiles` and `priorChange`. Set it only when
   * a person chose this task.
   */
  readonly focus?: string;
  /** Host time in milliseconds from which nothing is allowed. */
  readonly expiresAt: number;
}

export type Scope = Pick<Grant, "base" | "repo" | "route">;
/** The part of the public projection that `scopedTasks` reads. */
export interface PublicView {
  readonly rows: readonly { readonly table: string; readonly row: unknown }[];
}

/** Why a connection ended. `closed` means that the peer left or the pipe broke. */
export type End = "closed" | "revoked" | "expired" | "too_large";

export interface AttachmentOptions {
  readonly grant: Grant;
  /** From `Workspace.frame`. It has no way to press. */
  readonly client: FrameClient;
  /** From `scopedTasks`. */
  readonly tasks: () => readonly TaskRow[];
  /**
   * From `Enactment.limits`. It is asked only for a task in reach, and only right before an answer that speaks of a
   * weaker pass. Without it, or when it is not certain or throws, that answer names both possible reasons.
   */
  readonly limits?: (task: Task) => CheckLimits | null;
  /**
   * From `Enactment.fileCounts`. It is asked only for the task in `focus` while that has a candidate, at most once per
   * answer and never while a wait is open. Without it, or when it gives no plain counts or throws, the answer has none.
   */
  readonly fileCounts?: (task: Task) => FileCounts | null;
  /**
   * From `Enactment.priorChange`. It is asked only for the task in `focus` while that has a seed and no candidate, so
   * never beside `fileCounts`, at most once per answer and never while a wait is open. Without it, or when it gives no
   * earlier revision with plain counts or throws, the answer names no earlier change.
   */
  readonly priorChange?: (task: Task) => PriorChange | null;
  /**
   * From `openQueueReceipts`. It is asked for a ticket only after an accepted `task__queue`, and for a departure only of a
   * task in reach, once per answer and never while a wait is open. Without it, the tools and their answers speak of
   * neither. A receipt that is missing, does not fit the task or throws leaves out its field and changes nothing else.
   */
  readonly receipts?: QueueReceipts;
  /**
   * The exit code of a manual Cloud command that the person shared for exactly this row, or null. Only `task__status` asks
   * it, for the task in `focus` at its current revision while that has a candidate. A wait never does. Without it, or when
   * it gives no usable code or throws, the answer does not speak of one.
   */
  readonly cloudExit?: (row: TaskRow) => number | null;
  /**
   * True while work of exactly this revision waits for a person, because Smithers Cloud did not choose it to run or did not
   * confirm its saved result. Both give the same answer. It is asked only for a task in reach whose work still goes on, also
   * again and again during a wait, so it must answer from memory. Without it, or when it gives anything but true or throws, no answer speaks of a pause.
   */
  readonly cloudPaused?: (row: TaskRow) => boolean;
  /**
   * True when a person talks with the harness and waits for each answer. Only the host decides this. It allows nothing
   * and changes only advice. The instructions, the tools and `nextStep` then leave a wait to what the person asks for.
   * The first two also ask for short spoken answers, and the last names a passed merge-marker scan during the checks.
   */
  readonly isConversation?: boolean;
  /** Aborting it revokes the grant. */
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly waitMs?: number;
  /** Receives a fixed place and never private text. It must not throw. */
  readonly onFault?: (where: string) => void;
  /**
   * Called when `task__status` was answered with a status while access holds, also with an empty list. A refused
   * call and every other tool stay silent. The answer is not sent yet, so this proves no delivery. It must not throw.
   */
  readonly onStatus?: () => void;
}

export interface Attachment {
  /**
   * Answers one message, or null when nothing must be sent. Await each answer before the next message. Only a
   * wait may stay open meanwhile, and its answer is null once it was cancelled.
   */
  readonly handle: (message: string | Uint8Array) => Promise<string | null>;
  /** Not null once the connection must end. Every later message is ignored. */
  readonly ended: () => End | null;
  /** Serves one pair of pipes and resolves when the connection has ended and no call is in progress. */
  readonly serve: (input: Readable, output: Writable) => Promise<End>;
}

type Id = string | number;
type Change = Exclude<Permission, "text"> | "suggest_view";
type Argument = "after" | "blocks" | "candidate" | "key" | "task" | "text" | "ticket";
type Arguments = { readonly [name in Argument]?: string };
type Outcome = "accepted" | "refused" | "unknown";
interface Answer {
  readonly isError: boolean;
  readonly body: JsonObject;
}
interface Tool {
  readonly name: "status" | "wait" | "suggest_view" | Permission;
  readonly title: string;
  readonly description: string;
  readonly required: readonly Argument[];
  readonly optional?: readonly Argument[];
}
/** The one wait of a connection that is still open. */
interface Wait {
  readonly id: Id | null;
  /** Aborting it ends the wait at once and touches nothing else. */
  readonly quit: AbortController;
  /** Must be sent only if `finish` still finds the wait in its place. */
  readonly answer: Promise<string>;
}

const NEWLINE = 0x0a;
const MIN_KEY_LENGTH = 8;
const KEY = /^[A-Za-z0-9._:-]{8,64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TASK_NAME = /^([^@]+)@([1-9][0-9]{0,14})$/;
const RPC = {
  parse: -32700, request: -32600, method: -32601, params: -32602, notReady: -32000, ended: -32001,
} as const;
const ENDED = "Access has ended. Work that was already accepted is not cancelled.";
/** A wait with this signal only reads the status. */
const AT_ONCE = AbortSignal.abort();

const REPEAT = "Choose a new key for each new action. After a lost reply or an unknown outcome, " +
  "send the same arguments, also the old task name, with the same key. A recorded call then gives its first answer " +
  "and never runs twice. A used key with other arguments is refused. Keys last until access ends, also after a " +
  "reconnect. Under new access, read the status before you repeat anything.";
/** Stands in for the two lines that tell other harnesses to follow a task. Here a person waits for every answer. */
const TURN_RULES: readonly string[] = [
  "Outcome accepted means that the request is recorded, not that the work runs or is done. Say briefly what was " +
  "recorded and give the turn back, unless the person explicitly asked you to wait. First make at most one status " +
  "read, and only if the tool asks for it.",
  "For a question about progress or a result, call task__status once and answer now with what is known.",
  "Call task__wait only when the person explicitly asks you to wait, also in words like tell me when it is done. " +
  "Starting, queueing, correcting or stopping work is no such request, and neither is a question about progress or a " +
  "result. While they still want it, repeat the wait, also for a later revision, and never poll task__status. When " +
  "they say something else, answer that first.",
  "When the person has to decide about a branch, tell them to do it in Studio and give the turn back, also after a " +
  "wait. Wait for the decision only if they ask for that afterwards.",
  "Nothing tells you when work ends, so never promise to report back on your own.",
  "The nextStep of a task says what can happen now. It offers choices and is no permission, also where a tool says to " +
  "follow it. Tell the person what matters in it and change something only if they asked for exactly that.",
  "The person decides what is separate work, what comes after the running work and what corrects it now. If the right " +
  "tool is missing or refuses, tell them. Never change something with another tool instead unless they explicitly agree " +
  "to exactly that.",
  "Always say what failed or has no result, which warning or limit nextStep names, what became of a queued message " +
  "and which consent you need. Do not say tool names. Tool calls still need the exact task names, ids, keys, tickets " +
  "and digests.",
];
/**
 * Added to the instructions and to every tool in a conversation, because a harness can ignore the instructions. Every
 * tool repeats it, so it stays below 200 bytes and TURN_RULES holds the rest.
 */
const SPOKEN = "Answer in one or two short plain sentences without Markdown. Wait only if explicitly asked. " +
  "Leave out task names, ids, keys, tickets and digests unless asked, but never a failure or warning.";
const instructionsFor = (isConversation: boolean): string => [
  "Studio runs coding tasks on one repository, base and route. A person sees every task, and only a person " +
  "can confirm a branch.",
  "A task is named id@revision. Pass the name back exactly as you received it, so you act on what you saw.",
  ...(isConversation ? [...TURN_RULES, SPOKEN] : [
    "Outcome accepted means that the request is recorded, not that the work is done. Call task__wait to follow it.",
    "The nextStep of a task says what can happen now. Follow it.",
  ]),
  "An open task__wait holds nothing back. When the person speaks, call the other tools at once and do not wait for it " +
  "to end.",
  "A task with queued has one message that waits for the running work. While held is true, it never starts by itself.",
  "Outcome refused means that this call changed nothing.",
  "Outcome unknown means that the request may have been recorded. Send the same tool, arguments and key again. " +
  "A recorded request never runs twice.",
].join("\n");
/** A count looks the same for every kind of check, so each tool that returns counts says what they leave open. */
const COUNTS = "The numbers in checks do not by themselves prove that project tests ran. In reviews, independent counts " +
  "the passed reviews by another provider than the coding agent. failed and noResult describe the other required reviews " +
  "of the current candidate. Each holds a total and how many of them are independent, and is missing when there are none. " +
  "When report is there, tell the person what it says. A review without a result can still be pending while phase is " +
  "checking. Never say that it failed or never ran, and never guess a cause or a provider.";
/** Added to the two tools that read a status, and only in a focus. */
const FILE_COUNTS = "changedFiles counts the files that the whole change adds, modifies and deletes compared with the base, " +
  "across all revisions and not only the last one. It does not say that the change is correct. It is missing without a " +
  "candidate, after a call that named an older revision, or when Studio is not certain. Then never guess it.";
/** Added to the same two tools, also only in a focus. A gap here proves as little as the record does, so it says both. */
const PRIOR_CHANGE = "priorChange can be there only while the current revision has no change of its own. It is the record of an " +
  "earlier change that new work on this task can build on. Its revision is the one that made that change, and its " +
  "changedFiles counts the files compared with the base. It is no result of the current revision. It does not say that the " +
  "earlier change passed its checks, was approved or can still be read in full. When it is missing, you do not know, so " +
  "never say that an earlier change exists or that one was lost.";
/** Added to the same two tools for who gets receipts. An id that fits nowhere proves nothing, so it says that as well. */
const LAST_QUEUE = "lastQueue is the one message that left the queue of a task most recently, with its id, its outcome and its " +
  "revision. queued is something else, the message that is there now, and both can be shown. revision is the one in which " +
  "the message waited. advanced means that Studio made the next revision from exactly this message. It does not prove that " +
  "a model received it or that its work is done, so read phase for that. discarded and replaced mean that it left and never " +
  "ran. To learn what became of a message, compare the ticket from task__queue with queued.id and then with lastQueue.id. " +
  "If neither is the same, you do not know. Studio keeps only the latest one, and only when it can prove it. Then never " +
  "conclude from a newer revision that your message ran, and never send it again on your own. Tell the person and ask.";
/** Added to the queue tool for the same callers. The argument and the answer share a name, so it keeps the two apart. */
const NEW_TICKET = "An accepted answer holds ticket, the id of exactly the message that this call queued. Keep it, because it " +
  "finds this message in queued or lastQueue of the status later. After a replacement it names the new message and never " +
  "the old one. A repeat with the same key gives the same ticket, also when the message has left the queue, so it does not " +
  "show that the message still waits. If ticket is missing, the message was accepted all the same and Studio only cannot " +
  "prove its id. Then do not queue it again, and do not take queued.id for it, which can be the id of another message.";

/** Added to the status tool in a conversation. A short answer must still hold the bad news. */
const PROGRESS_RULE = "For a question about progress or a result, call it once and answer now with what is known, " +
  "without leaving out a failure, a missing result or what report says. Never repeat it to follow the work.";
/** Added to the queue tool in a conversation. The next step after a refusal can offer a follow-up, which is no consent. */
const QUEUE_REFUSED = "When this call is refused, tell the person. Never send the message with task__followup instead, " +
  "which can replace running work, unless they explicitly agree to exactly that.";

/** Both kinds of access take the same arguments. A focus holds one task, so there the first answer never leaves it out. */
const statusTool = (isFocused: boolean): Tool => ({
  name: "status",
  title: "Read task status",
  description: (isFocused
    ? "Reads the only task that you can reach. Call it with {} if you do not know the name yet. That shows the task in " +
      "every phase, also after the person approved its branch and Studio created it. next is always null, so you never " +
      "need after. An empty list for a call with after only means that nothing follows, not that the task is gone. "
    : "Lists the tasks on this repository, base and route. Pass task to read one, or pass the value of next as after to " +
      "read the next page. A task whose branch was created is only shown when you name it. ") +
    "definitionsChanged counts checks that passed but prove less, because the change edits their definition or they " +
    `did not get every changed file. passed does not include them. ${COUNTS} queued is there only while a message ` +
    "waits. It holds the id of that message and whether it is held, and never its words.",
  required: [],
  optional: ["task", "after"],
});
const FOCUSED_STATUS = statusTool(true);

/** Only the rule for when to call it differs. In a conversation the person has to want the wait. */
const waitTool = (isConversation: boolean): Tool => ({
  name: "wait",
  title: "Wait for a task",
  description: "Waits up to 25 seconds while Studio works on a task or the person decides about it, and then " +
    "returns its status. " +
    (isConversation
      ? "Call it only when the person explicitly asks you to wait, also in words like tell me when it is done. Never " +
        "call it just because work was started, queued or corrected, or for a question about progress or a result. " +
        "While they still want the wait, call it again as long as the work goes on, and never poll task__status. Once " +
        "the person has to decide in Studio, tell them and give the turn back instead. When they say something else, " +
        "answer that first. "
      : "Call it again while nextStep says so. Use it and never poll task__status. ") +
    "If a queued message starts in the meantime, the wait goes on with it and the answer names the new revision. Every " +
    "other tool is answered while a wait is open. Only one wait can be open, so another one returns the status at once. " +
    `Cancelling a wait never stops the work. ${COUNTS}`,
  required: ["task"],
});
const REQUESTED_WAIT = waitTool(true);

/** The host measures the whole request, so a message that is short enough alone can still be refused. */
const FITS = `Together with the whole request, the new message must fit into ${LIMITS.textBytes} UTF-8 bytes. ` +
  `The separator takes ${Buffer.byteLength(continued("", ""))} of them.`;
/** Added to the two tools that send a new message. */
const ROOM_RULE = `${FITS} nextStep says when little or no room is left.`;

/** The harness never learns the old words, so only the person can say what the whole new message is. */
const REPLACE_RULES = " ticket is only for replacing the queued message, and only when the person explicitly asks for that. " +
  "Read the status first. Then send queued.id as ticket and the complete message that they want instead as text. Studio " +
  "swaps the two in one step, so never discard the old one for this. You cannot read the old message, so never guess or " +
  "merge its words. If you did not queue it yourself, its id has changed or the new text is not complete, ask the person " +
  "first. Read the status again afterwards, because the new message has its own id. A refusal leaves the old message as it " +
  "was. With ticket, stale_subject also means that this message has started, is held, is gone or was already replaced. " +
  "Tell the person. Never send the call again with a newer id and never discard a message instead, unless they ask for " +
  "exactly that. A repeat after a lost reply keeps the old ticket. The old message takes no room from the new one.";

/** The one tool that depends on a second permission. Without it, a ticket is an unknown argument. */
const queueTool = (replaces: boolean): Tool => ({
  name: "queue",
  title: "Queue a message for later",
  description: "Keeps one message that can continue a task after its running work is done. Use " +
    "it when the person says after that, next or once this is done. To correct the running work now, use " +
    "task__followup instead if you have it. Send only the new message. Nothing that runs now is changed, and the " +
    "answer repeats the current task name. The message starts automatically only if this work finishes with a " +
    "change, every required check and review fully passes and the task is still eligible. It then builds on that " +
    "change, and the task gets its next revision. After anything else, such as a failure, a stop, a weaker pass, a " +
    "new commit in the repository or an outcome that nobody can prove, it is held and never starts by itself. A " +
    "task holds one queued message, so " +
    (replaces
      ? "a second without ticket is refused as queue_pending. "
      : "a second is refused as queue_pending and the first one stays. Tell the person, who can discard it in Studio. ") +
    `${ROOM_RULE} ` +
    "Any refusal means that nothing was queued. nothing_running says that the work had already ended, and " +
    `stale_subject that the task changed. Read the status then and follow its nextStep.${replaces ? REPLACE_RULES : ""}`,
  required: ["key", "task", "text"],
  optional: replaces ? ["ticket"] : [],
});
const REPLACING_QUEUE = queueTool(true);

/**
 * How the person finds a suggestion and decides about it, with the names that Studio shows. The tool and its `busy` refusal
 * share these words. The harness sees no screen, so they also say what it must not assume.
 */
const FIND_SUGGESTION = "Tell the person to open Work if it is hidden, then Needs you, the task marked View " +
  "suggestion and My view. There they choose Use view or Dismiss. Use view saves it. Preview on Mac or Preview " +
  "suggestion in the browser does not. You cannot see any draft, preview or saved view, so do not assume one.";

const TOOLS: readonly Tool[] = [
  statusTool(false),
  waitTool(false),
  {
    name: "text",
    title: "Read task text",
    description: "Returns the current scope of one task and its latest progress note.",
    required: ["task"],
  },
  {
    name: "start",
    title: "Start a task",
    description: "Starts a task from the complete description in text. Use it only for separate work, never to " +
      "continue a task or to get around a refusal.",
    required: ["key", "text"],
  },
  {
    name: "revise",
    title: "Revise a task",
    description: "Replaces the whole scope of a task with text and starts its work again on the same route.",
    required: ["key", "task", "text"],
  },
  {
    name: "followup",
    title: "Follow up on a task",
    description: "Continues the same task with one more message at once. Use it for every correction or addition that " +
      "has to count now, and start another task only for separate work. When the person says after that or wants the " +
      "running work to finish first, use task__queue instead if you have it. Send only the new message, because Studio " +
      "keeps everything that was asked before. While the model, a check or a review is running, this replaces that " +
      "work. Its result is never used and unfinished edits are lost. The new attempt gets the whole request on the " +
      "same route, builds on the last finished change if there is one, and is checked again. The answer names the new " +
      "revision, so pass that name next. A stale_subject refusal means that the task changed and nothing was added, so " +
      "read the status first. It is also refused after a stop, while the person decides about a branch, after the " +
      "person approved one, and as queue_pending while a message is queued. " +
      ROOM_RULE,
    required: ["key", "task", "text"],
  },
  queueTool(false),
  {
    name: "unqueue",
    title: "Discard the queued message",
    description: "Discards the queued message of a task and leaves its running work alone. Take ticket from queued.id " +
      "in the status. Call it only when the person explicitly agrees to discard this exact queued message. Wanting " +
      "something else first does not give that consent. Only that " +
      "one message can be discarded. A stale_subject refusal means that nothing was discarded, because the message " +
      "has already started, is gone or was replaced by another one. Read the status and tell the person. A message " +
      "that has started is part of the request, and task__stop ends its work.",
    required: ["key", "task", "ticket"],
  },
  {
    name: "stop",
    title: "Stop a task",
    description: "Asks the running work of a task to stop. Read the status to see when it has ended. A queued message " +
      "is not discarded. It is held and never starts by itself.",
    required: ["key", "task"],
  },
  {
    name: "recheck",
    title: "Run open checks again",
    description: "Runs the checks and reviews again that failed or have no result. Take candidate from the status.",
    required: ["key", "task", "candidate"],
  },
  {
    name: "propose",
    title: "Ask for a branch",
    description: "Asks the person to create a local branch from candidate. Nothing is created until the person " +
      "confirms it in Studio.",
    required: ["key", "task", "candidate"],
  },
  {
    name: "suggest_view",
    title: "Suggest a view of the task",
    description: "Proposes which parts of this task the person sees in Studio and in which order. Use it when the person " +
      "asks to see something first, or to see more or less of the task. It never touches the work, so do not send such a " +
      "wish with task__followup, which would replace running work, or with task__queue. blocks is the whole view from " +
      "top to bottom: one to seven different names, separated by commas without spaces. The names are request, branch, " +
      "runs, proofs, changes, evidence and activity, and the person sees proofs as Checks. A name that you leave out is " +
      "not in the view. Without a view of their own the person sees proofs,changes,evidence,runs,request. To put " +
      "changes first, send changes,proofs,evidence,runs,request. You cannot read a view that the person saved, so ask " +
      "what to keep if it matters. Accepted means that the suggestion waits in Studio. That does not confirm that it " +
      `was applied. Nothing on the screen has moved. ${FIND_SUGGESTION} A busy refusal means that an earlier ` +
      "suggestion still waits for that choice, so do not repeat the call before the person has made it, and never stop " +
      "work for it. A stale_subject refusal means that the task changed and nothing was suggested, so read the status " +
      "first.",
    required: ["key", "task", "blocks"],
  },
];
/** Replaces the host's words for `busy`, which speak of work. Work must never be stopped to make room for a view. */
const SUGGESTION_WAITS = `An earlier suggestion still waits. ${FIND_SUGGESTION} Do not repeat the call before they ` +
  "have chosen, and never stop work for it.";
/**
 * Replaces the host's words for `queue_pending`, which ask to remove the message, for who may also replace it. It points
 * to `nextStep`, because that offers a replacement only while the host takes one and so never for a held message.
 */
const MESSAGE_WAITS = "A message already waits on this task and stays there. Read the status and follow its nextStep. Never " +
  "discard the message on your own. Replace it only if the person explicitly asks for that and nextStep offers it.";

/**
 * Follows a payload refusal of a new message. The host does not say which of its rules failed, so this names length only
 * as a possible reason. The status then shows whether the request is full and whether a message waits.
 */
function lengthHint(name: Change, ticket?: string): string {
  if (name !== "followup" && name !== "queue") return "";
  return (ticket === undefined ? "" : " This call left the queued message as it was, so the original could still run.") +
    ` Length is one possible reason. ${FITS} Read the status and follow its nextStep. Never guess that length was the ` +
    "reason. If nextStep says nothing about room, tell the person that the reason is unknown. " +
    "Only if the message was too long " +
    "and nextStep still offers this call, ask the person to approve the exact shorter wording. Use a new key only after " +
    "they approve it. Never shorten or resend the message on your own.";
}

const decoder = new TextDecoder("utf-8", { fatal: true });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id => typeof value === "string" || Number.isSafeInteger(value);
const isTicket = (value: unknown): value is string => typeof value === "string" && IDENTIFIER.test(value);

const result = (id: Id | null, value: object): string => JSON.stringify({ jsonrpc: "2.0", id, result: value });
const failure = (id: Id | null, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

const succeed = (body: JsonObject): Answer => ({ isError: false, body });
const refuse = (operation: string, code: string, detail: string, outcome: Outcome = "refused"): Answer =>
  ({ isError: true, body: { code, operation, outcome, detail } });
/** The same answer for a task that does not exist and for one outside the grant. */
const missing = (operation: string): Answer => refuse(operation, "not_found", "That task does not exist here.");

/** Undefined when the message is not JSON in UTF-8. The engine's error can quote input, so it is dropped. */
function parse(message: string | Uint8Array): unknown {
  try {
    return JSON.parse(typeof message === "string" ? message : decoder.decode(message));
  } catch {
    return undefined;
  }
}

const tagOf = ({ name }: Tool): string => `task/${name}`;

function entryOf(tool: Tool): Core.Entry {
  const { description, optional = [], required, title } = tool;
  const readOnly = tool.name === "status" || tool.name === "wait" || tool.name === "text";
  return {
    kind: readOnly ? "query" : "flow",
    tag: tagOf(tool),
    title,
    description: readOnly ? description : `${description} ${REPEAT}`,
    payload: {
      type: "object",
      properties: Object.fromEntries([...required, ...optional].map((name) =>
        [name, { type: "string" as const, minLength: name === "key" ? MIN_KEY_LENGTH : 1 }])),
      required: [...required],
      additionalProperties: false,
    },
    capabilities: [],
    protected: false,
    readOnly,
  };
}

/** Exactly the listed arguments, each a string that is not empty. */
function accepts({ optional = [], required }: Tool, value: unknown): value is Arguments {
  const allowed: readonly string[] = [...required, ...optional];
  return isObject(value) && required.every((name) => Object.hasOwn(value, name)) &&
    Object.entries(value).every(([name, item]) => allowed.includes(name) && typeof item === "string" && item !== "");
}

function checkedGrant({ base, caller, expiresAt, focus, id, may, repo, route }: Grant): Grant {
  const valid = IDENTIFIER.test(id) && IDENTIFIER.test(caller) && Number.isSafeInteger(expiresAt) &&
    (focus === undefined || IDENTIFIER.test(focus)) && may.every((name) => PERMISSIONS.includes(name)) &&
    isCommand({ t: "start", text: "scope", repo, base, route, branch: AUTO_BRANCH });
  if (!valid) throw new StoreError("invalid_input", "grant");
  return { base, caller, expiresAt, focus, id, may: [...may], repo, route };
}

/** Reading is always possible. A view can be suggested only in a focus, whatever the permissions say. */
function isOffered({ name }: Tool, { focus, may }: Grant): boolean {
  if (name === "suggest_view") return focus !== undefined;
  return name === "status" || name === "wait" || may.includes(name);
}

/** A replacement discards one message and queues another, so it takes the permission for each. */
const canReplace = (may: readonly Permission[]): boolean => may.includes("queue") && may.includes("unqueue");

/** Adds the words that hold only for this kind of access. */
const explained = (tool: Tool, ...more: readonly string[]): Tool =>
  ({ ...tool, description: [tool.description, ...more].join(" ") });

/** Says where a continuation goes instead of a new task. It names only the tools that this access really has. */
const startRules = (may: readonly Permission[]): readonly string[] => [
  "To continue a task, read task__status and follow its nextStep.",
  ...(may.includes("queue") ? ["Use task__queue when the person wants to queue a message or says after that."] : []),
  ...(may.includes("followup") ? ["Use task__followup when a message has to count now."] : []),
  "If the right tool is missing or has refused, tell the person. Never start another task instead or improvise, and " +
  "never switch tools on your own. Use another tool only if the person explicitly agrees to exactly that action and " +
  "the nextStep of a fresh task__status offers it.",
];

const toolsFor = (grant: Grant, hasReceipts: boolean, isConversation: boolean): Tool[] =>
  TOOLS.filter((tool) => isOffered(tool, grant)).map((tool) => {
    const isFocused = grant.focus !== undefined;
    if (tool.name === "queue") {
      return explained(
        canReplace(grant.may) ? REPLACING_QUEUE : tool,
        ...(isConversation ? [QUEUE_REFUSED] : []), ...(hasReceipts ? [NEW_TICKET] : []),
      );
    }
    if (tool.name === "start") return explained(tool, ...startRules(grant.may));
    if (tool.name !== "status" && tool.name !== "wait") return tool;
    let reader = tool;
    if (tool.name === "status" && isFocused) reader = FOCUSED_STATUS;
    if (tool.name === "wait" && isConversation) reader = REQUESTED_WAIT;
    return explained(
      reader,
      ...(tool.name === "status" && isConversation ? [PROGRESS_RULE] : []),
      ...(isFocused ? [FILE_COUNTS, PRIOR_CHANGE] : []), ...(hasReceipts ? [LAST_QUEUE] : []),
    );
  }).map((tool) => (isConversation ? explained(tool, SPOKEN) : tool));

const inScope = ({ plan }: TaskRow, { base, repo, route }: Scope): boolean =>
  plan.repo === repo && plan.base === base && plan.route.id === route;

/** Checks a public row with the domain's own validator and derives its status again. */
function readRow(row: unknown): TaskRow | null {
  if (!isObject(row)) return null;
  const { blocked, evidence, phase, workersUpdated, ...task } = row;
  return isTask(task) ? taskRow(task) : null;
}

/** Narrows the public projection to the tasks of one scope. Everything else stays behind it. */
export function scopedTasks(view: () => PublicView, scope: Scope): () => TaskRow[] {
  const { base, repo, route } = scope;
  return () =>
    view().rows.flatMap(({ row, table }) => {
      const task = table === TASK_TABLE ? readRow(row) : null;
      return task !== null && inScope(task, { base, repo, route }) ? [task] : [];
    });
}

const nameOf = (task: string, revision: number): string => `${task}@${revision}`;

/** Phases that end without the harness. */
const MOVING: ReadonlySet<Phase> = new Set(["starting", "working", "checking", "applying", "stopping"]);
/** Those in which work can wait for Smithers Cloud. It has no part in a branch, and a stop ends the pause of its task. */
const PAUSABLE: ReadonlySet<Phase> = new Set(["starting", "working", "checking"]);

/** True when no required check or review failed or is open. One that proves less has passed as well. */
const hasPassed = ({ proofs }: TaskRow): boolean =>
  proofs.every(({ verdict }) => verdict === "passed" || verdict === "consistent");

/**
 * True when a finished change waits only for the end of older work that it replaced. A held message needs the
 * person now, so it never waits for that.
 */
const isEnding = (row: TaskRow): boolean =>
  row.phase === "review" && row.blocked === "busy" && row.queued?.held !== true && hasPassed(row);

/** True while Studio goes on by itself. `nextStep` names the wait in each of these states, so no wait ends early. */
const isMoving = (row: TaskRow): boolean => MOVING.has(row.phase) || isEnding(row);

/** Fixed words for a weaker pass. They never name a file, a check or a command. */
const WEAKER = {
  start: " At least one required check passed but proves less, because ",
  /** Holds for both reasons, so it stands in when the exact one is not certain. The check log in Studio names it. */
  either: "the change edits its definition or it did not get every changed file",
  // Both say "a check", because two checks can prove less for different reasons.
  edited: "the change also edits what a check uses to judge the result",
  partial: "some changed files were left out of a check",
  end: ". Tell the person to inspect every changed test or check definition and the check log in Studio",
} as const;

function weakerPass(limits: CheckLimits | null): string {
  const reasons = (["edited", "partial"] as const).filter((name) => limits?.[name] === true).map((name) => WEAKER[name]);
  return `${WEAKER.start}${reasons.join(" and ") || WEAKER.either}${WEAKER.end}`;
}

/** Stands in for SCAN_ONLY beside a shared Cloud exit code, which is no required check. */
const SCAN_REQUIRED = " The only required check looked for merge markers. Say so when you report the result.";
/** Follows every next step that comes with `manualCloud`. */
const MANUAL_CLOUD = " manualCloud is a historical result. It is the exit code of one command that the person ran by hand on " +
  "Smithers Cloud, with only the files that they selected from this revision. 0 means only that the command ended without " +
  "an error, and any other code does not name a cause. How many tests ran is unknown. It is not a Studio check and not a " +
  "Studio approval, the numbers in checks do not include it, and it says nothing about a later revision. Say so when you " +
  "report it.";
const SCAN_ONLY = " The only check looked for merge markers, and Studio did not run project tests. Say so when you report " +
  "the result.";

/**
 * Holds when the built-in scan is the only check of this candidate and it passed. The approved digest decides,
 * because it names the rule that ran and an id is only a label. Reviews are not checks and have their own count.
 */
function isScanOnly({ plan, proofs }: TaskRow): boolean {
  const [check, ...others] = plan.requirements.filter(({ kind }) => kind === "check");
  return check !== undefined && others.length === 0 && check.spec === MERGE_MARKERS.spec &&
    proofs.some(({ id, verdict }) => id === check.id && verdict === "passed");
}

/** A verdict alone does not name a cause. A check can also fail at a time limit, and many run no project tests. */
const NO_CAUSE = " Only the log in Studio can say why something failed, so do not name a test or cause.";

/**
 * Names the required checks and reviews that failed or, with null, have no result, and gives "" when there are none.
 * It reads every proof, because `blocked` names only one reason and running or unproven work hides all others. It
 * gives kinds and numbers only, since people choose the ids.
 */
function requiredWith(verdict: "failed" | null, { proofs }: TaskRow): string {
  const count = (kind: "check" | "review", wanted: "failed" | null): number =>
    proofs.filter((proof) => proof.kind === kind && proof.verdict === wanted).length;
  return (["check", "review"] as const).flatMap((kind) => {
    const found = count(kind, verdict);
    if (found === 0) return [];
    // Failures are named first, so what follows them must not sound like the same check.
    const isOther = verdict === null && count(kind, "failed") > 0;
    return found === 1
      ? `${isOther ? "another" : "a"} required ${kind}`
      : `${found} ${isOther ? "other " : ""}required ${kind}s`;
  }).join(" and ");
}

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Says what a finished change lacks. A failure and a missing result each get their own words, also when both occur.
 * A later revision can end with the very change that a branch was created from. Its checks then ran again.
 */
function unproven(row: TaskRow): string {
  const failed = requiredWith("failed", row);
  const open = row.proofs.filter(({ verdict }) => verdict === null);
  const facts = failed === "" ? [] : [`${failed} failed`];
  if (open.length > 0) facts.push(`${requiredWith(null, row)} ${open.length === 1 ? "has" : "have"} no result`);
  let notes = failed === "" ? "" : NO_CAUSE;
  if (open.length > 0) {
    notes += " No result is neither a pass nor a failure.";
    // Only a run without a verdict leaves a problem here, and a code such as worker_failed sounds like a verdict.
    if (row.problem !== null) notes += " The problem says why a result is missing.";
    // A repeated check loses its verdict at once and keeps its count.
    if (open.some(({ failures }) => failures > 0)) notes += " failures also counts an earlier run.";
  }
  const effect = row.phase === "applied" ? "" : ", so no branch is possible yet";
  return `${capitalized(facts.join(", and "))}${effect}.${notes}`;
}

/** What a queued message means for the next call. Only the person decides about one that is held. */
function queueStep({ held }: NonNullable<TaskRow["queued"]>, may: readonly Permission[]): string {
  const discards = may.includes("unqueue");
  const call = "call task__unqueue with queued.id as ticket";
  if (!held) {
    return "One message is queued. It starts automatically only if this work finishes with a change, every required " +
      "check and review fully passes and the task is still eligible. Nothing else can be added while it waits. " +
      (discards ? `To discard it, ${call}.` : "The person can discard it in Studio.");
  }
  return "The queued message is held. It never starts by itself, and nothing else can be added while it is there. " +
    "To keep its text, the person can choose Copy in Studio before it is removed. " +
    (discards
      ? `Tell the person. If they agree to discard it, ${call}, then read the status and follow its nextStep.`
      : "Tell the person, who can discard it in Studio.");
}

/**
 * Comes before the words of `queueStep` when a stopped task has a held message. A discard loses that message, so this first
 * says how the person can keep its words. Every caller gets it, because no permission stands for the person's consent.
 */
const KEEP_HELD = " To keep the words of the queued message, the person chooses Use in draft if Studio offers it. " +
  "Otherwise they choose Copy before the message is removed, then Edit request, and paste them. You cannot see drafts, " +
  "so tell them to check the text. The message may be removed only by their explicit decision, not by a permission " +
  "alone, and must be gone before they choose Review correction. Nothing is sent until they submit the draft.";

/** A status that is read after a refusal shows this as well, so it also says what not to try then. */
const REPLACE_STEP = " Only if the person explicitly asks to replace it, call task__queue with queued.id as ticket and the " +
  "complete new message as text, then read the status again. If that is refused, tell the person and try neither another " +
  "ticket nor a discard.";

/**
 * Ends the advice for every failed reference. A new message keeps the references of the request, so only an edit of the
 * whole request helps. It can share more source with the model, so the person makes it, whatever the harness may do.
 */
const SCOPE_RISK = "Warn them that without references the model can receive all approved source, and leave that choice to " +
  "them. Do not send a message or start another attempt for this.";
/** What to do about `reference_incomplete`. Studio shows a button with this name for no other failure. */
const EDIT_REFERENCES = "The earlier change touches files that the request does not reference, and no message can change that. " +
  "Tell the person to choose Edit references in Studio and review the full request. They can reference every file of the " +
  "earlier change or remove every reference. If that change added a file, only removing them all works, because no " +
  `reference can name an added file. ${SCOPE_RISK}`;
/**
 * What is wrong with a reference that does not hold, and how the person can correct it. `context_too_large` is missing,
 * because it says nothing about a single reference and also comes without any.
 */
const BROKEN_REFERENCES: Readonly<
  Record<Exclude<ContextErrorCode, "context_too_large" | "reference_incomplete">, readonly [fault: string, fix: string]>
> = {
  bad_reference: ["cannot be read", "remove it or insert it again from the source reader"],
  reference_denied: ["names a path that the settings do not allow", "remove it or reference an allowed file"],
  reference_line: ["names a line that its file does not have", "remove it or insert it again from the source reader"],
  reference_missing: ["names a file that the starting commit does not have", "remove it or reference a file from that commit"],
  reference_moved: [
    "names another commit than the one this task starts from", "remove it or insert it again from the source reader",
  ],
  reference_repository: ["names another repository", "remove it or reference a file from this repository"],
};
/** The advice by problem. It names no button, because the full request may already be open. */
const REFERENCE_STEPS: ReadonlyMap<string | null, string> = new Map([
  ["reference_incomplete", EDIT_REFERENCES],
  ...Object.entries(BROKEN_REFERENCES).map(([problem, [fault, fix]]): [string, string] => [
    problem,
    `A source reference in the request ${fault}, and no message can change that. Tell the person to correct the full ` +
    `request in Studio. They can ${fix}. ${SCOPE_RISK}`,
  ]),
]);
/** The host refuses an edited request as well while a message is queued. */
const EDIT_WAITS = "That edit is possible only once the queued message is gone.";

const onRecord = (revision: number): string => ` An earlier change is on record for revision ${revision}.`;

/**
 * What a confirmed earlier change adds to the next step. It is only a record, so these words never say that it passed, was
 * approved or is still there in full. A follow-up is named only in a phase that takes one, which a stopped task does not.
 * Work that still ends or that nobody can prove gets no advice on what to do next.
 */
function priorStep(revision: number, phase: Phase, canFollowUp: boolean): string {
  let next = "";
  if (phase === "failed" || phase === "stopped") next = " A new attempt can build on it.";
  if (canFollowUp && (phase === "starting" || phase === "working" || phase === "failed")) {
    next = " A new follow-up can build on it.";
  }
  // The words for a failure already say that this revision has nothing.
  const result = phase === "failed" ? "" : " This revision has no confirmed result.";
  return `${result}${onRecord(revision)}${next}`;
}

/** From this many bytes down, an offer to add a message also says how many are left. */
const LITTLE_ROOM = 2048;
/** What one more message may hold in bytes, counted as the host does it. Zero or less means that none fits. */
const roomFor = ({ text }: Task): number => LIMITS.textBytes - Buffer.byteLength(continued(text, ""));
const roomLeft = (room: number): string =>
  room > LITTLE_ROOM ? "" : ` The request has room for a message of at most ${room} UTF-8 ${room === 1 ? "byte" : "bytes"}.`;
/** Stands in for every offer to add a message that cannot fit. Only the person sees the whole request and can shorten it. */
const REQUEST_FULL = "The request has no room for another message. If the person wants to continue, tell them to choose " +
  "Edit request in Studio when it is available and shorten the whole request. An edit replaces work that still runs, so " +
  "to keep that work they should let it finish first. Do not stop or restart work on your own.";

/** Stands in for the advice to wait in a conversation. An open wait returns it too, so it also holds while one is wanted. */
const WAIT_ON_REQUEST = "Call task__wait only if the person explicitly asked you to wait and still wants it. " +
  "Otherwise answer now.";
/** Takes its place while the person decides, because a wait would hold up the same person that it waits for. */
const DECIDE_FIRST = "Tell the person to decide in Studio and give the turn back now, even if they asked you to wait " +
  "before. Wait for the decision only if they ask for that afterwards.";

/**
 * Stands in for every other advice while only the person can go on. It is the same for work that has not begun and for a
 * result that is not confirmed, so it names both and claims neither. It also says that a retry can start work.
 */
const CLOUD_PAUSE = "This task is paused because Studio could not get what it needs from Smithers Cloud. Its next work may " +
  "not have begun, or a finished result may still need confirmation. You cannot tell which, so do not guess. Ask the " +
  "person to check the connection, then type RETRY and press Return in the terminal running Studio. RETRY can start work " +
  "that has not begun and never repeats finished work. Do not keep waiting, and do not add or repeat any work for this. " +
  "Until the task goes on, do not report its work as done.";

type LimitsOf = (row: TaskRow) => CheckLimits | null;

/**
 * Says what can happen now, because a phase such as "review" does not tell a model whose turn it is. `prior` is the
 * revision of a confirmed earlier change, or null when none is confirmed. Then nothing here speaks of one, except after
 * `reference_incomplete`, because the host gives that problem only when it has read the earlier change. `hasCloudExit`
 * is true when the same answer holds `manualCloud`, and `isPaused` when it holds `cloudPaused`.
 */
function nextStep(
  row: TaskRow, may: readonly Permission[], limitsOf: LimitsOf, prior: number | null,
  isConversation: boolean, hasCloudExit: boolean, isPaused: boolean,
): string {
  const { applied, candidate, evidence, phase, problem, proofs, queued, seed } = row;
  const follow = isConversation ? WAIT_ON_REQUEST : "Call task__wait.";
  const isWeaker = evidence.consistent > 0;
  // Beside a shared Cloud exit code, the scan is only the one required check and not the only thing that ran.
  const scanNote = hasCloudExit ? SCAN_REQUIRED : SCAN_ONLY;
  /**
   * What the passes of this candidate leave open. An approval does not change that. Used only where everything required
   * has passed, so it never softens a failed or missing result, and only a weaker pass asks the host for its reason.
   */
  const caution = (canApprove: boolean): string => {
    if (isWeaker) return `${weakerPass(limitsOf(row))}${canApprove ? " before they approve a branch" : ""}.`;
    return isScanOnly(row) ? scanNote : "";
  };
  // The host refuses every other change while a message is queued, so this replaces the advice to make one.
  const queue = queued === undefined ? null : queueStep(queued, may);
  const pending = queue === null ? "" : ` ${queue}`;
  const revise = queue ??
    (may.includes("revise") ? "Call task__revise to try again." : "The person can change the request in Studio.");
  // Both are named only where the host accepts them. A branch closes the change that it holds and no later one.
  const isOpen = queue === null && (applied === null || applied.candidate !== candidate?.digest);
  const canFollowUp = isOpen && may.includes("followup");
  const room = roomFor(row);
  const left = roomLeft(room);
  // A full request takes no message at all, so every offer of one gives way to what the person can do.
  const within = (offer: string): string => (room > 0 ? `${offer}${left}` : REQUEST_FULL);
  const correct = canFollowUp ? within("Call task__followup to say what to correct.") : revise;
  const add = canFollowUp ? ` ${within("To add something to the request, call task__followup.")}` : "";
  // Once a check failed, proved less or ended without a result, this work can no longer end well, and the host queues
  // nothing after it.
  const canQueue = isOpen && may.includes("queue") && problem === null &&
    proofs.every(({ verdict }) => verdict === null || verdict === "passed");
  const replace = canFollowUp ? "To correct this work now, call task__followup, which replaces it. " : "";
  // The host replaces a message only while the work that it waits for still runs, and `steer` stands only there.
  // The new message takes the place of the old one, so it has the same room as if nothing waited.
  const swap = queued?.held === false && canReplace(may) && room > 0
    ? `${REPLACE_STEP}${left}${left === "" ? "" : " The old message does not count."}`
    : "";
  const steer = canQueue
    ? ` ${within(`${replace}To add something after this work, call task__queue.`)}`
    : `${add}${pending}${swap}`;
  // A verdict is final for its run, so work that still runs, was stopped or cannot be proven does not hide it.
  const failed = requiredWith("failed", row);
  const known = failed === "" ? "" : ` ${capitalized(failed)} already failed.${NO_CAUSE}`;
  const earlier = prior === null ? "" : priorStep(prior, phase, canFollowUp && room > 0);
  // A pause offers no other step, but it must not hide a failure that is already known.
  if (isPaused) return `${CLOUD_PAUSE}${known}`;
  switch (phase) {
    case "starting":
    case "working":
      return `The model is working. ${follow}${earlier}${steer}`;
    case "checking": {
      // The passed check is already counted, so a person hears at once what it was. Open reviews have their own report.
      const scanned = isConversation && isScanOnly(row) ? scanNote : "";
      return `The change is being checked.${known}${scanned} ${follow}${steer}`;
    }
    case "applying":
      return `Studio is creating the branch.${caution(false)} ${follow}${pending}`;
    case "stopping":
      return `The work is stopping. ${follow}${earlier}${pending}`;
    case "review": {
      // `blocked` names only one reason. Older work can hide a failed check, and a queued message is no failure.
      // Only a failure needs a correction. Without one, the same tool is offered in words that blame nothing.
      if (!hasPassed(row)) return `${unproven(row)}${failed === "" && canFollowUp ? add : ` ${correct}`}`;
      if (isEnding(row)) {
        return `The change is finished, and older work that it replaced is still ending. ${follow}${add}${pending}`;
      }
      // Nobody can approve a branch while a message is queued, so only the other case speaks of it.
      const open = caution(queue === null);
      if (problem !== null) {
        return "The last step did not finish and the problem says why. The change is kept. The person can look at it in " +
          `Studio.${open}${pending}`;
      }
      if (queue !== null) {
        // The row does not say why the host held it, so without a weaker pass this names only examples.
        const reason = isWeaker
          ? "A weaker pass does not start a queued message."
          : "The queued message did not start although no required check failed, for example because the repository or its " +
            "settings changed.";
        return `The change is finished, but no branch is possible while a message is queued.${open} ${reason} ${queue}`;
      }
      const branch = may.includes("propose")
        ? "To ask the person for its branch, call task__propose with this candidate."
        : "The person can create its branch in Studio.";
      return `The change is ready and nothing is running.${open} ${branch}${add}`;
    }
    case "deciding":
      return "The person decides about the branch in Studio. You cannot." +
        `${caution(true)} ${isConversation ? DECIDE_FIRST : "Call task__wait only if you need the decision."}${pending}`;
    case "applied": {
      const open = hasPassed(row) ? caution(false) : ` ${unproven(row)}`;
      // The task records the creation. Nobody looks at the branch again after that.
      return "Studio created a local branch. Its name and commit are in created. Its current Git state is unknown." +
        (`${open}${pending}` || " Nothing is left to do.");
    }
    case "stopped":
      return `The task was stopped.${known}${earlier}${queued?.held === true ? KEEP_HELD : ""} ${revise}`;
    case "failed": {
      // With a seed, an earlier revision had a change. So only this one may be called empty, whoever asks.
      const none = seed === null ? "There is no change." : "This revision has no change.";
      const edit = REFERENCE_STEPS.get(problem);
      if (edit !== undefined) {
        // The record stays without its advice to build on it, because the same references would only fail again.
        const record = prior === null ? "" : onRecord(prior);
        const wait = queue === null ? "" : ` ${EDIT_WAITS}${pending}`;
        return `${none} The problem says why.${record} ${edit}${wait}`;
      }
      return `${none} The problem says why.${earlier} ${correct}`;
    }
    case "unknown":
      return "Studio cannot prove how the work ended. Do not repeat it. The person has to look at it in Studio." +
        `${known}${earlier}${pending}`;
  }
}

/** Starts a sentence about some required reviews. `isMore` keeps them apart from those in the sentence before. */
function reviewsBy({ independent, total }: { independent: number; total: number }, isMore: boolean): string {
  const more = isMore ? "more " : "";
  if (total > 1) {
    return `${total} ${more}required reviews, ${independent === 0 ? "none" : independent} of them by another provider,`;
  }
  return `One ${more}required review by ${independent === 1 ? "another provider" : "the same provider as the coding agent"}`;
}

/**
 * Counts the required reviews of the current candidate that failed or have no result, and reports them in words that can
 * be read aloud. It is empty when there are none. It gives numbers only and never an id, a provider name or a finding.
 */
function openReviews({ candidate, phase, proofs }: TaskRow): JsonObject {
  if (candidate === null) return {};
  const count = (wanted: "failed" | null) => {
    const found = proofs.filter(({ kind, verdict }) => kind === "review" && verdict === wanted);
    return { total: found.length, independent: found.filter(({ independent }) => independent).length };
  };
  const failed = count("failed");
  const noResult = count(null);
  const facts: string[] = [];
  if (failed.total > 0) facts.push(`${reviewsBy(failed, false)} failed.`);
  if (noResult.total > 0) {
    // While checks run, a missing result can still come. Later it stays open why there is none.
    const state = phase === "checking" ? " yet" : ", which is neither a pass nor a failure";
    facts.push(`${reviewsBy(noResult, failed.total > 0)} ${noResult.total === 1 ? "has" : "have"} no result${state}.`);
  }
  return {
    ...(failed.total === 0 ? {} : { failed }),
    ...(noResult.total === 0 ? {} : { noResult }),
    ...(facts.length === 0 ? {} : { report: facts.join(" ") }),
  };
}

/**
 * Evidence stays in separate counts, because no single word may call a whole task verified. The words of a
 * queued message stay with the person.
 */
const summary = (
  row: TaskRow, may: readonly Permission[], limitsOf: LimitsOf, prior: number | null,
  isConversation: boolean, hasCloudExit: boolean, isPaused: boolean,
): JsonObject => {
  const { applied, blocked, candidate, evidence, id, phase, problem, queued, revision } = row;
  const step = nextStep(row, may, limitsOf, prior, isConversation, hasCloudExit, isPaused);
  return {
    task: nameOf(id, revision),
    phase,
    nextStep: `${step}${hasCloudExit ? MANUAL_CLOUD : ""}`,
    ...(isPaused ? { cloudPaused: true } : {}),
    blocked,
    problem,
    candidate: candidate?.digest ?? null,
    checks: { required: evidence.checks, passed: evidence.passed, definitionsChanged: evidence.consistent },
    reviews: { passed: evidence.reviews, independent: evidence.independent, ...openReviews(row) },
    failures: evidence.failures,
    created: applied === null ? null : { branch: applied.branch, commit: applied.commit },
    ...(queued === undefined ? {} : { queued: { id: queued.id, held: queued.held } }),
  };
};

/** Copies single numbers and nothing else, so whatever the host hands over beside them stays here. */
function plainCounts({ added, deleted, modified }: FileCounts): JsonObject | null {
  const total = added + modified + deleted;
  const isPlain = total > 0 && [total, added, modified, deleted].every((count) => Number.isSafeInteger(count) && count >= 0);
  return isPlain ? { total, added, modified, deleted } : null;
}

/** Opens one connection of an approved grant. Throws when the grant itself is not valid. */
export function openAttachment(options: AttachmentOptions): Attachment {
  const { client, isConversation = false, onFault, signal } = options;
  const now = options.now ?? Date.now;
  const grant = checkedGrant(options.grant);
  const { base, focus, repo, route } = grant;
  const waitMs = options.waitMs ?? WAIT_MS;
  const tools = toolsFor(grant, options.receipts !== undefined, isConversation);
  const offered = McpAdapter.project(tools.map(entryOf));
  let stage: "new" | "greeted" | "ready" = "new";
  let ended: End | null = null;
  let waiting: Wait | null = null;

  /** A clock that returns no usable time counts as expired. */
  const lapse = (): End | null => {
    if (signal.aborted) return "revoked";
    return now() < grant.expiresAt ? null : "expired";
  };

  const overflow = (): string => {
    ended = "too_large";
    return failure(null, RPC.request, `A message may hold at most ${MAX_MESSAGE_BYTES} bytes`);
  };

  const visible = (): TaskRow[] =>
    options.tasks().filter((task) => inScope(task, grant) && (focus === undefined || task.id === focus));

  /** What the evidence adds to an answer is only help, so evidence that cannot be read never costs the answer. */
  function evidenceOf<T>(read: () => T | null | undefined): T | null {
    try {
      return read() ?? null;
    } catch {
      onFault?.("attachment/evidence");
      return null;
    }
  }

  const limitsOf: LimitsOf = (row) => evidenceOf(() => options.limits?.(row));

  function countsOf(row: TaskRow): JsonObject | null {
    if (row.id !== focus || row.candidate === null) return null;
    return evidenceOf(() => {
      const found = options.fileCounts?.(row) ?? null;
      return found === null ? null : plainCounts(found);
    });
  }

  /** The Cloud exit code that the person shared for this exact change. Anything but a plain code is left out. */
  function cloudExitOf(row: TaskRow): number | null {
    if (row.id !== focus || row.candidate === null) return null;
    return evidenceOf(() => {
      const code = options.cloudExit?.(row);
      return isCloudExit(code) ? code : null;
    });
  }

  /**
   * True while work of this exact revision waits for a person because of Smithers Cloud. An open wait asks this at every
   * look, so a host that cannot tell counts as no pause and leaves no fault.
   */
  function isCloudPaused(row: TaskRow): boolean {
    if (!PAUSABLE.has(row.phase)) return false;
    try {
      return options.cloudPaused?.(row) === true;
    } catch {
      return false;
    }
  }

  /** The earlier change behind a revision that has none of its own. A revision that is not earlier is left out as a whole. */
  function priorOf(row: TaskRow): { revision: number; changedFiles: JsonObject } | null {
    if (row.id !== focus || row.candidate !== null || row.seed === null) return null;
    return evidenceOf(() => {
      const found = options.priorChange?.(row) ?? null;
      if (found === null) return null;
      const { revision } = found;
      const changedFiles = plainCounts(found.changedFiles);
      const isEarlier = Number.isSafeInteger(revision) && revision > 0 && revision < row.revision;
      return isEarlier && changedFiles !== null ? { revision, changedFiles } : null;
    });
  }

  /**
   * The message that left the queue of this task last. It copies three checked values and nothing beside them. One that
   * contradicts the row is left out, so a message that still waits is never called gone, and none is called advanced
   * without a later revision.
   */
  function departureOf(row: TaskRow): JsonObject | null {
    return evidenceOf(() => {
      const found = options.receipts?.departure(row.id) ?? null;
      if (found === null) return null;
      const { id, outcome, revision } = found;
      const latest = outcome === "advanced" ? row.revision - 1 : row.revision;
      const holds = isTicket(id) && id !== row.queued?.id && DEPARTURES.includes(outcome) &&
        Number.isSafeInteger(revision) && revision > 0 && revision <= latest;
      return holds ? { id, outcome, revision } : null;
    });
  }

  /**
   * The id that one accepted command gave its message. It belongs to that command, so a repeat gets it again after the
   * message has left. The status is never asked instead, because another message can wait there by now.
   */
  function ticketOf(task: string, seq: number, replaced?: string): string | null {
    return evidenceOf(() => {
      const found = options.receipts?.ticket(task, seq);
      return isTicket(found) && found !== replaced ? found : null;
    });
  }

  /**
   * `isCurrent` is false when the call named another revision than the one that the answer is about. Like `queued`, the
   * last departure belongs to the task and not to one revision, so it is there in both cases.
   * `showsCloud` is true only for `task__status` itself, so no other tool ever asks for a shared Cloud exit code.
   * Like the phase, a pause belongs to the revision that the answer names, so an old name in the call never hides it.
   */
  function describe(row: TaskRow, isCurrent = true, showsCloud = false): JsonObject {
    const lastQueue = departureOf(row);
    // Only one of the two is ever asked, because the first needs a candidate and the second needs none.
    const changedFiles = isCurrent ? countsOf(row) : null;
    const priorChange = isCurrent ? priorOf(row) : null;
    const cloudExit = isCurrent && showsCloud ? cloudExitOf(row) : null;
    return {
      ...summary(
        row, grant.may, limitsOf, priorChange?.revision ?? null, isConversation, cloudExit !== null, isCloudPaused(row),
      ),
      ...(lastQueue === null ? {} : { lastQueue }),
      ...(changedFiles === null ? {} : { changedFiles }),
      ...(priorChange === null ? {} : { priorChange }),
      ...(cloudExit === null ? {} : { manualCloud: { revision: row.revision, historical: true, code: cloudExit } }),
    };
  }

  /** Finds a task by its name. The revision is what the harness saw and may be old. */
  function locate(name: string): { row: TaskRow; expect: Subject } | null {
    const [, id, revision] = TASK_NAME.exec(name) ?? [];
    const row = visible().find((task) => task.id === id);
    return row === undefined ? null : { row, expect: { task: row.id, revision: Number(revision) } };
  }

  /** Pages follow the task id, so a change to one task never moves another between pages. */
  function status({ after = "", task = "" }: Arguments, showsCloud = false): Answer {
    if (after !== "" && task !== "") return refuse("status", "invalid_payload", "Pass task or after, not both.");
    if (task !== "") {
      const found = locate(task);
      if (found === null) return missing("status");
      const { expect, row } = found;
      return succeed({ repo, base, route, tasks: [describe(row, expect.revision === row.revision, showsCloud)], next: null });
    }
    const rows = visible()
      // Without its one task, a focus would look as if there had never been any work.
      .filter(({ id, phase }) => (focus !== undefined || phase !== "applied") && id > after)
      .sort((left, right) => (left.id < right.id ? -1 : 1));
    const page = rows.slice(0, PAGE_SIZE);
    const next = rows.length > page.length ? page.at(-1)?.id ?? null : null;
    return succeed({ repo, base, route, tasks: page.map((row) => describe(row, true, showsCloud)), next });
  }

  /** Answers when the task needs somebody, once `quit` is aborted or after `waitMs`, with the state at that time. */
  async function wait(task: string, quit: AbortSignal): Promise<Answer> {
    const from = locate(task)?.row.phase;
    for (const end = performance.now() + waitMs; performance.now() < end && lapse() === null && !quit.aborted;) {
      const row = locate(task)?.row;
      // Only a person can end a pause, so waiting any longer would just hide it from them.
      if (row === undefined || isCloudPaused(row)) break;
      if (!isMoving(row) && (row.phase !== "deciding" || from !== "deciding")) break;
      // It rejects only when `quit` is aborted, and the loop then ends.
      await sleep(POLL_MS, undefined, { signal: quit }).catch(() => {});
    }
    return locate(task) === null ? missing("wait") : status({ task });
  }

  /** Ends the open wait and frees its place, so its answer is never sent. The task does not notice. */
  function drop(): void {
    waiting?.quit.abort();
    waiting = null;
  }

  /** Frees the place of a wait right before its answer is sent. False when the wait was dropped before that. */
  function finish(wait: Wait): boolean {
    if (waiting !== wait) return false;
    waiting = null;
    return true;
  }

  /** Reaches only the open wait and only by its exact id, so a number never stands for a string. */
  function cancel(params: unknown): void {
    if (waiting === null || !isObject(params)) return;
    const { reason, requestId } = params;
    if (!isId(requestId) || requestId !== waiting.id) return;
    if (reason === undefined || typeof reason === "string") drop();
  }

  /**
   * Submits one command. Everything in it comes from the grant or from the arguments and never from newer
   * state, so a repeat has the same content and the store returns its first answer. For the same reason only
   * the host judges the phase and the ticket. A check here would refuse the repeat of a follow-up or a replacement
   * that was accepted.
   */
  async function change(name: Change, args: Arguments): Promise<Answer> {
    const { blocks = "", candidate = "", key = "", task = "", text = "", ticket } = args;
    if (!KEY.test(key)) {
      return refuse(name, "invalid_payload", "key must hold 8 to 64 letters, digits, dots, colons, dashes or underscores.");
    }
    const expect = name === "start" ? undefined : locate(task)?.expect;
    if (name !== "start" && expect === undefined) return missing(name);
    const payloads: Record<Change, JsonObject> = {
      start: { text, repo, base, route, branch: AUTO_BRANCH },
      revise: { text, route },
      followup: { text, route },
      queue: ticket === undefined ? { text, route } : { text, route, ticket },
      unqueue: { ticket: ticket ?? "" },
      stop: {},
      recheck: { candidate },
      propose: { candidate, branch: AUTO_BRANCH },
      suggest_view: { blocks },
    };
    const payload = payloads[name];
    const isSuggestion = name === "suggest_view";
    let command: string = name;
    if (isSuggestion) command = "suggest";
    // Only a ticket makes it a replacement, so a call without one never touches a message that waits.
    if (name === "queue" && ticket !== undefined) command = "replace_queued";
    const tag = `${TAG_PREFIX}${command}`;
    // A suggestion is no command to a task, so the task rules do not know it.
    if (isSuggestion ? !isBlocks(blocks) : readCommand(tag, payload, expect) === null) {
      return refuse(name, "invalid_payload", isSuggestion
        ? `blocks must hold different names from ${BLOCKS.join(",")} with a comma between them and no spaces.`
        : `text must hold 1 to ${LIMITS.textBytes} bytes. candidate and ticket must be the values from the status.` +
          (Buffer.byteLength(text) > LIMITS.textBytes ? lengthHint(name, ticket) : ""));
    }
    // The tool is not part of the identity, so one key cannot name two different actions.
    const identity = createHash("sha256").update(JSON.stringify([grant.id, grant.caller, key])).digest("hex");
    let reply: Reply;
    try {
      reply = await client.submit({ t: "submit", req: `mcp-${identity}`, tag, payload, expect });
    } catch {
      onFault?.("attachment/submit");
      return refuse(name, "unavailable", "The outcome is not known. Repeat this call with the same key.", "unknown");
    }
    if (reply.t === "accepted") {
      // A queued message, also one that replaced another, changes the revision only when it starts. A suggestion never
      // does. So both keep the name.
      const isNewRevision = name === "start" || name === "revise" || name === "followup";
      const assigned = name === "queue" ? ticketOf(reply.run, reply.seq, ticket) : null;
      return succeed({
        outcome: "accepted", task: nameOf(reply.run, (expect?.revision ?? 0) + (isNewRevision ? 1 : 0)),
        ...(assigned === null ? {} : { ticket: assigned }),
      });
    }
    let outcome: Outcome = "refused";
    if (reply.code === "unavailable") outcome = "unknown";
    if (reply.code === "reply_expired") outcome = "accepted";
    let { detail } = reply;
    if (isSuggestion && reply.code === "busy") detail = SUGGESTION_WAITS;
    if (reply.code === "queue_pending" && canReplace(grant.may)) detail = MESSAGE_WAITS;
    // The task can have changed since the host decided, so nothing here measures it to guess the reason.
    if (reply.code === "invalid_payload") detail += lengthHint(name, ticket);
    return refuse(name, reply.code, detail, outcome);
  }

  async function run({ name }: Tool, args: Arguments, quit: AbortSignal): Promise<Answer> {
    try {
      // Only here. A wait also ends with a status, and that one never shows a shared Cloud exit code.
      if (name === "status") return status(args, true);
      if (name === "wait") return await wait(args.task ?? "", quit);
      if (name !== "text") return await change(name, args);
      const found = locate(args.task ?? "");
      if (found === null) return missing(name);
      const { id, note, revision, text } = found.row;
      return succeed({ task: nameOf(id, revision), text, note });
    } catch {
      // `change` handles a failed submit itself, so only a read before it can end here.
      onFault?.("attachment/read");
      return refuse(name, "unavailable", "The workspace could not be read. This call changed nothing.");
    }
  }

  /** Runs one tool. A wait that finds the place free takes it and comes back while it is still open. */
  async function callTool(id: Id | null, params: unknown): Promise<string | Wait> {
    const { arguments: args = {}, name } = isObject(params) ? params : {};
    const tag = typeof name === "string" ? offered.byName.get(name)?.tag : undefined;
    const tool = tools.find((item) => tagOf(item) === tag);
    if (tool === undefined) return failure(id, RPC.params, "Unknown tool");
    const answered = ({ body, isError }: Answer): string =>
      result(id, { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError });
    if (!accepts(tool, args)) {
      return answered(refuse(tool.name, "invalid_payload", "The arguments must match the input schema exactly."));
    }
    if (tool.name !== "wait" || waiting !== null) {
      const found = await run(tool, args, AT_ONCE);
      // The read itself can find that access has ended. It then sees no tasks, and that is no status.
      if (tool.name === "status" && !found.isError && lapse() === null) options.onStatus?.();
      return answered(found);
    }
    const quit = new AbortController();
    // Access can end during the wait, and no status may leave after that.
    const answer = run(tool, args, quit.signal)
      .then((found) => (lapse() === null ? answered(found) : failure(id, RPC.ended, ENDED)));
    const opened: Wait = { id, quit, answer };
    waiting = opened;
    return opened;
  }

  async function handle(message: string | Uint8Array): Promise<string | null> {
    const found = await receive(message);
    if (found === null || typeof found === "string") return found;
    const reply = await found.answer;
    return finish(found) ? reply : null;
  }

  /** Handles one message completely, except that a wait may come back open. */
  async function receive(message: string | Uint8Array): Promise<string | Wait | null> {
    if (ended !== null) return null;
    if (Buffer.byteLength(message) > MAX_MESSAGE_BYTES) return overflow();
    const lapsed = lapse();
    const root = parse(message);
    const request = isObject(root) ? root : {};
    const id = isId(request.id) ? request.id : null;
    const isNotification = isObject(root) && !Object.hasOwn(root, "id");
    if (lapsed !== null) {
      ended = lapsed;
      if (isNotification) return null;
      return failure(id, RPC.ended, ENDED);
    }
    if (root === undefined) return failure(null, RPC.parse, "Parse error");
    const { method, params } = request;
    // A batch is an array, so it ends here as well.
    if (request.jsonrpc !== "2.0" || typeof method !== "string" || (id === null && !isNotification)) {
      return failure(id, RPC.request, "Invalid request");
    }
    if (isNotification) {
      if (method === "notifications/initialized" && stage === "greeted") stage = "ready";
      if (method === "notifications/cancelled") cancel(params);
      return null;
    }
    switch (method) {
      case "ping":
        return result(id, {});
      case "initialize":
        if (stage !== "new") return failure(id, RPC.request, "Already initialized");
        if (!isObject(params) || typeof params.protocolVersion !== "string") {
          return failure(id, RPC.params, "Invalid params");
        }
        stage = "greeted";
        return result(id, {
          protocolVersion: McpAdapter.protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "smithers-studio", version: "1.0.0" },
          instructions: instructionsFor(isConversation),
        });
      case "tools/list":
        return stage === "ready" ? result(id, { tools: offered.tools }) : failure(id, RPC.notReady, "Not initialized");
      case "tools/call":
        return stage === "ready" ? callTool(id, params) : failure(id, RPC.notReady, "Not initialized");
      default:
        return failure(id, RPC.method, "Method not found");
    }
  }

  async function serve(input: Readable, output: Writable): Promise<End> {
    const settle = (): End => (ended ??= signal.aborted ? "revoked" : "closed");
    const stop = (): void => {
      drop();
      input.destroy();
      output.destroy();
    };
    // These stay attached, because a broken pipe can still report an error after the end.
    input.on("error", stop);
    output.on("error", stop);
    output.on("close", stop);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    /** Settles once the pipe took the reply that is on its way out. Null while there is none. */
    let writing: Promise<void> | null = null;

    /** Sends one reply after the other and waits until the pipe took it. The reply of a dropped wait is not sent. */
    const send = async (reply: string, wait?: Wait): Promise<void> => {
      while (writing !== null) await writing;
      // Nothing may come between this check and the write, or a cancelled wait could still be answered.
      if (output.destroyed || (wait !== undefined && !finish(wait))) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      const done = (): void => {
        output.off("close", done);
        writing = null;
        resolve();
      };
      writing = promise;
      output.once("close", done);
      output.write(`${reply}\n`, done);
      await promise;
    };

    /** Takes a message only when no reply is on its way out, so a slow reader holds back new work. */
    const take = async (message: Uint8Array): Promise<string | Wait | null> => {
      while (writing !== null) await writing;
      return output.destroyed ? null : receive(message);
    };

    /** Settles when the latest wait was answered or dropped. It never rejects. */
    let delivered: Promise<void> = Promise.resolve();
    const frame = new Uint8Array(MAX_MESSAGE_BYTES);
    let size = 0;
    try {
      for await (const chunk of input) {
        const bytes: Uint8Array = chunk;
        for (let from = 0; from < bytes.length;) {
          const newline = bytes.indexOf(NEWLINE, from);
          const part = bytes.subarray(from, newline === -1 ? bytes.length : newline);
          if (size + part.length > frame.length) {
            await send(overflow());
            return settle();
          }
          frame.set(part, size);
          size += part.length;
          // Without its newline a message is not complete, so it never runs if the input ends here.
          if (newline === -1) break;
          from = newline + 1;
          const found = size === 0 ? null : await take(frame.subarray(0, size));
          size = 0;
          if (typeof found === "string") await send(found);
          // Only a wait is not awaited here, so the next message is read while it is open.
          else if (found !== null) delivered = found.answer.then((reply) => send(reply, found)).catch(stop);
          // The input may already be closed by a normal end, so only the output tells whether to go on.
          if (ended !== null || output.destroyed) return settle();
        }
      }
      // The input ended normally, so an open wait still gets its answer while the output can take it.
      await delivered;
    } catch {
      // The pipe broke or the grant was revoked. Both end the connection below.
    } finally {
      drop();
      await delivered;
      signal.removeEventListener("abort", stop);
      output.end();
    }
    return settle();
  }

  return { handle, ended: () => ended, serve };
}
