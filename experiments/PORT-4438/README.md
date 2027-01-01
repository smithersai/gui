# PORT-4438: a terminal frame that keeps the whole session

**Decision: STAY on xterm.js.** Give watchers the pane's own output and give the
frame the seven changes in [`xterm-plus/`](xterm-plus/runtime.ts). The
from-scratch alternative in [`ledger/`](ledger) works and is kept as an
experiment. It wins on phones, memory and time to come back, but the job below
does not need it.

## The job

Someone opens a session they did not start, usually an agent's, and wants to
know what happened. Today they can't find out from the terminal:

- The host's tmux paints a full-screen picture for each viewer. During a burst it
  repaints and skips, so many lines are never sent. Of a session's 24,000 lines a
  watcher was sent between 10,407 and 18,019 in four recordings, and 5,329 on a
  512 KiB/s link.
- What is sent goes to the alternate screen, which has no scrollback. Scrolling
  up shows 21 to 23 lines.
- The person who owns the session can use the wheel, which drives tmux's own copy
  mode. A watcher's input is dropped, so a watcher can't.
- `TerminalFrame` unmounts when it is more than 200 px off screen, and its
  document goes with it.

No engine can show lines it was never sent, so any fix starts with a second
stream: the pane's own output (`tmux pipe-pane -O`), with the session's size
in it as `CSI 8 ; rows ; cols t`. Both alternatives here read that stream.

## Three frames, the same bytes

Each runs inside the package's own unmodified `TerminalFrame`, through its public
`runtime` prop: same sandbox, CSP, message protocol and bytes.

| | What it is |
|---|---|
| `today` | the committed runtime |
| `xterm-plus` | the package's `startTerminalFrame` and xterm.js, with 1,000,000 rows of scrollback, the session's size, tmux's character widths, sliced search, touch scrolling, a bounded write backlog, and the grid shrunk to fit |
| `ledger` | a new VT engine. Finished lines go to a compact store of unwrapped text; the page shows them as ordinary text at the reader's own width, above the live screen |

## Results

Chromium 159, software rendering, a shared 4-core Xeon at 2.3 GHz. Timings are
medians [min..max] of 5 runs (floods 3), variants interleaved, taken on
2026-12-25 with a one-minute load average between 1.5 and 2.7. "Slow" is a CPU
throttled six times.

**The job: see and search everything**

| | today | xterm-plus | ledger |
|---|---|---|---|
| lines of 24,000 a watcher can reach, on today's stream | 21 to 23 | 21 to 23 | 21 to 23 |
| the same, on the pane's own output | 945 | 24,000 | 24,000 |
| after scrolling the frame away and back (50,000 lines) | 21 | 50,000 | 50,000 |
| texts of 29 as wide as in the host's tmux | 17 | 29 | 29 |
| oldest error of 50,000 lines on screen | no search | 117 ms [100..166] | 33 ms [33..34] |
| the same, slow | no search | 966 ms [834..1,109] | 71 ms [55..147] |
| longest freeze while searching, slow | no search | 35 ms [26..62] | 54 ms [38..84] |
| 62 MB at once | stops answering, output lost | whole, 14 s (one run) | whole, 2 s (one run) |

Today's lines are counted by scrolling up from the end. The others' are read from
the frame's buffer and compared with tmux's history, line by line. After
scrolling away, both get the session again from the page, which keeps its bytes;
today's frame gets what tmux paints for a new client. Memory and the single runs
were taken on a busier machine.

`@xterm/addon-search` instead of the sliced search freezes the slow page for
1,056 ms [973..1,519].

**Where the two differ**

| | today | xterm-plus | ledger |
|---|---|---|---|
| a 120-column session on a 412 px phone: text size | 13 px | 5.3 px | 13 px |
| its last 10 lines, those shown right | 9 | 10 | 10 |
| a finger scrolls; a finger selects | no; no | yes; no | yes; yes |
| back on screen after scrolling away, 50,000 lines | 53 ms [36..61], 21 lines | 513 ms [425..580] | 119 ms [98..146] |
| memory for 50,000 lines | 19 MB (1,000 rows) | 129 MB [128..129] | 32 MB [32..32] |
| memory for 250,000 lines | 11 MB (1,000 rows) | 558 MB [555..560] | 54 MB [-8..58] |
| 12.7 MB at 20 MB/s: behind the last byte | 2 ms [2..4] | 1,673 ms [1,392..1,804] | 5 ms [1..15] |
| the same, slow | 6.9 s [6.7..8.7] | 23.0 s [16.9..28.5] | 4.2 s [3.3..5.8] |
| Ctrl+C during that flood, slow | 33 ms [17..267] | 42 ms [17..218] | 23 ms [7..160] |
| lines of 500 in the accessibility tree at rest | 52 | 52 | 383 |
| runtime, gzipped | 91 KB | 107 KB | 19 KB |

`xterm-plus` is slower than today in a flood because xterm.js allocates every row
it keeps: parsing the same bytes under Node took 0.25 to 0.43 s with 1,000 rows
of scrollback and 1.0 to 1.2 s with 1,000,000. Built with
`SCROLLBACK=50000`, tmux's own limit, it falls 9.2 s [8.4..9.9] behind on the
slow CPU, against 6.3 s [5.1..8.4] for today in the same runs.

At 500,000 lines (3 runs, load 4.5) the oldest error is on screen in 1,150 ms
[1,150..1,234] with `xterm-plus` and 37 ms [33..50] with `ledger`; wrapping for a
new width takes 467 ms [448..530] and 13 ms [12..14].

## Decision

STAY. For the job above, `xterm-plus` keeps 24,000 of 24,000 lines, identical to
tmux's own history, and searches them without a freeze. `ledger` does no better
on either.

What the ledger does better is real but narrower: a 120-column session is
readable on a phone, a frame comes back faster, and long sessions take a
fraction of the memory. That would not justify replacing a terminal engine with
xterm.js's coverage.

**Reopen the decision if any of these is measured on real sessions:**

1. at least 20% of watching time is in frames narrower than the session, where
   `xterm-plus` must draw text under 9 px;
2. at least 5% of sessions pass 250,000 lines, where `xterm-plus` needs about
   560 MB a frame;
3. `xterm-plus` takes over 2 s to come back with 50,000 lines on the slowest
   supported device (here: 0.5 s on an unthrottled CPU).

If only the first holds, add the ledger as a reading view for history and keep
xterm.js for the live screen. **The STAY is wrong** if `xterm-plus` fails
`bench/run.mjs reach` on a real recording, that is, loses or reorders a line that
the ledger keeps.

## What to take into the product

In order of value for the work:

1. Widths. `✅`, `❌`, `🙂` and `🚀` take one column in today's frame and two in
   the host's tmux, so the rest of the row is out of place. xterm.js's public
   `unicode.register` fixes it with the table in `ledger/widths.ts`.
2. Touch. xterm.js 6 does not scroll under a finger.
3. The pane stream for watchers. This needs a host change, and is what brings the
   history back.
4. 50,000 rows of scrollback, as in tmux, sliced search and the bounded backlog,
   once 3 exists. More rows cost speed in a flood.

## Run it

Needs Node 22, Python 3.11, tmux 3.4 and Playwright's Chromium, and two
checkouts: this repository, and `smithersai/smithers` for `@smthrs/views` and
the production `tmux.conf`.

```sh
cd experiments/PORT-4438
npm install
export VIEWS=/path/to/smithers/packages/smithers/ui/views
node build.mjs dist
python3 record.py recordings --conf /path/to/smithers/apps/mvp/infra/sandbox/tmux.conf

node demo.mjs                                   # side by side, in a browser
node --test test/engine.test.mjs                # against xterm.js and tmux; STREAMS=5000 for more
node --test test/browser.test.mjs               # in Chromium, through TerminalFrame
node --test test/controls.test.mjs              # four engines broken on purpose must fail
node bench/run.mjs reach widths phone
LINES=50000 node bench/run.mjs search resize return memory
LINES=200000 node bench/run.mjs flood
LINES=500000 RUNS=3 RATES=1 node bench/run.mjs search resize memory
```

`GUI_WEB`, `NODE_MODULES`, `DIST` and `REC` override where things are.

## Checks

- **Engine against xterm.js:** generated streams, cut at random bytes, must give
  the same lines, screen and cursor.
- **Engine against tmux:** the recorded session, whole and in slices of 1 to 7
  bytes, must give every line tmux kept, in order, through resizes. Widths of 29
  texts must match tmux's.
- **Negative controls:** engines that mishandle split UTF-8, split escapes,
  wrapping, or one line in many must each fail those tests, and do.

Two behaviors differ from xterm.js on purpose and are left out of the
generator, because tmux does what this engine does: `CSI S` scrolls into history,
and a restored cursor stays put when the screen has scrolled.

## Limits

- The pane stream is recorded here, not served. It needs a host change, and on a
  slow link it lacks tmux's skipping ahead, so a flood arrives late but whole.
- Not measured: GPU rendering, real screen readers, real phones, a live
  connection. Phone rows are Chromium's Pixel 7 emulation. "Slow CPU" is
  Chromium's throttle.
- The workload is synthetic, though every byte went through real tmux.
- The ledger has no mouse reporting, images, or blinking text. A selection
  loses the part that scrolls out of the few screens kept in the document.
