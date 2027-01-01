# PORT-4037: ask a whole run a question

**Decision: EXPERIMENT.** Nothing in the app uses this code. Keep the frame
storage and the current snapshot path; try whole-run questions on real runs.

## The gap

The user is a developer supervising long agent runs. When something went wrong,
they need to know *when it was true, for which task, and what changed then*.
Live Run can only show one frame at a time: search covers the frame on screen,
and the scrubber's ticks sit at fixed quarters. Finding a three-frame
misconfiguration in a 2,000-frame run means scrubbing until you happen to see it.

    $ history rep.db run-1 find "state=failed model~mini"
    state=failed model~mini: 1 element(s), 3 element-frame(s) of 2000 frames
    [...........................................#............................]
      review-0: 1220-1222
    first true at frame 1220. Changed in that frame:
      merge-7 became running
      review-0 became failed
      review-0 model: large-1 -> fallback-mini

All terms must hold for the same element at the same time. `=` is exact, `~` is
a case-insensitive substring. Keys are any prop, `state`, `text` or `tag`. The
list says what changed in that frame, not what caused it.

## Designs compared

- **A, today:** the shipped `libsmithers`, called through its C ABI as the Swift
  app does. Each call reopens the database and replays from the last keyframe.
- **B, best on the current design:** one connection, a native tree and the last
  window kept decoded. For questions, build C's index each time, then drop it.
  Plain SQL over `_smithers_attempts` is listed too; it answers state only.
- **C, temporal index:** each element keeps one identity while mounted and each
  prop a list of versions. Questions scan changes instead of frames x tree size.

## Results

Linux x86-64, 4 shared cores, ReleaseFast, warm cache, p50 (p95) in ms.
Elements are counted at the last frame.

| | 2,000 frames, 163 elements | adverse, 2,000 / 270 | 10,000 / 422 |
|---|---|---|---|
| Random frame, A | 5.1 (6.6) | 6.4 (9.6) | 38.0 (67.4) |
| Random frame, B | 0.40 (0.80) | 1.2 (3.4) | 1.5 (4.0) |
| Random frame, C | 0.15 (0.26) | 0.55 (0.84) | 0.59 (0.74) |
| Whole-run question, A (fetch every frame) | 14,866 (n=1) | 13,213 (n=1) | about 405,000, extrapolated |
| Whole-run question, B (build and drop) | 10.5 (10.9) | 51 (53) | 144 (156) |
| State-only question, SQL | 0.23 (0.27) | 0.24 (0.29) | 1.4 (1.5) |
| Slowest question tried, C | 0.17 (0.20) | 1.5 (1.5) | 1.2 (1.3) |
| Add one live frame, C | 0.53 (0.75) | 0.61 (0.91) | 2.9 (4.0) |
| Index memory | 1.1 MiB | 9.2 MiB | 3.9 MiB |

B's question row excludes the lookup itself and is n=5. The first read of the
10,000-frame database took 1.35 s, so a first question there is slower than 144 ms.

What this supports: the new ability is the question, not the resident index.
B already makes scrubbing fast, and rebuilding per question stays under 100 ms
up to roughly 7,000 frames of this shape. Keeping the index resident matters for
longer runs, and for answers that update while typing or while the run is live.

## Correctness

The oracle evaluates the full tree the trace generator held in memory; it never
applies a delta. B and C matched it on all 640 sampled snapshots, and C on all 32
queries. When a stored delta is unreadable, C refuses those frames and says so.

A matched the oracle's tree on every sample of the three ordinary traces, but:

1. **It keeps removed props and misreads type changes**, in history and in the
   live view, until the next keyframe (up to 49 frames). `frameRemove` ignores a
   path ending in a prop name, and `frameSet` stores a `tag` change as a prop.
   Fixable in `libsmithers/src/devtools/DevToolsClient.zig` without this experiment.
2. **Agent and label come from the last keyframe**, so newly mounted tasks lack
   them. The writer stores a task index on every frame; the reader uses the old one.

`tools/check.ts` reproduces (1) with two hand-written deltas. In the adverse
trace, which makes such edits constantly, 146 of 160 sampled trees were wrong.
How often real runs do this is unmeasured.

## Run it

Needs Zig 0.15.2, SQLite headers, Bun, and the published frame codec:

    mkdir -p /tmp/p/codec/node_modules/@smithers-orchestrator && cd /tmp/p/codec/node_modules/@smithers-orchestrator
    for p in db graph; do mkdir $p; curl -sSL https://registry.npmjs.org/@smithers-orchestrator/$p/-/$p-0.32.0.tgz | tar xz -C $p --strip-components=1; done
    cd -        # back to experiments/PORT-4037
    sh build.sh /tmp/p/out
    zig test -lc -lsqlite3 --cache-dir /tmp/p/out/cache src/test.zig
    bun tools/check.ts --bin /tmp/p/out/history --codec /tmp/p/codec --out /tmp/p/check
    T="bun tools/trace.ts --codec /tmp/p/codec --out /tmp/p/data"
    $T --name small   --frames 200   --tickets 6  --seed 11
    $T --name rep     --frames 2000  --tickets 24 --seed 12
    $T --name adverse --frames 2000  --tickets 24 --seed 13 --adverse
    $T --name large   --frames 10000 --tickets 60 --seed 14
    for n in small rep adverse large; do
      /tmp/p/out/history /tmp/p/data/$n.db run-1 verify /tmp/p/data/$n.truth.json
      /tmp/p/out/history /tmp/p/data/$n.db run-1 bench
    done

It opens the database read-only, so `find` also works on a real `smithers.db`.

## What would change the decision

Test on at least 20 real runs whose owners agree.

- **SWITCH** Live Run history to a resident index if every frame matches the
  orchestrator's own `reconstructFrameXml`, questions stay under 16 ms at p95, and
  rebuilding per question exceeds 100 ms on at least a quarter of the runs.
- **Ship questions without a resident index** if the first two hold but not the third.
- **STAY** if any frame mismatches, or if at least 80% of the questions people ask
  concern state alone, which SQL already answers.

## Not measured

Real run databases, macOS or iOS, SwiftUI rendering, the app's JSON decoding,
VoiceOver, and whether users find faults sooner. All traces are synthetic.
Approval waits are not in the attempts table, so, as in the app today, history
shows a waiting task as pending.
