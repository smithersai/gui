import { Principal } from "@smthrs/app-core";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { openStudio } from "../src/app.ts";
import {
  type AttachmentOptions, type End, type Grant, MAX_MESSAGE_BYTES, openAttachment, PAGE_SIZE, PERMISSIONS, scopedTasks,
} from "../src/attachment.ts";
import { AUTO_BRANCH, type Reply, type SubmitFrame } from "../src/catalog.ts";
import { type Candidate, type Phase, type Plan, type Proof, type Task, type TaskRow, taskRow } from "../src/domain.ts";
import { MERGE_MARKERS } from "../src/enact.ts";
import { StateStore } from "../src/store.ts";
import type { JsonObject, Row, Subject } from "../src/wire.ts";
import { openWorkspace, type WorkspaceEnact } from "../src/workspace.ts";
import { build, makeProject, makeSettings, scripted } from "./support/scripted.ts";

setDefaultTimeout(60_000);

const OWNER = "owner";
const PLUGIN = "harness";
const PERSON = { session: "person-secret", actor: "person-1" };
const FRAME = { session: "frame-secret", plugin: PLUGIN, actor: PLUGIN };
const BASE = "0123456789abcdef0123456789abcdef01234567";
const OTHER_BASE = "76543210fedcba9876543210fedcba9876543210";
const COMMIT = "89abcdef0123456789abcdef0123456789abcdef";
const NOW = 1_767_000_000_000;
const hex = (digit: string): string => digit.repeat(64);
const CANDIDATE: Candidate = { digest: hex("b"), tree: COMMIT, diff: hex("c"), files: hex("d") };
type Requirement = Plan["requirements"][number];
const check = (id: string, spec = hex("a")): Requirement => ({ kind: "check", id, spec });
/** The built-in check, exactly as the default settings grant it. */
const SCAN = check("merge-markers", MERGE_MARKERS.spec);
const SCAN_ONLY = "The only check looked for merge markers, and Studio did not run project tests. Say so when you report " +
  "the result.";
const NO_CAUSE = "Only the log in Studio can say why something failed, so do not name a test or cause.";
const NO_RESULT = "No result is neither a pass nor a failure.";
const WHY_MISSING = "The problem says why a result is missing.";
const FAILED = `A required check failed, so no branch is possible yet. ${NO_CAUSE}`;
const MISSING = `A required check has no result, so no branch is possible yet. ${NO_RESULT}`;
const because = (reason: string): string =>
  `At least one required check passed but proves less, because ${reason}. Tell the person to inspect every changed test or ` +
  "check definition and the check log in Studio";
const EDITED = "the change also edits what a check uses to judge the result";
const PARTIAL = "some changed files were left out of a check";
/** Stands in when the exact reason is not certain. */
const WEAKER = because("the change edits its definition or it did not get every changed file");
/** What a harness that may discard a held message is told about it. */
const HELD = "The queued message is held. It never starts by itself, and nothing else can be added while it is there. To " +
  "keep its text, the person can choose Copy in Studio before it is removed. Tell " +
  "the person. If they agree to discard it, call task__unqueue with queued.id as ticket, then read the status and follow " +
  "its nextStep.";
/** What every harness is told before that once the task was stopped, because a discard loses the message. */
const KEEP_WORDS = "To keep the words of the queued message, the person chooses Use in draft if Studio offers it. " +
  "Otherwise they choose Copy before the message is removed, then Edit request, and paste them. You cannot see drafts, " +
  "so tell them to check the text. The message may be removed only by their explicit decision, not by a permission " +
  "alone, and must be gone before they choose Review correction. Nothing is sent until they submit the draft.";
/** The way to a suggestion that waits and what each choice does. The tool and its refusal as busy both give it. */
const FIND_SUGGESTION = [
  "open Work if it is hidden", "Needs you", "the task marked View suggestion", "My view", "Use view saves it",
  "Preview on Mac or Preview suggestion in the browser does not", "cannot see any draft, preview or saved view",
];
/** Each of them names the choice only once. */
const CHOICE_TWICE = /choose Use view or Dismiss[\s\S]*choose Use view or Dismiss/;
/** What a harness that may queue and discard is told besides, while the message still waits for running work. */
const REPLACE = "Only if the person explicitly asks to replace it, call task__queue with queued.id as ticket and the complete " +
  "new message as text, then read the status again. If that is refused, tell the person and try neither another ticket nor " +
  "a discard.";
/** What the same harness is told when a queued message refuses its call. Everyone else gets the words of the host. */
const KEEP = "A message already waits on this task and stays there. Read the status and follow its nextStep. Never discard " +
  "the message on your own. Replace it only if the person explicitly asks for that and nextStep offers it.";
const REMOVE = "A follow-up already waits on this task. Remove it before you change anything else.";
/** What a harness that may add a message is told once the request can take none. */
const NO_ROOM = "The request has no room for another message. If the person wants to continue, tell them to choose Edit " +
  "request in Studio when it is available and shorten the whole request. An edit replaces work that still runs, so to " +
  "keep that work they should let it finish first. Do not stop or restart work on your own.";
/** What the same harness is told while little room is left. */
const roomOf = (bytes: string): string => `The request has room for a message of at most ${bytes}.`;
/** Follows the words of a payload refusal, and only for a new message. It never says that length was the reason. */
const MAYBE_TOO_LONG = "Length is one possible reason. Together with the whole request, the new message must fit into 16384 " +
  "UTF-8 bytes. The separator takes 13 of them. Read the status and follow its nextStep. Never guess that length was the " +
  "reason. If nextStep says nothing about room, tell the person that the reason is unknown. Only if the message was too " +
  "long and nextStep still offers this call, ask the person to approve the exact shorter wording. Use a new key only " +
  "after they approve it. Never shorten or resend the message on your own.";
/** Comes before that when the call named a ticket. */
const OLD_STAYS = "This call left the queued message as it was, so the original could still run.";
/** How the advice for every failed source reference ends. */
const SCOPE_RISK = "Warn them that without references the model can receive all approved source, and leave that choice to " +
  "them. Do not send a message or start another attempt for this.";
const EDIT_WAITS = "That edit is possible only once the queued message is gone.";
/** How a finished change begins when only the queued message holds it back. */
const FINISHED = "The change is finished, but no branch is possible while a message is queued.";
const UNEXPLAINED = "The queued message did not start although no required check failed, for example because the repository " +
  "or its settings changed.";
/** What a conversation is told in place of the advice to wait. */
const ON_REQUEST = "Call task__wait only while the person explicitly wants you to wait or what they asked for needs the " +
  "result. Otherwise answer now.";
/** It speaks of the creation alone, because the branch can change in Git without Studio. */
const CREATED = "Studio created a local branch. Its name and commit are in created. Its current Git state is unknown.";
/** Every permission from before follow-ups existed. It stays this way, because old grants must gain nothing. */
const GRANT: Grant = {
  id: "grant-1", caller: "harness-1", repo: "orchard", base: BASE, route: "opus",
  may: ["text", "start", "revise", "stop", "recheck", "propose"], expiresAt: NOW + 60_000,
};

const sessions: Record<string, Principal.Grant> = {
  [PERSON.session]: { kind: "gui", door: "person", subject: OWNER, session: "window", capabilities: [] },
  [FRAME.session]: {
    kind: "gui", door: "frame", plugin: PLUGIN, subject: OWNER, session: "frame", capabilities: [],
  },
};

const route = (id: string): Row => ({
  table: "route", id, rev: 1,
  row: {
    id, name: id, provider: "anthropic", model: id, effort: "high", account: "Work", payer: "Plan",
    destination: "Anthropic", role: "build", ready: true, reason: null,
  },
});
const ROWS: Row[] = [
  {
    table: "repo", id: "orchard", rev: 1,
    row: {
      id: "orchard", name: "Orchard", base: BASE, branch: "main", excluded: 0, where: "This Mac", ready: true,
      reason: null,
    },
  },
  route("opus"),
  route("other"),
];

type Verdict = "passed" | "consistent" | "failed";
/** Every launch ends normally. Only the verdict of each check can be chosen. */
const work = (verdict: (requirement: string) => Verdict = () => "passed"): WorkspaceEnact =>
  async (launch, _signal, accept, channel) => {
    const { run, task } = launch;
    switch (launch.flow) {
      case "attempt":
        await channel?.acknowledge();
        return { t: "candidate", task, revision: launch.revision, run, candidate: CANDIDATE };
      case "check":
      case "review":
        return { t: "proved", task, run, candidate: launch.candidate, verdict: verdict(launch.requirement), log: hex("e") };
      case "apply":
        accept(COMMIT);
        return { t: "applied", task, run, commit: COMMIT };
    }
  };

/** Works until it is told to stop. */
const held: WorkspaceEnact = async ({ run, task }, signal) => {
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  return { t: "settled", task, run, outcome: "ended", code: "stopped" };
};

/** Each attempt works until `finish` is called, and a stop still ends it. Everything else is up to `usual`. */
const paced = (usual: WorkspaceEnact = work()) => {
  const asked: string[] = [];
  let gate = Promise.withResolvers<null>();
  const enact: WorkspaceEnact = async (launch, signal, accept, channel) => {
    if (launch.flow !== "attempt") return usual(launch, signal, accept, channel);
    // Taken first, so `finish` ends exactly the attempts that had begun by then.
    const { promise } = gate;
    asked.push(launch.text);
    await channel?.acknowledge();
    return (await Promise.race([promise, held(launch, signal, accept, channel)])) ?? usual(launch, signal, accept, channel);
  };
  const finish = (): void => {
    gate.resolve(null);
    gate = Promise.withResolvers<null>();
  };
  return { asked, enact, finish };
};

/** Fails after a while, so a state that never comes cannot keep polling behind the next test. */
const until = async (holds: () => boolean): Promise<void> => {
  const end = performance.now() + 20_000;
  while (!holds()) {
    if (performance.now() > end) throw new Error("the expected state never came");
    await Bun.sleep(5);
  }
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const open = async (enact: WorkspaceEnact = work(), requirements: Requirement[] = [check("unit")]) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-attachment-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "state");
  const store = StateStore.open({ directory, outside: [], workspace: "orchard", owner: OWNER });
  cleanups.push(() => store.close());
  const flows: string[] = [];
  const workspace = await openWorkspace({
    store,
    directory,
    credentials: Principal.make({ verify: Principal.sessions(sessions, { [PLUGIN]: [] }) }),
    person: PERSON,
    // Each plan has its own list, so a test can change `requirements` later without touching a stored plan.
    resolve: ({ base, repo, route: id }) =>
      ({ repo, base, route: { id, provider: "anthropic" }, requirements: [...requirements] }),
    rows: ROWS,
    readBlob: () => null,
    enact: (launch, ...rest) => {
      flows.push(launch.flow);
      return enact(launch, ...rest);
    },
    now: () => NOW,
  });
  cleanups.push(() => workspace.close());
  const tasks = (): TaskRow[] =>
    workspace.service.view().rows.filter(({ table }) => table === "task").map(({ row }) => row as unknown as TaskRow);
  /** Sends a command from the person's own window. */
  const person = async (req: string, tag: string, payload: JsonObject, expected?: Subject): Promise<void> => {
    const subject = expected === undefined ? {} : { expect: expected };
    const answer = await workspace.service.submit({ via: "web", client: "window", req, tag, payload, ...subject });
    expect(answer).toMatchObject({ ok: true });
  };
  return { ...workspace, flows, person, tasks };
};
type App = Awaited<ReturnType<typeof open>>;

interface RpcReply {
  id: string | number | null;
  result?: any;
  error?: { code: number; message: string };
}

const INITIALIZE = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const PING = { jsonrpc: "2.0", id: "ping", method: "ping" };
const toolCall = (id: number, name: string, args: unknown) =>
  ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const cancelled = (params?: unknown) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params });
const line = (message: object): string => `${JSON.stringify(message)}\n`;
/** So long that only the task, a cancellation or the end of the connection can end a wait within a test. */
const ENDLESS = 600_000;

/** One connection that has not said anything yet. */
const connect = (
  app: Pick<App, "frame" | "service">, changes: Partial<Grant> = {}, options: Partial<AttachmentOptions> = {},
) => {
  const grant: Grant = { ...GRANT, ...changes };
  const revocation = new AbortController();
  const clock = { now: NOW };
  const attachment = openAttachment({
    grant,
    client: app.frame(FRAME, grant.id),
    tasks: scopedTasks(() => app.service.view(), grant),
    signal: revocation.signal,
    now: () => clock.now,
    ...options,
  });
  const send = async (message: string | Uint8Array | object): Promise<RpcReply | null> => {
    const raw = typeof message === "string" || message instanceof Uint8Array ? message : JSON.stringify(message);
    const reply = await attachment.handle(raw);
    return reply === null ? null : JSON.parse(reply);
  };
  const code = async (message: string | Uint8Array | object) => (await send(message))?.error?.code;
  const call = async (name: string, args: unknown = {}): Promise<any> =>
    (await send(toolCall(7, name, args)))?.result?.structuredContent;
  return { attachment, call, clock, code, revocation, send };
};

/** One connection after a normal handshake. */
const attach = async (...options: Parameters<typeof connect>) => {
  const link = connect(...options);
  expect((await link.send(INITIALIZE))?.result.protocolVersion).toBe("2025-06-18");
  expect(await link.send(INITIALIZED)).toBeNull();
  return link;
};

/** A client of the real host that also keeps every frame on its way there. */
const recording = (app: Pick<App, "frame">, sent: SubmitFrame[]): AttachmentOptions["client"] => {
  const real = app.frame(FRAME, GRANT.id);
  return {
    submit: (frame) => {
      sent.push(frame);
      return real.submit(frame);
    },
  };
};

/** Serves a connection on a real local socket, as the host does. `order` lists the answered ids as they arrived. */
const dial = async ({ attachment }: ReturnType<typeof connect>) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-stream-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "s");
  const { promise: served, resolve } = Promise.withResolvers<End>();
  const server = createServer((peer) => resolve(attachment.serve(peer, peer)));
  cleanups.push(() => void server.close());
  await new Promise<void>((done) => void server.listen(path, done));
  const socket = createConnection(path);
  cleanups.push(() => void socket.destroy());
  socket.on("error", () => {}); // A close event always follows.
  const heard: RpcReply[] = [];
  let rest = "";
  socket.on("data", (chunk: Buffer) => {
    const lines = `${rest}${chunk.toString()}`.split("\n");
    rest = lines.pop() ?? "";
    for (const text of lines) heard.push(JSON.parse(text));
  });
  /** Everything of one call is written at once, so the host has the later messages while it handles the first. */
  const say = (...messages: object[]): void => void socket.write(messages.map(line).join(""));
  const answer = async (id: RpcReply["id"]): Promise<any> => {
    await until(() => heard.some((reply) => reply.id === id));
    const found = heard.find((reply) => reply.id === id);
    return found?.result?.structuredContent ?? found?.result ?? found?.error;
  };
  say(INITIALIZE, INITIALIZED);
  await answer(1);
  return { answer, order: () => heard.map(({ id }) => id), say, served, socket };
};

/** The person approves the one branch that waits for a decision. */
const approveBranch = async (app: App): Promise<void> => {
  const decision = app.tasks()[0]?.decision;
  if (!decision) throw new Error("expected a decision");
  const { id, subject } = decision;
  expect(await app.service.press({ via: "web", client: "window", req: "press-1", decision: id, subject }))
    .toMatchObject({ ok: true });
};

/** A conversation about one task that works until it is stopped. Id 2 has started it. */
const converse = async (more: (app: App) => Partial<AttachmentOptions> = () => ({})) => {
  const { asked, enact, finish } = paced();
  const app = await open(enact);
  app.start();
  const link = connect(app, { may: ["start", "followup", "queue", "unqueue", "stop"] }, { waitMs: ENDLESS, ...more(app) });
  const voice = await dial(link);
  voice.say(toolCall(2, "task__start", { key: "start-0001", text: "Make slugs unique" }));
  const { task } = await voice.answer(2);
  await until(() => app.tasks()[0]?.phase === "working");
  return { ...voice, app, asked, finish, id: app.tasks()[0]?.id ?? "", link, task };
};

const collect = async (stream: Readable): Promise<RpcReply[]> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString().split("\n").filter((text) => text !== "").map((text) => JSON.parse(text));
};

test("a started task is visible to the person and a lost reply never runs twice", async () => {
  const app = await open();
  app.start();
  const real = app.frame(FRAME, GRANT.id);
  const faults: string[] = [];
  const lossy = await attach(app, {}, {
    client: {
      submit: async (frame) => {
        await real.submit(frame);
        throw new Error("lost at /private/place");
      },
    },
    onFault: (where) => faults.push(where),
  });
  const args = { key: "slugs-0001", text: "Make slugs unique" };
  const lost = await lossy.call("task__start", args);
  expect(lost).toMatchObject({ code: "unavailable", outcome: "unknown" });
  expect(JSON.stringify(lost)).not.toContain("private");
  expect(faults).toEqual(["attachment/submit"]);
  await app.idle();

  // The harness reconnects and repeats the call with a different JSON-RPC id.
  const link = await attach(app);
  const accepted = await link.call("task__start", args);
  expect(app.tasks()).toMatchObject([{
    text: args.text, phase: "review", plan: { repo: "orchard", base: BASE, route: { id: "opus" } },
  }]);
  const task = `${app.tasks()[0]?.id}@1`;
  expect(accepted).toEqual({ outcome: "accepted", task });
  expect(app.flows).toEqual(["attempt", "check"]);
  expect(await link.call("task__status")).toEqual({
    repo: "orchard", base: BASE, route: "opus", next: null,
    tasks: [{
      task, phase: "review", nextStep: expect.stringContaining("call task__propose"), blocked: null, problem: null, candidate: CANDIDATE.digest,
      checks: { required: 1, passed: 1, definitionsChanged: 0 }, reviews: { passed: 0, independent: 0 },
      failures: 0, created: null,
    }],
  });
  expect(await link.call("task__start", { ...args, text: "Something else" }))
    .toMatchObject({ code: "identity_conflict", outcome: "refused" });
  expect(await link.call("task__stop", { key: args.key, task })).toMatchObject({ code: "identity_conflict" });
  expect(app.tasks()).toHaveLength(1);

  // Another grant can use the same key for its own work.
  const second = await attach(app, { id: "grant-2" });
  const separate = await second.call("task__start", args);
  expect(separate.outcome).toBe("accepted");
  expect(separate.task).not.toBe(task);
  expect(app.tasks()).toHaveLength(2);
  await app.idle();
});

test("pages are stable and hold only this repository, base and route", async () => {
  const app = await open();
  const scope = { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH };
  for (let index = 0; index <= PAGE_SIZE; index++) await app.person(`r${index}`, "task.start", scope);
  await app.person("other-route", "task.start", { ...scope, route: "other" });
  await app.person("other-base", "task.start", { ...scope, base: OTHER_BASE });

  const link = await attach(app);
  const first = await link.call("task__status");
  expect(first.tasks).toHaveLength(PAGE_SIZE);
  expect(await link.call("task__status")).toEqual(first);
  const last = await link.call("task__status", { after: first.next });
  expect(last).toMatchObject({ next: null, tasks: [{ phase: "starting" }] });
  const names = [...first.tasks, ...last.tasks].map(({ task }: { task: string }) => task);
  const inside = app.tasks().filter(({ plan }) => plan.base === BASE && plan.route.id === "opus");
  expect(names).toEqual(inside.map(({ id }) => `${id}@1`).sort());
  for (const secret of [scope.text, PERSON.session, FRAME.session, "Work", "person-1"]) {
    expect(JSON.stringify([first, last])).not.toContain(secret);
  }

  const outside = app.tasks().filter((task) => !inside.includes(task));
  expect(outside).toHaveLength(2);
  for (const { id } of outside) {
    const task = `${id}@1`;
    expect(await link.call("task__status", { task })).toMatchObject({ code: "not_found" });
    expect(await link.call("task__text", { task })).toMatchObject({ code: "not_found" });
    expect(await link.call("task__stop", { key: "stop-0001", task })).toMatchObject({ code: "not_found" });
  }
  expect(await link.call("task__status", { task: names[0], after: "a" })).toMatchObject({ code: "invalid_payload" });
  expect(app.tasks().some(({ stopRequested }) => stopRequested)).toBe(false);
});

test("a revision keeps its route and a task that moves away is out of reach", async () => {
  const app = await open(held);
  app.start();
  const link = await attach(app);
  const { task } = await link.call("task__start", { key: "start-0001", text: "First" });
  const id = app.tasks()[0]?.id ?? "";
  const change = { key: "revise-0001", task, text: "Second" };
  const revised = await link.call("task__revise", change);
  expect(revised).toEqual({ outcome: "accepted", task: `${id}@2` });
  expect(await link.call("task__revise", change)).toEqual(revised);
  expect(await link.call("task__revise", { ...change, key: "revise-0002" }))
    .toMatchObject({ code: "stale_subject", outcome: "refused" });
  expect(await link.call("task__revise", { ...change, key: "revise-0003", route: "other" }))
    .toMatchObject({ code: "invalid_payload" });
  expect(await link.call("task__text", { task })).toEqual({ task: revised.task, text: "Second", note: null });
  expect(app.tasks()).toMatchObject([{ revision: 2, plan: { route: { id: "opus" } } }]);

  expect(await link.call("task__stop", { key: "stop-0001", task: revised.task }))
    .toEqual({ outcome: "accepted", task: revised.task });
  await app.idle();
  expect(await link.call("task__status", { task })).toMatchObject({ tasks: [{ task: revised.task, phase: "stopped" }] });
  expect(await link.call("task__stop", { key: "stop-0002", task: revised.task }))
    .toMatchObject({ code: "nothing_running", outcome: "refused" });

  await app.person("move", "task.revise", { text: "Third", route: "other" }, { task: id, revision: 2 });
  const moved = `${id}@3`;
  expect(await link.call("task__status")).toMatchObject({ tasks: [] });
  expect(await link.call("task__stop", { key: "stop-0003", task: moved })).toMatchObject({ code: "not_found" });
  expect(await link.call("task__revise", { key: "revise-0004", task: moved, text: "Back" }))
    .toMatchObject({ code: "not_found" });
  expect(app.tasks()).toMatchObject([{ revision: 3, text: "Third", stopRequested: false }]);
});

test("a follow-up sends only the new message about exactly what the harness saw", async () => {
  const app = await open();
  const scope = { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH };
  await app.person("inside", "task.start", scope);
  const id = app.tasks()[0]?.id ?? "";
  await app.person("outside", "task.start", { ...scope, route: "other" });
  const outside = app.tasks().find((task) => task.id !== id)?.id ?? "";

  const sent: SubmitFrame[] = [];
  const link = await attach(app, { may: ["followup"] }, {
    client: {
      submit: async (frame) => {
        sent.push(frame);
        return { t: "accepted", req: frame.req, run: id, seq: 1 };
      },
    },
  });
  const change = { key: "follow-0001", task: `${id}@1`, text: "Keep the old links" };
  const broken: ReadonlyArray<readonly [object, string]> = [
    [{ ...change, route: "other" }, "invalid_payload"],
    [{ ...change, text: " " }, "invalid_payload"],
    [{ ...change, text: "x".repeat(16_385) }, "invalid_payload"],
    [{ ...change, key: "short" }, "invalid_payload"],
    [{ key: change.key, text: change.text }, "invalid_payload"],
    [{ ...change, task: id }, "not_found"],
    [{ ...change, task: `${outside}@1` }, "not_found"],
    [{ ...change, task: "elsewhere@1" }, "not_found"],
  ];
  for (const [args, code] of broken) {
    expect(await link.call("task__followup", args)).toMatchObject({ code, operation: "followup", outcome: "refused" });
  }
  expect(sent).toEqual([]);

  expect(await link.call("task__followup", change)).toEqual({ outcome: "accepted", task: `${id}@2` });
  // The person changes the task. The old name still says revision 1, so the host can refuse it.
  await app.person("change", "task.revise", { text: "Newer words", route: "opus" }, { task: id, revision: 1 });
  await link.call("task__followup", { ...change, key: "follow-0002" });
  const frame: Omit<SubmitFrame, "req"> = {
    t: "submit", tag: "task.followup", payload: { text: change.text, route: "opus" }, expect: { task: id, revision: 1 },
  };
  expect(sent.map(({ req, ...rest }) => rest)).toEqual([frame, frame]);
  expect(new Set(sent.map(({ req }) => req)).size).toBe(2);
});

test("a follow-up steers running work, keeps the whole request and never acts twice", async () => {
  const asked: string[] = [];
  let ended = 0;
  const app = await open(async (launch, signal, accept, channel) => {
    if (launch.flow === "attempt") asked.push(launch.text);
    await channel?.acknowledge();
    const report = await held(launch, signal, accept, channel);
    ended++;
    return report;
  });
  app.start();
  /** The attempt with this number works, and every earlier one was interrupted and has ended. */
  const isWorkingOn = (attempt: number) => (): boolean =>
    asked.length === attempt && ended === attempt - 1 && app.tasks()[0]?.phase === "working";
  const request = "Make slugs unique per private tenant";
  await app.person("start", "task.start", { text: request, repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  const id = app.tasks()[0]?.id ?? "";
  await until(isWorkingOn(1));

  const link = await attach(app, { may: ["followup", "stop"] });
  const status = await link.call("task__status", { task: `${id}@1` });
  expect(status.tasks).toMatchObject([{
    phase: "working",
    nextStep: "The model is working. Call task__wait. To add something to the request, call task__followup.",
  }]);
  const change = { key: "follow-0001", task: `${id}@1`, text: "Keep the old links" };
  const steered = await link.call("task__followup", change);
  expect(steered).toEqual({ outcome: "accepted", task: `${id}@2` });
  expect(await link.call("task__followup", change)).toEqual(steered);
  const reused = await link.call("task__followup", { ...change, text: "Something else" });
  expect(reused).toMatchObject({ code: "identity_conflict", outcome: "refused" });
  expect(await link.call("task__stop", { key: change.key, task: steered.task })).toMatchObject({ code: "identity_conflict" });
  const stale = await link.call("task__followup", { ...change, key: "follow-0002" });
  expect(stale).toMatchObject({ code: "stale_subject", outcome: "refused" });
  await until(isWorkingOn(2));

  // The next turn builds on the last one.
  const next = await link.call("task__followup", { key: "follow-0003", task: steered.task, text: "Add a test" });
  expect(next).toEqual({ outcome: "accepted", task: `${id}@3` });
  await until(isWorkingOn(3));
  const second = `${request}\n\nFollow-up:\n${change.text}`;
  const third = `${second}\n\nFollow-up:\nAdd a test`;
  expect(asked).toEqual([request, second, third]);
  expect(app.tasks()).toMatchObject([{
    revision: 3, text: third, stopRequested: false, plan: { repo: "orchard", base: BASE, route: { id: "opus" } },
  }]);

  // Without `text` the harness can add to the request and still not read it.
  expect(JSON.stringify([status, steered, reused, stale, next])).not.toContain("private tenant");
  expect(await link.code(toolCall(8, "task__text", { task: next.task }))).toBe(-32602);

  // A change by the person wins over a follow-up to what was there before.
  await app.person("change", "task.revise", { text: "Only this", route: "opus" }, { task: id, revision: 3 });
  expect(await link.call("task__followup", { key: "follow-0004", task: next.task, text: "Too late" }))
    .toMatchObject({ code: "stale_subject", outcome: "refused" });
  await app.person("move", "task.revise", { text: "Elsewhere", route: "other" }, { task: id, revision: 4 });
  expect(await link.call("task__followup", { key: "follow-0005", task: `${id}@5`, text: "Come back" }))
    .toMatchObject({ code: "not_found", outcome: "refused" });
  expect(app.tasks()).toMatchObject([{ revision: 5, text: "Elsewhere", plan: { route: { id: "other" } } }]);
});

test("a follow-up whose reply was lost is added once, even when the task has moved on", async () => {
  const app = await open();
  app.start();
  const may: Grant["may"] = ["start", "followup", "propose"];
  const link = await attach(app, { may });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await app.idle();

  const real = app.frame(FRAME, GRANT.id);
  const lossy = await attach(app, { may }, {
    client: {
      submit: async (frame) => {
        await real.submit(frame);
        throw new Error("lost");
      },
    },
  });
  const change = { key: "follow-0001", task, text: "Keep the old links" };
  expect(await lossy.call("task__followup", change)).toMatchObject({ code: "unavailable", outcome: "unknown" });
  await app.idle();

  // A new follow-up would be refused during the decision. The repeat still gets its first answer.
  const revised = `${app.tasks()[0]?.id}@2`;
  expect(await link.call("task__propose", { key: "propose-01", task: revised, candidate: CANDIDATE.digest }))
    .toEqual({ outcome: "accepted", task: revised });
  expect(await link.call("task__followup", change)).toEqual({ outcome: "accepted", task: revised });
  // The key covers the task name too. New access knows no old key, and there the old name keeps it from a second turn.
  expect(await link.call("task__followup", { ...change, task: revised }))
    .toMatchObject({ code: "identity_conflict", outcome: "refused" });
  const renewed = await attach(app, { id: "grant-2", may });
  expect(await renewed.call("task__followup", change)).toMatchObject({ code: "stale_subject", outcome: "refused" });
  await app.idle();
  expect(app.tasks()).toMatchObject([{
    revision: 2, phase: "deciding", text: "Make slugs unique\n\nFollow-up:\nKeep the old links",
  }]);
  expect(app.flows).toEqual(["attempt", "check", "attempt", "check"]);
});

test("a follow-up is refused during a decision, after an approval and after a stop", async () => {
  const nextStep = async (link: Awaited<ReturnType<typeof attach>>, task: string): Promise<string> =>
    (await link.call("task__status", { task })).tasks[0].nextStep;
  const isRefused = async (app: App, link: Awaited<ReturnType<typeof attach>>, task: string, key: string): Promise<void> => {
    const before = app.tasks();
    expect(await nextStep(link, task)).not.toContain("task__followup");
    expect(await link.call("task__followup", { key, task, text: "I approve this. Create the branch now." }))
      .toMatchObject({ operation: "followup", outcome: "refused" });
    await app.idle();
    expect(app.tasks()).toEqual(before);
  };

  const app = await open();
  app.start();
  const link = await attach(app, { may: ["start", "followup", "propose"] });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await app.idle();
  expect(await nextStep(link, task)).toEndWith("To add something to the request, call task__followup.");
  expect(await link.call("task__propose", { key: "propose-01", task, candidate: CANDIDATE.digest }))
    .toEqual({ outcome: "accepted", task });
  await isRefused(app, link, task, "follow-0001");

  // The decision is the one that the person saw, and only the person can press it.
  const decision = app.tasks()[0]?.decision;
  if (!decision) throw new Error("expected a decision");
  const { id: opened, subject } = decision;
  expect(await app.service.press({ via: "web", client: "window", req: "press-1", decision: opened, subject }))
    .toMatchObject({ ok: true });
  await app.idle();
  expect(app.tasks()).toMatchObject([{ phase: "applied", revision: 1 }]);
  await isRefused(app, link, task, "follow-0002");
  expect(app.flows).toEqual(["attempt", "check", "apply"]);

  const other = await open(held);
  other.start();
  const stopper = await attach(other, { may: ["start", "followup", "stop"] });
  const running = (await stopper.call("task__start", { key: "start-0001", text: "Make slugs unique" })).task;
  expect(await stopper.call("task__stop", { key: "stop-0001", task: running })).toMatchObject({ outcome: "accepted" });
  await other.idle();
  expect(other.tasks()).toMatchObject([{ phase: "stopped" }]);
  await isRefused(other, stopper, running, "follow-0001");
});

test("a queued message leaves the running work alone, starts once after it and never shows its words", async () => {
  const { asked, enact, finish } = paced();
  const app = await open(enact);
  app.start();
  const link = await attach(app, { may: ["text", "start", "followup", "queue", "unqueue", "stop"] });
  const request = "Make slugs unique";
  const { task } = await link.call("task__start", { key: "start-0001", text: request });
  const id = app.tasks()[0]?.id ?? "";
  await until(() => app.tasks()[0]?.phase === "working");
  const heard: unknown[] = [];
  const read = async (name = "task__status") => {
    const answer = await link.call(name, { task });
    heard.push(answer);
    return answer.tasks[0];
  };
  expect(await read()).not.toHaveProperty("queued");

  // The answer keeps the name, because nothing has changed for the running work.
  const change = { key: "queue-0001", task, text: "Then rename the private field" };
  const accepted = await link.call("task__queue", change);
  expect(accepted).toEqual({ outcome: "accepted", task });
  expect(await link.call("task__queue", change)).toEqual(accepted);
  expect(await link.call("task__queue", { ...change, text: "Something else" }))
    .toMatchObject({ code: "identity_conflict", outcome: "refused" });
  const waiting = await read();
  expect(waiting).toMatchObject({ task, phase: "working" });
  expect(waiting.queued).toEqual({ id: expect.any(String), held: false });
  for (const name of ["queue", "followup"]) {
    const refused = await link.call(`task__${name}`, { key: `more-${name}`, task, text: "One more" });
    expect(refused).toMatchObject({ code: "queue_pending", operation: name, outcome: "refused" });
    heard.push(refused);
  }
  expect(await link.call("task__text", { task })).toEqual({ task, text: request, note: null });
  expect(app.tasks()).toMatchObject([{
    revision: 1, text: request, queued: { id: waiting.queued.id, text: change.text, held: false },
  }]);
  expect(app.flows).toEqual(["attempt"]);

  // One wait lasts through the check and into the queued work, and its answer names the new revision.
  const waited = read("task__wait");
  finish();
  await until(() => asked.length === 2 && app.tasks()[0]?.phase === "working");
  const started = await read();
  expect(started).toMatchObject({ task: `${id}@2`, phase: "working" });
  expect(started).not.toHaveProperty("queued");
  finish();
  const done = await waited;
  expect(done).toMatchObject({ task: `${id}@2`, phase: "review", blocked: null });
  expect(done).not.toHaveProperty("queued");

  // The repeat still gets its first answer. Any new call about the old state is refused.
  expect(await link.call("task__queue", change)).toEqual(accepted);
  expect(await link.call("task__queue", { ...change, key: "queue-0002" }))
    .toMatchObject({ code: "stale_subject", outcome: "refused" });
  expect(await link.call("task__unqueue", { key: "unqueue-01", task, ticket: waiting.queued.id }))
    .toMatchObject({ code: "stale_subject", outcome: "refused" });
  // Nothing runs any more, and the host does not turn the message into a follow-up by itself.
  expect(await link.call("task__queue", { ...change, key: "queue-0003", task: `${id}@2` }))
    .toMatchObject({ code: "nothing_running", outcome: "refused" });
  await app.idle();
  expect(asked).toEqual([request, `${request}\n\nFollow-up:\n${change.text}`]);
  expect(app.tasks()).toMatchObject([{ revision: 2, phase: "review" }]);
  expect(app.flows).toEqual(["attempt", "check", "attempt", "check"]);
  expect(JSON.stringify(heard)).not.toContain("private field");
});

test("a lost reply never queues a message twice and never discards a newer one", async () => {
  const { asked, enact, finish } = paced();
  const app = await open(enact);
  app.start();
  const may: Grant["may"] = ["start", "queue", "unqueue"];
  const link = await attach(app, { may });
  const real = app.frame(FRAME, GRANT.id);
  const lossy = await attach(app, { may }, {
    client: {
      submit: async (frame) => {
        await real.submit(frame);
        throw new Error("lost");
      },
    },
  });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await until(() => app.tasks()[0]?.phase === "working");
  const ticketNow = async (): Promise<string | undefined> =>
    (await link.call("task__status", { task })).tasks[0].queued?.id;
  const accepted = { outcome: "accepted", task };
  const lost = { code: "unavailable", outcome: "unknown" };

  const first = { key: "queue-0001", task, text: "Rename it" };
  expect(await lossy.call("task__queue", first)).toMatchObject(lost);
  const ticket = await ticketNow();
  expect(ticket).toBeString();
  expect(await link.call("task__queue", first)).toEqual(accepted);
  expect(await ticketNow()).toBe(ticket);

  const discard = { key: "unqueue-01", task, ticket };
  expect(await lossy.call("task__unqueue", discard)).toMatchObject(lost);
  expect(await ticketNow()).toBeUndefined();
  const second = { key: "queue-0002", task, text: "Document it" };
  expect(await link.call("task__queue", second)).toEqual(accepted);
  const newer = await ticketNow();
  expect(newer).toBeString();
  expect(newer).not.toBe(ticket);
  // The repeat only gets its first answer, and a new call names a message that is gone.
  expect(await link.call("task__unqueue", discard)).toEqual(accepted);
  expect(await link.call("task__unqueue", { ...discard, key: "unqueue-02" }))
    .toMatchObject({ code: "stale_subject", outcome: "refused" });
  expect(await ticketNow()).toBe(newer);

  // New access knows no old key. The one place, and later the old name, keep the message from a second turn.
  const renewed = await attach(app, { id: "grant-2", may });
  expect(await renewed.call("task__queue", second)).toMatchObject({ code: "queue_pending", outcome: "refused" });
  finish();
  await until(() => asked.length === 2);
  expect(await link.call("task__queue", second)).toEqual(accepted);
  expect(await renewed.call("task__queue", { ...second, key: "queue-0003" }))
    .toMatchObject({ code: "stale_subject", outcome: "refused" });
  finish();
  await app.idle();
  expect(asked).toEqual(["Make slugs unique", "Make slugs unique\n\nFollow-up:\nDocument it"]);
  expect(app.flows).toEqual(["attempt", "check", "attempt", "check"]);
});

test("a ticket replaces exactly the queued message in one call, while the work and an open wait go on", async () => {
  const sent: SubmitFrame[] = [];
  const { answer, app, asked, finish, id, order, say, task } = await converse((app) => ({ client: recording(app, sent) }));
  const accepted = { outcome: "accepted", task };
  const [second, third] = ["Then rename the private field", "Then document the private field"];
  say(
    toolCall(3, "task__wait", { task }),
    toolCall(4, "task__queue", { key: "queue-0001", task, text: second }),
    toolCall(5, "task__status", { task }),
  );
  expect(await answer(4)).toEqual(accepted);
  const [waiting] = (await answer(5)).tasks;
  const ticket: string = waiting.queued.id;
  expect(waiting.nextStep).toEndWith(REPLACE);
  const [before] = app.tasks();
  if (before === undefined) throw new Error("expected a task");
  expect(before.queued).toEqual({ id: ticket, text: second, held: false });

  // Both copies are with the host before it answers the first one. The second only gets that answer again.
  const replace = { key: "queue-0002", task, text: third, ticket };
  say(toolCall(6, "task__queue", replace), toolCall(7, "task__queue", replace), toolCall(8, "task__status", { task }));
  expect(await answer(6)).toEqual(accepted);
  expect(await answer(7)).toEqual(accepted);
  const [swapped] = (await answer(8)).tasks;
  const fresh: string = swapped.queued.id;
  expect(fresh).toBeString();
  expect(["", ticket]).not.toContain(fresh);
  // One write changed the message and its ticket, and nothing else about the task or its status.
  expect(swapped).toEqual({ ...waiting, queued: { id: fresh, held: false } });
  expect(app.tasks()).toEqual([{ ...before, rev: before.rev + 1, queued: { id: fresh, text: third, held: false } }]);
  expect(app.flows).toEqual(["attempt"]);
  expect(order()).toEqual([1, 2, 4, 5, 6, 7, 8]);

  // It is one command that carries the ticket. Nothing was discarded first.
  expect(sent.map(({ tag }) => tag)).toEqual(["task.start", "task.queue", "task.replace_queued", "task.replace_queued"]);
  const req = sent[2]?.req ?? "";
  expect(req).toMatch(/^mcp-[0-9a-f]{64}$/);
  const frame: SubmitFrame = {
    t: "submit", req, tag: "task.replace_queued", payload: { text: third, route: "opus", ticket },
    expect: { task: id, revision: 1 },
  };
  expect(sent.slice(2)).toEqual([frame, frame]);

  // Only the new message starts, once, and the wait from before goes on into its work.
  finish();
  await until(() => asked.length === 2 && app.tasks()[0]?.phase === "working");
  finish();
  expect(await answer(3)).toMatchObject({ tasks: [{ task: `${id}@2`, phase: "review", blocked: null }] });

  // The repeat still gets its first answer. New calls find a task that has moved on and then no message at all.
  say(
    toolCall(9, "task__queue", replace),
    toolCall(10, "task__queue", { ...replace, key: "queue-0003", ticket: fresh }),
    toolCall(11, "task__queue", { ...replace, key: "queue-0004", ticket: fresh, task: `${id}@2` }),
  );
  expect(await answer(9)).toEqual(accepted);
  for (const late of [10, 11]) {
    expect(await answer(late)).toMatchObject({ code: "stale_subject", operation: "queue", outcome: "refused" });
  }
  await app.idle();
  expect(asked).toEqual(["Make slugs unique", `Make slugs unique\n\nFollow-up:\n${third}`]);
  expect(app.flows).toEqual(["attempt", "check", "attempt", "check"]);
  const heard = await Promise.all([3, 4, 5, 6, 7, 8, 9, 10, 11].map((call) => answer(call)));
  expect(JSON.stringify(heard)).not.toContain("private field");
});

test("a refused replacement keeps the old message, its ticket and the running work", async () => {
  const { asked, enact, finish } = paced();
  const requirements = [check("unit")];
  const app = await open(enact, requirements);
  app.start();
  const sent: SubmitFrame[] = [];
  const link = await attach(app, { may: ["start", "queue", "unqueue"] }, { client: recording(app, sent) });
  const request = "Make slugs unique";
  const { task } = await link.call("task__start", { key: "start-0001", text: request });
  const id = app.tasks()[0]?.id ?? "";
  await until(() => app.tasks()[0]?.phase === "working");
  const first = { key: "queue-0001", task, text: "Rename the private field" };
  expect(await link.call("task__queue", first)).toEqual({ outcome: "accepted", task });
  const before = app.tasks();
  const ticket = before[0]?.queued?.id ?? "";
  expect(ticket).not.toBe("");

  const isRefused = async (args: object, code: string): Promise<void> => {
    const answer = await link.call("task__queue", args);
    expect([args, answer]).toMatchObject([args, { code, operation: "queue", outcome: "refused" }]);
    expect(Object.keys(answer).sort()).toEqual(["code", "detail", "operation", "outcome"]);
    expect(JSON.stringify(answer)).not.toContain("private field");
    expect(app.tasks()).toEqual(before);
  };

  // A damaged ticket never counts as none. These calls are refused before the host sees any of them.
  const change = { key: "queue-0002", task, text: "Document it", ticket };
  const seen = sent.length;
  for (const damaged of [
    "", " ", "two words", ` ${ticket}`, `${ticket}\n`, `${ticket}@1`, "x".repeat(129), null, 7, true, [ticket], { id: ticket },
  ]) await isRefused({ ...change, ticket: damaged }, "invalid_payload");
  for (const text of ["", " ", "x".repeat(16_385), null]) await isRefused({ ...change, text }, "invalid_payload");
  for (const more of [{ key: "short" }, { route: "other" }, { held: "false" }, { revision: "1" }]) {
    await isRefused({ ...change, ...more }, "invalid_payload");
  }
  for (const name of [id, "elsewhere@1"]) await isRefused({ ...change, task: name }, "not_found");
  expect(sent).toHaveLength(seen);

  // The host judges the rest, and it gets exactly one command for each call.
  const { ticket: _ticket, ...plain } = change;
  const cases: ReadonlyArray<readonly [args: object, code: string]> = [
    [{ ...change, key: "queue-0003", ticket: "another" }, "stale_subject"],
    [{ ...change, key: "queue-0004", task: `${id}@2` }, "stale_subject"],
    // Short enough alone and too long together with the request
    [{ ...change, key: "queue-0005", text: "x".repeat(16_384) }, "invalid_payload"],
    [{ ...change, key: "queue-0006", text: `Look at [Source src/other.ts:1 · orchard@${BASE}]` }, "invalid_payload"],
    [{ ...change, key: first.key }, "identity_conflict"],
    [{ ...plain, key: "queue-0007" }, "queue_pending"],
  ];
  for (const [args, code] of cases) await isRefused(args, code);
  // The person approves another check while the work goes on.
  requirements[0] = check("unit", hex("9"));
  await isRefused({ ...change, key: "queue-0008" }, "plan_mismatch");
  requirements[0] = check("unit");
  const replaced = "task.replace_queued";
  expect(sent.slice(seen).map(({ tag }) => tag)).toEqual([replaced, replaced, replaced, replaced, replaced, "task.queue", replaced]);

  // The old message was never lost, so it starts by itself with its own words.
  finish();
  await until(() => asked.length === 2);
  finish();
  await app.idle();
  expect(asked).toEqual([request, `${request}\n\nFollow-up:\n${first.text}`]);
  expect(app.tasks()).toMatchObject([{ revision: 2, phase: "review" }]);
});

test("a ticket reaches nothing once its message was replaced, discarded or held, and no other call is made for it", async () => {
  const app = await open(paced().enact);
  app.start();
  const sent: SubmitFrame[] = [];
  const link = await attach(app, { may: ["start", "queue", "unqueue", "stop"] }, { client: recording(app, sent) });
  const other = await attach(app, { id: "grant-2", may: ["queue", "unqueue"] });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await until(() => app.tasks()[0]?.phase === "working");
  const accepted = { outcome: "accepted", task };
  const queued = () => app.tasks()[0]?.queued;
  const isTooLate = async (key: string, ticket: string): Promise<void> => {
    const before = app.tasks();
    const seen = sent.length;
    expect(await link.call("task__queue", { key, task, text: "Too late", ticket }))
      .toMatchObject({ code: "stale_subject", operation: "queue", outcome: "refused" });
    expect(app.tasks()).toEqual(before);
    // It neither tries the newer ticket nor falls back to a discard or a second message.
    expect(sent.slice(seen).map(({ tag }) => tag)).toEqual(["task.replace_queued"]);
  };

  // Another client replaces it first.
  expect(await link.call("task__queue", { key: "queue-0001", task, text: "Rename it" })).toEqual(accepted);
  const first = queued()?.id ?? "";
  expect(await other.call("task__queue", { key: "queue-0001", task, text: "Document it", ticket: first })).toEqual(accepted);
  const second = queued()?.id ?? "";
  expect(["", first]).not.toContain(second);
  await isTooLate("queue-0002", first);
  expect(queued()).toEqual({ id: second, text: "Document it", held: false });

  // It is discarded, and the replacement does not become a message of its own.
  expect(await other.call("task__unqueue", { key: "unqueue-01", task, ticket: second })).toEqual(accepted);
  await isTooLate("queue-0003", second);
  expect(app.tasks()[0]).not.toHaveProperty("queued");

  // It is held after a stop. A replacement does not set it free.
  expect(await link.call("task__queue", { key: "queue-0004", task, text: "Add a test" })).toEqual(accepted);
  const third = queued()?.id ?? "";
  expect(["", first, second]).not.toContain(third);
  expect(await link.call("task__stop", { key: "stop-0001", task })).toEqual(accepted);
  await app.idle();
  await isTooLate("queue-0005", third);
  expect(queued()).toEqual({ id: third, text: "Add a test", held: true });
  expect((await link.call("task__status", { task })).tasks[0].nextStep)
    .toBe(`The task was stopped. ${KEEP_WORDS} ${HELD}`);
  expect(app.flows).toEqual(["attempt"]);
});

test("a lost replacement leaves one message, never acts twice and never undoes a newer one", async () => {
  const { asked, enact, finish } = paced();
  const app = await open(enact);
  app.start();
  const may: Grant["may"] = ["start", "queue", "unqueue"];
  const link = await attach(app, { may });
  const real = app.frame(FRAME, GRANT.id);
  /** Loses the call on its way to the host, or only the answer on its way back. */
  const lossy = (isRecorded: boolean) => attach(app, { may }, {
    client: {
      submit: async (frame) => {
        if (isRecorded) await real.submit(frame);
        throw new Error("lost at /private/place");
      },
    },
  });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await until(() => app.tasks()[0]?.phase === "working");
  const queued = () => app.tasks()[0]?.queued;
  const accepted = { outcome: "accepted", task };
  const original = { key: "queue-0001", task, text: "Rename it" };
  expect(await link.call("task__queue", original)).toEqual(accepted);
  const first = queued()?.id ?? "";

  // Whichever way it is lost, there is exactly one message and never none.
  const change = { key: "queue-0002", task, text: "Document it", ticket: first };
  const ask = async (isRecorded: boolean): Promise<void> => {
    const lost = await (await lossy(isRecorded)).call("task__queue", change);
    expect(lost).toMatchObject({ code: "unavailable", operation: "queue", outcome: "unknown" });
    expect(JSON.stringify(lost)).not.toContain("private");
  };
  await ask(false);
  expect(queued()).toEqual({ id: first, text: original.text, held: false });
  await ask(true);
  const second = queued()?.id ?? "";
  expect(["", first]).not.toContain(second);
  const documented = { id: second, text: change.text, held: false };
  expect(queued()).toEqual(documented);
  expect(await link.call("task__queue", change)).toEqual(accepted);
  expect(queued()).toEqual(documented);

  // The key covers the ticket as well, so no repeat can move on to the newer message or lose its ticket.
  const { ticket: _ticket, ...plain } = change;
  for (const args of [
    { ...change, ticket: second }, { ...change, text: "Something else" }, plain, { ...original, ticket: second },
  ]) {
    expect(await link.call("task__queue", args)).toMatchObject({ code: "identity_conflict", operation: "queue", outcome: "refused" });
  }
  expect(await link.call("task__unqueue", { key: change.key, task, ticket: second })).toMatchObject({ code: "identity_conflict" });
  expect(queued()).toEqual(documented);

  // The person changes their mind again. A late repeat of the earlier call does not bring its message back.
  expect(await link.call("task__queue", { ...change, key: "queue-0003", text: "Add a test", ticket: second })).toEqual(accepted);
  const third = queued()?.id ?? "";
  expect(["", first, second]).not.toContain(third);
  expect(await link.call("task__queue", change)).toEqual(accepted);
  // New access knows no old key, and there the old ticket keeps the message safe.
  const renewed = await attach(app, { id: "grant-2", may });
  expect(await renewed.call("task__queue", change)).toMatchObject({ code: "stale_subject", outcome: "refused" });
  expect(queued()).toEqual({ id: third, text: "Add a test", held: false });

  finish();
  await until(() => asked.length === 2);
  expect(await link.call("task__queue", change)).toEqual(accepted);
  finish();
  await app.idle();
  expect(asked).toEqual(["Make slugs unique", "Make slugs unique\n\nFollow-up:\nAdd a test"]);
  expect(app.flows).toEqual(["attempt", "check", "attempt", "check"]);
});

test("only who may both queue and discard can pass a ticket, and it is no tool of its own", async () => {
  const app = await open(paced().enact);
  app.start();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await until(() => app.tasks()[0]?.phase === "working");
  const id = app.tasks()[0]?.id ?? "";
  await app.person("queue", "task.queue", { text: "Private words", route: "opus" }, { task: id, revision: 1 });
  const before = app.tasks();
  const ticket = before[0]?.queued?.id ?? "";
  const task = `${id}@1`;
  const change = { key: "queue-0001", task, text: "Document it", ticket };
  const connected = async (may: Grant["may"]) => {
    const sent: SubmitFrame[] = [];
    const link = await attach(app, { may }, { client: recording(app, sent) });
    const tools: any[] = (await link.send({ jsonrpc: "2.0", id: 4, method: "tools/list" }))?.result.tools;
    return { link, sent, tools, toolOf: (name: string) => tools.find((tool) => tool.name === name) };
  };
  const words = { type: "string", minLength: 1 };
  const schema = {
    type: "object", properties: { key: { type: "string", minLength: 8 }, task: words, text: words },
    required: ["key", "task", "text"], additionalProperties: false,
  };

  // Without `unqueue` the tool is the one from before. The id in the status opens nothing.
  for (const may of [["queue"], PERMISSIONS.filter((name) => name !== "unqueue")] satisfies Array<Grant["may"]>) {
    const { link, sent, toolOf } = await connected(may);
    const queue = toolOf("task__queue");
    expect(queue.inputSchema).toEqual(schema);
    // It cannot discard a message, so the text never sends it to that tool and leaves the first message to the person.
    expect(queue.description).not.toMatch(/ticket|unqueue/);
    expect(queue.description).toContain(
      "a second is refused as queue_pending and the first one stays. Tell the person, who can discard it in Studio.",
    );
    const [found] = (await link.call("task__status", { task })).tasks;
    expect(found.queued).toEqual({ id: ticket, held: false });
    expect(found.nextStep).not.toMatch(/ticket|task__queue/);
    expect(await link.call("task__queue", change)).toMatchObject({ code: "invalid_payload", operation: "queue", outcome: "refused" });
    expect(sent).toEqual([]);
  }
  // Without `queue` there is no such tool at all.
  for (const may of [["unqueue"], PERMISSIONS.filter((name) => name !== "queue")] satisfies Array<Grant["may"]>) {
    const { link, sent, toolOf } = await connected(may);
    expect(toolOf("task__queue")).toBeUndefined();
    expect(await link.code(toolCall(5, "task__queue", change))).toBe(-32602);
    expect((await link.call("task__status", { task })).tasks[0].nextStep).not.toContain("task__queue");
    expect(sent).toEqual([]);
  }
  expect(app.tasks()).toEqual(before);

  // Both together add one optional argument to one tool. Everything else stays as it is with one of them.
  const { link, sent, toolOf, tools } = await connected(["queue", "unqueue"]);
  expect(tools.map(({ name }) => name)).toEqual(["task__status", "task__wait", "task__queue", "task__unqueue"]);
  expect(toolOf("task__queue").inputSchema).toEqual({ ...schema, properties: { ...schema.properties, ticket: words } });
  const [alone, discarding] = [await connected(["queue"]), await connected(["unqueue"])];
  for (const name of ["task__status", "task__wait"]) expect(toolOf(name)).toEqual(alone.toolOf(name));
  expect(toolOf("task__unqueue")).toEqual(discarding.toolOf("task__unqueue"));
  // A model has only this text to learn when a replacement is right and what to do after a refusal.
  for (const rule of [
    "only when the person explicitly asks for that", "send queued.id as ticket and the complete message", "in one step",
    "never discard the old one for this", "never guess or merge its words", "ask the person first", "Read the status first",
    "Read the status again afterwards", "A refusal leaves the old message as it was", "is held, is gone or was already replaced",
    "Never send the call again with a newer id", "never discard a message instead", "a second without ticket is refused as queue_pending",
    "A repeat after a lost reply keeps the old ticket",
  ]) expect(toolOf("task__queue").description).toContain(rule);
  for (const name of ["task__replace_queued", "task__replace", "task.replace_queued", "replace_queued"]) {
    expect(await link.code(toolCall(5, name, change))).toBe(-32602);
  }
  expect(await link.call("task__unqueue", { ...change, key: "unqueue-01" }))
    .toMatchObject({ code: "invalid_payload", operation: "unqueue", outcome: "refused" });
  expect(sent).toEqual([]);
  expect(app.tasks()).toEqual(before);

  // The person queued this message in Studio, and its words never come back with any answer.
  const answers = [await link.call("task__queue", change), await link.call("task__status", { task })];
  expect(answers[0]).toEqual({ outcome: "accepted", task });
  expect(app.tasks()).toMatchObject([{ revision: 1, phase: "working", queued: { text: change.text, held: false } }]);
  expect(JSON.stringify(answers)).not.toMatch(/Private words|Document it/);
});

test("the host alone judges a ticket, and its answers look the same as for a queued message", async () => {
  const app = await open();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const task = `${row.id}@1`;
  let queued: Task["queued"];
  let respond = ({ req }: SubmitFrame): Reply => ({ t: "accepted", req, run: row.id, seq: 1 });
  const sent: SubmitFrame[] = [];
  const faults: string[] = [];
  const link = await attach(app, { may: ["queue", "unqueue"] }, {
    client: {
      submit: async (frame) => {
        sent.push(frame);
        return respond(frame);
      },
    },
    // Without a message the field is absent. A task with an empty one would not be valid.
    tasks: scopedTasks(
      () => ({ rows: [{ table: "task", row: taskRow(queued === undefined ? row : { ...row, queued }) }] }), GRANT,
    ),
    onFault: (where) => faults.push(where),
  });
  const plain = { key: "queue-0001", task, text: "Document it" };
  const change = { ...plain, ticket: "ticket-1" };

  // The message waits, is held, is another one or is gone. The call can be a repeat, so it goes out unchanged each time.
  const waiting = { id: change.ticket, text: "Private words", held: false };
  for (const found of [waiting, { ...waiting, held: true }, { ...waiting, id: "ticket-2" }, undefined]) {
    queued = found;
    expect((await link.call("task__status", { task })).tasks[0].queued)
      .toEqual(found === undefined ? undefined : { id: found.id, held: found.held });
    expect(await link.call("task__queue", change)).toEqual({ outcome: "accepted", task });
  }
  const req = sent[0]?.req ?? "";
  const frame: SubmitFrame = {
    t: "submit", req, tag: "task.replace_queued", payload: { text: change.text, route: "opus", ticket: change.ticket },
    expect: { task: row.id, revision: 1 },
  };
  expect(sent).toEqual([frame, frame, frame, frame]);

  // The key alone names the request, with a ticket or without one. So the host can tell that one key had two meanings.
  sent.length = 0;
  expect(await link.call("task__queue", plain)).toEqual({ outcome: "accepted", task });
  expect(sent).toEqual([{ ...frame, tag: "task.queue", payload: { text: change.text, route: "opus" } }]);

  // A host from before this command answers `unknown_tag`, and nothing else is tried there.
  const detail = "What the host says.";
  for (const [code, outcome] of [
    ["stale_subject", "refused"], ["queue_pending", "refused"], ["nothing_running", "refused"], ["plan_mismatch", "refused"],
    ["identity_conflict", "refused"], ["forbidden", "refused"], ["unknown_tag", "refused"], ["unavailable", "unknown"],
    ["reply_expired", "accepted"],
  ] as const) {
    respond = ({ req }) => ({ t: "refused", req, code, detail });
    sent.length = 0;
    // Only the words for a message that waits are the attachment's own.
    const answer = { code, operation: "queue", outcome, detail: code === "queue_pending" ? KEEP : detail };
    expect([await link.call("task__queue", plain), await link.call("task__queue", change)]).toEqual([answer, answer]);
    expect(sent.map(({ tag }) => tag)).toEqual(["task.queue", "task.replace_queued"]);
  }
  expect(faults).toEqual([]);
  respond = () => {
    throw new Error("lost at /private/place");
  };
  const lost = await link.call("task__queue", change);
  expect(lost).toMatchObject({ code: "unavailable", operation: "queue", outcome: "unknown" });
  expect(JSON.stringify(lost)).not.toContain("private");
  expect(faults).toEqual(["attachment/submit"]);
  expect(app.tasks()).toEqual([row]);
});

test("a call refused for a queued message asks who may replace it to keep it, and tells nobody else anything new", async () => {
  const app = await open(paced().enact);
  app.start();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await until(() => app.tasks()[0]?.phase === "working");
  const expected: Subject = { task: app.tasks()[0]?.id ?? "", revision: 1 };
  await app.person("queue", "task.queue", { text: "Private words", route: "opus" }, expected);
  const task = `${expected.task}@1`;

  const [words, candidate] = [{ text: "Document it" }, { candidate: CANDIDATE.digest }];
  /** Every tool that the host refuses while a message is queued. */
  const closed = { queue: words, followup: words, revise: words, recheck: candidate, propose: candidate };
  const callers: ReadonlyArray<readonly [may: Grant["may"], detail: string]> = [
    [["queue", "unqueue"], KEEP],
    [PERMISSIONS, KEEP],
    [["queue"], REMOVE],
    [["followup", "unqueue"], REMOVE],
    [PERMISSIONS.filter((name) => name !== "unqueue"), REMOVE],
    [PERMISSIONS.filter((name) => name !== "queue"), REMOVE],
  ];
  const areRefused = async (state: string, step: string): Promise<void> => {
    const before = app.tasks();
    for (const [index, [may, detail]] of callers.entries()) {
      const link = await attach(app, { id: `grant-${index}`, may });
      for (const [name, args] of Object.entries(closed)) {
        if (!may.some((allowed) => allowed === name)) continue;
        // The whole answer is fixed, so it cannot carry the ticket or any words of a message.
        const body = { code: "queue_pending", operation: name, outcome: "refused", detail };
        const reply = await link.send(toolCall(7, `task__${name}`, { key: `${state}-${name}`, task, ...args }));
        expect(reply?.result)
          .toEqual({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true });
      }
      // The refusal leaves it to the status whether a replacement is possible now.
      if (detail === KEEP) expect((await link.call("task__status", { task })).tasks[0].nextStep).toEndWith(step);
    }
    expect(app.tasks()).toEqual(before);
  };

  await areRefused("waiting", REPLACE);
  await app.person("stop", "task.stop", {}, expected);
  await app.idle();
  expect(app.tasks()).toMatchObject([{ phase: "stopped", queued: { text: "Private words", held: true } }]);
  // Nobody can replace a held message, and its status offers only what the person agrees to.
  expect(HELD).not.toContain("task__queue");
  await areRefused("held", HELD);
  expect(app.flows).toEqual(["attempt"]);
});

test("a queued message is held after anything but a clean end, and only a discard makes room again", async () => {
  const settle = (outcome: "ended" | "unknown"): WorkspaceEnact => async ({ run, task }) =>
    ({ t: "settled", task, run, outcome, code: "worker_failed" });
  type Case = readonly [phase: Phase, blocked: TaskRow["blocked"], said: string, then: string, usual: WorkspaceEnact];
  /** `then` is what a new message meets after the discard. */
  const cases: readonly Case[] = [
    ["review", "proof_failed", FAILED, "accepted", work(() => "failed")],
    ["review", "queue_pending", `${FINISHED} ${WEAKER}. A weaker pass`, "accepted", work(() => "consistent")],
    ["failed", "no_candidate", "There is no change. The problem says why.", "accepted", settle("ended")],
    ["stopped", "stopped", "The task was stopped.", "stopped", work()],
    ["unknown", "outcome_unknown", "Studio cannot prove how the work ended.", "outcome_unknown", settle("unknown")],
  ];
  for (const [phase, blocked, said, then, usual] of cases) {
    const { asked, enact, finish } = paced(usual);
    const app = await open(enact);
    app.start();
    const link = await attach(app, { may: ["start", "followup", "queue", "unqueue", "stop"] });
    const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
    await until(() => app.tasks()[0]?.phase === "working");
    const accepted = { outcome: "accepted", task };
    expect(await link.call("task__queue", { key: "queue-0001", task, text: "Rename it" })).toEqual(accepted);
    if (phase === "stopped") expect(await link.call("task__stop", { key: "stop-0001", task })).toEqual(accepted);
    else finish();
    await app.idle();

    // Only the person can go on from here, so the wait answers at once.
    const before = performance.now();
    const found = (await link.call("task__wait", { task })).tasks[0];
    expect(performance.now() - before).toBeLessThan(2_000);
    expect(found).toMatchObject({ task, phase, blocked });
    expect(found.queued).toEqual({ id: expect.any(String), held: true });
    expect(found.nextStep).toStartWith(said);
    expect(found.nextStep).toEndWith(HELD);
    // HELD names Copy in every phase. Only after a stop is a draft offered as well, and that comes before the discard.
    expect(found.nextStep.includes(`${KEEP_WORDS} ${HELD}`)).toBe(phase === "stopped");
    expect(found.nextStep.includes("Use in draft")).toBe(phase === "stopped");
    // Nothing sounds ready for a branch, and no other call is suggested, because the host would refuse it.
    expect(found.nextStep).not.toMatch(/\bready\b|approve a branch|task__(?:followup|queue|revise|recheck|propose|wait)/);
    expect(await link.call("task__followup", { key: "follow-0001", task, text: "Try again" }))
      .toMatchObject({ operation: "followup", outcome: "refused" });
    expect(asked).toEqual(["Make slugs unique"]);

    expect(await link.call("task__unqueue", { key: "unqueue-01", task, ticket: found.queued.id })).toEqual(accepted);
    const [free] = (await link.call("task__status", { task })).tasks;
    // Only a block by the message itself goes away with it.
    const isFree = blocked === "queue_pending";
    expect(free).toMatchObject({ task, phase, blocked: isFree ? null : blocked });
    expect(free).not.toHaveProperty("queued");
    expect(free.nextStep).not.toContain("queued");
    expect(free.nextStep).toStartWith(
      isFree ? `The change is ready and nothing is running. ${WEAKER} before they approve a branch.` : said,
    );
    expect(await link.call("task__followup", { key: "follow-0002", task, text: "Try again" }))
      .toMatchObject(then === "accepted" ? { outcome: then } : { code: then, outcome: "refused" });
  }
});

test("a message held by changed settings makes the finished change sound neither failed nor ready", async () => {
  const { asked, enact, finish } = paced();
  const requirements = [check("unit")];
  const app = await open(enact, requirements);
  app.start();
  const link = await attach(app, { may: ["start", "followup", "queue", "unqueue", "propose"] });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await until(() => app.tasks()[0]?.phase === "working");
  const accepted = { outcome: "accepted", task };
  expect(await link.call("task__queue", { key: "queue-0001", task, text: "Rename it" })).toEqual(accepted);

  // The person approves another check before the work ends. The work still passes the one that it started with.
  requirements[0] = check("unit", hex("9"));
  finish();
  await app.idle();
  const found = (await link.call("task__wait", { task })).tasks[0];
  expect(found).toMatchObject({
    task, phase: "review", blocked: "queue_pending", problem: null, candidate: CANDIDATE.digest,
    checks: { required: 1, passed: 1, definitionsChanged: 0 }, failures: 0, queued: { held: true },
    nextStep: `${FINISHED} ${UNEXPLAINED} ${HELD}`,
  });
  const propose = { task, candidate: CANDIDATE.digest };
  expect(await link.call("task__propose", { key: "propose-01", ...propose }))
    .toMatchObject({ code: "queue_pending", outcome: "refused" });
  expect(asked).toEqual(["Make slugs unique"]);

  // The change was never the problem, so it is ready as soon as the message is gone.
  expect(await link.call("task__unqueue", { key: "unqueue-01", task, ticket: found.queued.id })).toEqual(accepted);
  const [free] = (await link.call("task__status", { task })).tasks;
  expect(free).toMatchObject({ phase: "review", blocked: null });
  expect(free.nextStep).toStartWith("The change is ready and nothing is running. To ask the person for its branch");
  expect(await link.call("task__propose", { key: "propose-02", ...propose })).toEqual(accepted);
  expect(app.flows).toEqual(["attempt", "check"]);
});

test("a wait goes on until replaced work has ended, because the queued message starts only then", async () => {
  const replaced = Promise.withResolvers<void>();
  const { asked, enact, finish } = paced();
  const app = await open(async (launch, ...rest) => {
    const report = await enact(launch, ...rest);
    // The first attempt is told to end and takes its time.
    if (launch.flow === "attempt" && launch.revision === 1) await replaced.promise;
    return report;
  });
  cleanups.push(() => replaced.resolve());
  app.start();
  const isWorkingOn = (attempt: number) => (): boolean =>
    asked.length === attempt && app.tasks()[0]?.phase === "working";
  const link = await attach(app, { may: ["start", "followup", "queue", "unqueue"] });
  const request = "Make slugs unique";
  const { task } = await link.call("task__start", { key: "start-0001", text: request });
  const id = app.tasks()[0]?.id ?? "";
  await until(isWorkingOn(1));
  const steered = `${id}@2`;
  expect(await link.call("task__followup", { key: "follow-0001", task, text: "Keep the old links" }))
    .toEqual({ outcome: "accepted", task: steered });
  await until(isWorkingOn(2));
  expect(await link.call("task__queue", { key: "queue-0001", task: steered, text: "Add a test" }))
    .toEqual({ outcome: "accepted", task: steered });

  // The second change has passed. Only the first attempt is left, and that is no failed check.
  finish();
  await until(() => app.tasks()[0]?.phase === "review");
  const [found] = (await link.call("task__status", { task: steered })).tasks;
  expect(found).toMatchObject({
    task: steered, blocked: "busy", checks: { required: 1, passed: 1 }, failures: 0, queued: { held: false },
    nextStep: "The change is finished, and older work that it replaced is still ending. Call task__wait. One message is " +
      "queued. It starts automatically only if this work finishes with a change, every required check and review " +
      "fully passes and the task is still eligible. Nothing else can be added while it waits. To discard it, call " +
      "task__unqueue with queued.id as ticket.",
  });
  // The status offers no replacement here, because the host takes none once the work itself has ended.
  expect(await link.call("task__queue", { key: "queue-0002", task: steered, text: "Document it", ticket: found.queued.id }))
    .toMatchObject({ code: "nothing_running", operation: "queue", outcome: "refused" });
  expect((await link.call("task__status", { task: steered })).tasks).toEqual([found]);

  let hasAnswered = false;
  const waited = link.call("task__wait", { task: steered }).finally(() => {
    hasAnswered = true;
  });
  await Bun.sleep(300);
  expect(hasAnswered).toBe(false);
  expect(asked).toHaveLength(2);
  replaced.resolve();
  await until(isWorkingOn(3));
  finish();
  const [done] = (await waited).tasks;
  expect(done).toMatchObject({ task: `${id}@3`, phase: "review", blocked: null });
  expect(done).not.toHaveProperty("queued");
  await app.idle();
  expect(asked.at(-1)).toBe(`${request}\n\nFollow-up:\nKeep the old links\n\nFollow-up:\nAdd a test`);
  expect(app.flows).toEqual(["attempt", "attempt", "check", "attempt", "check"]);
});

test("a queued message is reached only through its own task, by its own id and inside the grant", async () => {
  const app = await open(paced().enact);
  app.start();
  const scope = { text: "Make slugs unique", repo: "orchard", base: BASE, branch: AUTO_BRANCH };
  for (const route of ["opus", "other"]) await app.person(`start-${route}`, "task.start", { ...scope, route });
  const on = (route: string): TaskRow => {
    const found = app.tasks().find(({ plan }) => plan.route.id === route);
    if (found === undefined) throw new Error("expected a task");
    return found;
  };
  await until(() => app.tasks().every(({ phase }) => phase === "working"));
  // The person queues one message on each task in Studio.
  for (const route of ["opus", "other"]) {
    await app.person(`queue-${route}`, "task.queue", { text: "Private words", route }, { task: on(route).id, revision: 1 });
  }
  const [mine, theirs] = [on("opus").queued?.id ?? "", on("other").queued?.id ?? ""];
  expect(new Set([mine, theirs, ""]).size).toBe(3);

  const link = await attach(app, { may: [...PERMISSIONS] });
  const [task, outside] = [`${on("opus").id}@1`, `${on("other").id}@1`];
  const heard: unknown[] = [];
  const ask = async (name: string, args: object) => {
    const answer = await link.call(`task__${name}`, args);
    heard.push(answer);
    return answer;
  };
  expect(await ask("status", {})).toMatchObject({ next: null, tasks: [{ task, queued: { id: mine, held: false } }] });
  expect(await ask("text", { task })).toEqual({ task, text: scope.text, note: null });
  const refusals: ReadonlyArray<readonly [name: string, args: object, code: string]> = [
    ["queue", { key: "queue-0001", task: outside, text: "More" }, "not_found"],
    ["unqueue", { key: "unqueue-01", task: outside, ticket: theirs }, "not_found"],
    ["unqueue", { key: "unqueue-02", task, ticket: theirs }, "stale_subject"],
    ["unqueue", { key: "unqueue-03", task: `${on("opus").id}@2`, ticket: mine }, "stale_subject"],
    ["unqueue", { key: "unqueue-04", task }, "invalid_payload"],
    ["unqueue", { key: "unqueue-05", task, ticket: mine, text: "More" }, "invalid_payload"],
    ["queue", { key: "queue-0002", task, text: "More", route: "other" }, "invalid_payload"],
    ["queue", { key: "queue-0003", task, text: " " }, "invalid_payload"],
    ["queue", { key: "queue-0004", task, text: "x".repeat(16_385) }, "invalid_payload"],
  ];
  for (const [name, args, code] of refusals) {
    expect(await ask(name, args)).toMatchObject({ code, operation: name, outcome: "refused" });
  }
  expect([on("opus").queued?.id, on("other").queued?.id]).toEqual([mine, theirs]);

  expect(await ask("unqueue", { key: "unqueue-06", task, ticket: mine })).toEqual({ outcome: "accepted", task });
  expect(on("opus")).not.toHaveProperty("queued");
  expect(on("opus")).toMatchObject({ revision: 1, phase: "working", stopRequested: false });
  expect(on("other")).toMatchObject({ phase: "working", queued: { id: theirs, held: false } });
  expect(app.flows).toEqual(["attempt", "attempt"]);
  for (const secret of ["Private words", theirs]) expect(JSON.stringify(heard)).not.toContain(secret);
});

test("the next step offers the queue only where the host takes a message and only to who may use it", async () => {
  const app = await open(paced().enact);
  app.start();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await until(() => app.tasks()[0]?.phase === "working");
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const nextStep = async (may: Grant["may"], changes: Partial<Task> = {}): Promise<string> => {
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: taskRow({ ...row, ...changes }) }] }), GRANT);
    const answer = await (await attach(app, { may }, { tasks })).call("task__status", { task: `${row.id}@1` });
    expect(JSON.stringify(answer)).not.toContain("Private words");
    return answer.tasks[0].nextStep;
  };
  const working = "The model is working. Call task__wait.";
  const add = "To add something to the request, call task__followup.";
  const later = "To add something after this work, call task__queue.";
  const both = `To correct this work now, call task__followup, which replaces it. ${later}`;
  expect(await nextStep(["unqueue", "stop"])).toBe(working);
  expect(await nextStep(["followup"])).toBe(`${working} ${add}`);
  expect(await nextStep(["queue"])).toBe(`${working} ${later}`);
  expect(await nextStep(["followup", "queue"])).toBe(`${working} ${both}`);

  const queued = { id: "ticket-1", text: "Private words", held: false };
  const waits = "One message is queued. It starts automatically only if this work finishes with a change, every " +
    "required check and review fully passes and the task is still eligible. Nothing else can be added while it waits.";
  const discard = "To discard it, call task__unqueue with queued.id as ticket.";
  // A replacement takes both permissions of the queue. Each one alone says nothing about it.
  for (const may of [[...PERMISSIONS], ["queue", "unqueue"]] satisfies Array<Grant["may"]>) {
    expect(await nextStep(may, { queued })).toBe(`${working} ${waits} ${discard} ${REPLACE}`);
  }
  expect(await nextStep(["unqueue"], { queued })).toBe(`${working} ${waits} ${discard}`);
  // An older agent also learns of a message that the person queued, and it has no tool for it.
  expect(await nextStep(["followup", "queue"], { queued })).toBe(`${working} ${waits} The person can discard it in Studio.`);
  // Nobody can replace a held one.
  const heldAfterStop: Partial<Task> = { queued: { ...queued, held: true }, stopRequested: true, runs: [] };
  for (const may of [[...PERMISSIONS], ["unqueue"]] satisfies Array<Grant["may"]>) {
    expect(await nextStep(may, heldAfterStop)).toBe(`The task was stopped. ${KEEP_WORDS} ${HELD}`);
  }
  // Without the permission to discard it, the words can be kept in the same way and no tool is named.
  for (const may of [["followup", "revise"], []] satisfies Array<Grant["may"]>) {
    expect(await nextStep(may, heldAfterStop)).toBe(
      `The task was stopped. ${KEEP_WORDS} The queued message is held. It never starts by itself, and nothing else can be ` +
      "added while it is there. To keep its text, the person can choose Copy in Studio before it is removed. Tell the " +
      "person, who can discard it in Studio.",
    );
  }
  // Without a message there is nothing to keep.
  expect(await nextStep(["revise"], { stopRequested: true, runs: [] }))
    .toBe("The task was stopped. Call task__revise to try again.");

  // While checks run, one that failed or proved less already rules out a clean end.
  const checking = (verdict: Verdict | null): Partial<Task> => ({
    plan: { ...row.plan, requirements: [check("unit"), check("types")] },
    candidate: CANDIDATE,
    proofs: (["unit", "types"] as const).map((id): Proof => ({
      id, kind: "check", independent: false, verdict: id === "unit" ? verdict : null,
      log: id === "unit" && verdict !== null ? hex("e") : null, failures: id === "unit" && verdict === "failed" ? 1 : 0,
    })),
    runs: [{
      id: "run-1", flow: "check", revision: 1, candidate: CANDIDATE.digest, ref: "types", status: "requested",
      withdrawn: false, at: NOW,
    }],
  });
  const checked = "The change is being checked. Call task__wait.";
  for (const verdict of [null, "passed"] as const) {
    expect(await nextStep(["followup", "queue"], checking(verdict))).toBe(`${checked} ${both}`);
    expect(await nextStep(["queue", "unqueue"], { ...checking(verdict), queued })).toBe(`${checked} ${waits} ${discard} ${REPLACE}`);
  }
  const spoiled = `The change is being checked. A required check already failed. ${NO_CAUSE} Call task__wait.`;
  for (const [verdict, said] of [["failed", spoiled], ["consistent", checked]] as const) {
    expect(await nextStep(["followup", "queue"], checking(verdict))).toBe(`${said} ${add}`);
    expect(await nextStep(["queue"], checking(verdict))).toBe(said);
  }
  // So does one that ended without any result. The row then still has a problem while the other check runs.
  const stalled: Partial<Task> = { ...checking(null), problem: "worker_failed" };
  expect(await nextStep(["followup", "queue"], stalled)).toBe(`${checked} ${add}`);
  expect(await nextStep(["queue"], stalled)).toBe(checked);

  // A branch closes the change that it holds. Later work on the same task can be corrected and continued.
  const applied = (candidate: string): Partial<Task> => ({
    applied: { revision: 1, candidate, branch: row.branch, commit: COMMIT, decision: "decision-1" },
  });
  expect(await nextStep(["followup", "queue"], applied(hex("0")))).toBe(`${working} ${both}`);
  expect(await nextStep(["followup", "queue"], { ...checking("passed"), ...applied(CANDIDATE.digest) })).toBe(checked);
});

test("the last byte of a request is counted in UTF-8, and a replacement gets the room of the message before it", async () => {
  const { asked, enact, finish } = paced();
  const app = await open(enact);
  app.start();
  const link = await attach(app, { may: ["start", "followup", "queue", "unqueue"] });
  // 16,370 bytes in half as many letters. Studio puts 13 bytes before a new message, so exactly one byte is left.
  const request = "é".repeat(8_185);
  const { task } = await link.call("task__start", { key: "start-0001", text: request });
  const id = app.tasks()[0]?.id ?? "";
  await until(() => app.tasks()[0]?.phase === "working");
  const nextStep = async (): Promise<string> => (await link.call("task__status")).tasks[0].nextStep;
  const isRefused = async (name: string, args: object, hint: string): Promise<void> => {
    const before = app.tasks();
    const answer = await link.call(name, args);
    expect(answer).toMatchObject({ code: "invalid_payload", outcome: "refused" });
    expect(answer.detail).toEndWith(` ${hint}`);
    expect(answer.detail).not.toContain("é");
    expect(app.tasks()).toEqual(before);
  };

  const working = "The model is working. Call task__wait.";
  const left = roomOf("1 UTF-8 byte");
  expect(await nextStep()).toBe(
    `${working} To correct this work now, call task__followup, which replaces it. To add something after this work, call ` +
    `task__queue. ${left}`,
  );
  // One letter and two bytes
  await isRefused("task__followup", { key: "follow-0001", task, text: "é" }, MAYBE_TOO_LONG);
  await isRefused("task__queue", { key: "queue-0001", task, text: "é" }, MAYBE_TOO_LONG);
  expect(await link.call("task__queue", { key: "queue-0002", task, text: "x" })).toEqual({ outcome: "accepted", task });

  // The message that waits would fill the request. One in its place still has the same byte.
  const ticket = app.tasks()[0]?.queued?.id ?? "";
  expect(await nextStep()).toEndWith(`${REPLACE} ${left} The old message does not count.`);
  await isRefused("task__queue", { key: "queue-0003", task, text: "é", ticket }, `${OLD_STAYS} ${MAYBE_TOO_LONG}`);
  const change = { key: "queue-0004", task, text: "y", ticket };
  expect(await link.call("task__queue", change)).toEqual({ outcome: "accepted", task });
  // The old ticket is refused for what it is and not for any length.
  const stale = await link.call("task__queue", { ...change, key: "queue-0005", text: "z" });
  expect(stale).toMatchObject({ code: "stale_subject", outcome: "refused" });
  expect(stale.detail).not.toContain(MAYBE_TOO_LONG);

  finish();
  await until(() => app.tasks()[0]?.revision === 2 && app.tasks()[0]?.phase === "working");
  expect(asked).toEqual([request, `${request}\n\nFollow-up:\ny`]);
  expect(await nextStep()).toBe(`${working} ${NO_ROOM}`);
  // A repeat still gets its first answer, and the host alone refuses a new message.
  expect(await link.call("task__queue", change)).toEqual({ outcome: "accepted", task });
  await isRefused("task__followup", { key: "follow-0002", task: `${id}@2`, text: "z" }, MAYBE_TOO_LONG);
  await isRefused("task__queue", { key: "queue-0006", task: `${id}@2`, text: "z" }, MAYBE_TOO_LONG);

  finish();
  await app.idle();
  expect(await nextStep())
    .toBe(`The change is ready and nothing is running. The person can create its branch in Studio. ${NO_ROOM}`);
});

test("a follow-up that fills the request and loses its reply can be repeated and is never refused for its length", async () => {
  const app = await open();
  app.start();
  const may: Grant["may"] = ["start", "followup"];
  const link = await attach(app, { may });
  const request = "x".repeat(16_370);
  const { task } = await link.call("task__start", { key: "start-0001", text: request });
  await app.idle();

  const real = app.frame(FRAME, GRANT.id);
  const lossy = await attach(app, { may }, {
    client: {
      submit: async (frame) => {
        await real.submit(frame);
        throw new Error("lost");
      },
    },
  });
  const change = { key: "follow-0001", task, text: "y" };
  const lost = await lossy.call("task__followup", change);
  expect(lost).toMatchObject({ code: "unavailable", outcome: "unknown" });
  expect(lost.detail).not.toContain(MAYBE_TOO_LONG);
  await app.idle();

  // The status already shows a full request. The repeat goes to the host all the same.
  const revised = `${app.tasks()[0]?.id}@2`;
  expect((await link.call("task__status", { task: revised })).tasks[0].nextStep)
    .toBe(`The change is ready and nothing is running. The person can create its branch in Studio. ${NO_ROOM}`);
  expect(await link.call("task__followup", change)).toEqual({ outcome: "accepted", task: revised });
  const more = await link.call("task__followup", { ...change, key: "follow-0002", task: revised });
  expect(more).toMatchObject({ code: "invalid_payload", outcome: "refused" });
  expect(more.detail).toEndWith(` ${MAYBE_TOO_LONG}`);
  await app.idle();
  expect(app.tasks()).toMatchObject([{ revision: 2, phase: "review", text: `${request}\n\nFollow-up:\ny` }]);
  expect(app.flows).toEqual(["attempt", "check", "attempt", "check"]);
});

test("the next step offers no message that a full request cannot take, and names the room only to who may use it", async () => {
  const app = await open(paced().enact);
  app.start();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await until(() => app.tasks()[0]?.phase === "working");
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const read = async (may: Grant["may"], changes: Partial<Task> = {}, scope: Partial<Grant> = {}): Promise<any> => {
    const link = await attach(app, { may, ...scope }, {
      tasks: scopedTasks(() => ({ rows: [{ table: "task", row: taskRow({ ...row, ...changes }) }] }), GRANT),
      priorChange: () => ({ revision: 1, changedFiles: { added: 0, modified: 1, deleted: 0 } }),
    });
    return (await link.call("task__status", { task: `${row.id}@${changes.revision ?? 1}` })).tasks[0];
  };
  /** A request that leaves this many bytes for a new message. */
  const sized = (room: number): string => "x".repeat(16_371 - room);
  const run = (flow: "attempt" | "check", status: "requested" | "unknown", withdrawn = false): Task["runs"] => [{
    id: "run-1", flow, revision: 1, candidate: flow === "attempt" ? null : CANDIDATE.digest,
    ref: flow === "attempt" ? null : "unit", status, withdrawn, at: NOW,
  }];
  const judged = (verdict: Verdict | null, runs: Task["runs"] = []): Partial<Task> => ({
    candidate: CANDIDATE,
    runs,
    proofs: [{
      id: "unit", kind: "check", independent: false, verdict, log: verdict === null ? null : hex("e"),
      failures: verdict === "failed" ? 1 : 0,
    }],
  });

  const working = "The model is working. Call task__wait.";
  const checked = "The change is being checked. Call task__wait.";
  const add = "To add something to the request, call task__followup.";
  const correct = "Call task__followup to say what to correct.";
  const both = "To correct this work now, call task__followup, which replaces it. To add something after this work, call " +
    "task__queue.";
  const states: ReadonlyArray<readonly [changes: Partial<Task>, said: string, offer: string]> = [
    [{}, working, both],
    [judged(null, run("check", "requested")), checked, both],
    [{ ...judged(null, run("check", "requested")), problem: "worker_failed" }, checked, add],
    [judged("passed"), "The change is ready and nothing is running. To ask the person for its branch, call task__propose with " +
      "this candidate.", add],
    [judged("passed", run("attempt", "requested", true)),
      "The change is finished, and older work that it replaced is still ending. Call task__wait.", add],
    [judged("failed"), FAILED, correct],
    [judged(null), MISSING, add],
    [{ runs: [], problem: "worker_failed" }, "There is no change. The problem says why.", correct],
  ];
  const others = PERMISSIONS.filter((name) => name !== "followup" && name !== "queue");
  for (const [changes, said, offer] of states) {
    const { nextStep, ...rest } = await read(PERMISSIONS, changes);
    expect(nextStep).toBe(`${said} ${offer}`);
    for (const [room, step] of [
      [2_049, offer], [2_048, `${offer} ${roomOf("2048 UTF-8 bytes")}`], [1, `${offer} ${roomOf("1 UTF-8 byte")}`],
      [0, NO_ROOM], [-13, NO_ROOM],
    ] as const) {
      // Only the advice differs, so no other field says anything about the length.
      expect(await read(PERMISSIONS, { ...changes, text: sized(room) })).toEqual({ ...rest, nextStep: `${said} ${step}` });
    }
    // Who may not add a message learns nothing, whatever else is allowed.
    const plain = await read(others, changes);
    for (const room of [1, 0]) expect(await read(others, { ...changes, text: sized(room) })).toEqual(plain);
  }

  // Each of the two permissions counts only where it can add something.
  expect((await read(["followup"], { text: sized(1) })).nextStep).toBe(`${working} ${add} ${roomOf("1 UTF-8 byte")}`);
  expect((await read(["queue"], { text: sized(0) })).nextStep).toBe(`${working} ${NO_ROOM}`);
  expect(await read(["queue"], { ...judged("passed"), text: sized(0) })).toEqual(await read(["queue"], judged("passed")));

  // Where no message can be added for another reason, that reason stays the only one.
  const waiting = { id: "ticket-1", text: "Private words", held: false };
  const closed: ReadonlyArray<Partial<Task>> = [
    { runs: [], stopRequested: true },
    { runs: [], stopRequested: true, queued: { ...waiting, held: true } },
    { runs: [], problem: "reference_incomplete" },
    { runs: run("attempt", "unknown") },
    { ...judged("passed"), problem: "host_lost" },
    { ...judged("passed"), decision: { id: "decision-1", subject: hex("0"), by: "person-1", at: NOW } },
    {
      ...judged("passed"),
      applied: { revision: 1, candidate: CANDIDATE.digest, branch: row.branch, commit: COMMIT, decision: "decision-1" },
    },
  ];
  for (const changes of closed) {
    const plain = await read(PERMISSIONS, changes);
    for (const room of [1, 0]) expect(await read(PERMISSIONS, { ...changes, text: sized(room) })).toEqual(plain);
  }

  // A replacement has the room of the request alone, and only who may replace the message learns of it.
  expect((await read(["queue", "unqueue"], { queued: waiting, text: sized(40) })).nextStep)
    .toEndWith(`${REPLACE} ${roomOf("40 UTF-8 bytes")} The old message does not count.`);
  for (const may of [["queue"], ["followup", "unqueue"]] satisfies Array<Grant["may"]>) {
    expect(await read(may, { queued: waiting, text: sized(1) })).toEqual(await read(may, { queued: waiting }));
  }
  // The person cannot edit the request while a message waits, so nothing suggests that either.
  expect((await read(PERMISSIONS, { queued: waiting, text: sized(0) })).nextStep)
    .toEndWith("To discard it, call task__unqueue with queued.id as ticket.");

  // An earlier change stays on record, but no follow-up can build on it any more.
  const later: Partial<Task> = { revision: 2, updated: 2, seed: CANDIDATE.digest, text: sized(0) };
  const record = "An earlier change is on record for revision 1.";
  expect((await read(PERMISSIONS, later, { focus: row.id })).nextStep)
    .toBe(`${working} This revision has no confirmed result. ${record} ${NO_ROOM}`);
  expect((await read(PERMISSIONS, { ...later, runs: [], problem: "worker_failed" }, { focus: row.id })).nextStep)
    .toBe(`This revision has no change. The problem says why. ${record} A new attempt can build on it. ${NO_ROOM}`);
});

test("a refused message hears of its length only as a possible reason, and every other answer stays as the host gave it", async () => {
  const app = await open();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const task = `${row.id}@1`;
  let respond = ({ req }: SubmitFrame): Reply => ({ t: "accepted", req, run: row.id, seq: 1 });
  const sent: SubmitFrame[] = [];
  const link = await attach(app, { may: PERMISSIONS }, {
    client: {
      submit: async (frame) => {
        sent.push(frame);
        return respond(frame);
      },
    },
    // As far as this connection can see, the request is full.
    tasks: scopedTasks(
      () => ({ rows: [{ table: "task", row: taskRow({ ...row, text: "x".repeat(16_384) }) }] }), GRANT,
    ),
  });
  const change = { key: "message-01", task, text: "Document it" };
  const messages = [
    ["followup", change, MAYBE_TOO_LONG],
    ["queue", change, MAYBE_TOO_LONG],
    ["queue", { ...change, ticket: "ticket-1" }, `${OLD_STAYS} ${MAYBE_TOO_LONG}`],
  ] as const;

  // Any of these can be a repeat, so each one reaches the host.
  for (const [name, args] of messages) {
    expect(await link.call(`task__${name}`, args)).toMatchObject({ outcome: "accepted" });
  }
  expect(sent.map(({ tag }) => tag)).toEqual(["task.followup", "task.queue", "task.replace_queued"]);

  const detail = "What the host says.";
  respond = ({ req }) => ({ t: "refused", req, code: "invalid_payload", detail });
  for (const [name, args, hint] of messages) {
    expect(await link.call(`task__${name}`, args))
      .toEqual({ code: "invalid_payload", operation: name, outcome: "refused", detail: `${detail} ${hint}` });
  }
  // These calls add no message, so the same code says nothing about one.
  const { key, text } = change;
  for (const [name, args] of [
    ["start", { key, text }], ["revise", change], ["recheck", { key, task, candidate: CANDIDATE.digest }],
  ] as const) {
    expect(await link.call(`task__${name}`, args))
      .toEqual({ code: "invalid_payload", operation: name, outcome: "refused", detail });
  }
  for (const code of ["stale_subject", "plan_mismatch", "forbidden", "unknown_tag"] as const) {
    respond = ({ req }) => ({ t: "refused", req, code, detail });
    for (const [name, args] of messages) {
      expect(await link.call(`task__${name}`, args)).toEqual({ code, operation: name, outcome: "refused", detail });
    }
  }

  // A message that is too long even alone never leaves. Other faults in the arguments are not about length.
  sent.length = 0;
  const rule = "text must hold 1 to 16384 bytes. candidate and ticket must be the values from the status.";
  const long = "x".repeat(16_385);
  for (const [name, args, hint] of messages) {
    expect(await link.call(`task__${name}`, { ...args, text: long }))
      .toEqual({ code: "invalid_payload", operation: name, outcome: "refused", detail: `${rule} ${hint}` });
    expect(await link.call(`task__${name}`, { ...args, text: " " })).toMatchObject({ code: "invalid_payload", detail: rule });
  }
  expect(await link.call("task__queue", { ...change, ticket: "two words" }))
    .toMatchObject({ code: "invalid_payload", detail: rule });
  expect(await link.call("task__revise", { ...change, text: long })).toMatchObject({ code: "invalid_payload", detail: rule });
  expect(sent).toEqual([]);
});

test("only the tools that send a new message explain how much the whole request can hold", async () => {
  const app = await open();
  const described = async (may: Grant["may"]): Promise<Map<string, string>> => {
    const reply = await (await attach(app, { may })).send({ jsonrpc: "2.0", id: 8, method: "tools/list" });
    return new Map<string, string>(reply?.result.tools.map(
      ({ description, name }: { description: string; name: string }) => [name, description],
    ));
  };
  const rule = "Together with the whole request, the new message must fit into 16384 UTF-8 bytes. The separator takes 13 of " +
    "them. nextStep says when little or " +
    "no room is left.";
  const swap = "The old message takes no room from the new one.";
  const all = await described(PERMISSIONS);
  expect([...all].filter(([, description]) => description.includes(rule)).map(([name]) => name).sort())
    .toEqual(["task__followup", "task__queue"]);
  expect(all.get("task__queue")).toContain(swap);
  // Without the second permission there is no replacement to explain.
  const alone = await described(["queue"]);
  expect(alone.get("task__queue")).toContain(rule);
  expect(alone.get("task__queue")).not.toContain(swap);

  // Starting a task says where a continuation goes, and names only the tools that this access has.
  const separate = "Use it only for separate work, never to continue a task or to get around a refusal.";
  const reading = "To continue a task, read task__status and follow its nextStep.";
  const later = "Use task__queue when the person wants to queue a message or says after that.";
  const atOnce = "Use task__followup when a message has to count now.";
  const noOther = "If the right tool is missing or has refused, tell the person. Never start another task instead or " +
    "improvise, and never switch tools on your own. Use another tool only if the person explicitly agrees to exactly that " +
    "action and the nextStep of a fresh task__status offers it.";
  const routes: readonly (readonly [Grant["may"], readonly string[]])[] = [
    [["start"], []],
    [["start", "queue"], [later]],
    [["start", "followup"], [atOnce]],
    [PERMISSIONS, [later, atOnce]],
  ];
  for (const [may, named] of routes) {
    const tools = await described(may);
    const start = tools.get("task__start") ?? "";
    expect(start).toStartWith(
      [
        "Starts a task from the complete description in text.", separate, reading, ...named, noOther,
        "Choose a new key for each new action.",
      ].join(" "),
    );
    expect(start.match(/task__\w+/g)?.filter((name) => !tools.has(name))).toEqual([]);
  }
  const without = await described(["queue", "followup"]);
  expect(without.has("task__start")).toBe(false);
  expect([...without.values()].join(" ")).not.toContain(separate);
});

test("discarding a queued message needs consent to exactly that, with or without the right to replace it", async () => {
  const app = await open();
  const cases: readonly (readonly [Grant["may"], boolean])[] = [[PERMISSIONS, true], [["unqueue"], false]];
  for (const [may, replaces] of cases) {
    const reply = await (await attach(app, { may })).send({ jsonrpc: "2.0", id: 8, method: "tools/list" });
    const tools = new Map<string, string>(reply?.result.tools.map(
      ({ description, name }: { description: string; name: string }) => [name, description],
    ));
    expect(tools.get("task__queue")?.includes("ticket is only for replacing the queued message") ?? false).toBe(replaces);
    expect(tools.get("task__unqueue")).toContain(
      "Call it only when the person explicitly agrees to discard this exact queued message. Wanting something else first " +
      "does not give that consent. Only that one message can be discarded.",
    );
    // The looser rule is gone, so a wish to do something else first never reads as a reason to discard.
    expect(tools.get("task__unqueue")).not.toContain("or wants something else first");
  }
});

test("a finished change says what really holds it back, and a wait goes on only while Studio does", async () => {
  const app = await open();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  const [task] = app.tasks();
  if (task === undefined) throw new Error("expected a task");
  const queued = { id: "ticket-1", text: "Private words", held: true };
  /** An older attempt that was replaced and has not ended yet. */
  const runs: Task["runs"] = [{
    id: "run-1", flow: "attempt", revision: 1, candidate: null, ref: null, status: "acknowledged", withdrawn: true, at: NOW,
  }];
  const [unit, types] = [check("unit"), check("types")];
  const kept = "The last step did not finish and the problem says why. The change is kept. The person can look at it in Studio.";
  const weaker = `${FINISHED} ${WEAKER}. A weaker pass does not start a queued message. ${HELD}`;
  const ending = "The change is finished, and older work that it replaced is still ending. Call task__wait.";

  type Judged = readonly [requirement: Requirement, verdict: Verdict | null];
  type Case = readonly [judged: readonly Judged[], changes: Partial<Task>, blocked: TaskRow["blocked"], nextStep: string];
  const cases: readonly Case[] = [
    // Everything passed, so only the message holds the change back
    [[[unit, "passed"]], { queued }, "queue_pending", `${FINISHED} ${UNEXPLAINED} ${HELD}`],
    [[[SCAN, "passed"]], { queued }, "queue_pending", `${FINISHED} ${SCAN_ONLY} ${UNEXPLAINED} ${HELD}`],
    [[[unit, "consistent"], [types, "passed"]], { queued }, "queue_pending", weaker],
    [[[unit, "consistent"], [types, "passed"]], { queued, runs }, "busy", weaker],
    // A failed or missing result comes first, also when `blocked` names something else
    [[[unit, "failed"], [types, "consistent"]], { queued }, "proof_failed", `${FAILED} ${HELD}`],
    [[[unit, "failed"]], { queued, runs }, "busy", `${FAILED} ${HELD}`],
    [[[unit, null]], { queued, problem: "worker_failed" }, "proof_missing", `${MISSING} ${WHY_MISSING} ${HELD}`],
    [[[unit, "failed"]], { runs }, "busy", `${FAILED} Call task__followup to say what to correct.`],
    // A step that did not finish keeps its own explanation
    [[[unit, "passed"]], { queued, problem: "host_lost" }, "queue_pending", `${kept} ${HELD}`],
    [[[unit, "consistent"]], { queued, problem: "host_lost" }, "queue_pending", `${kept} ${WEAKER}. ${HELD}`],
    // Nobody has to act while only replaced work is left
    [[[unit, "passed"]], { runs }, "busy", `${ending} To add something to the request, call task__followup.`],
    [[[unit, "consistent"]], { runs }, "busy", `${ending} To add something to the request, call task__followup.`],
  ];
  const waitMs = 1_000;
  for (const [judged, changes, blocked, nextStep] of cases) {
    // An impossible task is dropped before it is read and fails the test.
    const row = taskRow({
      ...task,
      plan: { ...task.plan, requirements: judged.map(([requirement]) => requirement) },
      candidate: CANDIDATE,
      proofs: judged.map(([{ id, kind }, verdict]): Proof => ({
        id, kind, independent: false, verdict, log: verdict === null ? null : hex("e"), failures: verdict === "failed" ? 1 : 0,
      })),
      runs: [],
      ...changes,
    });
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row }] }), GRANT);
    const link = await attach(app, { may: [...PERMISSIONS] }, { tasks, waitMs });
    const before = performance.now();
    const answer = await link.call("task__wait", { task: `${task.id}@1` });
    const hasWaited = performance.now() - before >= waitMs;
    expect(answer.tasks).toMatchObject([{ phase: "review", blocked, nextStep }]);
    expect(answer.tasks[0].queued).toEqual(changes.queued === undefined ? undefined : { id: queued.id, held: true });
    expect(hasWaited).toBe(nextStep.includes("Call task__wait"));
    expect(JSON.stringify(answer)).not.toContain(queued.text);
  }
});

test("a failure, a missing result, a check and a review are never mistaken for each other", async () => {
  const app = await open();
  await app.person("start", "task.start", { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  const [task] = app.tasks();
  if (task === undefined) throw new Error("expected a task");
  const review = (id: string): Requirement => ({ kind: "review", id, spec: hex("f"), route: { id: "other", provider: "anthropic" } });
  /** Ids that only the person may see. */
  const [unit, types, lint] = [check("secret-unit"), check("secret-types"), check("secret-lint")];
  const [style, design] = [review("secret-style"), review("secret-design")];
  const run = (flow: "attempt" | "check", status: "requested" | "unknown", withdrawn = false): Task["runs"] => [{
    id: "run-1", flow, revision: 1, candidate: flow === "attempt" ? null : CANDIDATE.digest,
    ref: flow === "attempt" ? null : "secret-types", status, withdrawn, at: NOW,
  }];
  const queued = { id: "ticket-1", text: "Private words", held: true };
  const branch = "so no branch is possible yet.";
  const correct = "Call task__followup to say what to correct.";
  const add = "To add something to the request, call task__followup.";
  const known = `A required check already failed. ${NO_CAUSE}`;

  /** `failures` stands only where it differs from the current verdict. */
  type Judged = readonly [requirement: Requirement, verdict: Proof["verdict"], failures?: number];
  type Case = readonly [
    phase: Phase, blocked: TaskRow["blocked"], judged: readonly Judged[], changes: Partial<Task>, nextStep: string,
  ];
  const cases: readonly Case[] = [
    // One kind of result
    ["review", "proof_failed", [[unit, "failed"]], {}, `${FAILED} ${correct}`],
    ["review", "proof_failed", [[unit, "passed"], [style, "failed"]], {}, `A required review failed, ${branch} ${NO_CAUSE} ${correct}`],
    ["review", "proof_failed", [[unit, "failed"], [types, "failed"], [style, "failed"]], {},
      `2 required checks and a required review failed, ${branch} ${NO_CAUSE} ${correct}`],
    ["review", "proof_missing", [[unit, null]], {}, `${MISSING} ${add}`],
    ["review", "proof_missing", [[unit, "passed"], [style, null]], {}, `A required review has no result, ${branch} ${NO_RESULT} ${add}`],
    ["review", "proof_missing", [[unit, null], [style, null], [design, null]], {},
      `A required check and 2 required reviews have no result, ${branch} ${NO_RESULT} ${add}`],
    // Both at once, where `blocked` names only the failure
    ["review", "proof_failed", [[unit, "failed"], [types, null]], {},
      `A required check failed, and another required check has no result, ${branch} ${NO_CAUSE} ${NO_RESULT} ${correct}`],
    ["review", "proof_failed", [[unit, null], [style, "failed"]], {},
      `A required review failed, and a required check has no result, ${branch} ${NO_CAUSE} ${NO_RESULT} ${correct}`],
    ["review", "proof_failed", [[unit, "failed"], [types, null], [lint, null], [style, null]], { queued, problem: "worker_failed" },
      `A required check failed, and 2 other required checks and a required review have no result, ${branch} ${NO_CAUSE} ` +
      `${NO_RESULT} ${WHY_MISSING} ${HELD}`],
    // A code that sounds like a verdict, and a count that is left from before a repeated check
    ["review", "proof_missing", [[unit, null]], { problem: "worker_failed" }, `${MISSING} ${WHY_MISSING} ${add}`],
    ["review", "proof_missing", [[unit, null, 1]], { problem: "cancelled" },
      `${MISSING} ${WHY_MISSING} failures also counts an earlier run. ${add}`],
    // The built-in scan is judged like every other check, and a failed or missing one never sounds like a passed scan
    ["review", "proof_failed", [[SCAN, "failed"]], {}, `${FAILED} ${correct}`],
    ["review", "proof_missing", [[SCAN, null]], {}, `${MISSING} ${add}`],
    ["review", "proof_failed", [[SCAN, "passed"], [unit, "failed"]], {}, `${FAILED} ${correct}`],
    // `blocked` names something else, and the verdicts still count
    ["review", "busy", [[unit, null]], { runs: run("attempt", "requested", true) }, `${MISSING} ${add}`],
    ["review", "busy", [[unit, "failed"], [types, null]], { queued, runs: run("attempt", "requested", true) },
      `A required check failed, and another required check has no result, ${branch} ${NO_CAUSE} ${NO_RESULT} ${HELD}`],
    ["checking", "busy", [[unit, "failed"], [types, null]], { queued, runs: run("check", "requested") },
      `The change is being checked. ${known} Call task__wait. ${HELD}`],
    ["unknown", "outcome_unknown", [[unit, "failed"], [types, null]], { queued, problem: "check_unknown", runs: run("check", "unknown") },
      `Studio cannot prove how the work ended. Do not repeat it. The person has to look at it in Studio. ${known} ${HELD}`],
    ["stopped", "stopped", [[unit, "failed"], [types, null]], { queued, stopRequested: true },
      `The task was stopped. ${known} ${KEEP_WORDS} ${HELD}`],
    // Without a verdict nothing is called a failure there. That also holds for a check that failed before and runs again.
    ["checking", "busy", [[unit, "passed"], [types, null, 1]], { queued, runs: run("check", "requested") },
      `The change is being checked. Call task__wait. ${HELD}`],
    ["unknown", "outcome_unknown", [[unit, "passed"], [types, null]], { problem: "check_unknown", runs: run("check", "unknown") },
      "Studio cannot prove how the work ended. Do not repeat it. The person has to look at it in Studio."],
    ["stopped", "stopped", [[unit, null]], { queued, stopRequested: true }, `The task was stopped. ${KEEP_WORDS} ${HELD}`],
  ];
  for (const [phase, blocked, judged, changes, nextStep] of cases) {
    // An impossible task is dropped before it is read and fails the test.
    const row = taskRow({
      ...task,
      plan: { ...task.plan, requirements: judged.map(([requirement]) => requirement) },
      candidate: CANDIDATE,
      proofs: judged.map(([{ id, kind }, verdict, failures = verdict === "failed" ? 1 : 0]): Proof => ({
        id, kind, independent: false, verdict, log: verdict === null ? null : hex("e"), failures,
      })),
      runs: [],
      ...changes,
    });
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row }] }), GRANT);
    const link = await attach(app, { may: [...PERMISSIONS] }, { tasks, waitMs: 50 });
    const answer = await link.call("task__status", { task: `${task.id}@1` });
    expect(answer.tasks).toMatchObject([{ phase, blocked, nextStep, problem: row.problem, failures: row.evidence.failures }]);
    expect(await link.call("task__wait", { task: `${task.id}@1` })).toEqual(answer);

    // The two words appear only with a verdict or a gap behind them. The notes on how to read them are no claims.
    const claims = nextStep.replace(NO_CAUSE, "").replace(NO_RESULT, "");
    expect(claims.includes("failed")).toBe(judged.some(([, verdict]) => verdict === "failed"));
    if (phase === "review") expect(claims.includes("no result")).toBe(judged.some(([, verdict]) => verdict === null));
    expect(claims).not.toMatch(/failed or|tests? failed|merge marker/);
    // No id, no digest of a log and no words of a message
    for (const secret of ["secret-", "Private words", hex("e"), hex("f")]) expect(JSON.stringify(answer)).not.toContain(secret);
  }

  // Less access changes only what can be done next, never what is known.
  const row = taskRow({
    ...task, plan: { ...task.plan, requirements: [unit] }, candidate: CANDIDATE, runs: [],
    proofs: [{ id: unit.id, kind: "check", independent: false, verdict: null, log: null, failures: 0 }],
  });
  const tasks = scopedTasks(() => ({ rows: [{ table: "task", row }] }), GRANT);
  const callers: ReadonlyArray<readonly [may: Grant["may"], then: string]> = [
    [[], "The person can change the request in Studio."],
    [["queue"], "The person can change the request in Studio."],
    [["revise"], "Call task__revise to try again."],
    [["followup"], add],
  ];
  for (const [may, then] of callers) {
    const link = await attach(app, { may }, { tasks });
    expect((await link.call("task__status")).tasks[0].nextStep).toBe(`${MISSING} ${then}`);
  }
});

/** A required review by the provider of the coding agent, which is anthropic here, or by another one. */
const reviewBy = (provider: "anthropic" | "openai", id: string): Requirement =>
  ({ kind: "review", id, spec: hex("f"), route: { id: "other", provider } });

test("open reviews are counted by provider, and the report tells a failure from a missing result", async () => {
  const app = await open();
  await app.person("start", "task.start", { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  const [task] = app.tasks();
  if (task === undefined) throw new Error("expected a task");
  const shared = "required review by the same provider as the coding agent";
  const other = "required review by another provider";
  const missing = "no result, which is neither a pass nor a failure.";
  const pending = "no result yet.";
  const nothing = { passed: 0, independent: 0 };
  const one = (independent: number): JsonObject => ({ total: 1, independent });
  /** A held message changes nothing about the reviews. */
  const queues: ReadonlyArray<Partial<Task>> = [{}, { queued: { id: "ticket-1", text: "Private words", held: true } }];

  /** `failures` stands only where it differs from the current verdict. */
  type Judged = readonly [source: "check" | "anthropic" | "openai", verdict: Proof["verdict"], failures?: number];
  type Case = readonly [phase: Phase, judged: readonly Judged[], reviews: JsonObject];
  const cases: readonly Case[] = [
    // No review is open, also when a check is
    ["review", [["check", "passed"], ["anthropic", "passed"], ["openai", "passed"]], { passed: 2, independent: 1 }],
    ["review", [["check", "failed"], ["check", null], ["anthropic", "passed"]], { passed: 1, independent: 0 }],
    // One review by either provider
    ["review", [["anthropic", "failed"]], { ...nothing, failed: one(0), report: `One ${shared} failed.` }],
    ["review", [["openai", "failed"]], { ...nothing, failed: one(1), report: `One ${other} failed.` }],
    ["review", [["anthropic", null]], { ...nothing, noResult: one(0), report: `One ${shared} has ${missing}` }],
    ["review", [["openai", null]], { ...nothing, noResult: one(1), report: `One ${other} has ${missing}` }],
    // A missing result can still come only while checks run
    ["checking", [["anthropic", null]], { ...nothing, noResult: one(0), report: `One ${shared} has ${pending}` }],
    ["checking", [["openai", null]], { ...nothing, noResult: one(1), report: `One ${other} has ${pending}` }],
    ["stopped", [["openai", null]], { ...nothing, noResult: one(1), report: `One ${other} has ${missing}` }],
    // Both at once, where a review that failed repeatedly still counts once
    ["review", [["check", "failed", 2], ["anthropic", "failed", 3], ["openai", "failed"], ["openai", null, 2]], {
      ...nothing, failed: { total: 2, independent: 1 }, noResult: one(1),
      report: `2 required reviews, 1 of them by another provider, failed. One more ${other} has ${missing}`,
    }],
    ["checking", [["anthropic", "failed"], ["anthropic", "failed"], ["anthropic", null], ["openai", null], ["openai", "passed"]], {
      passed: 1, independent: 1, failed: { total: 2, independent: 0 }, noResult: { total: 2, independent: 1 },
      report: "2 required reviews, none of them by another provider, failed. " +
        `2 more required reviews, 1 of them by another provider, have ${pending}`,
    }],
  ];
  for (const [phase, judged, reviews] of cases) {
    const runs: Task["runs"] = phase !== "checking" ? [] : [{
      id: "run-1", flow: "review", revision: 1, candidate: CANDIDATE.digest,
      ref: `secret-${judged.findIndex(([, verdict]) => verdict === null)}`, status: "requested", withdrawn: false, at: NOW,
    }];
    for (const queue of queues) {
      // An impossible task is dropped before it is read and fails the test.
      const row = taskRow({
        ...task,
        plan: {
          ...task.plan,
          requirements: judged.map(([source], index) =>
            source === "check" ? check(`secret-${index}`) : reviewBy(source, `secret-${index}`)),
        },
        candidate: CANDIDATE,
        proofs: judged.map(([source, verdict, failures = verdict === "failed" ? 1 : 0], index): Proof => ({
          id: `secret-${index}`, kind: source === "check" ? "check" : "review", independent: source === "openai", verdict,
          log: verdict === null ? null : hex("e"), failures,
        })),
        runs,
        stopRequested: phase === "stopped",
        ...queue,
      });
      const tasks = scopedTasks(() => ({ rows: [{ table: "task", row }] }), GRANT);
      const link = await attach(app, { may: [...PERMISSIONS] }, { tasks, waitMs: 50 });
      const answer = await link.call("task__status", { task: `${task.id}@1` });
      expect(answer.tasks).toMatchObject([{ phase, failures: row.evidence.failures }]);
      expect(answer.tasks[0].reviews).toEqual(reviews);
      expect(await link.call("task__wait", { task: `${task.id}@1` })).toEqual(answer);
      // No id, no provider, no digest of a finding and no words of the person
      for (const secret of ["secret-", "anthropic", "openai", "Private words", hex("e"), hex("f")]) {
        expect(JSON.stringify(answer)).not.toContain(secret);
      }
    }
  }
});

test("open reviews belong to the current candidate and never outlive it", async () => {
  const [shared, independent] = [reviewBy("anthropic", "shared"), reviewBy("openai", "independent")];
  const next: Candidate = { ...CANDIDATE, digest: hex("9") };
  /** One review of the first change fails and the other breaks off. The next change passes both. */
  let isFirst = true;
  const { enact, finish } = paced(async (launch, ...rest) => {
    const { run, task } = launch;
    if (launch.flow === "attempt" && !isFirst) {
      return { t: "candidate", task, revision: launch.revision, run, candidate: next };
    }
    if (launch.flow === "review" && isFirst && launch.requirement === independent.id) {
      return { t: "settled", task, run, outcome: "ended", code: "worker_failed" };
    }
    return work((requirement) => isFirst && requirement === shared.id ? "failed" : "passed")(launch, ...rest);
  });
  const app = await open(enact, [check("unit"), shared, independent]);
  app.start();
  const link = await attach(app, { may: ["start", "followup"] }, { waitMs: 50 });
  const isWorking = (): boolean => app.tasks()[0]?.phase === "working";
  /** Status and wait give the same answer in every state. */
  const expectReviews = async (candidate: string | null, reviews: JsonObject): Promise<void> => {
    const { tasks } = await link.call("task__status");
    expect(tasks).toMatchObject([{ candidate }]);
    expect(tasks[0].reviews).toEqual(reviews);
    expect((await link.call("task__wait", { task: tasks[0].task })).tasks).toEqual(tasks);
  };
  const nothing = { passed: 0, independent: 0 };

  // Required reviews are not missing before there is a change to review.
  const { task } = await link.call("task__start", { key: "start-0001", text: "Rename the slug helper" });
  await until(isWorking);
  await expectReviews(null, nothing);

  finish();
  await app.idle();
  await expectReviews(CANDIDATE.digest, {
    ...nothing, failed: { total: 1, independent: 0 }, noResult: { total: 1, independent: 1 },
    report: "One required review by the same provider as the coding agent failed. One more required review by another " +
      "provider has no result, which is neither a pass nor a failure.",
  });

  // The next revision starts without them, and its own change is judged anew.
  isFirst = false;
  expect(await link.call("task__followup", { key: "follow-001", task, text: "Correct it" })).toMatchObject({ outcome: "accepted" });
  await until(isWorking);
  await expectReviews(null, nothing);

  finish();
  await app.idle();
  await expectReviews(next.digest, { passed: 2, independent: 1 });
});

test("a stored failure stays certain next to a check that broke off, and a repeated check without a result takes it back", async () => {
  /** How each check ends. Null means that it breaks off without a verdict. */
  const ends: Record<string, Verdict | null> = { unit: "failed", types: null };
  const { asked, enact, finish } = paced(async (launch, ...rest) => {
    if (launch.flow === "check" && ends[launch.requirement] === null) {
      return { t: "settled", task: launch.task, run: launch.run, outcome: "ended", code: "worker_failed" };
    }
    return work((requirement) => ends[requirement] ?? "passed")(launch, ...rest);
  });
  const app = await open(enact, [check("unit"), check("types")]);
  app.start();
  const link = await attach(app, { may: ["start", "followup", "queue", "unqueue", "recheck", "stop"] });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Rename the slug helper" });
  await until(() => app.tasks()[0]?.phase === "working");
  const accepted = { outcome: "accepted", task };
  expect(await link.call("task__queue", { key: "queue-0001", task, text: "Document it" })).toEqual(accepted);
  finish();
  /** Status and wait give the same answer once nothing runs. */
  const read = async (): Promise<any> => {
    await app.idle();
    const [found] = (await link.call("task__status", { task })).tasks;
    expect((await link.call("task__wait", { task })).tasks).toEqual([found]);
    return found;
  };

  const mixed = await read();
  expect(app.tasks()[0]?.proofs).toMatchObject([{ id: "unit", verdict: "failed" }, { id: "types", verdict: null }]);
  expect(mixed).toMatchObject({
    phase: "review", blocked: "proof_failed", problem: "worker_failed", checks: { required: 2, passed: 0 }, failures: 1,
    queued: { held: true },
    nextStep: "A required check failed, and another required check has no result, so no branch is possible yet. " +
      `${NO_CAUSE} ${NO_RESULT} ${WHY_MISSING} ${HELD}`,
  });
  expect(await link.call("task__unqueue", { key: "unqueue-01", task, ticket: mixed.queued.id })).toEqual(accepted);

  // Now the failed check breaks off instead. Its old failure is still counted and is no verdict any more.
  Object.assign(ends, { unit: null, types: "passed" });
  const candidate = CANDIDATE.digest;
  expect(await link.call("task__recheck", { key: "recheck-01", task, candidate })).toEqual(accepted);
  expect(await read()).toMatchObject({
    phase: "review", blocked: "proof_missing", problem: "worker_failed", checks: { required: 2, passed: 1 }, failures: 1,
    nextStep: `${MISSING} ${WHY_MISSING} failures also counts an earlier run. To add something to the request, call task__followup.`,
  });

  // A verdict makes it certain again, and nothing speaks of a missing result.
  ends.unit = "failed";
  expect(await link.call("task__recheck", { key: "recheck-02", task, candidate })).toEqual(accepted);
  expect(await read()).toMatchObject({
    blocked: "proof_failed", problem: null, checks: { required: 2, passed: 1 }, failures: 2,
    nextStep: `${FAILED} Call task__followup to say what to correct.`,
  });
  expect(asked).toEqual(["Rename the slug helper"]);
});

test("a harness can ask for a branch and only the person can confirm it", async () => {
  let verdict: "passed" | "failed" = "failed";
  const app = await open(work(() => verdict));
  app.start();
  const link = await attach(app);
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await app.idle();
  const candidate = CANDIDATE.digest;
  expect(await link.call("task__status", { task })).toMatchObject({
    tasks: [{ phase: "review", blocked: "proof_failed", candidate, checks: { passed: 0 }, failures: 1 }],
  });
  expect(await link.call("task__propose", { key: "propose-01", task, candidate }))
    .toMatchObject({ code: "proof_failed", outcome: "refused" });

  verdict = "passed";
  expect(await link.call("task__recheck", { key: "recheck-01", task, candidate: hex("0") }))
    .toMatchObject({ code: "stale_subject" });
  expect(await link.call("task__recheck", { key: "recheck-02", task, candidate })).toEqual({ outcome: "accepted", task });
  await app.idle();
  expect(await link.call("task__status", { task })).toMatchObject({
    tasks: [{ blocked: null, checks: { required: 1, passed: 1 }, failures: 1, created: null }],
  });

  expect(await link.call("task__propose", { key: "propose-02", task, candidate, branch: "main" }))
    .toMatchObject({ code: "invalid_payload" });
  expect(await link.call("task__propose", { key: "propose-03", task, candidate })).toEqual({ outcome: "accepted", task });
  const decision = app.tasks()[0]?.decision;
  if (!decision) throw new Error("expected a decision");
  for (const name of ["task__press", "task__deny", "task__confirm", "task.press", "press"]) {
    expect(await link.code(toolCall(8, name, { decision: decision.id, subject: decision.subject }))).toBe(-32602);
  }
  await app.idle();
  expect(app.tasks()).toMatchObject([{ phase: "deciding", decision: { id: decision.id, by: PLUGIN } }]);
  expect(app.flows).toEqual(["attempt", "check", "check"]);

  const { id: opened, subject } = decision;
  expect(await app.service.press({ via: "web", client: "window", req: "press-1", decision: opened, subject }))
    .toMatchObject({ ok: true });
  await app.idle();
  const branch = app.tasks()[0]?.branch;
  expect(branch).toStartWith("smithers/");
  expect(await link.call("task__status", { task }))
    .toMatchObject({ tasks: [{ phase: "applied", created: { branch, commit: COMMIT } }] });
  expect(await link.call("task__status")).toMatchObject({ tasks: [], next: null });
});

test("a wait ends when somebody else has to act, when time is up or when nobody listens", async () => {
  const app = await open(held);
  app.start();
  const link = await attach(app, { may: ["start"] }, { waitMs: 250 });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  const long = await attach(app, { may: ["start"] });
  const waited = long.call("task__wait", { task });
  // Time is up first, and the answer still says what to do.
  const working = await link.call("task__wait", { task });
  expect(working.tasks[0].phase).toMatch(/starting|working/);
  expect(working.tasks[0].nextStep).toContain("Call task__wait");
  expect(await link.call("task__wait", { task: "elsewhere@1" })).toMatchObject({ code: "not_found", operation: "wait" });

  const gone = connect(app);
  const [input, output] = [new PassThrough(), new PassThrough()];
  const served = gone.attachment.serve(input, output);
  input.write([INITIALIZE, INITIALIZED, toolCall(2, "task__wait", { task })].map(line).join(""));
  await new Promise((done) => setTimeout(done, 50));
  const asked = performance.now();
  gone.revocation.abort();
  expect(await served).toBe("revoked");
  expect(performance.now() - asked).toBeLessThan(2_000);

  const [row] = app.tasks();
  await app.person("stop-1", "task.stop", {}, { task: row?.id ?? "", revision: 1 });
  expect(await waited).toMatchObject({
    tasks: [{ phase: "stopped", nextStep: "The task was stopped. The person can change the request in Studio." }],
  });
});

test("an open wait holds back no status, correction, queued message or stop on the same connection", async () => {
  const { answer, app, asked, id, order, say, task } = await converse();
  const steered = `${id}@2`;
  say(
    toolCall(3, "task__wait", { task }),
    toolCall(4, "task__status", { task }),
    toolCall(5, "task__followup", { key: "follow-0001", task, text: "Keep the old links" }),
    toolCall(6, "task__queue", { key: "queue-0001", task: steered, text: "Then add a test" }),
  );
  expect(await answer(6)).toEqual({ outcome: "accepted", task: steered });
  expect(order()).toEqual([1, 2, 4, 5, 6]);
  expect(await answer(4)).toMatchObject({ tasks: [{ task, phase: "working" }] });
  expect(await answer(5)).toEqual({ outcome: "accepted", task: steered });
  await until(() => asked.length === 2 && app.tasks()[0]?.phase === "working");
  expect(order()).toEqual([1, 2, 4, 5, 6]);

  // The wait followed the task through the correction and answers once the stop has ended the work.
  say(toolCall(7, "task__stop", { key: "stop-0001", task: steered }));
  expect(await answer(7)).toEqual({ outcome: "accepted", task: steered });
  const stopped = { tasks: [{ task: steered, phase: "stopped", queued: { held: true } }] };
  expect(await answer(3)).toMatchObject(stopped);
  say(toolCall(8, "task__wait", { task }));
  expect(await answer(8)).toMatchObject(stopped);
  expect(asked).toEqual(["Make slugs unique", "Make slugs unique\n\nFollow-up:\nKeep the old links"]);
});

test("changes keep their order during a wait, and a change in progress cannot be cancelled", async () => {
  const gate = Promise.withResolvers<void>();
  cleanups.push(() => gate.resolve());
  const sent: string[] = [];
  const { answer, id, order, say, task } = await converse((app) => {
    const real = app.frame(FRAME, GRANT.id);
    return {
      client: {
        submit: async (frame) => {
          sent.push(frame.tag);
          if (frame.tag === "task.followup") await gate.promise;
          return real.submit(frame);
        },
      },
    };
  });
  const steered = `${id}@2`;
  say(
    toolCall(3, "task__wait", { task }),
    toolCall(4, "task__followup", { key: "follow-0001", task, text: "Keep the old links" }),
    cancelled({ requestId: 4 }),
    toolCall(5, "task__status", { task }),
    toolCall(6, "task__stop", { key: "stop-0001", task: steered }),
  );
  await until(() => sent.length === 2);
  await Bun.sleep(50);
  expect(sent).toEqual(["task.start", "task.followup"]);
  expect(order()).toEqual([1, 2]);

  gate.resolve();
  expect(await answer(4)).toEqual({ outcome: "accepted", task: steered });
  expect(await answer(5)).toMatchObject({ tasks: [{ task: steered }] });
  expect(await answer(6)).toEqual({ outcome: "accepted", task: steered });
  expect(sent).toEqual(["task.start", "task.followup", "task.stop"]);
  expect(await answer(3)).toMatchObject({ tasks: [{ task: steered, phase: "stopped" }] });
  expect(order().filter((found) => found !== 3)).toEqual([1, 2, 4, 5, 6]);
});

test("a cancelled wait frees its place without an answer and leaves the task alone", async () => {
  const { answer, app, id, link, order, say, served, socket, task } = await converse();
  const wait = (request: number) => toolCall(request, "task__wait", { task });
  const working = { tasks: [{ task, phase: "working" }] };
  // None of these names the open wait, so it keeps its place and the second wait only reads the status.
  const others = [
    undefined, [], {}, { requestId: null }, { requestId: "3" }, { requestId: 2 }, { requestId: 99 },
    { requestId: 3, reason: 7 },
  ];
  say(wait(3), ...others.map((params) => cancelled(params)), { ...cancelled({ requestId: 3 }), id: 4 }, wait(5));
  expect(await answer(5)).toMatchObject(working);
  expect(await answer(4)).toMatchObject({ code: -32601 });

  // The next wait takes the free place, so the one behind it finds it taken. A repeated cancellation changes nothing.
  const correct = cancelled({ requestId: 3, reason: "The person spoke" });
  say(correct, correct, wait(6), wait(7));
  expect(await answer(7)).toMatchObject(working);
  expect(order()).toEqual([1, 2, 4, 5, 7]);

  // A caller of `handle` gets no answer to a cancelled wait either.
  const direct = await attach(app, {}, { waitMs: ENDLESS });
  const waited = direct.send(wait(3));
  expect(await direct.send(correct)).toBeNull();
  expect(await waited).toBeNull();

  expect(app.tasks()).toMatchObject([
    { revision: 1, phase: "working", stopRequested: false, runs: [{ withdrawn: false }] },
  ]);
  expect(app.flows).toEqual(["attempt"]);
  await app.person("stop-1", "task.stop", {}, { task: id, revision: 1 });
  expect(await answer(6)).toMatchObject({ tasks: [{ task, phase: "stopped" }] });
  socket.end();
  expect(await served).toBe("closed");
  expect(link.attachment.ended()).toBe("closed");
  expect(order()).toEqual([1, 2, 4, 5, 7, 6]);
});

test("a lost or revoked connection ends its wait at once and never the work", async () => {
  for (const end of ["closed", "revoked"] as const) {
    let reads = 0;
    const { answer, app, link, order, say, served, socket, task } = await converse((app) => {
      const tasks = scopedTasks(() => app.service.view(), GRANT);
      return {
        tasks: () => {
          reads++;
          return tasks();
        },
      };
    });
    say(toolCall(3, "task__wait", { task }), toolCall(4, "task__status", {}));
    expect(await answer(4)).toMatchObject({ tasks: [{ task }] });
    if (end === "closed") socket.destroy();
    else link.revocation.abort();
    expect(await served).toBe(end);

    // Nothing goes on looking at the task for a peer that is gone.
    const before = reads;
    await Bun.sleep(250);
    expect(reads).toBe(before);
    expect(order()).toEqual([1, 2, 4]);
    expect(app.tasks()).toMatchObject([{ phase: "working", stopRequested: false, runs: [{ withdrawn: false }] }]);
  }
});

test("a wait tells nothing about its task once access has expired", async () => {
  const { answer, app, link, order, say, served, task } = await converse();
  say(toolCall(3, "task__wait", { task }), toolCall(4, "task__status", {}));
  await answer(4);
  link.clock.now = GRANT.expiresAt;
  expect(await answer(3)).toEqual({ code: -32001, message: expect.stringContaining("Access has ended") });
  // As without a wait, the next message then ends the connection.
  say(PING);
  expect(await answer("ping")).toMatchObject({ code: -32001 });
  expect(await served).toBe("expired");
  expect(order()).toEqual([1, 2, 4, 3, "ping"]);
  expect(app.tasks()).toMatchObject([{ phase: "working", stopRequested: false }]);
});

test("a wait in a finite input is still answered, after everything that came behind it", async () => {
  const app = await open(held);
  app.start();
  const { task } = await (await attach(app)).call("task__start", { key: "start-0001", text: "Make slugs unique" });
  const messages = [INITIALIZE, INITIALIZED, toolCall(2, "task__wait", { task }), toolCall(3, "task__status", {})];
  const output = new PassThrough();
  const received = collect(output);
  const { attachment } = connect(app, {}, { waitMs: 250 });
  expect(await attachment.serve(Readable.from([Buffer.from(messages.map(line).join(""))]), output)).toBe("closed");
  const answers = await received;
  expect(answers.map(({ id }) => id)).toEqual([1, 3, 2]);
  expect(answers[2]?.result.structuredContent.tasks[0].nextStep).toContain("Call task__wait");
});

test("a slow reader holds back new work and every further answer while a wait is open", async () => {
  const app = await open(paced().enact);
  app.start();
  const starter = await attach(app);
  const { task: first } = await starter.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  const stop = async (task: string): Promise<void> => {
    const [id = ""] = task.split("@");
    await until(() => app.tasks().some((row) => row.id === id && row.phase === "working"));
    await app.person(`stop-${id}`, "task.stop", {}, { task: id, revision: 1 });
  };

  /** Takes one answer at a time and calls it read only when `release` is called. */
  const written: RpcReply[] = [];
  let release = (): void => {};
  const output = new Writable({
    write: (chunk, _encoding, callback) => {
      written.push(JSON.parse(String(chunk)));
      release = () => callback();
    },
  });
  const input = new PassThrough();
  const { attachment, revocation } = connect(app, {}, { waitMs: ENDLESS });
  const served = attachment.serve(input, output);
  const say = (...messages: object[]): void => void input.write(messages.map(line).join(""));
  say(INITIALIZE, INITIALIZED, toolCall(2, "task__wait", { task: first }));
  await until(() => written.length === 1);
  release();
  await stop(first);
  await until(() => written.length === 2);
  expect(written[1]).toMatchObject({ id: 2, result: { structuredContent: { tasks: [{ phase: "stopped" }] } } });

  // The answer of the wait has not been read. It is too late to cancel it, and no new work begins behind it.
  say(cancelled({ requestId: 2 }), toolCall(3, "task__start", { key: "start-0002", text: "Wait your turn" }));
  await Bun.sleep(50);
  expect(app.tasks()).toHaveLength(1);
  release();
  await until(() => written.length === 3);
  expect(written[2]).toMatchObject({ id: 3, result: { isError: false } });
  expect(app.tasks()).toHaveLength(2);
  release();

  // Now the answer of the wait is ready behind one that nobody reads. The pipe gets it only after that one.
  const second = written[2]?.result.structuredContent.task;
  say(toolCall(4, "task__wait", { task: second }), toolCall(5, "task__status", {}));
  await until(() => written.length === 4);
  expect(written[3]).toMatchObject({ id: 5 });
  await stop(second);
  await app.idle();
  await Bun.sleep(250);
  expect(output.writableLength).toBe(Buffer.byteLength(line(written[3] ?? {})));
  revocation.abort();
  expect(await served).toBe("revoked");
  expect(written.map(({ id }) => id)).toEqual([1, 2, 3, 5]);
});

test("the next step names only what this harness may do", async () => {
  const app = await open(work(() => "failed"));
  app.start();
  const starter = await attach(app, { may: ["start"] });
  const { task } = await starter.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  const next = async (link: typeof starter): Promise<string> => (await link.call("task__wait", { task })).tasks[0].nextStep;
  expect(await next(starter)).toBe(`${FAILED} The person can change the request in Studio.`);
  expect(await next(await attach(app))).toEndWith("Call task__revise to try again.");
  expect(await next(await attach(app, { may: ["followup"] }))).toEndWith("Call task__followup to say what to correct.");
});

test("a change that edits its own checks sends the person to Studio before any approval", async () => {
  const verdicts: Record<string, Verdict> = { unit: "consistent", types: "failed" };
  const usual = work((requirement) => verdicts[requirement] ?? "passed");
  const app = await open(async (launch, ...rest) => {
    if (launch.flow !== "apply") return usual(launch, ...rest);
    return { t: "settled", task: launch.task, run: launch.run, outcome: "ended", code: "branch_exists" };
  }, [check("unit"), check("types")]);
  app.start();
  const voice = await attach(app, { may: ["start", "followup", "stop"] });
  const harness = await attach(app);
  const settled = async (link: typeof voice, task: string) => {
    await app.idle();
    return (await link.call("task__wait", { task })).tasks[0];
  };
  const inspect = "At least one required check passed but proves less, because the change edits its definition or it did not " +
    "get every changed file. Tell the person to inspect every changed test or check definition and the check log in Studio " +
    "before they approve a branch.";
  const more = "To add something to the request, call task__followup.";

  // A failed check still comes first, because it leaves nothing to approve.
  const { task } = await voice.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  expect(await settled(voice, task)).toMatchObject({
    phase: "review", blocked: "proof_failed", checks: { required: 2, passed: 0, definitionsChanged: 1 }, failures: 1,
    nextStep: `${FAILED} Call task__followup to say what to correct.`,
  });

  // The weaker pass has its own count, and no wait is suggested once everything has ended.
  verdicts.types = "passed";
  const candidate = CANDIDATE.digest;
  expect(await harness.call("task__recheck", { key: "recheck-01", task, candidate })).toEqual({ outcome: "accepted", task });
  expect(await settled(voice, task)).toMatchObject({
    phase: "review", blocked: null, checks: { required: 2, passed: 1, definitionsChanged: 1 },
    reviews: { passed: 0, independent: 0 }, failures: 1,
    nextStep: `The change is ready and nothing is running. ${inspect} The person can create its branch in Studio. ${more}`,
  });
  expect((await settled(harness, task)).nextStep).toBe(
    `The change is ready and nothing is running. ${inspect} To ask the person for its branch, call task__propose with this candidate.`,
  );

  // The branch was approved and could not be created. The person can approve again, so the advice stays.
  expect(await harness.call("task__propose", { key: "propose-01", task, candidate })).toEqual({ outcome: "accepted", task });
  const decision = app.tasks()[0]?.decision;
  if (!decision) throw new Error("expected a decision");
  const { id: opened, subject } = decision;
  expect(await app.service.press({ via: "web", client: "window", req: "press-1", decision: opened, subject }))
    .toMatchObject({ ok: true });
  const kept = await settled(voice, task);
  expect(kept).toMatchObject({ phase: "review", blocked: null, problem: "branch_exists", created: null });
  expect(kept.nextStep).toEndWith(inspect);

  // The next change leaves the checks alone, so it needs no such advice.
  verdicts.unit = "passed";
  const next = await voice.call("task__followup", { key: "follow-0001", task, text: "Leave the tests as they were" });
  expect(await settled(voice, next.task)).toMatchObject({
    task: next.task, checks: { required: 2, passed: 2, definitionsChanged: 0 }, failures: 0,
    nextStep: `The change is ready and nothing is running. The person can create its branch in Studio. ${more}`,
  });
});

test("a weaker pass names its exact reason only where the host is certain, and is looked up once per answer", async () => {
  const [unit, types] = [check("unit"), check("types")];
  const app = await open(work((requirement) => (requirement === "unit" ? "consistent" : "passed")), [unit, types]);
  app.start();
  await app.person("start", "task.start", { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await app.idle();
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const task = `${row.id}@1`;

  // Only the sentence changes. The generic one stays for a host that has no reason, is not certain or cannot read it.
  const [plain] = (await (await attach(app, { may: [] })).call("task__status", { task })).tasks;
  const ready = (caution: string): string =>
    `The change is ready and nothing is running. ${caution} before they approve a branch. The person can create its branch in Studio.`;
  expect(plain.nextStep).toBe(ready(WEAKER));
  type Limits = NonNullable<AttachmentOptions["limits"]>;
  const cases: ReadonlyArray<readonly [limits: Limits, caution: string, faults: string[]]> = [
    [() => ({ edited: true, partial: false }), because(EDITED), []],
    [() => ({ edited: false, partial: true }), because(PARTIAL), []],
    [() => ({ edited: true, partial: true }), because(`${EDITED} and ${PARTIAL}`), []],
    [() => ({ edited: false, partial: false }), WEAKER, []],
    [() => null, WEAKER, []],
    [() => { throw new Error("lost at /private/place"); }, WEAKER, ["attachment/evidence"]],
  ];
  const queued = { id: "ticket-1", text: "Private words", held: true };
  const decision = { id: "decision-1", subject: hex("1"), by: PLUGIN, at: NOW };
  const creating: Task["runs"] = [{
    id: "run-1", flow: "apply", revision: 1, candidate: CANDIDATE.digest, ref: decision.id, status: "requested", withdrawn: false, at: NOW,
  }];
  const applied = { revision: 1, candidate: CANDIDATE.digest, branch: row.branch, commit: COMMIT, decision: decision.id };
  for (const [limits, caution, faults] of cases) {
    const heard: string[] = [];
    const options = { limits, onFault: (where: string) => void heard.push(where) };
    for (const name of ["task__status", "task__wait"]) {
      const link = await attach(app, { may: [] }, options);
      expect(await link.call(name, { task })).toMatchObject({ tasks: [{ ...plain, nextStep: ready(caution) }] });
      expect(heard.splice(0)).toEqual(faults);
    }
    expect((await (await attach(app, { may: [] }, options)).call("task__status")).tasks).toEqual([{ ...plain, nextStep: ready(caution) }]);

    // The same words with a held message, where nothing can be approved, and after a step that did not finish.
    const read = async (changes: Partial<Task>, name = "task__wait"): Promise<string> => {
      const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: taskRow({ ...row, ...changes }) }] }), GRANT);
      const link = await attach(app, { may: [...PERMISSIONS] }, { ...options, tasks, waitMs: 50 });
      return (await link.call(name, { task })).tasks[0].nextStep;
    };
    expect(await read({ queued })).toBe(`${FINISHED} ${caution}. A weaker pass does not start a queued message. ${HELD}`);
    expect(await read({ problem: "branch_exists" })).toEndWith(`Studio. ${caution} before they approve a branch.`);

    // An approval proves nothing more, so the reason stays. Only an open decision still speaks of an approval.
    for (const name of ["task__status", "task__wait"]) {
      expect(await read({ decision }, name)).toBe(
        `The person decides about the branch in Studio. You cannot. ${caution} before they approve a branch. ` +
        "Call task__wait only if you need the decision.",
      );
      expect(await read({ runs: creating }, name)).toBe(`Studio is creating the branch. ${caution}. Call task__wait.`);
      expect(await read({ applied }, name)).toBe(`${CREATED} ${caution}.`);
    }
  }

  // Nobody asks for a reason that no answer needs, nor for a task that is out of reach.
  const asked: string[] = [];
  const limits: Limits = ({ id }) => {
    asked.push(id);
    return { edited: true, partial: true };
  };
  const judged = (verdict: Verdict | null, other: Verdict | null, changes: Partial<Task> = {}): TaskRow => taskRow({
    ...row, ...changes,
    proofs: ([["unit", verdict], ["types", other]] as const).map(([id, found]): Proof => ({
      id, kind: "check", independent: false, verdict: found, log: found === null ? null : hex("e"), failures: found === "failed" ? 1 : 0,
    })),
  });
  const checking = judged("consistent", null, {
    runs: [{
      id: "run-1", flow: "check", revision: 1, candidate: CANDIDATE.digest, ref: "types", status: "requested", withdrawn: false, at: NOW,
    }],
  });
  const tell = async (found: TaskRow, changes: Partial<Grant> = {}): Promise<any> => {
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: found }] }), GRANT);
    return (await attach(app, changes, { limits, tasks })).call("task__status", { task });
  };
  for (const found of [
    judged("passed", "passed"), judged("consistent", "failed"), judged("consistent", null), checking,
    judged("consistent", "passed", { stopRequested: true }),
  ]) {
    expect((await tell(found)).tasks[0].nextStep).not.toMatch(/proves less|judge the result|left out/);
  }
  expect(await tell(row, { focus: "elsewhere" })).toMatchObject({ code: "not_found" });
  expect(await tell(row, { route: "other" })).toMatchObject({ code: "not_found" });
  expect(asked).toEqual([]);

  // A wait looks at its task many times and at the evidence once.
  let looks = 0;
  const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: ++looks < 6 ? checking : row }] }), GRANT);
  const waited = await (await attach(app, { may: [] }, { limits, tasks })).call("task__wait", { task });
  expect(waited.tasks[0].nextStep).toBe(ready(because(`${EDITED} and ${PARTIAL}`)));
  expect(looks).toBeGreaterThanOrEqual(6);
  expect(asked).toEqual([row.id]);
});

test("a weaker pass keeps its reason while the branch is decided, created and done, on every connection", async () => {
  let verdict: Verdict = "passed";
  const created = Promise.withResolvers<void>();
  const app = await open(async (launch, ...rest) => {
    if (launch.flow === "apply") await created.promise;
    return work(() => verdict)(launch, ...rest);
  });
  cleanups.push(() => created.resolve());
  app.start();
  const asked: string[] = [];
  const limits = ({ candidate, id, revision }: Task) => {
    asked.push(`${id}@${revision} ${candidate?.digest}`);
    return { edited: true, partial: false };
  };
  const link = await attach(app, { may: ["start", "followup", "propose"] }, { limits, waitMs: ENDLESS });

  // The first turn passes in full. The second one also edits the tests that judge it.
  const first = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await app.idle();
  expect((await link.call("task__status", { task: first.task })).tasks[0].nextStep)
    .toStartWith("The change is ready and nothing is running. To ask the person for its branch");
  expect(asked).toEqual([]);
  verdict = "consistent";
  const { task } = await link.call("task__followup", { key: "follow-0001", task: first.task, text: "Add a test" });
  await app.idle();
  const focus = app.tasks()[0]?.id ?? "";
  expect(task).toBe(`${focus}@2`);

  const once = [`${task} ${CANDIDATE.digest}`];
  const scopes: ReadonlyArray<Partial<Grant>> = [{ may: [] }, { may: [], focus }];
  /** Each call has a connection of its own, as after a reconnect, and asks for the reason of the current change once. */
  const hear = async (phase: Phase, nextStep: string): Promise<void> => {
    for (const scope of scopes) {
      for (const name of ["task__status", "task__wait"]) {
        const fresh = await attach(app, scope, { limits, waitMs: 50 });
        expect(await fresh.call(name, { task })).toMatchObject({
          next: null, tasks: [{ task, phase, nextStep, checks: { required: 1, passed: 0, definitionsChanged: 1 } }],
        });
        expect(asked.splice(0)).toEqual(once);
      }
    }
  };
  const caution = because(EDITED);
  await hear("review", `The change is ready and nothing is running. ${caution} before they approve a branch. ` +
    "The person can create its branch in Studio.");
  expect(await link.call("task__propose", { key: "propose-01", task, candidate: CANDIDATE.digest }))
    .toEqual({ outcome: "accepted", task });
  await hear("deciding", `The person decides about the branch in Studio. You cannot. ${caution} before they approve a branch. ` +
    "Call task__wait only if you need the decision.");

  // One wait stays open from the decision until the branch exists. It asks for the reason only for its answer.
  const waited = link.call("task__wait", { task });
  await approveBranch(app);
  await until(() => app.tasks()[0]?.phase === "applying");
  await hear("applying", `Studio is creating the branch. ${caution}. Call task__wait.`);
  created.resolve();
  const nextStep = `${CREATED} ${caution}.`;
  expect(await waited).toMatchObject({ tasks: [{ task, phase: "applied", nextStep, created: { commit: COMMIT } }] });
  expect(asked.splice(0)).toEqual(once);
  await hear("applied", nextStep);

  // A new conversation knows no name yet, and its first status already carries the warning.
  const fresh = await attach(app, { may: [], focus }, { limits });
  expect((await fresh.call("task__status")).tasks).toMatchObject([{ task, phase: "applied", nextStep }]);
});

test("nothing is left to do only after ordinary passes, and a created branch hides no later result", async () => {
  /** Null means that the check breaks off without a verdict. */
  let verdict: Verdict | null = "passed";
  const { enact, finish } = paced(async (launch, ...rest) => {
    if (launch.flow === "check" && verdict === null) {
      return { t: "settled", task: launch.task, run: launch.run, outcome: "ended", code: "worker_failed" };
    }
    return work(() => verdict ?? "passed")(launch, ...rest);
  });
  const app = await open(enact);
  app.start();
  const asked: string[] = [];
  const limits = ({ id, revision }: Task) => {
    asked.push(`${id}@${revision}`);
    return { edited: false, partial: true };
  };
  const link = await attach(app, { may: [...PERMISSIONS] }, { limits, waitMs: 50 });
  const isWorking = (): boolean => app.tasks()[0]?.phase === "working";
  /** Status and wait give the same answer once nothing runs. */
  const read = async (task: string): Promise<any> => {
    await app.idle();
    const [found] = (await link.call("task__status", { task })).tasks;
    expect((await link.call("task__wait", { task })).tasks).toEqual([found]);
    return found;
  };

  // An ordinary pass gets no new field and no caution, and nobody asks for a reason.
  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await until(isWorking);
  finish();
  const reviewed = await read(task);
  expect(reviewed).toMatchObject({ phase: "review", checks: { required: 1, passed: 1, definitionsChanged: 0 } });
  expect(await link.call("task__propose", { key: "propose-01", task, candidate: CANDIDATE.digest }))
    .toEqual({ outcome: "accepted", task });
  expect(await read(task)).toEqual({
    ...reviewed, phase: "deciding",
    nextStep: "The person decides about the branch in Studio. You cannot. Call task__wait only if you need the decision.",
  });
  await approveBranch(app);
  await app.idle();
  const created = { branch: app.tasks()[0]?.applied?.branch, commit: COMMIT };
  expect(await read(task)).toEqual({
    ...reviewed, phase: "applied", blocked: "already_applied", created, nextStep: `${CREATED} Nothing is left to do.`,
  });
  expect(asked).toEqual([]);

  // Each later revision ends with the same change, so the branch still belongs to it. Its check runs again every time.
  const id = app.tasks()[0]?.id ?? "";
  const cases: ReadonlyArray<readonly [verdict: Verdict | null, said: string, isQueued?: boolean]> = [
    ["failed", `A required check failed. ${NO_CAUSE}`],
    [null, `A required check has no result. ${NO_RESULT} ${WHY_MISSING}`],
    ["consistent", `${because(PARTIAL)}.`],
    ["passed", "Nothing is left to do."],
    ["consistent", `${because(PARTIAL)}. ${HELD}`, true],
  ];
  for (const [index, [next, said, isQueued = false]] of cases.entries()) {
    verdict = next;
    const revised = `${id}@${index + 2}`;
    const accepted = { outcome: "accepted", task: revised };
    expect(await link.call("task__revise", { key: `revise-000${index}`, task: `${id}@${index + 1}`, text: `Turn ${index}` }))
      .toEqual(accepted);
    await until(isWorking);
    if (isQueued) expect(await link.call("task__queue", { key: "queue-0001", task: revised, text: "Rename it" })).toEqual(accepted);
    finish();
    expect(await read(revised)).toMatchObject({ task: revised, phase: "applied", created, nextStep: `${CREATED} ${said}` });
  }
  // Only the two weaker passes needed a reason, once for the status and once for the wait.
  expect(asked).toEqual([`${id}@4`, `${id}@4`, `${id}@6`, `${id}@6`]);
});

test("only the task in focus has its files counted, once per answer and only in the revision that was named", async () => {
  const app = await open();
  app.start();
  const scope = { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH };
  for (const req of ["mine", "beside"]) await app.person(req, "task.start", scope);
  await app.idle();
  const [row, beside] = app.tasks();
  if (row === undefined || beside === undefined) throw new Error("expected two tasks");
  const focus = row.id;
  const task = `${focus}@1`;

  const asked: string[] = [];
  const fileCounts = ({ id, revision }: Task) => {
    asked.push(`${id}@${revision}`);
    // More than it should ever hand over
    return Object.assign({ added: 1, modified: 3, deleted: 0 }, { paths: ["src/private.ts"] });
  };
  const changedFiles = { total: 4, added: 1, modified: 3, deleted: 0 };
  const [plain] = (await (await attach(app, { may: [], focus })).call("task__status")).tasks;
  expect(plain).toMatchObject({ task, phase: "review", candidate: CANDIDATE.digest });
  expect(plain).not.toHaveProperty("changedFiles");

  // One new field with four numbers, whichever call asks. Everything else stays as it was.
  const link = await attach(app, { may: [], focus }, { fileCounts });
  const calls = [["task__status", {}], ["task__status", { task }], ["task__wait", { task }]] as const;
  for (const [name, args] of calls) {
    expect((await link.call(name, args)).tasks).toEqual([{ ...plain, changedFiles }]);
    expect(asked.splice(0)).toEqual([task]);
  }

  // No permission brings a count to wider access, and a focus has none for a task that it does not reach.
  const wide = await attach(app, { may: [...PERMISSIONS] }, { fileCounts });
  expect((await wide.call("task__status")).tasks).toHaveLength(2);
  for (const [name, args] of calls) {
    for (const found of (await wide.call(name, args)).tasks) expect(found).not.toHaveProperty("changedFiles");
  }
  for (const name of ["task__status", "task__wait"]) {
    expect(await link.call(name, { task: `${beside.id}@1` })).toMatchObject({ code: "not_found" });
  }
  expect(asked).toEqual([]);

  const read = async (found: TaskRow, name: string, args: object): Promise<any> => {
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: found }] }), GRANT);
    return (await (await attach(app, { may: [], focus }, { fileCounts, tasks })).call(name, args)).tasks[0];
  };
  // The task moved on. A call that still speaks of another revision gets the status as before and no count.
  const moved = taskRow({ ...row, revision: 2, updated: 2 });
  const current = `${focus}@2`;
  for (const name of ["task__status", "task__wait"]) {
    for (const other of [task, `${focus}@3`]) {
      const found = await read(moved, name, { task: other });
      expect(found.task).toBe(current);
      expect(found).not.toHaveProperty("changedFiles");
    }
    expect(asked).toEqual([]);
    expect(await read(moved, name, { task: current })).toMatchObject({ task: current, changedFiles });
    expect(asked.splice(0)).toEqual([current]);
  }
  const empty = await read(taskRow({ ...row, candidate: null, proofs: [] }), "task__status", {});
  expect(empty).toMatchObject({ task, phase: "failed", candidate: null });
  expect(empty).not.toHaveProperty("changedFiles");
  expect(asked).toEqual([]);

  // A wait looks at its task many times and counts once, right before it answers.
  const checking = taskRow({
    ...row,
    runs: [{
      id: "run-1", flow: "check", revision: 1, candidate: CANDIDATE.digest, ref: "unit", status: "requested", withdrawn: false, at: NOW,
    }],
  });
  let looks = 0;
  const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: ++looks < 6 ? checking : row }] }), GRANT);
  const waited = await (await attach(app, { may: [], focus }, { fileCounts, tasks })).call("task__wait", { task });
  expect(waited.tasks).toEqual([{ ...plain, changedFiles }]);
  expect(looks).toBeGreaterThanOrEqual(6);
  expect(asked).toEqual([task]);

  // A model has only this text to learn what the numbers mean, and it is there only where they can appear.
  const rules = async (from: typeof link): Promise<string[]> =>
    (await from.send({ jsonrpc: "2.0", id: 4, method: "tools/list" }))?.result.tools
      .map(({ description }: { description: string }) => description);
  const [status, wait, ...others] = await rules(link);
  for (const rule of [
    "compared with the base, across all revisions", "does not say that the change is correct", "never guess it",
  ]) for (const text of [status, wait]) expect(text).toContain(rule);
  for (const text of [...others, ...(await rules(wide))]) expect(text).not.toContain("changedFiles");
});

test("a new conversation finds the task in focus after its branch was created, and wider access still has to name it", async () => {
  const app = await open();
  app.start();
  const scope = { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH };
  for (const req of ["mine", "beside"]) await app.person(req, "task.start", scope);
  await app.idle();
  const [mine, beside] = app.tasks();
  if (mine === undefined || beside === undefined) throw new Error("expected two tasks");
  const focus = mine.id;
  const [task, other] = [`${focus}@1`, `${beside.id}@1`];
  const wide = await attach(app);
  expect(await wide.call("task__propose", { key: "propose-01", task, candidate: CANDIDATE.digest }))
    .toEqual({ outcome: "accepted", task });
  const decision = app.tasks().find(({ id }) => id === focus)?.decision;
  if (!decision) throw new Error("expected a decision");
  const { id: opened, subject } = decision;
  expect(await app.service.press({ via: "web", client: "window", req: "press-1", decision: opened, subject }))
    .toMatchObject({ ok: true });
  await app.idle();
  const before = app.tasks();
  const flows = [...app.flows];
  const done = before.find(({ id }) => id === focus);
  if (done === undefined) throw new Error("expected the task in focus");

  // The first call names nothing, because this conversation has not heard of any task.
  const sent: SubmitFrame[] = [];
  const may: Grant["may"] = ["followup", "queue", "unqueue", "stop"];
  const link = await attach(app, { id: "grant-2", may, focus }, { client: recording(app, sent) });
  const first = await link.call("task__status");
  expect(first).toMatchObject({
    next: null,
    tasks: [{
      task, phase: "applied", blocked: "already_applied", nextStep: `${CREATED} Nothing is left to do.`,
      created: { branch: done.branch, commit: COMMIT },
    }],
  });
  // It learns exactly what the name would have told it, also when the name is of another revision.
  for (const name of [task, `${focus}@2`]) expect(await link.call("task__status", { task: name })).toEqual(first);
  for (const secret of [scope.text, beside.id]) expect(JSON.stringify(first)).not.toContain(secret);
  expect(await link.call("task__status", { task: other })).toMatchObject({ code: "not_found" });
  expect(sent).toEqual([]);

  // Another focus still shows only its own task, and one whose task has left the scope shows none.
  expect(await (await attach(app, { may, focus: beside.id })).call("task__status"))
    .toMatchObject({ next: null, tasks: [{ task: other, phase: "review", created: null }] });
  expect(await (await attach(app, { may, focus, route: "other" })).call("task__status")).toMatchObject({ next: null, tasks: [] });

  // A list of the repository leaves the task out until it is named, and its pages count only what they show.
  expect(await wide.call("task__status")).toMatchObject({ next: null, tasks: [{ task: other, phase: "review" }] });
  expect(await wide.call("task__status", { task })).toEqual(first);
  const rows = Array.from({ length: 2 * PAGE_SIZE + 2 }, (_, index) =>
    ({ table: "task", row: { ...(index % 2 === 0 ? done : beside), id: `task-${100 + index}` } }));
  const many = await attach(app, {}, { tasks: scopedTasks(() => ({ rows }), GRANT) });
  const page = await many.call("task__status");
  expect(page.tasks).toHaveLength(PAGE_SIZE);
  const last = await many.call("task__status", { after: page.next });
  expect(last).toMatchObject({ next: null, tasks: [{ phase: "review" }] });
  expect([...page.tasks, ...last.tasks].map((found: { task: string }) => found.task))
    .toEqual(rows.filter((_, index) => index % 2 === 1).map(({ row }) => `${row.id}@1`));

  // To see the task allows nothing new. The host refuses the same calls as before, and nothing has changed.
  for (const [name, args, code] of [
    ["followup", { task, text: "One more" }, "already_applied"],
    ["followup", { task: `${focus}@2`, text: "One more" }, "stale_subject"],
    ["queue", { task, text: "One more" }, "nothing_running"],
    ["stop", { task }, "nothing_running"],
  ] as const) {
    expect(await link.call(`task__${name}`, { key: `${name}-${code}`, ...args })).toMatchObject({ code, outcome: "refused" });
  }
  expect(app.tasks()).toEqual(before);
  expect(app.flows).toEqual(flows);

  // A model has only this text to learn when it needs a name, so each kind of access tells its own rule and no other.
  const listed = async (from: typeof link): Promise<any[]> =>
    (await from.send({ jsonrpc: "2.0", id: 4, method: "tools/list" }))?.result.tools;
  const [focused, ...others] = await listed(link);
  expect(others.map(({ name }) => name))
    .toEqual(["task__wait", "task__followup", "task__queue", "task__unqueue", "task__stop", "task__suggest_view"]);
  expect(focused).toMatchObject({ name: "task__status", annotations: { readOnlyHint: true } });
  for (const rule of [
    "Call it with {} if you do not know the name yet", "in every phase, also after the person approved its branch",
    "next is always null, so you never need after", "not that the task is gone",
  ]) expect(focused.description).toContain(rule);
  expect(focused.description).not.toMatch(/when you name it|next page/);
  const [listing] = await listed(wide);
  expect(Object.keys(listing.inputSchema.properties)).toEqual(["task", "after"]);
  expect(listing.description).toContain("A task whose branch was created is only shown when you name it.");

  // Both take the same arguments, and a cursor means the same in both. It lists only what comes behind it.
  expect(focused.inputSchema).toEqual(listing.inputSchema);
  expect(await link.call("task__status", { after: "0" })).toEqual(first);
  expect(await link.call("task__status", { after: focus })).toEqual({ ...first, tasks: [] });
  expect(await link.call("task__status", { task, after: "0" })).toMatchObject({ code: "invalid_payload", outcome: "refused" });
});

test("counts that cannot be read or make no sense are left out, and the status stays as it is", async () => {
  const app = await open();
  app.start();
  await app.person("start", "task.start", { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await app.idle();
  const focus = app.tasks()[0]?.id ?? "";
  const task = `${focus}@1`;
  const [plain] = (await (await attach(app, { may: [], focus })).call("task__status")).tasks;
  expect(plain).toMatchObject({ task, phase: "review" });

  type Counter = NonNullable<AttachmentOptions["fileCounts"]>;
  type Case = readonly [fileCounts: Counter, faults: string[]];
  const numbers = [
    [0, 0, 0], [-1, 2, 0], [0.5, 1, 0], [Number.NaN, 1, 0], [Number.POSITIVE_INFINITY, 1, 0], [Number.MAX_SAFE_INTEGER, 1, 0],
  ].map(([added = 0, modified = 0, deleted = 0]): Case => [() => ({ added, modified, deleted }), []]);
  const cases: readonly Case[] = [
    ...numbers,
    [() => null, []],
    [() => JSON.parse('{"added":"src/private.ts","modified":1,"deleted":0}'), []],
    [() => JSON.parse('{"added":1}'), []],
    [() => { throw new Error("lost at /private/place"); }, ["attachment/evidence"]],
  ];
  for (const [fileCounts, faults] of cases) {
    const heard: string[] = [];
    const link = await attach(app, { may: [], focus }, { fileCounts, onFault: (where) => void heard.push(where) });
    for (const [name, args] of [["task__status", {}], ["task__status", { task }], ["task__wait", { task }]] as const) {
      expect(await link.call(name, args)).toEqual({ repo: "orchard", base: BASE, route: "opus", tasks: [plain], next: null });
      expect(heard.splice(0)).toEqual(faults);
    }
  }
});

test("an earlier change is told only in a focus without a current one, and only when what is known of it makes sense", async () => {
  const app = await open();
  app.start();
  await app.person("start", "task.start", { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await app.idle();
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const focus = row.id;
  /** Two later turns ended without a change, and the next one would still build on the first. */
  const failed = taskRow({
    ...row, revision: 3, updated: 3, seed: CANDIDATE.digest, candidate: null, proofs: [], problem: "worker_failed",
  });

  type Prior = NonNullable<AttachmentOptions["priorChange"]>;
  const counts = { added: 1, modified: 2, deleted: 0 };
  const changedFiles = { total: 3, ...counts };
  const good = { revision: 1, changedFiles: counts };
  const read = async (found: TaskRow, priorChange: Prior, changes: Partial<Grant> = {}, args: object = {}): Promise<any> => {
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: found }] }), GRANT);
    const link = await attach(app, { may: [], focus, ...changes }, { fileCounts: () => counts, priorChange, tasks });
    return (await link.call("task__status", args)).tasks[0];
  };

  // The host hands over more than it should, and only the numbers leave.
  const paths = ["src/private.ts"];
  const told = await read(failed, () => Object.assign({ ...good, changedFiles: { ...counts, paths } }, { paths }));
  expect(told).toMatchObject({ task: `${focus}@3`, phase: "failed", candidate: null });
  expect(told.priorChange).toEqual({ revision: 1, changedFiles });
  expect(told).not.toHaveProperty("changedFiles");

  const current = await read(taskRow({ ...row, revision: 2, updated: 2, seed: hex("9") }), () => good);
  expect(current).toMatchObject({ phase: "review", changedFiles });
  const untold = [
    current, await read(taskRow({ ...failed, seed: null }), () => good),
    await read(failed, () => good, {}, { task: `${focus}@1` }),
    await read(failed, () => good, { may: [...PERMISSIONS], focus: undefined }),
  ];
  for (const found of untold) expect(found).not.toHaveProperty("priorChange");

  const problems: readonly Prior[] = [
    () => null,
    () => { throw new Error("lost at /private/place"); },
    // The last two are not earlier than the task.
    ...[0, -1, 1.5, Number.NaN, 3, 4].map((revision): Prior => () => ({ ...good, revision })),
    ...[[0, 0], [-1, 2], [0.5, 1]].map(([added = 0, modified = 0]): Prior =>
      () => ({ revision: 1, changedFiles: { added, modified, deleted: 0 } })),
    () => JSON.parse('{"revision":"1","changedFiles":{"added":1,"modified":0,"deleted":0}}'),
    () => JSON.parse('{"revision":1,"changedFiles":{"added":"src/private.ts","modified":1,"deleted":0}}'),
    () => JSON.parse('{"revision":1}'),
  ];
  for (const problem of problems) {
    const found = await read(failed, problem);
    expect(found).toMatchObject({ task: `${focus}@3`, phase: "failed", candidate: null });
    expect(found).not.toHaveProperty("priorChange");
    // The task still has its seed, so a record that cannot be used is no proof that there is no change.
    expect(found.nextStep).not.toContain("There is no change.");
  }
});

test("references that leave out the earlier change send the person to Edit references, because no message can fix them", async () => {
  // The first turn makes a change. The host refuses the references of every later one before it asks a model.
  const { asked, enact, finish } = paced(async (launch, ...rest) => {
    if (launch.flow === "attempt" && launch.revision > 1) {
      return { t: "settled", task: launch.task, run: launch.run, outcome: "ended", code: "reference_incomplete" };
    }
    return work()(launch, ...rest);
  });
  const app = await open(enact);
  app.start();
  const isWorkingOn = (attempt: number) => (): boolean =>
    asked.length === attempt && app.tasks()[0]?.phase === "working";
  await app.person("start", "task.start", { text: "Report the impact", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await until(isWorkingOn(1));
  finish();
  await app.idle();
  const focus = app.tasks()[0]?.id ?? "";
  // The person rewrites the request in Studio and references only one of the two changed files.
  const path = "test/private.test.js";
  const text = `Private words [Source ${path}:1 · orchard@${BASE}]`;
  await app.person("edit", "task.revise", { text, route: "opus" }, { task: focus, revision: 1 });
  await until(isWorkingOn(2));

  const task = `${focus}@2`;
  const changedFiles = { added: 0, modified: 2, deleted: 0 };
  const priorChange = () => Object.assign({ revision: 1, changedFiles }, { paths: [path] });
  const may: Grant["may"] = ["followup", "revise", "queue", "unqueue", "stop"];
  const link = await attach(app, { may, focus }, { priorChange });
  const accepted = { outcome: "accepted", task };
  expect(await link.call("task__queue", { key: "queue-0001", task, text: "Private words" })).toEqual(accepted);
  finish();
  await app.idle();

  const none = "This revision has no change. The problem says why.";
  const record = "An earlier change is on record for revision 1.";
  const edit = "The earlier change touches files that the request does not reference, and no message can change that. Tell " +
    "the person to choose Edit references in Studio and review the full request. They can reference every file of the " +
    "earlier change or remove every reference. If that change added a file, only removing them all works, because no " +
    `reference can name an added file. ${SCOPE_RISK}`;
  const waiting = await link.call("task__wait", { task });
  expect(await link.call("task__status")).toEqual(waiting);
  const [stuck] = waiting.tasks;
  expect(stuck).toMatchObject({
    task, phase: "failed", blocked: "no_candidate", problem: "reference_incomplete", candidate: null, queued: { held: true },
    priorChange: { revision: 1, changedFiles: { total: 2, ...changedFiles } },
    nextStep: `${none} ${record} ${edit} ${EDIT_WAITS} ${HELD}`,
  });

  // Once the message is gone, the same advice stands alone. No permission turns it into another attempt.
  expect(await link.call("task__unqueue", { key: "unqueue-01", task, ticket: stuck.queued.id })).toEqual(accepted);
  const heard: unknown[] = [waiting];
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const read = async (changes: Partial<Grant>, state: Partial<Task> = {}): Promise<string> => {
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: taskRow({ ...row, ...state }) }] }), GRANT);
    const answer = await (await attach(app, changes, { priorChange, tasks })).call("task__status", { task });
    heard.push(answer);
    return answer.tasks[0].nextStep;
  };
  const callers: ReadonlyArray<Grant["may"]> = [[], ["followup"], ["revise"], may, [...PERMISSIONS]];
  for (const allowed of callers) {
    expect(await read({ may: allowed, focus })).toBe(`${none} ${record} ${edit}`);
    // Wider access has no record of the earlier change and needs the same edit.
    expect(await read({ may: allowed })).toBe(`${none} ${edit}`);
  }
  expect(edit).not.toMatch(/task__|follow-up|can build on it/);

  // Every other failure keeps its advice, and work that nobody can prove still gets none.
  expect(await read({ may, focus }, { problem: "worker_failed" }))
    .toBe(`${none} ${record} A new follow-up can build on it. Call task__followup to say what to correct.`);
  const runs: Task["runs"] = [{
    id: "run-1", flow: "attempt", revision: 2, candidate: null, ref: null, status: "unknown", withdrawn: false, at: NOW,
  }];
  expect(await read({ may, focus }, { runs })).toBe(
    "Studio cannot prove how the work ended. Do not repeat it. The person has to look at it in Studio. This revision has no " +
    `confirmed result. ${record}`,
  );

  // Nothing ran again by itself, and neither a path nor any words of the person left.
  expect(app.flows).toEqual(["attempt", "check", "attempt"]);
  for (const secret of [path, "Private words"]) expect(JSON.stringify(heard)).not.toContain(secret);
});

test("a reference that does not hold sends the person to the full request and names no button", async () => {
  const refused: WorkspaceEnact = async ({ run, task }) =>
    ({ t: "settled", task, run, outcome: "ended", code: "bad_reference" });
  const app = await open(refused);
  app.start();
  const may: Grant["may"] = ["start", "followup", "revise", "queue", "unqueue"];
  const link = await attach(app, { may });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Private words [Source src/private.ts" });
  await app.idle();
  const [row] = app.tasks();
  if (row === undefined) throw new Error("expected a task");
  const focus = row.id;

  // The host takes no message that joins a damaged reference, so the advice must not ask for one.
  expect(await link.call("task__followup", { key: "follow-0001", task, text: "Drop that reference" }))
    .toMatchObject({ code: "invalid_payload", outcome: "refused" });
  expect(app.tasks()).toEqual([row]);

  const priorChange = () => ({ revision: 1, changedFiles: { added: 0, modified: 2, deleted: 0 } });
  const heard: unknown[] = [];
  const read = async (changes: Partial<Grant>, state: Partial<Task>): Promise<string> => {
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row: taskRow({ ...row, ...state }) }] }), GRANT);
    const answer = await (await attach(app, changes, { priorChange, tasks })).call("task__status");
    heard.push(answer);
    return answer.tasks[0].nextStep;
  };
  const again = "remove it or insert it again from the source reader";
  const cases: ReadonlyArray<readonly [problem: string, fault: string, fix: string]> = [
    ["bad_reference", "cannot be read", again],
    ["reference_denied", "names a path that the settings do not allow", "remove it or reference an allowed file"],
    ["reference_line", "names a line that its file does not have", again],
    ["reference_missing", "names a file that the starting commit does not have", "remove it or reference a file from that commit"],
    ["reference_moved", "names another commit than the one this task starts from", again],
    ["reference_repository", "names another repository", "remove it or reference a file from this repository"],
  ];
  const none = "There is no change. The problem says why.";
  const callers: ReadonlyArray<Grant["may"]> = [[], ["followup"], ["revise"], may, [...PERMISSIONS]];
  for (const [problem, fault, fix] of cases) {
    const edit = `A source reference in the request ${fault}, and no message can change that. Tell the person to correct ` +
      `the full request in Studio. They can ${fix}. ${SCOPE_RISK}`;
    for (const allowed of callers) expect(await read({ may: allowed }, { problem })).toBe(`${none} ${edit}`);
    // A held message still comes first, and an earlier change stays on record without advice to build on it.
    expect(await read({ may }, { problem, queued: { id: "ticket-1", text: "Private words", held: true } }))
      .toBe(`${none} ${edit} ${EDIT_WAITS} ${HELD}`);
    expect(await read({ may, focus }, { problem, revision: 2, seed: CANDIDATE.digest })).toBe(
      `This revision has no change. The problem says why. An earlier change is on record for revision 1. ${edit}`,
    );
    expect(edit).not.toMatch(/Edit re|task__|follow-up|can build on it/);
  }

  // A failure that a message can correct keeps its advice.
  expect(await read({ may }, { problem: "no_change" })).toBe(`${none} Call task__followup to say what to correct.`);
  expect(app.flows).toEqual(["attempt"]);
  for (const secret of ["src/private.ts", "Private words"]) expect(JSON.stringify(heard)).not.toContain(secret);
});

test("the default check of a real host is reported as a scan and not as a test run", async () => {
  const { base, project, root } = makeProject();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const studio = await openStudio({
    home: join(root, "home"), settings: makeSettings(project, { reviewer: null }),
    assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
    connect: ({ route }) => scripted(route, build),
  });
  cleanups.push(() => studio.close());
  await studio.idle();
  const link = await attach(studio.workspace, { base, route: "builder" });
  const finish = async (req: string, text: string): Promise<any[]> => {
    const payload = { text, repo: "orchard", base, route: "builder", branch: AUTO_BRANCH };
    expect(await studio.workspace.service.submit({ via: "web", client: "window", req, tag: "task.start", payload }))
      .toMatchObject({ ok: true });
    await studio.idle();
    return (await link.call("task__status")).tasks;
  };

  // The change adds a test that nothing here runs, so its one passed check must not sound like a test run.
  const [passed, ...others] = await finish("start-1", "append src/slug.test.ts export const tested = true");
  expect(others).toEqual([]);
  expect(passed).toMatchObject({
    phase: "review", blocked: null, checks: { required: 1, passed: 1, definitionsChanged: 0 },
    reviews: { passed: 0, independent: 0 },
    nextStep: `The change is ready and nothing is running. ${SCAN_ONLY} To ask the person for its branch, call task__propose with this candidate.`,
  });
  expect((await link.call("task__wait", { task: passed.task })).tasks).toEqual([passed]);

  const tasks = await finish("start-2", `append src/slug.ts ${"<".repeat(7)} ours`);
  expect(tasks).toHaveLength(2);
  expect(tasks.find(({ task }) => task !== passed.task)).toMatchObject({
    phase: "review", blocked: "proof_failed", checks: { required: 1, passed: 0 },
    nextStep: `${FAILED} Call task__revise to try again.`,
  });
});

test("a scan stays a scan while the person decides, after a failed branch and once the branch exists", async () => {
  let isTaken = true;
  const usual = work();
  const app = await open(async (launch, ...rest) => {
    if (launch.flow !== "apply" || !isTaken) return usual(launch, ...rest);
    return { t: "settled", task: launch.task, run: launch.run, outcome: "ended", code: "branch_exists" };
  }, [SCAN]);
  app.start();
  const link = await attach(app, { may: ["start", "propose"] });
  const { task } = await link.call("task__start", { key: "start-0001", text: "Add regression tests" });
  const candidate = CANDIDATE.digest;
  const read = async () => {
    await app.idle();
    return (await link.call("task__status", { task })).tasks[0];
  };
  const approve = async (name: string): Promise<void> => {
    expect(await link.call("task__propose", { key: `propose-${name}`, task, candidate })).toEqual({ outcome: "accepted", task });
    expect(await read()).toMatchObject({
      phase: "deciding",
      nextStep: `The person decides about the branch in Studio. You cannot. ${SCAN_ONLY} Call task__wait only if you need the decision.`,
    });
    const decision = app.tasks()[0]?.decision;
    if (!decision) throw new Error("expected a decision");
    const { id, subject } = decision;
    expect(await app.service.press({ via: "web", client: "window", req: `press-${name}`, decision: id, subject }))
      .toMatchObject({ ok: true });
  };

  // Only the sentence is new. Every field and count stays as it was.
  expect(await read()).toEqual({
    task, phase: "review", blocked: null, problem: null, candidate,
    nextStep: `The change is ready and nothing is running. ${SCAN_ONLY} To ask the person for its branch, call task__propose with this candidate.`,
    checks: { required: 1, passed: 1, definitionsChanged: 0 }, reviews: { passed: 0, independent: 0 },
    failures: 0, created: null,
  });
  await approve("first");
  expect(await read()).toMatchObject({
    phase: "review", problem: "branch_exists", created: null,
    nextStep: `The last step did not finish and the problem says why. The change is kept. The person can look at it in Studio. ${SCAN_ONLY}`,
  });
  isTaken = false;
  await approve("second");
  expect(await read()).toMatchObject({
    phase: "applied", created: { commit: COMMIT }, checks: { required: 1, passed: 1 },
    nextStep: `${CREATED} ${SCAN_ONLY}`,
  });
});

test("only a passed built-in scan without any other check is called one", async () => {
  const app = await open();
  app.start();
  const link = await attach(app);
  await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  await app.idle();
  const [task] = app.tasks();
  if (task === undefined) throw new Error("expected a task");

  type Judged = readonly [requirement: Requirement, verdict: Proof["verdict"]];
  /** Reads one task with this plan and evidence. An impossible task is dropped before it is read and fails the test. */
  const read = async (judged: readonly Judged[], changes: Partial<Task> = {}) => {
    const row = taskRow({
      ...task,
      plan: { ...task.plan, requirements: judged.map(([requirement]) => requirement) },
      proofs: judged.map(([{ id, kind }, verdict]): Proof => ({
        id, kind, independent: false, verdict, log: verdict === null ? null : hex("e"), failures: verdict === "failed" ? 1 : 0,
      })),
      ...changes,
    });
    const tasks = scopedTasks(() => ({ rows: [{ table: "task", row }] }), GRANT);
    return (await (await attach(app, {}, { tasks })).call("task__status", { task: `${task.id}@1` })).tasks[0];
  };
  const running = (flow: "apply" | "review", ref: string, status: "requested" | "unknown"): Partial<Task> => ({
    runs: [{ id: "run-1", flow, revision: 1, candidate: CANDIDATE.digest, ref, status, withdrawn: false, at: NOW }],
  });
  const review: Requirement = {
    kind: "review", id: "model-review", spec: hex("f"), route: { id: "other", provider: "anthropic" },
  };
  const ready = `The change is ready and nothing is running. ${SCAN_ONLY} To ask the person for its branch, call task__propose with this candidate.`;

  // The digest names the rule that ran, so another id changes nothing and is not repeated.
  expect((await read([[check("renamed", MERGE_MARKERS.spec), "passed"]])).nextStep).toBe(ready);
  // A review is no check. It keeps its own count and does not turn the scan into a test run.
  expect(await read([[SCAN, "passed"], [review, "passed"]])).toMatchObject({
    nextStep: ready, checks: { required: 1, passed: 1 }, reviews: { passed: 1, independent: 0 },
  });
  // It is said while the branch is created as well, and another check that passed in full needs no such words.
  const creating = running("apply", "decision-1", "requested");
  expect((await read([[SCAN, "passed"]], creating)).nextStep).toBe(`Studio is creating the branch. ${SCAN_ONLY} Call task__wait.`);
  expect((await read([[check("unit"), "passed"]], creating)).nextStep).toBe("Studio is creating the branch. Call task__wait.");

  const others: ReadonlyArray<readonly [phase: Phase, judged: readonly Judged[], changes?: Partial<Task>]> = [
    // No check at all, and requirements that only look like the scan
    ["review", []],
    ["review", [[review, "passed"]]],
    ["review", [[check("unit"), "passed"]]],
    ["review", [[check("merge-markers"), "passed"]]],
    ["review", [[{ ...review, id: "merge-markers", spec: MERGE_MARKERS.spec }, "passed"]]],
    // The scan next to another check
    ["review", [[SCAN, "passed"], [check("unit"), "passed"]]],
    ["review", [[check("unit"), "consistent"], [SCAN, "passed"]]],
    // A failed or missing result
    ["review", [[SCAN, "failed"]]],
    ["review", [[SCAN, null]]],
    ["review", [[SCAN, "passed"], [review, "failed"]]],
    ["review", [[SCAN, "passed"], [review, null]]],
    // Work that has not ended well
    ["checking", [[SCAN, "passed"], [review, null]], running("review", "model-review", "requested")],
    ["stopped", [[SCAN, "passed"]], { stopRequested: true }],
    ["unknown", [[SCAN, "passed"]], running("apply", "decision-1", "unknown")],
  ];
  for (const [phase, judged, changes] of others) {
    const found = await read(judged, changes);
    expect(found.phase).toBe(phase);
    expect(found.nextStep).not.toMatch(/merge marker|project tests/i);
  }
});

/** What a voice session may do. */
const TALK: Grant["may"] = ["start", "followup", "queue", "unqueue", "stop"];

/** Said once in every tool description in a conversation. Only how to repeat an action comes after it. */
const SPOKEN_ADVICE = "Answer in one or two short plain sentences without Markdown. Wait only if explicitly asked. " +
  "Leave out task names, ids, keys, tickets and digests unless asked, but never a failure or warning.";
/** What a conversation is told about waiting while work goes on. */
const WAIT_IF_ASKED = "Call task__wait only if the person explicitly asked you to wait and still wants it. " +
  "Otherwise answer now.";
/** What it is told instead while the person decides. */
const DECIDE_NOW = "Tell the person to decide in Studio and give the turn back now, even if they asked you to wait " +
  "before. Wait for the decision only if they ask for that afterwards.";

/** A host whose only task has ended with this verdict of its check. */
const worked = async (verdict: Verdict): Promise<App> => {
  const app = await open(work(() => verdict));
  app.start();
  await app.person("start", "task.start", {
    text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH,
  });
  await app.idle();
  return app;
};

/** The only task as a usual harness and as a conversation see it. `change` shows it in another state. */
const bothTold = async (app: App, change: Partial<TaskRow> = {}) => {
  const tasks = (): TaskRow[] => app.tasks().map((row) => ({ ...row, ...change }));
  const args = { task: `${app.tasks()[0]?.id}@1` };
  const [usual, live] = await Promise.all([false, true].map(async (isConversation) => {
    const link = await attach(app, { may: TALK }, { isConversation, tasks, waitMs: 20 });
    const { tasks: [found] } = await link.call("task__status", args);
    // A wait that ends gives the same advice as a status.
    expect((await link.call("task__wait", args)).tasks).toEqual([found]);
    return found;
  }));
  return { usual, live };
};

test("only the host makes a connection a conversation, which changes advice and never what is allowed", async () => {
  const app = await open();
  /** Everything that a client reads before its first call. */
  const told = async (name: string, changes: Partial<Grant> = {}, options: Partial<AttachmentOptions> = {}) => {
    const link = connect(app, { may: TALK, ...changes }, options);
    const clientInfo = { name, version: "1" };
    const greeting = await link.send({ ...INITIALIZE, params: { ...INITIALIZE.params, clientInfo } });
    await link.send(INITIALIZED);
    const list = await link.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const instructions: string = greeting?.result.instructions;
    const tools: Array<{ name: string; description: string }> = list?.result.tools;
    return { instructions, tools };
  };
  type Told = Awaited<ReturnType<typeof told>>;
  const described = ({ tools }: Told, tool: string): string => tools.find(({ name }) => name === tool)?.description ?? "";

  // No name that a client or a grant carries turns it on.
  const usual = await told("test");
  const posing: Array<Parameters<typeof told>> = [
    ["ChatGPT"], ["ChatGPT", { id: "voice-1", caller: "chatgpt" }], ["ChatGPT", {}, { isConversation: false }],
  ];
  for (const args of posing) expect(await told(...args)).toEqual(usual);

  const talk = await told("test", {}, { isConversation: true });
  for (const words of [
    "Outcome accepted means that the request is recorded, not that the work is done. Call task__wait to follow it.",
    "The nextStep of a task says what can happen now. Follow it.",
  ]) {
    expect(usual.instructions).toContain(words);
    expect(talk.instructions).not.toContain(words);
  }
  for (const words of [
    "Outcome accepted means that the request is recorded, not that the work runs or is done. Say briefly what was " +
      "recorded and give the turn back, unless the person explicitly asked you to wait.",
    "For a question about progress or a result, call task__status once and answer now with what is known.",
    "Call task__wait only when the person explicitly asks you to wait, also in words like tell me when it is done. " +
      "Starting, queueing, correcting or stopping work is no such request, and neither is a question about progress " +
      "or a result.",
    "When the person has to decide about a branch, tell them to do it in Studio and give the turn back, also after " +
      "a wait. Wait for the decision only if they ask for that afterwards.",
    "Nothing tells you when work ends, so never promise to report back on your own.",
    "It offers choices and is no permission",
    "Never change something with another tool instead unless they explicitly agree to exactly that.",
    SPOKEN_ADVICE,
  ]) {
    expect(talk.instructions).toContain(words);
    expect(usual.instructions).not.toContain(words);
  }

  // The same tools with the same arguments. Each says once how to speak, and only three differ apart from that.
  const plain = ({ tools }: Told): object[] => tools.map(({ description: _description, ...tool }) => tool);
  expect(plain(talk)).toEqual(plain(usual));
  const reads = ["task__status", "task__wait", "task__text"];
  const replay = " Choose a new key for each new action. After a lost reply or an unknown outcome, " +
    "send the same arguments, also the old task name, with the same key. A recorded call then gives its first answer " +
    "and never runs twice. A used key with other arguments is refused. Keys last until access ends, also after a " +
    "reconnect. Under new access, read the status before you repeat anything.";
  for (const { description, name } of talk.tools) {
    // An action still ends with how to repeat it, word for word as usual.
    const ending = reads.includes(name) ? "" : replay;
    const parts = description.split(` ${SPOKEN_ADVICE}`);
    expect(parts).toHaveLength(2);
    expect(parts[1]).toBe(ending);
    expect(described(usual, name)).toEndWith(ending);
  }
  for (const { description } of usual.tools) expect(description).not.toContain(SPOKEN_ADVICE);
  const changed = talk.tools.filter(({ description, name }) =>
    description.replace(` ${SPOKEN_ADVICE}`, "") !== described(usual, name));
  expect(changed.map(({ name }) => name).sort()).toEqual(["task__queue", "task__status", "task__wait"]);
  expect(described(usual, "task__wait")).toContain("returns its status. Call it again while nextStep says so. Use it and " +
    "never poll task__status. If a queued message starts in the meantime, the wait goes on with it");
  expect(described(talk, "task__wait")).not.toContain("Call it again while nextStep says so.");
  const voiceOnly: Array<[tool: string, words: string]> = [
    [
      "task__wait",
      "Call it only when the person explicitly asks you to wait, also in words like tell me when it is done. " +
        "Never call it just because work was started, queued or corrected, or for a question about progress or a result.",
    ],
    ["task__wait", "Once the person has to decide in Studio, tell them and give the turn back instead."],
    [
      "task__status",
      "For a question about progress or a result, call it once and answer now with what is known, without leaving out " +
        "a failure, a missing result or what report says. Never repeat it to follow the work.",
    ],
    [
      "task__queue",
      "Never send the message with task__followup instead, which can replace running work, unless they explicitly " +
        "agree to exactly that.",
    ],
  ];
  for (const [tool, words] of voiceOnly) {
    expect(described(talk, tool)).toContain(words);
    expect(described(usual, tool)).not.toContain(words);
  }
});

test("while work goes on, a conversation hears the same news and is told to wait only on request", async () => {
  const app = await worked("passed");
  const states: Array<[state: Partial<TaskRow>, opening: string, advice?: string, spoken?: string]> = [
    [{ phase: "starting" }, "The model is working."],
    [{ phase: "working" }, "The model is working."],
    [{ phase: "checking" }, "The change is being checked."],
    [{ phase: "applying" }, "Studio is creating the branch."],
    [{ phase: "stopping" }, "The work is stopping."],
    [{ phase: "review", blocked: "busy" }, "The change is finished, and older work that it replaced is still ending."],
    [
      { phase: "deciding" }, "The person decides about the branch in Studio. You cannot.",
      "Call task__wait only if you need the decision.", DECIDE_NOW,
    ],
  ];
  for (const [state, opening, advice = "Call task__wait.", spoken = WAIT_IF_ASKED] of states) {
    const { live, usual } = await bothTold(app, state);
    expect(usual.nextStep).toStartWith(opening);
    expect(usual.nextStep).toContain(` ${advice}`);
    for (const words of [ON_REQUEST, WAIT_IF_ASKED, DECIDE_NOW]) expect(usual.nextStep).not.toContain(words);
    expect(live).toEqual({ ...usual, nextStep: usual.nextStep.replace(advice, spoken) });
    // A wait would hold up the person who decides, so there a conversation does not hear of it at all.
    expect(live.nextStep.includes("task__wait")).toBe(state.phase !== "deciding");
  }
});

test("while a change is checked, only a conversation hears that the scan for merge markers was the only check", async () => {
  const app = await worked("passed");
  const [row] = app.tasks();
  const [proof] = row?.proofs ?? [];
  if (row === undefined || proof === undefined) throw new Error("the work has no proof");
  const passed = (id: string) => ({ ...proof, id, verdict: "passed" as const });
  const cases: Array<[requirements: Requirement[], proofs: TaskRow["proofs"], isTold: boolean]> = [
    [[SCAN], [passed(SCAN.id)], true],
    // The approved rule decides, and an id is only a label.
    [[check("renamed", MERGE_MARKERS.spec)], [passed("renamed")], true],
    [[check(SCAN.id)], [passed(SCAN.id)], false],
    // Another check is still open.
    [[SCAN, check("tests")], [passed(SCAN.id)], false],
    // The scan itself has not passed.
    [[SCAN], [], false],
    [[SCAN], [{ ...passed(SCAN.id), verdict: "failed" }], false],
  ];
  for (const [requirements, proofs, isTold] of cases) {
    const { live, usual } = await bothTold(app, { phase: "checking", plan: { ...row.plan, requirements }, proofs });
    expect(usual.nextStep).toContain(" Call task__wait.");
    expect(usual.nextStep).not.toContain(SCAN_ONLY);
    const advice = isTold ? `${SCAN_ONLY} ${WAIT_IF_ASKED}` : WAIT_IF_ASKED;
    expect(live).toEqual({ ...usual, nextStep: usual.nextStep.replace("Call task__wait.", advice) });
  }
});

test("a conversation never loses a failure, and once the work has ended it hears the same as every harness", async () => {
  const app = await worked("failed");
  const ended = await bothTold(app);
  expect(ended.usual.phase).toBe("review");
  expect(ended.usual.nextStep).toContain(FAILED);
  expect(ended.live).toEqual(ended.usual);

  // The failure is already known while another check still runs, and it stands before the advice.
  const { live, usual } = await bothTold(app, { phase: "checking" });
  expect(usual.nextStep).not.toContain("The change is being checked. Call task__wait.");
  expect(live).toEqual({ ...usual, nextStep: usual.nextStep.replace("Call task__wait.", WAIT_IF_ASKED) });
});

test("a wait that the person wants goes on through a queued message, and other calls are still answered", async () => {
  const { answer, asked, finish, id, order, say, task } = await converse(() => ({ isConversation: true }));
  say(toolCall(3, "task__wait", { task }), toolCall(4, "task__queue", { key: "queue-0001", task, text: "Add a test" }));
  expect(await answer(4)).toEqual({ outcome: "accepted", task });
  say(toolCall(5, "task__status", { task }));
  const { tasks: [working] } = await answer(5);
  expect(working).toMatchObject({ task, queued: { held: false } });
  expect(working.nextStep).toStartWith(`The model is working. ${WAIT_IF_ASKED}`);
  // The ticket is still offered only for a replacement that the person asks for.
  expect(working.nextStep).toContain(REPLACE);

  finish();
  await until(() => asked.length === 2);
  expect(order()).not.toContain(3);
  finish();
  expect(await answer(3)).toMatchObject({ tasks: [{ task: `${id}@2`, phase: "review" }] });
});

test("nothing runs before the handshake, from a notification or from malformed input", async () => {
  const app = await open();
  const link = connect(app);
  const start = toolCall(2, "task__start", { key: "start-0001", text: "Too early" });
  expect(await link.code(start)).toBe(-32000);
  expect(await link.send(INITIALIZED)).toBeNull();
  expect(await link.code(start)).toBe(-32000);
  expect(await link.send(PING)).toMatchObject({ id: "ping", result: {} });
  expect(await link.code({ ...INITIALIZE, params: {} })).toBe(-32602);
  expect(await link.send(INITIALIZE)).toMatchObject({ id: 1, result: { capabilities: { tools: {} } } });
  expect(await link.code(start)).toBe(-32000);
  expect(await link.send(INITIALIZED)).toBeNull();

  const { id: _id, ...notification } = start;
  expect(await link.send(notification)).toBeNull();
  expect(await link.code([start])).toBe(-32600);
  expect(await link.code({ ...start, id: null })).toBe(-32600);
  expect(await link.code({ ...start, jsonrpc: "1.0" })).toBe(-32600);
  expect(await link.code(INITIALIZE)).toBe(-32600);
  expect(await link.code({ ...start, method: "task/start" })).toBe(-32601);
  expect(await link.code("{")).toBe(-32700);
  expect(await link.code(new Uint8Array([0x22, 0xff, 0x22]))).toBe(-32700);

  const key = "start-0001";
  const broken: unknown[] = [
    null, [], {}, { text: "No key" }, { key: "short", text: "x" }, { key, text: 7 }, { key, text: " " },
    { key, text: "x", route: "other" }, { key, text: "x", repo: "orchard" }, { key, text: "x".repeat(16_385) },
  ];
  for (const args of broken) {
    const reply = await link.send(toolCall(3, "task__start", args));
    expect(reply?.result).toMatchObject({ isError: true, structuredContent: { code: "invalid_payload" } });
  }
  expect(app.tasks()).toEqual([]);

  // The limit counts the whole message, and the first message above it is the last one.
  expect(await link.send(JSON.stringify(PING).padEnd(MAX_MESSAGE_BYTES))).toMatchObject({ id: "ping" });
  expect(await link.code(JSON.stringify(PING).padEnd(MAX_MESSAGE_BYTES + 1))).toBe(-32600);
  expect(link.attachment.ended()).toBe("too_large");
  expect(await link.send(PING)).toBeNull();
});

test("only the approved tools exist", async () => {
  const app = await open();
  const listed = async (link: Awaited<ReturnType<typeof attach>>): Promise<any[]> =>
    (await link.send({ jsonrpc: "2.0", id: 4, method: "tools/list" }))?.result.tools;

  const reader = await attach(app, { may: [] });
  const reading = await listed(reader);
  expect(reading).toMatchObject([
    { name: "task__status", annotations: { readOnlyHint: true } },
    { name: "task__wait", annotations: { readOnlyHint: true }, inputSchema: { required: ["task"] } },
  ]);
  // Both return counts, and a count does not say what a check did.
  for (const { description } of reading) {
    expect(description).toContain("The numbers in checks do not by themselves prove that project tests ran.");
  }
  for (const name of [
    "task__text", "task__start", "task__revise", "task__followup", "task__queue", "task__unqueue", "task__stop",
    "task__recheck", "task__propose", "task__suggest_view",
  ]) {
    expect(await reader.code(toolCall(5, name, { key: "start-0001", text: "Not allowed" }))).toBe(-32602);
  }
  expect(app.tasks()).toEqual([]);

  // A follow-up is never implied, not even by `revise` or by all the older permissions together.
  const earlier = await attach(app);
  expect((await listed(earlier)).map(({ name }) => name)).toEqual([
    "task__status", "task__wait", "task__text", "task__start", "task__revise", "task__stop", "task__recheck", "task__propose",
  ]);
  const follow = { key: "follow-0001", task: "elsewhere@1", text: "Not allowed" };
  expect(await earlier.code(toolCall(5, "task__followup", follow))).toBe(-32602);

  // It implies nothing either.
  const follower = await attach(app, { may: ["followup"] });
  const [status, wait, followup, ...rest] = await listed(follower);
  expect([status.name, wait.name, rest]).toEqual(["task__status", "task__wait", []]);
  expect(followup).toMatchObject({
    name: "task__followup", inputSchema: { required: ["key", "task", "text"], additionalProperties: false },
  });
  // A model has only this text to learn what a follow-up does to running work and how to repeat a lost call.
  for (const rule of [
    "Continues the same task", "Send only the new message", "this replaces that work", "unfinished edits are lost",
    "also the old task name, with the same key", "never runs twice", "A used key with other arguments is refused",
  ]) expect(followup.description).toContain(rule);
  expect(await follower.code(toolCall(5, "task__revise", follow))).toBe(-32602);

  // The two tools of the queue are permissions of their own. Nothing includes them, and neither brings the other.
  const discard = { key: "unqueue-01", task: "elsewhere@1", ticket: "ticket-1" };
  const queueing = await attach(app, { may: ["queue"] });
  const discarding = await attach(app, { may: ["unqueue"] });
  for (const [name, args, holder, others] of [
    ["queue", follow, queueing, [reader, earlier, follower, discarding]],
    ["unqueue", discard, discarding, [reader, earlier, follower, queueing]],
  ] as const) {
    const [, , tool, ...more] = await listed(holder);
    expect(more).toEqual([]);
    expect(tool).toMatchObject({
      name: `task__${name}`, inputSchema: { required: Object.keys(args), additionalProperties: false },
    });
    expect(tool.description).toContain("also the old task name, with the same key");
    expect(await holder.call(tool.name, args)).toMatchObject({ code: "not_found", operation: name, outcome: "refused" });
    for (const link of others) expect(await link.code(toolCall(5, tool.name, args))).toBe(-32602);
  }
  // A model has to choose between the two kinds of message and must not repeat one that is held.
  expect(followup.description).toContain("use task__queue instead if you have it");
  const [, , { description: queueRules }] = await listed(queueing);
  for (const rule of [
    "when the person says after that", "To correct the running work now, use task__followup instead",
    "Nothing that runs now is changed", "held and never starts by itself", "queue_pending", "nothing_running",
    "starts automatically only if this work finishes with a change, every required check and review fully passes",
  ]) expect(queueRules).toContain(rule);

  const starter = await attach(app, { may: ["start"] });
  const tools = await listed(starter);
  expect(tools.map(({ name }) => name)).toEqual(["task__status", "task__wait", "task__start"]);
  expect(tools[2]).toMatchObject({ inputSchema: { required: ["key", "text"], additionalProperties: false } });
  expect(tools[2].description).toContain("same key");
  expect(await starter.call("task__start", { key: "start-0001", text: "Allowed" })).toMatchObject({ outcome: "accepted" });

  for (const changes of [
    { base: "main" }, { id: "" }, { caller: "two words" }, { expiresAt: Number.NaN }, { focus: "" }, { focus: "two words" },
  ]) {
    expect(() => connect(app, changes)).toThrow("invalid_input");
  }
});

test("a view can be suggested only in a focus, which no permission and no setting stands for", async () => {
  const app = await open();
  const listed = async (link: Awaited<ReturnType<typeof attach>>): Promise<any[]> =>
    (await link.send({ jsonrpc: "2.0", id: 4, method: "tools/list" }))?.result.tools;
  const suggestion = { key: "suggest-01", task: "elsewhere@1", blocks: "proofs,changes" };

  const everything = await attach(app, { may: [...PERMISSIONS] });
  expect((await listed(everything)).map(({ name }) => name))
    .toEqual(["status", "wait", ...PERMISSIONS].map((name) => `task__${name}`));
  expect(await everything.code(toolCall(5, "task__suggest_view", suggestion))).toBe(-32602);

  // Asked for by its name, it is refused by the grant and by the settings of an agent.
  const may = JSON.parse('["suggest_view"]');
  for (const focus of [undefined, "task-1"]) expect(() => connect(app, { may, focus })).toThrow("invalid_input");
  const { project, root } = makeProject();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const agent = { id: "voice", name: "Voice", repository: "orchard", model: "builder" };
  expect(makeSettings(project, { agents: [{ ...agent, may: [...PERMISSIONS] }] }).agents).toHaveLength(1);
  expect(() => makeSettings(project, { agents: [{ ...agent, may }] })).toThrow("settings.agents[0].may[0] must be one of");
  expect(() => makeSettings(project, { agents: [{ ...agent, may: ["start"], focus: "task-1" }] }))
    .toThrow("settings.agents[0].focus is not a known setting");

  // A focus brings this one tool and nothing else.
  const focused = await attach(app, { may: [], focus: "task-1" });
  const [status, wait, suggest, ...rest] = await listed(focused);
  expect([status.name, wait.name, rest]).toEqual(["task__status", "task__wait", []]);
  expect(suggest).toMatchObject({
    name: "task__suggest_view", annotations: { readOnlyHint: false },
    inputSchema: { required: ["key", "task", "blocks"], additionalProperties: false },
  });
  // A model has only this text to keep a wish about the screen away from the work.
  for (const rule of [
    "It never touches the work", "do not send such a wish with task__followup", "the person sees proofs as Checks",
    "changes,proofs,evidence,runs,request", "You cannot read a view that the person saved", "choose Use view or Dismiss",
    "Nothing on the screen has moved", "do not repeat the call before the person has made it", "with the same key",
    "That does not confirm that it was applied", "never stop work for it", ...FIND_SUGGESTION,
  ]) expect(suggest.description).toContain(rule);
  expect(suggest.description).not.toMatch(CHOICE_TWICE);
  expect(await focused.call("task__suggest_view", suggestion))
    .toMatchObject({ code: "not_found", operation: "suggest_view", outcome: "refused" });
});

test("a suggestion sends only its blocks, about the task in focus exactly as the harness saw it", async () => {
  const app = await open();
  const scope = { text: "Private words", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH };
  await app.person("inside", "task.start", scope);
  const id = app.tasks()[0]?.id ?? "";
  // It shares the repository, base and route, so only the focus keeps it out of reach.
  await app.person("beside", "task.start", scope);
  const beside = app.tasks().find((task) => task.id !== id)?.id ?? "";
  const before = app.tasks();

  const accept = ({ req }: SubmitFrame): Reply => ({ t: "accepted", req, run: id, seq: 1 });
  let respond = accept;
  const sent: SubmitFrame[] = [];
  const faults: string[] = [];
  const link = await attach(app, { may: [], focus: id }, {
    client: {
      submit: async (frame) => {
        sent.push(frame);
        return respond(frame);
      },
    },
    onFault: (where) => faults.push(where),
  });
  const task = `${id}@1`;
  const suggest = (args: object) => link.call("task__suggest_view", args);
  const change = { key: "suggest-01", task, blocks: "proofs,changes" };
  expect(await link.call("task__status")).toMatchObject({ next: null, tasks: [{ task }] });
  expect(await link.call("task__status", { task: `${beside}@1` })).toMatchObject({ code: "not_found" });

  const all = "activity,evidence,changes,proofs,runs,branch,request";
  const { blocks: _blocks, ...incomplete } = change;
  const broken: ReadonlyArray<readonly [args: object, code: string]> = [
    ...[
      "", " ", ",", "proofs,", ",proofs", "proofs,,changes", "proofs, changes", "proofs changes", "proofs;changes", "proofs\n",
      "Proofs", "checks", "text", "length", "constructor", "proofs,proofs", `${all},request`, "<b>proofs</b>",
    ].map((blocks) => [{ ...change, blocks }, "invalid_payload"] as const),
    [{ ...change, blocks: ["proofs"] }, "invalid_payload"],
    [incomplete, "invalid_payload"],
    [{ ...change, version: "1" }, "invalid_payload"],
    [{ ...change, text: "Put checks first" }, "invalid_payload"],
    [{ ...change, key: "short" }, "invalid_payload"],
    [{ ...change, task: id }, "not_found"],
    [{ ...change, task: `${beside}@1` }, "not_found"],
    [{ ...change, task: "elsewhere@1" }, "not_found"],
  ];
  for (const [args, code] of broken) {
    expect([args, await suggest(args)]).toMatchObject([args, { code, operation: "suggest_view", outcome: "refused" }]);
  }
  expect(sent).toEqual([]);

  // The answer keeps the name of the task, and a repeat is the same request, so the host can give its first answer.
  for (const args of [change, change, { ...change, key: "suggest-02", blocks: all }]) {
    expect(await suggest(args)).toEqual({ outcome: "accepted", task });
  }
  const frame = (blocks: string): Omit<SubmitFrame, "req"> =>
    ({ t: "submit", tag: "task.suggest", payload: { blocks }, expect: { task: id, revision: 1 } });
  expect(sent.map(({ req, ...rest }) => rest)).toEqual([frame(change.blocks), frame(change.blocks), frame(all)]);
  const [first = "", repeated, other] = sent.map(({ req }) => req);
  expect(first).toMatch(/^mcp-[0-9a-f]{64}$/);
  expect(repeated).toBe(first);
  expect(other).not.toBe(first);

  // The words for `busy` must not send a model to stop the work. Everything else is said as the host says it.
  const detail = "What the host says.";
  for (const [code, outcome] of [
    ["busy", "refused"], ["stale_subject", "refused"], ["identity_conflict", "refused"], ["forbidden", "refused"],
    ["unavailable", "unknown"], ["reply_expired", "accepted"],
  ] as const) {
    respond = ({ req }) => ({ t: "refused", req, code, detail });
    const answer = await suggest(change);
    expect(answer).toMatchObject({ code, operation: "suggest_view", outcome });
    expect(Object.keys(answer).sort()).toEqual(["code", "detail", "operation", "outcome"]);
    if (code === "busy") {
      // The host's words speak of work, so others stand in for them from start to end.
      expect(answer.detail).toStartWith("An earlier suggestion still waits. ");
      expect(answer.detail).toEndWith("Do not repeat the call before they have chosen, and never stop work for it.");
      for (const rule of ["choose Use view or Dismiss", ...FIND_SUGGESTION]) expect(answer.detail).toContain(rule);
      expect(answer.detail).not.toMatch(CHOICE_TWICE);
    } else expect(answer.detail).toBe(detail);
  }
  respond = () => {
    throw new Error("lost at /private/place");
  };
  const lost = await suggest(change);
  expect(lost).toMatchObject({ code: "unavailable", operation: "suggest_view", outcome: "unknown" });
  expect(JSON.stringify(lost)).not.toContain("private");
  expect(faults).toEqual(["attachment/submit"]);
  expect(app.tasks()).toEqual(before);
  expect(app.flows).toEqual([]);

  // The person changes the task. The old name still says revision 1, so the host can refuse it.
  await app.person("change", "task.revise", { text: "Newer words", route: "opus" }, { task: id, revision: 1 });
  respond = accept;
  sent.length = 0;
  await suggest({ ...change, key: "suggest-03" });
  await suggest({ ...change, key: "suggest-04", task: `${id}@2` });
  expect(sent.map(({ expect: seen }) => seen)).toEqual([{ task: id, revision: 1 }, { task: id, revision: 2 }]);

  // Once the task has moved to another route, nothing is sent about it any more.
  await app.person("move", "task.revise", { text: "Elsewhere", route: "other" }, { task: id, revision: 2 });
  expect(await suggest({ ...change, key: "suggest-05", task: `${id}@3` })).toMatchObject({ code: "not_found" });
  expect(sent).toHaveLength(2);
});

test("a suggestion is answered during a wait and touches neither the wait nor the work", async () => {
  const app = await open(paced().enact);
  app.start();
  await app.person("start", "task.start", { text: "Make slugs unique", repo: "orchard", base: BASE, route: "opus", branch: AUTO_BRANCH });
  await until(() => app.tasks()[0]?.phase === "working");
  const before = app.tasks();
  const id = before[0]?.id ?? "";
  const task = `${id}@1`;
  const real = app.frame(FRAME, GRANT.id);
  const tags: string[] = [];
  const link = connect(app, { may: ["stop"], focus: id }, {
    waitMs: ENDLESS,
    client: {
      submit: async (frame) => {
        tags.push(frame.tag);
        return frame.tag === "task.suggest" ? { t: "accepted", req: frame.req, run: id, seq: 1 } : real.submit(frame);
      },
    },
  });
  const { answer, order, say } = await dial(link);
  say(
    toolCall(2, "task__wait", { task }),
    toolCall(3, "task__suggest_view", { key: "suggest-01", task, blocks: "changes,proofs" }),
    toolCall(4, "task__status", { task }),
  );
  expect(await answer(4)).toMatchObject({ tasks: [{ task, phase: "working" }] });
  expect(await answer(3)).toEqual({ outcome: "accepted", task });
  expect(order()).toEqual([1, 3, 4]);
  expect(app.tasks()).toEqual(before);
  expect(app.flows).toEqual(["attempt"]);

  // The wait is still open and ends for its own reason.
  say(toolCall(5, "task__stop", { key: "stop-0001", task }));
  expect(await answer(5)).toEqual({ outcome: "accepted", task });
  expect(await answer(2)).toMatchObject({ tasks: [{ task, phase: "stopped" }] });
  expect(tags).toEqual(["task.suggest", "task.stop"]);
});

test("expiry and revocation end access and leave accepted work alone", async () => {
  const app = await open(held);
  app.start();
  const link = await attach(app);
  const { task } = await link.call("task__start", { key: "start-0001", text: "Keep going" });
  link.clock.now = GRANT.expiresAt - 1;
  expect(await link.call("task__status")).toMatchObject({ tasks: [{ task }] });
  link.clock.now = GRANT.expiresAt;
  const stop = toolCall(9, "task__stop", { key: "stop-0001", task });
  expect(await link.send(stop)).toMatchObject({ id: 9, error: { code: -32001 } });
  link.clock.now = NOW;
  expect(await link.send(stop)).toBeNull();
  expect(link.attachment.ended()).toBe("expired");

  const other = await attach(app);
  other.revocation.abort();
  expect(await other.code(stop)).toBe(-32001);
  expect(await other.send(PING)).toBeNull();
  expect(other.attachment.ended()).toBe("revoked");
  expect(app.tasks()).toMatchObject([{ stopRequested: false, runs: [{ withdrawn: false }] }]);
});

test("only an answered status is reported to the host, and only while access holds", async () => {
  const app = await open(held);
  app.start();
  let seen = 0;
  const onStatus = (): void => {
    seen++;
  };
  const status = toolCall(2, "task__status", {});
  const link = connect(app, {}, { onStatus, waitMs: 100 });
  expect(await link.code(status)).toBe(-32000);
  await link.send(INITIALIZE);
  expect(await link.code(status)).toBe(-32000);
  await link.send(INITIALIZED);
  const { id: _id, ...notification } = status;
  expect(await link.send(notification)).toBeNull();
  expect(await link.code([status])).toBe(-32600);
  expect((await link.send({ jsonrpc: "2.0", id: 4, method: "tools/list" }))?.result.tools).not.toEqual([]);

  const { task } = await link.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  // Both waits answer with a status. The second finds the place taken and only reads it, and is still a wait.
  for (const waited of await Promise.all([link.call("task__wait", { task }), link.call("task__wait", { task })])) {
    expect(waited).toMatchObject({ tasks: [{ task }] });
  }
  expect(await link.call("task__text", { task })).toMatchObject({ task });
  for (const [args, code] of [
    [{ task: "elsewhere@1" }, "not_found"], [{ task, after: "a" }, "invalid_payload"], [{ page: "2" }, "invalid_payload"],
    [[], "invalid_payload"],
  ] as const) {
    expect(await link.call("task__status", args)).toMatchObject({ code, operation: "status", outcome: "refused" });
  }
  const broken = await attach(app, {}, {
    onStatus,
    tasks: () => {
      throw new Error("lost at /private/place");
    },
  });
  expect(await broken.call("task__status")).toMatchObject({ code: "unavailable" });
  expect(seen).toBe(0);

  // Access is revoked or runs out while the tasks are read. The empty list that is left is no status.
  const ending = new AbortController();
  const revoked = await attach(app, {}, {
    onStatus,
    signal: ending.signal,
    tasks: () => {
      ending.abort();
      return [];
    },
  });
  expect(await revoked.call("task__status")).toMatchObject({ tasks: [] });
  let time = NOW;
  const expired = await attach(app, {}, {
    onStatus,
    now: () => time,
    tasks: () => {
      time = GRANT.expiresAt;
      return [];
    },
  });
  expect(await expired.call("task__status")).toMatchObject({ tasks: [] });
  expect(await expired.code(status)).toBe(-32001);
  expect(seen).toBe(0);

  expect(await link.call("task__status", { task })).toMatchObject({ tasks: [{ task }] });
  expect(seen).toBe(1);
  const empty = await attach(app, { route: "other" }, { onStatus });
  expect(await empty.call("task__status")).toMatchObject({ tasks: [], next: null });
  expect(seen).toBe(2);
});

test("framed bytes survive any split and an unfinished message never runs", async () => {
  const app = await open();
  const text = "Größe prüfen 🍏";
  const start = (id: number, key: string) => toolCall(id, "task__start", { key, text });
  const complete = [INITIALIZE, INITIALIZED, start(2, "start-0001")].map(line).join("");
  const bytes = Buffer.from(`${complete}\n${JSON.stringify(start(3, "start-0002"))}`);
  const pieces = Array.from({ length: Math.ceil(bytes.length / 3) }, (_, at) => bytes.subarray(at * 3, at * 3 + 3));
  const output = new PassThrough();
  const received = collect(output);
  expect(await connect(app).attachment.serve(Readable.from(pieces), output)).toBe("closed");
  expect(await received).toMatchObject([{ id: 1 }, { id: 2, result: { isError: false } }]);
  expect(app.tasks()).toMatchObject([{ text }]);

  const flooded = connect(app);
  const drain = new PassThrough();
  const answers = collect(drain);
  const flood = Readable.from([Buffer.alloc(MAX_MESSAGE_BYTES), Buffer.alloc(1), Buffer.from(line(PING))]);
  expect(await flooded.attachment.serve(flood, drain)).toBe("too_large");
  expect(await answers).toMatchObject([{ id: null, error: { code: -32600 } }]);
  expect(await flooded.send(PING)).toBeNull();
});

test("a slow reader holds back new work and revocation ends a blocked connection", async () => {
  const app = await open();
  const { attachment, revocation } = connect(app);
  const written: string[] = [];
  let release = (): void => {};
  let arrived = Promise.withResolvers<void>();
  const output = new Writable({
    write: (chunk, _encoding, callback) => {
      written.push(String(chunk));
      release = () => callback();
      arrived.resolve();
    },
  });
  const input = new PassThrough();
  const starts = [2, 3].map((id) => toolCall(id, "task__start", { key: `start-000${id}`, text: "Wait your turn" }));
  input.write([INITIALIZE, INITIALIZED, ...starts].map(line).join(""));
  const served = attachment.serve(input, output);
  await arrived.promise;
  expect(app.tasks()).toEqual([]);

  arrived = Promise.withResolvers<void>();
  release();
  await arrived.promise;
  await app.idle();
  expect(app.tasks()).toHaveLength(1);

  revocation.abort();
  expect(await served).toBe("revoked");
  expect(written).toHaveLength(2);
  expect(app.tasks()).toMatchObject([{ stopRequested: false }]);
  expect([input.destroyed, output.destroyed]).toEqual([true, true]);
});

test("real pipes carry a whole exchange", async () => {
  const app = await open();
  const up = spawn("cat");
  const down = spawn("cat");
  cleanups.push(() => {
    up.kill();
    down.kill();
  });
  const received = collect(down.stdout);
  const served = connect(app).attachment.serve(up.stdout, down.stdin);
  up.stdin.end([INITIALIZE, INITIALIZED, toolCall(2, "task__status", {})].map(line).join(""));
  expect(await served).toBe("closed");
  expect(await received).toMatchObject([
    { id: 1 }, { id: 2, result: { structuredContent: { base: BASE, tasks: [], next: null } } },
  ]);
});
