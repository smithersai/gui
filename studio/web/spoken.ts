// Spoken questions about the work on screen, and spoken requests for a view. Both clients follow
// protocol/SPOKEN.md and pass the cases in protocol/spoken-v1.json.
//
// `parse` reads one complete final utterance. Nothing here listens, speaks, sends or changes
// anything. Null means that the text is ordinary dictation.

/** "recap" asks how much changed. The answer is counts only, never a path, source or a worker's words. */
export type Intent = "status" | "attention" | "recap" | "changes" | "evidence" | "files" | "back";

const MAX_CHARS = 64;
/** Every character of a request. Line breaks, hidden characters and lookalike letters are not here. */
const ALLOWED = /^[A-Za-z ,.?!'\u2019]*$/;
/** Every request in lowercase, without the name and the mark at the end. */
const REQUESTS: readonly (readonly [Intent, RegExp])[] = [
  ["status", /^(?:what's the|what is the|read|read the) status$/],
  ["attention", /^(?:what needs me|what needs my attention|what's waiting for me|what is waiting for me)$/],
  ["recap", /^(?:what changed|what's changed|how much changed|summarize the changes|summarize changes)$/],
  ["changes", /^(?:show|show me|open) (?:the )?(?:changes|diff)$/],
  ["evidence", /^(?:show|show me|open) (?:the )?evidence$/],
  ["files", /^(?:show|show me|open) (?:the )?files$/],
  ["back", /^go back$/],
];

/** Pass the whole text as it was heard. Do not trim it, split it or remove the name first. */
export function parse(text: string): Intent | null {
  // This comes before toLowerCase, which turns the Kelvin sign into an ordinary k.
  if (text.length > MAX_CHARS || !ALLOWED.test(text)) return null;
  const line = text.toLowerCase().replaceAll("\u2019", "'").replace(/ +/g, " ").replace(/^ | $/g, "");
  const said = /^smithers,? (.*?)[.?!]?$/.exec(line)?.[1];
  if (said === undefined) return null;
  return REQUESTS.find(([, form]) => form.test(said))?.[0] ?? null;
}
