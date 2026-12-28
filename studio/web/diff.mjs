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

/**
 * Says whether a request is long, so its text is smaller, and whether it folds. `request_size` in review.rs
 * has the same limits. The spread counts whole characters, as Rust does.
 *
 * @param {string} text
 * @returns {{ long: boolean, folds: boolean }}
 */
export function requestSize(text) {
  const chars = [...text].length
  const lines = text.trimEnd().split("\n").length
  return { long: chars > 240, folds: chars > 600 || lines > 6 }
}

/**
 * Splits text at names between backticks. A name stays on one line and is not empty. Every other backtick
 * is plain text.
 *
 * @param {string} text
 * @returns {{ text: string, code: boolean }[]}
 */
export function splitNames(text) {
  // The pattern captures the name, so split puts each name at an odd index.
  return text.split(/`([^`\n]+)`/)
    .map((part, index) => ({ text: part, code: index % 2 === 1 }))
    .filter(part => part.text !== "")
}
