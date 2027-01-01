# Proposal tests, version 1

**Test proposal** runs a project's Bun tests on one exact sealed proposal, on this Mac. The person's checkout is not used and not changed.

Each confirmation allows one full run. If Bun cannot load a test file and gives no reason, that file [may run once more by itself](#a-file-that-bun-says-nothing-about), in the same sandbox and within the same 90 seconds. This can turn a failure into no result, but never into a pass.

Before that run, Studio looks for [packages that the tests clearly need](#packages-that-the-tests-clearly-need). If it finds one, no test starts and there is no result.

The result is extra local evidence for the person at this Mac. It is not a check of the task, not an approval and not a replacement for required cloud tests. The task and its evidence never mention it. The app saves the result on this Mac, and the host reads that record only to [hold a branch](PROPOSAL-UI.md#when-a-branch-has-to-wait).

The engine is [`host/src/proposal-test.ts`](../host/src/proposal-test.ts). Its tests are in [`host/test/proposal-test.test.ts`](../host/test/proposal-test.test.ts). The look for packages is in [`host/src/proposal-packages.ts`](../host/src/proposal-packages.ts), with tests in [`host/test/proposal-packages.test.ts`](../host/test/proposal-packages.test.ts).

## The command

The native app starts one process for each confirmed run, with the private Studio folder as its working folder.

```text
bun --no-install --no-env-file <absolute main.ts or main.js> test-proposal --home <absolute Studio folder>
```

The app writes one line of JSON to standard input and closes it. The line has exactly these six fields and at most 4096 bytes. All of them come from the task that the app shows.

```json
{"repo":"orchard","task":"task-1","revision":1,"base":"<commit>","candidate":"<candidate digest>","tree":"<sealed tree>"}
```

The answer is one line of at most 4096 bytes. It repeats the six fields and adds a status and a summary.

```json
{"repo":"orchard","task":"task-1","revision":1,"base":"<commit>","candidate":"<candidate digest>","tree":"<sealed tree>","status":"passed","summary":"12 passed, 0 failed. Bun tested an isolated copy of this exact proposal."}
```

| Exit code | Meaning |
|---|---|
| 0 | There is an answer, also when the tests failed or could not run |
| 1 | The line was not a valid request. Standard output is empty |
| 2 | The command line itself was wrong. Standard output is empty |

A caller treats everything except a valid answer about the same six fields as no result. SIGTERM, SIGINT and SIGHUP stop the run, and the answer is then `unavailable`.

No browser page, model, agent, plugin or remote client can start this command through Studio. The project adds no word to it.

## What each status means

| Status | Meaning |
|---|---|
| `passed` | Bun finished every test file, at least one test passed and none failed. Skipped tests are counted in the summary |
| `failed` | At least one test failed, or Bun could not load a test file. This also counts when [the run ended early](#a-run-that-ended-early). [Two causes](#a-failure-beside-something-that-is-missing) can excuse a file that did not load, but only if Bun ended by itself |
| `unavailable` | There is no verdict. The summary says why and what to do |

These are `unavailable` and never a pass:

- The proposal has no test file, or every test was skipped.
- The tests [clearly need a package](#packages-that-the-tests-clearly-need) that the project lists. Nothing runs then.
- Project code ended Bun early, also with exit code 0, and Bun's output shows no failure.
- Bun was killed or crashed, and its output shows no failure.
- Bun ended with 0, but its record of the run is missing, cut short or does not agree with itself, and its output shows no failure.
- The run took too long or used too much memory or disk, and Bun's output shows no failure.
- A person stopped the run.
- The proposal changed before or during the run, or Studio's permissions changed since the host started.
- The host is creating the branch of this proposal, or cannot tell yet whether it did. Nothing runs then.
- No test failed, and missing packages or blocked operations are the only reasons why test files did not load. The summary then also has the counts of the tests that ran.
- The sandbox is missing or does not close.

The summary holds fixed words and counts. It never holds output, test names or file names of the project.

### Packages that the tests clearly need

Studio never installs packages, so a run that needs one cannot pass. A test that fails beside the missing package would still hold the branch. The helper therefore reads the sealed copy first and starts no test when a package is clearly needed. All of this has to be true:

- A `package.json` beside the importing file, or in a folder above it, lists the package in `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies`.
- A test file imports the package, or imports a file of the project that does, over any number of steps. Only `import` and `export … from` at the start of a file count.
- In TypeScript, the file also uses an imported name as a value, for example in a call. Bun drops an import that is only used for types.
- Nothing else could answer to the name. That is a module of Node or Bun, a `node_modules` folder in the copy, another `package.json` with that name, a path in a `tsconfig.json`, or code anywhere in the project that replaces modules, such as `mock.module()` or a plugin.

If one of these is not certain, the tests run as usual and [the rules below](#a-failure-beside-something-that-is-missing) decide. A project that lists packages is no problem by itself. Its tests run as long as they do not import one.

The helper only reads text that it has already taken from the copy. It runs no code of the project, starts no process, uses no network and does not look at the checkout. It does not use Bun's own parser, because that one can run macros. A project with more than 16 MB of code is not judged this way.

The answer is the same each time for the same proposal. It takes back no earlier failure. If this proposal failed before, for example in an older Studio, its branch [stays on hold](PROPOSAL-UI.md#when-a-branch-has-to-wait).

### A failure beside something that is missing

These rules are for tests that ran. A `failed` answer [holds the branch](PROPOSAL-UI.md#when-a-branch-has-to-wait). An `unavailable` one holds nothing by itself, so a failure must never end there only because a package was missing as well.

| What happened | Status |
|---|---|
| A test failed in Bun's own report, with or without a missing package or a blocked operation, in any order | `failed` |
| No test failed, and every file that did not load lacked a package or met the sandbox | `unavailable` |
| No test failed, and at least one file did not load for another reason, such as a syntax error | `failed` |
| No test failed, and Bun gave no reason for a file that [lacks the same package alone](#a-file-that-bun-says-nothing-about) | `unavailable` |
| No test failed, and Bun gave no reason for a file that does anything else alone | `failed` |
| No test failed in the report, and Bun's text about the files is cut off or does not match its own count | `failed` |
| Bun counted a failure, and its report is there but cannot be read | `failed` |
| Bun's output marks a failed test, and its report is missing or has none | `failed` |
| The run [ended early](#a-run-that-ended-early) after a file did not load, for whatever reason | `failed` |

Bun's JUnit report decides about tests. Nothing that Bun or the project prints takes back a failed test in it, and neither does the exit code. Only if there is no complete record does Bun's output count as well, and then only for a failure.

The report does not say why a test failed. A test that writes into the project, starts a program or imports a missing package **while it runs** is therefore `failed`, like a wrong result. The summary adds that isolation or a missing package may have caused it.

A file that did not load is not in the report. If Bun ended by itself, its error output decides about those files. The helper finds each problem under Bun's own heading, compares their number with Bun's total and accepts nothing else as an excuse. Text that the project prints elsewhere explains nothing.

### A run that ended early

Bun writes its totals and its report after the last test. If a test kills Bun, calls `process.exit()` or never ends, both are missing. Bun writes the result of each test as soon as that test ends, though.

```text
error: expect(received).toBe(expected)
(fail) first assertion [0.11ms]
```

The run is `failed` if Bun's error output has one of these signs. It does not matter whether a signal, project code or a limit of Studio ended the run, or whether something stands in the place of the report.

- Bun's mark `(fail)` of a failed test.
- The first line of a failed `expect` or `node:assert`. Bun may have been killed before it wrote the mark.
- A total with at least one failed test.
- Bun's heading for a file that it could not load. A missing package is no excuse here, because there is no total to compare with.

Without such a sign the run is `unavailable`, and the summary says how it ended. A crash alone is no failure.

- These signs can only hold a branch. They never make a pass, and they never take back a complete one. A project that prints them itself and then ends early holds its own branch.
- The helper keeps the last 1 MB of the output, and for a short time up to about twice as much. It looks for the signs before it drops the rest, so a long output hides none.
- No test runs again because of this.

The summary says that Bun's output shows a failure, or that Bun counted one, without its own record. It has no counts.

### A file that Bun says nothing about

Bun describes a missing package once. When two test files load one module that lacks it, Bun 1.4.1 counts two problems and describes only the first.

```text
src/a.test.ts:

# Unhandled error between tests
-------------------------------
error: Cannot find package 'left-orchard' from '<copy>/src/shared.ts'
-------------------------------


src/z.test.ts:

# Unhandled error between tests
-------------------------------
-------------------------------
```

A file whose own error prints nothing can look the same as `src/z.test.ts` here. The output cannot tell them apart, so the helper does not guess. It loads each such file once more, alone in a new process with the same sandbox, the same copy and an empty scratch folder. Nothing has been described there yet, so Bun has to say what is wrong.

- The file is excused only if every problem that it has alone is, word for word, one that Bun described in the whole run.
- Every silent file needs such an answer. One that is silent again, loads, fails a test or names something else keeps the proposal `failed`.
- This second look only happens when nothing else speaks for a failure. It can never make a pass, and the counts in the summary stay those of the whole run.
- It shares the 90 seconds of the run. If they end first, or a file uses too much memory or disk, the proposal stays `failed`. Only a person who stops the run gets `unavailable`.
- The helper knows the file by the line with its path that Bun prints before the problem. If that line is missing or stands there twice, the proposal stays `failed`.

The summary of such a failure says that Bun gave no clear reason for at least one file. To go on, remove that file's own problem in a follow-up. The new proposal has no hold, and the earlier one keeps its own. If the file has no problem of its own, [the page about holds](PROPOSAL-UI.md#what-to-do-on-hold) has the other ways.

## How a run works

1. The helper reads `settings.json` and the host's journal. All six fields must equal the current proposal of that task, and no approval of its branch may be unfinished.
2. Git writes the sealed tree into a new private folder under `/private/tmp`, and the helper proves that the folder holds exactly that tree. The copy has no `.git` folder. The name of the private folder is `smithers-proposal-test-<process id of the helper>-<random characters>`, so runs of several Studios at the same time can be told apart.
3. The helper reads every file of the copy. It refuses a project that names excluded software, has its own root `bunfig.toml`, has links, or uses `.only` in a test file. It also ends here, before any project code runs, when the tests [clearly need a package](#packages-that-the-tests-clearly-need).
4. Bun runs as `bun --no-install test` inside the macOS sandbox. Studio adds flags for its own guard and report.
5. The helper reads the proof of the guard and Bun's report. If only [files without a reason](#a-file-that-bun-says-nothing-about) are left to explain, it loads each of them alone.
6. The helper compares the task again, removes the folder and answers.

### The sandbox

| The tests can | The tests cannot |
|---|---|
| Read the copy of the project | Change the copy, or read the checkout, Studio's folder or other files of the person |
| Write to a scratch folder, which is also `HOME` and `TMPDIR` | Write anywhere else |
| Read Bun and the system's own libraries | Start another program or a second process |
| | Use the network, including servers on this Mac |
| | Reach the keychain and other system services |

The environment holds no variable of the person. There is no way to run the tests without the sandbox. The guard proves inside each run that a closed file is really closed, before it lets any project code load.

### Limits

| Limit | Value |
|---|---|
| Whole run, with every file that is loaded alone | 90 seconds. The app waits 120 |
| Memory | 2 GB, measured twice a second |
| Scratch folder | 256 MB and 20,000 entries, measured twice a second |
| One written file | 64 MB |
| Copy of the project | 512 MB and 50,000 files |

When the helper ends for any reason, also when it is killed, the tests are killed. A folder that a killed helper left behind is removed by the first run that starts more than ten minutes later. Only the owner and the age of the folder decide that, not the process id in its name.

## What a pass does not prove

- A proposal can change its own tests. A weak or empty test passes. Read the test changes in the diff.
- Project code and Bun's test runner share one process. The guard stops early exits and forged reports. It cannot stop code that is written to change Bun's memory, for example through `bun:ffi`. Such code stays inside the sandbox, but its result could be false.
- macOS still ships `sandbox-exec`, and Apple marks it as deprecated. If a future macOS removes it, every run is `unavailable`.

## What no result does not rule out

- When the tests clearly need a package, none of them ran. A wrong test or a syntax error in the same proposal is not found, and nothing holds the branch. Run the project's own tests before you use such a change.
- A run that [ended early](#a-run-that-ended-early) has no report. Studio knows only what Bun had written by then. A failure that Bun had not written yet, or a test that had not run yet, is not known. If Bun showed nothing else, the answer is `unavailable`.
- If a test throws an ordinary error and the run ends before Bun marks that test, the error looks like one that the project only printed. It is no sign of a failure by itself.
- A run that a person stopped is `unavailable`, also when a test had already failed in it. An earlier failure of the same proposal stays in force.
- A file that did not load is judged by text. Project code that throws an error with exactly Bun's words for a missing package or a blocked operation gets `unavailable`. It never gets a pass.
- A file without a reason is judged by what it does alone. One that fails without words only because of what an earlier file left behind, and alone lacks the very package that Bun described before, gets `unavailable`. It never gets a pass.

## What does not work yet

- **Packages.** The sealed tree has no `node_modules`, and Studio neither installs packages nor borrows those of the checkout. Tests that [clearly need one](#packages-that-the-tests-clearly-need) are `unavailable` and do not start.
- **Packages that only a run can show.** The look before the run leaves out `require()`, `import()`, an import after other code, a package that no `package.json` lists, a name that is only passed on or used in JSX, and files that are reached through a path in a `tsconfig.json`. Those tests start. A file that cannot load without the package is then `unavailable` if nothing else failed. A test that fails for lack of it while it runs is `failed`, and that holds the branch.
- **Many files that share one missing package.** Each one after the first is loaded alone. If that takes longer than the run may last, the proposal is `failed` and its branch is on hold.
- **Other test runners.** Only Bun's own test files are found.
- **Projects with a root `bunfig.toml`.** It can load code before the guard.
- **Tests that need a server, a browser, another program or a new snapshot.** The sandbox blocks them. Such a test usually fails, and that holds the branch of this proposal until the same proposal passes or a new one replaces it. Do not test a proposal here if its tests need these.
- **Other systems.** Only macOS is supported.

## Try every path

Run the tests on a Mac, from `host/`. Each one makes its own repository and proposal and uses no account and no network.

```sh
bun test ./test/proposal-packages.test.ts ./test/proposal-test.test.ts
STUDIO_APP="/path/to/Smithers Studio.app" bun test ./test/proposal-test.test.ts
```

The second line tests the command inside a built app. Build that app from the same source, because the tests find the folder of each run by its name. The test of the time, memory and disk limits always uses the source.

Several of these can run at the same time. Each one looks only at the folders of the helpers that it started itself.

To try it by hand, start Studio with a repository that has Bun tests and needs no packages.

1. Ask for a change that breaks a test, and wait for the proposal.
2. Run `bun test` in the checkout. It passes.
3. Choose **Test proposal** and confirm. The result is a failure with its counts, and the checkout is unchanged.
4. Ask for the fix in the same task and test the new proposal. It passes.
5. Test a proposal with a slow test and stop it. No result counts, and the `smithers-proposal-test-` folder of that run is gone from `/private/tmp`. A folder with another process id belongs to another run.
6. Ask for a second test file that imports a package which no `package.json` lists. Test it, and there is no result and no hold.
7. Ask for a wrong expectation in the first test file as well. Test it, and the result is a failure that also names the missing package. The branch is on hold.
8. In a new task, ask for a module that imports a package and for two test files that import that module. Test it, and there is no result and no hold.
9. Ask for `throw new AggregateError([])` at the end of a third test file that imports no package. Test it, and the result is a failure with a hold.
10. Ask to remove that line in the same task. The new proposal has no hold, and its test holds nothing either.
11. Commit a `package.json` that lists a package, and start a new task. Ask for a test file with a wrong expectation and for a second one that imports that package and calls it. Test it. The summary names `package.json` and says that nothing was run, and there is no hold.
12. In another new task of that repository, ask for a test that imports no package. Test it, and it runs and passes.
13. In a new task, ask for a test file with two tests. The first one has a wrong expectation. The second one waits 100 milliseconds and then calls `process.kill(process.pid, "SIGKILL")`. Test it. The result is a failure without counts, and the branch is on hold in the app and in the browser.
14. In another new task, ask for the same file with a correct expectation. Test it, and there is no result and no hold.

To see why Bun failed, run the command in a terminal with `STUDIO_DEBUG=1`. It prints the end of Bun's error output to standard error, once for the whole run and once for each file that was loaded alone. It prints nothing when no test was started. The app never sets this.
