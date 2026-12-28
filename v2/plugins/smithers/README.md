# Smithers plugin

Warm worktrees, commands in sandboxes, and the verdict of CI before CI. It is an MCP server without dependencies, so any MCP client can use it: `bun server.ts`. Its pages are MCP Apps.

| Tool | Does | Page |
|---|---|---|
| `worktrees` | Lists the worktrees with branch, changes, size and the run that works there | `ui://smithers/worktrees` |
| `worktree_make`, `worktree_drop` | Makes a copy that can work at once, and removes one without losing work | |
| `sandbox_run` | Runs a command in up to 64 isolated places at once | `ui://smithers/sandboxes` |
| `ci_status`, `ci_run` | Says what CI would run for the change, runs it here, and tells what GitHub says | `ui://smithers/ci` |
| `watch` | Shows flows of Smithers and CI on GitHub, what waits for you first | `ui://smithers/watch` |

`worktree_losses` is for the page and for the question before a removal. Agents do not see it.

## Programs

Only Git is needed. A tool that misses another program says so in one sentence and tells what to install.

| Program | For |
|---|---|
| `cfbox` | Sandboxes on Cloudflare. The first choice of `sandbox_run` |
| `smthrs` | Workspaces of Smithers Cloud, and the flows in `watch`. `smthrs worktrees` is used when the CLI has it |
| `gh` | What GitHub says. Only `gh run list` is ever called, at most once in 20 s for a repository |

## What it never does

- It passes no variable of the environment to a sandbox. Files that look like keys stay here and are named.
- It never runs a step of CI that pushes, publishes, deploys or changes the system of the computer.
- It never calls half a check a pass. When GitHub runs more than what ran here, the first sentence says so.
- `sandbox_run` with `where: here` uses fenced copies on this computer. They are not sandboxes and are not called that.
- `worktree_drop` refuses while a folder holds work that exists nowhere else. With `force` it still keeps commits, at `refs/smithers/dropped/`.

## Measured

On an Apple M-series Mac with APFS that other work kept busy (load 107 to 151), 2026-12-28. Each number is a median.

A worktree of a repository with 303 files in Git and 7,896 files (100 MB) in `node_modules`, three rounds, with a warm npm cache. `bun bench.ts FOLDER [INSTALL]` repeats it.

| Way | Time | Disk |
|---|---|---|
| **`worktree_make`** | **765 ms** | **4.2 MB** |
| `git worktree add`, no dependencies | 191 ms | 0 MB |
| `git worktree add`, then `npm ci` | 3228 ms | 105.5 MB |
| `cp -R` of the folder | 6276 ms | 106.4 MB |
| `cp -cR`, one clone for each file | 2438 ms | 2.9 MB |

What `ci_run` adds to the checks themselves, in a repository of the same size, five rounds:

| Checks | They take | `ci_run` takes |
|---|---|---|
| 1 job | 1.0 s | 1.9 s |
| 4 jobs at once | 1.0 s | 2.4 s |

Hosted CI adds the wait for a computer, a checkout and an install. `ci_run` and `ci_status` say what each workflow usually takes on GitHub, so each repository shows its own difference. No repository has been measured both ways yet.

## Limits

- A disk that cannot clone (HFS+, ext4) gets a real copy, when there is room. The answer says so.
- Rust builds the crates of the workspace again in a copy, because Cargo remembers their path. Dependencies are kept.
- CI is read from GitHub workflows only. Services, containers, reusable workflows, actions other than setup and upload, and outputs of earlier steps do not run here. Each is named.
- A job here ends at its first failure, so steps for `failure()` do not run.
- The adapters for `cfbox` and Smithers Cloud were tested against stand-ins only.

## For another plugin

A plugin is a folder with one `plugin.json` and an MCP server. Nothing else is needed. A tool can add `_meta.smithers`, and other clients ignore it:

| Field | Means |
|---|---|
| `key: ["folder"]` | These arguments say what the page is about. The same values open the same page again, with its state |
| `long: true` | The work can outlive a request, so the host makes it a step of a flow |
| `before: "TOOL"` | The words of this read-only tool go into the question before a risky call |
| `ask: {"where": ["sandboxes"]}` | A person is asked only for these values |

A progress notification can carry `_meta.smithers.partial`. The page gets it as a result that is not complete yet.

`provides.worktree` in `plugin.json` names the tools that make and remove the folders of runs.

## Work on it

| File | Holds |
|---|---|
| `worktrees.ts`, `clone.ts` | Worktrees, and `clonefile(2)` in a child process |
| `sandboxes.ts` | The places a command can run in, and what goes along |
| `ci.ts`, `expression.ts`, `github.ts` | The plan, the expressions of Actions, and what GitHub says |
| `watch.ts`, `mcp.ts` | The overview, and the protocol |
| `shell.ts`, `programs.ts` | Commands, and the fence around them |
| `ui/` | One file for each page. `kit.css` and `kit.js` go into each when it is read |
| `test/` | The tests, with stand-ins for `gh`, `cfbox` and `smthrs` |

`bun test plugins/smithers/test` in `v2/` runs its tests. `host/test/plugins.test.ts` runs them too.
