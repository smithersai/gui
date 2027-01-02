# Run your tests on every change

Studio looks for leftover merge markers on your own machine. That is the only check it runs by default, and it sends nothing.

You can add your own command, such as your tests. Studio never runs it on your machine. It uses a `cfbox` that you already installed to send the files you list to Cloudflare, and the command runs in a box there. Studio does not install `cfbox`, sign it in or turn this on for you.

**Test proposal** in the Mac app is separate. It runs your Bun tests on this Mac, in a sandbox, after you confirm it. It never replaces a check from this page. See [PROPOSAL-TESTS.md](../protocol/PROPOSAL-TESTS.md).

For one run in an existing Smithers Cloud scratch sandbox, [preview the selected files and confirm the upload](CLOUD-CHECK.md). That command leaves the checks on this page unchanged.

## Turn it on

Add up to six entries to `checks` of one repository in your private `settings.json`.

```json
{
  "id": "tests",
  "runner": "/opt/homebrew/bin/cfbox",
  "run": ["bun", "--no-install", "test"],
  "files": ["src/slug.ts", "tests/slug.test.ts"],
  "minutes": 5,
  "confirmed": "send-listed-files-to-cloudflare"
}
```

| Field | Rule |
|---|---|
| `runner` | The absolute path of a program named `cfbox`, outside your projects. You or the system must own it, and nobody else may be able to change it |
| `run` | 1 to 32 words. The program must exist in the `node` image of `cfbox`. Spaces, quotes, variables, patterns and other shell syntax are refused |
| `files` | 1 to 512 exact paths of source files. Folders and patterns are refused |
| `inputs` | Optional. Up to 32 build files, each with its SHA-256. See [Send a build file](#send-a-build-file) |
| `minutes` | A whole number from 1 to 30, or 5 when you leave it out. The limit covers the upload, the wait for a box and the command |
| `confirmed` | Exactly this text. It says that you agree to send these files to Cloudflare |

Your approval covers these exact values. After any change to them, Studio treats the check as a new one. [`src/checks.ts`](src/checks.ts) holds the rules.

## Send a build file

Many tests need a file that is not source. In this example the tests import `@/slug`, and only `tsconfig.json` says that `@/` means `src/`. Without that file Bun cannot find the module.

First read the file. Then take the SHA-256 of what is committed, not of your working copy.

```sh
git cat-file blob HEAD:tsconfig.json | shasum -a 256
```

Add the file and its digest to `inputs` of the check. Replace each digest here with your own.

```json
{
  "id": "tests",
  "runner": "/opt/homebrew/bin/cfbox",
  "run": ["bun", "--no-install", "test"],
  "files": ["src/slug.ts", "tests/slug.test.ts"],
  "inputs": [
    { "path": "package.json", "sha256": "<64 lowercase hex digits>" },
    { "path": "tsconfig.json", "sha256": "<64 lowercase hex digits>" }
  ],
  "minutes": 5,
  "confirmed": "send-listed-files-to-cloudflare"
}
```

- Only files with exactly these names can be listed: `package.json`, `tsconfig.json`, `bun.lock`, `package-lock.json`, `Cargo.toml`, `Cargo.lock`, `go.mod` and `go.sum`. They can be in the root or in an ordinary folder that is not hidden.
- When the committed file changes by even one byte, the check stops before the upload with `check_input_missing`. Read the new version, update the digest and restart Studio.
- `inputs` and `files` share the limits of 512 files and 8 MiB.
- This permits only the upload. A model still cannot read or change these files.

Studio does not install dependencies, and a lock file does not bring them. A test that imports a package still fails. With `inputs`, the command must also be one that does not install packages or start a script from `package.json`:

| Tool | How `run` has to start |
|---|---|
| Bun | `bun --no-install`, then `test`, `build` or a path |
| Cargo | `cargo --offline` |
| Go | `go test -mod=vendor`, or another Go command in place of `test` |
| Node | `node`, without `--run` |

Package managers such as `npm`, and programs that start others such as `env` and `sh`, are refused. This prevents an accidental install. It does not close the network of the box, and your code can still use it.

## What leaves your machine

Each run uploads the listed files again, as they are in the sealed change. Uncommitted edits in your own checkout are not part of it. The words in `run` are sent too, so never put a password or a key there.

Studio does not send any other file, the Git history or your environment variables. It stops before the upload when a listed file

- is missing from the change
- is a link, or lies behind one
- contains a private key header
- brings the upload above 8 MiB

A build file under `inputs` also stops it when the file does not match its digest, is not plain UTF-8 text, or holds something that looks like a token, a password or a link with a sign-in.

Hidden files, other config and names that look like credentials cannot be listed. These rules do not find every secret, and a file that gets through is not proven safe to send. Read each file before you list it.

`cfbox` runs as you and uses its own sign-in from your home folder. Studio does not read that sign-in and does not put it in the box. It starts `cfbox` with only `HOME`, a fixed `PATH` and a private `TMPDIR`, and it requests no shared cache.

Studio deletes its temporary copies after each run. It cannot delete what Cloudflare or `cfbox` keeps, and it does not know how long they keep it. `cfbox` may also send details of its own, such as the name of the temporary folder.

## What it costs

The account that `cfbox` is signed in to pays. Studio does not know the price, the balance or your plan's limits, and it shows no estimate.

- Every change, revision and recheck starts a new job for each check you listed.
- Each job asks for 1 CPU.
- `minutes` limits how long Studio waits. It is not a spending limit. If a stop fails, the job can go on and cost money.
- `cfbox` may try a lost job again by itself.

## How a check ends

| What happened | Result |
|---|---|
| Exit code 0 | Passed, or consistent when the change also edits tests, scripts, config or a file that the command names |
| Any other exit code, except the two below | Failed |
| Time ran out and `cfbox` reported the stop | Failed |
| You stopped it before the upload, or `cfbox` reported the stop | `cancelled` |
| `cfbox` could not start or set up the job, exit code 125 | `check_unavailable` |
| A listed file is missing, differs from its digest or cannot be sent | `check_input_missing` |
| The connection was lost, exit code 255 | `check_unknown` |
| A stop was not confirmed | `check_unknown` |

Only the first row can pass. If your own command exits with 125 or 255, Studio cannot tell it from a problem in `cfbox`.

After a lost connection, a stop or a time limit, Studio ends the local client and asks once for `cfbox stop <job>`. `check_unknown` means that the job may still run, so look for it in `cfbox`. Studio does not try again by itself. If Studio is closed or crashes during a check, it ends the local client when it can, but it does not stop the job.

## The proof log

The log names the job, the command, the files and bytes sent, each build file with its SHA-256, and how the job ended. Then it shows the end of the output, at most 400 lines of standard output and 400 of standard error. Long lines are cut.

Local paths are replaced. A line that looks like it holds an address, an account, a key or a signed link becomes `[line withheld]`. Patterns cannot catch everything, so read a log before you share it.

## What a pass does not prove

- The command sees only the listed files. A change to any other file is not tested.
- The box is not your machine. It has another system and other versions, and your dependencies are missing.
- `run` can execute code that a model wrote. It runs in the box with whatever network access `cfbox` gives it.

## Test the runner

The normal tests use a stand-in for `cfbox` and no network. They cannot show how the real client behaves.

```sh
cd studio/host
bun --no-install test ./test/checks.test.ts ./test/check-inputs.test.ts
```

The next command also sends small made-up projects through the real client. It starts four paid jobs. One passes, one fails, one is stopped, and one runs the example with `tsconfig.json` above.

```sh
STUDIO_TEST_CFBOX=/opt/homebrew/bin/cfbox bun --no-install test ./test/checks.test.ts ./test/check-inputs.test.ts
```
