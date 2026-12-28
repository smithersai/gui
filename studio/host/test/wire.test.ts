import { describe, expect, test } from "bun:test";
import {
  canonical, decodeClient, decodeHost, encodeClient, encodeHost, MAX_BLOB_BYTES, MAX_BODY_BYTES, MAX_DEPTH, MAX_ITEMS,
  packet, PacketReader, PROTO, WireError,
} from "../src/wire.ts";
import type { ClientFrame, HostFrame, Json, Packet, PacketKind } from "../src/wire.ts";

type Accepted = { name: string; json: string };
type Rejected = Accepted & { code: string };
type Vectors = {
  proto: number;
  client: Accepted[];
  host: Accepted[];
  clientRejected: Rejected[];
  hostRejected: Rejected[];
  packets: { name: string; kind: PacketKind; body: string; hex: string }[];
  packetsRejected: { name: string; code: string; hex: string }[];
};

const vectors: Vectors = await Bun.file(new URL("../../protocol/vectors.json", import.meta.url)).json();
const encoder = new TextEncoder();

// These records stop compiling when a frame variant is added without being listed here.
const clientTags: Record<ClientFrame["t"], true> = {
  hello: true, submit: true, press: true, read: true, blob: true, ack: true,
};
const hostTags: Record<HostFrame["t"], true> = {
  welcome: true, snapshot: true, delta: true, accepted: true, refused: true, rows: true, blobPart: true, resync: true,
};

type Input = string | Uint8Array;
const sides = [
  {
    side: "client", accepted: vectors.client, rejected: vectors.clientRejected, tags: Object.keys(clientTags),
    trip: (input: Input) => encodeClient(decodeClient(input)),
  },
  {
    side: "host", accepted: vectors.host, rejected: vectors.hostRejected, tags: Object.keys(hostTags),
    trip: (input: Input) => encodeHost(decodeHost(input)),
  },
];

function errorOf(run: () => unknown): WireError | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof WireError) return error;
    throw error;
  }
  return undefined;
}
const codeOf = (run: () => unknown): string => errorOf(run)?.code ?? "accepted";
const tagsIn = (cases: Accepted[]) => new Set(cases.map(({ json }) => /"t":"(\w+)"/.exec(json)?.[1] ?? ""));
const submit = (payload: Json): ClientFrame => ({ t: "submit", req: "r1", tag: "task.create", payload });
const raw = (payload: string) => `{"payload":${payload},"req":"r1","t":"submit","tag":"task.create"}`;
const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);

for (const { side, accepted, rejected, tags, trip } of sides) {
  describe(`${side} vectors`, () => {
    test("cover every variant in both directions", () => {
      expect(vectors.proto).toBe(PROTO);
      expect([...tagsIn(accepted)].sort()).toEqual([...tags].sort());
      const refusedTags = tagsIn(rejected);
      expect(tags.filter((tag) => !refusedTags.has(tag))).toEqual([]);
    });

    for (const { name, json } of accepted) {
      test(`accepts ${name}`, () => {
        expect(trip(json)).toBe(json);
        expect(trip(encoder.encode(json))).toBe(json);
      });
    }

    for (const { name, json, code } of rejected) {
      test(`rejects ${name}`, () => expect(codeOf(() => trip(json))).toBe(code));
    }

    test("a damaged frame is refused or is itself canonical", () => {
      for (const { json } of accepted) {
        const bytes = encoder.encode(json);
        for (let i = 0; i < bytes.length; i++) {
          expect(codeOf(() => trip(bytes.subarray(0, i)))).not.toBe("accepted");
          for (const byte of [0x00, 0x22, 0x2c, 0x30, 0x5c, 0x7d, 0x80]) {
            const damaged = bytes.slice();
            damaged[i] = byte;
            let text = "";
            if (codeOf(() => { text = trip(damaged); }) === "accepted") {
              expect(encoder.encode(text)).toEqual(damaged);
            }
          }
        }
      }
    });
  });
}

describe("limits", () => {
  test("nesting", () => {
    expect(codeOf(() => decodeClient(raw(nested(MAX_DEPTH - 1))))).toBe("accepted");
    expect(codeOf(() => decodeClient(raw(nested(MAX_DEPTH))))).toBe("depth");
    expect(codeOf(() => decodeClient("[".repeat(200_000)))).toBe("depth");
  });

  test("items in one container and values in one frame", () => {
    const zeros = (count: number): Json[] => Array.from({ length: count }, () => 0);
    expect(codeOf(() => decodeClient(raw(JSON.stringify(zeros(MAX_ITEMS)))))).toBe("accepted");
    expect(codeOf(() => decodeClient(raw(JSON.stringify(zeros(MAX_ITEMS + 1)))))).toBe("items");
    expect(codeOf(() => encodeClient(submit(zeros(MAX_ITEMS + 1))))).toBe("items");
    const grid = (count: number) => Array.from({ length: count }, () => zeros(MAX_ITEMS));
    expect(codeOf(() => decodeClient(raw(JSON.stringify(grid(7)))))).toBe("accepted");
    expect(codeOf(() => decodeClient(raw(JSON.stringify(grid(8)))))).toBe("items");
    expect(codeOf(() => encodeClient(submit(grid(8))))).toBe("items");
  });

  test("body size counts UTF-8 bytes", () => {
    const room = MAX_BODY_BYTES - encodeClient(submit("")).length;
    const full = encodeClient(submit("a".repeat(room)));
    expect(encoder.encode(full).length).toBe(MAX_BODY_BYTES);
    expect(codeOf(() => decodeClient(full))).toBe("accepted");
    expect(codeOf(() => encodeClient(submit("a".repeat(room + 1))))).toBe("size");
    const wide = "\u00e9".repeat(Math.floor(room / 2) + 1);
    expect(codeOf(() => encodeClient(submit(wide)))).toBe("size");
    expect(codeOf(() => decodeClient(raw(`"${wide}"`)))).toBe("size");
  });

  test("blob chunks", () => {
    const part = (size: number): HostFrame => ({
      t: "blobPart", req: "r1", offset: 0, last: false, bytes: Buffer.alloc(size, 7).toString("base64"),
    });
    expect(codeOf(() => decodeHost(encodeHost(part(MAX_BLOB_BYTES))))).toBe("accepted");
    expect(codeOf(() => encodeHost(part(MAX_BLOB_BYTES + 1)))).toBe("field");
  });
});

describe("encoding", () => {
  test("refuses values that JSON would silently change", () => {
    const loop: Json[] = [];
    loop.push(loop, loop);
    const cases: [unknown, string][] = [
      [{ a: undefined }, "field"], [new Date(0), "field"], [new Array(1), "field"], [1n, "field"],
      [Number.NaN, "number"], [0.5, "number"], [-0, "number"], [2 ** 53, "number"],
      ["\ud800", "text"], [loop, "depth"], [{ "": 1 }, "key"], [{ constructor: 1 }, "key"],
      [{ ["k".repeat(129)]: 1 }, "key"],
    ];
    for (const [value, code] of cases) expect(codeOf(() => canonical(value))).toBe(code);
  });

  test("orders keys by code point", () => {
    expect(canonical({ "\u{1f600}": 1, "\uff5a": 2, b: 3, ab: 4, a: 5 }))
      .toBe('{"a":5,"ab":4,"b":3,"\uff5a":2,"\u{1f600}":1}');
  });
});

describe("text", () => {
  test("refuses invalid UTF-8, a byte order mark and unpaired surrogates", () => {
    expect(codeOf(() => decodeClient(Uint8Array.of(0x22, 0xff, 0x22)))).toBe("utf8");
    expect(codeOf(() => decodeClient(raw('"\ud800"')))).toBe("utf8");
    expect(codeOf(() => decodeClient(`\ufeff${raw("1")}`))).not.toBe("accepted");
  });

  test("errors never carry input", () => {
    const secret = "hunter2 not a token";
    const cases: [string, string, string][] = [
      [`{"build":"dev","client":"c1","proto":1,"t":"hello","token":"${secret}"}`, "field", "token"],
      [`{"token":"${secret}`, "syntax", ""],
      [`{"cursor":"c1","${secret}":1,"t":"ack"}`, "field", ""],
    ];
    for (const [json, code, path] of cases) {
      const error = errorOf(() => decodeClient(json));
      expect(error?.code as string).toBe(code);
      expect(error?.path).toBe(path);
      expect(error?.cause).toBeUndefined();
      expect(`${error?.message}${error?.stack}${JSON.stringify(error)}`).not.toContain(secret);
    }
  });
});

describe("packets", () => {
  const hex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  const read = (chunks: Uint8Array[]): Packet[] => {
    const reader = new PacketReader();
    const got: Packet[] = [];
    reader.allowAudio();
    for (const chunk of chunks) reader.push(chunk, (item) => got.push(item));
    reader.end();
    return got;
  };
  const stream = hex(vectors.packets.map((item) => item.hex).join(""));
  const expected = vectors.packets.map(({ kind, body }): Packet => ({ kind, body: hex(body) }));

  test("match the vectors", () => {
    expect(new Set(vectors.packets.map((item) => item.kind))).toEqual(new Set<PacketKind>(["json", "audio"]));
    for (const item of vectors.packets) expect(packet(item.kind, hex(item.body))).toEqual(hex(item.hex));
  });

  test("survive every split and byte by byte delivery", () => {
    for (let cut = 0; cut <= stream.length; cut++) {
      expect(read([stream.subarray(0, cut), stream.subarray(cut)])).toEqual(expected);
    }
    expect(read(Array.from(stream, (byte) => Uint8Array.of(byte)))).toEqual(expected);
  });

  for (const item of vectors.packetsRejected) {
    test(`reject ${item.name}`, () => expect(codeOf(() => read([hex(item.hex)]))).toBe(item.code));
  }

  test("bodies do not alias the input chunk", () => {
    const chunk = stream.slice();
    const got = read([chunk]);
    chunk.fill(0);
    expect(got).toEqual(expected);
  });

  test("audio needs negotiation and a failed reader stays closed", () => {
    const json = packet("json", '{"cursor":"c1","t":"ack"}');
    const audio = packet("audio", Uint8Array.of(1, 2));
    const refused = new PacketReader();
    expect(codeOf(() => refused.push(audio, () => {}))).toBe("kind");
    expect(codeOf(() => refused.push(json, () => {}))).toBe("closed");

    const kinds: PacketKind[] = [];
    const live = new PacketReader();
    live.push(Uint8Array.of(...json, ...audio), (item) => {
      kinds.push(item.kind);
      live.allowAudio();
    });
    expect(kinds).toEqual(["json", "audio"]);
  });

  test("refuse to build an empty or oversized packet", () => {
    expect(codeOf(() => packet("json", ""))).toBe("size");
    expect(codeOf(() => packet("audio", new Uint8Array(MAX_BODY_BYTES + 1)))).toBe("size");
    expect(packet("audio", new Uint8Array(MAX_BODY_BYTES)).length).toBe(MAX_BODY_BYTES + 5);
  });
});
