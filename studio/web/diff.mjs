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
 * Where a new branch starts and what an approval can do, as far as this page knows. The host alone decides.
 * After a crash or another problem it can count a refusal that the person never saw, so no line here promises
 * that an approval creates nothing. `BranchStart` in review.rs has the same words. See protocol/BASE.md.
 *
 * @param {string} base The commit that the task starts from.
 * @param {string | null | undefined} seen The repository row's commit, which is zeros when the host knows none.
 * @param {string | null | undefined} problem The latest failure code of the task.
 * @returns {{ moved: boolean, title: string, lines: string[] }}
 */
export function branchStart(base, seen, problem) {
  const from = base.slice(0, 12)
  const known = seen && /[^0]/.test(seen)
  if (known && seen !== base) {
    return {
      moved: true,
      title: "Your repository has moved to another commit",
      lines: [
        `The branch still starts from commit ${from}. Studio last saw your repository at commit ${seen.slice(0, 12)} and looks again when you approve.`,
        "Later commits are not in the branch and can conflict with it.",
        problem === "base_unconfirmed" ?
          "The last approval created no branch, because your repository had moved. This approval can create it. If your repository has moved again since then, Studio asks once more." :
          "Creating it needs two approvals. An earlier one can already count as the first, even if you saw no warning, so this approval can create the branch.",
        `If your current branch does not contain commit ${from}, no approval creates the branch. Switch to a branch that contains it, or start new work.`
      ]
    }
  }
  return {
    moved: false,
    title: `The branch starts from commit ${from}`,
    lines: [known ?
      "Studio last saw your repository at this commit and looks again when you approve. If your repository has moved by then, Studio can refuse or ask for a second approval." :
      "Studio does not know which commit your repository is at and looks when you approve. If your repository has moved, Studio can refuse or ask for a second approval."]
  }
}

const bytes = new TextEncoder()
export const sourceMarker = /\[Source\s|·\s*[A-Za-z0-9][\w.:-]*@[0-9a-f]{40}/
const reference = /^([^:]+):([1-9]\d{0,15}) · ([a-zA-Z0-9][a-zA-Z0-9_.:-]*)@([0-9a-f]{40}(?:[0-9a-f]{24})?)\]/
const unsafePath = /[\p{Cc}\p{Cs}\\\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u

/**
 * Display only. As in the native editor, keep the whole request literal
 * if even one source token is incomplete or ambiguous.
 * @param {string} text
 */
export function compactReferences(text) {
  const parts = text.split("[Source ")
  if (parts.length === 1) return null
  // Like host/src/context.ts, check for damaged references only between whole tokens.
  const prose = [parts[0]]
  for (let i = 1; i < parts.length; i++) {
    const match = reference.exec(parts[i])
    if (!match) return null
    const [token, path, line, repo, base] = match
    if (bytes.encode(path).length > 512 || unsafePath.test(path) || !Number.isSafeInteger(Number(line)) ||
        path.split("/").some(part => !part || part.startsWith(".") || part !== part.trim())) return null
    const rest = parts[i].slice(token.length)
    prose.push(rest)
    parts[i] = "[" + path + ":" + line + " · " + repo + "@" + base.slice(0, 8) + "…]" + rest
  }
  return sourceMarker.test(prose.join("\n")) ? null : parts.join("")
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

/** Keep control characters from disguising paths, instructions or code.
 * The raw line still supplies the patch quote and its exact digest.
 * @param {string} text
 */
export function visibleSource(text) {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    char => char === "\r" ? "␍" : "\\u{" + char.codePointAt(0).toString(16) + "}")
}

const words = new Set(("async await class const def else enum export false fn for from function if impl import " +
  "in interface let match mod mut new null pub return self static struct true type use var while yield").split(" "))

/**
 * A few color hints, per line. Never run a language plugin or interpret HTML.
 * A minified line stays readable without creating thousands of spans.
 * @param {string} line
 */
export function sourceParts(line) {
  const parts = []
  let cursor = 0
  if (line.length <= 4096) {
    const pattern = /\/\/.*|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?|[a-z_]\w*|\d[0-9a-fx_.]*/gi
    for (const match of line.matchAll(pattern)) {
      const text = match[0]
      const tone = text.startsWith("//") ? "comment" : "'\"`".includes(text[0]) ? "string" :
        /^\d/.test(text) ? "number" : words.has(text) ? "keyword" :
        line[match.index + text.length] === "(" ? "call" : ""
      if (!tone) continue
      if (cursor < match.index) parts.push({ text: line.slice(cursor, match.index), tone: "" })
      parts.push({ text, tone })
      cursor = match.index + text.length
      if (parts.length >= 64) break
    }
  }
  if (cursor < line.length) parts.push({ text: line.slice(cursor), tone: "" })
  return parts
}

/**
 * Reuse a complete response when the new query narrows its search.
 * A truncated response is valid only for the exact filter that produced it.
 * @param {{filter: string, paths: string[], more: boolean}} listing
 * @param {string} query
 */
export function matchingFiles(listing, query) {
  // Use the host's normalization for comparisons only. The exact path
  // remains untouched for lookup and for the user's reference.
  const fold = text => text.normalize("NFC").toLowerCase()
  const filter = fold(query)
  const prior = fold(listing.filter)
  if (filter !== prior && (listing.more || !filter.includes(prior))) return null
  const paths = listing.paths.filter(path => fold(path).includes(filter))
  if (!filter) return paths
  const rank = path => {
    const lower = fold(path)
    const name = lower.slice(lower.lastIndexOf("/") + 1)
    return lower === filter ? 0 : name === filter ? 1 : name.startsWith(filter) ? 2 : 3
  }
  return paths.sort((a, b) => rank(a) - rank(b))
}
