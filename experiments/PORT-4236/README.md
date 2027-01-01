# PORT-4236: a terminal that survives the phone

An experiment next to `poc/zig-ws-pty`, not a production change. It asks what a
person using a remote sandbox shell from a phone should get when the network
drops, crawls or floods, and compares four ways to provide it.

## Where the PoC stands

`poc/zig-ws-pty` was promoted into `libsmithers/src/core/wspty` (ticket 0140);
`client.zig`, `frame.zig` and `handshake.zig` are byte-identical there, and the
PoC stays as the reference harness. Its user is the iOS workspace terminal:
`TerminalSurface.swift` > `RuntimePTYTransport` > libsmithers > `wspty`.
macOS local terminals and the web terminal (`TerminalMount.ts`, already
replaying a live session) do not use it.

By the specs and ticket 0164, the backend gives each WebSocket its own shell and
ends it on close. So a phone that changes networks loses the running job, its
output and the shell's state, and the automatic reconnect shows a new shell.

## The lanes

| lane | session | output | input |
| --- | --- | --- | --- |
| `today` | one shell per socket | raw bytes | raw bytes, 1-2-4-8-16 s retry |
| `replay` | shell outlives the socket | 256 KiB byte log, resumed by offset | numbered, deduplicated, predicted echo |
| `sync_ws` | shell outlives the socket | difference between two screens | same as `replay` |
| `sync_udp` | same | same, latest state wins | same, repeated until acknowledged |

`replay` is the best version of the current architecture found here. `sync_*`
replaces it: the server owns the screen, the phone acknowledges states, and each
update says how to get from the last acknowledged screen to the current one.
Scrollback is fetched when asked for. All WebSocket lanes use the unmodified
PoC `Client`. Offline typing is refused, matching the web terminal's rule.

## Run it

Zig 0.15.1, Linux, bash. Everything binds to 127.0.0.1.

    zig build test
    zig build bench -Doptimize=ReleaseSafe -- demo
    zig build bench -Doptimize=ReleaseSafe -- all 3 > results.jsonl
    python3 report.py results.jsonl
    python3 test/oracle.py zig-out/bin/vt-dump 500    # after `zig build`; needs tmux

## What was measured

Median of 3 seeds, real bash in a real PTY, ReleaseSafe, 4 vCPU Linux, lanes run
side by side. Links are emulated in userspace.

| what the person experiences | today | replay | sync_ws | sync_udp |
| --- | --- | --- | --- | --- |
| Job finishes during a 3 s network change: result shown after | never | 185 ms | 185 ms | 93 ms |
| Command sent as the network vanished: times it ran | 0 | 1 | 1 | 1 |
| Command typed while offline: times it ran | 0 | 0 | 0 | 0 |
| Agent UI redrew 30,000 times while away: screen right | 0/3 | 0/3 | 3/3 | 3/3 |
| ... final report shown after / data to catch up | never | 1.5 s / 400 kB | 205 ms / 0.4 kB | 1.1 s / 0.2 kB |
| Same UI, only 500 redraws: screen right | 0/3 | 3/3 | 3/3 | 3/3 |
| ^C during runaway output, 1 Mbit/s: prompt back | 1953 ms | 417 ms | 158 ms | 175 ms |
| ^C during runaway output, 10 Mbit/s: prompt back | 221 ms | 214 ms | 155 ms | 174 ms |
| Key to glyph, 80 ms RTT, 1% loss: p50 / p90 | 84 / 84 ms | 0 / 0 | 0 / 0 | 0 / 0 |
| Key to glyph, 300 ms RTT, 5% loss: p50 / p90 | 304 / 903 ms | 0 / 0.1 | 0 / **250** | 0 / 0.1 |
| Fetch 1,978 lines of scrollback | already local | already local | 291 ms | 467 ms |
| Idle traffic in 15 s, both ways | 0 | 0 | 575 B | 535 B |

Controls: predicted echo never showed a typed password (0 frames, against
thousands at a normal prompt, so the detector works), never showed a wrong glyph,
and all lanes ended typing and flood runs with the application's exact screen.
The decoder matched tmux on 500 of 500 random streams.

## Decision: EXPERIMENT

Most of the gain needs no new protocol. A shell that outlives its socket plus
numbered input and predicted echo (`replay`) fixes lost work and slow typing.
Screen synchronisation adds something a byte log cannot: a full-screen agent UI
that is correct at once however long the phone was away, and a prompt ^C on a
slow link. It is not ready to replace the byte stream, because on a very lossy
WebSocket its extra packets make typing worse. UDP removes that, but adds a
second transport with its own encryption, reachability and roaming needs.

Switch to `sync_ws` only if, on real devices against the real backend:

1. `replay` shows a wrong screen, or the right one more than 2 s late, in at
   least 5% of reconnects during agent UI sessions, and `sync_ws` in under 1%; and
2. `sync_ws` key-to-glyph p90 is within 50 ms of `replay` at 300 ms RTT and 5%
   loss. **It fails this today** (250 ms against 0.1 ms).

If 1 does not hold, keep `replay`. Consider UDP only if 1 holds and 2 cannot be met.

## Limits

- TCP loss is modelled as an ordered stall of 2 RTT that doubles. No kernel loss
  recovery, radio, TLS, iOS device, Metal rendering or battery was measured.
- `today` is rebuilt from this repository's specs; the backend itself is not here.
  ^C times depend on buffer sizes: 64 kB in the server, 64 kB in the emulated
  link, 32 kB (nominal) per socket.
- `sync_udp` is plain loopback UDP. Real use needs an authenticated, encrypted
  transport such as QUIC. With nothing pending it noticed a new network only at
  its next 3 s probe.
- The sync server decodes all output (about 36 MB/s here) even when nobody looks.
- The decoder is a subset: no combining marks, device queries, mouse, images or
  reflow; fetched scrollback is text without colour. Production would use
  libghostty-vt on both ends.
- A command sent just before the cut runs once on reconnect, with no expiry. The
  web terminal never replays such input; the product must choose.

