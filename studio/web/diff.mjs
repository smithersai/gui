/**
 * Says what one line of a Git patch is. A removed SQL comment "-- x" reads "--- x", exactly like a file
 * header, so the place of a line decides and not its text. `heading` is true between "diff --git" and the
 * first "@@". Inside a hunk every line starts with a space, "+", "-" or "\\".
 *
 * @param {string} line
 * @param {boolean} heading
 * @returns {{ kind: "file" | "heading" | "hunk" | "add" | "remove" | "", heading: boolean }}
 */
export function readDiffLine(line, heading) {
  if (line.startsWith("diff --git ")) return { kind: "file", heading: true }
  if (line.startsWith("@@")) return { kind: "hunk", heading: false }
  if (heading) return { kind: "heading", heading }
  return { kind: line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "", heading }
}
