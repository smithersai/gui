# smithers_core

The half of the client that the Mac app, the iPhone app and the browser share. It speaks `docs/PROTOCOL.md`, holds what the host sent, parses Markdown and knows the height and place of every row. It opens no socket, reads no clock and draws nothing. The contract is `include/smithers_core.h`.

```
socket ──frame──▶ ingest ─▶ plan ─▶ commit ─▶ tables, items, timelines ──▶ sm_rows, sm_spans ──▶ view
   ▲                         │ a bad frame ends here and changes nothing
   └────── sm_next_out ◀── outbox (made from the state, so nothing queues up)
```

## Build

Zig 0.17.1, no dependencies.

| Command | Result |
|---|---|
| `zig build` | `zig-out/lib/libsmithers_core.a` and the header. Safe mode: a broken assertion stops the app |
| `zig build -Dtarget=aarch64-macos.15.0` | The same for an app that runs on macOS 15. Without a target, the archive needs the macOS of this computer |
| `zig build wasm` | `zig-out/lib/smithers_core.wasm` |
| `zig build test` | Unit tests, every function from C, the wasm module from Node |
| `zig build fuzz -Dseconds=60 -Dseed=1` | Random texts, bad networks and hostile frames. A failure prints the seed that repeats it |
| `zig build bench` | The table below |
| `zig build wasm && bun test/live.ts` | The real host with fake agents, through the wrapper of the browser app |

In the browser, a function that returns `sm_str` takes the address of the result as its first argument, `uint64_t` is a `BigInt`, and `sm_alloc` and `sm_dealloc` give room for what you pass in.

## Measured

Apple M3 Max shared with other work (load average 90), release mode, best of 3 runs.

| What | Measured | Budget |
|---|---|---|
| One delta, 1,000,000 into a 5 MB message, mean | 0.33 to 0.41 µs | 2 µs |
| The same, p99 | 0.42 to 0.54 µs | 20 µs |
| The same, slowest single one | 0.4 to 2.5 ms | |
| Parse all 5 MB again, for comparison | 11.8 ms | |
| Ingest 100,800 rows in 63 pages | 53 ms | |
| `sm_row_at_y` at 1,000,000 rows | 0.18 µs | 1 µs |
| `sm_measured` at 1,000,000 rows | 0.07 µs | 1 µs |
| Memory for one row, without and with its text | 84 B, 106 B | |
| `smithers_core.wasm` | 87 KB | 250 KB |

Safe mode, which the archive uses, meets the same budgets: 0.46 µs for a Markdown delta and 0.25 µs for `sm_row_at_y`.

## How it stays fast and right

- **Text.** The parser keeps 64 bytes of state at the start of the last line. A delta reads that line again and nothing before it.
- **Heights.** A Fenwick tree of whole numbers (1/1024 point), so sums are exact and never drift.
- **Frames.** `plan` does all the work that can fail. `commit` cannot fail.
- **Limits.** All of them are in `src/limits.zig`.

## Limits you may meet

- Not parsed: setext headings, indented code, HTML entities, `www.` links without a scheme. HTML is plain text.
- A quote is flat. A list or a fence inside it is quote text.
- A link label holds no brackets outside code, so a badge stays text.
- `**` without its end stays as it is while the words stream in.
- Text that grows in an item that is not the last one moves the rows behind it.
- The core does not judge URLs. Check the scheme before you open one.
- 64 open timelines, because the host closes a socket that watches more.
