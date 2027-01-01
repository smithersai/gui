import { describe, expect, test } from "bun:test";
import { applySubject, step, taskRow, type Context, type Input, type Task } from "../../host/src/domain.ts";
import { canonical, decodeClient, encodeHost, type Capability, type ClientFrame, type HostFrame, type Row } from "../../host/src/wire.ts";
import { Dictation, findRecognizer, VOICE_LIMITS } from "../dictation.ts";
import { Session, socketUrl, type View } from "../session.ts";

const TOKEN = "pairing-token-0123456789";
const BASE = "0123456789abcdef0123456789abcdef01234567";
const CANDIDATE = { digest: "a".repeat(64), tree: BASE, diff: "b".repeat(64), files: "c".repeat(64) };
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

function clock() {
  let now = 0;
  const jobs = new Set<{ at: number; work: () => void }>();
  return {
    now: () => now,
    later: (work: () => void, ms: number) => {
      const job = { at: now + ms, work };
      jobs.add(job);
      return () => void jobs.delete(job);
    },
    run(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...jobs].filter((job) => job.at <= end).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        jobs.delete(next);
        now = next.at;
        next.work();
      }
      now = end;
    },
  };
}

class FakeSocket {
  onopen: any = null;
  onmessage: any = null;
  onclose: any = null;
  onerror: any = null;
  closed = false;
  sent: ClientFrame[] = [];
  constructor(readonly url: string) {}
  send(text: string) { this.sent.push(decodeClient(text)); }
  close() { this.closed = true; }
  host(frame: HostFrame) { this.onmessage?.({ data: encodeHost(frame) }); }
  last(t: ClientFrame["t"]): any { return this.sent.findLast((frame) => frame.t === t); }
}

/** The storage of one browser profile or, for the pairing code, of one tab. */
const storage = (map: Map<string, string>, broken = false) => ({
  getItem: (key: string) => map.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (broken) throw new Error("quota");
    map.set(key, value);
  },
  removeItem: (key: string) => void map.delete(key),
});

function rig(map = new Map<string, string>(), origin = "http://127.0.0.1:4000", broken = false, tab = new Map<string, string>()) {
  const time = clock();
  const sockets: FakeSocket[] = [];
  const views: View[] = [];
  const session = new Session({
    origin,
    open: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    storage: storage(map, broken),
    tab: storage(tab, broken),
    voice: {
      view: { state: "off", reason: null, partial: "", seconds: 0 },
      onchange: () => {}, allowMic: async () => {}, dictate: async () => "", stop: () => {},
    },
    later: time.later,
    report: () => {},
  });
  session.port.subscribe((view) => void views.push(view));
  return { session, port: session.port, time, sockets, views, map, tab, view: () => views.at(-1)!, socket: () => sockets.at(-1)! };
}

function serve(socket: FakeSocket, rows: Row[], door: "person" | "frame" = "person", capabilities: Capability[] = []) {
  socket.onopen?.();
  socket.host({ t: "welcome", proto: 1, epoch: "e1", door, capabilities });
  socket.host({ t: "snapshot", epoch: "e1", cursor: "c1", part: 0, parts: 1, rows });
}
async function paired(rows: Row[], door: "person" | "frame" = "person", map?: Map<string, string>) {
  const made = rig(map);
  const done = made.port.connect(TOKEN);
  serve(made.socket(), rows, door);
  await done;
  return made;
}
async function until(ready: () => unknown) {
  for (let turn = 0; turn < 200 && !ready(); turn++) await Bun.sleep(1);
  expect(ready()).toBeTruthy();
}
const failure = (promise: Promise<unknown>): Promise<any> => promise.then(() => null, (error) => error);

function advance(task: Task | null, input: Input, context: Partial<Context>): Task {
  const result = step(task, input, { at: 1, door: "person", actor: "p1", ids: [], plan: null, subject: null, ...context });
  if (!result.ok) throw new Error(result.code);
  return result.task;
}
function deciding(id = "t1"): Task {
  const run = `${id}-a`;
  const decision = `${id}-d`;
  let task = advance(null, { t: "start", text: "Fix slugs", repo: "orchard", base: BASE, route: "opus", branch: "smithers/auto" }, {
    ids: [id, run], plan: { repo: "orchard", base: BASE, route: { id: "opus", provider: "anthropic" }, requirements: [] },
  });
  task = advance(task, { t: "acknowledge", task: id, revision: 1, run }, { door: "worker", actor: run });
  task = advance(task, { t: "candidate", task: id, revision: 1, run, candidate: CANDIDATE }, { door: "host" });
  return advance(task, { t: "propose", task: id, revision: 1, candidate: CANDIDATE.digest, branch: task.branch }, {
    ids: [decision], subject: sha(canonical(applySubject(task, decision))),
  });
}
const row = (task: Task): Row => ({ table: "task", id: task.id, rev: task.rev, row: JSON.parse(canonical(taskRow(task))) });
const ROUTE: Row = {
  table: "route", id: "opus", rev: 1, row: {
    id: "opus", name: "Opus", provider: "anthropic", model: "m", effort: "high", account: "main", payer: "me",
    destination: "api", role: "build", ready: true, reason: null,
  },
};
const REPO: Row = {
  table: "repo", id: "orchard", rev: 1, row: {
    id: "orchard", name: "Orchard", base: BASE, branch: "main", excluded: 0, where: "This Mac", ready: true, reason: null,
  },
};
const START = { text: "Fix slugs", repo: "orchard", base: BASE, route: "opus", branch: "smithers/auto" };

describe("connection", () => {
  test("only the page's own secure or loopback host is used", async () => {
    expect(socketUrl("https://studio.example")).toBe("wss://studio.example/ws");
    expect(socketUrl("http://127.0.0.1:4000")).toBe("ws://127.0.0.1:4000/ws");
    expect(socketUrl("http://studio.example")).toBeNull();
    expect(socketUrl("null")).toBeNull();
    const made = rig(undefined, "http://studio.example");
    expect((await failure(made.port.connect(TOKEN))).code).toBe("insecure");
    expect(made.sockets).toHaveLength(0);
  });

  test("a reload in the same tab connects again without the pairing code", async () => {
    const made = await paired([REPO]);
    expect([...made.map.values()].join()).not.toContain(TOKEN);
    const next = rig(made.map, undefined, false, made.tab);
    expect(next.view().status).toBe("connecting");
    serve(next.socket(), [REPO]);
    expect(next.socket().last("hello").token).toBe(TOKEN);
    expect(next.view().status).toBe("online");
    expect(next.view().repos).toHaveLength(1);
    // Another tab has storage of its own.
    expect(rig(made.map).sockets).toHaveLength(0);
  });

  test("only a code that the host accepted is kept, and a refused one is forgotten", async () => {
    const made = rig();
    const wrong = failure(made.port.connect(TOKEN));
    made.socket().onopen?.();
    expect(made.tab.size).toBe(0);
    made.socket().host({ t: "refused", req: "hello", code: "unauthenticated", detail: "Pair again" });
    expect((await wrong).code).toBe("unauthenticated");
    expect(made.tab.size).toBe(0);

    const { tab } = await paired([]);
    expect(tab.size).toBe(1);
    const next = rig(undefined, undefined, false, tab);
    next.socket().onopen?.();
    next.socket().host({ t: "refused", req: "hello", code: "unauthenticated", detail: "Pair again" });
    expect(next.view().status).toBe("unpaired");
    expect(tab.size).toBe(0);
    next.time.run(60_000);
    expect(next.sockets).toHaveLength(1);
  });

  test("a damaged code or blocked storage leaves the page as if it was never paired", async () => {
    const damaged = rig(undefined, undefined, false, new Map([["studio.pairing.v1", "no\nline"]]));
    expect(damaged.view().status).toBe("unpaired");
    expect(damaged.sockets).toHaveLength(0);
    const blocked = rig(undefined, undefined, true);
    const done = blocked.port.connect(TOKEN);
    serve(blocked.socket(), []);
    await done;
    expect(blocked.view().status).toBe("online");
  });

  test("a split snapshot appears whole and is acknowledged after it is shown", async () => {
    const made = rig();
    const done = made.port.connect(TOKEN);
    const socket = made.socket();
    let acksWhenShown = -1;
    made.port.subscribe((view) => {
      if (view.status === "online") acksWhenShown = socket.sent.filter((frame) => frame.t === "ack").length;
    });
    socket.onopen();
    expect(socket.sent.map(frame => frame.t === "hello" ? [frame.t, frame.token] : [frame.t])).toEqual([["hello", TOKEN]]);
    expect(socket.last("hello").resume).toBeUndefined();
    socket.host({ t: "welcome", proto: 1, epoch: "e1", door: "person", capabilities: [] });
    socket.host({ t: "snapshot", epoch: "e1", cursor: "c1", part: 0, parts: 2, rows: [row(deciding())] });
    expect(made.view().tasks).toHaveLength(0);
    expect(socket.last("ack")).toBeUndefined();
    socket.host({ t: "snapshot", epoch: "e1", cursor: "c1", part: 1, parts: 2, rows: [ROUTE, REPO] });
    await done;
    expect([made.view().status, made.view().tasks.length, made.view().routes.length]).toEqual(["online", 1, 1]);
    expect(acksWhenShown).toBe(0);
    expect(socket.last("ack").cursor).toBe("c1");
    expect(JSON.stringify([...made.map, made.views])).not.toContain(TOKEN);
  });

  test("a delta replaces one row, and a gap keeps the old page until a fresh snapshot", async () => {
    const [one, two] = [deciding("t1"), deciding("t2")];
    const made = await paired([row(one), row(two)]);
    const first = made.socket();
    const before = made.view().tasks;
    const denied = advance(one, { t: "deny", task: "t1", revision: 1, decision: "t1-d" }, {});
    first.host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [row(denied)] });
    expect(made.view().tasks[0]?.decision).toBeNull();
    expect(made.view().tasks[1]).toBe(before[1]!);
    expect(first.last("ack").cursor).toBe("c2");

    const abandoned = first.onmessage;
    first.host({ t: "delta", epoch: "e1", from: "c9", to: "c10", changes: [] });
    expect([made.view().status, made.view().tasks.length, first.closed]).toEqual(["offline", 2, true]);
    made.time.run(500);
    expect(made.sockets).toHaveLength(2);
    abandoned({ data: encodeHost({ t: "delta", epoch: "e1", from: "c2", to: "c3", changes: [{ table: "task", id: "t1", rev: 9, row: null }] }) });
    expect(made.view().tasks).toHaveLength(2);
    serve(made.socket(), [row(denied), row(two)]);
    expect(made.view().status).toBe("online");
    expect(made.view().tasks[1]).toBe(before[1]!);
    expect(made.socket().last("hello").resume).toBeUndefined();
  });

  test("rows that contradict the shared rules are refused without a retry loop", async () => {
    const made = rig();
    const done = failure(made.port.connect(TOKEN));
    const bad = row(deciding());
    serve(made.socket(), [{ ...bad, row: { ...bad.row, phase: "applied" } }]);
    expect((await done).code).toBe("protocol");
    made.time.run(60_000);
    expect([made.sockets.length, made.view().tasks.length, made.view().status]).toEqual([1, 0, "offline"]);
  });

  test("a refused token is forgotten, and a newer attempt replaces an older one", async () => {
    const made = rig();
    const older = failure(made.port.connect(TOKEN));
    const newer = failure(made.port.connect(`${TOKEN}-b`));
    expect((await older).code).toBe("superseded");
    made.socket().onopen();
    made.socket().host({ t: "refused", req: "hello", code: "unauthenticated", detail: "Pair\u202e again" });
    expect((await newer).message).toBe("Pair again");
    expect(made.view().status).toBe("unpaired");
    expect((await failure(made.port.reconnect())).code).toBe("unpaired");
  });
});

describe("My view", () => {
  const subject = { task: "t1", revision: 1 };
  const offered: Capability = { id: "task.layout", state: "proven" };
  const full = "activity,proofs,request,branch,changes,runs,evidence";
  const initial = { id: "t1", rev: 1, blocks: "", previous: null, suggestion: full };
  const layout: Row = { table: "layouts", id: "t1", rev: 1, row: initial };
  const invalid = [
    null, false, 1, {}, ["proofs"], "text", "proofs,", " runs", "runs ", "runs\n", "runs,runs",
    "Runs", "runs,,branch", "activity,checks", "request,html", "runs,\u200brequest", full + ",runs",
  ];
  async function connect(rows: Row[], capabilities = [offered], door: "person" | "frame" = "person") {
    const made = rig();
    const done = made.port.connect(TOKEN);
    serve(made.socket(), [row(deciding()), ...rows], door, capabilities);
    await done;
    return made;
  }

  test("only an online person with the proven capability sees or saves views", async () => {
    for (const made of [
      await connect([layout], []), await connect([layout], [{ id: "studio.apps", state: "proven" }]),
      await connect([layout], [{ ...offered, state: "configured" }]), await connect([layout], [offered], "frame"),
    ]) {
      expect(made.view().layouts).toBeUndefined();
      expect(await failure(made.port.submit("task.layout", { version: 1, blocks: full }, subject))).toBeTruthy();
      expect(made.socket().last("submit")).toBeUndefined();
    }
    const made = await connect([layout]);
    expect(made.view().apps).toBe(false);
    expect(made.view().layouts).toEqual([initial]);
    expect(made.view().tasks[0]).not.toHaveProperty("blocks");
    expect(Object.isFrozen(made.view().layouts?.[0])).toBe(true);
    made.socket().host({ t: "resync", reason: "gap" });
    expect(made.view().layouts).toBeUndefined();
    expect(await failure(made.port.submit("task.layout", { version: 1, blocks: "" }, subject)))
      .toMatchObject({ code: "offline" });
    expect(made.socket().last("submit")).toBeUndefined();
  });

  test("one layout delta leaves the decision, task identity and draft alone and advances only its own version", async () => {
    const made = await connect([]);
    const { port } = made;
    const socket = made.socket();
    const tasks = made.view().tasks;
    const draft = { text: "Next turn", anchor: 7, head: 2, revision: 1 };
    port.save("followup/t1", draft);
    expect(made.view().layouts).toEqual([]);
    const payload = { version: 0, blocks: full };
    const saving = port.submit("task.layout", payload, subject);
    const sent = socket.last("submit");
    expect(sent).toEqual({ t: "submit", req: sent.req, tag: "task.layout", payload, expect: subject });
    socket.host({ t: "accepted", req: sent.req, run: "t1", seq: 7 });
    expect(await saving).toEqual({ task: "t1", seq: 7 });
    expect(made.view().layouts).toEqual([]);
    const saved = { ...initial, blocks: full, previous: "", suggestion: null };
    socket.host({ t: "delta", from: "c1", to: "c2", epoch: "e1", changes: [{ ...layout, row: saved }] });
    expect(made.view().layouts).toEqual([saved]);
    expect(made.view().tasks).toBe(tasks);
    expect(port.draft("followup/t1")).toEqual(draft);
    expect((await failure(port.submit("task.layout", payload, subject))).code).toBe("stale_subject");
    const reset = { version: 1, blocks: "" };
    expect((await failure(port.submit("task.layout", reset, { ...subject, revision: 2 }))).code).toBe("stale_subject");
    expect(socket.last("submit")).toBe(sent);
    const answer = failure(port.submit("task.layout", reset, subject));
    socket.host({ t: "accepted", req: socket.last("submit").req, run: "another", seq: 8 });
    expect(await answer).toMatchObject({ uncertain: true });
    socket.onclose();
    expect(made.view().layouts).toBeUndefined();
  });

  test("one malformed layout or tombstone rejects the whole update before acknowledgement", async () => {
    const bad = [
      ...Object.keys(initial).map(key => Object.fromEntries(Object.entries(initial).filter(([name]) => name !== key))),
      ...[{ id: "other" }, { rev: 3 }, { unexpected: true }, { suggestion: "" }].map(edit => ({ ...initial, ...edit })),
      ...invalid.flatMap(blocks => [
        { ...initial, blocks }, ...(blocks === null ? [] : [{ ...initial, previous: blocks }, { ...initial, suggestion: blocks }]),
      ]),
    ];
    for (const change of [
      ...bad.map(row => ({ ...layout, row })), { ...layout, row: null },
      { ...layout, rev: 0, row: { ...initial, rev: 0 } },
    ]) {
      const made = await connect([]);
      const socket = made.socket();
      socket.host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [REPO, change] });
      expect(made.view().status).toBe("offline");
      expect(made.view().repos).toHaveLength(0);
      expect(socket.last("ack").cursor).toBe("c1");
    }
    const made = await connect([layout]);
    made.socket().host({ t: "delta", epoch: "e1", from: "c1", to: "c2",
      changes: [{ ...layout, row: { ...initial, suggestion: null } }] });
    expect(made.view().status).toBe("offline");
  });

  test("invalid payloads and frame-only suggestions never leave the browser", async () => {
    const made = await connect([]);
    for (const payload of [
      ...invalid.map(blocks => ({ version: 0, blocks })), { version: 0, blocks: "", title: "Mine" }, { blocks: "runs" },
      { version: "0", blocks: full }, { version: -1, blocks: full }, { version: 0.5, blocks: full },
    ]) {
      expect((await failure(made.port.submit("task.layout", payload, subject))).code).toBe("invalid_payload");
    }
    expect((await failure(made.port.submit("task.layout", { version: 0, blocks: "" }))).code).toBe("invalid_payload");
    expect((await failure(made.port.submit("task.suggest", { blocks: full }, subject))).code).toBe("invalid_payload");
    expect(made.socket().last("submit")).toBeUndefined();
  });
});

describe("attached context", () => {
  const summary = { digest: "d".repeat(64), bytes: 300, files: 1, blocks: 1, names: ["src/slug.ts", "Log"] };
  const sent = { ...summary, revision: 1 };
  const initial = { id: "t1", rev: 1, sent: [sent], queued: null };
  const attached: Row = { table: "trays", id: "t1", rev: 1, row: initial };

  test("a task lists what its models read beside the words, and a host without any adds nothing", async () => {
    expect((await paired([row(deciding())])).view().trays).toBeUndefined();
    const made = await paired([row(deciding()), attached]);
    const tasks = made.view().tasks;
    expect(made.view().trays).toEqual([initial]);
    expect(Object.isFrozen(made.view().trays?.[0]?.sent[0])).toBe(true);
    const next = { ...initial, rev: 2, queued: { ...summary, ticket: "q1" } };
    made.socket().host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [{ ...attached, rev: 2, row: next }] });
    expect(made.view().trays).toEqual([next]);
    expect(made.view().tasks).toBe(tasks);
    // Like the request itself, it stays readable while the host is away.
    made.socket().onclose();
    expect(made.view().trays).toEqual([next]);
  });

  test("one malformed row or tombstone rejects the whole update before acknowledgement", async () => {
    const withSent = (edit: object) => ({ ...initial, sent: [{ ...sent, ...edit }] });
    const bad: any[] = [
      ...Object.keys(initial).map((key) => Object.fromEntries(Object.entries(initial).filter(([name]) => name !== key))),
      { ...initial, id: "other" }, { ...initial, rev: 3 }, { ...initial, text: "extra" },
      { ...initial, queued: summary }, { ...initial, sent: [sent, sent] },
      withSent({ digest: "D".repeat(64) }), withSent({ bytes: 0 }), withSent({ bytes: 128 * 1024 + 1 }),
      withSent({ files: 2 }), withSent({ names: ["src/slug.ts"] }), withSent({ names: ["src/slug.ts", "L\u202eog"] }),
      withSent({ revision: 0 }), withSent({ text: "the attached text itself" }),
    ];
    for (const change of [...bad.map((row) => ({ ...attached, row })), { ...attached, row: null }]) {
      const made = await paired([row(deciding())]);
      const socket = made.socket();
      socket.host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [REPO, change] });
      expect([made.view().status, made.view().repos.length]).toEqual(["offline", 0]);
      expect(made.view().trays).toBeUndefined();
      expect(socket.last("ack").cursor).toBe("c1");
    }
  });

  test("this page never sends any, and says so before anything leaves", async () => {
    const made = await paired([ROUTE, REPO]);
    const tray = { version: 1, entries: [{ kind: "other", label: "Log", text: "[Source src/slug.ts:1" }] };
    expect((await failure(made.port.submit("task.start", { ...START, tray }))).uncertain).toBe(false);
    expect(made.socket().last("submit")).toBeUndefined();
  });
});

describe("commands", () => {
  test("only a person with proven follow-up support submits the new words to the original route", async () => {
    const subject = { task: "t1", revision: 1 };
    const payload = { text: "Also keep 🍏.", route: "opus" };
    const ready = { ...deciding(), decision: null };
    const another = { ...ROUTE, id: "other", row: { ...ROUTE.row, id: "other" } };
    const supported: Capability[] = [{ id: "task.followup", state: "proven" }];
    async function connected(task: Task, capabilities = supported, door: "person" | "frame" = "person") {
      const made = rig();
      const paired = made.port.connect(TOKEN);
      serve(made.socket(), [REPO, ROUTE, another, row(task)], door, capabilities);
      await paired;
      return made;
    }
    for (const made of [
      await connected(ready, []),
      await connected(ready, [{ id: "task.followup", state: "configured" }]),
      await connected(ready, supported, "frame"),
    ]) {
      expect(made.view().followup).toBe(false);
      expect((await failure(made.port.submit("task.followup", payload, subject))).code).toBe("unknown_tag");
      expect(made.socket().last("submit")).toBeUndefined();
    }
    const applied = { revision: 1, branch: ready.branch, candidate: CANDIDATE.digest, decision: "d", commit: BASE };
    for (const task of [deciding(), { ...ready, stopRequested: true }, { ...ready, applied }]) {
      const made = await connected(task);
      expect((await failure(made.port.submit("task.followup", payload, subject))).code).toBe("stale_subject");
      expect(made.socket().last("submit")).toBeUndefined();
    }
    const made = await connected(ready);
    expect(made.view().followup).toBe(true);
    const socket = made.socket();
    for (const bad of [
      { ...payload, route: "other" },
      { ...payload, text: `[Source src/slug.ts:1 · orchard@${BASE}]` },
      { ...payload, text: "🍏".repeat(4094) },
    ]) {
      expect((await failure(made.port.submit("task.followup", bad, subject))).uncertain).toBe(false);
    }
    expect((await failure(made.port.submit("task.followup", payload, { ...subject, revision: 2 }))).code).toBe("stale_subject");
    expect(socket.last("submit")).toBeUndefined();
    const answer = made.port.submit("task.followup", payload, subject);
    const sent = socket.last("submit");
    expect(sent).toEqual({ t: "submit", req: sent.req, tag: "task.followup", expect: subject, payload });
    socket.host({ t: "accepted", req: sent.req, run: "t1", seq: 6 });
    expect(await answer).toEqual({ task: "t1", seq: 6 });
    socket.onclose();
    expect(made.view().followup).toBe(false);
    made.time.run(500);
    serve(made.socket(), [REPO, ROUTE, row(ready)]);
    expect(made.view().followup).toBe(false);
  });

  test("queue actions require a proven person capability, with no implied permission from follow-up", async () => {
    const subject = { task: "t1", revision: 1 };
    const payload = { text: "Polish the label.", route: START.route };
    const queue: Capability = { id: "task.queue", state: "proven" };
    const followup: Capability = { id: "task.followup", state: "proven" };
    const active = advance(null, { t: "start", ...START }, {
      ids: [subject.task, "run1"], plan: { repo: START.repo, base: BASE, route: { id: START.route, provider: "anthropic" }, requirements: [] },
    });
    async function connect(capabilities: Capability[], door: "person" | "frame" = "person", task = active) {
      const made = rig();
      const done = made.port.connect(TOKEN);
      serve(made.socket(), [REPO, ROUTE, row(task)], door, capabilities);
      await done;
      return made;
    }
    for (const made of [
      await connect([]), await connect([followup]), await connect([{ ...queue, state: "configured" }]),
      await connect([queue], "frame"),
    ]) {
      expect(made.view().queue).toBe(false);
      expect((await failure(made.port.submit("task.queue", payload, subject))).code).toBe("unknown_tag");
      expect((await failure(made.port.submit("task.unqueue", { ticket: "first" }, subject))).code).toBe("unknown_tag");
      expect((await failure(made.port.submit("task.replace_queued", { ...payload, ticket: "first" }, subject))).code)
        .toBe("unknown_tag");
      expect(made.socket().last("submit")).toBeUndefined();
    }
    const ready = await connect([queue], "person", { ...deciding(), decision: null });
    expect((await failure(ready.port.submit("task.queue", payload, subject))).code).toBe("nothing_running");
    expect(ready.socket().last("submit")).toBeUndefined();

    // A fresh attempt can accept a queue while a withdrawn one drains.
    // Only the host decides when the follow-up may actually start.
    const restarted = advance(active, { t: "followup", ...subject, text: "Restart.", route: START.route },
      { ids: ["run2"], plan: active.plan });
    const busy = await connect([queue], "person", restarted);
    expect(restarted.runs.map(run => run.withdrawn)).toEqual([true, false]);
    const queued = busy.port.submit("task.queue", payload, { task: subject.task, revision: 2 });
    const sentQueue = busy.socket().last("submit");
    expect(sentQueue.tag).toBe("task.queue");
    busy.socket().host({ t: "accepted", req: sentQueue.req, run: subject.task, seq: 3 });
    expect(await queued).toEqual({ task: subject.task, seq: 3 });

    const made = await connect([queue]);
    const { port } = made;
    const socket = made.socket();
    expect(made.view().queue).toBe(true);
    expect(made.view().followup).toBe(false);
    for (const bad of [
      { ...payload, route: "other" }, { ...payload, text: "🍏".repeat(4094) },
      { ...payload, text: "[Source broken" }, { ...payload, text: `· orchard@${BASE}]` },
      { ...payload, ticket: "client-chosen" },
    ]) {
      expect((await failure(port.submit("task.queue", bad, subject))).uncertain).toBe(false);
    }
    expect((await failure(port.submit("task.queue", payload, { ...subject, revision: 2 }))).code).toBe("stale_subject");
    expect(socket.last("submit")).toBeUndefined();
    const answer = port.submit("task.queue", payload, subject);
    const sent = socket.last("submit");
    expect(sent).toEqual({ t: "submit", req: sent.req, tag: "task.queue", expect: subject, payload });
    socket.host({ t: "accepted", req: sent.req, run: subject.task, seq: 2 });
    expect(await answer).toEqual({ task: subject.task, seq: 2 });
    expect(made.view().tasks[0]?.queued).toBeUndefined();
    const pending = advance(active, { t: "queue", ...subject, ...payload }, { ids: ["first"], plan: active.plan });
    socket.host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [row(pending)] });
    expect(made.view().tasks[0]?.queued).toEqual({ id: "first", text: payload.text, held: false });
    expect(Object.isFrozen(made.view().tasks[0]?.queued)).toBe(true);
    expect(made.map.size).toBe(0);
    expect((await failure(port.submit("task.unqueue", { ticket: "other" }, subject))).code).toBe("stale_subject");
    expect((await failure(port.submit("task.unqueue", { ticket: "first" }, { ...subject, revision: 2 }))).code)
      .toBe("stale_subject");
    expect(socket.last("submit")).toBe(sent);
    const remove = failure(port.submit("task.unqueue", { ticket: "first" }, subject));
    const discarded = socket.last("submit");
    expect(discarded).toEqual({ t: "submit", req: discarded.req, tag: "task.unqueue", expect: subject, payload: { ticket: "first" } });
    socket.onclose();
    expect((await remove).uncertain).toBe(true);
    expect(made.view().queue).toBe(false);
    made.time.run(500);
    serve(made.socket(), [REPO, ROUTE, row(pending)], "person", [followup, queue]);
    expect(made.socket().sent.map(frame => frame.t)).toEqual(["hello", "ack"]);
    expect(made.view().tasks[0]?.queued?.id).toBe("first");
    for (const tag of ["task.revise", "task.followup", "task.queue"]) {
      expect((await failure(port.submit(tag, payload, subject))).code).toBe("queue_pending");
    }
    expect((await failure(port.submit("task.recheck", { candidate: CANDIDATE.digest }, subject))).code).toBe("queue_pending");
    expect((await failure(port.submit("task.propose", { candidate: CANDIDATE.digest, branch: START.branch }, subject))).code)
      .toBe("queue_pending");
    expect(made.socket().last("submit")).toBeUndefined();
    const stop = port.submit("task.stop", {}, subject);
    const sentStop = made.socket().last("submit");
    made.socket().host({ t: "accepted", req: sentStop.req, run: subject.task, seq: 3 });
    await stop;
    const held = advance(pending, { t: "stop", ...subject }, {});
    made.socket().host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [row(held)] });
    expect(made.view().tasks[0]?.queued).toEqual({ id: "first", text: payload.text, held: true });
    expect((await failure(port.submit("task.replace_queued", { ...payload, ticket: "first" }, subject))).code)
      .toBe("stale_subject");
    expect(made.socket().last("submit")).toBe(sentStop);
    const discard = port.submit("task.unqueue", { ticket: "first" }, subject);
    const removeHeld = made.socket().last("submit");
    expect(removeHeld.tag).toBe("task.unqueue");
    made.socket().host({ t: "accepted", req: removeHeld.req, run: subject.task, seq: 4 });
    expect(await discard).toEqual({ task: subject.task, seq: 4 });
  });

  test("replace only the original ticket in one submit, even with an older host or a lost reply", async () => {
    const subject = { task: "t1", revision: 1 };
    const capabilities: Capability[] = [{ id: "task.queue", state: "proven" }];
    const active = advance(null, { t: "start", ...START }, {
      ids: [subject.task, "run1"], plan: { repo: START.repo, base: BASE, route: { id: START.route, provider: "anthropic" }, requirements: [] },
    });
    const waiting = advance(active, { t: "queue", ...subject, route: START.route, text: "a".repeat(9000) },
      { ids: ["first"], plan: active.plan });
    const made = rig();
    const { port } = made;
    const connected = port.connect(TOKEN);
    const socket = made.socket();
    serve(socket, [REPO, ROUTE, row(active)], "person", capabilities);
    await connected;
    const tag = "task.replace_queued";
    // Both messages fit separately when joined to the original request.
    const payload = { route: START.route, ticket: "first", text: "b".repeat(9000) };
    expect((await failure(port.submit(tag, payload, subject))).code).toBe("stale_subject");
    socket.host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [row(waiting)] });
    expect((await failure(port.submit(tag, payload, { ...subject, revision: 2 }))).code).toBe("stale_subject");
    for (const bad of [
      { route: START.route, text: "Missing ticket" }, { ...payload, ticket: "another" },
      { ...payload, route: "other" }, { ...payload, text: " " }, { ...payload, text: "🍏".repeat(4094) },
      { ...payload, text: "[Source broken" }, { ...payload, text: `· orchard@${BASE}]` },
    ]) {
      expect((await failure(port.submit(tag, bad, subject))).uncertain).toBe(false);
    }
    expect(socket.last("submit")).toBeUndefined();
    const refused = failure(port.submit(tag, payload, subject));
    const first = socket.last("submit");
    expect(first).toEqual({ t: "submit", req: first.req, tag, expect: subject, payload });
    socket.host({ t: "refused", req: first.req, code: "unknown_tag", detail: "Unknown command" });
    expect(await refused).toMatchObject({ code: "unknown_tag", uncertain: false });
    expect(socket.sent.filter(frame => frame.t === "submit")).toEqual([first]);
    expect(made.view().tasks[0]?.queued).toEqual(waiting.queued);

    const result = port.submit(tag, payload, subject);
    const sent = socket.last("submit");
    socket.host({ t: "accepted", req: sent.req, run: subject.task, seq: 3 });
    expect(await result).toEqual({ task: subject.task, seq: 3 });
    expect(made.view().tasks[0]?.queued).toEqual(waiting.queued);
    const next = advance(waiting, { t: "replace_queued", ...subject, ...payload }, { ids: ["second"], plan: active.plan });
    socket.host({ t: "delta", epoch: "e1", from: "c2", to: "c3", changes: [row(next)] });
    expect((await failure(port.submit(tag, payload, subject))).code).toBe("stale_subject");
    expect(socket.last("submit")).toBe(sent);
    const lost = failure(port.submit(tag, { ...payload, text: "Another change", ticket: "second" }, subject));
    socket.onclose();
    expect((await lost).uncertain).toBe(true);
    made.time.run(500);
    serve(made.socket(), [REPO, ROUTE, row(next)], "person", capabilities);
    expect(made.socket().sent.map(frame => frame.t)).toEqual(["hello", "ack"]);
    expect(made.view().tasks[0]?.queued).toEqual(next.queued);
    expect(made.map.size).toBe(0);
  });

  test("acceptance, refusal and a lost answer stay distinct, and nothing is resent", async () => {
    const made = await paired([ROUTE, REPO]);
    const socket = made.socket();
    const accepted = made.port.submit("task.start", START);
    socket.host({ t: "accepted", req: socket.last("submit").req, run: "t9", seq: 4 });
    expect(await accepted).toEqual({ task: "t9", seq: 4 });
    expect(made.view().tasks).toHaveLength(0);

    const refused = failure(made.port.submit("task.start", START));
    socket.host({ t: "refused", req: socket.last("submit").req, code: "over_limit", detail: "Too much work" });
    expect(await refused).toMatchObject({ code: "over_limit", uncertain: false });

    const lost = failure(made.port.submit("task.start", START));
    socket.onclose();
    expect(await lost).toMatchObject({ code: "unknown_outcome", uncertain: true });
    expect((await failure(made.port.submit("task.start", START))).code).toBe("offline");
    made.time.run(500);
    serve(made.socket(), [ROUTE, REPO]);
    expect(made.socket().sent.map((frame) => frame.t)).toEqual(["hello", "ack"]);

    const silent = failure(made.port.submit("task.start", START));
    made.time.run(30_000);
    expect((await silent).uncertain).toBe(true);
  });

  test("malformed, stale and unknown subjects never leave the page", async () => {
    const made = await paired([ROUTE, REPO, row(deciding())]);
    const attempts: [string, any, any?][] = [
      ["task.press", { decision: "t1-d" }, { task: "t1", revision: 1 }],
      ["task.start", { ...START, extra: 1 }],
      ["task.start", { ...START, route: "ghost" }],
      ["task.start", { ...START, branch: "main" }],
      ["task.revise", { text: "More", route: "opus" }, { task: "t1", revision: 2 }],
      ["task.stop", {}, { task: "t7", revision: 1 }],
    ];
    for (const [tag, payload, expected] of attempts) {
      expect((await failure(made.port.submit(tag, payload, expected))).uncertain).toBe(false);
    }
    expect(made.socket().last("submit")).toBeUndefined();
  });

  test("a press needs a person, the shown digest and a current page", async () => {
    const task = deciding();
    const { id, subject } = task.decision!;
    const made = await paired([row(task)]);
    const pressed = made.port.press(id, subject);
    await until(() => made.socket().last("press"));
    made.socket().host({ t: "accepted", req: made.socket().last("press").req, run: "t1", seq: 7 });
    expect(await pressed).toEqual({ task: "t1", seq: 7 });
    expect((await failure(made.port.press(id, "d".repeat(64)))).code).toBe("stale_subject");
    made.socket().host({ t: "resync", reason: "gap" });
    expect((await failure(made.port.press(id, subject))).code).toBe("offline");

    const frame = await paired([row(task)], "frame");
    expect((await failure(frame.port.press(id, subject))).code).toBe("forbidden");
    const forged = { ...task, decision: { ...task.decision!, subject: "e".repeat(64) } };
    const lied = await paired([row(forged)]);
    expect((await failure(lied.port.press(id, "e".repeat(64)))).code).toBe("stale_subject");
    expect(lied.socket().last("press")).toBeUndefined();
  });

  test("blobs are assembled in order and verified", async () => {
    const made = await paired([]);
    const socket = made.socket();
    const answer = async (offset: number, text: string, last: boolean) => {
      await until(() => socket.last("blob")?.offset === offset);
      socket.host({ t: "blobPart", req: socket.last("blob").req, offset, bytes: btoa(text), last });
    };
    const good = made.port.blob(sha("+added line"));
    await answer(0, "+added", false);
    await answer(6, " line", true);
    expect(await good).toBe("+added line");
    const bad = failure(made.port.blob(sha("expected")));
    await answer(0, "tampered", true);
    expect((await bad).code).toBe("unverified");
  });
});

describe("drafts", () => {
  const draft = (text: string, revision = 0) => ({ text, anchor: 1, head: 2, revision });

  test("a follow-up never replaces a saved full correction on reload", async () => {
    const made = await paired([]);
    made.port.save("task/t1", draft("Replace the entire request", 4));
    made.port.save("followup/t1", draft("More words", 3));
    made.session.flush();
    expect((await paired([], "frame", made.map)).port.draft("followup/t1")).toBeNull();
    const next = await paired([], "person", made.map);
    expect(next.port.draft("followup/t1")).toEqual(draft("More words", 3));
    expect(next.port.draft("task/t1")).toEqual(draft("Replace the entire request", 4));
    next.port.save("followup/t1", null);
    next.session.flush();
    expect((await paired([], "person", made.map)).port.draft("task/t1")).toEqual(draft("Replace the entire request", 4));
  });

  test("they survive a reload and stay hidden until a person pairs", async () => {
    const made = await paired([]);
    made.port.save("new", draft("hello"));
    expect(made.port.draft("new")).toEqual(draft("hello"));
    made.time.run(250);
    expect(rig(made.map).port.draft("new")).toBeNull();
    expect((await paired([], "frame", made.map)).port.draft("new")).toBeNull();
    expect((await paired([], "person", made.map)).port.draft("new")).toEqual(draft("hello"));
  });

  test("a conflicting draft or revision is kept and returns later", async () => {
    const one = await paired([]);
    one.port.save("new", draft("first"));
    one.time.run(250);
    const two = await paired([], "person", one.map);
    two.port.draft("new");
    two.port.save("new", draft("from two"));
    two.time.run(250);
    one.port.save("new", draft("from one"));
    one.time.run(250);
    expect(one.view().notice).toContain("kept");
    one.port.save("new", null);
    one.time.run(250);
    expect(one.view().notice).toBeNull();
    expect(one.port.draft("new")?.text).toBe("from two");

    for (const [text, revision] of [["old scope", 1], ["new scope", 2]] as const) {
      one.port.save("task/t1", draft(text, revision));
      one.time.run(250);
    }
    one.port.save("task/t1", null);
    one.time.run(250);
    expect(one.port.draft("task/t1")).toEqual(draft("old scope", 1));
  });

  test("a storage failure is reported and the text stays", () => {
    const made = rig(undefined, undefined, true);
    made.port.save("new", draft("keep me"));
    made.time.run(250);
    expect(made.view().notice).toContain("could not be saved");
    expect(made.port.draft("new")?.text).toBe("keep me");
  });
});

describe("dictation", () => {
  function speech(options: { found?: string; permission?: string; missing?: boolean } = {}) {
    const time = clock();
    const made: any[] = [];
    const seen = { checks: [] as any[], opened: 0, released: 0, gesture: true, hide: () => {}, permit: (_: string) => {} };
    class Fake {
      processLocally = false;
      onstart: any; onresult: any; onerror: any; onend: any;
      started = 0; stopped = 0; aborted = 0;
      lang = ""; continuous = false; interimResults = false; maxAlternatives = 0;
      constructor() { made.push(this); }
      static async available(query: any) { seen.checks.push(query); return options.found ?? "available"; }
      start() { this.started++; }
      stop() { this.stopped++; }
      abort() { this.aborted++; }
    }
    const voice = new Dictation({
      recognizer: options.missing ? null : Fake, secure: true, lang: "en-US", gesture: () => seen.gesture,
      openMic: async () => { seen.opened++; return [{ stop: () => void seen.released++ }]; },
      permission: async (changed) => { seen.permit = changed; return options.permission ?? "granted"; },
      onHidden: (hidden) => { seen.hide = hidden; },
      now: time.now, later: time.later,
    });
    return { voice, time, made, seen };
  }
  const said = (...parts: [string, boolean][]) =>
    ({ results: parts.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal })) });

  test("loading checks local support only, and access is released at once", async () => {
    const { voice, made, seen } = speech({ permission: "prompt" });
    await voice.prepare();
    expect(seen.checks).toEqual([{ langs: ["en-US"], processLocally: true }]);
    expect([voice.view.state, seen.opened, made.length]).toEqual(["off", 0, 0]);
    expect((await failure(voice.dictate())).message).toContain("Allow the microphone");
    seen.gesture = false;
    expect(await failure(voice.allowMic())).toBeInstanceOf(Error);
    expect(seen.opened).toBe(0);
    seen.gesture = true;
    await voice.allowMic();
    expect([voice.view.state, seen.opened, seen.released, made.length]).toEqual(["ready", 1, 1, 0]);
  });

  test("without local recognition there is no fallback service", async () => {
    for (const options of [{ missing: true }, { found: "downloadable" }]) {
      const { voice, made } = speech(options);
      await voice.prepare();
      expect(voice.view.state).toBe("unavailable");
      expect((await failure(voice.dictate())).message).toContain("type");
      expect(made).toHaveLength(0);
    }
    expect(findRecognizer({ webkitSpeechRecognition: class {} })).toBeNull();
  });

  test("a take shows partial text, ends once and ignores late callbacks", async () => {
    const { voice, time, made } = speech();
    await voice.prepare();
    const first = voice.dictate();
    const [take] = made;
    const late = take.onresult;
    expect([take.processLocally, take.started, voice.view.state]).toEqual([true, 1, "requesting"]);
    take.onstart();
    take.onresult(said(["fix the", true], [" slu", false]));
    time.run(2_000);
    expect(voice.view).toMatchObject({ state: "listening", partial: "fix the slu", seconds: 2 });
    voice.stop();
    voice.stop();
    expect([take.stopped, voice.view.state]).toEqual([1, "ending"]);
    take.onresult(said(["fix the", true], [" slugs", true]));
    take.onend();
    expect(await first).toBe("fix the slugs");
    const second = failure(voice.dictate());
    late(said(["delete everything", true]));
    made[1].onstart();
    made[1].onend();
    expect((await second).message).toContain("No speech");
    expect(voice.view).toMatchObject({ state: "ready", partial: "" });
  });

  test("hiding, revocation, refusal and time limits all release the microphone", async () => {
    const { voice, time, made, seen } = speech();
    await voice.prepare();
    const hidden = voice.dictate();
    made[0].onstart();
    made[0].onresult(said(["kept words", true]));
    seen.hide();
    expect([await hidden, made[0].aborted]).toEqual(["kept words", 1]);

    const endless = failure(voice.dictate());
    made[1].onstart();
    time.run(VOICE_LIMITS.listenMs + VOICE_LIMITS.endMs + 1_000);
    expect(await endless).toBeInstanceOf(Error);
    expect([made[1].stopped, made[1].aborted]).toEqual([1, 1]);

    const revoked = failure(voice.dictate());
    made[2].onstart();
    seen.permit("denied");
    expect((await revoked).message).toContain("removed");
    expect(voice.view.state).toBe("off");
    seen.permit("granted");
    const refused = failure(voice.dictate());
    made[3].onerror({ error: "service-not-allowed" });
    expect((await refused).message).toContain("separate from microphone");
  });
});
