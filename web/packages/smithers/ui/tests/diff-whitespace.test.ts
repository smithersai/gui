import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { DiffFile } from "../src/diff";
import { groupHunks, parseUnifiedFile } from "../src/diff-paginate";
import { hideWhitespaceChanges } from "../src/diff-whitespace";

/** The rows as a unified diff prints them, headers included. */
const rows = (file: DiffFile): string[] =>
  file.lines.map((line) => line.header === true ? line.text : `${{ context: " ", add: "+", del: "-" }[line.kind]}${line.text}`);

const patchOf = (header: string, ...body: string[]) => ["--- a/x.ts", "+++ b/x.ts", header, ...body, ""].join("\n");

/** What real git prints for two versions of a file, with `flags`. */
function gitDiff(before: string, after: string, ...flags: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "diff-whitespace-"));
  try {
    writeFileSync(join(dir, "before"), before);
    writeFileSync(join(dir, "after"), after);
    const result = spawnSync("git", ["-c", "core.autocrlf=false", "diff", "--no-index", "--no-color", "--no-ext-diff", ...flags, "before", "after"], {
      cwd: dir,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    });
    // 0: no difference; 1: a difference; anything else is git failing.
    if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hidden = (before: string, after: string) => hideWhitespaceChanges(parseUnifiedFile(gitDiff(before, after)));
const text = (...lines: string[]) => `${lines.join("\n")}\n`;
/** Hunk rows and ranges; what follows the second `@@` is git's guess at an enclosing function. */
const bare = (list: string[]) => list.map((row) => row.replace(/^(@@ .*? @@).*/, "$1"));

describe("hideWhitespaceChanges against git diff -w", () => {
  const body = Array.from({ length: 30 }, (_, index) => `step(${index})`);
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["a block wrapped in a condition", text("start()", ...body, "end()"), text("start()", "if (ready) {", ...body.map((line) => `  ${line}`), "}", "end()")],
    ["one real edit in a re-indented block", text(...body), text(...body.map((line, index) => index === 14 ? "\tstep(fourteen)" : `\t${line}`))],
    ["edits far apart in a re-indented block", text(...body), text(...body.map((line, index) => index === 4 || index === 24 ? `  changed(${index})` : `  ${line}`))],
    ["an insertion among re-aligned lines", text("a = 1", "bb = 2", "ccc = 3"), text("a   = 1", "bb  = 2", "dddd = 4", "ccc = 3")],
    ["a removal among re-aligned lines", text("a = 1", "bb = 2", "ccc = 3"), text("a   = 1", "ccc  = 3")],
    ["a re-indented block whose braces matched each other's", text("f {", "  if (a) {", "    one()", "  }", "  two()", "}"), text("f {", "  while (b) {", "    if (a) {", "      one()", "    }", "    two()", "  }", "}")],
    ["a blank line added", text("a", "b"), text("a", "", " b")],
  ];
  test.each(cases)("%s", (_name, before, after) => {
    const ours = hidden(before, after);
    const git = parseUnifiedFile(gitDiff(before, after, "-w"));
    expect(bare(rows(ours.file))).toEqual(bare(rows(git)));
    expect([ours.file.add, ours.file.del]).toEqual([git.add, git.del]);
    expect(ours.whitespaceOnly).toBe(false);
  });

  test.each([
    ["indentation", text("if (a) {", "b()", "}"), text("if (a) {", "  b()", "}")],
    ["trailing spaces", text("a", "b"), text("a  ", "b\t")],
    ["line endings", text("a", "b"), "a\r\nb\r\n"],
    ["a missing final newline", text("a", "b"), "a\nb"],
    ["spaces inside a line", text("a=1"), text("a = 1")],
  ])("%s alone leaves nothing", (_name, before, after) => {
    expect(gitDiff(before, after)).not.toBe("");
    expect(gitDiff(before, after, "-w")).toBe("");
    const ours = hidden(before, after);
    expect(ours).toMatchObject({ whitespaceOnly: true, file: { add: 0, del: 0, lines: [] } });
  });
});

describe("hideWhitespaceChanges leaves real changes alone", () => {
  test("a diff with no whitespace change comes back as the same object", () => {
    const file = parseUnifiedFile(patchOf("@@ -1,2 +1,2 @@ main()", " keep", "-old", "+new"));
    expect(hideWhitespaceChanges(file)).toEqual({ file, whitespaceOnly: false });
    expect(hideWhitespaceChanges(file).file).toBe(file);
  });

  test("a no-break space where a space was still shows", () => {
    const file = parseUnifiedFile(patchOf("@@ -1 +1 @@", "-a b", "+a\u00a0b"));
    expect(hideWhitespaceChanges(file).file).toBe(file);
  });

  test("an untouched hunk keeps its header while its neighbour goes", () => {
    const { file } = hideWhitespaceChanges(parseUnifiedFile(
      patchOf("@@ -1 +1 @@", "-a", "+ a", "@@ -40,2 +40,2 @@ main()", " keep", "-old", "+new"),
    ));
    expect(rows(file)).toEqual(["@@ -40,2 +40,2 @@ main()", " keep", "-old", "+new"]);
  });

  test("a cut patch keeps its warning and is never called whitespace only", () => {
    const file = parseUnifiedFile(patchOf("@@ -1,9 +1,9 @@", "-a", "+ a"));
    expect(file.partial).toBe(true);
    expect(hideWhitespaceChanges(file)).toMatchObject({ whitespaceOnly: false, file: { partial: true, add: 0, del: 0 } });
  });

  test("a binary file and an empty one are untouched", () => {
    const binary = parseUnifiedFile("Binary files a/x and b/x differ\n");
    expect(hideWhitespaceChanges(binary)).toEqual({ file: binary, whitespaceOnly: false });
  });

  test("a long hunk folds, and one left with too many changes shows as it came", () => {
    const old = Array.from({ length: 6000 }, (_, index) => `line ${index}`);
    const patch = (edited: (index: number) => boolean) => parseUnifiedFile(patchOf(
      "@@ -1,6000 +1,6000 @@",
      ...old.map((line) => `-${line}`),
      ...old.map((line, index) => edited(index) ? `+new ${index}` : `+  ${line}`),
    ));
    expect(hideWhitespaceChanges(patch((index) => index % 6 === 0)).file).toMatchObject({ add: 1000, del: 1000 });
    const over = patch((index) => index % 6 === 0 || index === 1);
    expect(hideWhitespaceChanges(over).file).toBe(over);
  });
});

test("whatever the edit, both sides still read as they did but for whitespace, and only changes are left out", () => {
  const line = fc.constantFrom<string>("", " ", "a", " a", "a ", "b", "\tb", "a b", "ab", "}", "  }");
  const version = fc.array(line, { maxLength: 24 });
  const squash = (value: string) => value.replace(/[ \t\r\n]+/g, "");
  fc.assert(fc.property(version, version, fc.integer({ min: 0, max: 5 }), (before, after, at) => {
    const patch = parseUnifiedFile(patchOf(
      `@@ -${at + 1},${before.length} +${at + 1},${after.length} @@`,
      ...before.map((value) => `-${value}`),
      ...after.map((value) => `+${value}`),
    ));
    const { file, whitespaceOnly } = hideWhitespaceChanges(patch);
    expect(file.add).toBe(file.lines.filter((row) => row.kind === "add").length);
    expect(file.del).toBe(file.lines.filter((row) => row.kind === "del").length);
    for (const row of file.lines) {
      if (row.header === true) continue;
      if (row.lnOld !== undefined) expect(squash(before[row.lnOld - at - 1]!)).toBe(squash(row.text));
      if (row.ln !== undefined) expect(after[row.ln - at - 1]!).toBe(row.text);
    }
    // A line no longer shown is one both sides hold, so what the two sides leave out is equal, in order.
    const left = (side: string[], shown: Set<number | undefined>) => side.filter((_, index) => !shown.has(index + at + 1)).map(squash);
    expect(left(before, new Set(file.lines.map((row) => row.lnOld)))).toEqual(left(after, new Set(file.lines.map((row) => row.ln))));
    expect(whitespaceOnly).toBe(before.length > 0 && before.map(squash).join("\n") === after.map(squash).join("\n") && before.length === after.length);
    // Each header's ranges count its own lines.
    if (file !== patch) {
      for (const hunk of groupHunks(file)) {
        const [, from, olds, to, news] = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(hunk.header)!;
        const old = hunk.lines.filter((row) => row.lnOld !== undefined);
        const now = hunk.lines.filter((row) => row.ln !== undefined);
        expect([old[0]!.lnOld, old.length, now[0]!.ln, now.length]).toEqual([from, olds, to, news].map(Number));
      }
    }
  }), { numRuns: 500 });
});
