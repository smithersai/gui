/**
 * The engine against two oracles that share no code with it: xterm.js, screen
 * by screen, on generated streams; and tmux, on recorded ones.
 *
 *   DIST=dist REC=recordings NODE_MODULES=... node --test test/engine.test.mjs
 *
 * `ENGINE=broken-utf8` (or another broken build) runs the same checks on a
 * runtime broken on purpose. test/controls.test.mjs expects each to fail.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.env.DIST ?? join(here, "../dist"));
const rec = resolve(process.env.REC ?? join(here, "../recordings"));
const { Terminal: XTerm } = createRequire(join(resolve(process.env.NODE_MODULES ?? join(here, "../node_modules")), "x.js"))("@xterm/headless");
const { Ledger, Search, Terminal, cellsOf, widthOf } = await import(pathToFileURL(join(dist, `${process.env.ENGINE ?? "engine"}.mjs`)));

const encoder = new TextEncoder();
/** A small seeded generator, so a failure names the stream that caused it. */
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const slices = (bytes, next, most) => {
  const out = [];
  for (let at = 0; at < bytes.length; ) {
    const size = 1 + Math.floor(next() * most);
    out.push(bytes.subarray(at, at + size));
    at += size;
  }
  return out;
};

const words = ["build", "ok", "naïve", "你好", "世界 ", "→", "file.ts:12", "x".repeat(30), "é", "한국어", "Ω≈ç"];
/**
 * Output a program could write: text, wrapping, cursor moves, erasing, regions,
 * edits and the alternate screen. Two things tmux and this engine agree on and
 * xterm.js does its own way are left out: `CSI S` scrolls rows into history
 * (xterm.js drops them), and a restored cursor returns to its place on the
 * screen (in xterm.js it moves with the text if that scrolled). So are
 * backgrounds: a colored blank at a line's end is part of the line here.
 */
const stream = (next, cols, rows, steps) => {
  const pick = (list) => list[Math.floor(next() * list.length)];
  const n = (most) => 1 + Math.floor(next() * most);
  const parts = [];
  let alternate = false;
  for (let i = 0; i < steps; i++) {
    const kind = next();
    if (kind < 0.42) parts.push(`${pick(words)} ${pick(words)}`);
    else if (kind < 0.6) parts.push("\r\n");
    else if (kind < 0.63) parts.push("\n");
    else if (kind < 0.66) parts.push("\r");
    else if (kind < 0.68) parts.push("\t");
    else if (kind < 0.7) parts.push("\b");
    else if (kind < 0.78) parts.push(`\x1b[${pick(["0", "1", "31", "3", "38;5;120", "38;2;1;2;3", "39;49", "4:3", "23"])}m`);
    else if (kind < 0.81) parts.push(`\x1b[${n(rows)};${n(cols)}H`);
    else if (kind < 0.84) parts.push(`\x1b[${n(4)}${pick(["A", "B", "C", "D", "E", "F", "G", "d"])}`);
    else if (kind < 0.87) parts.push(`\x1b[${pick(["", "1", "2"])}K`);
    else if (kind < 0.88) parts.push(`\x1b[${pick(["", "2"])}J`);
    else if (kind < 0.92) parts.push(`\x1b[${n(3)}${pick(["L", "M", "P", "@", "X", "T", "b"])}`);
    else if (kind < 0.93) parts.push(`\x1b[${n(rows - 2)};${rows}r`);
    else if (kind < 0.94) parts.push("\x1b[r");
    else if (kind < 0.95) parts.push(pick(["\x1bM", "\x1bD", "\x1bE", "\x1b7\x1b[2;3Hstatus\x1b8"]));
    else if (kind < 0.96) parts.push(pick(["\x1b[4h", "\x1b[4l"]));
    else if (kind < 0.965) parts.push("\x1b(0lqqk\x1b(B");
    else if (kind < 0.975) parts.push(`\x1b]8;;https://example.test/${n(9)}\x07link\x1b]8;;\x1b\\`);
    else if (kind < 0.98) parts.push("\x1b]0;a title\x07\x1bPq ignored\x1b\\");
    else if (kind < 0.985) {
      alternate = !alternate;
      parts.push(alternate ? "\x1b[r\x1b[?1049h\x1b[H" : "\x1b[?1049l");
    }
  }
  return `${parts.join("")}${alternate ? "\x1b[?1049l" : ""}\x1b[4l\x1b[r\x1b[m`;
};

/** Every line xterm.js holds, wrapped rows joined, blank ends cut. */
const xtermLines = (term) => {
  const buffer = term.buffer.normal;
  const out = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    const text = line.translateToString(true);
    if (line.isWrapped && out.length > 0) out[out.length - 1] += text;
    else out.push(text);
  }
  return out.map((line) => line.trimEnd());
};
const xterm = async (chunks, cols, rows) => {
  const term = new XTerm({ cols, rows, scrollback: 100_000, allowProposedApi: true });
  for (const chunk of chunks) await new Promise((done) => term.write(chunk, done));
  return term;
};
const ours = (chunks, cols, rows) => {
  const term = new Terminal(cols, rows);
  for (const chunk of chunks) term.write(chunk);
  return term;
};
const lines = (term) => term.lines().map((line) => line.trimEnd());

describe("against xterm.js", () => {
  const streams = Number(process.env.STREAMS ?? 400);
  test(`${streams} generated streams, each cut into random slices, give the same lines, screen and cursor`, async () => {
    for (let seed = 1; seed <= streams; seed++) {
      const next = random(seed);
      const cols = 20 + Math.floor(next() * 80);
      const rows = 5 + Math.floor(next() * 25);
      const bytes = encoder.encode(stream(next, cols, rows, 300));
      const theirs = await xterm([bytes], cols, rows);
      const term = ours(slices(bytes, next, 7), cols, rows);
      assert.deepEqual(lines(term), xtermLines(theirs), `seed ${seed}: lines`);
      assert.deepEqual([term.x, term.y], [Math.min(theirs.buffer.normal.cursorX, cols - 1), theirs.buffer.normal.cursorY], `seed ${seed}: cursor`);
    }
  });

  test("a line's style changes fall on the same characters", async () => {
    const text = "plain \x1b[1;31mred bold\x1b[0m then \x1b[38;2;9;8;7;48;5;20mboth\x1b[49m half\x1b[m 你\x1b[4m好\x1b[24m end";
    const theirs = await xterm([encoder.encode(text)], 200, 4);
    const term = ours([...encoder.encode(text)].map((byte) => Uint8Array.of(byte)), 200, 4);
    const line = theirs.buffer.normal.getLine(0);
    for (let x = 0; x < term.extent(0); x++) {
      const cell = line.getCell(x);
      if (cell.getWidth() === 0) continue;
      const style = term.styles.all[term.rows[0].st[x]];
      const color = cell.isFgRGB() ? 0x1000000 | cell.getFgColor() : cell.isFgPalette() ? cell.getFgColor() + 1 : 0;
      const back = cell.isBgRGB() ? 0x1000000 | cell.getBgColor() : cell.isBgPalette() ? cell.getBgColor() + 1 : 0;
      assert.deepEqual([style.fg, style.bg, style.flags & 1, (style.flags & 8) / 8], [color, back, cell.isBold() ? 1 : 0, cell.isUnderline() ? 1 : 0], `cell ${x}`);
    }
  });
});

describe("against tmux", { skip: existsSync(join(rec, "pane.bin")) ? false : "no recording: run record.py" }, () => {
  const pane = new Uint8Array(readFileSync(join(rec, "pane.bin")));
  const text = (name) => readFileSync(join(rec, name), "utf8").replace(/\n$/, "").split("\n").map((line) => line.trimEnd());
  test("characters are as wide as this tmux takes them to be", () => {
    const columns = JSON.parse(readFileSync(join(rec, "columns.json"), "utf8"));
    const wrong = Object.entries(columns).filter(([text, width]) => {
      const term = ours([encoder.encode(text)], 80, 5);
      return term.x !== width || cellsOf(text).reduce((sum, { cells }) => sum + cells, 0) !== width;
    });
    assert.deepEqual(wrong, []);
    assert.ok(Object.keys(columns).length > 20);
  });
  for (const [name, most] of [["whole", Infinity], ["in slices of 1 to 7 bytes", 7]]) {
    test(`a recorded session with resizes, ${name}: every line tmux kept, in order, and its screen`, () => {
      const chunks = most === Infinity ? [pane] : slices(pane, random(7), most);
      const term = ours(chunks, 80, 24);
      const truth = text("truth.txt");
      const mine = lines(term);
      while (mine.at(-1) === "") mine.pop();
      while (truth.at(-1) === "") truth.pop();
      assert.equal(mine.length, truth.length);
      for (let i = 0; i < truth.length; i++) assert.equal(mine[i], truth[i], `line ${i}`);
      const screen = text("screen.txt");
      while (screen.length < term.height) screen.push("");
      assert.deepEqual(term.rows.map((_, y) => term.text(y).trimEnd()), screen);
    });
  }
});

describe("the ledger", () => {
  const fill = (count, cols = 80) => {
    const term = new Terminal(cols, 10);
    const out = [];
    for (let i = 0; i < count; i++) out.push(`#${i} ${"word ".repeat(i % 40)}${i % 9 === 0 ? "你好" : ""}`);
    term.write(encoder.encode(`${out.join("\r\n")}\r\n`));
    return { term, out: out.map((line) => line.trimEnd()) };
  };

  test("gives back each line by number across sealed blocks", () => {
    const { term, out } = fill(20_000);
    assert.ok(term.ledger.blocks.length > 10);
    for (let i = 0; i < term.ledger.end; i += 37) assert.equal(term.ledger.line(i).text.trimEnd(), out[i]);
  });

  test("row arithmetic agrees with laying every line out, at any width", () => {
    const { term } = fill(3000);
    for (const width of [23, 48, 80, 200]) {
      let row = 0;
      for (let i = 0; i < term.ledger.end; i++) {
        const { text } = term.ledger.line(i);
        if (i % 101 === 0) {
          assert.equal(term.ledger.rowOf(i, width), row);
          assert.deepEqual(term.ledger.lineAt(row, width), { line: i, row });
        }
        let x = 0;
        row += 1;
        for (const char of text) {
          const wide = widthOf(char.codePointAt(0));
          if (x + wide > width) [x, row] = [0, row + 1];
          x += wide;
        }
      }
      assert.equal(term.ledger.rows(width), row);
    }
  });

  test("search finds what a scan of the lines finds, newest first, in any case", () => {
    const { term, out } = fill(20_000);
    const search = new Search(term.ledger, "#19", {});
    while (!search.step(0));
    const expected = out.slice(0, term.ledger.end).flatMap((line, i) => (line.includes("#19") ? [i] : [])).reverse();
    assert.deepEqual(Array.from({ length: search.count }, (_, i) => search.hit(i).line), expected);
    const word = new Search(term.ledger, "WORD WORD #", {});
    while (!word.step(5));
    assert.equal(word.count, 0);
    const wide = new Search(term.ledger, "你好", { caseSensitive: true });
    while (!wide.step(5));
    assert.equal(wide.count, out.slice(0, term.ledger.end).filter((line) => line.includes("你好")).length);
  });

  test("a bound lets the oldest lines go and keeps the numbers of the rest", () => {
    const term = new Terminal(80, 10, new Ledger(200_000));
    for (let i = 0; i < 20_000; i++) term.write(encoder.encode(`#${i} some output\r\n`));
    assert.ok(term.ledger.dropped > 0);
    assert.equal(term.ledger.line(term.ledger.dropped).text, `#${term.ledger.dropped} some output`);
    assert.equal(term.ledger.line(term.ledger.end - 1).text, `#${term.ledger.end - 1} some output`);
  });

  test("resizing back and forth loses and repeats nothing", () => {
    const { term, out } = fill(5000, 90);
    for (const [cols, rows] of [[40, 30], [130, 8], [61, 50], [90, 10]]) term.resize(cols, rows);
    assert.deepEqual(lines(term).slice(0, out.length), out);
  });
});
