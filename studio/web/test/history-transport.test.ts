// Reads earlier requests through a session. Every frame crosses the wire encoding in both directions.
import { expect, test } from "bun:test";
import { taskRow, type Task } from "../../host/src/domain.ts";
import {
  canonical, decodeClient, encodeHost,
  type Capability, type Change, type HostFrame, type JsonObject, type Row,
} from "../../host/src/wire.ts";
import { LIMITS, Session, type View } from "../session.ts";

const TOKEN = "pairing-token-0123456789";
const BASE = "0123456789abcdef0123456789abcdef01234567";
const HISTORY: Capability[] = [{ id: "task.history", state: "proven" }];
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
const kept = (revision: number, text: string, id = "t1"): Row =>
  ({ table: "request", id, rev: revision, row: { revision, text } });

/** A page that shows task t1 at revision 3. The test plays the host. */
async function paired(capabilities = HISTORY, door: "person" | "frame" = "person") {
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
  session.port.subscribe((view) => void views.push(view));
  const host = (frame: HostFrame) => socket.onmessage?.({ data: encodeHost(frame) });
  const join = async () => {
    const done = session.port.connect(TOKEN);
    socket.onopen();
    host({ t: "welcome", proto: 1, epoch: "e1", door, capabilities });
    host({ t: "snapshot", epoch: "e1", cursor: "c1", part: 0, parts: 1, rows: [task(5, 3)] });
    await done;
  };
  await join();
  const reads = () => sent.map((text) => decodeClient(text)).filter((frame) => frame.t === "read");
  return {
    port: session.port, sent, stored, reports, views, host, join, reads,
    request: (revision: number, id = "t1") => session.port.request!(id, revision),
    answer: (rows: Row[], next?: string, req = reads().at(-1)!.req) =>
      host(next === undefined ? { t: "rows", req, rows } : { t: "rows", req, rows, next }),
    change: (from: string, to: string, row: Row | null) => {
      const change: Change = row ?? { table: "task", id: "t1", rev: 9, row: null };
      host({ t: "delta", epoch: "e1", from, to, changes: [change] });
    },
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

test("an earlier request arrives through canonical frames, and only once a person asks", async () => {
  const made = await paired();
  made.change("c1", "c2", task(6, 4));
  expect(made.reads()).toHaveLength(0);

  const reading = made.request(2);
  expect(made.reads()).toHaveLength(1);
  expect(made.sent.at(-1)).toBe(canonical({
    t: "read", req: made.reads()[0]!.req, query: "task.request", args: { task: "t1", revision: 2 }, limit: 1,
  }));
  const text = "<img src=x onerror=alert(1)> \u202eslugs\0\n\tcafé ";
  made.answer([kept(2, text)]);
  expect(await reading).toBe(text);

  // The host knows this revision and no longer keeps its text, which is not a failure.
  const dropped = made.request(1);
  made.answer([]);
  expect(await dropped).toBeNull();

  // The current request and the largest one arrive the same way.
  for (const whole of ["x".repeat(LIMITS.requestBytes), "é".repeat(LIMITS.requestBytes / 2), "\u0085"]) {
    const current = made.request(4);
    made.answer([kept(4, whole)]);
    expect(await current).toBe(whole);
  }
  expect(made.reads()).toHaveLength(5);
});

test("the text reaches only the caller", async () => {
  const made = await paired();
  const [views, sent] = [made.views.length, made.sent.length];
  const reading = made.request(2);
  made.answer([kept(2, "private words")]);
  expect(await reading).toBe("private words");
  const broken = failure(made.request(2));
  made.answer([kept(1, "private words")]);
  const error = await broken;
  expect(error.code).toBe("unverified");
  expect(`${error.message} ${error.stack}`).not.toContain("private words");

  // Nothing was published, stored, reported or sent back. The two questions are all that left.
  expect(made.views).toHaveLength(views);
  expect(made.reports).toHaveLength(0);
  expect(made.stored.size).toBe(0);
  expect(made.port.draft("task/t1")).toBeNull();
  expect(made.sent).toHaveLength(sent + 2);
  expect(made.sent.join()).not.toContain("private words");
});

test("answers in another order reach the question that asked", async () => {
  const made = await paired();
  const [one, two] = [made.request(1), made.request(2)];
  const [first, second] = made.reads();
  made.answer([kept(2, "two")], undefined, second!.req);
  made.answer([kept(1, "one")], undefined, first!.req);
  expect(await Promise.all([one, two])).toEqual(["one", "two"]);
});

test("an answer that breaks the contract is dropped whole", async () => {
  const made = await paired();
  const good = kept(2, "x");
  const damaged: JsonObject[] = [
    {}, { text: "x" }, { revision: 2 }, { revision: 3, text: "x" }, { revision: "2", text: "x" },
    { revision: null, text: "x" }, { revision: 2, text: null }, { revision: 2, text: ["x"] },
    { revision: 2, text: "x", at: 1 }, { revision: 2, body: "x" },
    { revision: 2, text: "" }, { revision: 2, text: " \ufeff\u2028\n" },
    { revision: 2, text: "x".repeat(LIMITS.requestBytes + 1) },
    { revision: 2, text: `${"é".repeat(LIMITS.requestBytes / 2)}x` },
  ];
  const answers: [Row[], string?][] = [
    [[good, kept(2, "x", "t2")]],
    [[good], "more"],
    [[], "more"],
    // Complete rows that answer another question.
    [[kept(1, "x")]],
    [[kept(2, "x", "t2")]],
    [[{ ...good, table: "task" }]],
    [[{ ...good, id: "T1" }]],
    [[{ ...good, rev: 0 }]],
    [[{ ...good, rev: 3 }]],
    ...damaged.map((row): [Row[]] => [[{ ...good, row }]]),
  ];
  for (const [at, [rows, next]] of answers.entries()) {
    const failed = failure(made.request(2));
    made.answer(rows, next);
    expect([at, (await failed)?.code]).toEqual([at, "unverified"]);
  }

  // An answer of another kind is no answer either.
  const accepted = failure(made.request(2));
  made.host({ t: "accepted", req: made.reads().at(-1)!.req, run: "t1", seq: 1 });
  expect((await accepted).code).toBe("unverified");
  expect(made.views.at(-1)!.status).toBe("online");
  const again = made.request(2);
  made.answer([good]);
  expect(await again).toBe("x");
});

test("a request that breaks the rules never leaves the page", async () => {
  const made = await paired();
  const count = made.sent.length;
  for (const revision of [0, -0, -1, 1.5, NaN, Infinity, 2 ** 53]) {
    expect((await failure(made.request(revision))).code).toBe("invalid_payload");
  }
  expect((await failure(made.request(4))).code).toBe("not_found");
  expect((await failure(made.request(1, "t2"))).code).toBe("not_found");
  expect((await failure(made.request(1, ""))).code).toBe("not_found");
  expect(made.sent).toHaveLength(count);

  const frame = await paired(HISTORY, "frame");
  expect((await failure(frame.request(1))).code).toBe("forbidden");
  expect(frame.reads()).toHaveLength(0);
});

test("a host that does not prove the capability is never asked", async () => {
  const others: Capability[][] = [
    [], [{ id: "repo.read", state: "proven" }], [{ id: "task.request", state: "proven" }],
    ...(["absent", "detected", "configured"] as const).map((state) => [{ id: "task.history", state }]),
  ];
  for (const capabilities of others) {
    const made = await paired(capabilities);
    expect(await failure(made.request(1))).toMatchObject({ code: "unknown_tag", uncertain: false });
    expect(made.reads()).toHaveLength(0);
    expect(made.views.at(-1)!.status).toBe("online");
  }
});

test("a newer request leaves an earlier one valid, and a task that is gone does not", async () => {
  const made = await paired();
  const early = made.request(2);
  made.change("c1", "c2", task(6, 4));
  made.answer([kept(2, "x")]);
  expect(await early).toBe("x");

  const removed = failure(made.request(2));
  made.change("c2", "c3", null);
  made.answer([kept(2, "x")]);
  expect((await removed).code).toBe("not_found");

  // A fresh copy can also list the task without the revision that was asked for.
  made.change("c3", "c4", task(7, 2));
  const older = failure(made.request(2));
  made.host({ t: "snapshot", epoch: "e1", cursor: "c5", part: 0, parts: 1, rows: [task(5, 1)] });
  made.answer([]);
  expect((await older).code).toBe("not_found");
});

test("an answer of an earlier connection is dropped, and nothing is asked again", async () => {
  const made = await paired();
  const waiting = failure(made.request(1));
  made.leave();
  expect(await waiting).toMatchObject({ code: "offline", uncertain: false });
  expect((await failure(made.request(1))).code).toBe("offline");

  // This answer arrives, and the page joins another host before the caller sees it.
  await made.join();
  const late = failure(made.request(2));
  made.answer([kept(2, "x")]);
  const joined = made.join();
  expect((await late).code).toBe("offline");
  await joined;
  expect(made.reads()).toHaveLength(2);
});

test("a silent or refusing host ends each question once", async () => {
  const made = await paired();
  const waiting = Array.from({ length: LIMITS.lookups }, () => failure(made.request(1)));
  expect((await failure(made.request(1))).code).toBe("over_limit");
  expect(made.reads()).toHaveLength(LIMITS.lookups);

  const [first] = made.reads();
  made.host({ t: "refused", req: first!.req, code: "not_found", detail: "That is no longer on this host." });
  expect(await waiting[0]).toMatchObject({ code: "not_found", uncertain: false });
  made.expire();
  for (const silent of waiting.slice(1)) expect((await silent).code).toBe("offline");

  // The late answer belongs to nothing, and the free places can be used again.
  made.answer([kept(1, "late")]);
  expect(made.views.at(-1)!.status).toBe("online");
  const again = made.request(1);
  made.answer([kept(1, "now")]);
  expect(await again).toBe("now");
});
