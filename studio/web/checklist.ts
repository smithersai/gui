// Checklists that a repository commits as *.flow.md files. Both clients follow protocol/CHECKLIST.md
// and pass the cases in protocol/checklist-v1.json.
//
// `parse` reads a whole file or refuses it. `draft` builds the plain text that a person can add to a
// request. Nothing here runs, sends or approves anything, and nothing here changes a draft.

/** A checklist that was read completely. Show every text literally, and select nothing at first. */
export type Checklist = { readonly title: string; readonly steps: readonly string[] };

const LIMITS = { path: 512, file: 16 * 1_024, title: 100, steps: 32, step: 240 } as const;

// Controls, unpaired surrogates, and characters that show nothing or reorder the text around them.
// Those are the ones that Unicode lets a program ignore, line separators, annotations and the empty
// Braille cell.
const HIDDEN =
  /[\p{Cc}\p{Cs}\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffc\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/u;
/** Another list, quote, title or task marker after the first one. */
const MARKER = /^(?:[-*+>]|#+)(?: |$)|^\[[ xX]\]/;
/** A link or a tag. A Markdown page would hide a part of either. */
const MARKUP = /\]\(|<[A-Za-z/!?]/;
/**
 * The start or the end of a source reference. `host/src/context.ts` narrows a request to its
 * references, so only a person may add one.
 */
const REFERENCE = /\[Source|@[0-9a-f]{40}/;
/** A Markdown page leaves out the number signs that end a title. */
const CLOSED = /(?:^| )#+$/;

const encoder = new TextEncoder();
const within = (text: string, limit: number) => text.length <= limit && encoder.encode(text).length <= limit;

/** The rule of `is_path` in the native client, for a file with a name before the suffix. */
const isFlow = (path: string) =>
  /[^/]\.flow\.md$/.test(path) && within(path, LIMITS.path) && !HIDDEN.test(path) && !/[\\:]/.test(path) &&
  path.split("/").every((name) => name !== "" && name !== "." && name !== "..");

/** Whether this is one line that a person sees completely in the file, the preview and the request. */
const isText = (text: string, limit: number) =>
  text !== "" && within(text, limit) && text.trim() === text && !HIDDEN.test(text) &&
  !MARKER.test(text) && !MARKUP.test(text) && !REFERENCE.test(text);

const isValid = ({ title, steps }: Checklist) =>
  isText(title, LIMITS.title) && !CLOSED.test(title) &&
  steps.length >= 1 && steps.length <= LIMITS.steps && steps.every((step) => isText(step, LIMITS.step));

/** Reads a committed file. Null means that it is not a checklist, and no part of it is returned. */
export function parse(path: string, text: string): Checklist | null {
  if (!isFlow(path) || !within(text, LIMITS.file)) return null;
  let title: string | null = null;
  const steps: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    // This comes before any trimming, because Rust and JavaScript trim different controls.
    if (HIDDEN.test(line)) return null;
    if (line.trim() === "") continue;
    const mark: string = title === null ? "# " : "- [ ] ";
    if (!line.startsWith(mark)) return null;
    const words: string = line.slice(mark.length).trim();
    if (title === null) title = words;
    else steps.push(words);
  }
  if (title === null) return null;
  const list = { title, steps };
  return isValid(list) ? list : null;
}

/**
 * The title and the selected steps as plain text. This is both the preview and what gets added.
 *
 * Null means that nothing is selected, that `selected` belongs to another list, or that the list
 * breaks a rule of `parse`.
 */
export function draft(list: Checklist, selected: readonly boolean[]): string | null {
  const chosen = list.steps.filter((_, index) => selected[index] === true);
  if (selected.length !== list.steps.length || chosen.length === 0 || !isValid(list)) return null;
  return [list.title, ...chosen.map((step) => `- ${step}`)].join("\n");
}
