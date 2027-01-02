# Check one proposal in Smithers Cloud

**Experimental.** The local flow and the Cloud protocol have tests. An authenticated hosted run still needs verification.

Use this command from a source checkout for a small set of Bun tests that need no installed packages. It reads the **sealed revision** of a Studio task, so you can test a change before you create a branch. It leaves your checkout and the task's review unchanged.

Only the selected files go to the sandbox. The agents, their logins and the Studio journal stay on this machine. ChatGPT cannot run this command. You can [share the saved exit code](#share-a-result-with-chatgpt) for one revision.

## Preview on this machine

From `studio/host`, use Bun 1.4.1 with the [host dependencies](package.json) installed and SQLite 3.51.3 or later. Get the task id and revision from the latest builder entry for this task in the [host log](MONITORING.md). Use the folder that you gave Studio with `--home`, or the default below. On Linux the default is `$HOME/.local/share/smithers-studio`.

Choose an existing **dedicated scratch sandbox** at [smithers.sh/app](https://smithers.sh/app). The command does not open, buy or stop a machine. Review your remaining allowance. Running the tests uses compute. The service can reuse an empty sandbox. Remove anything sensitive from it before using it, keep it private and use only code you trust. Code in the sandbox can access its network and other files.

Replace the example values in this Bash session.

```bash
studio_home="$HOME/Library/Application Support/Smithers Studio"
task="1f0c2a9b-5d3e-4c1a-9b7f-2e6d8a4c0b13"
revision=2
sandbox=sb-12345678
attempt=1
files=(src/slug.ts src/slug.test.ts)
runtime=(bun --no-env-file --no-install)

check_proposal() {
  "${runtime[@]}" src/cloud-check.ts \
    "$studio_home" "$task" "$revision" "$sandbox" "$attempt" "${files[@]}" "$@"
}

check_proposal
```

If the command reports `sqlite_unsupported` on macOS 26, use the runtime and SQLite loader in a trusted [Studio bundle that includes SQLite](../mac/README.md). Adjust the app location if necessary.

```bash
app="$HOME/Applications/Smithers Studio.app/Contents"
runtime=("$app/Helpers/bun" --no-env-file --no-install --preload "$app/Resources/studio/host/src/sqlite.js")
check_proposal
```

A `preview` sends nothing. Check the sandbox, revision, tree, candidate, paths, byte counts and SHA-256 values in the manifest. Read the files in the proposed change. Studio rejects some unsafe names and contents, but a source file can still contain secrets.

Choose 1 to 32 exact source paths with at most 48 KiB in total. Use plain letters and numbers, dots, underscores, hyphens and slashes. Include the test files and every source file they need, including any files they open indirectly. If you add a file, preview again. At least one must be a JavaScript or TypeScript test such as `src/slug.test.ts`. Directories, patterns, links, dependency folders, manifests and lock files are out of scope.

## Confirm one upload

Use **MCP / CLI** in your signed-in workspace to get a pairing token for the owner of this sandbox. Keep it out of project files, chat and shell history. In the same Bash session, use the preview's 64-character `confirmation` in place of the example text. The subshell reads the token without displaying it and discards it on exit.

```bash
(
  IFS= read -r -s -p 'Smithers pairing token ' SMITHERS_TOKEN || exit 2
  printf '\n'
  export SMITHERS_TOKEN
  check_proposal --send 'REPLACE_WITH_CONFIRMATION'
)
```

Use a direct connection with normal TLS verification and HTTP debug output off. The command refuses a configured HTTP, HTTPS or all-protocol proxy.

Studio rebuilds the preview and checks your identity and the sandbox at `https://smithers.sh`. It requires a ready, owner-matched scratch sandbox with no repository, commits, viewers or other driver. These checks describe that moment only. Keep other users and programs out during the run.

The remote command copies the selected files into a temporary directory, sets a private home and runs `bun test --no-env-file --no-install` on the selected test paths with a 45-second limit. The script discards project output and attempts to remove the directory on exit. A disconnect can leave work running or files behind.

## Read the result

| Status | Meaning |
|---|---|
| `exited` | `code` is the command's exit code. Even zero gives no test count or guarantee that all tests ran. |
| `refused`, `invalid`, `mismatch`, `signed_out`, `not_ready`, `sqlite_unsupported` | This call sent nothing. Correct the input or environment and preview again. |
| `unavailable` | The command could not be submitted. Check the account, sandbox and connection. Once fixed, increase `attempt` and confirm a fresh preview. |
| `moved` | The proposal changed. Inspect the sandbox for earlier work before you consider a new attempt on the current revision. |
| `unknown` | The command may still be running. Check the sandbox before considering another attempt. |

The CLI exits with 0 for a preview or a known zero exit, 1 for a known nonzero command exit and 2 otherwise. A result has no effect on branch approval, [project checks](CHECKS.md) or [Test proposal](../protocol/PROPOSAL-TESTS.md).

## Recover a lost reply

Use the confirmation from your original preview, even after a follow-up or sign-out. This reads only the local record. It never sends a command. A result with `historical: true` describes the earlier submission and says nothing about the current task. A missing, damaged or unfinished record gives `unknown`.

```bash
"${runtime[@]}" src/cloud-check.ts "$studio_home" --status 'REPLACE_WITH_CONFIRMATION'
```

A separate Smithers flow in `cloud-checks` under the Studio home records each confirmed request. Keep that folder intact. With the same current proposal, confirmation and ledger, repeating the command reads a saved report when available (`source: saved_report`). An unresolved submission stays unresolved. For an intentional new run, increase `attempt`, preview and confirm again. Changing files, sandbox or revision also changes the confirmation.

## Share a result with ChatGPT

The only result you can share is the exit code of one completed command for the exact revision in front of you. A zero exit gives no test count. This changes neither required checks nor branch approval.

1. Open the same task in the native app. In **ChatGPT Voice**, [allow access to this task](CHATGPT.md#limit-access-to-one-task). The option is unavailable when the conversation has access to the whole repository.
2. Copy the single JSON line with `"status":"exited"` from the send or recovery command. Never copy the pairing token into Studio or ChatGPT.
3. Choose **Paste Cloud result**. Studio checks the local record against the current revision and displays the saved exit code. Pasting sends nothing to ChatGPT. A missing, stale or unreadable record cannot be shared.
4. Confirm the receipt and revision, then choose **Share exit code**. Ask ChatGPT to check Studio status again. A connected client can read the result without opening another conversation.

Any client with this focused access can see the code. Sharing another result replaces the previous one. Closing the sheet or pasting another receipt leaves the last shared code available. A different proposal or revision clears sharing. **Disconnect** ends access for every connected client. It cannot recall an answer already received.

Only a fresh `task__status` for the current change can contain `manualCloud`. It gives the revision, the exit code and `historical: true`. The field is absent during a wait and when Studio cannot confirm the saved record. Absence says nothing about whether a job ran. No pairing token, sandbox, confirmation, ticket, path, output or file contents are added to the conversation.

### Use the terminal

Use the same runtime and private home as above. Take `expiresAt` from the focused grant you reviewed and `confirmation` from the Cloud result. The first command returns a local preview with `code` and `ticket`. Read it before you choose whether to run the second command. Keep the ticket local.

```bash
"${runtime[@]}" src/main.ts voice-preview-cloud "$task" "$revision" "$confirmation" "$expiresAt" --home "$studio_home"
```

To share the code, use the same values and the ticket from that preview.

```bash
"${runtime[@]}" src/main.ts voice-share-cloud "$task" "$revision" "$confirmation" "$expiresAt" "$ticket" --home "$studio_home"
```

If the grant, proposal or saved result changes, review the new state in Studio. An earlier preview cannot authorize sharing into new access. Neither command uploads files, repeats a test, opens access or extends it.
