import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_COMMANDS, MAX_PEERS, MAX_UNACKED, PRESS_GUARD_MS, StudioServer,
  type Outcome, type PressCommand, type StudioServerOptions, type StudioService, type SubmitCommand, type Transport,
} from "../src/server.ts";
import { TRAY_DETAILS } from "../src/tray.ts";
import {
  MAX_BLOB_BYTES, MAX_BODY_BYTES, PacketReader, canonical, decodeHost, encodeClient, packet,
  type ClientFrame, type HostFrame, type JsonObject, type Row,
} from "../src/wire.ts";

const TOKENS = { web: "w".repeat(43), native: "n".repeat(43) };
const TRANSPORTS = ["web", "native"] as const;
const SUBJECT = "a".repeat(64);
const ASSETS = new Map([
  ["/index.html", "<!doctype html>"], ["/main.mjs", "export {}"], ["/style.css", "body{}"],
  ["/paper/mark.svg", "<svg/>"], ["/paper/Geist.woff2", "font"], ["/app.wasm", "wasm"],
]);

const item = (table: string, id: string, rev = 1, extra: JsonObject = {}): Row =>
  ({ table, id, rev, row: { id, ...extra } });
const deciding = (id: string, rev = 1): Row => item("task", "t1", rev, { decision: { id, subject: SUBJECT } });
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

class Desk implements StudioService {
  epoch = "e1";
  version = 1;
  rows: Row[] = [];
  log: string[] = [];
  blobs = new Map<string, Uint8Array>();
  stored = new Map<string, Outcome>();

  set(...rows: Row[]): void {
    this.rows = rows;
    this.version++;
  }
  view() {
    return { epoch: this.epoch, cursor: `c${this.version}`, rows: this.rows };
  }
  onSubmit = (_: SubmitCommand): Outcome | Promise<Outcome> => ({ ok: true, run: "t1", seq: this.version });
  submit(command: SubmitCommand) {
    this.log.push(`${command.via} ${command.client} ${command.req}`);
    return this.onSubmit(command);
  }
  replay(command: PressCommand) {
    return this.stored.get(command.req) ?? null;
  }
  press(command: PressCommand) {
    this.log.push(`press ${command.req}`);
    const outcome: Outcome = { ok: true, run: "t1", seq: 9 };
    this.stored.set(command.req, outcome);
    this.set(item("task", "t1", 2, { decision: null }));
    return outcome;
  }
  blob = (digest: string): Uint8Array | null | Promise<Uint8Array | null> => this.blobs.get(digest) ?? null;
}

/** Applies publications as strictly as a real client would. */
class Client {
  readonly inbox: HostFrame[] = [];
  readonly closed = Promise.withResolvers<void>();
  readonly write: (text: string) => void;
  socket: Socket | undefined;
  rows = new Map<string, Row>();
  cursor = "";
  publications = 0;
  acks = false;
  #pages: Row[][] = [];
  #arrival = Promise.withResolvers<void>();

  constructor(write: (text: string) => void) {
    this.write = write;
  }
  send(frame: ClientFrame): void {
    this.write(encodeClient(frame));
  }
  hello(token: string, client = "c"): void {
    this.send({ t: "hello", proto: 1, build: "test", client, token });
  }
  submit(req: string): void {
    this.send({ t: "submit", req, tag: "task.stop", payload: {}, expect: { task: "t1", revision: 1 } });
  }
  async press(req: string, decision = "d1", subject = SUBJECT): Promise<string> {
    this.send({ t: "press", req, decision, subject });
    const isReply = (frame: HostFrame) => (frame.t === "accepted" || frame.t === "refused") && frame.req === req;
    await this.until(() => this.inbox.some(isReply));
    const reply = this.inbox.find(isReply);
    return reply?.t === "refused" ? reply.code : "accepted";
  }
  receive(input: string | Uint8Array): void {
    const frame = decodeHost(input);
    this.inbox.push(frame);
    if (frame.t === "snapshot") {
      expect(frame.part).toBe(this.#pages.length);
      this.#pages.push(frame.rows);
      if (frame.part === frame.parts - 1) {
        this.rows = new Map(this.#pages.flat().map((row) => [`${row.table}/${row.id}`, row]));
        this.#pages = [];
        this.#install(frame.cursor);
      }
    } else if (frame.t === "delta") {
      expect(frame.from).toBe(this.cursor);
      for (const { row, ...rest } of frame.changes) {
        const key = `${rest.table}/${rest.id}`;
        if (row === null) expect(this.rows.delete(key)).toBe(true);
        else this.rows.set(key, { ...rest, row });
      }
      this.#install(frame.to);
    }
    const { resolve } = this.#arrival;
    this.#arrival = Promise.withResolvers<void>();
    resolve();
  }
  /** Checks again after every frame. All readers share one signal, so any number can wait at once. */
  async until(done: () => boolean): Promise<void> {
    while (!done()) await this.#arrival.promise;
  }
  /** The server refuses a read as it arrives, so the reply proves it has received everything sent before. */
  async sync(req: string): Promise<void> {
    this.send({ t: "read", req, query: "history", args: {}, limit: 1 });
    await this.until(() => this.inbox.some((frame) => frame.t === "refused" && frame.req === req));
  }
  async next<T extends HostFrame["t"]>(t: T): Promise<Extract<HostFrame, { t: T }>> {
    const matches = (frame: HostFrame): frame is Extract<HostFrame, { t: T }> => frame.t === t;
    await this.until(() => this.inbox.some(matches));
    const frame = this.inbox.find(matches);
    if (frame === undefined) throw new Error("missing frame");
    this.inbox.splice(this.inbox.indexOf(frame), 1);
    return frame;
  }
  #install(cursor: string): void {
    this.cursor = cursor;
    this.publications++;
    if (this.acks) this.send({ t: "ack", cursor });
  }
}

async function boot(desk = new Desk(), extra: Partial<StudioServerOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "s-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const clock = { at: 1_000 };
  const faults: string[] = [];
  const options: StudioServerOptions = {
    service: desk, tokens: TOKENS, socket: join(home, "s"), assets: ASSETS, now: () => clock.at,
    onFault: (where) => { faults.push(where); }, ...extra,
  };
  const server = await StudioServer.start(options);
  cleanups.push(() => server.stop());
  const dial = async (via: Transport): Promise<Client> => {
    if (via === "web") {
      const socket = new WebSocket(`${server.url.replace("http", "ws")}/ws`, { headers: { Origin: server.url } });
      const client = new Client((text) => socket.send(text));
      socket.addEventListener("message", (event) => client.receive(String(event.data)));
      socket.addEventListener("close", () => client.closed.resolve());
      await new Promise((resolve) => socket.addEventListener("open", resolve));
      cleanups.push(() => socket.close());
      return client;
    }
    const socket = connect(options.socket);
    const client = new Client((text) => { socket.write(packet("json", text)); });
    const reader = new PacketReader();
    client.socket = socket;
    socket.on("data", (chunk: Buffer | string) =>
      reader.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk, ({ body }) => client.receive(body)));
    socket.on("error", () => {});
    socket.on("close", () => client.closed.resolve());
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    cleanups.push(() => socket.destroy());
    return client;
  };
  const enter = async (via: Transport, name = "c"): Promise<Client> => {
    const client = await dial(via);
    client.hello(TOKENS[via], name);
    await client.until(() => client.cursor !== "");
    return client;
  };
  return { home, desk, clock, faults, options, server, dial, enter };
}

async function eventually(done: () => boolean): Promise<void> {
  while (!done()) await Bun.sleep(1);
}

test("one frame wakes every reader of the test client", async () => {
  const client = new Client(() => {});
  const refuse = (req: string, code: string) => client.receive(canonical({ t: "refused", req, code, detail: "" }));
  const first = client.press("p1");
  const synced = client.sync("s1");
  const last = client.press("p2");
  refuse("p2", "busy");
  expect(await last).toBe("busy");
  // The other readers woke for that frame and wait again. Now two frames land before either can run.
  refuse("s1", "unknown_tag");
  refuse("p1", "too_soon");
  await synced;
  expect(await first).toBe("too_soon");
});

test("serves only the supplied files to its own origin", async () => {
  const { server } = await boot();
  const page = await fetch(`${server.url}/`);
  expect(await page.text()).toBe("<!doctype html>");
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  expect(page.headers.get("permissions-policy")).toContain("microphone=(self)");
  const policy = page.headers.get("content-security-policy") ?? "";
  expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(policy).not.toContain("unsafe-inline");
  expect(policy).not.toContain("'unsafe-eval'");
  const types = {
    "/index.html": "text/html", "/main.mjs": "text/javascript", "/style.css": "text/css",
    "/paper/mark.svg": "image/svg+xml", "/paper/Geist.woff2": "font/woff2", "/app.wasm": "application/wasm",
  };
  for (const [path, type] of Object.entries(types)) {
    expect((await fetch(server.url + path)).headers.get("content-type")).toStartWith(type);
  }
  const status = async (path: string, init?: RequestInit) => (await fetch(server.url + path, init)).status;
  expect(await status("/server.ts")).toBe(404);
  expect(await status("/", { method: "POST" })).toBe(405);
  expect(await status("/", { headers: { Host: "evil.test" } })).toBe(403);
  expect(await status("/", { headers: { Origin: "http://evil.test" } })).toBe(403);
  expect(await status("/ws")).toBe(403);
  expect(await status("/ws", { headers: { Origin: "http://evil.test" } })).toBe(403);
  expect(await status("/ws?token=x", { headers: { Origin: server.url } })).toBe(403);
  expect(await status("/ws", { headers: { Origin: server.url } })).toBe(426);
});

test("the GPUI page follows the rules of the usual page and never gets a microphone", async () => {
  const types = {
    "/gpui/index.html": "text/html", "/gpui/style.css": "text/css", "/gpui/boot.mjs": "text/javascript",
    "/gpui/studio_browser.js": "text/javascript", "/gpui/studio_browser_bg.wasm": "application/wasm",
  };
  const page = Object.keys(types).map((path): [string, string] => [path, path]);
  const { server } = await boot(new Desk(), { assets: new Map([...ASSETS, ...page]) });
  const headers = async (path: string) => {
    const { "content-type": type, "permissions-policy": policy, date: _, ...rest } =
      Object.fromEntries((await fetch(server.url + path)).headers);
    return { type, policy, rest: { ...rest, "content-length": "" } };
  };
  const usual = { "text/html": await headers("/"), other: await headers("/style.css") };
  expect(usual.other.policy).toBe("microphone=(self), camera=(), display-capture=(), geolocation=()");
  for (const [path, type] of Object.entries(types)) {
    const found = await headers(path);
    expect(found.type).toStartWith(type);
    expect(found.policy).toBe("microphone=(), camera=(), display-capture=(), geolocation=()");
    expect(found.rest).toEqual(type === "text/html" ? usual["text/html"].rest : usual.other.rest);
    expect(await (await fetch(server.url + path)).text()).toBe(path);
    expect((await fetch(server.url + path, { headers: { Origin: "http://evil.test" } })).status).toBe(403);
  }
  for (const path of ["/gpui", "/gpui/", "/gpui/studio_browser.d.ts", "/gpui/ws", "/gpui/main.mjs"]) {
    expect((await fetch(server.url + path)).status).toBe(404);
  }
  // Without the files there is no trace of the page.
  const plain = await boot();
  for (const path of Object.keys(types)) expect((await fetch(plain.server.url + path)).status).toBe(404);
});

for (const via of TRANSPORTS) {
  test(`${via} refuses connections it cannot trust`, async () => {
    const { dial, enter } = await boot();
    const token = TOKENS[via === "web" ? "native" : "web"];
    const wrong = await dial(via);
    wrong.hello(token);
    const refused = await wrong.next("refused");
    expect(refused).toMatchObject({ req: "hello", code: "unauthenticated" });
    expect(JSON.stringify(refused)).not.toContain(token);
    await wrong.closed.promise;

    const newer = await dial(via);
    newer.write(canonical({ t: "hello", proto: 2 }));
    expect((await newer.next("refused")).code).toBe("unsupported_version");
    await newer.closed.promise;

    for (const text of [encodeClient({ t: "ack", cursor: "c1" }), "{ }"]) {
      const client = await dial(via);
      client.write(text);
      await client.closed.promise;
      expect(client.inbox).toEqual([]);
    }
    const twice = await enter(via);
    twice.hello(TOKENS[via]);
    await twice.closed.promise;
  });

  test(`${via} closes a silent connection`, async () => {
    const { dial } = await boot(new Desk(), { helloMs: 20 });
    const client = await dial(via);
    await client.closed.promise;
    expect(client.inbox).toEqual([]);
  });

  test(`${via} sends ordered snapshots, then deltas or a new snapshot`, async () => {
    const desk = new Desk();
    const long = Array.from({ length: 300 }, (_, i) => item("task", `t${i}`, 1, { text: "é".repeat(1_500) }));
    const wide = Array.from({ length: 40 }, (_, i) => item("route", `w${i}`, 1, { list: Array(1_000).fill(i) }));
    desk.rows = [...long, ...wide];
    const { server, enter } = await boot(desk);
    const client = await enter(via);
    expect(client.inbox[0]).toMatchObject({ t: "welcome", epoch: "e1", door: "person" });
    expect(client.inbox.length).toBeGreaterThan(5);
    expect([...client.rows.values()]).toEqual(desk.rows);

    desk.set(...desk.rows.slice(1), item("repo", "r1"));
    server.publish();
    expect((await client.next("delta")).changes).toHaveLength(2);
    expect([...client.rows.values()]).toEqual(desk.rows);

    desk.set(...desk.rows.map((row) => ({ ...row, rev: 2 })));
    server.publish();
    await client.until(() => client.cursor === "c3");
    expect(client.inbox.some((frame) => frame.t === "delta")).toBe(false);
    expect([...client.rows.values()]).toEqual(desk.rows);

    desk.set(item("task", "big", 1, { text: "x".repeat(MAX_BODY_BYTES) }));
    expect(() => server.publish()).toThrow();
    desk.set(item("task", "small"));
    server.publish();
    await client.until(() => client.cursor === "c5");
    expect([...client.rows.values()]).toEqual(desk.rows);
  });
}

test("limits how many peers can connect", async () => {
  const { dial, enter } = await boot();
  for (let i = 0; i < MAX_PEERS; i++) await enter("native");
  const extra = await dial("native");
  await extra.closed.promise;
});

test("a press needs the current acknowledged decision and a pause", async () => {
  const desk = new Desk();
  desk.rows = [deciding("d1")];
  const { server, clock, enter } = await boot(desk);
  const client = await enter("web");
  expect(await client.press("r1")).toBe("stale_subject");
  client.send({ t: "ack", cursor: "never-sent" });
  expect(await client.press("r2")).toBe("stale_subject");
  client.send({ t: "ack", cursor: "c1" });
  expect(await client.press("r3")).toBe("too_soon");
  clock.at += PRESS_GUARD_MS - 1;
  expect(await client.press("r4")).toBe("too_soon");
  clock.at += 1;

  desk.set(deciding("d1"), item("repo", "r1"));
  server.publish();
  await client.next("delta");
  client.send({ t: "ack", cursor: "c1" });
  expect(await client.press("r5")).toBe("stale_subject");
  client.send({ t: "ack", cursor: "c2" });
  expect(await client.press("r6", "d1", "b".repeat(64))).toBe("stale_subject");
  expect(await client.press("r7", "d2")).toBe("stale_subject");
  expect(desk.log).toEqual([]);

  // The pause began when the decision was first acknowledged, not at the latest cursor.
  expect(await client.press("r8")).toBe("accepted");
  await client.next("delta");
  expect(await client.press("r9")).toBe("stale_subject");

  const again = await enter("web");
  expect(await again.press("r8")).toBe("accepted");
  expect(desk.log).toEqual(["press r8"]);
});

test("a press waiting in line is checked on arrival and again before it runs", async () => {
  const desk = new Desk();
  desk.rows = [deciding("d1")];
  const { clock, enter } = await boot(desk);
  let gate = Promise.withResolvers<void>();
  desk.onSubmit = async () => {
    await gate.promise;
    return { ok: true, run: "t1", seq: 1 };
  };
  const client = await enter("native");
  client.submit("s1");
  const early = client.press("p1");
  client.send({ t: "ack", cursor: "c1" });
  await client.sync("arrived1");
  clock.at += PRESS_GUARD_MS;
  gate.resolve();
  expect(await early).toBe("stale_subject");

  gate = Promise.withResolvers<void>();
  client.submit("s2");
  const late = client.press("p2");
  await client.sync("arrived2");
  // p2 has arrived behind s2 while the acknowledged view is still current.
  expect(desk.log).toEqual(["native c s1", "native c s2"]);
  expect(desk.view().cursor).toBe("c1");
  desk.set(deciding("d2", 2));
  gate.resolve();
  expect(await late).toBe("stale_subject");
  expect(desk.log).toEqual(["native c s1", "native c s2"]);

  // The same wait without a change is accepted, so only the change refused p2.
  client.send({ t: "ack", cursor: "c2" });
  await client.sync("seen2");
  clock.at += PRESS_GUARD_MS;
  gate = Promise.withResolvers<void>();
  client.submit("s3");
  const valid = client.press("p3", "d2");
  await client.sync("arrived3");
  expect(desk.log).toEqual(["native c s1", "native c s2", "native c s3"]);
  gate.resolve();
  expect(await valid).toBe("accepted");
  expect(desk.log).toEqual(["native c s1", "native c s2", "native c s3", "press p3"]);
});

test("runs one peer's commands in order and hides internal errors", async () => {
  const { desk, faults, enter } = await boot();
  const client = await enter("web", "laptop");
  let active = 0;
  let overlapped = false;
  desk.onSubmit = async ({ req }) => {
    overlapped ||= ++active > 1;
    await Bun.sleep(req === "r1" ? 20 : 0);
    active--;
    return { ok: true, run: req, seq: 1 };
  };
  for (const req of ["r1", "r2", "r3"]) client.submit(req);
  for (const req of ["r1", "r2", "r3"]) expect((await client.next("accepted")).run).toBe(req);
  expect(overlapped).toBe(false);
  expect(desk.log).toEqual(["web laptop r1", "web laptop r2", "web laptop r3"]);

  const attempt = async (req: string, act: () => Outcome) => {
    desk.onSubmit = act;
    client.submit(req);
    return client.next("refused");
  };
  const known = await attempt("r4", () => { throw Object.assign(new Error("/private/path"), { code: "busy" }); });
  const unknown = await attempt("r5", () => { throw new Error("/private/path"); });
  const internal = await attempt("r6", () => ({ ok: false, code: "bad_context" }));
  expect([known.code, unknown.code, internal.code]).toEqual(["busy", "unavailable", "unavailable"]);
  expect(JSON.stringify([known, unknown, internal])).not.toContain("private");
  expect(faults).toEqual(["command", "command"]);

  const gate = Promise.withResolvers<Outcome>();
  desk.onSubmit = () => gate.promise;
  for (let i = 0; i <= MAX_COMMANDS; i++) client.submit(`q${i}`);
  expect(await client.next("refused")).toMatchObject({ req: `q${MAX_COMMANDS}`, code: "over_limit" });
  gate.resolve({ ok: true, run: "t1", seq: 1 });
});

test("a refused attachment keeps its code and says what the person can do", async () => {
  const { desk, enter, faults } = await boot();
  for (const via of TRANSPORTS) {
    const client = await enter(via);
    for (const [code, detail] of Object.entries(TRAY_DETAILS)) {
      desk.onSubmit = () => ({ ok: false, code });
      client.submit(code);
      expect(await client.next("refused")).toEqual({ t: "refused", req: code, code, detail });
    }
  }
  // The person caused these and can change them, so none of them is a fault of the host.
  expect(faults).toEqual([]);
});

test("serves verified blobs by offset", async () => {
  const { desk, enter } = await boot();
  const bytes = crypto.getRandomValues(new Uint8Array(60_000));
  const digest = sha(bytes);
  const damaged = "c".repeat(64);
  const empty = new Uint8Array();
  desk.blobs.set(digest, bytes).set(damaged, bytes).set(sha(empty), empty);
  const client = await enter("native");
  const ask = (req: string, wanted: string, offset: number, length = 25_000) =>
    client.send({ t: "blob", req, digest: wanted, offset, length });
  const parts: Buffer[] = [];
  for (const offset of [0, 25_000, 50_000]) {
    ask(`b${offset}`, digest, offset);
    const part = await client.next("blobPart");
    expect(part).toMatchObject({ req: `b${offset}`, offset, last: offset === 50_000 });
    parts.push(Buffer.from(part.bytes, "base64"));
  }
  expect(sha(Buffer.concat(parts))).toBe(digest);
  ask("empty", sha(empty), 0, MAX_BLOB_BYTES);
  expect(await client.next("blobPart")).toMatchObject({ bytes: "", last: true });
  ask("past", digest, bytes.length + 1);
  expect((await client.next("refused")).code).toBe("invalid_payload");
  ask("missing", "d".repeat(64), 0);
  expect((await client.next("refused")).code).toBe("not_found");
  ask("damaged", damaged, 0);
  expect((await client.next("refused")).code).toBe("unavailable");
});

test("a slow peer skips ahead without holding up others", async () => {
  const { desk, server, enter } = await boot();
  const slow = await enter("native", "slow");
  const quick = await enter("web", "quick");
  slow.socket?.pause();
  quick.acks = true;
  for (let i = 1; i <= 60; i++) {
    desk.set(item("task", "t1", i, { text: String(i).padEnd(200_000, "x") }));
    server.publish();
  }
  const { cursor } = desk.view();
  await quick.until(() => quick.cursor === cursor);
  slow.acks = true;
  slow.socket?.resume();
  await slow.until(() => slow.cursor === cursor);
  expect(slow.publications).toBeLessThanOrEqual(MAX_UNACKED + 1);
  expect([...slow.rows.values()]).toEqual(desk.rows);
});

test("a started command commits after its peer disconnects", async () => {
  const { desk, enter } = await boot();
  const watcher = await enter("web", "watcher");
  const leaving = await enter("native", "leaving");
  const gate = Promise.withResolvers<void>();
  desk.onSubmit = async () => {
    await gate.promise;
    desk.set(item("task", "t1"));
    return { ok: true, run: "t1", seq: 2 };
  };
  leaving.submit("r1");
  await eventually(() => desk.log.length === 1);
  leaving.socket?.destroy();
  await leaving.closed.promise;
  gate.resolve();
  await watcher.next("delta");
  expect(watcher.rows.has("task/t1")).toBe(true);
});

test("stops promptly during a stuck blob read and cleans up", async () => {
  const { desk, server, options, enter } = await boot();
  const client = await enter("native");
  let reading = false;
  desk.blob = () => {
    reading = true;
    return new Promise(() => {});
  };
  client.send({ t: "blob", req: "b1", digest: SUBJECT, offset: 0, length: 1 });
  await eventually(() => reading);
  const winner = await Promise.race([server.stop().then(() => "stopped"), Bun.sleep(1_000).then(() => "late")]);
  expect(winner).toBe("stopped");
  await client.closed.promise;
  expect(existsSync(options.socket)).toBe(false);
  expect(await fetch(server.url).then(() => "served", () => "gone")).toBe("gone");
  server.publish();
  await server.stop();
});

test("keeps whatever already occupies the socket path", async () => {
  const { home, options, enter } = await boot();
  const fails = (socket: string) => StudioServer.start({ ...options, socket }).then(() => false, () => true);
  expect(statSync(options.socket).mode & 0o777).toBe(0o600);
  expect(await fails(options.socket)).toBe(true);
  await enter("native");

  const file = join(home, "kept");
  writeFileSync(file, "mine");
  expect(await fails(file)).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("mine");

  const open = join(home, "open");
  mkdirSync(open);
  chmodSync(open, 0o755);
  expect(await fails(join(open, "s"))).toBe(true);
  expect(await fails("relative")).toBe(true);
});
