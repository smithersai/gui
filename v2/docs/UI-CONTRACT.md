# UI contract and design

This page is for whoever draws the app. It says what every pixel stands for, where its data comes from and how the result is judged. The Mac app, the iPhone app and the browser app follow the same page.

You draw. The host decides, and the client core remembers. If you need a fact that is not here, it is missing from the host. Ask for it. Do not invent it in the UI.

## Layers

| Layer | Mac and iPhone | Browser | Who writes it |
|---|---|---|---|
| Client core: sync, tables, Markdown blocks, heights, outbox | `core/` through `smithers_core.h` | `core/` as WebAssembly | Core |
| Link: socket, clock, reconnect | `native/Sources/SmithersKit/Link.swift` | `ui/src/link.ts` | Core |
| Model: typed, observable tables | `native/Sources/SmithersKit/Client.swift` | `ui/src/model.ts` | Core |
| Platform: speech, sound, notifications, clipboard, files, secrets, haptics | `Platform.swift` protocols | `ui/src/platform.ts` interfaces | Core |
| **Surfaces: everything you see** | `native/Sources/Smithers/` | `ui/src/surfaces/` | UI |

A surface never opens a socket, never parses a frame, never keeps a copy of a row and never calls a platform API directly. It reads the model, calls `op(name, args)` and holds only a draft, a scroll position and what is hovered or pressed.

## The one screen

```
Mac and wide browser                                    iPhone and narrow browser
┌───────────────────────────────┬───────────────────┐   ┌─────────────────────┐
│ parser ▾              ◐ 2     │ Changes        ⤢ ✕│   │ parser ▾       ◐ 2  │
│                               │ add.ts   +1 −1    │   │                     │
│  conversation                 │                   │   │ conversation        │
│  at most 720 pt wide,         │ the side view     │   │                     │
│  centered                     │                   │   │                     │
│                               │                   │   │ a view covers this  │
│ ( ● composer                ) │                   │   │ ( ● composer      ) │
└───────────────────────────────┴───────────────────┘   └─────────────────────┘
```

| Part | Rule |
|---|---|
| Top line, 44 pt | The space's name opens a list of spaces, with search, "Open a folder" and "Open on another computer". That one shows `elsewhere`, takes a name that ssh knows or a saved Smithers environment, and calls `elsewhere.open`. The answer is an address and a token: the Mac makes one more `Client`, the browser opens `URL/#TOKEN`. A space there carries the computer's name in muted text. On the right, one status: nothing when quiet, `◐ 2` when runs work, `● 1` in the signal color when an ask waits. A press shows them. There is nothing else |
| Conversation | One timeline. It follows the newest row while the person is at the end. When they scroll up it stays where it is and shows "New below" |
| Side view | From 960 pt of width, 45 % of it, and the person can drag the edge. Below 960 pt it covers the conversation. `place: "side"` |
| Full view | Covers everything but the top line. `place: "full"` |
| Composer | Always at the bottom, always focused when a letter is typed anywhere. Grows to 40 % of the height, then scrolls |
| `Esc` | One step back, in this order: stop speech, close a menu, full to side, side to hidden, clear a selection. Never stops work |

There are no tabs, no sidebar, no settings window and no toolbar. Do not add one.

## The timeline

Rows come from `sm_rows`. A row is one Markdown block or one whole item. Draw only the rows on screen and a margin of one screen. Report each measured height with `sm_measured`, and use `sm_row_y` for positions. When rows above the screen change height, the row under the pointer must not move.

| Row | Draw |
|---|---|
| `YOU` | Right-aligned, on `wash`, corners 14 pt, at most 80 % wide. Spoken words get a small waveform mark. `PENDING` is at 60 % opacity until the host has it. `FAILED` says why and offers "Send again" |
| `TEXT` to `TABLE` | The answer as plain text on the paper. No bubble, no avatar, no name. Code blocks on `wash` with a copy button on hover. Tables scroll sideways inside their own box |
| `RUN` | The run card below |
| `VIEW` | One line: an icon for the kind, the title, a chevron. A press places it at `side`. An `inline` view draws its content here, at most 60 % of the height |
| `ASK` | The ask card below |
| `NOTE` | One small muted line. `why: "moved"` gets an arrow between two providers |
| `TOOL` | Only in a step's log: one line with a mark for running, done or failed. A press opens the output in place, at most 20 lines, then "Show all" |
| `LIVE` | The last row of an answer that streams. Words appear as they arrive. No typewriter effect, no blinking block |

An item with `meta.from` was said by a worker. Show the provider's name in small muted letters above its first row.

### Run card

One card for a run, always the same size for the same number of steps. It never jumps while work goes on.

```
┌────────────────────────────────────────────────────────┐
│ Add a JSON parser                            1 m 12 s  │
│ ✓ Read the format        Sonnet                        │
│ ◐ Write the parser       Opus      Edit src/parse.zig  │
│ ◐ Write the tests        Sol       npm test            │
│ ○ Review                 Astra                         │
│                                            Stop        │
└────────────────────────────────────────────────────────┘
```

- One step: the title and the state share one line. More than eight steps: show the working and failed ones, then "and 12 more".
- `note` is the live line of a step. It changes at most four times a second. Cut it at the end, on one line.
- A press on a step opens its log (`RUN/STEP`) in the side view, as the same timeline.
- When it ends: `+12 −3` opens the changes, "Undo" is there while the changes can be taken back, a failure shows its sentence in `danger`.
- Time counts up from `at` on the client, once a second, in tabular figures.

### Ask card

The only card with a colored edge (`signal`). The title is the question. `body` is in the mono font when it is a command. Buttons in the order of `choices`: `main` filled, `plain` outlined, `danger` in the danger color and never the default. When the card is on screen for the first time, send `seen {ask, subject}`. Buttons wake 400 ms later. The answer repeats `subject`. After it: one line, "You allowed it".

An ask that is not on screen also shows above the composer as one line, so nobody has to look for it.

## The composer

| State | What it shows |
|---|---|
| Empty | "Say something, or type". The microphone at the left, the send button only when there are words |
| Hold `Space` when it is empty, or hold the microphone | Listening. The words appear as they are recognized, at 60 % until they are final. Letting go sends. A press shorter than 300 ms keeps the microphone open instead |
| Open microphone | A calm level meter in place of the microphone icon. The answer is read aloud |
| Speaking | The meter follows the answer's voice. A new word from the person stops it at once |
| The host cannot be reached | "Not connected. What you write is sent when it is back." The composer still works |
| `/` as the first letter | A list of the operations from `welcome.ops`, with their titles |

`Enter` sends. `Shift+Enter` makes a line. `Up` in an empty composer brings back the last message. A picture or a file that is dropped or pasted goes to the host with `give`, and its path goes into the words. The composer shows a picture as a small preview and any other file as its name. A draft belongs to its space and survives a restart. Clear it only when it still equals what was sent.

## Views

| Kind | What to draw | Data |
|---|---|---|
| `diff` | A list of files with `+` and `−`, then the patches as one long scroll. Unified by default, two columns from 1100 pt. Added and removed lines by color and by sign. Syntax colors are quiet. `j` and `k` go to the next and the last file | operation `diff` |
| `file` | The text with line numbers, scrolled to `line`. Read only | operation `read` |
| `term` | A real terminal: 256 colors, true color, mouse, alternate screen, links, IME, selection and copy, search. Mac and iPhone: SwiftTerm. Browser: xterm.js with its WebGL renderer | `term.attach`, binary frames |
| `web` | A web page with its address and "Open in the browser" | `url` |
| `app` | A page of a plugin in a sandboxed frame with an opaque origin: `sandbox="allow-scripts allow-forms"` in the browser, a `WKWebView` with a fresh data store and no bridge except the MCP Apps messages on Apple platforms | operations `app.read`, `app.call`, `app.keep`, `app.say` |
| Step log | The same timeline as the conversation, with tool rows | scope `RUN/STEP` |
| `watch` without `run` | One calm page that answers "what is going on?", in this order: what works now, what waits for you, what failed and why, then models (turns, first word, cost), agents (how much of the limit is gone, when it ends) and the host (memory, pauses, slow operations). A press on a run opens its clock. Nothing blinks. Reads again every 2 s while it is on screen, and never when it is not | operation `watch` |
| `watch` with `run` | The run on a clock. One line for each step, bars for turns (with the wait for the first word in a lighter tone), tools and questions, at the same scale. Below it the sum: time, tokens, money. A press on a bar shows its title and its numbers | operation `trace` |

A view that moves between inline, side and full keeps its content, scroll and focus. The same surface moves. It is not built again.

## First run

1. "Which project?" with the folders that `folders` gives and "Choose a folder". On the host's own Mac that opens the system's picker. Elsewhere it walks with `folders {in}`. Nothing else on the page.
2. The conversation opens. A muted line says what was found: "Claude and Codex are ready. Gemini is signed out." The composer is ready before that line is.
3. When no agent works: what to install, one command each with a copy button. A command stands between backticks in the `why` of its agent row. The page watches and goes on by itself.

## Look

The design system of Smithers, unchanged. Both apps read these from one file: `ui/src/tokens.css` and `native/Sources/Smithers/Tokens.swift`.

| Token | Light | Dark | For |
|---|---|---|---|
| `paper` | `#ffffff` | `#141521` | Background |
| `surface` | `#ffffff` | `#1b1c2b` | Cards, menus |
| `wash` | `#f8f9fc` | `#191a2b` | A person's words, code |
| `ink` | `#181929` | `#f5f4ff` | Text |
| `muted` | `#595f72` | `#b4b6cb` | Notes, times, providers |
| `line` | `#dcdfe8` | `#3c3e55` | Hairlines |
| `brand` | `#4438bc` | `#bdb3ff` | Links, the main button |
| `focus` | `#5243d8` | `#b1bcff` | Focus ring, 2 pt |
| `run` | `#6146ca` | `#c3aeff` | Work in progress |
| `success` | `#067551` | `#68deb0` | Done, added lines |
| `danger` | `#b12842` | `#ff90a0` | Failed, removed lines |
| `signal` | `#ffdc3d` | `#ffdc3d` | Only for what needs you. Text on it is `#242032` |

- Type: Geist and Geist Mono, shipped with the app. Text 15/23, small 13/18, code 13/20, card titles 15/20 semibold. No other sizes. Numbers are tabular.
- Space: steps of 4 pt. Rows 12 pt apart, blocks of one answer 8 pt, items 24 pt. Controls have corners of 6 pt, cards 10 pt. A press target is at least 28 pt on the Mac and 44 pt on the phone.
- One hairline per card and no shadow, except for menus.
- Motion: 120 ms, ease out, only for what the person moved. New rows do not animate. Everything still with "Reduce motion".
- Color is never the only sign. Every state has a mark and a word.
- Text is sentence case, plain, and says what happened. No exclamation marks, no emoji, no "Oops".

## Keys

| Key | Does |
|---|---|
| any letter | Writes in the composer |
| `Enter`, `Shift+Enter` | Send, new line |
| hold `Space` in an empty composer | Speak |
| `Esc` | One step back |
| `⌘K` | Go to: spaces, views, runs and operations in one list |
| `⌘.` | Stop the newest run |
| `⌘Z` in an empty composer | Undo the last run, after "Undo Fix add?" |
| `⌘J` | The terminal, and back |
| `⌘D` | The changes of the last run, and back |
| `⌘⏎` on an ask | Its main choice, when it is on screen and awake |
| `⌘↑`, `⌘↓` | The start and the end of the conversation |

In the browser, `Ctrl` stands for `⌘` where the system has no `⌘`.

## Everyone

VoiceOver and screen readers get one element for each row with its role, and streaming text is announced once per sentence, politely. Focus order is top line, conversation, view, composer. Everything works with keys alone. Text follows the system size up to 200 %. Contrast is at least 4.5 to 1. Right-to-left text and text that joins letters is laid out by the system, never by hand.

## How it is judged

A change to a surface lands when all of these hold. Each one is a script in `ui/test` or `native/Tests`.

| Check | Limit |
|---|---|
| Key press to character | One frame at the median, two at the 99th percentile |
| Scrolling 50,000 rows for 10 s | No frame above 8.3 ms on the Mac, none above 16.7 ms in the browser |
| 200 words a second streaming into a conversation of 10,000 items | The same limits, and the scroll position does not move by a point |
| Opening a space with 10,000 items | 100 ms to the first full screen |
| App start to a usable window | 300 ms with a host that runs |
| Memory, 10,000 items, Mac | 90 MB |
| Browser page, compressed, without the terminal | 150 KB |
| Pictures of each state, light and dark, narrow and wide | Equal to the approved ones |
| Every state on this page | Has a picture: empty, streaming, working, waiting, failed, moved, offline, first run, no agents, long names, right-to-left |
