/**
 * Narrows an attempt to the source that a person pointed at. CONTEXT.md explains the rules to people.
 *
 *   [Source src/slug.ts:1 · orchard@<full base commit>]
 *
 *   const references = referencesIn(launch.text)        // empty means the whole approved scope, as before
 *   const files = await citedFiles(references, scope, () => git.tracked(project, base))
 *   const lines = await citedLines(references, checkout) // after SourceChange.open checked the files
 *
 * - A reference only narrows. Its file must already be approved, and nothing else is added or guessed.
 * - A reference that is damaged or does not hold is an error. The caller must never fall back to the
 *   whole scope, because the person asked for less than that.
 * - A path outside the approved scope gets one answer, whether or not the file exists.
 */
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { ChangeError, isSourcePath, isWithin } from "./changes.ts"

export type ContextErrorCode =
  | "bad_reference"
  | "context_too_large"
  | "reference_denied"
  | "reference_incomplete"
  | "reference_line"
  | "reference_missing"
  | "reference_moved"
  | "reference_repository"

/** Holds a fixed code only. It never repeats a path or the request. */
export class ContextError extends Error {
  override readonly name = "ContextError"
  readonly code: ContextErrorCode

  constructor(code: ContextErrorCode) {
    super(code)
    this.code = code
  }
}

export interface SourceReference {
  readonly path: string
  /** Counted from 1. */
  readonly line: number
  readonly repo: string
  readonly commit: string
}

/** What the operator approved for one repository, at the commit that the work starts from. */
export interface CitedScope {
  readonly repo: string
  readonly base: string
  readonly files: readonly string[]
  readonly folders: readonly string[]
}

/** Characters of one line that are repeated for the model. The file itself is always complete. */
const LINE_SHOWN = 200
/** A path never holds a colon, so the first one ends it. It also cannot run into the next reference. */
const REFERENCE =
  /\[Source ((?:(?!\[Source )[^:\\\r\n])+):([1-9]\d*) · ([A-Za-z0-9][\w.:-]*)@([0-9a-f]{64}|[0-9a-f]{40})\]/g
/** The start or the end of a reference that is no longer whole. */
const REMNANT = /\[Source\s|·\s*[A-Za-z0-9][\w.:-]*@[0-9a-f]{40}/

/** Reads every reference of a request in order. Throws when one was damaged by an edit. */
export function referencesIn(text: string): SourceReference[] {
  if (REMNANT.test(text.replace(REFERENCE, "\n"))) throw new ContextError("bad_reference")
  return [...text.matchAll(REFERENCE)].map(([, path = "", line, repo = "", commit = ""]) =>
    ({ path, line: Number(line), repo, commit }))
}

/**
 * Names each referenced file once. `tracked` lists the regular files of the base commit. It is asked
 * only after every reference stayed inside the approved scope.
 */
export async function citedFiles(
  references: readonly SourceReference[],
  { base, files, folders, repo }: CitedScope,
  tracked: () => Promise<readonly string[]>
): Promise<string[]> {
  for (const reference of references) {
    const { path } = reference
    if (reference.repo !== repo) throw new ContextError("reference_repository")
    if (reference.commit !== base) throw new ContextError("reference_moved")
    if (!isSourcePath(path) || !(files.includes(path) || isWithin(path, folders))) {
      throw new ContextError("reference_denied")
    }
  }
  const known = new Set(await tracked())
  const cited = [...new Set(references.map(({ path }) => path))]
  if (!cited.every((path) => known.has(path))) throw new ContextError("reference_missing")
  return cited
}

/**
 * Repeats the text of every referenced line, because the files in the prompt carry no line numbers.
 * Call it only for files that SourceChange.open has just accepted in this private checkout.
 */
export async function citedLines(references: readonly SourceReference[], checkout: string): Promise<string> {
  const files = new Map<string, readonly string[]>()
  const rows = new Set<string>()
  for (const { line, path } of references) {
    const lines = files.get(path) ?? linesOf(await readFile(join(checkout, path), "utf8").catch(() => {
      // The system's own error would carry the private path.
      throw new ChangeError("unsafe_file")
    }))
    files.set(path, lines)
    const text = lines[line - 1]
    if (text === undefined) throw new ContextError("reference_line")
    const rest = text.length > LINE_SHOWN ? " and the line continues" : ""
    rows.add(`${JSON.stringify(path)} line ${line}: ${JSON.stringify(text.slice(0, LINE_SHOWN))}${rest}`)
  }
  return [...rows].join("\n")
}

/** A line break ends a line and does not start another one. An empty file has one empty line. */
function linesOf(text: string): string[] {
  const lines = text.replace(/^\ufeff/, "").split("\n").map((line) => line.replace(/\r$/, ""))
  if (lines.length > 1 && lines.at(-1) === "") lines.pop()
  return lines
}
