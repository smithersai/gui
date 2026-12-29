// Reads committed files through a session. Every frame crosses the wire encoding in both directions.
import { expect, test } from "bun:test";
import { canonical, decodeClient, encodeHost, type HostFrame, type Row } from "../../host/src/wire.ts";
import { LIMITS, Session, type SocketLike } from "../session.ts";

const TOKEN = "pairing-token-0123456789";
const BASE = "0123456789abcdef0123456789abcdef01234567";
const MOVED = "89abcdef0123456789abcdef0123456789abcdef";
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const failure = (promise: Promise<unknown>): Promise<any> => promise.then(() => null, (error) => error);

const repo = (base = BASE, ready = true, rev = 1): Row => ({
  table: "repo", id: "orchard", rev, row: {
    id: "orchard", name: "Orchard", base, branch: "main", excluded: 0, where: "This Mac", ready, reason: null,
  },
});
const fileRow = (path: string): Row => ({ table: "file", id: sha(path), rev: 1, row: { path } });
const sourceRow = (path: string, text: string): Row => ({ table: "source", id: sha(path), rev: 1, row: { path, text } });
const greeting = (door: "person" | "frame" = "person"): HostFrame[] => [
  { t: "welcome", proto: 1, epoch: "e1", door, capabilities: [{ id: "repo.read", state: "proven" }] },
  { t: "snapshot", epoch: "e1", cursor: "c1", part: 0, parts: 1, rows: [repo()] },
];

function open(origin: string, connect: (url: string) => SocketLike, later: (work: () => void, ms: number) => () => void) {
  return new Session({
    origin, open: connect, storage: null, tab: null, later, report: () => {},
    voice: {
      view: { state: "off", reason: null, partial: "", seconds: 0 },
      onchange: () => {}, allowMic: async () => {}, dictate: async () => "", stop: () => {},
    },
  });
}

async function paired(door: "person" | "frame" = "person") {
  const sent: string[] = [];
  const jobs = new Set<{ work: () => void; ms: number }>();
  const socket: any = {
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send: (text: string) => void sent.push(text), close: () => {},
  };
  const session = open("http://127.0.0.1:4000", () => socket, (work, ms) => {
    const job = { work, ms };
    jobs.add(job);
    return () => void jobs.delete(job);
  });
  let status = "";
  session.port.subscribe((view) => { status = view.status; });
  const host = (frame: HostFrame) => socket.onmessage?.({ data: encodeHost(frame) });
  const done = session.port.connect(TOKEN);
  socket.onopen();
  for (const frame of greeting(door)) host(frame);
  await done;
  const reads = () => sent.map((text) => decodeClient(text)).filter((frame) => frame.t === "read");
  return {
    port: session.port, sent, socket, host, reads,
    status: () => status,
    files: (filter = "", base = BASE, id = "orchard") => session.port.files!(id, base, filter),
    source: (path: string, base = BASE) => session.port.source!("orchard", base, path),
    answer: (rows: Row[], next?: string) => {
      const { req } = reads().at(-1)!;
      host(next === undefined ? { t: "rows", req, rows } : { t: "rows", req, rows, next });
    },
    /** Runs every reply deadline that is still waiting. */
    expire: () => {
      for (const job of [...jobs].filter(({ ms }) => ms === LIMITS.replyMs)) {
        jobs.delete(job);
        job.work();
      }
    },
  };
}

test("a listing and a file arrive through canonical frames", async () => {
  const made = await paired();
  const listing = made.files("SRC/");
  const [read] = made.reads();
  expect(made.sent.at(-1)).toBe(canonical({
    t: "read", req: read!.req, query: "repo.files", args: { repo: "orchard", base: BASE, filter: "SRC/" }, limit: 100,
  }));
  made.answer([fileRow("src/a.ts"), fileRow("src/café.ts")], "more");
  expect(await listing).toEqual({ paths: ["src/a.ts", "src/café.ts"], more: true });

  const reading = made.source("src/a.ts");
  expect(made.sent.at(-1)).toBe(canonical({
    t: "read", req: made.reads()[1]!.req, query: "repo.text",
    args: { repo: "orchard", base: BASE, path: "src/a.ts" }, limit: 1,
  }));
  made.answer([sourceRow("src/a.ts", "export const a = 1\n\t// é\n")]);
  expect(await reading).toBe("export const a = 1\n\t// é\n");

  const none = made.files("zzz");
  made.answer([]);
  expect(await none).toEqual({ paths: [], more: false });
  const empty = made.source("empty.ts");
  made.answer([sourceRow("empty.ts", "")]);
  expect(await empty).toBe("");
});

test("answers in another order reach the question that asked", async () => {
  const made = await paired();
  const [one, two] = [made.source("a.ts"), made.source("b.ts")];
  const [first, second] = made.reads();
  made.host({ t: "rows", req: second!.req, rows: [sourceRow("b.ts", "b")] });
  made.host({ t: "rows", req: first!.req, rows: [sourceRow("a.ts", "a")] });
  expect(await Promise.all([one, two])).toEqual(["a", "b"]);
});

test("an answer that breaks the contract is dropped whole", async () => {
  const made = await paired();
  const good = "src/a.ts";
  const long = "x".repeat(LIMITS.pathBytes + 1);
  const large = "x".repeat(LIMITS.sourceBytes + 1);
  const many = Array.from({ length: LIMITS.paths + 1 }, (_, index) => fileRow(`src/${index}.ts`));
  const unsafe = [
    "", "/a.ts", "../a.ts", "src/./a.ts", "src//a.ts", "src/", "src\\a.ts", "C:a.ts", "a\nb.ts", "a\u202est.ts", long,
  ];
  const listings: [Row[], string?][] = [
    [many],
    [[fileRow(good)], "c2"],
    [[sourceRow(good, "x")]],
    ...unsafe.map((path): [Row[]] => [[fileRow(good), fileRow(path)]]),
    [[{ ...fileRow(good), id: sha("src/b.ts") }]],
    [[{ ...fileRow(good), rev: 2 }]],
    [[{ ...fileRow(good), row: { path: good, size: 1 } }]],
    [[{ ...fileRow(good), row: { path: 1 } }]],
    [[{ ...fileRow(good), row: {} }]],
  ];
  for (const [rows, next] of listings) {
    const failed = failure(made.files());
    made.answer(rows, next);
    expect((await failed)?.code).toBe("unverified");
  }
  const whole = sourceRow(good, "x");
  const sources: [Row[], string?][] = [
    [[]],
    [[whole, sourceRow("src/b.ts", "x")]],
    [[whole], "more"],
    [[fileRow(good)]],
    [[sourceRow("src/b.ts", "x")]],
    [[sourceRow(good, "a\0b")]],
    [[sourceRow(good, large)]],
    [[{ ...whole, rev: 0 }]],
    [[{ ...whole, row: { path: good } }]],
    [[{ ...whole, row: { path: good, text: null } }]],
    [[{ ...whole, row: { path: good, text: "x", mode: 1 } }]],
  ];
  for (const [rows, next] of sources) {
    const failed = failure(made.source(good));
    made.answer(rows, next);
    expect((await failed)?.code).toBe("unverified");
  }
  expect(made.status()).toBe("online");

  // The largest file and path still arrive.
  const most = made.source(long.slice(1));
  made.answer([sourceRow(long.slice(1), large.slice(1))]);
  expect(await most).toHaveLength(LIMITS.sourceBytes);
});

test("an answer for a commit that the repository left is dropped", async () => {
  const made = await paired();
  const late = failure(made.source("a.ts"));
  made.host({ t: "delta", epoch: "e1", from: "c1", to: "c2", changes: [repo(MOVED, true, 2)] });
  made.answer([sourceRow("a.ts", "x")]);
  expect((await late).code).toBe("stale_subject");

  const count = made.sent.length;
  expect((await failure(made.files())).code).toBe("stale_subject");
  expect(made.sent).toHaveLength(count);

  const paused = failure(made.source("a.ts", MOVED));
  made.host({ t: "delta", epoch: "e1", from: "c2", to: "c3", changes: [repo(MOVED, false, 3)] });
  made.answer([sourceRow("a.ts", "x")]);
  expect((await paused).code).toBe("unavailable");
});

test("a request that breaks the rules never leaves the page", async () => {
  const made = await paired();
  const count = made.sent.length;
  for (const [attempt, code] of [
    [() => made.files("é".repeat(81)), "over_limit"],
    [() => made.files("\ud800"), "invalid_payload"],
    [() => made.files("", BASE, "other"), "unavailable"],
    [() => made.files("", MOVED), "stale_subject"],
    [() => made.source("../secrets"), "invalid_payload"],
    [() => made.source(""), "invalid_payload"],
  ] as const) {
    expect((await failure(attempt())).code).toBe(code);
  }
  expect(made.sent).toHaveLength(count);

  const frame = await paired("frame");
  expect((await failure(frame.files())).code).toBe("forbidden");
  expect(frame.reads()).toHaveLength(0);
});

test("only a few lookups wait at once, and each one ends once", async () => {
  const made = await paired();
  const waiting = Array.from({ length: LIMITS.lookups }, () => failure(made.files()));
  expect((await failure(made.files())).code).toBe("over_limit");
  expect(made.reads()).toHaveLength(LIMITS.lookups);

  // An older host refuses, and the free place can be used again.
  const { req } = made.reads()[0]!;
  const refused: HostFrame = { t: "refused", req, code: "unknown_tag", detail: "This host does not support that request." };
  made.host(refused);
  expect(await waiting[0]).toMatchObject({ code: "unknown_tag", uncertain: false });
  made.host(refused);
  expect(made.status()).toBe("online");
  const next = failure(made.files());
  expect(made.reads()).toHaveLength(LIMITS.lookups + 1);

  // Leaving the host ends all the others, and nothing is asked again.
  made.socket.onclose();
  for (const lost of [...waiting.slice(1), next]) {
    expect(await lost).toMatchObject({ code: "offline", uncertain: false });
  }
  expect((await failure(made.files())).code).toBe("offline");
  expect(made.reads()).toHaveLength(LIMITS.lookups + 1);
});

test("a silent host costs one deadline, and its late answer changes nothing", async () => {
  const made = await paired();
  const silent = failure(made.source("a.ts"));
  made.expire();
  expect((await silent).code).toBe("offline");
  made.answer([sourceRow("a.ts", "late")]);
  expect(made.status()).toBe("online");
  const again = made.source("a.ts");
  made.answer([sourceRow("a.ts", "now")]);
  expect(await again).toBe("now");
});

test("a lookup works over a real socket, and a host that leaves ends it", async () => {
  const text = "const a = 1\n".repeat(10_000);
  const asked: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => server.upgrade(request) ? undefined : new Response("No", { status: 400 }),
    websocket: {
      message(socket, data) {
        const frame = decodeClient(String(data));
        if (frame.t === "hello") for (const reply of greeting()) socket.send(encodeHost(reply));
        if (frame.t !== "read") return;
        asked.push([frame.query, frame.args, frame.limit]);
        if (frame.query === "repo.files") socket.close();
        else socket.send(encodeHost({ t: "rows", req: frame.req, rows: [sourceRow("src/a.ts", text)] }));
      },
    },
  });
  const session = open(`http://127.0.0.1:${server.port}`, (url) => new WebSocket(url), (work, ms) => {
    const timer = setTimeout(work, ms);
    return () => clearTimeout(timer);
  });
  try {
    await session.port.connect(TOKEN);
    expect(await session.port.source!("orchard", BASE, "src/a.ts")).toBe(text);
    expect((await failure(session.port.files!("orchard", BASE, "src"))).code).toBe("offline");
    expect(asked).toEqual([
      ["repo.text", { repo: "orchard", base: BASE, path: "src/a.ts" }, 1],
      ["repo.files", { repo: "orchard", base: BASE, filter: "src" }, 100],
    ]);
  } finally {
    session.dispose();
    await server.stop(true);
  }
});
