# Studio

Studio is a voice-first coding workspace in development beside the existing Smithers GUI. The host, the browser surface and the native app run from this checkout or from an app bundle that you build. There is no signed download yet.

| Path | Contents |
|---|---|
| `host/` | The host program and its TypeScript modules for tasks, storage, Git, speech and routing |
| `web/` | The browser surface that the host serves |
| `crates/` | The native app and its Rust libraries, which also compile for `wasm32` |
| `mac/` | The [dictation helper](mac/README.md) for macOS |
| `protocol/` | [Wire protocol](protocol/PROTOCOL.md), [task rules](protocol/TASKS.md) and shared test vectors |
| `formal/` | [Lean proofs](formal/README.md) for the operation ledger |

## Run the host

You need macOS 27 or Linux, Bun 1.4.1, Git 2.32 or later, and a signed-in Claude Code client. On Linux, Git must be at `/usr/bin/git` and `/bin/ps` must be the one from procps. Install the host dependencies as shown in [Run the checks](#run-the-checks), then work from `studio/host`.

```sh
bun src/main.ts init --repo /path/to/repository
bun src/main.ts check
bun src/main.ts serve
```

1. `init` writes `~/Library/Application Support/Smithers Studio/settings.json`, or `~/.local/share/smithers-studio/settings.json` on Linux. Nothing is allowed until you review it.
2. Set `client.login`. If you keep more than one Claude login, set `client.profile` to the settings folder of the one to use. Add each word of `confirmed` once it is true for your account. No program can prove them for you.
3. `check` tests each account without sending a prompt.
4. While `serve` runs, `bun src/main.ts pair` prints the browser address and its pairing code. Whoever has the code can approve work as you. The browser tab keeps it across a reload, and again when you reopen a closed tab. A new tab asks for it. Browsers count every server on one port as the same site, so stop using the tab before another program takes the port.

| Command | Result |
|---|---|
| `status` | Shows whether the host runs and its last log lines |
| `stop` | Ends the host and keeps all work |
| `mcp AGENT` | Connects an agent from `settings.json` over standard input and output |

To let an agent such as Claude Code hand work to Studio, list it under `agents` and restart the host.

```json
"agents": [{ "id": "helper", "name": "Claude Code", "repository": "my-app", "model": "opus", "may": ["text", "start", "revise", "stop", "recheck", "propose"], "hours": 8 }]
```

```sh
claude mcp add studio -- bun "$PWD/src/main.ts" mcp helper
```

- The agent sees and changes tasks only in that repository, on its current commit and with that model. `may` lists what it can do. Reading status is always allowed.
- `task__wait` answers when a task needs somebody, so the agent does not poll. `nextStep` tells it what can happen now.
- `propose` only asks for a branch. No tool can approve one. A person does that in Studio.

To keep work moving when a model is unavailable, give it an ordered list of other `build` or `ui` models from the same file.

```json
"alternates": ["backup"]
```

- An alternate must use the same provider, account, payer and destination. A review model cannot have one.
- Studio switches only before it sends the prompt. Once a prompt may have been sent, no other model is asked.
- A login or payer mismatch never causes a switch. It stops the attempt.
- The task says which model did the work and why. The list is part of what you approve, so changing it changes the permission.

- One host runs per folder. `--home PATH` selects another folder.
- The host only listens on its own computer. To use the browser from another one, run `ssh -L PORT:127.0.0.1:PORT HOST` with the port that `pair` prints. Both numbers must be that port.
- On Linux, all host and browser tests pass. No real model has worked there yet, and there is no native app.
- If the host dies, the next start compares your branches with its journal. It never repeats a prompt or an approval by itself.
- `logs/host.jsonl` holds identifiers, codes and durations. Requests, source, names and paths never enter it.
- Every model that `settings.json` allows can read the folders you list there. Models propose text edits and run no commands.

## Run the native app

Write and review the settings with `init` first, as shown above. Then run this from `studio` with the Rust toolchain from [Run the checks](#run-the-checks).

```sh
cargo run --locked --release -p studio-app
```

- The app joins the running host or starts one. The host keeps working after you quit the app, and `bun src/main.ts stop` ends it.
- If the host crashes, the app starts it again. If you stop the host, the app waits until you choose **Reconnect**.
- The host reads `settings.json` when it starts. After you edit the file, run `bun src/main.ts stop` and choose **Reconnect**.
- Drafts are saved on this Mac as you type and return after a restart.
- A task shows its full instruction for you to edit. Until you do, a correction from the browser replaces it there.
- Every step works from the keyboard. Use Tab to move and Return to activate.
- Dictation needs the `StudioDictation` helper inside an app bundle. A development build shows **Mic off**, and typing works.

### Build the app bundle

This also needs the Xcode command line tools. Run it from `studio`.

```sh
mac/bundle.sh ~/Applications
```

- `Smithers Studio.app` carries its own Bun, host, browser client and dictation helper. It needs neither this checkout nor a developer tool to run.
- The signature is ad hoc, so only the Mac that built it accepts the app. `--sign IDENTITY` uses your own certificate. The script never uploads or notarizes anything.
- The first dictation asks for the microphone and for speech recognition. A rebuilt app with an ad hoc signature is new to macOS, so it asks again.
- To write the settings without Bun, use the copy inside the app.

```sh
app=~/Applications/"Smithers Studio.app"/Contents
"$app/Helpers/bun" "$app/Resources/studio/host/src/main.js" init --repo /path/to/repository
```

## Tasks

The host accepts `task.start`, `task.revise`, `task.stop`, `task.recheck`, `task.propose` and `task.deny`. The [task rules](protocol/TASKS.md) define every payload and refusal.

- After `task.start`, each command names the revision it applies to. Outdated commands are refused, except `task.stop`.
- Repeating an identical request never acts twice, even after a restart.
- People and delegates such as speech or MCP can submit commands. Only a person can approve a branch, and that approval is tied to the exact change they reviewed.

## Local branches

The `git` module gives each attempt its own checkout. Applying an approved change creates one local branch such as `smithers/make-slugs-unique-1f0c2a9b-r1`. The name holds words of the request, the start of the task id and the revision.

- Your files, index, current branch and Git config are never written.
- Apply verifies the reviewed change again. It stops if the branch name is taken or `HEAD` has left the starting commit.
- Nothing is fetched, pushed or merged.
- The repository gains Git objects and one locked worktree registration per checkout.

## Run the checks

You need Bun 1.4.1 and rustup. Run each block from the repository root. The first run downloads dependencies. The Rust tests start the real host, so install the host dependencies first. The browser tests need Google Chrome. They run it without a window, with a profile of their own, and it can only reach this computer.

```sh
cd studio/host
bun install --frozen-lockfile --ignore-scripts
bun run check
```

```sh
rustup toolchain install 1.100.0 --profile minimal --component rustfmt,clippy --target wasm32-unknown-unknown --no-self-update
export RUSTUP_TOOLCHAIN=1.100.0
cd studio
cargo fmt --all -- --check
cargo test --locked --workspace
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo check --locked --workspace --target wasm32-unknown-unknown
```

`bun run check` covers the types and tests of the host and the browser surface. `cargo test` includes one test that draws text and counts the dark pixels. The commands fail rather than change a lockfile.

To see the native page without opening a window, let a small tool draw it. It uses the real page, fonts, renderer and host. The [first lines of its source](crates/app/examples/page.rs) list the commands.

```sh
printf 'pause 1000\npicture /tmp/page.png\nquit\n' | cargo run --locked -p studio-app --example page -- --home PATH
```

### Verify the operation ledger

You need Bun 1.4.1 and `elan` on your `PATH`. Only the toolchain install uses the network.

```sh
elan toolchain install leanprover/lean4:v4.35.0
cd studio
bun --no-install formal/check-operation.ts
```

This checks the model's proof that a prepared operation is granted dispatch at most once, then replays bounded traces through the TypeScript ledger. The [verification guide](formal/README.md) states its assumptions and limits.

### Continuous integration

[`studio.yml`](../.github/workflows/studio.yml) runs the host, native and app bundle checks on macOS 27 and the `wasm32` check on Linux. It also tests the [verification workflow](host/verification/README.md), which runs the same checks and the Lean verification on your own machine with a receipt for each. CI does not run the Lean verification or build the existing GUI.

## Limitations

- The app bundle is not notarized and nobody has tested dictation in it with a real voice yet. The browser surface needs the host on the same Mac.
- `init` is the only way to add a repository. The app has no settings screen.
- A commit in your checkout while a model works ends that attempt. Start new work to build on the new commit.
- The host refuses to start on macOS 26, because its SQLite can [corrupt a write-ahead log](https://www.sqlite.org/wal.html).
- A model that becomes unavailable is shown with its reason. Studio switches only to the alternates that you list, and only within one account.
- If the host dies in the few milliseconds between recording a launch and starting it, that launch waits up to 30 seconds after the restart.
- The only built-in check looks for merge markers. Studio does not run your tests.
- The `wasm32` check compiles code without running it.
- The `git` module refuses submodules, tracked symbolic links, content filters, sparse checkouts and partial clones.
