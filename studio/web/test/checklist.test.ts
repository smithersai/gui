// The shared cases of protocol/CHECKLIST.md, and files that a seeded generator builds or damages.
import { expect, test } from "bun:test";
import { referencesIn } from "../../host/src/context.ts";
import vectors from "../../protocol/checklist-v1.json";
import { type Checklist, draft, parse } from "../checklist.ts";

const PATH = "docs/release.flow.md";
const EXAMPLE = await Bun.file(new URL("../../examples/checkout.flow.md", import.meta.url)).text();
const { limits, lines, texts } = vectors;
const files: readonly { name: string; text: string; list: Checklist | null }[] = vectors.files;
const drafts: readonly { name: string; list: Checklist; selected: boolean[]; text: string | null }[] = vectors.drafts;

const file = (title: string, steps: readonly string[]) =>
  [`# ${title}`, ...steps.map((step) => `- [ ] ${step}`), ""].join("\n");
const read = (text: string): Checklist => {
  const list = parse(PATH, text);
  if (list === null) throw new Error(`refused ${JSON.stringify(text)}`);
  return list;
};
const refuse = (text: string) => {
  if (parse(PATH, text) !== null) throw new Error(`accepted ${JSON.stringify(text)}`);
};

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

test("shared cases have the listed result", () => {
  expect(vectors.version).toBe(1);
  for (const path of vectors.paths.accepted) expect(parse(path, EXAMPLE), path).not.toBeNull();
  for (const path of vectors.paths.rejected) expect(parse(path, EXAMPLE), path).toBeNull();
  for (const { name, text, list } of files) expect(parse(PATH, text), name).toEqual(list);
  for (const { name, list, selected, text } of drafts) expect(draft(list, selected), name).toBe(text);
});

test("the example becomes plain text", () => {
  const list = read(EXAMPLE);
  expect(draft(list, [true, false, false, true])).toBe("Improve checkout\n- Test cancel\n- Review the diff");
  // Only a real `true` selects a step.
  expect(draft(list, ["yes", 1, {}, []] as unknown as boolean[])).toBeNull();
});

test("a text has the same result as a title and as a step", () => {
  for (const text of texts.accepted) {
    expect(read(file(text, ["Test", text]))).toEqual({ title: text.trim(), steps: ["Test", text.trim()] });
  }
  for (const text of texts.rejected) {
    refuse(file(text, ["Test"]));
    refuse(file("Release", ["Test", text]));
  }
});

test("a stray line refuses the file at every place", () => {
  const good = ["# Release", "- [ ] Test", "- [ ] Tag it"];
  const expected = read(good.join("\n"));
  for (let at = 0; at <= good.length; at += 1) {
    for (const ending of ["\n", "\r\n"]) {
      const insert = (line: string) => good.toSpliced(at, 0, line).join(ending);
      for (const line of lines.blank) expect(read(insert(line))).toEqual(expected);
      for (const line of lines.rejected) refuse(insert(line));
    }
  }
});

test("every character is kept exactly or refuses the file", () => {
  const ranges = vectors.hidden.map((range) => range.map((hex) => Number.parseInt(hex, 16)));
  const kept: string[] = [];
  const refused: string[] = [];
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue; // The next test covers half of a pair.
    const listed = ranges.some(([from = 0, to = 0]) => from <= code && code <= to);
    (listed ? refused : kept).push(String.fromCodePoint(code));
  }
  // 59 characters of four bytes and two letters stay below the limit of a step.
  for (let at = 0; at < kept.length; ) {
    const steps: string[] = [];
    for (; steps.length < 32 && at < kept.length; at += 59) steps.push(`a${kept.slice(at, at + 59).join("")}b`);
    expect(read(file("Release", steps)).steps).toEqual(steps);
  }
  for (const character of refused) {
    refuse(file(`a${character}b`, ["Test"]));
    refuse(file("Release", [`a${character}b`]));
  }
});

test("half of a surrogate pair refuses the file", () => {
  for (const half of ["\ud800", "\udbff", "\udc00", "\udfff", "\ud83e", "\uddf5\ud83e"]) {
    expect(parse(`docs/${half}.flow.md`, EXAMPLE)).toBeNull();
    refuse(file(`a${half}`, ["Test"]));
    refuse(file("Release", [`${half}b`]));
    refuse(`${EXAMPLE}${half}`);
    expect(draft({ title: "Release", steps: [`a${half}`] }, [true])).toBeNull();
  }
});

test("limits count UTF-8 bytes and hold at both edges", () => {
  const title = "é".repeat(limits.title / 2);
  expect(read(file(` ${title} `, ["Test"])).title).toBe(title);
  refuse(file(`${title}a`, ["Test"]));

  const step = "é".repeat(limits.step / 2);
  expect(read(file("Release", [` ${step} `])).steps).toEqual([step]);
  refuse(file("Release", [`${step}a`]));

  read(file("Release", Array<string>(limits.steps).fill("Test")));
  refuse(file("Release", Array<string>(limits.steps + 1).fill("Test")));

  const small = file("Größe", ["Test"]);
  const full = small + "\n".repeat(limits.file - Buffer.byteLength(small));
  expect(read(full)).toEqual(read(small));
  refuse(`${full}\n`);
  refuse("\n".repeat(limits.file));
  refuse("- [ ] Test\n".repeat(2 ** 16));

  const path = `${"é".repeat((limits.path - ".flow.md".length) / 2)}.flow.md`;
  expect(Buffer.byteLength(path)).toBe(limits.path);
  expect(parse(path, EXAMPLE)).not.toBeNull();
  expect(parse(`a${path}`, EXAMPLE)).toBeNull();
});

test("a built file is accepted exactly when every part is, and its text never narrows a request", () => {
  const next = random();
  const pick = (from: readonly string[]): string => from[next(from.length)] ?? "";
  const reference = `[Source src/slug.ts:1 · orchard@${"0123456789".repeat(4)}]`;
  let accepted = 0;
  for (let round = 0; round < 4_000; round += 1) {
    const written: string[] = [];
    const words: string[] = [];
    let good = true;
    const count = next(next(10) === 0 ? 40 : 6);
    for (let place = 0; place <= count; place += 1) {
      if (next(4) === 0) written.push(pick(lines.blank));
      const mark = place === 0 ? "# " : "- [ ] ";
      const kind = next(40);
      if (kind === 0) written.push(pick(lines.rejected));
      else if (kind === 1) written.push(mark + pick(texts.rejected));
      else {
        const text = pick(texts.accepted);
        written.push(mark + text);
        words.push(text.trim());
      }
      good &&= kind > 1;
    }
    const text = written.join(next(2) === 0 ? "\n" : "\r\n");

    const [title = "", ...steps] = words;
    const list = parse(PATH, text);
    expect(list, text).toEqual(good && count >= 1 && count <= 32 ? { title, steps } : null);
    if (list === null) continue;
    accepted += 1;

    const selected = steps.map(() => next(2) === 0);
    const chosen = steps.filter((_, index) => selected[index]);
    const shown = draft(list, selected);
    expect(shown).toBe(chosen.length === 0 ? null : [title, ...chosen.map((step) => `- ${step}`)].join("\n"));
    // The host still finds the reference of the person and no other one.
    if (shown !== null) expect(referencesIn(`Fix ${reference}\n${shown}\nThen stop.`)).toHaveLength(1);
  }
  expect(accepted).toBeGreaterThan(1_000);
  expect(accepted).toBeLessThan(3_600);
});

test("a damaged file is refused or read completely", () => {
  const pieces = [
    "", "a", " ", "\n", "\r", "\t", "#", "-", "[", "]", "x", "(", "<", "@", "# ", "- [ ] ", "[Source ", "\u202e", "\u200b", "🧵",
  ];
  const next = random();
  let accepted = 0;
  for (let round = 0; round < 20_000; round += 1) {
    let text = EXAMPLE;
    for (let left = next(4); left >= 0; left -= 1) {
      const at = next(text.length + 1);
      const end = at + next(3);
      // This can cut a surrogate pair in half.
      text = text.slice(0, at) + pieces[next(pieces.length)] + text.slice(end);
    }
    const list = parse(PATH, text);
    if (list === null) continue;
    accepted += 1;

    // Each visible line is one part of the list, so nothing was dropped or joined.
    const visible = text.split("\n").filter((line) => line.trim() !== "");
    const parts = [["# ", list.title], ...list.steps.map((step) => ["- [ ] ", step])];
    expect(visible.map((line, index) => {
      const mark = index === 0 ? "# " : "- [ ] ";
      return [line.slice(0, mark.length), line.slice(mark.length).trim()];
    })).toEqual(parts);
    expect(read(file(list.title, list.steps))).toEqual(list);
  }
  expect(accepted).toBeGreaterThan(1_000);
});
