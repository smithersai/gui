import { expect, test } from "bun:test";
import {
  diffPage, indexDiff, matchingFiles, readDiffLine, redundantHeader, sourceParts, visibleSource,
} from "../diff.mjs";

const PATCH = `diff --git a/q.sql b/q.sql
index 1..2 100644
--- a/q.sql
+++ b/q.sql
@@ -1,3 +1,3 @@
--- old comment
+++ counter
 same
-gone
\\ No newline at end of file
diff --git a/r b/r
new file mode 100644
--- /dev/null
+++ b/r
@@ -0,0 +1 @@
+x`;

test("the place of a diff line decides what it is", () => {
  let heading = false;
  const kinds = PATCH.split("\n").map((line) => {
    const read = readDiffLine(line, heading);
    heading = read.heading;
    return read.kind;
  });
  expect(kinds).toEqual([
    "file", "heading", "heading", "heading", "hunk", "remove", "add", "", "remove", "",
    "file", "heading", "heading", "heading", "hunk", "add",
  ]);
});

test("file navigation indexes the sealed patch with global line numbers and real hunk coordinates", async () => {
  const files = await indexDiff(PATCH);
  expect(files.map(({ path, added, removed, number }) => [path, added, removed, number])).toEqual([
    ["q.sql", 1, 2, 1], ["r", 1, 0, 11],
  ]);
  const first = files[0]!;
  const second = files[1]!;
  const page = diffPage(PATCH, first, first.end);
  expect(page.next).toBeNull();
  expect(page.lines.filter((line) => !redundantHeader(line, first.path)).map(({ text }) => text)).toEqual([
    "index 1..2 100644", "@@ -1,3 +1,3 @@", "--- old comment", "+++ counter", " same", "-gone", "\\ No newline at end of file",
  ]);
  expect(page.lines.slice(5).map(({ before, after }) => [before, after])).toEqual([
    ["1", ""], ["", "1"], ["2", "2"], ["3", ""], ["", ""],
  ]);
  const last = diffPage(PATCH, second, second.end).lines.at(-1);
  expect(last).toEqual({ number: 16, text: "+x", kind: "add", before: "", after: "1" });
  expect(PATCH.split("\n")[last!.number - 1]).toEqual(last!.text);
});

test("unusual paths, mode changes and unfamiliar headers never hide a second path", async () => {
  const patch = [
    "diff --git a/deep b/my file b/deep b/my file",
    "old mode 100644",
    "new mode 100755",
    'diff --git "a/quoted\\tfile" "b/quoted\\tfile"',
    "diff --git a/before b/after",
    "rename from before",
    "rename to after",
  ].join("\n");
  const files = await indexDiff(patch);
  expect(files.map(({ path }) => path)).toEqual(["deep b/my file", '"quoted\\tfile"', ""]);
  const visible = files.flatMap((file) => diffPage(patch, file, file.end).lines
    .filter((item) => !redundantHeader(item, file.path)).map(({ text }) => text));
  expect(visible).toEqual(["old mode 100644", "new mode 100755", "diff --git a/before b/after", "rename from before", "rename to after"]);
  expect(redundantHeader({ kind: "heading", text: "+++ b/other" }, "file")).toBe(false);
  expect(redundantHeader({ kind: "add", text: "+++ b/file" }, "file")).toBe(false);
});

test("every page boundary preserves text, quote numbers and both source lines", async () => {
  const body = [
    "@@ -10,2 +20,2 @@",
    ...Array.from({ length: 544 }, (_, i) => {
      if (i === 137) return "-" + "z".repeat(66000);
      if (i === 362) return "@@ -100,1 +600,1 @@ more";
      return ["+one", "-two", " same", "\\ No newline at end of file"][i % 4];
    }),
  ];
  const patch = body.join("\n") + "\n";
  const file = (await indexDiff(patch))[0]!;
  let page = diffPage(patch, file, file.end);
  let count = 0;
  let old = 10;
  let after = 20;
  for (;;) {
    expect(page.lines.length).toBeGreaterThan(0);
    expect(page.lines.length).toBeLessThanOrEqual(160);
    for (const line of page.lines) {
      expect(line.text).toBe(body[count++]);
      expect(line.number).toBe(count);
      if (line.text.endsWith("@@ more")) {
        old = 100;
        after = 600;
      }
      expect(line.before).toBe(/^[- ]/.test(line.text) ? String(old++) : "");
      expect(line.after).toBe(/^[+ ]/.test(line.text) ? String(after++) : "");
    }
    if (page.next === null) break;
    page = diffPage(patch, page.next, file.end);
  }
  expect(count).toBe(body.length);
});

test("oversized navigation falls back to the full patch and a superseded load can yield", async () => {
  const many = "diff --git a/f b/f\n".repeat(8200);
  const files = await indexDiff(many);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({ raw: true, end: many.length, offset: 0, number: 1 });
  expect(await indexDiff(" x\n".repeat(100000), () => true)).toEqual([]);
  expect(await indexDiff("")).toEqual([]);
});

test("source colors preserve every character and never interpret markup", () => {
  const text = 'export const emoji = "🍋"; alert(23) // <svg onload="run()">';
  const parts = sourceParts(text);
  expect(parts.map(({ text }) => text).join("")).toBe(text);
  expect(parts.filter(({ tone }) => tone !== "").map(({ tone }) => tone)).toEqual([
    "keyword", "keyword", "string", "call", "number", "comment",
  ]);
  for (const line of ["'\\'quote'", "let ".repeat(300), "var ".repeat(4000), "é\tℤ", ""]) {
    const spans = sourceParts(line);
    expect(spans.map(({ text }) => text).join("")).toBe(line);
    expect(spans.length).toBeLessThanOrEqual(66);
  }
  expect(visibleSource("a\r\x1b[2K\u202eb\u2069")).toBe("a␍\\u{1b}[2K\\u{202e}b\\u{2069}");
});

test("the file picker prefers exact paths and only narrows complete results", () => {
  const listing = {
    paths: ["test/foo.ts.test", "lib/FOO.ts", "foo.ts", "src/other.ts"], filter: "", more: false,
  };
  expect(matchingFiles(listing, "foo.ts")).toEqual(["foo.ts", "lib/FOO.ts", "test/foo.ts.test"]);
  expect(matchingFiles(listing, "missing")).toEqual([]);
  expect(matchingFiles({ ...listing, more: true }, "foo")).toBeNull();
  expect(matchingFiles({ ...listing, filter: "foo" }, "other")).toBeNull();
  expect(matchingFiles({ ...listing, more: true }, "")).toEqual(listing.paths);
  const path = "src/Cafe\u0301.ts";
  expect(matchingFiles({ ...listing, paths: [path] }, "café")).toEqual([path]);
});
