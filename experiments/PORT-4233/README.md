# PORT-4233: a read-ready issue cache during shape rebuild

A developer returning to a workspace should be able to open their last complete
issue list immediately, see that it may be stale, and get an atomic refresh.
An interrupted snapshot must not mix rows from different server generations or
resurrect issues after catch-up. A first-ever load should say loading, not show
a partial list as complete.

At the pinned GUI base, poc/zig-electric-client is the ticket 0093 reference
harness, not the code native clients import. The integration is documented in
libsmithers/src/core/electric/mod.zig (ticket 0140) and wired through core
transport/session. The legacy arm models the PoC persistence/reset sequence:
row statements commit individually, cursor follows, reset retains rows. It is
not a Zig benchmark or a claim about the native session's reset behavior.

- poc: autocommit SQLite, mutable rows, cursor last. Rebuild exposes a mixed
  list; a completed rebuild does not remove old-only keys.
- wal: best current-stack design tested here. SQLite WAL/FULL stores rows and
  cursor atomically per page. A staging generation builds out of view. Only
  up-to-date promotes it; stale reads continue on the previous generation.
- pages: immutable response files, fsync-file/rename/fsync-directory commit,
  two keyed RAM views and replay on open. No mutable row database. It targets
  faster visible-window reads and faster rebuilds, trading storage and cold
  replay (no compaction) for that fast path. It uses the same publication gate.

From this directory, with Python 3.10+ and POSIX directory fsync support:

    python3 -B lab.py test
    python3 -B lab.py demo
    python3 -B lab.py bench 3

The single writer is serialized with reads; read probes are between response
pages, not during a disk commit. The test starts actual child processes and
exits just before or after a commit; it does not simulate power loss.
Normalized response fixtures use full row images, one shape, integer offsets,
a local request fence and stand-alone refetch. This is not an HTTP client.
No transport, reconnect policy, native UI, concurrent readers, schema
evolution, tombstone retention policy, log compaction or device behavior is
validated. The stale view is for continuity within the same workspace only.

The benchmark rotates engine order and uses identical prerecorded bytes per
case. Desk: 1,600 rows per snapshot, 400 per page, 96-byte title padding;
storm: 9,600 rows, 800 per page, 640-byte padding. Both include 32 live
mutations and 50% key overlap on refetch. The time columns include decode and
local durable apply but not wire wait, UI rendering, fixture construction or
verification scans. The window samples eight issue IDs during rebuild. Reopen
reconstructs the object and reads the window, without dropping OS page cache.
Space is logical file size after close; both retain old durable generations.
Reported numbers are medians across runs; the window column is median of run
p95s. The PoC window is not a true stale generation and its final list is
wrong, so its speed is not a correctness-preserving comparator.

Prefer testing WAL first in the consuming native session. Do not switch just
for a fast in-memory read. Require zero inconsistent windows and replay
errors, plus at least 2x faster durable rebuild than tuned WAL without more
than 25 ms extra offline first-window latency at 100k realistic issue rows,
including after compaction and process restart on a target device.
