# PORT-4235: what should cross the Zig ↔ Swift boundary?

**Decision: STAY** on Zig + SQLite + Swift. Do not switch to an in-memory core.
The gain users would notice comes from changing what crosses the boundary: one
wake per frame and one visible window, not one callback and one 500-row JSON
reload per changed row.

## Role of `poc/zig-swift-ffi`

It is a finished proof of concept, superseded for Apple platforms by
`smithers_core_*` (`libsmithers/src/core`, `Shared/Sources/SmithersRuntime`). No
shipped app links it. It is not dead: `poc/android-core` compiles its source
directly, CI builds that, and `poc/ios-harness` uses it. Production kept its
one-callback-per-change contract, and `SmithersStore` consumes that.

## The user's unmet job

"Reconnect and immediately see which of my runs need me, however many I have."
Two tests in `src/tests.zig` run the unmodified shipped core and show:

- Past 500 rows the newest rows are the missing ones. `Cache.queryJson` orders by
  arrival, oldest first, and `RunsStore` / `AgentSessionsStore` ask for 500.
- `workflow_runs` deltas raise an event but are never stored (`hasLiveAdapter` is
  true only for `agent_sessions`), so the macOS remote run list that reads this
  cache stays empty. The iOS run list uses plain HTTP and does not refresh live.

## Contenders

| name | design |
|---|---|
| `today` | shipped `Session` + cache, reload per event (host side modelled in Zig) |
| `coalesced` | the same, one reload per batch |
| `sqlite` | indexed columns, trigger counts, WAL reader, visible window, one wake |
| `liveview` | no database: order-statistic treaps in memory, C ABI in `include/liveview.h` |

`today` is given its best case: run rows travel under `agent_sessions`, the one
shape the core stores, and its 5 ms pump sleep is removed.

## Results

Linux x86-64 VM, Xeon 2.1 GHz, ReleaseFast, two passes (`pass 1 / pass 2`), ms.

| outcome | today | coalesced | sqlite | liveview |
|---|---|---|---|---|
| reconnect, 500 runs | 264 / 397 | 4.9 / 7.6 | 2.7 / 3.9 | 0.8 / 1.0 |
| reconnect, 5,000 runs | 6178 / 8067, wrong | 51 / 75, wrong | 41 / 51 | 10 / 12 |
| reconnect, 100,000 runs | not run | 1796 / 1831, wrong | 1106 / 1145 | 229 / 173 |
| 50 updates, 5,000 runs, p99 | 123 / 121, wrong | 5.7 / 5.0, wrong | 11.6 / 10.9 | 0.3 / 0.3 |
| jump to 99% of 100,000, UI p99 | n/a | n/a | 3.4 / 3.1 | 0.001 / 0.001 |
| UI-thread worst frame, 100,000-row ingest | n/a | n/a | 0.16 / 0.11 | 2.9 / 3.9 |
| offline relaunch, 100,000 runs | blank | blank | 0.6 / 0.6 | 267 / 253 |

"Wrong" means all 40 visible rows and the counts differ from the oracle. After
1,000,000 updates to a suspended host the PoC owes 1,000,000 callbacks; `sqlite`
and `liveview` owe one.

`liveview` is faster at ingest and deep scrolling, but at 5,000 runs both are far
below what a person can notice, and it loses offline relaunch. At 100,000 runs its
reconnect lead (about 0.9 s) would be noticeable; nothing here shows users with
such fleets.

## Threshold that would overturn this

Move `liveview` from rejected to a production trial only if, on the oldest
supported iPhone with 10,000 runs (or the observed p99 fleet, if larger), `sqlite`
fails any of these while `liveview` passes: correct screen within 250 ms of the
last byte of a reconnect; update-to-frame p99 under 100 ms at 50 updates per
frame; UI-thread frame p99 under 4 ms at every scroll position. `liveview` must
also gain a persistent snapshot that relaunches offline within 100 ms.

## Run it

Needs Zig 0.15.2 and SQLite headers. From this directory:

```sh
zig build test --summary all          # oracle, threading, negative controls
zig build demo                        # C host; add -Dtsan for ThreadSanitizer
zig build -Doptimize=ReleaseFast
mkdir -p /tmp/liveview-db && zig-out/bin/bench /tmp/liveview-db   # add `quick` to shorten
```

On a Mac (**never compiled or run**; commands are a starting point):

```sh
zig build lib -Doptimize=ReleaseFast
swiftc -O -I swift -L zig-out/lib swift/LiveViewBench.swift -o liveview-bench && ./liveview-bench
```

## Not measured

Anything on Apple hardware: Swift `JSONDecoder`, main-actor hops, SwiftUI
rendering, battery, memory and iOS background suspension. The host model uses
Zig's JSON parser, so `today` on a device may differ either way. Input is
synthetic, with no network. `sqlite` has no C ABI yet. The two shipped-core
defects are only characterised here; no production code is changed.
