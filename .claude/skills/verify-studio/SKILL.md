---
name: verify-studio
description: Verify a change under studio/ with the durable Smithers workflow in studio/host/verification. Use before a Studio change lands, when asked whether a Studio checkout passes its checks, or when an earlier verification run was interrupted.
---

# Verify Studio

The workflow runs a fixed list of checks, keeps a receipt for each one and resumes after an interruption. This page only says how to use it. The [guide](../../../studio/host/verification/README.md) has every option, status and limit.

## Choose the groups

| Changed files | Groups |
|---|---|
| `studio/host`, `studio/protocol` | `host`, `web`, `rust`, `formal` |
| `studio/web` | `host`, `web`, `rust` |
| `site/paper` | `host`, `rust` |
| `studio/crates`, `studio/Cargo.*` | `rust` |
| `studio/formal` | `formal` |

## Run

Work from `studio/host` with its dependencies installed. Give every group a state folder of its own outside the checkout, so that groups can run at the same time. Leave the checkout alone until they end.

```sh
bun --no-install verification/run.ts --group web --run web-1 --state "$HOME/.studio-verification/web"
```

`host` needs Google Chrome and macOS 27 and takes about 3 minutes. `rust` needs the crates from `cargo fetch --locked`. On macOS that is not enough, so first follow [Prepare Rust on macOS](../../../studio/host/verification/README.md#prepare-rust-on-macos). `formal` needs `elan` on `PATH`.

## Read the result

- Trust the exit code and the JSON line. 0 means that every stage passed, 1 that a stage did not, and 2 that there is no verdict.
- After `failed` or `unverified`, read `logs/` in the state folder and fix the cause. Then use a new `--run` name.
- After `interrupted` or `unavailable`, remove the cause and repeat the same command with a new `--retry` id. Finished stages are not repeated.
- `stage_running` means that programs of a lost stage are still alive. Wait for them.
- Never retry to turn a real failure into a pass.

## Report

Name the commit, each group with its exit code and test count, every skipped test, and each entry in `earlier`. Name the groups that you did not run. A pass covers only the listed checks. It does not cover a real model, a real voice or the app bundle.
