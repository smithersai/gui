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

/**
 * The host emits --no-renames and fixed a/ and b/ prefixes. Require two
 * identical paths before abbreviating the title. Keep Git's C quoting for
 * names containing escapes. An unfamiliar header stays in the patch.
 *
 * @param {string} line
 */
function samePath(line) {
  const names = line.slice("diff --git ".length)
  const left = names.slice(0, (names.length - 1) / 2)
  const right = names.slice(left.length + 1)
  if (names[left.length] !== " ") return ""
  if (left.startsWith("a/") && right === "b/" + left.slice(2)) return left.slice(2)
  if (left.startsWith('"a/') && left.endsWith('"') && right === '"b/' + left.slice(3))
    return '"' + left.slice(3)
  return ""
}

/**
 * One small record per file. Offsets index the original verified text, never
 * reconstructed source. Patch numbers stay global across files and pages.
 * Yield to the editor on large patches. Cancellation releases the index if
 * the owner changes while this view is being built.
 *
 * @param {string} text
 * @param {() => boolean} [cancelled]
 */
export async function indexDiff(text, cancelled = () => false) {
  const files = []
  let file
  let heading = false
  let number = 1
  let offset = 0
  let checkpoint = 0
  while (offset < text.length) {
    if (offset - checkpoint >= 256 * 1024) {
      await new Promise(done => setTimeout(done, 0))
      if (cancelled()) return []
      checkpoint = offset
    }
    const end = text.indexOf("\n", offset)
    const line = text.slice(offset, end < 0 ? text.length : end)
    const read = readDiffLine(line, heading)
    heading = read.heading
    if (!file || read.kind === "file") {
      if (file) file.end = offset
      // Avoid a huge file navigator on pathological input. Fall back to
      // the complete patch, still paged and quotable.
      if (files.length === 8192)
        return [{ path: "", number: 1, offset: 0, end: text.length, added: 0, removed: 0, raw: true }]
      file = {
        path: read.kind === "file" ? samePath(line) : "",
        number, offset, end: text.length, added: 0, removed: 0, raw: false
      }
      files.push(file)
    }
    if (read.kind === "add") file.added++
    if (read.kind === "remove") file.removed++
    offset = end < 0 ? text.length : end + 1
    number++
  }
  return files
}

/**
 * Page checkpoints retain hunk coordinates. A missing newline marker
 * consumes neither side. Quote identity always uses the patch line.
 *
 * @param {string} text
 * @param {{offset:number, number:number, heading?:boolean, old?:number, after?:number}} start
 * @param {number} end
 */
export function diffPage(text, start, end) {
  let { offset, number, heading = false, old, after } = start
  const lines = []
  while (offset < end && lines.length < 160 && offset - start.offset < 65536) {
    const newline = text.indexOf("\n", offset)
    const line = text.slice(offset, newline < 0 ? end : Math.min(newline, end))
    const read = readDiffLine(line, heading)
    heading = read.heading
    const item = { number: number++, text: line, kind: read.kind, before: "", after: "" }
    if (read.kind === "hunk") {
      const match = /^@@ -(\d{1,10})(?:,\d+)? \+(\d{1,10})(?:,\d+)? @@/.exec(line)
      old = match ? Number(match[1]) : undefined
      after = match ? Number(match[2]) : undefined
    } else if (read.kind === "file") {
      old = after = undefined
    } else if (!heading && old !== undefined && after !== undefined) {
      if (line.startsWith(" ") || read.kind === "remove") item.before = String(old++)
      if (line.startsWith(" ") || read.kind === "add") item.after = String(after++)
    }
    lines.push(item)
    offset = newline < 0 ? end : newline + 1
  }
  return { lines, next: offset < end ? { offset, number, heading, old, after } : null }
}

/**
 * Fold only metadata already represented by the path or by the snapshot
 * identifiers. Keep mode changes, symlinks and unfamiliar headers visible.
 *
 * @param {{kind:string, text:string}} item
 * @param {string} path
 */
export function redundantHeader(item, path) {
  if (!path) return false
  if (item.kind === "file") return true
  if (item.kind !== "heading") return false
  const text = item.text.replace(/\t$/, "")
  return /^index [0-9a-f]{40,64}\.\.[0-9a-f]{40,64}(?: \d{6})?$/.test(text) ||
    text === "--- a/" + path || text === "+++ b/" + path
}
