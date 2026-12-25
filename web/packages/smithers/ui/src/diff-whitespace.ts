import type { DiffFile, DiffLine } from "./diff";
import { groupHunks } from "./diff-paginate";

/**
 * "Hide whitespace" for a parsed diff: the reading `git diff -w` gives, worked
 * out from the patch alone, for a caller that has a patch and not the two files.
 * Pure and DOM-free, like {@link file://./diff-paginate.ts diff-paginate}.
 */

/** The unchanged lines git keeps on each side of a change. */
const CONTEXT = 3;

/**
 * The most removed and added lines one hunk may be left with. Past it the hunk
 * shows as it came: more to read, never less.
 */
const MAX_HUNK_CHANGES = 2000;

/** What `hideWhitespaceChanges` answers. */
export type WhitespaceHidden = {
  /** The file without its whitespace changes; the same object when it had none. */
  file: DiffFile;
  /**
   * True when whitespace was all that changed, so a view can say that rather
   * than show an empty diff. Never true for a `partial` file, whose missing
   * hunks nobody has read.
   */
  whitespaceOnly: boolean;
};

/**
 * A line without the characters git counts as whitespace. Unicode spaces stay:
 * a no-break space where a space was is a real change, and often the bug.
 */
const keyOf = (line: DiffLine): string => line.text.replace(/[ \t\r\n]+/g, "");

/**
 * The lines two sides share, as index pairs in order, by Myers' greedy
 * shortest edit script; `undefined` when that script is longer than
 * `MAX_HUNK_CHANGES`. The cost follows the script's length, so a long hunk that
 * is mostly re-indented is cheap.
 */
function sharedLines(before: readonly string[], after: readonly string[]): Array<[number, number]> | undefined {
  // `reach` holds, per diagonal `k = i - j`, the furthest `i` the current number of changes gets to; `trail` holds
  // what it was before each further change, diagonals `-d..d` only.
  const limit = Math.min(MAX_HUNK_CHANGES, before.length + after.length);
  const reach = new Int32Array(2 * limit + 3);
  const middle = limit + 1;
  const trail: Int32Array[] = [];
  // Whether the best way onto diagonal `k` with `d` changes adds a line, rather than removing one.
  const adds = (from: Int32Array, zero: number, k: number, d: number) =>
    k === -d || (k !== d && from[zero + k - 1]! < from[zero + k + 1]!);
  for (let d = 0; d <= limit; d += 1) {
    trail.push(reach.slice(middle - d - 1, middle + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let i = adds(reach, middle, k, d) ? reach[middle + k + 1]! : reach[middle + k - 1]! + 1;
      while (i < before.length && i - k < after.length && before[i] === after[i - k]) i += 1;
      reach[middle + k] = i;
      if (i < before.length || i - k < after.length) continue;
      // Both sides are spent: walk the changes back, collecting the lines shared between them.
      const pairs: Array<[number, number]> = [];
      for (let step = d, at = k; ; step -= 1) {
        const last = trail[step]!;
        const added = adds(last, step + 1, at, step);
        const start = step === 0 ? 0 : added ? last[step + 1 + at + 1]! : last[step + 1 + at - 1]! + 1;
        while (i > start) {
          i -= 1;
          pairs.push([i, i - at]);
        }
        if (step === 0) return pairs.reverse();
        if (!added) i -= 1;
        at += added ? 1 : -1;
      }
    }
  }
  return undefined;
}

/**
 * One hunk's two sides compared again without whitespace: a line both hold is
 * context, in the new text, and `folded` counts how many more there are than
 * before. The whole hunk is compared, not each block of changes, because a brace
 * or a blank line that happened to match exactly can sit between a line and its
 * re-indented self.
 */
function foldLines(lines: readonly DiffLine[]): { lines: readonly DiffLine[]; folded: number } {
  const before = lines.filter((line) => line.kind !== "add");
  const after = lines.filter((line) => line.kind !== "del");
  const shared = sharedLines(before.map(keyOf), after.map(keyOf));
  const folded = (shared?.length ?? 0) - lines.filter((line) => line.kind === "context").length;
  if (shared === undefined || folded <= 0) return { lines, folded: 0 };
  const out: DiffLine[] = [];
  let nextBefore = 0;
  let nextAfter = 0;
  const changesTo = (i: number, j: number) => {
    for (const line of before.slice(nextBefore, i)) out.push({ kind: "del", lnOld: line.lnOld, text: line.text });
    for (const line of after.slice(nextAfter, j)) out.push({ kind: "add", ln: line.ln, text: line.text });
  };
  for (const [i, j] of shared) {
    changesTo(i, j);
    out.push({ kind: "context", lnOld: before[i]!.lnOld, ln: after[j]!.ln, text: after[j]!.text });
    nextBefore = i + 1;
    nextAfter = j + 1;
  }
  changesTo(before.length, after.length);
  return { lines: out, folded };
}

/**
 * Cut a folded hunk back to its changes and the context git would keep, as one
 * hunk or several, each with the header its own lines call for. A hunk with no
 * change left yields none. A folded hunk has context, so both sides of every
 * piece hold a line and each range has a first line to name.
 */
function cutHunk(hunk: { readonly header: string; readonly lines: readonly DiffLine[] }): DiffLine[] {
  const ranges: Array<[number, number]> = [];
  hunk.lines.forEach((line, index) => {
    if (line.kind === "context") return;
    const from = Math.max(0, index - CONTEXT);
    const to = Math.min(hunk.lines.length, index + CONTEXT + 1);
    const last = ranges.at(-1);
    if (last !== undefined && from <= last[1]) last[1] = to;
    else ranges.push([from, to]);
  });
  return ranges.flatMap(([from, to]) => {
    const lines = hunk.lines.slice(from, to);
    const before = lines.filter((line) => line.lnOld !== undefined);
    const after = lines.filter((line) => line.ln !== undefined);
    // The text after a header's ranges names what encloses the hunk's first line: true of a later piece only by luck.
    const section = from === 0 ? hunk.header.replace(/^@@ .*? @@/, "") : "";
    const text = `@@ -${before[0]!.lnOld},${before.length} +${after[0]!.ln},${after.length} @@${section}`;
    return [{ kind: "context", header: true, text } satisfies DiffLine, ...lines];
  });
}

/**
 * The file as `git diff -w` reads it: a removed and an added line that differ
 * only in spaces, tabs or a carriage return become one unchanged line, in the
 * new text and with both line numbers, and hunks left without a change go. The
 * totals count what is left. A blank line added or removed is still a change.
 */
export function hideWhitespaceChanges(file: DiffFile): WhitespaceHidden {
  let folded = 0;
  const lines = groupHunks(file).flatMap((hunk) => {
    const next = foldLines(hunk.lines);
    folded += next.folded;
    if (next.folded > 0) return cutHunk({ header: hunk.header, lines: next.lines });
    return hunk.header === "" ? hunk.lines : [{ kind: "context", header: true, text: hunk.header } satisfies DiffLine, ...hunk.lines];
  });
  if (folded === 0) return { file, whitespaceOnly: false };
  // Each fold took one removed and one added line out of the totals.
  const add = file.add - folded;
  const del = file.del - folded;
  return { file: { ...file, add, del, lines }, whitespaceOnly: add === 0 && del === 0 && file.partial !== true };
}
