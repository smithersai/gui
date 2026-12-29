// Reads installed views through a session. Every frame crosses the wire encoding in both directions.
import { expect, test } from "bun:test";
import { taskRow, type Task } from "../../host/src/domain.ts";
import {
  canonical, decodeClient, encodeHost,
  type Capability, type HostFrame, type Json, type JsonObject, type Row,
} from "../../host/src/wire.ts";
import { LIMITS, Session, type AppView, type View } from "../session.ts";

const TOKEN = "pairing-token-0123456789";
const BASE = "0123456789abcdef0123456789abcdef01234567";
const APPS: Capability[] = [{ id: "studio.apps", state: "proven" }];
const SECTIONS = ["request", "branch", "runs", "proofs", "changes", "activity", "evidence"] as const;
const failure = (promise: Promise<unknown>): Promise<any> => promise.then(() => null, (error) => error);

function task(rev: number, revision: number): Row {
  const stored: Task = {
    id: "t1", rev, at: 1, revision, updated: revision, text: `Request ${revision}`,
    plan: { repo: "orchard", base: BASE, route: { id: "opus", provider: "anthropic" }, requirements: [] },
    branch: "smithers/slugs", seed: null, stopRequested: false, problem: null, note: null, runs: [],
    candidate: null, proofs: [], decision: null, applied: null,
  };
  return { table: "task", id: "t1", rev, row: JSON.parse(canonical(taskRow(stored))) };
}
const view = (edits: JsonObject = {}): JsonObject =>
  ({ id: "release/today", title: "Release", blocks: [{ kind: "runs" }], ...edits });
const words = (text: Json): JsonObject => ({ kind: "text", text });
const holding = (row: JsonObject): Row => ({ table: "views", id: "local", rev: 1, row });
const installed = (...views: Json[]): Row => holding({ views });

/** A page that shows task t1 at revision 3. The test plays the host. */
async function paired(capabilities = APPS, door: "person" | "frame" = "person") {
  const sent: string[] = [];
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  const jobs = new Set<{ work: () => void; ms: number }>();
  const reports: unknown[] = [];
  const views: View[] = [];
  let socket: any;
  const session = new Session({
    origin: "http://127.0.0.1:4000",
    open: () => {
      socket = {
        onopen: null, onmessage: null, onclose: null, onerror: null,
        send: (text: string) => void sent.push(text), close: () => {},
      };
      return socket;
    },
    storage, tab: null,
    later: (work, ms) => {
      const job = { work, ms };
      jobs.add(job);
      return () => void jobs.delete(job);
    },
    report: (error) => void reports.push(error),
    voice: {
      view: { state: "off", reason: null, partial: "", seconds: 0 },
      onchange: () => {}, allowMic: async () => {}, dictate: async () => "", stop: () => {},
    },
  });
  session.port.subscribe((shown) => void views.push(shown));
  const raw = (data: string) => socket.onmessage?.({ data });
  const host = (frame: HostFrame) => raw(encodeHost(frame));
  const snapshot = (cursor: string, rows: Row[]) =>
    host({ t: "snapshot", epoch: "e1", cursor, part: 0, parts: 1, rows });
  const join = async (offered = capabilities) => {
    const done = session.port.connect(TOKEN);
    socket.onopen();
    host({ t: "welcome", proto: 1, epoch: "e1", door, capabilities: offered });
    snapshot("c1", [task(5, 3)]);
    await done;
  };
  await join();
  const reads = () => sent.map((text) => decodeClient(text)).filter((frame) => frame.t === "read");
  return {
    session, sent, stored, reports, views, raw, host, snapshot, join, reads,
    apps: () => session.port.apps!(),
    offered: () => views.at(-1)!.apps === true,
    answer: (rows: Row[], next?: string, req = reads().at(-1)!.req) =>
      host(next === undefined ? { t: "rows", req, rows } : { t: "rows", req, rows, next }),
    leave: () => socket.onclose(),
    /** Runs every reply deadline that is still waiting. */
    expire: () => {
      for (const job of [...jobs].filter(({ ms }) => ms === LIMITS.replyMs)) {
        jobs.delete(job);
        job.work();
      }
    },
  };
}

test("installed views arrive through canonical frames, and only once a person asks", async () => {
  const made = await paired();
  expect(made.offered()).toBe(true);
  expect(made.reads()).toHaveLength(0);

  const reading = made.apps();
  expect(made.reads()).toHaveLength(1);
  expect(made.sent.at(-1)).toBe(
    `{"args":{},"limit":1,"query":"studio.views","req":"${made.reads()[0]!.req}","t":"read"}`,
  );
  const text = "<img src=x onerror=alert(1)> [café](https://example.com) ";
  const blocks = [words(text), ...SECTIONS.map((kind) => ({ kind }))];
  const repeated = [{ kind: "runs" }, { kind: "runs" }, words("x"), words("x")];
  made.answer([installed(view({ blocks }), view({ id: "release/again", blocks: repeated }))]);
  const found = await reading;
  expect(found).toStrictEqual([
    { id: "release/today", title: "Release", blocks },
    { id: "release/again", title: "Release", blocks: repeated },
  ] as AppView[]);
  for (const part of [found, found[0], found[0]!.blocks, found[0]!.blocks[0]]) expect(Object.isFrozen(part)).toBe(true);
});

test("the largest answer and every permitted character arrive whole", async () => {
  const made = await paired();
  const full = Array.from({ length: LIMITS.apps }, (_, at) => view({
    id: `${"a".repeat(38)}-${at}/${"b".repeat(40)}`, title: "é".repeat(LIMITS.appTitleBytes / 2),
    blocks: Array.from({ length: LIMITS.appBlocks }, () => words("é".repeat(LIMITS.appTextBytes / 2))),
  }));
  const reading = made.apps();
  made.answer([installed(...full)]);
  expect(await reading).toEqual(full as AppView[]);

  // The neighbours of each refused range, which include the joiner of an emoji.
  const text = "\u007e\u00a0\u061b\u061d\u200d\u2010\u2027\u202f\u2065\u206a😀";
  for (const edits of [
    { id: "ab/c" }, { id: "a-/z-" }, { id: "a1/b2" }, { title: "x" }, { title: text }, { title: "\u00a0" },
    { title: " x " }, { blocks: [words(text)] }, { blocks: [words("\u00a0")] },
  ]) {
    const next = made.apps();
    made.answer([installed(view(edits))]);
    expect(await next).toEqual([view(edits)] as AppView[]);
  }
});

test("views reach only the caller", async () => {
  const made = await paired();
  const [views, sent] = [made.views.length, made.sent.length];
  const reading = made.apps();
  made.answer([installed(view({ title: "private words" }))]);
  expect((await reading)[0]!.title).toBe("private words");
  const broken = failure(made.apps());
  made.answer([installed(view({ title: "private words", url: "https://example.com" }))]);
  const error = await broken;
  expect(error.code).toBe("unverified");
  expect(`${error.message} ${error.stack}`).not.toContain("private words");

  // Nothing was published, stored, reported or sent back. The two questions are all that left.
  expect(made.views).toHaveLength(views);
  expect(made.reports).toHaveLength(0);
  expect(made.stored.size).toBe(0);
  expect(made.sent).toHaveLength(sent + 2);
  expect(made.sent.join()).not.toContain("private words");

  // A manifest in the state of the host is not a view, and the page does not show it.
  made.snapshot("c2", [task(5, 3), installed(view({ title: "private words" }))]);
  expect(made.offered()).toBe(true);
  expect(JSON.stringify(made.views)).not.toContain("private words");
});

test("an answer that breaks the contract is dropped whole", async () => {
  const made = await paired();
  const good = installed(view());
  const without = (key: string) => Object.fromEntries(Object.entries(view()).filter(([name]) => name !== key));
  const ids = [
    "", "release", "a/b", "ab/", "/ab", "Ab/c", "ab/C", "1b/c", "ab/1", "-b/c", "ab/-", "ab/c/d", "ab//c", "a_b/c",
    "ab/c.d", " ab/c", "ab/c ", "ab/c\n", "áb/c", "../ab", `${"a".repeat(41)}/b`, `ab/${"b".repeat(41)}`,
    null, 1, ["ab/c"],
  ];
  const titles = [
    "", " ", "   ", null, 1, ["x"], "x".repeat(LIMITS.appTitleBytes + 1), `${"é".repeat(LIMITS.appTitleBytes / 2)}x`,
  ];
  const texts = [
    "", " ", null, 1, ["x"], "x".repeat(LIMITS.appTextBytes + 1), `${"é".repeat(LIMITS.appTextBytes / 2)}x`,
  ];
  const blocks: Json[] = [
    null, "runs", 1, [], ["runs"], {}, { kind: null }, { kind: "" }, { kind: "Runs" }, { kind: "runs " },
    { kind: "terminal" }, { kind: "html" }, { kind: ["runs"] }, { kind: "runs", text: "x" }, { kind: "runs", id: "r1" },
    { kind: "text" }, { text: "x" }, { ...words("x"), href: "https://example.com" }, { kind: ["text"], text: "x" },
    ...texts.map(words),
  ];
  const views: Json[] = [
    null, "release/today", 1, [], {}, without("id"), without("title"), without("blocks"),
    view({ rev: 1 }), view({ script: "alert(1)" }), view({ url: "file:///etc/hosts" }),
    ...ids.map((id) => view({ id })), ...titles.map((title) => view({ title })),
    ...[null, "runs", {}, [], Array(LIMITS.appBlocks + 1).fill({ kind: "runs" })].map((list) => view({ blocks: list })),
    // One bad block spoils the good one beside it.
    ...blocks.map((block) => view({ blocks: [{ kind: "runs" }, block] })),
  ];
  const answers: [Row[], string?][] = [
    [[]],
    [[good, { ...good, id: "other" }]],
    [[good], "more"],
    [[], "more"],
    [[{ ...good, table: "apps" }]],
    [[{ ...good, id: "Local" }]],
    [[{ ...good, rev: 0 }]],
    [[{ ...good, rev: 2 }]],
    ...[
      {}, { apps: [view()] }, { views: null }, { views: {} }, { views: view() }, { views: "x" }, { views: [] },
      { views: [view()], next: null }, { views: [view()], path: "/tmp" },
    ].map((row): [Row[]] => [[holding(row)]]),
    [[installed(...Array.from({ length: LIMITS.apps + 1 }, (_, at) => view({ id: `release/v${at}` })))]],
    [[installed(view(), view({ title: "Same name" }))]],
    // One bad view spoils the good one beside it.
    ...views.map((bad): [Row[]] => [[installed(view({ id: "good/view" }), bad)]]),
  ];
  for (const [at, [rows, next]] of answers.entries()) {
    const failed = failure(made.apps());
    made.answer(rows, next);
    expect([at, (await failed)?.code]).toEqual([at, "unverified"]);
  }

  // An answer of another kind is no answer either.
  const accepted = failure(made.apps());
  made.host({ t: "accepted", req: made.reads().at(-1)!.req, run: "t1", seq: 1 });
  expect((await accepted).code).toBe("unverified");
  expect(made.views.at(-1)!.status).toBe("online");
  const again = made.apps();
  made.answer([good]);
  expect(await again).toHaveLength(1);
});

test("no control or direction character is accepted", async () => {
  const made = await paired();
  const ranges = [[0, 0x1f], [0x7f, 0x9f], [0x61c, 0x61c], [0x200e, 0x200f], [0x2028, 0x202e], [0x2066, 0x2069]];
  const refused = ranges.flatMap(([from, to]) => Array.from({ length: to! - from! + 1 }, (_, at) => from! + at));
  expect(refused).toHaveLength(79);
  for (const code of refused) {
    const text = `a${String.fromCharCode(code)}b`;
    for (const edits of [{ title: text }, { blocks: [words(text)] }]) {
      const failed = failure(made.apps());
      made.answer([installed(view(edits))]);
      expect([code, (await failed)?.code]).toEqual([code, "unverified"]);
    }
  }
});

test("half a character ends the connection and shows nothing", async () => {
  for (const half of ["\ud83d", "\ude00", "\\ud83d"]) {
    const made = await paired();
    const failed = failure(made.apps());
    const whole = encodeHost({ t: "rows", req: made.reads().at(-1)!.req, rows: [installed(view({ title: "HALF" }))] });
    made.raw(whole.replace("HALF", half));
    expect(await failed).toMatchObject({ code: "offline", uncertain: false });
    expect(made.views.at(-1)).toMatchObject({ status: "offline", apps: false });
  }
});

test("a delegated page is offered nothing and asks for nothing", async () => {
  const made = await paired(APPS, "frame");
  expect(made.views.at(-1)!.status).toBe("online");
  expect((await failure(made.apps())).code).toBe("forbidden");
  expect(made.views.some((shown) => shown.apps)).toBe(false);
  expect(made.reads()).toHaveLength(0);
});

test("a host that does not prove the capability is never asked", async () => {
  const others: Capability[][] = [
    [], [{ id: "repo.read", state: "proven" }], [{ id: "task.history", state: "proven" }],
    [{ id: "studio.views", state: "proven" }],
    ...(["absent", "detected", "configured"] as const).map((state) => [{ id: "studio.apps", state }]),
  ];
  for (const capabilities of others) {
    const made = await paired(capabilities);
    expect(await failure(made.apps())).toMatchObject({ code: "unknown_tag", uncertain: false });
    expect(made.views.some((shown) => shown.apps)).toBe(false);
    expect(made.reads()).toHaveLength(0);
    expect(made.views.at(-1)!.status).toBe("online");
  }
});

test("a page that is catching up offers nothing and drops an answer", async () => {
  const made = await paired();
  const late = failure(made.apps());
  made.host({ t: "resync", reason: "gap" });
  expect(made.offered()).toBe(false);
  made.answer([installed(view())]);
  expect((await late).code).toBe("offline");
  expect((await failure(made.apps())).code).toBe("offline");
  expect(made.reads()).toHaveLength(1);

  made.snapshot("c2", [task(6, 4)]);
  expect(made.offered()).toBe(true);
  const reading = made.apps();
  // Views hold nothing of a task, so the caller decides whether a newer request outdates the answer.
  made.host({ t: "delta", epoch: "e1", from: "c2", to: "c3", changes: [task(7, 5)] });
  made.answer([installed(view())]);
  expect(await reading).toHaveLength(1);
});

test("an answer of an earlier connection is dropped, and nothing is asked again", async () => {
  const made = await paired();
  const waiting = failure(made.apps());
  const old = made.reads().at(-1)!.req;
  made.leave();
  expect(await waiting).toMatchObject({ code: "offline", uncertain: false });
  expect(made.offered()).toBe(false);
  expect((await failure(made.apps())).code).toBe("offline");

  // This answer arrives, and the page joins a host without views before the caller sees it.
  await made.join();
  const late = failure(made.apps());
  made.answer([installed(view())]);
  const joined = made.join([]);
  expect((await late).code).toBe("offline");
  await joined;
  expect(made.offered()).toBe(false);
  expect((await failure(made.apps())).code).toBe("unknown_tag");

  // The first host's answer means nothing to this connection.
  made.answer([installed(view())], undefined, old);
  expect(made.views.at(-1)!.status).toBe("online");
  expect(made.reads()).toHaveLength(2);
});

test("a page that closes drops what it asked for", async () => {
  const waiting = await paired();
  const unanswered = failure(waiting.apps());
  waiting.session.dispose();
  expect((await unanswered).code).toBe("offline");
  expect((await failure(waiting.apps())).code).toBe("offline");

  const made = await paired();
  const late = failure(made.apps());
  made.answer([installed(view())]);
  made.session.dispose();
  expect((await late).code).toBe("offline");
  expect(made.reads()).toHaveLength(1);
});

test("a silent or refusing host ends each question once", async () => {
  const made = await paired();
  const waiting = Array.from({ length: LIMITS.lookups }, () => failure(made.apps()));
  expect((await failure(made.apps())).code).toBe("over_limit");
  expect(made.reads()).toHaveLength(LIMITS.lookups);

  const [first] = made.reads();
  made.host({ t: "refused", req: first!.req, code: "unavailable", detail: "The views could not be read." });
  expect(await waiting[0]).toMatchObject({ code: "unavailable", uncertain: false });
  made.expire();
  for (const silent of waiting.slice(1)) expect((await silent).code).toBe("offline");

  // The late answer belongs to nothing, and the free places can be used again.
  made.answer([installed(view({ title: "Late" }))]);
  expect(made.views.at(-1)!.status).toBe("online");
  const again = made.apps();
  made.answer([installed(view({ title: "Now" }))]);
  expect((await again)[0]!.title).toBe("Now");
});
