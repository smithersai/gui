// The shared cases of protocol/SPOKEN.md, every short line of its words, and lines that a seeded
// generator damages.
import { expect, test } from "bun:test";
import vectors from "../../protocol/spoken-v1.json";
import { type Intent, parse } from "../spoken.ts";

const MARKS = ["", ".", "?", "!"];
const { limit } = vectors;
const listed = Object.entries(vectors.phrases) as [Intent, string[]][];
const phrases = new Map(listed.flatMap(([intent, said]) => said.map((phrase) => [phrase, intent] as const)));
const words = [...new Set([...phrases.keys()].flatMap((phrase) => phrase.split(" ")))];
const meaning = (said: string): Intent | null => phrases.get(said) ?? null;

const check = (text: string, expected: Intent | null) => {
  const found = parse(text);
  if (found !== expected) throw new Error(`${JSON.stringify(text)} means ${found} instead of ${expected}`);
};

/** The meaning by another route. One expression per intent, built from the shared phrases. */
const FORMS = listed.map(([intent, said]) => {
  const either = said.join("|").replaceAll(" ", " +").replaceAll("'", "['\u2019]");
  return [intent, new RegExp(`^ *smithers,? +(?:${either})[.?!]? *$`, "i")] as const;
});
const expected = (text: string): Intent | null =>
  text.length > limit ? null : FORMS.find(([, form]) => form.test(text))?.[0] ?? null;

/** Numbers that are the same in every run. */
function random(): (limit: number) => number {
  let state = 0x9e3779b9;
  return (limit) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
}

test("shared cases have the listed meaning", () => {
  expect(vectors.version).toBe(1);
  expect(listed.map(([intent]) => intent)).toEqual([
    "status", "attention", "recap", "changes", "evidence", "files", "back",
  ]);
  expect(phrases.size).toBe(listed.flatMap(([, said]) => said).length); // No phrase is listed twice.
  for (const { text, intent } of vectors.accepted) check(text, intent as Intent);
  for (const [reason, lines] of Object.entries(vectors.rejected)) {
    for (const line of lines) expect(parse(line), `${reason}: ${JSON.stringify(line)}`).toBeNull();
  }
});

test("every phrase is a request in every listed form", () => {
  for (const [phrase, intent] of phrases) {
    for (const comma of ["", ","]) {
      for (const mark of MARKS) {
        for (const gap of [" ", "   "]) {
          for (const apostrophe of ["'", "\u2019"]) {
            const text = `Smithers${comma} ${phrase}${mark}`.replaceAll(" ", gap).replaceAll("'", apostrophe);
            check(text, intent);
            check(text.toUpperCase(), intent);
            check(text.toLowerCase(), intent);
            for (const more of [",", " ?", "!!"]) check(text + more, null);
          }
        }
      }
    }
  }
});

test("no other line of up to four of these words is a request", () => {
  let lines = [""];
  for (let length = 1; length <= 4; length += 1) {
    lines = lines.flatMap((line) => words.map((word) => `${line} ${word}`));
    for (const line of lines) check(`Smithers,${line}`, meaning(line.slice(1)));
  }
});

test("a phrase with one word added, removed or replaced is another phrase or dictation", () => {
  const others = ["not", "don't", "and", "please", "all", "my", "approve", "stop", "branch", "Smithers,"];
  for (const phrase of phrases.keys()) {
    const said = phrase.split(" ");
    for (let at = 0; at <= said.length; at += 1) {
      const lines = [said.toSpliced(at, 1)];
      for (const word of [...words, ...others]) lines.push(said.toSpliced(at, 0, word), said.toSpliced(at, 1, word));
      for (const line of lines) check(`Smithers, ${line.join(" ")}`, meaning(line.join(" ")));
    }
  }
});

test("two requests in one line are dictation", () => {
  for (const first of phrases.keys()) {
    for (const second of phrases.keys()) {
      for (const join of [" ", " and ", ", ", ". ", "? ", "? Smithers, "]) {
        check(`Smithers, ${first}${join}${second}`, null);
      }
    }
  }
});

test("each character is allowed only where the format names it", () => {
  // Every UTF-16 code unit, so this includes both halves of all surrogate pairs.
  for (let unit = 0; unit <= 0xffff; unit += 1) {
    const character = String.fromCharCode(unit);
    for (const { before, after, allowed } of vectors.characters) {
      const text = before + character + after;
      if ((parse(text) !== null) !== allowed.includes(character)) throw new Error(JSON.stringify(text));
    }
  }
});

test("the limit counts characters and holds at both edges", () => {
  for (const [phrase, intent] of phrases) {
    // A curly apostrophe has three bytes and counts once.
    const text = `Smithers, ${phrase.replace("'", "\u2019")}?`;
    const spaces = " ".repeat(limit - text.length);
    for (const full of [spaces + text, text.replace(" ", `${spaces} `), text + spaces]) {
      expect(full).toHaveLength(limit);
      check(full, intent);
      check(`${full} `, null);
    }
  }
  check(`Smithers, go back${" ".repeat(2 ** 20)}`, null);
});

test("a damaged line keeps an exact meaning or is dictation", () => {
  const pieces = [
    "", "", " ", ",", ".", "?", "'", "\u2019", "K", "\u212a", "the ", "me ", "not ", "\n", "\t", "\u00a0", "\u200b", "\ud800",
  ];
  const rounds = 50_000;
  const said = [...phrases.keys()];
  const next = random();
  const pick = (from: readonly string[]): string => from[next(from.length)] ?? "";
  let accepted = 0;
  for (let round = 0; round < rounds; round += 1) {
    let text = "";
    for (const character of `Smithers${pick(["", ","])} ${pick(said)}${pick(MARKS)}`) {
      text += next(2) === 0 ? character.toUpperCase() : character;
      if (character === " ") text += " ".repeat(next(3));
    }
    for (let left = next(4); left > 0; left -= 1) {
      const at = next(text.length + 1);
      text = text.slice(0, at) + pick(pieces) + text.slice(at + next(3));
    }
    const intent = expected(text);
    check(text, intent);
    if (intent !== null) accepted += 1;
  }
  // About a quarter of the lines are not damaged at all.
  expect(accepted).toBeGreaterThan(rounds * 0.2);
  expect(accepted).toBeLessThan(rounds * 0.6);
});
