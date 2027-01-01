# zig-electric-client — PoC Electric shape client in Zig

This reference client subscribes to a shape through Plue's ElectricSQL
proxy and saves rows and the resume cursor in SQLite. Ticket 0093 covers
this proof of concept. The [production client](../../libsmithers/src/core/electric/mod.zig)
has a separate API and storage model.

## Run the local tests

Use Zig 0.15.x (minimum 0.15.1) with the SQLite 3 development library
available to the linker. The package has no Zig dependencies. From
`poc/zig-electric-client`, run the following command.

```sh
zig build unit --summary all
```

The library tests and loopback HTTP tests should pass without a token
or a running Electric stack. The loopback server records the request
line for both initial and resumed subscriptions.

## Subscribe to a shape

The [build file](./build.zig) exposes the `electric` module. In a Zig
consumer, import it as shown below and link libc and SQLite 3. This
example expects a local proxy and a development token with read access
to repository 1.

```zig
const std = @import("std");
const electric = @import("electric");

pub fn syncItems(allocator: std.mem.Allocator, port: u16, token: []const u8) !usize {
    const store = try electric.Persistence.openInMemory(allocator);
    defer store.close();

    var client = try electric.Client.init(allocator, .{
        .host = "127.0.0.1",
        .port = port,
        .table = "poc_items",
        .where = "repository_id IN ('1')",
        .bearer = token,
        .shape_key = "poc_items:repo-1",
    }, store);
    defer client.deinit();

    try client.catchUp();
    return store.countItems();
}
```

`syncItems` returns the number of rows stored after the snapshot completes.
Pass raw `table` and `where` strings. The client encodes each query value
once, so the proxy receives the original filter, including spaces and quotes.
A literal `%20` in a value becomes `%2520` on the wire.

For continued updates, call `client.pollOnce(true)` before closing the
client. To resume after a restart, use `Persistence.openPath` with the
same database file and `shape_key`. Keys separate cursors, but all rows
share one `poc_items` table. Use a separate database per shape to isolate
its rows. Keep configuration strings alive until `client.deinit()`.
Calling `unsubscribe()` deletes the cursor and closes the subscription
while retaining the rows.

## Layout

```
src/
  root.zig         # public API re-exports
  errors.zig       # distinct Error set
  http.zig         # minimal HTTP/1.1 client (chunked + content-length)
  message.zig      # Electric shape JSON parser (insert/update/delete/control)
  persistence.zig  # SQLite cursor + poc_items store
  client.zig       # state machine: snapshot -> long-poll -> resume
test/
  unit_tests.zig        # Tier 1 — fake in-process HTTP server
  integration_tests.zig # Tier 2 — real stack (gated on POC_ELECTRIC_STACK=1)
build.zig / build.zig.zon
```

The production SQLite wrapper depends on the libsmithers schema. This
client links the system SQLite library directly and keeps its SQLite
declarations in [persistence.zig](./src/persistence.zig).

## Test against a local stack

Start a development stack with Plue's proxy, Postgres and Electric.
Use a seeded `poc_items` table. Set these environment variables in your
test shell before enabling the live checks.

| Variable | Value |
| --- | --- |
| `POC_ELECTRIC_TOKEN` | Development bearer token for the local proxy |
| `POC_ELECTRIC_REPO_ID` | Readable repository with at least one seeded row |
| `POC_ELECTRIC_BAD_REPO_ID` | Repository the token cannot read |
| `POC_ELECTRIC_SHAPE_HOST` | Proxy host, default `127.0.0.1` |
| `POC_ELECTRIC_SHAPE_PORT` | Proxy port, default `3001` |

```sh
POC_ELECTRIC_STACK=1 zig build integration --summary all
```

The suite checks initial subscription, authentication errors, reconnect
and unsubscribe. If a valid subscription returns `Unauthorized`, check the
token. For `Forbidden`, check the filter and repository permissions.
Without `POC_ELECTRIC_STACK=1`, `zig build integration` compiles and runs
only the gate paths. `zig build test` combines both test tiers.

## Known limits (v1)

- **HTTP only, no TLS.** Use a trusted local test stack with a development
  token.
- **One shape per client.** Real libsmithers-core will multiplex many
  shapes; that's a scheduler concern, not protocol.
- **No retry/backoff.** The caller decides how to react to `IoError`,
  `Unauthorized`, `Forbidden`, etc. `pollOnce` is explicitly single-shot.
- **No streaming body.** We slurp the response into memory. Electric
  caps shape batches by server configuration; libsmithers-core may
  need streaming when shape fan-out is large.
- **Offset monotonicity only checked on `lsn_hi_lsn_lo` form.** Other
  formats (e.g. `-1`) are treated as non-regressing — intentional so
  the very-first request never trips the guard.

## Electric protocol quirks observed

- **Handle vs offset are orthogonal.** Handle identifies the
  server-side shape (a cache key); offset is the cursor. Both must
  be persisted together — losing either forces a full re-snapshot.
- **Control frames share the array with data messages.** `up-to-date`,
  `must-refetch`, and `snapshot-end` appear as list elements with a
  `headers.control` field instead of `headers.operation`. Parsers
  that only branch on `operation` miss them silently.
- **`electric-handle` arrives as an HTTP response header**, not in the
  JSON body. Missing the header on the first response is a hard fail.
- **`must-refetch` resets the cursor.** The next request starts at
  `offset=-1`, whether the control arrives in a 200 or a 409 response.
  `catchUp` returns `MustRefetch` so the caller can clear stale rows, then
  call it again. `Persistence.clearItems` empties the whole shared table.
  With `pollOnce`, check `stats.must_refetch_seen` after each call.
- **Updates may be partial.** By default they carry only the key and the
  changed columns, so the client merges them into the stored row.
- **`connection: close` is the norm** for non-live requests. Electric
  streams via long-poll, not SSE in the shape API; the reverse-proxy
  FlushInterval of -1 in plue is there for a different endpoint.

## Authentication contract with plue

Plue's auth proxy (`plue/internal/electric/auth.go:44-136,250-282`)
enforces:

1. `Authorization: Bearer <jjhub_xxx|jjhub_oat_xxx>` — token hash
   lookup against `access_tokens` / `oauth2_access_tokens`.
2. `?where=` must contain `repository_id IN (...)` — no bare table
   subscriptions.
3. Every referenced `repository_id` must be readable by the token's
   owner (owner > org owner > team > collaborator > public).

The fake-server unit tests do not replicate the proxy's ACL logic;
they exercise the client. The Tier 2 tests exercise the proxy.

### Known gaps in plue's proxy (tracked as follow-up, not blockers for 0093)

- `repository_id IN (...)` match is case-sensitive; a client sending
  `REPOSITORY_ID IN (...)` bypasses the filter.
- An `OR` in the where clause lets non-matching predicates through.

Both are already noted in plue's backlog.
