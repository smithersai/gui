// Loopback host for one person. PROTOCOL.md defines the frames and StudioService owns all meaning.
//
// Browsers use ws://127.0.0.1:<port>/ws and native apps use a private Unix socket, each with its own
// token. Every peer acts as the person, so an agent, MCP client or subapp must never receive a token.

import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server as NativeServer, type Socket } from "node:net";
import { dirname, extname, isAbsolute } from "node:path";
import { HOLD_DETAILS } from "./proposal-hold.ts";
import { TRAY_DETAILS } from "./tray.ts";
import {
  AUDIO_CAPABILITY, HELLO_REQUEST, MAX_BODY_BYTES, MAX_ITEMS, MAX_VALUES, PROTO, PacketReader, WireError,
  decodeClient, encodeHost, packet,
  type Capability, type Change, type ClientFrame, type ClientId, type DecisionId, type Digest, type Json,
  type RefusalCode, type RequestId, type Row, type Subject,
} from "./wire.ts";

export const LOOPBACK = "127.0.0.1";
export const MAX_PEERS = 16;
export const HELLO_MS = 5_000;
export const PRESS_GUARD_MS = 400;
export const STOP_GRACE_MS = 2_000;
/** Commands, blob reads and queries that one peer may have waiting. */
export const MAX_COMMANDS = 32;
export const MAX_BLOB_READS = 8;
export const MAX_READS = 8;
/** A peer this many publications behind gets only the newest state once it acknowledges. */
export const MAX_UNACKED = 16;
export const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
export const MAX_STORED_BLOB_BYTES = 16 * 1024 * 1024;
/** Small enough that a snapshot always stays below the wire limit on parts. */
export const MAX_PROJECTION_BYTES = 32 * 1024 * 1024;

const LINGER_MS = 1_000;
const MIN_SECRET_LENGTH = 32;
const MAX_SOCKET_PATH_BYTES = 103;
const MAX_REQUEST_BYTES = 1_024;
const TOMBSTONE_BYTES = 256;
const TOMBSTONE_VALUES = 5;
// The rest of a frame holds its envelope.
const PAGE_BYTES = MAX_BODY_BYTES - 2_048;
const PAGE_VALUES = MAX_VALUES - 16;

export type Transport = "web" | "native";

/**
 * Everything the person may see. Returned rows are never mutated, and unchanged rows should keep their
 * identity. A cursor names one state and is never reused within an epoch.
 */
export type Projection = { epoch: string; cursor: string; rows: readonly Row[] };

/** Requests are identified by all three fields together. */
export type Caller = { via: Transport; client: ClientId; req: RequestId };
export type SubmitCommand = Caller & { tag: string; payload: Json; expect?: Subject };
export type PressCommand = Caller & { decision: DecisionId; subject: Digest };
export type Outcome = { ok: true; run: string; seq: number } | { ok: false; code: RefusalCode };

/** Supplied by the application for the one authenticated person. Any method may throw StudioRefusal. */
export interface StudioService {
  view(): Projection;
  /** Validates and commits. A repeated request returns its stored outcome. */
  submit(command: SubmitCommand): Outcome | Promise<Outcome>;
  /** The stored outcome of a repeated press, or null for a new one. It changes nothing. */
  replay(command: PressCommand): Outcome | null | Promise<Outcome | null>;
  /** Called right after the server's own checks. It must still recompute the subject. */
  press(command: PressCommand): Outcome | Promise<Outcome>;
  /** Returns null unless this person has been granted the digest. The bytes are never mutated. */
  blob(digest: Digest, signal: AbortSignal): Uint8Array | null | Promise<Uint8Array | null>;
}

export type ReadRequest = { query: string; args: Json; limit: number };
/** `next` is absent when nothing was left out. */
export type Page = { rows: Row[]; next?: string };

/** Answers `read` frames of the one authenticated person. It changes nothing. */
export interface StudioReader {
  /** Announced as proven in `welcome`. */
  readonly capability: string;
  /** Validates `args` itself. Returns null for a query it does not know and may throw StudioRefusal. */
  read(request: ReadRequest, signal: AbortSignal): Promise<Page | null>;
}

export type Fault = "view" | "command" | "read" | "blob" | "transport";

export type StudioServerOptions = {
  service: StudioService;
  /** Without one, every query is refused as unknown. */
  reader?: StudioReader;
  /** Two different random values of at least 32 characters. */
  tokens: Record<Transport, string>;
  /** Absolute path in a directory that only this user can open. */
  socket: string;
  /** Zero or absent picks a free port. */
  port?: number;
  /** Complete list of served files, keyed by paths such as /main.mjs. */
  assets: ReadonlyMap<string, string | Uint8Array>;
  capabilities?: Capability[];
  /** Monotonic milliseconds. */
  now?: () => number;
  helloMs?: number;
  /** Receives unexpected errors, which are never sent to a peer. It must not throw. */
  onFault?: (where: Fault, error: unknown) => void;
};

const REFUSALS = {
  unauthenticated: "This connection could not be verified.",
  unsupported_version: "This app and its host are different versions.",
  forbidden: "That is not allowed from here.",
  unknown_tag: "This host does not support that request.",
  invalid_payload: "That request is not valid.",
  identity_conflict: "That request was already used for something else.",
  stale_subject: "This changed since you last saw it. Look again before you continue.",
  too_soon: "This just appeared. Look it over, then confirm.",
  not_found: "That is no longer available.",
  over_limit: "Too much is waiting. Try again shortly.",
  unavailable: "The host could not finish this. Try again.",
  disk_full: "This disk is full, so nothing was recorded. Free some space, then try again.",
  task_exists: "That task already exists.",
  plan_mismatch: "That repository, base or route is not available.",
  outcome_unknown: "An earlier run has an unknown outcome, so new work must wait.",
  busy: "Work is still running. Wait for it to end.",
  stopped: "This task was stopped. Revise it to continue.",
  nothing_running: "Nothing is running.",
  nothing_to_check: "There is nothing to check again.",
  no_candidate: "There is no finished change yet.",
  already_applied: "This change already has a branch.",
  proof_failed: "A required check or review failed.",
  proof_missing: "A required check or review has no result yet.",
  decision_open: "Another decision is already open.",
  decision_closed: "That decision is closed.",
  queue_pending: "A follow-up already waits on this task. Remove it before you change anything else.",
  ...TRAY_DETAILS,
  ...HOLD_DETAILS,
} as const;
type KnownCode = keyof typeof REFUSALS;

/** A refusal the person may see. Codes this server does not know are reported as unavailable. */
export class StudioRefusal extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode) {
    super(code);
    this.name = "StudioRefusal";
    this.code = code;
  }
}

function knownCode(error: unknown): KnownCode | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const { code } = error;
  return typeof code === "string" && Object.hasOwn(REFUSALS, code) ? (code as KnownCode) : undefined;
}

const refusal = (req: RequestId, code: KnownCode): string =>
  encodeHost({ t: "refused", req, code, detail: REFUSALS[code] });

const sha256 = (data: string | Uint8Array): Buffer => createHash("sha256").update(data).digest();

type Sized<T> = { item: T; bytes: number; values: number };
/** What an acknowledged cursor proves the person was shown. */
type Mark = { cursor: string; decisions: ReadonlySet<string> };
type Publication = { epoch: string; mark: Mark; entries: Map<string, Sized<Row>>; frames?: readonly string[] };

const decisionKey = (decision: DecisionId, subject: Digest): string => `${decision}/${subject}`;

function openDecision({ table, row }: Row): string | undefined {
  const decision = table === "task" ? row.decision : undefined;
  if (typeof decision !== "object" || decision === null || Array.isArray(decision)) return undefined;
  const { id, subject } = decision;
  return typeof id === "string" && typeof subject === "string" ? decisionKey(id, subject) : undefined;
}

function countValues(value: Json): number {
  if (typeof value !== "object" || value === null) return 1;
  return Object.values(value).reduce<number>((total, item) => total + countValues(item), 1);
}

function frameBytes({ epoch, cursor }: Projection, rows: Row[]): number {
  return Buffer.byteLength(encodeHost({ t: "snapshot", epoch, cursor, part: 0, parts: 1, rows }));
}

// Validates and measures every new row here, so building a frame later cannot fail.
function load(view: Projection, previous: Publication | undefined): Publication {
  const empty = frameBytes(view, []);
  const entries = new Map<string, Sized<Row>>();
  const decisions = new Set<string>();
  let total = 0;
  for (const row of view.rows) {
    const key = `${row.table}/${row.id}`;
    const known = previous?.entries.get(key);
    const same = known !== undefined && (known.item === row || Bun.deepEquals(known.item, row, true));
    const entry = same ? known : { item: row, bytes: frameBytes(view, [row]) - empty + 1, values: countValues(row) };
    total += entry.bytes;
    if (entries.has(key) || row.row.id !== row.id) throw new RangeError("A projected row is repeated or mislabeled");
    if (entry.bytes > PAGE_BYTES || entry.values > PAGE_VALUES || total > MAX_PROJECTION_BYTES) {
      throw new RangeError("The projection is too large to send");
    }
    entries.set(key, entry);
    const decision = openDecision(row);
    if (decision !== undefined) decisions.add(decision);
  }
  return { epoch: view.epoch, mark: { cursor: view.cursor, decisions }, entries };
}

function pack<T>(items: Iterable<Sized<T>>): T[][] {
  let page: T[] = [];
  let bytes = 0;
  let values = 0;
  const pages = [page];
  for (const entry of items) {
    bytes += entry.bytes;
    values += entry.values;
    if (page.length === MAX_ITEMS || bytes > PAGE_BYTES || values > PAGE_VALUES) {
      page = [];
      pages.push(page);
      ({ bytes, values } = entry);
    }
    page.push(entry.item);
  }
  return pages;
}

function snapshot(next: Publication): readonly string[] {
  const { epoch, mark: { cursor } } = next;
  next.frames ??= pack(next.entries.values()).map((rows, part, pages) =>
    encodeHost({ t: "snapshot", epoch, cursor, part, parts: pages.length, rows }));
  return next.frames;
}

/** One delta when the changes fit in a frame, otherwise a complete snapshot. */
function framesFor(held: Publication | undefined, next: Publication): readonly string[] {
  if (held === undefined || held.epoch !== next.epoch || held.mark.cursor === next.mark.cursor) return snapshot(next);
  const changes: Sized<Change>[] = [];
  for (const [key, entry] of next.entries) if (held.entries.get(key) !== entry) changes.push(entry);
  for (const [key, { item }] of held.entries) {
    if (next.entries.has(key)) continue;
    // A removal counts as one more step, so revisions only move forward.
    const gone = { ...item, rev: item.rev + 1, row: null };
    changes.push({ item: gone, bytes: TOMBSTONE_BYTES, values: TOMBSTONE_VALUES });
  }
  const pages = pack(changes);
  if (pages.length > 1) return snapshot(next);
  return [encodeHost({ t: "delta", epoch: next.epoch, from: held.mark.cursor, to: next.mark.cursor, changes: pages[0] ?? [] })];
}

/** Runs jobs one at a time in arrival order. Jobs must not reject. */
class Lane {
  readonly #limit: number;
  #size = 0;
  #tail: Promise<void> = Promise.resolve();

  constructor(limit: number) {
    this.#limit = limit;
  }

  run(job: () => Promise<void>): boolean {
    if (this.#size >= this.#limit) return false;
    this.#size++;
    this.#tail = this.#tail.then(job).finally(() => { this.#size--; });
    return true;
  }
}

/** One physical connection. `send` accepts the text and returns false when the caller must wait for a drain. */
type Link = { send(text: string): boolean; end(): void; kill(): void };

class Peer {
  readonly via: Transport;
  readonly commands = new Lane(MAX_COMMANDS);
  readonly blobs = new Lane(MAX_BLOB_READS);
  readonly reads = new Lane(MAX_READS);
  /** Set once the peer is authenticated. */
  client: ClientId | undefined;
  closed = false;
  readonly #link: Link;
  readonly #abort = new AbortController();
  readonly #helloTimer: ReturnType<typeof setTimeout>;
  #blocked = false;
  #replies: string[] = [];
  #queued = 0;
  #target: Publication | undefined;
  #held: Publication | undefined;
  #sending: { next: Publication; frames: readonly string[]; at: number } | undefined;
  #sent: Mark[] = [];
  #acked: Mark | undefined;
  #seen = new Map<string, number>();

  constructor(via: Transport, link: Link, helloMs: number) {
    this.via = via;
    this.#link = link;
    this.#helloTimer = setTimeout(() => this.end(), helloMs);
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  greet(client: ClientId, welcome: string, publication: Publication): void {
    clearTimeout(this.#helloTimer);
    this.client = client;
    this.reply(welcome);
    this.show(publication);
  }

  /** A peer that stops reading its replies is dropped. Source text makes some of them more than ASCII. */
  reply(text: string): void {
    if (this.closed) return;
    this.#queued += Buffer.byteLength(text);
    if (this.#queued > MAX_QUEUED_BYTES) return this.kill();
    this.#replies.push(text);
    this.#pump();
  }

  /** Replaces any state still waiting, so a slow peer skips ahead and never builds a backlog. */
  show(publication: Publication): void {
    this.#target = publication;
    this.#pump();
  }

  drained(): void {
    this.#blocked = false;
    this.#pump();
  }

  /** Ignores any cursor that was not completely sent or was already passed. */
  acknowledge(cursor: string, now: number): void {
    const index = this.#sent.findIndex((mark) => mark.cursor === cursor);
    const mark = this.#sent[index];
    if (mark === undefined) return;
    this.#sent.splice(0, index + 1);
    this.#acked = mark;
    this.#seen = new Map(Array.from(mark.decisions, (key) => [key, this.#seen.get(key) ?? now]));
    this.#pump();
  }

  /** When this decision was first acknowledged, provided the peer has acknowledged exactly this state. */
  seenAt(current: Mark, key: string): number | undefined {
    return !this.closed && this.#acked === current ? this.#seen.get(key) : undefined;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.#helloTimer);
    this.#abort.abort();
    this.#replies = [];
    this.#target = this.#held = this.#sending = undefined;
  }

  end(): void {
    if (this.closed) return;
    this.close();
    this.#link.end();
  }

  kill(): void {
    this.close();
    this.#link.kill();
  }

  // Replies go first, so a large snapshot never holds up an answer.
  #pump(): void {
    while (!this.closed && !this.#blocked) {
      const reply = this.#replies.shift();
      if (reply !== undefined) this.#queued -= Buffer.byteLength(reply);
      const text = reply ?? this.#nextPart();
      if (text === undefined) return;
      this.#blocked = !this.#link.send(text);
    }
  }

  #nextPart(): string | undefined {
    if (this.#sending === undefined) {
      const next = this.#target;
      if (next === undefined || next === this.#held || this.#sent.length >= MAX_UNACKED) return undefined;
      this.#sending = { next, frames: framesFor(this.#held, next), at: 0 };
    }
    const { next, frames } = this.#sending;
    const text = frames[this.#sending.at++];
    if (this.#sending.at >= frames.length) {
      this.#held = next;
      this.#sent.push(next.mark);
      this.#sending = undefined;
    }
    return text;
  }
}

type Asset = { type: string; bytes: Uint8Array<ArrayBuffer>; silent: boolean };
type WebData = { peer: Peer | undefined };

const HTML = "text/html; charset=utf-8";
const MIME: Readonly<Record<string, string>> = {
  ".html": HTML,
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};
const ASSET_PATH = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;
/** The GPUI page has no voice input, so the browser refuses it a microphone whatever its code does. */
const SILENT = "/gpui/";
const devices = (microphone: "(self)" | "()"): string =>
  `microphone=${microphone}, camera=(), display-capture=(), geolocation=()`;

function loadAssets(source: ReadonlyMap<string, string | Uint8Array>): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  for (const [path, body] of source) {
    const type = MIME[extname(path)];
    if (type === undefined || !ASSET_PATH.test(path)) {
      throw new Error("An asset needs a plain absolute path and a known file type");
    }
    const bytes = new Uint8Array(typeof body === "string" ? Buffer.from(body) : body);
    assets.set(path, { type, bytes, silent: path.startsWith(SILENT) });
  }
  return assets;
}

function securityHeaders(host: string): Record<string, string> {
  return {
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self'",
      "font-src 'self'",
      "img-src 'self'",
      `connect-src 'self' ws://${host}`,
      "frame-src 'self'",
      "frame-ancestors 'self'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; "),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": devices("(self)"),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

async function within(work: Promise<unknown>, ms: number): Promise<void> {
  const limit = Promise.withResolvers<void>();
  const timer = setTimeout(() => limit.resolve(), ms);
  await Promise.race([work, limit.promise]);
  clearTimeout(timer);
}

/** Call `publish` after any change made outside a command. Commands publish their own commits. */
export class StudioServer {
  readonly #service: StudioService;
  readonly #reader: StudioReader | undefined;
  readonly #tokens: Record<Transport, Buffer>;
  readonly #assets: Map<string, Asset>;
  readonly #capabilities: Capability[];
  readonly #now: () => number;
  readonly #helloMs: number;
  readonly #onFault: (where: Fault, error: unknown) => void;
  readonly #peers = new Set<Peer>();
  readonly #running = new Set<Promise<void>>();
  readonly #verified = new WeakMap<Uint8Array, Digest>();
  #current: Publication | undefined;
  #native: NativeServer | undefined;
  #bound: { path: string; dev: number; ino: number } | undefined;
  #web: Bun.Server<WebData> | undefined;
  #host = "";
  #origin = "";
  #headers: Record<string, string> = {};
  #stopping: Promise<void> | undefined;

  private constructor(options: StudioServerOptions) {
    const { web, native } = options.tokens;
    if (Math.min(web.length, native.length) < MIN_SECRET_LENGTH || web === native) {
      throw new Error("Each transport needs its own long random token");
    }
    const { capabilities = [], reader } = options;
    this.#reader = reader;
    this.#capabilities = reader === undefined ? capabilities : [...capabilities, { id: reader.capability, state: "proven" }];
    if (this.#capabilities.some(({ id, state }) => id === AUDIO_CAPABILITY && state === "proven")) {
      throw new Error("This server does not carry audio");
    }
    this.#service = options.service;
    this.#tokens = { web: sha256(web), native: sha256(native) };
    this.#assets = loadAssets(options.assets);
    this.#now = options.now ?? (() => performance.now());
    this.#helloMs = options.helloMs ?? HELLO_MS;
    this.#onFault = options.onFault ?? (() => {});
  }

  /** Resolves once both transports accept connections. A failure leaves nothing running. */
  static async start(options: StudioServerOptions): Promise<StudioServer> {
    const server = new StudioServer(options);
    server.#refresh();
    try {
      await server.#listenNative(options.socket);
      server.#listenWeb(options.port ?? 0);
    } catch (error) {
      await server.stop();
      throw error;
    }
    return server;
  }

  /** The only origin that is served, without a trailing slash. */
  get url(): string {
    return this.#origin;
  }

  /** Reads the projection and sends what changed. Throws when the projection is invalid and sends nothing. */
  publish(): void {
    if (this.#stopping !== undefined) return;
    const current = this.#refresh();
    for (const peer of this.#peers) if (peer.client !== undefined) peer.show(current);
  }

  /** Disconnects everyone, cancels blob reads and queries and waits briefly for commands that already started. */
  stop(): Promise<void> {
    this.#stopping ??= this.#shutdown();
    return this.#stopping;
  }

  async #shutdown(): Promise<void> {
    for (const peer of this.#peers) peer.kill();
    const native = this.#native;
    const closed = native && new Promise<void>((resolve) => native.close(() => resolve()));
    await within(Promise.allSettled([closed, this.#web?.stop(true), ...this.#running]), STOP_GRACE_MS);
    if (this.#bound === undefined) return;
    const { path, dev, ino } = this.#bound;
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (found?.dev === dev && found.ino === ino) unlinkSync(path);
  }

  #refresh(): Publication {
    const view = this.#service.view();
    const previous = this.#current;
    if (previous?.epoch === view.epoch && previous.mark.cursor === view.cursor) return previous;
    this.#current = load(view, previous);
    if (previous !== undefined) previous.frames = undefined;
    return this.#current;
  }

  async #listenNative(path: string): Promise<void> {
    const parent = isAbsolute(path) ? lstatSync(dirname(path), { throwIfNoEntry: false }) : undefined;
    if (!parent?.isDirectory() || (parent.mode & 0o077) !== 0 || parent.uid !== process.getuid?.()) {
      throw new Error("The socket needs an absolute path in a directory only this user can open");
    }
    if (Buffer.byteLength(path) > MAX_SOCKET_PATH_BYTES) throw new Error("The socket path is too long");
    // Binding may replace an existing file on some runtimes, so look first and leave it alone.
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("The socket path is already in use");
    const native = createServer((socket) => this.#connectNative(socket));
    await new Promise<void>((resolve, reject) => {
      native.once("error", reject);
      native.listen({ path }, () => {
        native.off("error", reject);
        resolve();
      });
    });
    this.#native = native;
    native.on("error", (error) => this.#onFault("transport", error));
    const { dev, ino } = lstatSync(path);
    this.#bound = { path, dev, ino };
    chmodSync(path, 0o600);
  }

  #connectNative(socket: Socket): void {
    let linger: ReturnType<typeof setTimeout> | undefined;
    socket.on("error", () => {}); // A close event always follows.
    const peer = this.#admit("native", {
      send: (text) => socket.write(packet("json", text)),
      end: () => {
        socket.end();
        linger = setTimeout(() => socket.destroy(), LINGER_MS);
      },
      kill: () => { socket.destroy(); },
    });
    if (peer === undefined) {
      socket.destroy();
      return;
    }
    const reader = new PacketReader();
    socket.on("data", (chunk: Buffer | string) => {
      if (peer.closed) return;
      try {
        reader.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk, ({ body }) => this.#receive(peer, body));
      } catch (error) {
        if (!(error instanceof WireError)) this.#onFault("transport", error);
        peer.end();
      }
    });
    socket.on("drain", () => peer.drained());
    socket.on("close", () => {
      clearTimeout(linger);
      this.#gone(peer);
    });
  }

  #listenWeb(port: number): void {
    const web = Bun.serve<WebData>({
      hostname: LOOPBACK,
      port,
      development: false,
      maxRequestBodySize: MAX_REQUEST_BYTES,
      fetch: (request, server) => this.#fetch(request, server),
      websocket: {
        maxPayloadLength: MAX_BODY_BYTES,
        backpressureLimit: 4 * MAX_BODY_BYTES,
        open: (ws) => {
          ws.data.peer = this.#admit("web", {
            send: (text) => {
              const sent = ws.send(text);
              if (sent === 0) ws.terminate(); // The message was dropped, so the stream is broken.
              return sent > 0;
            },
            end: () => ws.close(1008),
            kill: () => ws.terminate(),
          });
          if (ws.data.peer === undefined) ws.close(1013);
        },
        message: (ws, message) => {
          const { peer } = ws.data;
          if (peer === undefined) return;
          if (typeof message === "string") this.#receive(peer, message);
          else peer.end(); // Binary messages carry audio, which was never negotiated.
        },
        drain: (ws) => ws.data.peer?.drained(),
        close: (ws) => {
          if (ws.data.peer !== undefined) this.#gone(ws.data.peer);
        },
      },
    });
    this.#web = web;
    const { host, origin } = new URL(`http://${LOOPBACK}:${web.port}`);
    this.#host = host;
    this.#origin = origin;
    this.#headers = securityHeaders(host);
  }

  #fetch(request: Request, server: Bun.Server<WebData>): Response | undefined {
    const origin = request.headers.get("origin");
    const foreign = origin !== null && origin !== this.#origin;
    if (foreign || request.headers.get("host") !== this.#host) return this.#respond(403);
    if (request.method !== "GET" && request.method !== "HEAD") return this.#respond(405);
    const { pathname, search } = new URL(request.url);
    if (pathname === "/ws") {
      // A query could carry a token into history or logs, so none is allowed.
      if (origin === null || search !== "") return this.#respond(403);
      if (this.#peers.size >= MAX_PEERS) return this.#respond(503);
      return server.upgrade(request, { data: { peer: undefined } }) ? undefined : this.#respond(426);
    }
    const asset = this.#assets.get(pathname === "/" ? "/index.html" : pathname);
    return asset === undefined ? this.#respond(404) : this.#respond(200, asset);
  }

  #respond(status: number, asset?: Asset): Response {
    const cacheable = asset !== undefined && asset.type !== HTML;
    return new Response(asset?.bytes ?? null, {
      status,
      headers: {
        ...this.#headers,
        ...(asset?.silent ? { "Permissions-Policy": devices("()") } : {}),
        "Cache-Control": cacheable ? "no-cache" : "no-store",
        "Content-Type": asset?.type ?? "text/plain; charset=utf-8",
      },
    });
  }

  #admit(via: Transport, link: Link): Peer | undefined {
    if (this.#stopping !== undefined || this.#peers.size >= MAX_PEERS) return undefined;
    const peer = new Peer(via, link, this.#helloMs);
    this.#peers.add(peer);
    return peer;
  }

  #gone(peer: Peer): void {
    peer.close();
    this.#peers.delete(peer);
  }

  #reject(peer: Peer, code: KnownCode): void {
    peer.reply(refusal(HELLO_REQUEST, code));
    peer.end();
  }

  #decode(peer: Peer, input: string | Uint8Array): ClientFrame | undefined {
    try {
      return decodeClient(input);
    } catch (error) {
      const newer = error instanceof WireError && error.code === "version" && peer.client === undefined;
      if (newer) this.#reject(peer, "unsupported_version");
      else peer.end();
      return undefined;
    }
  }

  #greet(peer: Peer, client: ClientId, token: string): void {
    if (!timingSafeEqual(sha256(token), this.#tokens[peer.via])) return this.#reject(peer, "unauthenticated");
    try {
      const current = this.#refresh();
      const { epoch } = current;
      const capabilities = this.#capabilities;
      peer.greet(client, encodeHost({ t: "welcome", proto: PROTO, epoch, door: "person", capabilities }), current);
    } catch (error) {
      this.#onFault("view", error);
      this.#reject(peer, "unavailable");
    }
  }

  #receive(peer: Peer, input: string | Uint8Array): void {
    if (peer.closed) return;
    const frame = this.#decode(peer, input);
    if (frame === undefined) return;
    const { client, via } = peer;
    if (client === undefined) {
      if (frame.t === "hello") this.#greet(peer, frame.client, frame.token);
      else peer.end();
      return;
    }
    switch (frame.t) {
      case "hello":
        return peer.end();
      case "ack":
        return peer.acknowledge(frame.cursor, this.#now());
      case "read": {
        const reader = this.#reader;
        if (reader === undefined) return peer.reply(refusal(frame.req, "unknown_tag"));
        const job = () => this.#answer(peer, frame.req, "read", () => this.#page(peer, reader, frame));
        if (!peer.reads.run(job)) peer.reply(refusal(frame.req, "over_limit"));
        return;
      }
      case "blob": {
        const job = () => this.#answer(peer, frame.req, "blob", () => this.#blobPart(peer, frame));
        if (!peer.blobs.run(job)) peer.reply(refusal(frame.req, "over_limit"));
        return;
      }
      case "submit": {
        const { t: _, ...request } = frame;
        const command: SubmitCommand = { ...request, via, client };
        return this.#command(peer, frame.req, () => this.#service.submit(command));
      }
      case "press": {
        const { t: _, ...request } = frame;
        const command: PressCommand = { ...request, via, client };
        // Checked on arrival, so waiting in line can never turn an early press into a valid one.
        const early = this.#pressRefusal(peer, command);
        return this.#command(peer, frame.req, async () => {
          const stored = await this.#service.replay(command);
          if (stored !== null) return stored;
          const code = early ?? this.#pressRefusal(peer, command);
          return code === undefined ? this.#service.press(command) : { ok: false, code };
        });
      }
    }
  }

  #pressRefusal(peer: Peer, { decision, subject }: PressCommand): KnownCode | undefined {
    let current: Publication;
    try {
      current = this.#refresh();
    } catch (error) {
      this.#onFault("view", error);
      return "unavailable";
    }
    const seen = peer.seenAt(current.mark, decisionKey(decision, subject));
    if (seen === undefined) return "stale_subject";
    return this.#now() - seen < PRESS_GUARD_MS ? "too_soon" : undefined;
  }

  // A command that has started always finishes, even if its peer leaves. One still in line is dropped,
  // and the client learns the result by repeating the request.
  #command(peer: Peer, req: RequestId, act: () => Outcome | Promise<Outcome>): void {
    const job = async (): Promise<void> => {
      if (peer.closed) return;
      const work = this.#answer(peer, req, "command", async () => {
        const outcome = await act();
        if (!outcome.ok) throw new StudioRefusal(outcome.code);
        return encodeHost({ t: "accepted", req, run: outcome.run, seq: outcome.seq });
      });
      this.#running.add(work);
      await work;
      this.#running.delete(work);
      try {
        this.publish();
      } catch (error) {
        this.#onFault("view", error);
      }
    };
    if (!peer.commands.run(job)) peer.reply(refusal(req, "over_limit"));
  }

  async #answer(peer: Peer, req: RequestId, where: Fault, build: () => Promise<string>): Promise<void> {
    let text: string;
    try {
      text = await build();
    } catch (error) {
      const code = knownCode(error);
      const cancelled = where !== "command" && peer.closed;
      if (code === undefined && !cancelled) this.#onFault(where, error);
      text = refusal(req, code ?? "unavailable");
    }
    peer.reply(text);
  }

  async #page(peer: Peer, reader: StudioReader, frame: Extract<ClientFrame, { t: "read" }>): Promise<string> {
    const { req, query, args, limit } = frame;
    peer.signal.throwIfAborted();
    const page = await reader.read({ query, args, limit }, peer.signal);
    if (page === null) throw new StudioRefusal("unknown_tag");
    try {
      return encodeHost({ t: "rows", req, ...page });
    } catch (error) {
      // A page is never cut short, so one that does not fit in a frame is refused as a whole.
      if (error instanceof WireError && error.code === "size") throw new StudioRefusal("over_limit");
      throw error;
    }
  }

  async #blobPart(peer: Peer, frame: Extract<ClientFrame, { t: "blob" }>): Promise<string> {
    const { req, digest, offset, length } = frame;
    peer.signal.throwIfAborted();
    const bytes = await this.#service.blob(digest, peer.signal);
    if (bytes === null) throw new StudioRefusal("not_found");
    if (bytes.length > MAX_STORED_BLOB_BYTES) throw new StudioRefusal("over_limit");
    if (this.#verified.get(bytes) !== digest) {
      if (sha256(bytes).toString("hex") !== digest) throw new Error("A stored blob does not match its digest");
      this.#verified.set(bytes, digest);
    }
    if (offset > bytes.length) throw new StudioRefusal("invalid_payload");
    const part = bytes.subarray(offset, offset + length);
    const last = offset + part.length === bytes.length;
    return encodeHost({ t: "blobPart", req, offset, bytes: Buffer.from(part).toString("base64"), last });
  }
}
