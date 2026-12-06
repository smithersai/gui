# Daily Gardening Prompt - `smithersai/gui`

Run a thorough, maintainer-grade daily gardening pass on `smithersai/gui`. Act as an owner of the repository: verify every claim against live code and tests, land small high-signal improvements cleanly on `main` via isolated `jj` clones/workspaces (never touch default `@` or invoke `git` directly), and clearly flag blockers that need human judgment.

## 1. Dead Code, Stray Artifacts & Loose Ends
- Audit `libsmithers/`, `Shared/`, `macos/`, `ios/`, `web/`, and `.smithers/` for obsolete references, dead helpers, and stray build caches.
- Keep `.zigversion`, `libsmithers/build.zig`, `linux/build.zig.zon`, and `.github/workflows/*.yml` pinned to the exact same Zig version (guarded by `.smithers/checks/repo-hygiene.mjs`).
- Keep legacy 0.x `.smithers/workflows/*.tsx` untouched while maintaining Smithers Cloud 1.0 `.smithers/workflows/*.ts` flows cleanly.

## 2. Unblocked Open Issues & Pull Requests
- Triage open PRs and issues; merge or close unblocked clean PRs with evidence and flag blocked items clearly.
- Watch the `CI / macOS build & test` headless runner flake on `SmithersGUIUITests` (`commandPalette.input` / `shortcut.newTerminal`) vs `macOS E2E`.
- Track cross-repo `zmux` pin (`v0.2.1` on Zig `0.15.2`, intentionally pinned until `ghostty` moves past Zig `0.15.2`) and `smithersai/smithers` browser SDK/host contract updates in `web/workbench/dev/sdk.ts`.

## 3. Strict Docs, README & Factory Parity
- Keep `README.md` strictly accurate to `build.zig` steps (`libsmithers`, `libsmithers-ios`, `gtk`, `gtk-run`, `everything-up`, `swift`, `xcode`, `xcodegen`, `test`, `ghostty`, `clean`), `Shared/`, `web/`, and `smthrs ci //...`.
- Always edit `.smithers/FACTORY.ts` and re-project via `smthrs target //.smithers:factory-write` so `smthrs target //.smithers:factory-check` stays 100% green.

## 4. Tests & Cross-Surface Verification
- Run `smthrs ci //...` (`libsmithers:build`, `libsmithers:test`, `libsmithers:fmt`, `libsmithers:test-build-script`, `.smithers:hygiene`, `.smithers:workflows-test`, `.smithers:factory-check`).
- Run `swift test --package-path Shared` on macOS hosts and `pnpm -r run check && pnpm -r run test && pnpm -r run build` inside `web/`.
- Add focused Zig (`libsmithers/src/`), Swift (`Shared/Tests/`), and TypeScript (`web/apps/sh/test/`) regression tests for any bug fixed.

## 5. Graduated Deterministic Smithers Cloud Crons
The following recurring checks have already graduated into deterministic Smithers Cloud workflows in `.smithers/workflows/` (registered via `Trigger.bind` in `.smithers/FACTORY.ts` and projected into `.smithers/factory.json`):
- **`gardening`** (`25 8 * * *` America/Los_Angeles + manual): Daily gardening verification (prompt check, `.smithers:hygiene`, `.smithers:factory-check`, `.smithers:workflows-test`, `smthrs ci //...`, and `web` checks).
- **`deps-rebuild`** (`15 4 * * *` America/Los_Angeles + manual): Checks `zmux` / `smithers` SDK drift, runs `smthrs ci //...`, and verifies `web/` (`pnpm -r run check`, `pnpm -r run test`, `pnpm -r run build`).

## 6. Report & Flag Blockers
End every gardening run with:
1. Exact pushed commit SHAs and verification summary (`smthrs ci //...`, `Shared`, `web/`).
2. PRs/issues triaged, merged, or closed with evidence.
3. Major issues (macOS UI test flake, `zmux`/`ghostty` Zig version alignment, Upgrader rename) clearly flagged for Will.
