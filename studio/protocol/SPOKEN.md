# Spoken requests, version 1

While dictating, a person can ask Studio a question or ask for a view by saying “Smithers” first. There are six requests. Each one only reads or navigates. Everything else that a person says is ordinary dictation.

| Intent | Requests after the name | Result |
|---|---|---|
| Status | “what’s the status”, “what is the status”, “read status”, “read the status” | Reads the current state aloud |
| Attention | “what needs me”, “what needs my attention”, “what’s waiting for me”, “what is waiting for me” | Shows what waits for the person |
| Changes | “show changes”, “show the diff” | Shows the changes |
| Evidence | “show evidence” | Shows the evidence |
| Files | “open files” | Shows the files |
| Back | “go back” | Returns to the previous view |

The three views accept “show”, “show me” or “open”, then an optional “the”, then “changes”, “diff”, “evidence” or “files”. `phrases` in [`spoken-v1.json`](spoken-v1.json) lists all 33 requests. There are no others.

## Format

| Part | Rule |
|---|---|
| Length | Up to 64 characters, including spaces |
| Name | “Smithers”, then an optional comma, then a space |
| Request | One request from the table, complete and with nothing added |
| End | Nothing, or one `.`, `?` or `!` right after the last word |

- Upper and lower case are equal. Only the ASCII letters A to Z count.
- Extra ASCII spaces are allowed before, between and after the words.
- The apostrophe can be `'` or `’`.
- One broken rule makes the whole text dictation. No part of it is a request.

## Text that stays dictation

| Text | Reason |
|---|---|
| “Smithers, create a branch”, “Smithers, stop work”, “Smithers, approve” | They act. This format has no request that acts |
| “Smithers, show changes and approve”, “Smithers, open files in src” | Nothing can be added to a request |
| “Fix the tests. Smithers, show changes.” | The name is not first |
| “Smithers files”, “Smithers, status” | Without a verb, they can be the start of a sentence |
| “Smithers. Show changes.” | Only a comma can follow the name |
| Another line, a tab, or a character that shows nothing | A person cannot review it |
| Letters of another script that look the same | They are other words |

## API

| Native, `studio_model::spoken` | Browser, `web/spoken.ts` |
|---|---|
| `parse(text) -> Option<Intent>` | `parse(text): Intent \| null` |
| `Status`, `Attention`, `Changes`, `Evidence`, `Files`, `Back` | `"status"`, `"attention"`, `"changes"`, `"evidence"`, `"files"`, `"back"` |

`parse` only reads text. It cannot know whether the words are final or what is on screen, so the client must check the rules below.

## Client rules

**Before acting**

- Pass one complete final utterance. Do not trim it, split it or remove the name first.
- Never pass partial, cancelled or failed speech. Text that remains after an error is not final, even when a recognizer returns it.
- Act only when the task, draft version, selection, repository and window are the ones from the start of the dictation, and the window is visible. Otherwise keep the words for review, as for any other dictation.
- Act at most once for each dictation.

**While acting**

- Keep the draft and the selection. The words of a request do not enter the draft.
- Status uses the existing status reader, which a person can interrupt. Never play audio from a hidden window.
- Attention shows what waits. It does not select work or send anything.
- The other intents use the navigation that a person can already undo.
- If the view or the reader is unavailable, say so on screen. Do not choose another action.

**Afterwards**

- Show what was heard, and offer to insert the literal words. This must not block the next dictation.
- Never send work, approve, stop work, change a setting or use the microphone because of an intent.

## Tests

[`spoken-v1.json`](spoken-v1.json) holds the limit, every request and shared cases. The tests in `crates/model/src/spoken.rs` and `web/test/spoken.test.ts` both read it. They also try every line of up to four of the listed words, one changed word in every request, characters at each place, and damaged lines from a seeded generator.

Change the format in this order: this page, the cases, then both parsers. A new request must be a question or a view that already exists.
