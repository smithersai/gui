# Smithers Studio

[Studio](studio/README.md) is the new coding workspace. The Mac app draws with Zed’s GPUI on Metal. You can also pair a browser to the same Smithers host.

Choose a repository, speak or type a request, and inspect the proposed change. You can start with a draft before connecting a model. If you approve a change, Studio creates a local branch and leaves your checkout alone.

[Build Studio for Mac](studio/README.md#build-the-app-bundle) · [Try a first task](studio/README.md#first-task) · [Use the local terminal](studio/README.md#local-terminal-and-commands-on-mac) · [Connect a browser or agent](studio/README.md#run-the-host)

**Studio is available from source.** The DMG below belongs to the earlier SwiftUI app.

---

# SmithersGUI

A native macOS SwiftUI application for managing smithers workflows, agent sessions, terminals, and tickets.

Requires **macOS 14 (Sonoma)** or later, **Apple Silicon (arm64)**.

> **Status: early / unstable.** SmithersGUI is in active development and is **not expected to be stable until ~mid-March 2027**. Expect crashes, broken flows, and breaking changes between releases. If you hit a bug, please send logs (see [Reporting bugs](#reporting-bugs) below).

The terminal-first web client, script debugger view, and shared browser styles live in [web/](web/README.md).

## Download

[**Download SmithersGUI.dmg**](https://download.smithers.sh/SmithersGUI.dmg)
&nbsp; · &nbsp; [`.sha256`](https://download.smithers.sh/SmithersGUI.dmg.sha256)
&nbsp; · &nbsp; [`.sig`](https://download.smithers.sh/SmithersGUI.dmg.sig)

> **Unsigned by Apple.** On first launch macOS will refuse to open it ("can't be opened because Apple cannot check it for malicious software"). To allow it: open **System Settings → Privacy & Security**, scroll to the message about SmithersGUI being blocked, and click **Open Anyway** (you'll be prompted for your password). macOS will remember this for future launches. Verifying the eth signature below is the way to confirm the binary is the one we built.

### Verify the binary

Releases are signed with a secp256k1 key (an Ethereum wallet) so you can prove the DMG you downloaded is the same bits we built — no Apple Developer ID required.

**Signer address:** `0xA1aaEC6B60547BE8677247f9Eb2d9fCc975496fb`

The signature is over the SHA-256 of the DMG. Verify with [foundry's `cast`](https://book.getfoundry.sh/getting-started/installation):

```bash
# 1. download the artifacts
curl -LO https://download.smithers.sh/SmithersGUI.dmg
curl -LO https://download.smithers.sh/SmithersGUI.dmg.sig

# 2. hash the DMG and verify the signature recovers the signer address
HASH=0x$(shasum -a 256 SmithersGUI.dmg | awk '{print $1}')
SIG=$(cat SmithersGUI.dmg.sig)
cast wallet verify --address 0xA1aaEC6B60547BE8677247f9Eb2d9fCc975496fb "$HASH" "$SIG"
# → prints "Validation succeeded." on a good signature
```

If `cast wallet verify` succeeds, the DMG matches what was signed by the holder of the private key (stored in the maintainer's macOS Keychain — see `scripts/init-signing-key.ts` and `scripts/sign-dmg.ts`).

## Reporting bugs

The app writes a structured JSON log to `~/Library/Logs/SmithersGUI/app.log`, and macOS drops native crash reports into `~/Library/Logs/DiagnosticReports/SmithersGUI-*.ips`. To send everything in one go, paste this into Terminal:

```bash
zip -j ~/Desktop/smithers-logs.zip \
  ~/Library/Logs/SmithersGUI/app.log \
  ~/Library/Logs/DiagnosticReports/SmithersGUI-*.ips 2>/dev/null
open -R ~/Desktop/smithers-logs.zip
```

That produces `~/Desktop/smithers-logs.zip` and reveals it in Finder. Attach the zip to your bug report along with:

- a short description of what you were doing
- the workspace folder you'd opened (path is fine — we don't need its contents)
- whether you were on the splash/welcome screen or inside a workspace when it broke

## Dependencies

### Optional

The app degrades gracefully without these — specific features will be unavailable:

| Dependency | What breaks without it | Install |
|---|---|---|
| **tmux** | Terminal multiplexing (split panes, named sessions) is disabled. Falls back to a single direct Ghostty shell per terminal surface. Searched at `/opt/homebrew/bin/tmux`, `/usr/local/bin/tmux`, `/usr/bin/tmux`, and PATH. | `brew install tmux` |
| **git** | Session fork / timeline-replay fails. Error: `SessionForkError.gitUnavailable`. | `xcode-select --install` |
| **nvim** (Neovim) | "Open in Neovim" option for tickets is hidden. The built-in editor still works. Searched at `/opt/homebrew/bin/nvim`, `/usr/local/bin/nvim`, `/usr/bin/nvim`, and PATH. | `brew install neovim` |
| **Agent CLIs** (`claude`, `codex`, `gemini`, `kimi`, `amp`, `forge`) | Only agents whose CLI binary is found on PATH appear in the agent picker. Each requires its own API key (e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`). | Install per agent's docs |

### Terminal surface (transitional, ticket 0123)

The terminal is being migrated from a macOS-only AppKit path to a
cross-platform SwiftUI surface fed by `libghostty`'s pipes backend via
`libsmithers-core`:

- `TerminalSurface.swift` — shared SwiftUI entry point. Compiles on
  macOS + iOS. Driven by byte streams from a `TerminalPTYTransport`.
- `TerminalView+macOS.swift` — macOS bridge that delegates to the
  existing apprt-backed `TerminalSurfaceRepresentable` (in
  `TerminalView.swift`, now guarded `#if os(macOS)`).
- `ios/Sources/SmithersiOS/Terminal/TerminalIOSRenderer.swift` — iOS
  UITextView renderer over the shared model. libghostty VT-level
  rendering (via `ghostty-vt.xcframework` from the 0092 PoC) replaces
  this body in a follow-up.

Compatibility note: `RuntimePTYTransport` is wired through 0120's
`SmithersRuntime` wrapper but the 0120 runtime still ships a fake
transport with no real byte stream. macOS therefore continues to use
the legacy `smithers-session-daemon` path inside
`TerminalSurfaceRepresentable` during migration. Once the 0094
WebSocket PTY lands and 0120's transport graduates, flip shared
callers off `TerminalView` (macOS-only) onto `TerminalSurface` and
delete the daemon fallback.

### Live-run DevTools reconnect + ghost budget

Live-run inspector tabs keep a per-run stream cursor (`afterSeq`) and
continue reconnecting from the last acknowledged sequence.

- Reconnect behavior:
  short blips (<2s) keep the current tree visible and avoid disruptive banners;
  longer interruptions show a stale-state banner ("stale since …") while
  preserving the last-known tree.
- Background tab behavior:
  run tabs keep their devtools/log subscriptions alive while backgrounded, so
  returning to a tab does not reset the stream cursor.
- Gap resync behavior:
  `GapResync` events force snapshot-first recovery (deltas are ignored until a
  follow-up snapshot arrives).
- Ghost retention:
  unmounted task nodes are retained in a ghost map so inspector selection/history
  stays resolvable.
- Memory envelope:
  `N × (active tree + buffered live events + ghost map)` for `N` concurrently
  open run tabs. Ghost retention is capped and oldest entries are evicted.
- Ghost cap:
  set `SMITHERS_DEVTOOLS_GHOST_CAP=<positive int>` to override the default cap
  (`256` ghost task entries per run store).

### Build-only

| Dependency | Version | Purpose | Install |
|---|---|---|---|
| **macOS** | 14.0+ (Sonoma), Apple Silicon | Target platform for `SmithersGUI` (macOS) and `SmithersiOS` builds; Linux shell lives in `linux/`, web clients in `web/` | — |
| **Xcode** / Swift | 15+ (CI uses Xcode 26.3) / Swift 5.9+ | Compiler toolchain (`xcode-select --install` for CLI tools only is not enough — needs full Xcode for `xcodebuild`) | App Store / Apple Developer |
| **Zig** | **exactly 0.15.2** (pinned in `.zigversion`) | Build driver (`build.zig`), `libsmithers` static library/C ABI, `linux/` GTK shell, and rebuilding `GhosttyKit.xcframework` | Install via [zvm](https://github.com/tristanisham/zvm): `zvm install 0.15.2 && zvm use 0.15.2` |
| **xcodegen** | 2.43+ | Regenerates `SmithersGUI.xcodeproj` from `project.yml` | `brew install xcodegen` |
| **pnpm** | 11+ | Builds and tests the browser clients under `web/` | `corepack enable` / `brew install pnpm` |
| **ViewInspector** (Swift package) | auto | Test-only dependency, fetched automatically | — |

> Zig has no official LTS release. We pin **0.15.2** (matching ghostty's `minimum_zig_version`) via `.zigversion`. `zvm` picks this up automatically when you `cd` into the repo. `build.zig` will hard-fail at compile time if the Zig version doesn't match.

## Building

### First-time setup

```bash
git clone --recursive https://github.com/smithersai/gui.git
cd gui
zvm use                 # picks up .zigversion (0.15.2)
zig build ghostty       # one-time, slow (~3-10 min). Builds GhosttyKit.xcframework.
zig build               # builds libsmithers + SmithersGUI
```

If you already cloned without `--recursive`:

```bash
git submodule update --init --recursive
```

> **Why the separate ghostty step?** The Ghostty xcframework is a ~200 MB build artifact that isn't shipped in the ghostty submodule, so every fresh clone has to build it once. After that, it lives in `ghostty/macos/GhosttyKit.xcframework/` and day-to-day builds just reuse it. Rerun `zig build ghostty` only when you bump the ghostty submodule.

### Build commands

The project uses `build.zig` as a Makefile-style entrypoint. All common tasks go through `zig build <step>`:

| Command | What it does |
|---|---|
| `zig build` | Build everything needed to run the macOS app (`libsmithers` + `swift build`). Default step. |
| `zig build run` | Build and launch `.build/debug/SmithersGUI` by default. Use `zig build run -Drelease=true` for `.build/release/SmithersGUI`. |
| `zig build libsmithers` | Just the Zig core static library (`libsmithers/zig-out/lib/libsmithers.a`) and session helpers. |
| `zig build libsmithers-ios` | Build `libsmithers-ios.xcframework` (iOS device + simulator slices). |
| `zig build swift` | Just the Swift app via `swift build`. |
| `zig build xcode` | Build via `xcodebuild` (Debug). Pass `-Drelease=true` for Release. |
| `zig build xcodegen` | Regenerate `SmithersGUI.xcodeproj` from `project.yml`. Run this after editing `project.yml`. |
| `zig build test` | Run `swift test` (after checking Ghostty and building `libsmithers`). |
| `zig build ghostty` | Rebuild `ghostty/macos/GhosttyKit.xcframework` from source. Slow; only needed if the xcframework is missing or you want to update it. |
| `zig build gtk` / `zig build gtk-run` | Build (or build and run) the GTK4/libadwaita Linux shell under `linux/`. |
| `zig build everything-up` | Bring up the local Plue backend stack and launch `SmithersiOS` signed in on an iOS simulator. |
| `zig build clean` | Run `swift package clean`. |

Pass `-Drelease=true` to `swift`, `run` or `xcode` for release-mode compilation. Run `sh scripts/test-build-run.sh` to check both launch paths using a stub Swift builder without opening the app.

For incremental CI checks across `libsmithers`, `.smithers` hygiene/workflows, and the hermetic `Shared` SwiftPM package:

```bash
smthrs ci //...              # libsmithers build/test/fmt + repo hygiene + factory & workflow tests
smthrs test //Shared:test    # hermetic Shared SwiftPM package tests (macOS)
(cd libsmithers && zig build bench -Doptimize=ReleaseFast)  # JSON-RPC & aggregation benchmarks (-- --smoke for CI)
(cd libsmithers && zig build fuzz)                          # Adversarial JSON-RPC & ANSI/UTF-8 aggregation fuzzer
lake --dir formal build                                     # Lean 4 formal proofs (0 sorry, 0 custom axioms)
```

### Verification pillars

- **Formal verification ([`formal/GuiFormal.lean`](formal/GuiFormal.lean)):** Lean 4.32.0 machine-checked proofs (`-DwarningAsError=true`, zero `sorry`, zero custom axioms) covering `LiveRunSessionRegistry` pin/unpin idempotence and `releaseIfUnpinned` stream preservation, pairing credential expiry/single-use replay rejection and per-user isolation, and `SmithersStore` pessimistic write-echo convergence and monotonic shape delta ordering.
- **Zig protocol & aggregation fuzzing (`cd libsmithers && zig build fuzz`):** Seeded adversarial fuzzer in [`libsmithers/test/fuzz_protocol_aggregations.zig`](libsmithers/test/fuzz_protocol_aggregations.zig) exercising `src/session/protocol.zig` and all 11 methods of `src/models/aggregations.zig` across arbitrary UTF-8, invalid bytes, ANSI escape sequences, and cross-run SSE isolation checks under `GeneralPurposeAllocator` leak detection.
- **Zig protocol & aggregation benchmarks (`cd libsmithers && zig build bench -Doptimize=ReleaseFast`):** Reproducible warmup + latency percentile (p50/p95/p99 ns/op, ops/sec) benchmark suite in [`libsmithers/test/bench_protocol.zig`](libsmithers/test/bench_protocol.zig) covering JSON-RPC request parsing, frame encoding, score aggregation, ANSI chat-block deduplication, and SSE run-ID filtering.

### iOS Device Preview Backend

Physical iPhones cannot reach the Mac's `localhost:4000`. For preview
testing, build SmithersiOS with a reachable Plue base URL baked into
`Info.plist`.

**Internet-reachable review with ngrok:**

```bash
# Terminal 1: keep this running
./ios/scripts/start-preview-tunnel.sh

# Terminal 2: build/install with the generated tunnel URL
source build/preview-tunnel/plue-preview.env
DEVICE_ID=<device-identifier> INSTALL_ON_DEVICE=1 ./ios/scripts/build-for-device.sh
```

`start-preview-tunnel.sh` starts the local Plue Docker stack if
`http://localhost:4000/api/health` is not already healthy, starts
`ngrok http 4000`, captures the HTTPS URL as `PLUE_PREVIEW_URL`, and
writes `PLUE_BASE_URL` exports to `build/preview-tunnel/plue-preview.env`.

**Zero-egress LAN testing:**

```bash
./ios/scripts/build-for-device.sh
```

With no `PLUE_PREVIEW_URL` or `PLUE_BASE_URL`, the build script detects the
Mac's LAN IP with `ipconfig getifaddr en0`, bakes
`http://<LAN-IP>:4000` into `SmithersPlueBaseURL`, and generates a temporary
Info.plist with a narrow ATS exception for that IP only. Override with
`PLUE_LAN_IP=...` or `PLUE_DEVICE_BASE_URL=...` when needed.

The OAuth2 redirect remains `smithers://oauth2/callback`; the app accepts
the `smithers` callback scheme and derives the backend base URL from the
baked `PLUE_BASE_URL` / `PLUE_PREVIEW_URL` value. No production Plue deploy
is involved.

Validation sequence:

```bash
./ios/scripts/start-preview-tunnel.sh
source build/preview-tunnel/plue-preview.env
DEVICE_ID=<device-identifier> INSTALL_ON_DEVICE=1 ./ios/scripts/build-for-device.sh
# Launch on device, tap Sign In, complete OAuth2, and return via smithers://.

LAN_URL="http://$(ipconfig getifaddr en0):4000"
curl -fsS "$LAN_URL/api/health"
```

### What actually gets built

- **`libsmithers/`** — Zig core library exposing the C ABI (`libsmithers/include/smithers.h`, static archive `libsmithers/zig-out/lib/libsmithers.a`, and session daemon/connect helpers) shared across Apple, Linux, and Android targets.
- **`ghostty/macos/GhosttyKit.xcframework/`** — Ghostty terminal framework built from the `ghostty/` submodule via `zig build ghostty`.
- **`Shared/`** — hermetic SwiftPM package (`SmithersAuth`, `SmithersFlags`, `SmithersRuntime`, `SmithersStore`, `SmithersE2ESupport`) shared by macOS and iOS.
- **`SmithersGUI` / `SmithersiOS`** — the native SwiftUI apps linking `libsmithers` and Ghostty.
- **`linux/`** — GTK4/libadwaita Linux shell built with `zig build gtk`.
- **`web/`** — terminal-first browser client (`@smthrs/sh-browser`), workbench, debugger, and shared UI packages (see [`web/README.md`](web/README.md)).

### Troubleshooting

- **`error: This project requires Zig 0.15.2. You have ...`** — run `zvm use` (reads `.zigversion`).
- **`ld: library 'smithers' not found`** — you skipped the `libsmithers` step. Run `zig build libsmithers` (or just `zig build`).
- **`ld: library 'ghostty-fat' not found`** — the ghostty submodule wasn't initialized or `GhosttyKit.xcframework` hasn't been built yet. Run `git submodule update --init --recursive` and `zig build ghostty` (requires Zig 0.15.2 with macOS SDK support).
- **Submodule clone fails or is empty** — make sure you cloned with `--recursive`, or run `git submodule update --init --recursive` after the fact.
