# First run

The first window opens a local draft. **Set up** connects it to your repositories and coding models. Nothing is saved before you review it, and **Back to draft** keeps your text.

## Before you start

| You need | How to check |
|---|---|
| On a Mac, Apple silicon and macOS 27. An app that [carries a compatible SQLite](../mac/README.md#build-the-app-for-macos-26) also runs on macOS 26 | `uname -m` prints `arm64`, and `sw_vers -productVersion` prints the version |
| Git 2.32 or later at `/usr/bin/git` | `/usr/bin/git --version`. On a Mac, `xcode-select --install` installs it |
| A Git name and email | `git config user.name` and `git config user.email` in the repository |
| A full checkout with at least one commit | See [Repositories that work](#repositories-that-work) |
| Claude Code signed in with Claude Max, or Codex CLI 0.169.1 signed in with ChatGPT | `claude auth status` or `codex --version` |

One model is enough. Claude Code alone can do all coding work. You can type every request. Dictation and ChatGPT Voice are optional and [experimental](../README.md#voice-and-local-drafts).

## Steps

1. Choose **Set up** and pick the top folder of a repository.
2. Choose **Add repository** for each further one. A plan holds up to 32. **Remove** takes one out again. With a single repository, **Change** replaces it.
3. Choose **Use Claude Code** and enter the email of your Max login. Another login needs its own profile folder.
4. For Astra, choose **Check version** first and then **Choose profile**.
5. Choose **Review access**. Check the folders, the Git author, the programs and the accounts. Confirm each account and the use of your source separately, then choose **Save setup**.
6. Back in the draft, wait until the repository and model are ready. Ask for one small change, choose **Start** and read **Changes**.
7. By default Studio looks only for leftover merge markers. If your project’s Bun tests need no packages, network or other programs, **Test proposal…** can run them on this change before you create a branch. Skip it otherwise, because a test that fails for such a reason also holds the branch.
8. If the change is right, choose **Create branch…**. For any other project, switch to the new branch and run your own tests before you merge it. [What each test covers](../README.md#what-each-test-covers)

Adding or removing a repository keeps the accounts you entered and clears every confirmation.

## Repositories that work

Setup reads the last commit and the settings of each repository. It changes nothing there. If one repository cannot be used, setup names it, lists every limit it found and keeps the others. Fix it in Terminal and choose **Check again**.

| Limit | Why | Way around it |
|---|---|---|
| Sparse checkout, separate work folder, separate worktree settings, local filter settings | Studio needs every committed file in an ordinary checkout | `git clone --no-local` into a new folder beside it, then choose that folder |
| Partial clone | Some content is missing, and Studio never downloads it | A full clone from your remote, without `--filter` |
| Linked worktree | Studio registers its own worktrees in the main checkout | Choose the main checkout. `git worktree list` names it first |
| Submodules | Studio never enters one | Clone the project of the submodule on its own and choose that clone |
| Committed symbolic links | Studio never follows or changes a link | Replace them with ordinary files in a commit of your own, if your project allows it |
| Git LFS and other content filters | The stored content differs from the files you review | None yet |
| No commit | There is nothing to start from | Make the first commit |

Setup shows the command for your paths and can copy it. Only you run it. A suggested clone writes a new folder and leaves the old one alone. It holds committed work only. Local settings such as your Git email are not copied, so check the Git author that setup shows for it.

**Folders.** Setup shares only `src`, `lib`, `app`, `apps`, `packages`, `crates`, `test`, `tests` and `docs` at the top of a repository, and only if the last commit has files there. It never shares a whole repository by itself. Uncommitted and ignored files stay out.

**One Git author.** Studio signs the commits of all repositories with one name and email. Setup refuses a repository whose own Git settings name another author, so a private address never ends up in work commits.

**Equal names.** If two repositories have the same folder name, the later one also shows the folder around it, such as `app (work)`.

## Files that models can use

A repository that connects can still hold files that Studio leaves out. Inside the shared folders, a model reads and changes only some types of file. The list is fixed, and no setting extends it.

| Models can use | Models never get |
|---|---|
| Common source files, such as TypeScript, JavaScript, Python, Rust, Go, Swift, Java, Kotlin, C, C++, C#, Ruby, PHP and SQL | JSON, YAML, TOML and lock files, such as `package.json` |
| HTML, CSS, Markdown and plain text | Shell scripts, `Dockerfile` and project files of an IDE |
| | Build and config code, such as `vite.config.ts`, `build.rs` and `setup.py` |
| | Hidden files, images, other binary files and names that look like credentials |

- If a task needs one of the files on the right, change it yourself. Check that before you start, because the model cannot tell what such a file says.
- A file can have up to 256 KiB. One request has room for 512 files and 1 MiB. If the shared folders hold more, nothing is sent, and the request needs [source references](../host/CONTEXT.md).

[`host/src/changes.ts`](../host/src/changes.ts) holds the exact rules.

## The Codex version check

The host accepts exactly Codex CLI 0.169.1. **Check version** asks the same question before you choose a profile, and saving asks it once more.

- Setup looks in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`, in this order. `PATH` does not count.
- It starts only a native program that belongs to you or the system, that nobody else can change and that is outside every chosen repository. An npm install starts through a script, so it is refused.
- The program gets `--version` as its only argument, an empty temporary folder as its home and profile, and no variable of the app, so it finds no login. Printing a version needs no network. Setup relies on the program for that and does not put it in a sandbox.
- After 30 seconds or 4 KiB of output, setup stops the program and everything it started.
- Without Astra, Codex is never started.

For another release, get the native 0.169.1 program from the official `openai/codex` releases, save it as `~/.local/bin/codex` and choose **Check again**.

Astra also needs a profile that only Studio uses. After the version is confirmed, setup shows a command that makes `~/codex-studio` and signs in there. The profile must not hold `config.toml`, `managed_config.toml`, `.env`, `hooks.json`, `AGENTS.md` or `AGENTS.override.md`.

## What setup cannot know

Setup opens no account file. The host checks each login, plan, model and effort after you save and before any prompt. You confirm the rest yourself, such as extra usage being off. If an account is not ready, the model shows the reason and your draft stays.

## Change it later

Setup runs once and never replaces settings. To add a repository, share another folder or change an account, edit `settings.json` in the Studio folder. Each repository is one entry.

```json
{ "id": "storefront", "name": "Storefront", "path": "/Users/ada/storefront", "folders": ["apps/", "packages/"] }
```

Then restart the host as described in [Run the native app](../README.md#run-the-native-app). Every folder in an entry can be read by every model in the file. `"./"` shares all source files of a repository.

## For contributors

`crates/app/src/setup.rs` holds the rules and `welcome.rs` the page. Run both suites from `studio`. The setup tests use real Git in temporary folders and need Bun and the host dependencies. They start no real client.

```sh
cargo test --locked -p studio-app --lib setup
cargo test --locked -p studio-app --bin smithers-studio
STUDIO_WELCOME_FRAMES=/tmp/frames cargo test --locked -p studio-app --test welcome-frames
```

To try the page without touching your own settings, start the app with an empty private folder.

```sh
cargo run --locked -p studio-app -- --home /tmp/studio-first-run
```

### Check a login before anyone confirms it

`host/acceptance/check-login.ts` runs the same account checks as the host, on a client that is already signed in. It needs no setup and no confirmation. Run it from `studio/host` and give every path in full.

```sh
printf 'Login: ' && read -r login
bun --no-install --no-env-file acceptance/check-login.ts claude-max \
  --program "$HOME/.local/bin/claude" --login "$login" \
  --model claude-opus-5-6 --effort xhigh --profile "$HOME/claude-work"
```

```sh
bun --no-install --no-env-file acceptance/check-login.ts codex-chatgpt \
  --program "$HOME/.local/bin/codex" --profile "$HOME/codex-studio" \
  --model gpt-6.3-astra --effort xhigh
```

Leave out `--profile` for the default login of Claude Code. `read` keeps the address out of the shell history, but the process list shows it while the check runs. Codex cannot say who is signed in, so its check takes no `--login`. It can wait more than five minutes for Codex to refresh its model catalog. Ctrl-C stops either check.

It prints one line with a fixed code, the client, the model and the effort. It never prints an address, a path, a profile or the output of a client.

```json
{"code":"login_plan_model_effort_verified","client":"claude-max","model":"claude-opus-5-6","effort":"xhigh"}
```

| Exit | Code | Meaning |
|---|---|---|
| 0 | `login_plan_model_effort_verified` | Claude Code is signed in as that address with a Max plan. The model is the newest Opus and offers the effort |
| 0 | `login_model_effort_verified` | Codex is signed in with ChatGPT. The model is the newest of its family and offers the effort. Codex does not report the plan |
| 1 | `login_unverified`, `account_unavailable` | The client is signed out or did not prove its login |
| 1 | `login_mismatch` | Another address is signed in |
| 1 | `payer_mismatch` | The login is not a Max plan, or an API key is in use |
| 1 | `model_not_newest`, `model_superseded`, `model_missing`, `version_ambiguous` | The model is not clearly the newest one |
| 1 | `effort_unsupported` | The model does not offer the effort |
| 1 | `catalog_unverified`, `catalog_invalid`, `catalog_mismatch`, `catalog_stale`, `clock_skew` | The client gave no current model catalog |
| 1 | `client_unsupported` | Codex is not exactly 0.169.1 |
| 1 | `client_unavailable`, `unsafe_program`, `client_unsafe` | The program is missing, or others can change it. For Codex, a link counts as unsafe |
| 1 | `unsafe_profile`, `profile_unsafe` | The profile is missing, others can change it, or a Codex profile holds local settings |
| 1 | `invalid_config`, `config_invalid` | A value has the wrong form. The model and the effort are then `null` |
| 1 | Any other code | The check was cancelled, took too long or failed on this computer |
| 2 | None | The command is wrong, and nothing was started |

**What it cannot do.** It has no way to send a prompt. It does not sign in, sign out, update a client or open a credential file, and it neither reads nor changes `settings.json`. It is not part of the app, and Studio gives no browser, agent or model a way to start it. The clients use their own login and may contact their service for it. Codex also refreshes `models_cache.json` in its profile, and the check reads that file.

**What it does not prove.** A good result confirms nothing for the host. Only the owner of the account can say that the plan covers this use, that extra usage is off and that no managed policy or other local setting applies. Setup still asks for each confirmation, and the host checks the login again before every prompt. Whether the service answers with that model and effort shows only after a prompt.
