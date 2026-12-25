/** `node --test test/text.test.mjs`: the rows and chunks of `text.ts`, on made-up files and on the real ones. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CHUNK_CHARS, CHUNK_ROWS, guessFrom, indexOf, isCut, LONG_LINE, readFile, rowOfLine } from "../src/text.ts";

/** A small seeded generator, so a failure can be run again. */
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
};

const PIECES = ["a", " ", "\n", "\r\n", "\r", "\t", "🙂", "é", "\u2028", "_", "}", "word", "x".repeat(300), "🙂".repeat(5000), "ab ".repeat(4000), "\n".repeat(200)];
const madeUp = (seed) => {
  const next = random(seed);
  return Array.from({ length: Math.floor(next() * 40) }, () => PIECES[Math.floor(next() * PIECES.length)]).join("");
};

const rowsOf = (file) => Array.from({ length: file.rowLines.length }, (_, row) => file.text.slice(file.rowStarts[row], file.rowStarts[row + 1]));

/** Everything the view relies on. */
const check = (text) => {
  const file = readFile(text);
  const rows = rowsOf(file);
  assert.equal(rows.join(""), text, "rows joined are the file");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  assert.equal(file.lines, lines.length, "line count");
  lines.forEach((line, index) => assert.ok(line.startsWith(rows[rowOfLine(file, index)].replace(/\n$/, "")), `line ${index} starts at its row`));
  for (const row of rows) {
    assert.ok(row.length <= LONG_LINE, "no row is longer than the limit");
    assert.ok(row.indexOf("\n") === -1 || row.indexOf("\n") === row.length - 1, "a row is one line");
    assert.ok(!/^[\udc00-\udfff]/.test(row), "no cut inside a surrogate pair");
  }
  assert.equal(file.chunkRows[0], 0);
  assert.equal(file.chunkRows.at(-1), rows.length);
  for (let chunk = 0; chunk < file.chunkRows.length - 1; chunk++) {
    const [from, to] = [file.chunkRows[chunk], file.chunkRows[chunk + 1]];
    assert.ok(to > from && to - from <= CHUNK_ROWS, "chunk size in rows");
    assert.ok(to - from === 1 || file.rowStarts[to] - file.rowStarts[from] <= CHUNK_CHARS, "chunk size in characters");
    assert.ok(!isCut(file, chunk) || to - from === 1, "a cut line's rows stand alone");
  }
};

test("rows and chunks hold the file exactly", () => {
  for (const text of ["", "\n", "a", "a\n", "a\r\nb", "\n\n", "x".repeat(LONG_LINE), "x".repeat(LONG_LINE + 1), "x".repeat(LONG_LINE) + "\n", "🙂".repeat(LONG_LINE)]) check(text);
  for (let seed = 0; seed < 500; seed++) check(madeUp(seed));
});

test("a cut leaves words whole", () => {
  const rows = rowsOf(readFile("alpha beta_gamma ".repeat(5000)));
  assert.ok(rows.length > 5);
  for (const row of rows.slice(0, -1)) assert.match(row, / $/);
});

test("the real files", () => {
  const fixtures = new URL("../dist/fixtures/", import.meta.url);
  const names = readdirSync(fixtures).filter((name) => !name.endsWith(".json"));
  assert.ok(names.length > 0, "scripts/lab.mjs copies the fixtures");
  for (const name of names) check(readFileSync(new URL(name, fixtures), "utf8"));
});

test("indexOf finds the last start at or before a target", () => {
  const starts = Uint32Array.of(0, 5, 9, 20);
  assert.deepEqual([0, 4, 5, 8, 9, 19, 20, 99].map((target) => indexOf(starts, target)), [0, 0, 1, 1, 2, 2, 2, 2]);
});

test("a guess starts at a line at the margin, within reach", () => {
  const text = `const a = \`\n  one\n  two\n\`\nfunction b() {\n${"  body\n".repeat(50)}}\n`;
  const end = text.indexOf("  body") + 7 * 20;
  assert.ok(text.slice(guessFrom(text, end, 170)).startsWith("function b()"));
  assert.equal(guessFrom(text, end, 40), end, "nothing at the margin in reach");
  assert.equal(guessFrom(text, end, 100_000), 0, "the start of the file is always right");
});
