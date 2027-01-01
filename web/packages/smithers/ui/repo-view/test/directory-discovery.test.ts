import { expect, test } from "bun:test";
import { directoriesOf, directoryEntries, resolveLink } from "../src/paths";

// Every ordered list of length 0, 1 or 2, including repeated entries.
function listings(names: readonly string[]): string[][] {
  return [[], ...names.map((name) => [name]), ...names.flatMap((a) => names.map((b) => [a, b]))];
}

const files = ["docs/a b/v1/index.md", "docs/a b/intro.md", "docs/a b2/log.md", "Docs/README.md"];
const folders = ["", "docs/a b", "docs/a b/v1", "docs/a b2", "Docs/empty"];
// All possible directories, plus a partial name and the four file leaves.
const candidates = ["Docs/empty", "docs/a b2", "docs/a b/v1", "docs/a b", "docs", "Docs", "docs/a", ...files];

// Rank each candidate by the first record proving it exists. When one record reveals a whole
// branch, shorter names on that branch come first. No splitting paths or building ancestor sets.
function expectedDirectories(paths: readonly string[], known: readonly string[]): string[] {
  const records = [...paths, ...known];
  return candidates
    .map((name) => ({
      name,
      first: records.findIndex(
        (record, index) => record.startsWith(`${name}/`) || (index >= paths.length && record === name),
      ),
    }))
    .filter(({ first }) => first !== -1)
    .sort((a, b) => a.first - b.first || a.name.length - b.name.length)
    .map(({ name }) => name);
}

test("first discovery determines directory order and the kind of each README link", () => {
  let checked = 0;
  for (const paths of listings(files)) {
    for (const known of listings(folders)) {
      const context = JSON.stringify({ paths, known });
      const expected = expectedDirectories(paths, known);
      expect([...directoriesOf(paths, known)], context).toEqual(expected);
      for (const path of candidates) {
        const href = `../${path.replaceAll(" ", "%20")}?plain=1#section/`;
        expect(resolveLink("guide/README.md", href, paths, known), `${context} ${href}`).toEqual({
          kind: expected.includes(path) ? "tree" : "blob",
          path,
        });
      }
      checked++;
    }
  }
  expect(checked).toBe(21 * 31);
});

test("an encoded link follows the same entry from a folder hint to a populated tree to a file", () => {
  const path = "notes/v1#2";
  const href = "./notes/v1%232#changes";
  const from = "README.md";
  for (const { entries, hints, kind } of [
    { entries: [], hints: [path], kind: "directory" },
    { entries: [`${path}/changes.md`], hints: [path], kind: "directory" },
    { entries: [`${path}/changes.md`], hints: [], kind: "directory" },
    { entries: [path], hints: [], kind: "file" },
  ]) {
    // The hint and its replacement both sit between unrelated entries.
    const paths = [from, ...entries, "src/index.ts"];
    const known = ["archive", ...hints, "vendor"];
    expect(directoryEntries(paths, "notes", known)).toEqual([{ name: "v1#2", path, kind }]);
    expect(resolveLink(from, href, paths, known)).toEqual({ kind: kind === "directory" ? "tree" : "blob", path });
  }
});
