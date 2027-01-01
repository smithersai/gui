# PORT-4234: last-known inbox after iOS kills the app

**Decision: STAY on system SQLite.** Replacing it is rejected. Persisting and
tuning it is what gives the user something new; that part is an experiment to
take to a device. No production file is changed here.

## Where `poc/zig-sqlite-ios` stands

Superseded. It proved that Zig can use the iOS system `libsqlite3`. The iOS app
now links `libsmithers-ios.xcframework` and `libsqlite3.tbd` (`project.yml`),
and `libsmithers/src/core/cache.zig` is the shipping wrapper. Only
`poc/ios-harness` uses the PoC, and no CI job builds that harness.

## The unmet job

Open the phone with no signal and see which approvals agents are waiting on.
The spec promises "a last-known snapshot to render" on iOS. At base
`737261bb8b01`:

- `Session.create` opens `:memory:` and ignores the `cacheDir` the app passes.
- `Shape.hasLiveAdapter` stores only `agent_sessions`, so approvals are dropped.
- The iOS approvals inbox reads the network directly and never asks the cache.
  The macOS remote mode does read approvals from it, via `ApprovalsStore`.

Offline *writes* are a stated non-goal of the spec and are not built here.

## What is compared

| Engine | What it is |
| --- | --- |
| `poc` | The PoC, unmodified. No list call, so a screen fetches every row by id |
| `today` | Production `cache.zig`, in memory |
| `oneline` | Production `cache.zig` given a file path, with approvals stored |
| `sqlite` | Best version of the current stack: WAL, one transaction per tick, inbox index, snapshot replacement, per-user binding |
| `glance` | Different approach: memory-mapped file already in inbox order, plus a hashed log. No database |

`poc`, `today` and `oneline` compile the repository's own files in place.

## Results (Linux x86-64 VM, 4 vCPU, 2026-12-25)

Fresh process, open to 50 decoded cards, 40 samples, p50 / p95 in ms.
"Evicted" asks the kernel to drop the files from its cache first.

| Approvals | Engine | Warm | Evicted | Correct cards |
| --- | --- | --- | --- | --- |
| 1,000 | today | 0.7 / 0.9 | 0.7 / 0.9 | 0 of 50 |
| | poc | 8.6 / 11.9 | 9.9 / 12.6 | 50 |
| | oneline | 3.7 / 4.4 | 4.3 / 5.8 | 22 |
| | sqlite | 1.0 / 1.3 | 2.2 / 3.3 | 50 |
| | glance | 1.0 / 1.2 | 1.7 / 2.3 | 50 |
| 10,000 | today | 0.8 / 1.1 | 0.9 / 1.0 | 0 |
| | poc | 88.7 / 114.5 | 91.3 / 121.8 | 50 |
| | oneline | 6.7 / 15.2 | 9.3 / 19.6 | 1 |
| | sqlite | 2.6 / 3.3 | 8.9 / 16.6 | 50 |
| | glance | 2.2 / 2.6 | 4.0 / 5.0 | 50 |
| 100,000 | sqlite | 2.1 / 2.2 | 9.7 / 13.4 | 50 |
| | glance | 3.5 / 4.0 | 5.9 / 8.9 | 50 |

| Storing 10,000 approvals | Time | Bytes written per input byte |
| --- | --- | --- |
| poc | 6,658 ms | 65.3 |
| oneline | 11,685 ms | 90.3 |
| sqlite | 84 ms | 5.8 |
| glance | 50 ms | 2.8 |

SIGKILL during writes, 40 runs each: no engine lost an acknowledged tick.
`sqlite` and `glance` never showed a partial tick; `oneline` did in 34 runs.

What this means:

- **Passing the path alone is not a safe fix.** The app asks for 500 rows and
  the cache returns the *oldest applied* 500, so new approvals go missing.
  Approvals removed on the server while offline also stay forever.
- **The custom format does not earn a switch.** Its best p95 gain is about
  12 ms, on evicted files, and it is slower warm at 100,000 rows. Nobody would
  see that during an app launch. It does write 2 to 4 times fewer bytes.

## Threshold

Take tuned SQLite forward if, on the oldest supported iPhone with 10,000
approvals, the first read after a reboot has p95 under 100 ms and always returns
the right page. Switch to the custom format only if SQLite misses that and
`glance` meets it in at most half SQLite's time. If neither meets it, both lose.

## Run it

Needs Zig 0.15.2, SQLite development files, Python 3 and Linux.

```sh
cd experiments/PORT-4234
zig build test
zig build -Doptimize=ReleaseFast
python3 run.py demo  --bin zig-out/bin/port4234 --work /tmp/port4234-demo
python3 run.py bench --bin zig-out/bin/port4234 --work /tmp/port4234-bench
python3 run.py kill  --bin zig-out/bin/port4234 --work /tmp/port4234-kill
```

The tests compare both stores with an in-memory oracle through random updates,
deletes and reopens, cut the log and WAL at hundreds of points, and check that
another user sees nothing and that sign-out leaves no row bytes. Negative
controls confirm that today's cache comes back empty, that the path-only fix
fails, and that corrupt data is shown once hash checks are turned off.

### On a device (not yet run)

`zig build -Dtarget=aarch64-ios -Doptimize=ReleaseFast` cross-compiles on Linux;
linking, signing and running need a Mac. Add `libport4234.a`,
`include/port4234.h` (bridging header), `libsqlite3.tbd` and
`device/InboxColdStartTests.swift` to a test target hosted by an app, then:

```sh
xcodebuild test -scheme <scheme> -destination 'platform=iOS,id=<UDID>' \
  -only-testing:<target>/InboxColdStartTests/testSeed
# reboot the phone, then:
xcodebuild test -scheme <scheme> -destination 'platform=iOS,id=<UDID>' \
  -only-testing:<target>/InboxColdStartTests/testFirstPage
```

Each reboot gives one `first_ms` sample per size. Repeat it at least 20 times
for the p95 above.

## Limits

- Every iOS claim is unmeasured, and the Swift file has never been compiled.
- Data is synthetic. Only integer `created_at` values are ordered; RFC 3339
  strings sort last. JSON decoding is Zig's, not Swift's.
- The kill test covers process death, not power loss.
- Hashes detect accidental damage only. They are not a security feature.
- The network cursor is not stored, matching production, which refetches from
  the start on each launch.
