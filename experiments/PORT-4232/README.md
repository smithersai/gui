# PORT-4232: approvals that survive a phone's network

Side-by-side experiment for `poc/android-core`. Nothing here is wired into a
build, CI job or shipped app.

**Decision: EXPERIMENT with the decision lane. STAY on SQLite. No SWITCH.**
The user-visible gain comes from durable, reconciled decisions, and SQLite
delivers it as well as the custom storage engine built to beat it.

## What `poc/android-core` is today

It is current, but has no users. The rollout spec (section 2) gives Android no
user phase; ticket 0178 keeps this directory as a CI canary. It compiles the
counter in `poc/zig-swift-ffi`, not `libsmithers`, so a green canary does not
show that Android can run the product. Checked on this base:

| Question | Result |
|---|---|
| Does the production core compile for `aarch64-linux-android`? | Yes, as a static archive |
| Is it linkable as is? | It needs 18 `sqlite3_*` symbols. The canary needs none, so it cannot notice. The NDK is not known to offer SQLite; an app would have to bundle it. NDK link not run here |
| Can it reach an HTTPS server? | No. `core/electric/http.zig` and `wspty/client.zig` say "no TLS" |
| Does it show approvals? | No. It received 2 rows and its cache returned `[]`, online or offline: `Shape.hasLiveAdapter` is true only for `agent_sessions` |

## The unmet job

An agent run is paused on a person, who is away from their desk with poor
signal. They need to see the request, decide once, and trust the result. On
Android they can do none of this. The nearest shipped surface, the iOS app,
fetches the inbox over the network on each launch, and a failed Approve from a
notification is only written to the log (`ApprovalNotifications.swift`).

## Options

1. **Today's design**: `harness/current.c` drives the unmodified core.
2. **Best improvement on the current stack**: `core/lane.c` on SQLite.
3. **Different approach**: the same lane on a custom append-only journal
   (`core/store_journal.c`), with no database.

In both lanes a tap returns only after it is on disk. Before sending, the lane
reads the server again. It holds the decision back if the request was edited or
the tap is older than a day. If an answer is lost it asks the server what
happened instead of reporting a failure. The library does no networking; Java
uses the platform's HTTP stack, so TLS and the token stay with the platform.

An install-free web app was considered but not built. It would reach any phone,
but would still need the same reconciliation.

## Results

`harness/scenarios.py`, same loopback server and inputs. The real server was
not contacted; the model follows the repo's iOS e2e tests.

| Task | Today's core | Lane, SQLite | Lane, journal |
|---|---|---|---|
| Open the inbox with no network | empty | full | full |
| Approve offline, app killed, network returns | not delivered; error shown | delivered | delivered |
| Server commits, answer is lost | "failed", then 409 on retry | confirmed, 1 POST | confirmed, 1 POST |
| Teammate rejected first | not run | "superseded by sam" | same |
| Request edited after the tap | not run (never queues) | held for review | same |
| Captive portal | not run | inbox kept, delivered later | same |
| 600 decisions, 20% drop rates, 18 SIGKILLs | not run | 0 wrong, 0 unresolved | same |
| Online tap (control) | delivered | delivered | delivered |

Negative control: a build without the review check approves the edited request,
and the suite reports it.

Host timings (x86-64 VM, 5 x 200 repetitions, median of the five runs; not
taken under the shared benchmark lock, load average about 0.8 on 4 vCPU):

| | SQLite | Journal |
|---|---|---|
| Saved inbox ready, 10 rows, p50 | 0.063 ms | 0.020 ms |
| Saved inbox ready, 500 rows, p50 | 0.356 ms | 0.661 ms |
| Saved inbox ready, 5000 rows, p50 | 3.09 ms | 6.62 ms |
| Tap durable, 500 rows, p50 | 0.166 ms | 0.077 ms |
| Tap durable, 500 rows, worst p99 | 0.73 ms | 0.71 ms |
| Static arm64 benchmark, gzip | 615 KB | 38 KB |

All timings are far below one 16 ms frame, so no one would see the difference.
The journal is also slower on large inboxes. Its one real advantage is about
0.6 MB of download, which does not justify a new storage engine.

**Unmeasured:** everything on a phone, including flash fsync time, JNI on ART,
APK size, background delivery, TLS and power loss. The arm64 binaries were run
only under qemu, for correctness.

## Threshold

Promote the SQLite lane if all of these hold:

- `bench/device.sh` passes on two physical phones, one of them low-end, with
  500-row inbox p95 <= 16 ms and durable tap p99 <= 100 ms;
- an alpha with at least 500 offline or lost-answer taps has 0 wrong and 0 lost
  decisions.

Drop it after one wrong decision, or if fewer than 1% of approval taps hit a
network fault. Reopen the journal only if SQLite misses a device limit that the
journal meets.

## Run it

```sh
export OUT=/tmp/port4232
bash build.sh                                  # clang, gcc, JDK, sqlite3 headers
mkdir -p $OUT/t && $OUT/test_journal $OUT/t && $OUT/test_sqlite $OUT/t   # ASan + UBSan
python3 -I harness/scenarios.py $OUT
bash demo.sh                                   # LANE_SO=$OUT/liblane_sqlite.so for SQLite
$OUT/bench_journal $OUT/t 200; $OUT/bench_sqlite $OUT/t 200
```

- Existing core: build `libsmithers/src/main.zig` as a static library with Zig
  0.15.2, then pass `LIBSMITHERS=path/to/libsmithers.a` to `build.sh`.
- Phone: `ZIG=zig SQLITE_AMALGAMATION=dir bash build.sh`, then
  `bash bench/device.sh`. This needs adb but no NDK or APK.
- JNI library for an app: set `ANDROID_NDK_ROOT` (not run here).

## Limits to fix before any product use

- The review check reads, then posts. An edit in between can still slip
  through; the decide route needs a "only if unchanged" condition.
- If the approvals list is paginated, a missing row would be shown as `GONE`.
- A teammate making the same decision first is shown as `CONFIRMED`, with their
  name.
- There is no Android UI, notification receiver or background job here.
