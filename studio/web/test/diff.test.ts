import { expect, test } from "bun:test";
import { readDiffLine } from "../diff.mjs";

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
