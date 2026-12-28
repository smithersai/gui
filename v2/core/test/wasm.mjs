// Loads the module like the browser does and walks through one short session.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const { instance } = await WebAssembly.instantiate(readFileSync(process.argv[2]), {});
const sm = instance.exports;
const bytes = () => new Uint8Array(sm.memory.buffer); // A new view, because memory can grow.
const view = () => new DataView(sm.memory.buffer);

function withBytes(data, call) {
  const ptr = sm.sm_alloc(data.length);
  bytes().set(data, ptr);
  try {
    return call(ptr, data.length);
  } finally {
    sm.sm_dealloc(ptr, data.length);
  }
}
const withText = (text, call) => withBytes(new TextEncoder().encode(text), call);
const read = (ptr, len) => new TextDecoder().decode(bytes().subarray(ptr, ptr + len));

const out = sm.sm_alloc(64); // Room for results.
const core = withBytes(new Uint8Array(16).fill(7), (ptr) => sm.sm_new(ptr));
assert.equal(sm.sm_abi(), 1);
const feed = (frame) => withText(JSON.stringify(frame), (ptr, len) => sm.sm_ingest(core, ptr, len));
const next = () => {
  const len = sm.sm_next_out(core, out);
  return len === 0 ? null : JSON.parse(read(view().getUint32(out, true), len));
};
// A function that returns `sm_str` takes the place for it as its first argument.
const str = (name, ...args) => {
  sm[name](out, core, ...args);
  return read(view().getUint32(out, true), view().getUint32(out + 4, true));
};

assert.equal(withText("token", (ptr, len) => sm.sm_opened(core, ptr, len)), 0);
assert.equal(next().t, "hello");
assert.equal(feed({ t: "welcome", v: 1, epoch: "e", cursor: 1 }), 0);
assert.equal(feed({ t: "rows", cursor: 1, full: true, put: [["run", "r_1", 1, { at: 1 }]] }), 0);
assert.equal(sm.sm_count(core, 1), 1);
assert.equal(JSON.parse(str("sm_welcome")).epoch, "e");

const timeline = withText("s_1", (ptr, len) => sm.sm_timeline(core, ptr, len));
assert.deepEqual(next(), { t: "watch", scope: "s_1", limit: 200 });
assert.equal(feed({ t: "page", scope: "s_1", items: [["i_1", 1, { n: 1, kind: "say", live: true }, ""]], more: false }), 0);

let text = "";
for (let i = 0; i < 20_000; i++) {
  const word = i % 9 === 8 ? "\n\n" : "**wörd** ";
  assert.equal(feed({ t: "text", item: "i_1", at: Buffer.byteLength(text.slice(-40)) + offset(i), s: word }), 0);
  text += word;
}
// The offset of the last 40 UTF-16 units, so that the length is not counted again each time.
function offset(i) {
  if (i === 0) return 0;
  offset.total = (offset.total ?? 0) + ((i - 1) % 9 === 8 ? 2 : 10);
  return offset.total - Buffer.byteLength(text.slice(-40));
}

const rowsPtr = sm.sm_rows(core, timeline, out);
const count = view().getUint32(out, true);
assert.equal(count, Math.ceil(20_000 / 9));
const row = (i) => {
  const at = rowsPtr + i * 48;
  const v = view();
  return { key: v.getBigUint64(at, true), item: v.getUint32(at + 8, true), off: v.getUint32(at + 12, true), len: v.getUint32(at + 16, true) };
};
const last = row(count - 1);
assert.equal(str("sm_item_text", last.item), text);
const spans = sm.sm_alloc(20 * 32);
assert.equal(sm.sm_spans(core, row(0).item, row(0).off, row(0).len, spans, 32), 15);
sm.sm_measured(core, timeline, last.key, 50.5);
assert.equal(sm.sm_height(core, timeline) - sm.sm_row_y(core, timeline, count - 1), 50.5);
assert.equal(sm.sm_row_index(core, timeline, last.key), BigInt(count - 1));
assert.notEqual(withText("hi", (ptr, len) => sm.sm_say(core, timeline, ptr, len, 0, 0)), 0);
assert.equal(next().args.text, "hi");
sm.sm_closed(core, 1000n, 0);
assert.equal(sm.sm_retry_at(core), 1125n);
sm.sm_free(core);
console.log(`wasm: a session with 20,000 deltas works, ${readFileSync(process.argv[2]).length} bytes`);
