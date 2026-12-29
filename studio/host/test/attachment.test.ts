import { Principal } from "@smthrs/app-core";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { openStudio } from "../src/app.ts";
import {
  type AttachmentOptions, type Grant, MAX_MESSAGE_BYTES, openAttachment, PAGE_SIZE, scopedTasks,
} from "../src/attachment.ts";
import { AUTO_BRANCH, type SubmitFrame } from "../src/catalog.ts";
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

const until = async (holds: () => boolean): Promise<void> => {
  while (!holds()) await Bun.sleep(5);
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
    resolve: ({ base, repo, route: id }) => ({ repo, base, route: { id, provider: "anthropic" }, requirements }),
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
const line = (message: object): string => `${JSON.stringify(message)}\n`;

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

test("the next step names only what this harness may do", async () => {
  const app = await open(work(() => "failed"));
  app.start();
  const starter = await attach(app, { may: ["start"] });
  const { task } = await starter.call("task__start", { key: "start-0001", text: "Make slugs unique" });
  const next = async (link: typeof starter): Promise<string> => (await link.call("task__wait", { task })).tasks[0].nextStep;
  expect(await next(starter)).toBe(
    "A required check failed or has no result, so no branch is possible yet. The person can change the request in Studio.",
  );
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
    nextStep: "A required check failed or has no result, so no branch is possible yet. Call task__followup to say what to correct.",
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
    nextStep: "A required check failed or has no result, so no branch is possible yet. Call task__revise to try again.",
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
    nextStep: `The branch exists. Nothing is left to do. ${SCAN_ONLY}`,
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
    "task__text", "task__start", "task__revise", "task__followup", "task__stop", "task__recheck", "task__propose",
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

  const starter = await attach(app, { may: ["start"] });
  const tools = await listed(starter);
  expect(tools.map(({ name }) => name)).toEqual(["task__status", "task__wait", "task__start"]);
  expect(tools[2]).toMatchObject({ inputSchema: { required: ["key", "text"], additionalProperties: false } });
  expect(tools[2].description).toContain("same key");
  expect(await starter.call("task__start", { key: "start-0001", text: "Allowed" })).toMatchObject({ outcome: "accepted" });

  for (const changes of [{ base: "main" }, { id: "" }, { caller: "two words" }, { expiresAt: Number.NaN }]) {
    expect(() => connect(app, changes)).toThrow("invalid_input");
  }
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
