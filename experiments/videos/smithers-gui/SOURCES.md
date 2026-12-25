# Sources

Everything below was read anonymously on 2026-12-25 (UTC). "Commit" means
`737261bb8b01505e9ce9e106d89053cf1e996b43`, the head of `main` in
https://github.com/smithersai/gui on that day, committed 2026-12-19T02:46:42Z.

## State

| Claim | Source and date |
| --- | --- |
| What the app is, macOS 14 and Apple silicon, "early / unstable" until about mid-March 2027, optional tmux, agent CLIs | `README.md` at the commit |
| 649 commits on `main` by month; 28 since 2026-11-24 | `git log` on a bare clone, reduced in `evidence/state.json` |
| Lines per surface | Source archive at the commit, counted by `evidence/collect_state.py` |
| Web client came from Smithers | `web/README.md` at the commit; commits eb6ed20 and f81c6a4, 2026-11-30 |
| CI uses Smithers 1.0 | `.smithers/README.md` at the commit; commit 24d6b35, 2026-11-23 |
| `smithers-orchestrator`: 92 versions, 2026-01-18 to 2026-08-01 | https://registry.npmjs.org/smithers-orchestrator |
| `smthrs`: 20 versions, 2026-08-02 to 2026-12-25, `next` 1.0.0-rc.29 | https://registry.npmjs.org/smthrs |
| tmux keeps detached terminals running | https://raw.githubusercontent.com/tmux/tmux/0731f0dc0d71e412716c5e01c919610456bbb5b5/README |
| cmux: Ghostty-based macOS terminal for coding agents | https://raw.githubusercontent.com/manaflow-ai/cmux/5e2b53fed27940fc96448b13a6a463d0217a40d1/README.md |
| Vibe Kanban is sunsetting | https://raw.githubusercontent.com/BloopAI/vibe-kanban/09576b3e6589abe3ee11d090fc1abd506bc39272/README.md |

The three neighbour READMEs were downloaded from their default branches. The
commit shown is the branch head read a minute later.

Unavailable: active users, app downloads, GitHub stars and forks, and npm
download counts. The README and docs give no usage figure. The sandbox could not
reach the GitHub web pages, the GitHub API or api.npmjs.org.

## Product and Engineering

All terminal text, process numbers and byte counts come from
`evidence/session.json`, recorded by `evidence/capture_session.py`. The trial-edit result is in
`evidence/session_patched.json`, from the same script and `evidence/probe.diff`.

| Topic | Path at the commit |
| --- | --- |
| The Mac tab's connect command (read, not run) | `macos/Sources/Smithers/Smithers.SessionStore.swift:591-610` |
| Client request, receive and replay | `libsmithers/cli/session-connect.zig:65-73`, `:367-389` |
| Method routing and attach | `libsmithers/src/session/server.zig:413`, `:449-484` |
| Socket limited to its owner | `libsmithers/src/session/server.zig:275-276`, `:749-756` |
| 256 KiB replay limit | `libsmithers/src/session/server.zig:19`, `:870-873` |
| State change and reader pause | `libsmithers/src/session/native.zig:165-193` |
| No capture while a tab is open | `libsmithers/src/session/native.zig:299-318` |
| Saved output copy | `libsmithers/src/session/buffer.zig:61-71` |
| Passing the open terminal | `libsmithers/src/session/fd_passing.zig:23-57` |
| Use after free in connection cleanup | `libsmithers/src/session/server.zig:44-52` |
