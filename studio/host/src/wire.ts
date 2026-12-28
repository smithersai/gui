// Protocol v1. The rules live in protocol/PROTOCOL.md and the fixtures in protocol/vectors.json.

export const PROTO = 1;
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_DEPTH = 32;
export const MAX_ITEMS = 4_096;
export const MAX_VALUES = 32_768;
export const MAX_DIGITS = 16;
export const MAX_KEY_BYTES = 128;
export const MAX_ID_LENGTH = 128;
export const MAX_NAME_LENGTH = 64;
export const MAX_OPAQUE_LENGTH = 512;
export const MIN_TOKEN_LENGTH = 16;
export const MAX_DETAIL_BYTES = 1_024;
export const MAX_CAPABILITIES = 64;
export const MAX_PARTS = 4_096;
export const MAX_READ_LIMIT = 500;
export const MAX_BLOB_BYTES = 128 * 1024;
export const HEADER_BYTES = 5;
/** Only a refusal of the hello frame may carry this request identity. */
export const HELLO_REQUEST = "hello";
export const AUDIO_CAPABILITY = "audio.pcm16";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export type ClientId = string;
export type RequestId = string;
export type TaskId = string;
export type DecisionId = string;
export type Digest = string;
export type Table = string;
export type RefusalCode = string;

export type Subject = { task: TaskId; revision: number };
export type Row = { table: Table; id: string; rev: number; row: JsonObject };
/** A null row is a tombstone. */
export type Change = { table: Table; id: string; rev: number; row: JsonObject | null };
export type CapabilityState = "absent" | "detected" | "configured" | "proven";
export type Capability = { id: string; state: CapabilityState };

export type ClientFrame =
  | { t: "hello"; proto: 1; build: string; client: ClientId; token: string; resume?: { epoch: string; cursor: string } }
  | { t: "submit"; req: RequestId; tag: string; payload: Json; expect?: Subject }
  | { t: "press"; req: RequestId; decision: DecisionId; subject: Digest }
  | { t: "read"; req: RequestId; query: string; args: Json; limit: number }
  | { t: "blob"; req: RequestId; digest: Digest; offset: number; length: number }
  | { t: "ack"; cursor: string };

export type HostFrame =
  | { t: "welcome"; proto: 1; epoch: string; door: "person" | "frame"; capabilities: Capability[] }
  | { t: "snapshot"; epoch: string; cursor: string; part: number; parts: number; rows: Row[] }
  | { t: "delta"; epoch: string; from: string; to: string; changes: Change[] }
  | { t: "accepted"; req: RequestId; run: string; seq: number }
  | { t: "refused"; req: RequestId; code: RefusalCode; detail: string }
  | { t: "rows"; req: RequestId; rows: Row[]; next?: string }
  | { t: "blobPart"; req: RequestId; offset: number; bytes: string; last: boolean }
  | { t: "resync"; reason: string };

export type WireErrorCode =
  | "size" | "depth" | "items" | "number" | "utf8" | "syntax" | "key" | "canonical" | "text"
  | "tag" | "version" | "field" | "kind" | "truncated" | "closed";

/** Malformed input. It names a known field and never carries input text, so it is safe to log. */
export class WireError extends Error {
  readonly code: WireErrorCode;
  readonly path: string;
  constructor(code: WireErrorCode, path: string) {
    super(path === "" ? code : `${code} at ${path}`);
    this.name = "WireError";
    this.code = code;
    this.path = path;
  }
}

function fail(code: WireErrorCode, path = ""): never {
  throw new WireError(code, path);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const LONE_SURROGATE = /\p{Surrogate}/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const NAME = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const OPAQUE = /^[A-Za-z0-9._~+/=:-]+$/;
const DIGEST = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
// The last group must leave its unused bits at zero, so each byte string has one spelling.
const BASE64_TAIL = /^(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=|[A-Za-z0-9+/][AQgw]==)$/;

function fits(text: string, limit: number): boolean {
  return text.length * 3 <= limit || (text.length <= limit && encoder.encode(text).length <= limit);
}

function bodyBytes(input: string | Uint8Array): Uint8Array {
  if (input.length === 0 || input.length > MAX_BODY_BYTES) fail("size");
  if (typeof input !== "string") return input;
  if (LONE_SURROGATE.test(input)) fail("utf8");
  const bytes = encoder.encode(input);
  if (bytes.length > MAX_BODY_BYTES) fail("size");
  return bytes;
}

// Bounds nesting, counts and number spelling in one pass before anything is allocated from the body.
function scan(bytes: Uint8Array): void {
  const items: number[] = [];
  let values = 1;
  let digits = 0;
  let quoted = false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (quoted) {
      if (byte === 0x22) quoted = false;
      if (byte !== 0x5c) continue;
      i++;
      // Canonical text only escapes control characters, which all start with \u00.
      if (bytes[i] === 0x75 && (bytes[i + 1] !== 0x30 || bytes[i + 2] !== 0x30)) fail("canonical");
      continue;
    }
    if (byte >= 0x30 && byte <= 0x39) {
      const negativeZero = byte === 0x30 && bytes[i - 1] === 0x2d;
      if (++digits > MAX_DIGITS || negativeZero) fail("number");
      continue;
    }
    const exponent = digits > 0 && (byte === 0x65 || byte === 0x45);
    if (exponent || byte === 0x2e || byte === 0x2b) fail("number");
    digits = 0;
    if (byte === 0x22) quoted = true;
    else if (byte === 0x5b || byte === 0x7b) {
      if (items.push(1) > MAX_DEPTH) fail("depth");
      const next = bytes[i + 1];
      if (next !== 0x5d && next !== 0x7d) values++;
    } else if (byte === 0x5d || byte === 0x7d) items.pop();
    else if (byte === 0x2c) {
      const count = (items.pop() ?? 0) + 1;
      if (count > MAX_ITEMS) fail("items");
      items.push(count);
      values++;
    }
    if (values > MAX_VALUES) fail("items");
  }
}

// Rust orders str by code point. UTF-16 order would put astral characters before U+E000.
function byCodePoint(a: string, b: string): number {
  const rank = (unit: number) => (unit >= 0xd800 && unit < 0xe000 ? unit + 0x10000 : unit);
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const left = a.charCodeAt(i);
    const right = b.charCodeAt(i);
    if (left !== right) return rank(left) - rank(right);
  }
  return a.length - b.length;
}

function quote(text: string): string {
  if (LONE_SURROGATE.test(text)) fail("text");
  return JSON.stringify(text);
}

/** The single spelling of a JSON value. Refuses anything outside the bounded subset. */
export function canonical(value: unknown): string {
  let left = MAX_VALUES;
  const write = (node: unknown, depth: number): string => {
    if (--left < 0) fail("items");
    if (node === null || typeof node === "boolean") return String(node);
    if (typeof node === "string") return quote(node);
    if (typeof node === "number") {
      if (!Number.isSafeInteger(node) || Object.is(node, -0)) fail("number");
      return String(node);
    }
    if (typeof node !== "object") fail("field");
    if (depth >= MAX_DEPTH) fail("depth");
    if (Array.isArray(node)) {
      if (node.length > MAX_ITEMS) fail("items");
      return `[${Array.from(node, (item: unknown) => write(item, depth + 1)).join()}]`;
    }
    const prototype: unknown = Object.getPrototypeOf(node);
    if (prototype !== Object.prototype && prototype !== null) fail("field");
    const entries: [string, unknown][] = Object.entries(node);
    if (entries.length > MAX_ITEMS) fail("items");
    entries.sort(([a], [b]) => byCodePoint(a, b));
    const members = entries.map(([key, item]) => {
      if (key === "" || RESERVED.has(key) || !fits(key, MAX_KEY_BYTES)) fail("key");
      return `${quote(key)}:${write(item, depth + 1)}`;
    });
    return `{${members.join()}}`;
  };
  return write(value, 0);
}

function parse(input: string | Uint8Array): Json {
  const bytes = bodyBytes(input);
  scan(bytes);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return fail("utf8");
  }
  let value: Json;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("syntax"); // The engine's message can quote input, so it is dropped.
  }
  if (canonical(value) !== text) fail("canonical");
  return value;
}

type Field = Json | undefined;

function object(value: Field, path: string): JsonObject {
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) fail("field", path);
  return value;
}

function fields(value: Field, path: string, ...allowed: string[]): { [key: string]: Field } {
  const found = object(value, path);
  if (Object.keys(found).some((key) => !allowed.includes(key))) fail("field", path);
  return found;
}

function list(value: Field, path: string, limit: number): Json[] {
  if (!Array.isArray(value) || value.length > limit) fail("field", path);
  return value;
}

function matching(value: Field, path: string, pattern: RegExp, limit: number): string {
  if (typeof value !== "string" || value.length > limit || !pattern.test(value) || RESERVED.has(value)) {
    fail("field", path);
  }
  return value;
}

const id = (value: Field, path: string) => matching(value, path, ID, MAX_ID_LENGTH);
const name = (value: Field, path: string) => matching(value, path, NAME, MAX_NAME_LENGTH);
const opaque = (value: Field, path: string) => matching(value, path, OPAQUE, MAX_OPAQUE_LENGTH);
const digest = (value: Field, path: string) => matching(value, path, DIGEST, 64);

function request(value: Field): RequestId {
  const req = id(value, "req");
  if (req === HELLO_REQUEST) fail("field", "req");
  return req;
}

function integer(value: Field, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail("field", path);
  return value;
}

const offset = (value: Field) => integer(value, "offset", 0, Number.MAX_SAFE_INTEGER - MAX_BLOB_BYTES);

function oneOf<T extends string>(value: Field, path: string, options: readonly T[]): T {
  const found = options.find((option) => option === value);
  if (found === undefined) fail("field", path);
  return found;
}

function present(value: Field, path: string): Json {
  if (value === undefined) fail("field", path);
  return value;
}

// Runs before the field checks so a newer hello reports its version, whatever else it contains.
function version(value: Field): 1 {
  if (integer(value, "proto", 1) !== PROTO) fail("version", "proto");
  return PROTO;
}

function changes(value: Field, path: string): Change[] {
  const seen = new Set<string>();
  return list(value, path, MAX_ITEMS).map((item) => {
    const f = fields(item, path, "table", "id", "rev", "row");
    const change: Change = {
      table: name(f.table, `${path}.table`),
      id: id(f.id, `${path}.id`),
      rev: integer(f.rev, `${path}.rev`),
      row: f.row === null ? null : object(f.row, `${path}.row`),
    };
    const key = `${change.table}/${change.id}`;
    if (seen.has(key)) fail("field", path);
    seen.add(key);
    return change;
  });
}

function rows(value: Field): Row[] {
  return changes(value, "rows").map(({ row, ...rest }) => {
    if (row === null) fail("field", "rows.row");
    return { ...rest, row };
  });
}

function capabilities(value: Field): Capability[] {
  const found = list(value, "capabilities", MAX_CAPABILITIES).map((item): Capability => {
    const f = fields(item, "capabilities", "id", "state");
    return {
      id: name(f.id, "capabilities.id"),
      state: oneOf(f.state, "capabilities.state", ["absent", "detected", "configured", "proven"]),
    };
  });
  if (new Set(found.map((capability) => capability.id)).size !== found.length) fail("field", "capabilities");
  return found;
}

function base64(value: Field, path: string): string {
  const limit = Math.ceil(MAX_BLOB_BYTES / 3) * 4;
  if (typeof value !== "string" || value.length > limit || value.length % 4 !== 0) fail("field", path);
  if (!BASE64.test(value) || (value !== "" && !BASE64_TAIL.test(value.slice(-4)))) fail("field", path);
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if ((value.length / 4) * 3 - padding > MAX_BLOB_BYTES) fail("field", path);
  return value;
}

function clientFrame(value: Json): ClientFrame {
  const root = object(value, "");
  switch (root.t) {
    case "hello": {
      const proto = version(root.proto);
      const f = fields(root, "", "t", "proto", "build", "client", "token", "resume");
      const token = opaque(f.token, "token");
      if (token.length < MIN_TOKEN_LENGTH) fail("field", "token");
      const hello = { t: root.t, proto, build: opaque(f.build, "build"), client: id(f.client, "client"), token };
      if (f.resume === undefined) return hello;
      const resume = fields(f.resume, "resume", "epoch", "cursor");
      return {
        ...hello,
        resume: { epoch: id(resume.epoch, "resume.epoch"), cursor: opaque(resume.cursor, "resume.cursor") },
      };
    }
    case "submit": {
      const f = fields(root, "", "t", "req", "tag", "payload", "expect");
      const submit = { t: root.t, req: request(f.req), tag: name(f.tag, "tag"), payload: present(f.payload, "payload") };
      if (f.expect === undefined) return submit;
      const expect = fields(f.expect, "expect", "task", "revision");
      return {
        ...submit,
        expect: { task: id(expect.task, "expect.task"), revision: integer(expect.revision, "expect.revision") },
      };
    }
    case "press": {
      const f = fields(root, "", "t", "req", "decision", "subject");
      return { t: root.t, req: request(f.req), decision: id(f.decision, "decision"), subject: digest(f.subject, "subject") };
    }
    case "read": {
      const f = fields(root, "", "t", "req", "query", "args", "limit");
      return {
        t: root.t, req: request(f.req), query: name(f.query, "query"), args: present(f.args, "args"),
        limit: integer(f.limit, "limit", 1, MAX_READ_LIMIT),
      };
    }
    case "blob": {
      const f = fields(root, "", "t", "req", "digest", "offset", "length");
      return {
        t: root.t, req: request(f.req), digest: digest(f.digest, "digest"), offset: offset(f.offset),
        length: integer(f.length, "length", 1, MAX_BLOB_BYTES),
      };
    }
    case "ack":
      return { t: root.t, cursor: opaque(fields(root, "", "t", "cursor").cursor, "cursor") };
    default:
      return fail("tag", "t");
  }
}

function hostFrame(value: Json): HostFrame {
  const root = object(value, "");
  switch (root.t) {
    case "welcome": {
      const proto = version(root.proto);
      const f = fields(root, "", "t", "proto", "epoch", "door", "capabilities");
      return {
        t: root.t, proto, epoch: id(f.epoch, "epoch"), door: oneOf(f.door, "door", ["person", "frame"]),
        capabilities: capabilities(f.capabilities),
      };
    }
    case "snapshot": {
      const f = fields(root, "", "t", "epoch", "cursor", "part", "parts", "rows");
      const parts = integer(f.parts, "parts", 1, MAX_PARTS);
      return {
        t: root.t, epoch: id(f.epoch, "epoch"), cursor: opaque(f.cursor, "cursor"),
        part: integer(f.part, "part", 0, parts - 1), parts, rows: rows(f.rows),
      };
    }
    case "delta": {
      const f = fields(root, "", "t", "epoch", "from", "to", "changes");
      const from = opaque(f.from, "from");
      const to = opaque(f.to, "to");
      if (from === to) fail("field", "to");
      return { t: root.t, epoch: id(f.epoch, "epoch"), from, to, changes: changes(f.changes, "changes") };
    }
    case "accepted": {
      const f = fields(root, "", "t", "req", "run", "seq");
      return { t: root.t, req: request(f.req), run: id(f.run, "run"), seq: integer(f.seq, "seq") };
    }
    case "refused": {
      const f = fields(root, "", "t", "req", "code", "detail");
      const { detail } = f;
      if (typeof detail !== "string" || !fits(detail, MAX_DETAIL_BYTES)) fail("field", "detail");
      return { t: root.t, req: id(f.req, "req"), code: name(f.code, "code"), detail };
    }
    case "rows": {
      const f = fields(root, "", "t", "req", "rows", "next");
      const page = { t: root.t, req: request(f.req), rows: rows(f.rows) };
      return f.next === undefined ? page : { ...page, next: opaque(f.next, "next") };
    }
    case "blobPart": {
      const f = fields(root, "", "t", "req", "offset", "bytes", "last");
      const { last } = f;
      if (typeof last !== "boolean") fail("field", "last");
      const bytes = base64(f.bytes, "bytes");
      if (bytes === "" && !last) fail("field", "bytes");
      return { t: root.t, req: request(f.req), offset: offset(f.offset), bytes, last };
    }
    case "resync":
      return { t: root.t, reason: name(fields(root, "", "t", "reason").reason, "reason") };
    default:
      return fail("tag", "t");
  }
}

// The sender applies the receiver's checks, so a bad frame fails where it was built.
function encode<T>(frame: T, read: (value: Json) => T): string {
  const text = canonical(frame);
  if (!fits(text, MAX_BODY_BYTES)) fail("size");
  read(JSON.parse(text));
  return text;
}

/** Each function throws only WireError. Text is a WebSocket message and bytes are a native body. */
export const decodeClient = (input: string | Uint8Array): ClientFrame => clientFrame(parse(input));
export const decodeHost = (input: string | Uint8Array): HostFrame => hostFrame(parse(input));
export const encodeClient = (frame: ClientFrame): string => encode(frame, clientFrame);
export const encodeHost = (frame: HostFrame): string => encode(frame, hostFrame);

export type PacketKind = "json" | "audio";
export type Packet = { kind: PacketKind; body: Uint8Array };
const KIND_BYTE: Record<PacketKind, number> = { json: 1, audio: 2 };

/** Native framing. The WebSocket binding sends the body alone. */
export function packet(kind: PacketKind, body: string | Uint8Array): Uint8Array {
  const bytes = bodyBytes(body);
  const out = new Uint8Array(HEADER_BYTES + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out[4] = KIND_BYTE[kind];
  out.set(bytes, HEADER_BYTES);
  return out;
}

/** Reassembles packets from arbitrary chunks. It holds at most one body and closes on any failure. */
export class PacketReader {
  #audio = false;
  #closed = false;
  #kind: PacketKind = "json";
  #header = new Uint8Array(HEADER_BYTES);
  #body: Uint8Array | undefined;
  #filled = 0;

  /** Call once the audio capability is negotiated. It is safe to call while handling a packet. */
  allowAudio(): void {
    this.#audio = true;
  }

  push(chunk: Uint8Array, deliver: (packet: Packet) => void): void {
    if (this.#closed) fail("closed");
    this.#closed = true; // Stays set if anything below throws.
    let used = 0;
    while (used < chunk.length) {
      const target: Uint8Array = this.#body ?? this.#header;
      const take = Math.min(target.length - this.#filled, chunk.length - used);
      target.set(chunk.subarray(used, used + take), this.#filled);
      used += take;
      this.#filled += take;
      if (this.#filled < target.length) break;
      this.#filled = 0;
      if (this.#body === undefined) {
        this.#body = this.#open();
        continue;
      }
      const body = this.#body;
      this.#body = undefined;
      deliver({ kind: this.#kind, body });
    }
    this.#closed = false;
  }

  /** Call when the peer closes. A partial packet is an error. */
  end(): void {
    this.#closed = true;
    if (this.#body !== undefined || this.#filled > 0) fail("truncated");
  }

  #open(): Uint8Array {
    const kind = this.#header[4];
    if (kind === KIND_BYTE.json) this.#kind = "json";
    else if (kind === KIND_BYTE.audio && this.#audio) this.#kind = "audio";
    else fail("kind");
    const length = new DataView(this.#header.buffer).getUint32(0);
    if (length === 0 || length > MAX_BODY_BYTES) fail("size");
    return new Uint8Array(length);
  }
}
