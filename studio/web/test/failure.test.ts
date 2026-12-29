// The shared cases of protocol/FAILURE.md, logs that a seeded generator builds or damages, and the lines
// that the host writes for a real run.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCheck } from "../../host/src/checks.ts";
import { referencesIn } from "../../host/src/context.ts";
import { MERGE_MARKERS } from "../../host/src/enact.ts";
import vectors from "../../protocol/failure-v1.json";
import { failureExcerpt } from "../failure.ts";

type Proof = typeof vectors.command;
type Edit = { name: string; proof: string; from: string; to: string; shown: string[] | null };

const { command, limits, markers, subjects } = vectors;
const edits: readonly Edit[] = vectors.edits;
const REFERENCE = `[Source src/slug.ts:1 · orchard@${"0123456789".repeat(4)}]`;
const EARLIER = "[earlier output left out]";
const HIDDEN = vectors.hidden.map((range) => range.map((hex) => Number.parseInt(hex, 16)));

const isHidden = (code: number) => HIDDEN.some(([from = 0, to = 0]) => from <= code && code <= to);
const isControl = (code: number) => code < 0x20 || (code >= 0x7f && code <= 0x9f);
const read = ({ candidate, id, revision }: Proof, log: string) => failureExcerpt(id, revision, candidate, log);

/** The same failure with other output. */
const withOutput = (output: readonly string[]) =>
  [...command.log.slice(0, command.log.indexOf("exit code 1") + 2), ...output, ""].join("\n");

/** What holds for every excerpt, whatever the output was. */
function check(proof: Proof, text: string): void {
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limits.excerpt);
  const codes = Array.from(text, (character) => character.codePointAt(0) ?? 0);
  expect(codes.filter((code) => code !== 10 && (isControl(code) || isHidden(code)))).toEqual([]);
  const [title, notice, ...lines] = text.split("\n");
  expect([title, notice]).toEqual(proof.excerpt.slice(0, 2));
  expect(lines.filter((line) => !/^> ./u.test(line))).toEqual([]);
  // The host still finds the reference of the person and no other one.
  expect(referencesIn(`Fix ${REFERENCE}\n\n${text}\nThen stop.`)).toHaveLength(1);
}

/** The complete excerpt and the output lines in it. */
function shown(output: readonly string[]): { text: string; lines: string[] } {
  const text = read(command, withOutput(output));
  if (text === null) throw new Error(`refused ${JSON.stringify(output)}`);
  check(command, text);
  return { text, lines: text.split("\n").slice(4).map((line) => line.slice(2)) };
}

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
  for (const proof of [command, markers]) {
    const text = read(proof, proof.log.join("\n"));
    expect(text).toBe(proof.excerpt.join("\n"));
    check(proof, text ?? "");
  }
  for (const { from, name, proof: kind, shown, to } of edits) {
    expect(["command", "markers"], name).toContain(kind);
    const proof = kind === "command" ? command : markers;
    const [log, excerpt] = [proof.log.join("\n"), proof.excerpt.join("\n")];
    const [before = "", after = ""] = shown ?? [];
    expect([log.includes(from), excerpt.includes(before)], name).toEqual([true, true]);
    const expected = shown === null ? null : excerpt.replace(before, () => after);
    expect(read(proof, log.replace(from, () => to)), name).toBe(expected);
  }
  for (const { candidate, id, name, revision } of subjects) {
    expect(failureExcerpt(id, revision, candidate, command.log.join("\n")), name).toBeNull();
  }
});

test("values that only JavaScript can pass are refused", () => {
  const { candidate, id } = command;
  const log = command.log.join("\n");
  for (const revision of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3" as unknown as number]) {
    expect(failureExcerpt(id, revision, candidate, log)).toBeNull();
  }
  for (const missing of [null, undefined, 7, {}, [log]] as unknown as string[]) {
    expect(failureExcerpt(id, 3, candidate, missing)).toBeNull();
  }
  for (const half of ["\ud800", "\udbff", "\udc00", "\udfff", "\uddf5\ud83e"]) {
    expect(read(command, withOutput([`a${half}b`]))).toBeNull();
  }
});

test("every character is kept, removed or refuses the log", () => {
  const kept: string[] = [];
  const hidden: string[] = [];
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue; // The test above covers half of a pair.
    const character = String.fromCodePoint(code);
    if (isControl(code)) {
      if (character !== "\n") expect(read(command, withOutput([`a${character}b`]))).toBeNull();
    } else (isHidden(code) ? hidden : kept).push(character);
  }
  // Five lines of 90 characters of four bytes stay below both limits.
  const each = (characters: readonly string[], use: (lines: string[]) => void) => {
    for (let at = 0; at < characters.length; ) {
      const lines: string[] = [];
      for (; lines.length < 5 && at < characters.length; at += 90) lines.push(`a${characters.slice(at, at + 90).join("")}b`);
      use(lines);
    }
  };
  each(kept, (lines) => expect(shown(lines).lines).toEqual(lines));
  each(hidden, (lines) => expect(shown(lines).lines).toEqual(lines.map(() => "ab")));
});

test("limits count UTF-8 bytes and keep the end", () => {
  const full = "é".repeat(limits.line / 2);
  expect(shown([full]).lines).toEqual([full]);
  expect(shown([`a${full}`]).lines).toEqual([`a${full.slice(1)}…`]);

  // Every line takes four bytes, so less than that stays free.
  const { lines, text } = shown([...Array<string>(5_000).fill("x"), "the last failure"]);
  expect(Buffer.byteLength(text)).toBeGreaterThan(limits.excerpt - 4);
  expect([lines[0], lines.at(-1)]).toEqual([EARLIER, "the last failure"]);

  // The longest facts still leave room for four of the longest lines.
  const id = "i".repeat(128);
  const long = "x".repeat(limits.line + 1);
  const log = withOutput(Array<string>(5).fill(long))
    .replace("Command of tests", `Command of ${id}`)
    .replace("requirement tests", `requirement ${id}`)
    .replace("command bun", `command ${long}`);
  const most = failureExcerpt(id, Number.MAX_SAFE_INTEGER, command.candidate, log) ?? "";
  expect(Buffer.byteLength(most)).toBeLessThanOrEqual(limits.excerpt);
  expect(most).toEndWith(`\n> ${EARLIER}${`\n> ${long.slice(1)}…`.repeat(4)}`);
});

test("many findings are counted and only the last are shown", () => {
  const readFindings = (marked: number, count: number) => read(markers, [
    ...markers.log.slice(0, 5),
    `900 added lines read, ${marked} with a marker`,
    ...Array.from({ length: count }, (_, index) => `src/slug.ts line ${index + 1} starts with >>>>>>>`),
    "",
  ].join("\n"));
  for (const marked of [200, 201, 900]) {
    const text = readFindings(marked, 200) ?? "";
    check(markers, text);
    expect(text).toContain(`\n> 900 added lines read, ${marked} with a marker\n> ${EARLIER}\n`);
    expect(text).toEndWith("\n> src/slug.ts line 200 starts with >>>>>>>");
  }
  for (const [marked, count] of [[200, 199], [201, 201], [901, 200]] as const) {
    expect(readFindings(marked, count)).toBeNull();
  }
});

test("built output is shown from its end without a gap", () => {
  const next = random();
  let cut = 0;
  for (let round = 0; round < 4_000; round += 1) {
    const output: string[] = [];
    const expected: string[] = [];
    for (let left = next(next(4) === 0 ? 200 : 20); left >= 0; left -= 1) {
      const count = next(250);
      const [raw = "", line = ""] = next(20) === 0
        ? ["é".repeat(count), `${"é".repeat(Math.min(count, 200))}${count > 200 ? "…" : ""}`]
        : vectors.output[next(vectors.output.length)] ?? [];
      output.push(raw);
      if (line !== "") expected.push(line);
    }
    const { lines, text } = shown(output);
    if (Bun.deepEquals(lines, expected)) continue;
    cut += 1;
    const first = expected.length - (lines.length - 1);
    expect(lines).toEqual([EARLIER, ...expected.slice(first)]);
    // The next line would not have fit.
    expect(Buffer.byteLength(`${text}\n> ${expected[first - 1]}`)).toBeGreaterThan(limits.excerpt);
  }
  expect(cut).toBeGreaterThan(300);
  expect(cut).toBeLessThan(3_500);
});

test("a damaged log is refused or still names the same failure", () => {
  const pieces = [
    "", "a", "0", " ", "\n", "\n\n", "\r", "\u001b[31m", "@", ">", "[Source ", "result passed\n", "/Users/a", "\u202e", "\u200b", "🧵",
  ];
  const next = random();
  for (const proof of [command, markers]) {
    let accepted = 0;
    for (let round = 0; round < 20_000; round += 1) {
      let log = proof.log.join("\n");
      for (let left = next(3); left >= 0; left -= 1) {
        const at = next(log.length + 1);
        const end = at + next(3);
        // This can cut a surrogate pair in half.
        log = log.slice(0, at) + pieces[next(pieces.length)] + log.slice(end);
      }
      const text = read(proof, log);
      if (text === null) continue;
      accepted += 1;
      check(proof, text);
      const lines = log.split("\n");
      expect([0, 1, 3, 4].map((at) => lines[at])).toEqual([0, 1, 3, 4].map((at) => proof.log[at]));
    }
    expect(accepted, proof.id).toBeGreaterThan(300);
  }
});

test("the lines that the host writes for a failed run are read", async () => {
  expect(markers.log[0]).toBe(MERGE_MARKERS.title);
  const root = await realpath(await mkdtemp(join(tmpdir(), "studio-failure-")));
  try {
    const [project, stateDir, runner] = [join(root, "project"), join(root, "state"), join(root, "tools", "cfbox")];
    for (const folder of [project, join(stateDir, "scratch"), dirname(runner)]) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
    }
    // A stand-in that never uses the network. Its eighth argument is the folder to upload.
    const script = ["#!/bin/sh", 'echo "at $8/src/slug.ts"', 'echo "signed in as Person"', 'echo "1 fail" >&2', "exit 1", ""];
    await writeFile(runner, script.join("\n"), { mode: 0o755 });
    const { lines, verdict } = await runCheck({
      command: { runner, run: ["bun", "test"], files: ["src/slug.ts"], minutes: 5, confirmed: "send-listed-files-to-cloudflare" },
      git: {
        export: async (_project: string, _tree: string, folder: string) => {
          await mkdir(join(folder, "src"));
          await writeFile(join(folder, "src/slug.ts"), "export const limit = 40\n");
        },
      },
      project, stateDir, tree: "1".repeat(40), signal: new AbortController().signal,
    });
    expect(verdict).toBe("failed");
    const text = read(command, [...command.log.slice(0, 6), "src/slug.ts", "", ...lines, ""].join("\n"));
    expect(text?.split("\n")).toEqual([
      ...command.excerpt.slice(0, 2),
      "> command bun test", "> exit code 1", "> at [local path]", "> [line withheld]", "> 1 fail",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
