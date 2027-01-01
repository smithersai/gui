# Test proposal in the native app, version 1

A person at this Mac can run a project's Bun tests on one exact sealed change before they create a branch from it. The Mac app asks each time, does one full run and keeps the result for that change alone. If Bun cannot load a test file and gives no reason, that file [may run once more by itself](PROPOSAL-TESTS.md#a-file-that-bun-says-nothing-about) before the result.

The result is extra local evidence. It approves nothing and replaces no required check. The host program that runs the tests has [its own page](PROPOSAL-TESTS.md).

| Part | File |
|---|---|
| Identity, words, hold rule and page | [`crates/ui/src/proposal.rs`](../crates/ui/src/proposal.rs) |
| Confirmation | [`crates/ui/src/review.rs`](../crates/ui/src/review.rs) |
| Runner and records | [`crates/app/src/proposal.rs`](../crates/app/src/proposal.rs) |
| Connection to the host's current row | [`crates/app/src/live.rs`](../crates/app/src/live.rs) |
| The same hold for every client of the host | [`host/src/proposal-hold.ts`](../host/src/proposal-hold.ts) |

## What a person sees

A line stands above the branch controls and in **Evidence**. It has a label, a short summary and one action. In **Evidence**, a change that an ended test holds also has [**Copy patch…**](#copy-the-patch-of-a-held-change).

| Label | Meaning | Can a branch be created? |
|---|---|---|
| Proposal tests not run | No test of this change is known | Yes |
| Testing this proposal | A test runs now | No |
| Stopping the proposal test | A person stopped it and it has not ended yet | No |
| Proposal tests passed | The host program reported a pass | Yes |
| Proposal tests failed | At least one test failed, whatever the cause, or a file did not load for a reason that [nothing excuses](PROPOSAL-TESTS.md#a-failure-beside-something-that-is-missing). This includes a failure that Bun showed before the run [ended early](PROPOSAL-TESTS.md#a-run-that-ended-early), for example at a time, memory or disk limit | No |
| Proposal tests gave no result | It could not run, ended early without showing a failure, or gave no valid answer | Yes, unless an earlier result is unresolved |
| Proposal tests stopped | A person stopped it, even if a test had already failed in that run | Yes, unless an earlier result is unresolved |
| Proposal test interrupted | Studio ended first | No |
| Proposal test result unreadable | A record exists that Studio cannot trust | No |

"Yes" means only that this line does not stop it. Every other rule for a branch stays.

A test that fails while it runs is a failure, also when a missing package or the sandbox caused it. The summary then names that possibility, and the hold stays. Files that did not load give no result only if no test failed and each of them lacked a package or met the sandbox.

Studio starts no test at all when the tests [clearly need a package](PROPOSAL-TESTS.md#packages-that-the-tests-clearly-need) that `package.json` lists. The line then says **Proposal tests gave no result**, with the reason. This holds nothing by itself and clears no earlier failure.

When the host checked nothing but merge markers, the branch controls say **Host checked merge markers only**. The line above them says separately whether proposal tests ran. A client without this feature says **Host ran no tests**. That is about the host alone, so it is also true after a test on this Mac. A passed marker check never counts as a test.

Spoken status says the same about the host. In the Mac app it adds one fixed sentence about the test, such as "Proposal tests failed on this Mac. Branch creation is on hold." It never says the summary or its counts.

### What the branch confirmation says

The last step before a branch names the proposal test too. In the Mac app this stands above the button, and a screen reader hears the title and what the approval lacks at the button itself.

| What is known about exactly this change | The confirmation says |
|---|---|
| A pass | **Proposal tests passed**, with its summary |
| No record | **Proposal tests not run**. Studio has no record of a proposal test of this exact change |
| A run without a result | **Proposal tests gave no result**, with its summary. When Studio skipped the run for a missing package, the summary says that nothing was run |
| A test that a person stopped | **Proposal tests stopped** |

Every row but the first also says "This approval does not rest on a passing proposal test." A run that ended early without showing a failure, or gave no valid answer, may have started project code, so the confirmation never says that no test ran. A result that holds the branch closes an open confirmation in the Mac app, and none can open until the hold ends.

A paired browser has no record to read. Its confirmation says "This window does not know whether proposal tests ran on this change or passed." beside the button. It adds that the host creates no branch while a result holds the change, and that a created branch does not mean that tests passed. An app that joined a host says the same when it has no record.

These words add no step and hold nothing. Proposal tests stay optional.

## From the button to the result

1. **Test proposal…** opens a confirmation. It starts nothing.
2. The confirmation shows the repository, task, revision, base, change digest, tree, the command `bun --no-install test` and the limits of the sandbox. It also says that Studio first looks for packages that the tests clearly need and may skip the run, and when a test file may run once more. The button itself cannot know this earlier, because the page has only the diff and not the whole project.
3. The person presses **Test proposal** once. The press must be new, at least 400 milliseconds after the sheet opened, and in the active window. Leaving the window closes the sheet.
4. At the press, Studio compares the whole task with the host's current row again. Any difference starts nothing.
5. The test runs away from the page. **Stop test** ends it.

The action is off, with the reason beside it or in its tooltip, when:

- the app is not connected as the person at this Mac
- the change is not in review, or its diff is not loaded
- another proposal is being tested, or a request waits for the host
- the repository has a name that Studio refuses to run

Studio also refuses when the loaded diff names excluded software. The host program then reads every file of the copy and decides for itself.

Only this press starts a test. No browser page, model, agent, plugin, layout or voice command can, and there is no setting that skips the confirmation.

## What a result belongs to

Six values name one change. A result with any other value is neither shown nor used.

| Value | Source in the task row |
|---|---|
| `repo` | `plan.repo` |
| `task` | `id` |
| `revision` | `revision` |
| `base` | `plan.base` |
| `candidate` | `candidate.digest` |
| `tree` | `candidate.tree` |

A follow-up has another revision and another change, so it starts with **Proposal tests not run**. Results of tests in the person's own checkout never appear here.

## When a branch has to wait

The rule is the same for the Mac app, a paired browser, an agent and voice.

- A failed or unreadable result is **unresolved** until the same change passes. A later run that was stopped or gave no result does not clear it.
- An interrupted test holds the branch until the next run ends. If that run gives no result and nothing failed before, the branch is free again. Otherwise a project that cannot be tested would be held for good.
- A correction makes a new change, which has no hold.

### Who checks it

In the Mac app, the page turns off the branch controls and closes an open branch decision. The port between the page and the host refuses `propose` and `press` as well, so the rule does not depend on what was drawn.

The host decides for everyone. It reads the record from the disk and compares the six values with the task in its own journal. No client can send, name or clear a record.

1. When a branch is proposed.
2. When a person approves it.
3. Once more, right before Git creates the branch.

A held request changes nothing. The same request counts once the hold is gone. An approval that was accepted before keeps its answer, also when it is repeated after a later failure.

| Code | When |
|---|---|
| `proposal_testing` | A test runs, or Studio ended before it did. The record is the same for both |
| `proposal_unresolved` | A test failed, and this change has not passed since |
| `proposal_unreadable` | There is something in the place of the record that is not exactly a record of this change |

Each code has one fixed cause and one next step in [`problems.json`](problems.json). Neither repeats the summary.

### A test and an approval at the same moment

Each side writes first and then looks.

- The app saves `started` before the helper exists. The helper then reads the journal and runs nothing while an approval of this change is unfinished.
- The host saves the approval in its journal. It then reads the record right before Git creates the branch, and ends the approval without a branch when a test holds it.

At least one of them sees the other, so a branch and a new test of the same change never both go ahead. Both may step back. The task is then in review again, and the person tests or approves once more.

### What to do on hold

In the Mac app, choose **Test proposal again…**, or ask for a fix. If the same test keeps failing, you can also copy the patch.

In a paired browser, the page says **No branch was created** and why. If a decision is open there, choose **Deny request** before you ask for the fix. To test the same change again, use the Mac app. No browser can start a test.

### Copy the patch of a held change

A test can fail for a reason that the change did not cause, and then the same change may never pass. The hold stays. The person can still take the work with them, to look into the failure or to continue it elsewhere.

**Copy patch…** is in **Evidence** of the Mac app while a failed, unreadable or unresolved result holds a change in review. It is not there while a test runs, or after an interrupted test with nothing unresolved. The next run ends that hold.

1. **Copy patch…** opens a confirmation. It copies nothing.
2. The confirmation shows the result and the hold, the repository, task, revision, base, change digest, tree, the digest of the patch and its size. It names no file and shows no line of the patch.
3. The person presses **Copy patch** once. The press follows the same rules as a test: new, at least 400 milliseconds after the sheet opened, and in the active window.
4. At the press, Studio compares the whole task and the result again. Any difference copies nothing.
5. Studio also hashes the loaded text again. Only text that matches `candidate.diff` is copied, so a missing, damaged or shortened patch never is. Studio then forgets that text, and **Load change** in the conversation loads it again.
6. The sheet says what was copied. Where the task takes a follow-up, **Write a follow-up** opens the draft as the person left it and sends nothing.

| A copy does | A copy does not |
|---|---|
| Put the exact text of the sealed diff on the clipboard | Create a branch, approve anything or send a command to the host |
| | Change the record of the test or end the hold, in any client |
| | Write a file, or happen without the press |

- **The clipboard is not private.** Other apps can read it, and macOS can share it with the person's other devices. The confirmation says so. Studio does not clear it later.
- **Studio does not say that Git can apply it.** The text is the output of `git diff-tree --patch` from the base to the sealed tree, and Studio never tries to apply it. Changes to binary files and symbolic links are refused before a change is sealed, so the patch leaves none out.
- Work that the person continues elsewhere is theirs. Studio does not know about it.

## Records

```text
<Studio app folder>/proposals/<sha256 of the identity as JSON>.json
```

```json
{"version":1,"identity":{"repo":"orchard","task":"task-1","revision":1,"base":"<commit>","candidate":"<candidate digest>","tree":"<sealed tree>"},"command":"bun --no-install test","outcome":"failed","summary":"2 passed, 1 failed. Bun tested an isolated copy of this exact proposal.","unresolved":false}
```

- The folder has mode 0700 and each file 0600. A file is replaced whole.
- `outcome` is `started`, `passed`, `failed`, `unavailable` or `stopped`.
- `started` is saved before the process exists. If it cannot be saved, nothing runs.
- A record that still says `started` after a restart is an interrupted test.
- Only a missing file means that nothing is known. A link, a damaged file, an unknown field, another identity or another command is unreadable.
- A record holds fixed words and counts. Studio never keeps the output of a test.
- The host only reads records. It accepts exactly the bytes that the app writes, so the order of the fields is part of the format.

[`proposal-records-v1.json`](proposal-records-v1.json) holds the text that names a file and cases that both readers must judge alike. `crates/app/src/proposal_tests.rs` and `host/test/proposal-hold.test.ts` both read it. Change the format in this order: this page, the cases, then both readers.

If a result cannot be saved, the page says so and the record still says `started`. A pass then does not count, and the branch stays on hold in every client until a later result can be saved. A failure is shown as a failure.

## The process

The app runs the command in [PROPOSAL-TESTS.md](PROPOSAL-TESTS.md#the-command), one at a time. Nothing of the project, task or change is part of the command line.

- Both programs are absolute paths that came with the app.
- The working folder is the private Studio folder.
- Only `PATH`, `HOME`, `TMPDIR` and `LANG` reach it.
- The app reads at most one answer of 4096 bytes and drops all error output.
- It accepts an answer only with exit code 0, exactly the expected fields and the same six values. Anything else is **gave no result**. It is never a pass.
- A failure whose summary has hidden characters stays a failure, with fixed words.
- The host program stops a run after 90 seconds. The app waits 120.
- To stop, the app signals the process group, waits up to five seconds for it to clean up, then kills it. Quitting does the same and leaves the record at `started`.

## Limits

- **The paired browser has no such line.** Its branch controls stay on, and it learns of a hold only from the answer of the host. Its confirmation [says that it does not know](#what-the-branch-confirmation-says), also after a run that was skipped or gave no result. No row tells it more.
- **Records are private files, not proof.** Another program that runs as the same person can change or delete them. A deleted record means that nothing is known, and that frees the branch.
- **A good change can stay on hold.** A test that already fails at the base can hold every change that starts there, and so can one that needs a package, a server or another program while it runs. The look for packages before the run prevents this only for a [clear need](PROPOSAL-TESTS.md#packages-that-the-tests-clearly-need). Only a pass ends such a hold, and there is no override. A follow-up can fix the test, new work can start from a fixed base, or the person copies the patch.
- **The paired browser cannot copy the patch this way.** It has no such action.
- **A branch that exists stays.** A test that fails later does not remove it.
- **A joined host.** An app without its own host program cannot start a test. It still shows and obeys a record that it already has.
- Packages, other test runners and other systems are not supported. [See the full list](PROPOSAL-TESTS.md#what-does-not-work-yet).

## Tests

From `studio/`:

```sh
cargo test --locked -p studio-ui proposal
cargo test --locked -p studio-app proposal
cd host
bun test ./test/proposal-hold.test.ts ./test/catalog.test.ts ./test/enact.test.ts ../web/test/proposal-hold-browser.test.ts ../web/test/branch-start-browser.test.ts
```

- The first line tests the real page with a port that records what it was asked. It covers the copy of a patch with the clipboard of the test platform, never the one of this Mac.
- The second tests the runner, the records and the port with small shell programs in place of Bun. On a Mac it also runs one whole path in `crates/app/tests/page.rs`: the real app, helper, sandbox, records, host and Git, with a paired browser as a process of its own. Only the model is scripted.
- The last line tests the hold in the host and in a real Chrome. On a Mac those tests also run the real helper. The browser tests read the confirmation before a test, after a failure, after a skipped run and after a pass, and compare its words with the Mac app.

The [host tests](PROPOSAL-TESTS.md#try-every-path) cover the sandbox and every kind of result.

To try the whole path by hand, start Studio with a repository that has Bun tests and needs no packages. Pair a browser with the same host for the steps that name one.

1. Ask for a change that breaks a test. The line says **Proposal tests not run**.
2. Choose **Test proposal…**, compare the values and cancel. Nothing ran.
3. Open it again and confirm. The result is a failure with its counts, and the branch controls are off.
4. In the browser, choose **Create branch…** for the same change. The page names the failed or unresolved test, and `git branch` shows no new branch.
5. Quit and open Studio. The failure and the hold are still there, in both places.
6. Ask for the fix in the same task. The new change says **Proposal tests not run**. Test it, and create the branch in the browser after it passes.
7. Open the branch decision of another change in the browser and leave it open. Let a test of that change fail on the Mac, then approve in the browser. The page says **No branch was created**. Choose **Deny request** and ask for the fix.
8. Test a change with a slow test and quit while it runs. After the restart the test is interrupted and the branch is on hold in both places.
9. Repeat with **Stop test**. The branch is free, because a run that you stop holds nothing by itself.
10. Let a test fail again and open **Evidence**. Copy a word in another app, choose **Copy patch…** and cancel. The word is still on the clipboard.
11. Open it again, compare the values, wait a moment and press **Copy patch**. Paste it into an empty file and compare it with **Changes**. The line still says that the branch is on hold, `git branch` shows no new branch, and the browser is still refused.
12. In a repository whose `package.json` lists a package, ask for a test that imports it and calls it. Before you test the change, choose **Create branch…** and **Review decision…** in the Mac app. The confirmation says **Proposal tests not run**. Cancel, decline the decision and test the change. Open the confirmation again. It says **Proposal tests gave no result**, that nothing was run and that the approval does not rest on a passing proposal test.
13. Open the same decision in the browser. It says beside the button that it does not know whether proposal tests ran or passed.
