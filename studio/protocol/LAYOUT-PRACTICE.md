# Layouts in practice

This page helps you choose a layout, says what happens to your words while a layout is busy and when you quit, and explains how to measure a large one. [SURFACES.md](SURFACES.md) is the contract for a layout's files.

## Which thing arranges what

| Name | What it arranges | Where you change it |
|---|---|---|
| **Layout** | The whole window around your work: the conversation, the terminal and a layout's own views | **Layout** in the title row |
| **Working Set › Layout** | Controls and floating parts inside the layout in use | The **Layout** tab of the Working Set |
| **My view** | The parts of one task, in your order | **My view** in an open task. See [LAYOUT.md](LAYOUT.md) |
| **Apps** | Views that you added by copying a file. They show in an open task | **Apps** in an open task, once you have one. See [APPS.md](APPS.md) |

Switching a layout keeps your tasks, drafts and history. A layout never sends a request and never runs a command without your answer.

## Choose a layout

1. Choose **Layout** in the title row, or **Change layout…** in the palette.
2. Under **Add a layout**, choose **Preview** on **Bug intake**. It shows a typed bug report beside the conversation. A preview saves nothing and runs no commands.
3. Choose **Install…** in the yellow line, read what the layout may do, and install it.
4. Open **Layout** again. Under **Your layouts**, choose **Use for this task** or **Use for new work**.

**More choices** under a layout holds **Default for** a repository, **Default everywhere** and **Remove**.

**Examples and authoring** starts closed. It holds the samples **Release board**, **Focus gauge** and **Tic-tac-toe**, the drafts of the repository and the exact version in use. You can preview and install each sample there. Release board tests your local checkout after you approve the command. It never tests a proposal, which has its own checkout. If you already installed it, it stays under **Your layouts** and your defaults stay as they are. You need none of this section to work. If Studio watches a draft folder, the line with **Stop developing** stays under **In use**.

**Reset to Studio layout** is always at the end of the sheet and in the palette. It pauses every layout in the window. **Leave safe layout** brings them back.

## What happens to your words

- An input with a `debounce` sends its words after that delay. The words belong to the task or repository where you typed them, also when you go elsewhere first.
- A button or key that follows typing waits for the words. It never reads the text from before them.
- While a flow runs, a field keeps its newest words and sends them once the flow ends. They take no place in the queue.
- Up to 64 actions wait for a running flow. They run in order when it ends. Studio refuses the next one and says so. An action on a card, row or cell by its position is refused at once, because the flow may move it.
- A timer stops adding ticks when 32 actions wait, so half of the queue stays yours.
- An action that waited reads the task as it is when the action runs.
- A form that is half filled in, and words that wait for Return, stay with their task or repository while the window is open. Studio keeps them for the last 32 places.
- Words or a form that the layout's state refuses stay in their field. Studio says why, and they count as not sent.

## Quit with something unsaved

When you quit, Studio first ends the delay of words that would only change the layout's own saved state. They are saved as if the delay had passed, and you are not asked.

If something is left, Studio stays open and asks **Quit Smithers?** The question names each layout, its task or repository, and the field, form or flow. It never shows what you typed.

| What is left | Why Studio does not save it for you |
|---|---|
| Words behind a running flow, and actions that wait for it | They run on the state that the flow leaves |
| The running flow | Quitting ends it |
| Words that start a flow or use another part of Studio when they are sent | Quitting never starts anything |
| A form that is filled in, or words that wait for Return | You did not hand them to the layout yet, so they are not written to disk |
| A state whose last save failed | The disk refused it. Studio tries once more when it quits |

- **Keep working**, Esc and **Back** return to where you were. Nothing is lost.
- **Quit and lose it** is the only way to quit with something unsaved. Choosing Quit a second time does not count as an answer.
- While the question is open, no delay starts a flow. A flow that is already running goes on, and its line disappears when it ends. When nothing is left, the question says so and offers **Quit**.
- If you are in the middle of a phrase with an input method, Studio asks you to finish it first.

The question comes with Quit Smithers in the menu, ⌘Q, Close Window, ⌘W and the red button, also in the window of a first run. Text in Studio's own request editor is saved on its own and never causes it. A new version of a layout that waits for a flow still installs when Studio quits, after the words above are saved.

### Try it

1. Install **Bug intake** as above and use it for new work.
2. Type a title in **Report a bug** and press ⌘Q. The question names **Bug intake** and its form.
3. Press Esc. The title is still there and has the keyboard.
4. Press Return to add the report, then ⌘Q. Studio quits without a question, and the report is in the list when you open it again.

### What is not guaranteed

- **Log out, restart, shut down, Quit in the Dock and quitting by a script.** Studio does not ask then. It still saves words that only wait for a delay. Everything in the table is lost.
- **A crash, Force Quit or a power cut.** Words that wait for a delay are lost as well.
- **A disk that fails at the very end.** The window is gone by then, so nobody is told.
- **Previews.** They save nothing and never cause the question.
- **More than 32 places.** Drafts of the oldest place are dropped while you work, without a question.
- **Words that waited in the queue and are refused when the flow ends.** Studio shows a notice. The words are not named when you quit.
- **The browser.** A tab closes by the browser's rules, and layouts save nothing there.

## Write a layout that stays fast

The limits are 256 KiB of state, 4,000 elements and 256 KiB for each view. A layout can reach them. It costs time on each edit and each frame.

- Each accepted edit checks the whole state against its schema and saves it once. Keep logs short with `limit` on `local.push`.
- A `scroll` draws only those of its own `text` children that are in sight or close to it. Each line out of sight still costs something. Studio works out its words and its `when` in every frame, measures it again when its words or the width change, and counts it toward the 4,000 elements. A screen reader still finds every line, in order.
- A frame draws everything else in full, also what a `scroll` hides: a button, a field, `markdown`, a `list`, `text` with `grow`, and `text` inside a `stack`, a `row` or a `list`. A `table` draws only the rows in sight, so prefer a table for long lists.
- Actions that waited for a flow share one save. The flow's own result has its own.
- Give a `timer` the slowest `every` that still reads well.

## Measure

The benchmark is opt in. It uses a layout near every limit, with 3,800 lines and about 248 KiB of state, in GPUI's native test window.

```sh
cargo test --locked --release -p studio-ui --lib bench_surface_latency -- --ignored --nocapture --test-threads=1
cargo test --locked --release -p studio-ui --lib bench_surface_sustained -- --ignored --nocapture --test-threads=1
```

| Setting | Default | Meaning |
|---|---|---|
| `STUDIO_BENCH_SAMPLES` | 1000 | Samples of each part for each size, in the first benchmark |
| `STUDIO_BENCH_SECONDS` | 1800 | Length of the second benchmark |
| `STUDIO_BENCH_ENFORCE` | 0 | With 1, a missed goal fails the run |

Each line of output is JSON. `goal_p99_ms` is the goal and `met` says whether the 99th percentile met it.

| `part` | What the time covers | Goal |
|---|---|---|
| `dispatch` | One command in the page: the edit, the schema check and the save handed to the port | |
| `dispatch+draw` | The same command and the frame it causes | 16 ms |
| `key-to-paint` | A letter or a backspace in a field, and the frame that shows it | 50 ms |
| `shortcut-to-paint` | A shortcut that changes the state, and the frame that shows it | 50 ms |

`bench_surface_latency` measures a small layout, one near every limit, and the same with the tree for a screen reader. No flow and no terminal runs beside it.

`bench_surface_sustained` runs for 30 minutes beside a real terminal that prints without a pause. In each round edits, letters and shortcuts wait behind a running flow, and some rounds fill the queue or let a second flow wait. Each flow is answered twice. The run stops at the first round in which one of these is not true:

- every accepted edit is in the state, in order and once
- the last save equals the state, and no save is older than the one before it
- every launch has its own id, is called once, and its save comes before its call
- the field shows what was typed, and the state holds it

Before that, three flows each run one approved command in a real terminal. The question comes three times and the approval twice. The command writes a line to a file, and the file must show one run for each.

### What it does not measure

- Nothing is presented to a screen. The time of the graphics processor and of the display is missing, and text shaping may be simpler than in the app. Read each time as a lower bound.
- The port keeps the last save in memory. The app also encodes it and writes a file.
- The flows are answered by the benchmark, not by the layout runner. [SURFACE-RECOVERY.md](SURFACE-RECOVERY.md) covers the runner.
- Times depend on the computer. Name the computer and the build with every result. This page records no result yet.

The same rounds run in small in every `cargo test`, on a stepped clock, without a terminal and without times. The tests that count copies, saves and launches are in `crates/ui/src/surface/limits.rs`.
