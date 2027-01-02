# Studio verification workflow

This Smithers workflow proves one part of a Studio checkout with a fixed list of commands. It stores a receipt for every stage, resumes after an interruption and never repeats a finished stage of the same run.

- `flow.ts` holds the stages, the durable flow, the identity rules and the program runner.
- `run.ts` is the command line entry.
- `flow.test.ts` tests the workflow with the real engine and stand-ins for most external programs.
- The [verify-studio skill](../../../.claude/skills/verify-studio/SKILL.md) tells an agent which groups a change needs and how to report them.

## Prepare Rust on macOS

Do this on macOS before you run the `rust` group. The build script of `gpui_platform_apple` runs `cargo metadata` in its published package directory and uses the `Cargo.lock` there to locate GPUI. That lockfile can pin other crate versions than the workspace, so `cargo fetch --locked` alone is not enough for a cold offline build.

Start in `studio` with network access. The commands fetch the crates of the workspace and then the crates of the package lockfile. The last check proves that the package resolves offline. Continue only when each command succeeds. You end in `studio/host`, ready for the commands under [Run](#run).

    cargo fetch --locked
    manifest="$(cargo metadata --locked --offline --format-version 1 |bun -e 'const p=(await Bun.stdin.json()).packages.filter(p=>p.name==="gpui_platform_apple"); if (p.length!==1) throw Error("expected one gpui_platform_apple");console.log(p[0].manifest_path)')"
    test -f "$manifest"
    cargo fetch --locked --manifest-path "$manifest"
    cargo metadata --locked --offline --format-version 1 --manifest-path "$manifest" > /dev/null
    cd host

The verification itself stays offline. If `rust-test` already failed because a crate was missing, complete these steps and start a new run with a new `--run` id.

## Run

Work from `studio/host` with the host dependencies installed.

    bun --no-install verification/run.ts --group host --run host-1 --state "$HOME/.studio-verification"
    bun --no-install verification/run.ts --group web --run web-1 --state "$HOME/.studio-verification"
    bun --no-install verification/run.ts --group rust --run rust-1 --state "$HOME/.studio-verification"
    bun --no-install verification/run.ts --group formal --depth 5 --run formal-1 --state "$HOME/.studio-verification"

The entry always checks the checkout that contains it. There is no option for another path.

| Option | Meaning |
|---|---|
| `--group` | `host`, `web`, `rust` or `formal`. One run proves one group. |
| `--run` | Your name for the run, in lowercase letters, digits and hyphens. |
| `--state` | An absolute path to a private directory outside the checkout. It is created if needed. |
| `--retry` | Approves one repeat of the stage that stopped the run. Use a new id each time. |
| `--depth` | Depth of the formal check, from 4 to 7. The default is 4. |

## Use the result in a script

Standard output carries one JSON line. Progress and advice go to standard error.

| Exit code | Meaning |
|---|---|
| 0 | Every stage passed. |
| 1 | A stage did not pass. `stopped` names it. |
| 2 | There is no verdict. `refused` holds the reason unless the arguments were invalid. |

    if bun --no-install verification/run.ts --group host --run host-1 \
      --state "$HOME/.studio-verification" > report.json
    then echo "host verified"
    fi

A report has this shape. The values are placeholders.

    {"run":"host-1","group":"host","identity":"<sha256>","attempts":["initial"],"passed":false,
     "stopped":"host-test","stages":[{"stage":"host-typecheck","status":"passed","exitCode":0,
     "tests":0,"skipped":0,"millis":0,"log":"host-1-0-host-typecheck","reused":true}, ...],"earlier":[]}

`reused` is true when the receipt came from an earlier invocation. `skipped` counts tests that did not run, and their claims are uncovered even after a pass. `earlier` lists receipts that a retry has followed, so a later pass never hides a failure.

## Stages

| Stage | Command | Proof beyond exit code 0 | Limit |
|---|---|---|---|
| `host-typecheck` | `tsc --project tsconfig.json` | none | 10 min |
| `host-test` | `bun test ./test` | a complete summary with at least one pass and no failure | 30 min |
| `web-typecheck` | `tsc --project web/tsconfig.json` | none | 10 min |
| `web-test` | `bun test ./web/test` | the same summary | 30 min |
| `web-bundle` | `bun build --target=browser --external=*.json` for every top-level module in `web` | one output for each module, not all empty | 5 min |
| `rust-format` | `cargo fmt --all -- --check` | none | 5 min |
| `rust-test` | `cargo test --locked --workspace` | at least one pass and no failed result line | 90 min |
| `rust-clippy` | `cargo clippy --locked --workspace --all-targets -- -D warnings` | Cargo reports that it finished | 60 min |
| `rust-wasm` | `cargo check --locked --workspace --target wasm32-unknown-unknown` | Cargo reports that it finished | 60 min |
| `formal-operation` | `formal/check-operation.ts --depth N` | none, because the checker enforces its own requirements | 60 min |

Stages run one at a time and the first one without a pass ends the run. Each may print up to 16 MiB. A program that reaches a limit is stopped together with its whole process group. One state directory serves one invocation at a time.

TypeScript comes from `host/node_modules` for both type checks. The browser bundle goes to a temporary directory that is removed after the stage.

## Recover

| Status or refusal | What to do |
|---|---|
| `failed`, `output_limit` | Read the log, fix the cause and start a new run. |
| `unverified` | The program exited cleanly without its proof. Look for an empty or truncated suite. |
| `drifted`, `inputs_changed` | The inputs changed. Start a new run once the checkout is quiet. |
| `interrupted` | Read the log, then approve a repeat with a new `--retry` id. |
| `timed_out` | Find out why, then approve a repeat with a new `--retry` id. |
| `unavailable` | Put the tool on `PATH`, then use a new `--retry` id. |
| `faulted`, `state_failed`, `engine_failed` | Read `failure.log` in the state directory. Free disk space if it ran out. |
| `stage_running` | Programs of a lost stage are still alive. End them and repeat the same command. |

Repeat the same command after a crash. Finished stages replay. If a program had started without leaving a receipt, its stage is reported as interrupted and nothing runs. If no program had started, the run simply continues.

A retry reuses every pass of the run and repeats only the stage that stopped it. It fits an interruption, a missing tool, a full disk or the diagnosis of an intermittent failure. It is no way around a real failure, and the workflow never retries by itself. To repeat everything on unchanged inputs, choose a new run id.

## Identity

A run is bound to a SHA-256 digest when it starts. The digest covers these parts.

- The content of the declared inputs of its group, including files that are not under version control.
- The exact stages, the content of `flow.ts`, the Bun version and the platform.
- Compiler settings from the environment that can change a verdict, such as `RUSTUP_TOOLCHAIN` and `RUSTFLAGS`.

| Group | Required inputs |
|---|---|
| `host` | `host`, `web`, `protocol`, `../site/paper` |
| `web` | `web`, `host/src`, `host/package.json` |
| `rust` | `Cargo.toml`, `Cargo.lock`, `crates`, `host`, `web`, `protocol`, `../site/paper` |
| `formal` | `formal`, `host/src`, `host/package.json` |

The host tests open the page in a browser, and the native tests start the real host. Lockfiles and tool configuration files count as well when they exist. `INPUTS` in `flow.ts` has the full list. Directories named `node_modules`, `target`, `.git` and `.jj` are skipped. Symbolic links are refused, because the content behind them could change unseen.

The inputs are checked at the start of every invocation and before and after every program. A verdict for old content is therefore never reported for new content.

## State and privacy

| Path in the state directory | Content |
|---|---|
| `engine/engine.db` | The Smithers journal with the receipts |
| `runs/<run>` | The scope and identity of a run, and its attempts in order |
| `logs/<log>.log` | The process id and full output of one stage |
| `failure.log` | Detail of the latest internal failure |

The engine and the report hold ids, digests, counts and status words. Output can contain source text and paths, so it stays in the logs, which only you can read. A missing input is named on standard error by its path inside Studio.

A log also marks its stage as started, so do not delete single files. When you no longer need any run, delete the whole state directory while no invocation is active.

Programs receive an allowlist of variables. `PATH`, `HOME`, `TMPDIR` and the settings of Cargo, Rust, sccache, elan and the C toolchain pass through unchanged. That includes `CARGO_TARGET_DIR`, `CARGO_BUILD_JOBS` and `CARGO_NET_OFFLINE`. Names that suggest a credential are dropped. Color and quiet mode are fixed, because the proofs read plain text.

Cargo stays offline and rustup installs nothing unless your environment says otherwise. Fetch dependencies beforehand with `cargo fetch --locked`. On macOS, complete all steps in [Prepare Rust on macOS](#prepare-rust-on-macos) instead.

## Trust and limits

- The checks run repository code with your permissions. Use the workflow only in a worktree that you own and trust. There is no sandbox, and a test can do anything you can.
- Apart from what the checked code does, the workflow writes to the state directory, `TMPDIR`, the Cargo target directory and the caches of the tools.
- Keep other writers out of the worktree during a run. A change that is undone while a program runs is not noticed.
- Installed packages are represented by their lockfile and not by their content. An updated floating Rust toolchain or Xcode is not noticed either. Start a new run after such a change.
- An input outside the declared list is not noticed. Extend `INPUTS` when a check begins to read a new location.
- A process that leaves its process group on purpose can outlive its stage.
- Receipts support reproduction on the same machine and toolchain. They are not signed and prove nothing to someone who does not trust the operator.

## Change the workflow

Commands, limits and proofs can change in `flow.ts`. Every older verdict then becomes invalid. The names, payload and receipt of the flow and its action are pinned by stored executions. Add a new version beside them or use a new state directory.

The host project includes only `src` and `test`, so the `host` group does not check this directory and never starts itself. Check it from `studio/host` with these commands.

    bun test --no-install ./verification
    bun --no-install node_modules/typescript/lib/tsc.js --ignoreConfig --noEmit --strict \
      --noUncheckedIndexedAccess --skipLibCheck --isolatedModules --allowImportingTsExtensions \
      --target ES2024 --lib ESNext --module ESNext --moduleResolution Bundler --types bun \
      verification/flow.ts verification/run.ts verification/flow.test.ts

The tests use the real engine and SQLite. They run real Bun, TypeScript and bundler programs on a small generated checkout. Cargo and the Lean check are always replaced by stand-ins there.
