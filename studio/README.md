# Studio

Type a coding request, inspect the proposed change, and create a local branch when you’re ready. Studio is a native Mac app for developers who work in ordinary Git repositories. It uses Zed’s GPUI on Metal. A paired browser sees the same tasks and checks.

**Developer preview.** No download is published. You [build the app yourself](#build-the-app-bundle) on a Mac with Apple silicon and macOS 27.

**What we tested.** An automated rehearsal took one task through three live turns with Claude Opus 5.6 at `xhigh`, using the real host and proposal test helper on a Mac. All 91 assertions passed. Each change had to match the expected files and diff byte for byte before one fixed Bun test ran. The first change failed that test, and the host refused a branch to both the native and the browser client. A follow-up that quoted one line of the diff passed. The host restarted, and the third change passed. Only that change became a branch, and the working checkout stayed as it was.

**What that leaves open.** Prompts and replies went through files, not through Studio’s own model connection, and the test cannot prove which model answered. Scripted clients took the place of the app windows. Nobody confirmed an account or payer in the app, and no result from a real user exists yet. Separately, a [login check](protocol/FIRST-RUN.md#check-a-login-before-anyone-confirms-it) on a Mac recognized a Claude Max account before any confirmation. It sends no prompt. This version has had no live Codex run. Account confirmations in the app and the host, a complete spoken session, a voice study and accessibility are all unverified. **Test proposal…** supports only self-contained Bun tests.

## What works today

| | What to expect |
|---|---|
| Mac | Apple silicon and macOS 27. macOS 26 works only with an app that [carries a compatible SQLite](mac/README.md#build-the-app-for-macos-26), and the usual build does not |
| Repositories | A full Git checkout with at least one commit, and Git 2.32 or later. Submodules, Git LFS, committed symbolic links, sparse checkouts, partial clones and linked worktrees are [not supported yet](protocol/FIRST-RUN.md#repositories-that-work) |
| Files | Models read and change only [common source files](protocol/FIRST-RUN.md#files-that-models-can-use) in the folders you approve. Build and config files such as `package.json` stay out. One request has room for 512 files and 1 MiB, so a large project needs [references](host/CONTEXT.md) |
| Coding models | Claude Code with Claude Max, or Codex CLI 0.169.1 with ChatGPT. One is enough |
| Optional review | [Gemini Neon](host/NEON.md) through a local Google client on macOS. Experimental, source host only |
| Tests | Studio checks only for leftover merge markers by default. **Test proposal…** is for Bun tests that need no packages, network or other programs. For any other project, [run your own tests](#what-each-test-covers) |
| Voice | ChatGPT Voice and dictation, also in a paired browser, are experimental and optional. You can type every request instead |

## What is in this folder

| Path | Contents |
|---|---|
| `host/` | The host program and its TypeScript modules for tasks, storage, Git, speech and routing |
| `web/` | The browser surface that the host serves, and the [optional GPUI page](#build-the-gpui-page-for-the-browser) |
| `crates/` | The native app and its Rust libraries, which also compile for `wasm32` |
| `mac/` | The app bundle, its [dictation helper](mac/README.md) and the [signing workflow](mac/RELEASE.md) |
| `protocol/` | [Wire protocol](protocol/PROTOCOL.md), [task rules](protocol/TASKS.md), [first run](protocol/FIRST-RUN.md), [commits while an agent works](protocol/BASE.md), [proposal tests in the app](protocol/PROPOSAL-UI.md) and [their sandbox](protocol/PROPOSAL-TESTS.md), [attached context](protocol/TRAY.md), [terminal tabs](protocol/TERMINAL-LAUNCH.md), [window layouts](protocol/SURFACES.md), [layouts in practice](protocol/LAYOUT-PRACTICE.md), [layout recovery](protocol/SURFACE-RECOVERY.md) and shared test vectors |
| `formal/` | [Lean proofs](formal/README.md) for the operation ledger |

## First task

1. Open [Smithers Studio.app](#build-the-app-bundle). The cursor starts in a local draft. Type your request, then choose **Set up** to connect a local Git checkout with at least one commit. Its branch can have any name. **Add repository** adds more, up to 32. If Studio [cannot use a repository](protocol/FIRST-RUN.md#repositories-that-work), setup says why.
2. Check the source folders. Claude Code on Max can handle all coding. **ChatGPT Voice** is optional and experimental, and needs its own [registration](host/CHATGPT.md#register-studio-once). With both models, we recommend Claude Opus for implementation and Astra for UI work. Astra requires the native **Codex CLI 0.169.1** exactly and a locked, Studio-only profile signed in with ChatGPT, separate from chat and MCP. Choose **Check version** first. It runs only `codex --version`, and setup refuses every other version and an npm install. [Get the right version](protocol/FIRST-RUN.md#the-codex-version-check) if yours differs. Review the client, account, model and effort before saving. Your code and request can leave your computer when you start work.
3. Press **⌘P** to find a file at the current commit. Select a line and insert its reference. Ask for one change to that file, for example “Trim the title before converting it to a slug.” Without references, the model receives the entire approved scope if it fits. With references, it receives only those files and cannot create others. [How references work](host/CONTEXT.md)
4. Typing is enough. To try the [experimental voice features](#voice-and-local-drafts), use ChatGPT Voice for a conversation or dictation for a draft. For dictation, enable the microphone and grant macOS access. Hold **F8** while speaking or press **⇧⌘M** to toggle. Review the draft before starting. A late transcript stays a suggestion if you’ve changed context.
5. Choose **Start**. Inspect **Changes**, switch between files, and open **Evidence** for the actual checks. You can quote a diff line to revise the request. A follow-up adds to the conversation. Editing the full request replaces it.
6. Only if your project’s Bun tests need no packages, network or other programs, choose **Test proposal…** above the branch controls and confirm. Studio tests this exact change in a sandbox on this Mac. It does not test your checkout. Any other project skips this step, because a test that fails for such a reason also holds the branch. If Studio can see that the tests need a missing package that `package.json` lists, it runs none of them and gives no result, which is not a pass. If Bun cannot load a test file and gives no reason, Studio may run that file once more by itself. [What each test covers](#what-each-test-covers)
7. If the result is right, choose **Create branch…** and review the decision. Confirm the local branch. Check that it appears in `git branch --list 'smithers/*'` and that `git status` in your working copy is unchanged. If step 6 did not test the change, switch to the branch and run your own tests before you merge it. Quit and reopen Studio to find the task and the branch again.

The default check only looks for new merge markers and runs no tests. To run your own tests on every change, [configure a project check](#run-a-project-check).

Press **⌘K** to search work, **⌘N** to start another request, and **⌘B** to hide the sidebar. **Needs you** collects tasks awaiting a decision. The host keeps working when you close the window.

## Local terminal and commands on Mac

Open **View → Command Palette** (⇧⌘P). Type part of a command, use ↑ and ↓ to choose one, and press Return. Escape cancels. Studio offers commands for the current view, including **Open terminal in file directory** when reading a source file.

Choose the terminal icon beside the repository or press **Control + `**. Run `pwd` and `stty size`. Expect your selected checkout and the terminal’s row and column counts. Choose **Expand** and run `stty size` again to see the new dimensions. Without a repository, a new shell starts in your home folder. If a checkout is unavailable, check its path in Studio settings and open a fresh tab.

**Commands run as you on this Mac.** A shell works on the actual checkout, including uncommitted files. Commands can change files immediately, outside task review and project checks. The source reader continues to show the pinned commit. Terminal input and output stay in this window. Only text you explicitly copy into a request becomes part of the draft. [How tabs start and end](protocol/TERMINAL-LAUNCH.md)

| While using the terminal | Shortcut |
|---|---|
| Hide or show the panel and keep sessions running | Control + ` |
| Start a shell in a new tab | Control + Shift + ` or ⌘T |
| Split with a new shell | ⌘D |
| Next or previous tab | Control + Tab or Control + Shift + Tab |
| Expand or restore the panel | ⌘Return |
| Find in scrollback | ⌘F, then Return or the arrow buttons |
| Navigate scrollback with Vi keys | Control + Shift + Space |
| Select all, copy selection, paste | ⌘A, ⌘C, ⌘V |
| Interrupt the foreground command | Control + C |
| Scroll a page or jump to either end | Shift + Page Up/Down or ⌘↑/↓ |
| Increase, decrease or reset terminal text size | ⌘+, ⌘−, ⌘0 |
| Clear the screen and scrollback | ⌘K |
| Quote selected output in the request | ⇧⌘L |
| Focus the request | ⌘L |
| Close the focused terminal | ⌘W |

Select output and choose **Quote** to append up to 4 KiB as an editable, undoable paragraph. Use the command palette in a narrow window. Check the excerpt for private information before sending. Tabs opened for another repository cannot quote into the current request. To choose a different shell, set `SMITHERS_TERMINAL_SHELL` to one absolute executable path in the app’s environment before starting Studio. It applies to new local terminals only.

In Vi mode, move with h, j, k and l. Press v to select, y to copy or Escape to return to the shell.

Drag to select text, double-click a word or triple-click a line. **Single** hides the second pane and keeps its tab. Tabs keep their starting repository when you switch work. Use `exit` to leave a shell and keep its last output visible. Closing a tab ends the session. Quitting Studio closes all tabs. Rebuilding the app requires no settings migration.

In **Open files** (⌘P), type a name or a location like `src/slug.ts:12`. **Find** (⌘F) searches the open file for literal text. Return or ⌘G advances to the next matching row, ⇧⌘G goes back, and Escape closes Find. Outside Find, ⌘G goes to a line. Copy the relative path with ⇧⌘C or the path and line with ⌥⌘C. These commands leave the draft unchanged.

## Drafting and reviewing on Mac

**Set a prompt aside.** Press ⌘S in the request or choose **Stash prompt** in the command palette. Type another request, then press ⌘S in the empty editor to restore the most recent stash. The counter under the editor also offers the next action. Each task and New work have separate stacks of up to eight prompts and 64 KiB total. A stash shares the local draft file and survives restart. It restores the original selection, project, revision, model and line reference. Review any changed terms before sending. Older builds cannot read drafts containing a stash. Restore those prompts before downgrading.

**Reuse a prompt.** Press ↑ in an empty request to recall accepted requests from this window, then ↑ or ↓ to browse. Only the same task, repository base and message type appear. Typing ends recall. To change the pending follow-up without replacing your draft, put the caret at the start of the request and press ⌥↑. Review it and choose **Save change**.

**Complete a command or file.** Type `/model` in an empty request and press Tab to filter commands. Choose one with Return or cancel with Escape. End a new request or full correction with a space and `@slug:12`, then press Tab to search committed files. Open a result and choose **Insert reference**. Studio replaces the mention with the pinned source reference in one undo step. Escape leaves the mention alone. Typing these shortcuts never starts a task. [Source references narrow the files available to the model](host/CONTEXT.md).

**Find work.** Use the command palette to pin or unpin a task in this window, copy its ID or branch name, or open the next task that needs you. ⌘1 through ⌘9 open the first nine tasks in sidebar order, including the active filter. In ⌘K search, combine terms across the task ID, repository, branch and request. Double quotes keep a phrase together.

**Review several changes together.** Open **Focus changes** (⇧⌘D) and press ⌘F. Find searches the loaded patch across all files, including headers in the exact patch. Use Return or ⌘G to advance, ⇧⌘G to go back and Escape to return to the patch. Extend a selection with ⇧↑ or ⇧↓. Choose **Add review note** (⌥⌘M) and type your comment after the location in the draft. Repeat for other changes and send when ready. Locations refer to the reviewed patch and do not add new source permissions.

## Voice and local drafts

**Voice is experimental.** We have not verified a complete spoken session with a live microphone, neither in ChatGPT Voice nor with dictation. Check the repository, the task and the words on screen before you start work. You can type every request instead.

Dictation in a paired browser works only if that browser recognizes your language on the device. Studio never falls back to online recognition, but it relies on the browser to keep audio on the device. Allowing the microphone does not start a recording.

To start tasks by voice, choose **New work**, select your repository and model in the Mac app and open **ChatGPT Voice**. Follow the [one-time setup](host/CHATGPT.md), then allow access for this repository, commit and model. Choose **Open ChatGPT**. Studio asks the desktop app to [start a new local chat](https://learn.chatgpt.com/docs/app/commands) with a draft that asks for task status. You decide when to send it or [use Voice](https://learn.chatgpt.com/docs/features/voice).

Leave this sheet open and switch back to Studio. It checks once whether a status request reached Studio during this session. You can also choose **Refresh**. Check the repository and task in the answer before you send work. If you disconnect and allow access again, open a fresh chat. [What Studio can confirm](host/CHATGPT.md#see-whether-a-status-check-reached-studio)

Try “Use Smithers Studio to start a task. Count the JavaScript files in the bundle report.” While it runs, tell ChatGPT what to do next.

| Say | Or choose | What happens |
|---|---|---|
| “After that, add the CSS count.” | **After this** (⌘⇧↵) | Keep the current work. One message waits for the result and all required checks, then continues from the finished change. |
| “Actually, count CSS files instead. Change it now.” | **Send now** (⌘↵) | Interrupt the current work. The next attempt gets the conversation and the last finished change. Unfinished edits are lost. |
| “Replace the queued message with a request to test the CSS count.” | **Edit** → **Save change** | Replace the entire waiting instruction in one step. A failed replacement leaves it untouched. |
| “Remove the queued message.” | **Remove** | Drop only that message. The current work continues. |

To correct the next step while the agent works, choose **Edit** beside the queued message. **Save change** replaces it without interrupting the current step. **Cancel** leaves it alone. This editor keeps your separate draft intact. If the task advances or someone changes the queued message first, copy any wording you want to keep and check what is waiting now. On Mac, finish the queued edit before dictating into the main draft.

You can also give ChatGPT the full replacement. It cannot see the old wording. To change the work in progress, remove the queued message first. If work stops, a check fails or Studio cannot verify the outcome, the message is **held**. It stays visible and never starts on its own. If the work finished before you could queue a message, read the result and send a regular follow-up.

**To reuse a held message after Stop**, choose **Use in draft**. Studio adds the words to a local copy of your full request. Check the copy, then choose **Remove** to clear the held message. Neither step starts a worker. If you already have edits, Studio leaves them alone. Copy any words you want to keep before removing the message.

Ask “What passed?” The answer covers the host’s checks, which by default only look for merge markers. It leaves out a **Test proposal** run on this Mac. Inspect **Changes** and **Evidence** in Studio. Only a person can confirm a branch. [Follow-up rules](protocol/FOLLOWUP.md)

This repository grant lets any local client using the connection start work, see status, steer or stop matching tasks and manage their queued messages. It lasts for [the time you choose](host/CHATGPT.md#choose-how-long-access-lasts): 15 minutes, 30 minutes or one hour. Closing the chat, ending Voice or quitting either app does not end it. When you are done, choose **Disconnect** beside the request and [wait for **Access off**](host/CHATGPT.md#end-access-when-you-are-done). Disconnecting leaves running work and accepted follow-ups in place. Remove a queued message separately if you no longer want it.

To [limit access to one task](host/CHATGPT.md#limit-access-to-one-task), open the task in the Mac app, choose **ChatGPT Voice**, check its title and choose **Allow this task for 15 min**, or **30 min** or **1 hour** beside it. ChatGPT then follows that task through its revisions, cannot see the others and cannot start new work. Close that access before you choose another task.

The first window opens straight into a local draft, before you choose a project or sign in. Use **Set up** when you’re ready. **Back to draft** brings you back to the same editor. Dictation puts text in that editor. It never presses **Start** or confirms a branch.

While dictating, try “Smithers, what needs me?” or “Smithers, show me the changes.” Ask “Smithers, what changed?” to hear how many files changed and how many lines were added or removed. Studio counts the verified diff on screen and leaves out file names and code. It recognizes [seven local requests](protocol/SPOKEN.md) for status and navigation. **Insert as text** puts a recognized request back into your draft. Everything else stays editable, including instructions to start work or create a branch.

Press **⇧F8** or choose **Read status** to hear what needs attention. **Esc** stops playback and leaves running tasks alone. Studio speaks a short status and counts using the Mac’s speech service. The browser needs an English voice it identifies as local. Requests, file names, source text and model replies stay out of the spoken summary.

Long source references shorten while you read. Editing and copying use the full commit and line reference. Choose **Show source IDs** to inspect the original instruction.

## Review a correction

**Follow up** adds a message to the same task and model. The next revision starts with your earlier instructions and edits the last finished change. Files that the new turn leaves alone stay exactly as they were, and **Changes** still shows the whole difference from the starting commit. Sending while an agent is working supersedes that attempt. Use **Edit request** to rewrite the whole instruction. The [protocol](protocol/FOLLOWUP.md) explains the combined size limit and how older hosts behave.

Choose **Review correction** to compare the current request with the full replacement. Check the repository, worker, account and payer. **Keep editing** returns you to your draft. **Send correction** starts a new revision and withdraws any work still running on the earlier request.

Open **Activity** and choose **Earlier requests** to see what you asked for before a correction. The [private history](protocol/HISTORY.md) keeps up to 32 revisions of each task, including the current request. Reopen the same workspace on either client to read them. Older tasks can have gaps. Opening a revision leaves your draft alone.

When a check fails, open its log in **Evidence** and choose **Add failure to request**. Studio appends a [short quote](protocol/FAILURE.md) to your current draft. It can include output from project code. Read it and remove any private information before sending the correction. Nothing runs until you send it.

## Arrange a task with My view

Open a task and choose **My view** to see its checks, changes, evidence, runs and request on one page. Choose **Edit view** to add, remove or move a part, check the live preview, then choose **Save view**. Every window and browser paired with this host shows the saved view for that task. It stays through later revisions and restarts. **Undo** restores the view before your last change.

If you [limit ChatGPT Voice to one task](host/CHATGPT.md#limit-access-to-one-task), you can say “Put checks and changes first on this task.” ChatGPT sends a suggestion, and **My view** is marked. Open its preview and choose **Use view** or **Dismiss**. Your screen, your draft and the running work stay as they are until you choose. [Rules for My view](protocol/LAYOUT.md)

## What each test covers

**Your checkout** is the folder you work in, with your uncommitted edits. **A proposal** is the change that a model made, in a private copy. Each test covers only one of them, so a pass for one says nothing about the other.

| Test | What it tests | When it runs | What it covers |
|---|---|---|---|
| Merge markers | The proposal | On every change | Leftover merge markers only. No project code runs |
| **Test proposal…** | The proposal | One full run each time you confirm it in the Mac app. A file that did not load [may run once more](protocol/PROPOSAL-TESTS.md#a-file-that-bun-says-nothing-about) | Bun tests that need no packages, network or other programs, in a sandbox on this Mac |
| [Smithers Cloud command (experimental)](host/CLOUD-CHECK.md) | Files you select from one proposal | From **Evidence** on Mac or a source checkout, after you confirm in Terminal | Exit code of the selected Bun tests in your own scratch sandbox. It leaves the review unchanged |
| [Project check](#run-a-project-check) | The proposal | On every change, after you set it up | Your command on the files you list, in Cloudflare |
| A command in the terminal, or **Test checkout** in a layout | **Your checkout** | When you run it | Whatever that command tests. It never sees the proposal |

Studio has no local test for a project with another test runner. Create the branch, switch to it and run your own tests there before you merge it. Your checkout then holds the change, and its code runs as you without Studio’s sandbox, so read **Changes** first.

**Test proposal…** stands above the branch controls and in **Evidence**. It runs `bun --no-install test` on a private copy of the change. The tests can read that copy but not change it, and they write only to a scratch folder. They cannot use the network, start other programs or read your checkout. The sandbox lowers the risk of running new code and does not remove it.

- It supports only Bun’s own test runner on a Mac. Vitest, pytest, `cargo test` and other runners are not supported. Skip it if your tests need packages, a server, a browser or another program.
- A pass is extra evidence. It approves nothing and replaces no required check. A change can weaken its own tests, so read them in **Changes**.
- A test that fails while it runs is a **failure**, whatever the cause. That includes a package it cannot find and an action that the sandbox blocks. The summary says when one of these may be the cause, and the branch still waits. A test file that does not load for another reason, such as a syntax error, is a failure too.
- **No result** is never a pass. It holds nothing by itself and clears no earlier hold.
  - **Skipped before the start.** If Studio can see that the tests [clearly need a missing package](protocol/PROPOSAL-TESTS.md#packages-that-the-tests-clearly-need) that `package.json` lists, it skips the entire suite before any project code starts. That includes tests that need no package, so a broken one goes unnoticed. Run your own tests instead.
  - **Not certain.** If the need is unclear, the tests run. A failing test then holds the branch, and so does an earlier failure of the same change. **Evidence** offers **Copy patch…** for such a hold.
  - **Other cases.** For test files that did not load, Studio says it only if no test failed and each of those files lacked a package or met the sandbox. A root `bunfig.toml` also gives no result.
  - **Runs that end early.** A crash, an early exit or a limit, such as 90 seconds, gives no result only if Bun’s output shows no failure by then. If it does, for example a failed assertion, the test failed and holds the branch. If you stop the run yourself, it never counts as a failure. [Every case](protocol/PROPOSAL-TESTS.md#what-each-status-means)
- A failed, interrupted or unreadable test [holds the branch](protocol/PROPOSAL-UI.md#when-a-branch-has-to-wait) everywhere, also in a paired browser. Test the change again in the Mac app, or ask for a fix. A follow-up makes a new change, which starts untested.
- If a failed or unreadable test keeps holding a change, **Evidence** in the Mac app also offers **Copy patch…**. A confirmation first names the result and the exact change, without showing the patch. Only when you confirm does Studio copy the whole patch. You can then look into the failure or continue elsewhere on your own. The copy creates no branch, approves nothing and ends no hold. Other apps can read the clipboard, and Studio has not checked whether Git can apply the patch. A paired browser does not offer it, and neither does a change that no such test holds. [What a copy does](protocol/PROPOSAL-UI.md#copy-the-patch-of-a-held-change)
- Only a person at this Mac can start it. A paired browser, agents, voice and layouts cannot. The browser does not show the result. It says why when you ask for a branch that is on hold.

Without a project check, the branch controls say **Host checked merge markers only**, even after the proposal tests passed. [Every state](protocol/PROPOSAL-UI.md) · [What does not work yet](protocol/PROPOSAL-TESTS.md#what-does-not-work-yet)

## Run a project check

To run your own command on every change, list the exact files and command in your repository’s [Cloudflare check settings](host/CHECKS.md). This requires your own signed-in `cfbox`. It can incur charges. The host sends the listed files from the proposed change to Cloudflare for each run. Avoid sensitive files and review the list before enabling it.

If tests need a build file such as `tsconfig.json`, review its committed contents and [list its path and SHA-256](host/CHECKS.md#send-a-build-file) in the check. This grants the check access to that exact version. It gives the model no additional access. A changed or missing file prevents the upload.

Open **Evidence** to see the candidates, inputs, logs and verdicts. A passing check gives limited coverage if the change also edits the test or touches files the check didn’t receive. If the host loses contact and can’t confirm the remote job ended, check the job in Cloudflare before starting new work.

## Install an optional app

[Project handoff](protocol/APPS.md#install-an-app) collects the request, branch, running work and checks for a single task. After you install it, choose **Apps** on the task. Follow a link into the diff or evidence, then return to your draft. With nothing installed the button stays hidden.

Studio uses the Smithers plugin manifest. The supported views describe blocks of live task data and navigation. They run no plugin code and cannot send prompts, edit a draft or approve a branch.

## Change the layout of the window

Choose **Layout** in the title row. Studio's own coding layout is one choice. **Add a layout** has one more: **Bug intake**, a form for bug reports. **Examples and authoring** starts closed. It has a game and a focus gauge as samples, and **Release board**, a local checklist beside the conversation with a terminal. The checklist's test runs in the repository's checkout on this Mac, never in a proposal's own checkout. For that, use [**Test proposal…**](#what-each-test-covers). Preview any of them with no grants and install the ones you want. Under **Your layouts**, use one for this task or for new work. **More choices** makes it the default for a repository or everywhere. [Help with choosing](protocol/LAYOUT-PRACTICE.md#choose-a-layout)

**Reset to Studio layout** in the command palette, or holding ⌥ while Studio opens, always returns the window to Studio's layout until you choose **Leave safe layout**.

A layout is data that Studio draws. It never runs code. An agent can draft one in `.smithers/surfaces/<name>/` of your repository. It appears in Layout under **Examples and authoring**, in **Drafts in** your repository, and nothing in it is read until you choose **Preview**. Installing shows the exact hash, every grant and every command the layout can ask for. Each command still asks you before it runs in a local terminal. While previewing a draft, choose **Develop from folder…** to see each saved change at once. [Rules for layouts](protocol/SURFACES.md)

The [layout reference](protocol/SURFACES.md#try-every-path) walks through the release board from preview to a declined and an approved run, and shows how to write your own from an example. Layouts, their state and their grants stay on this Mac. The paired browser keeps its usual page. [What a crash, a full disk or a damaged file leaves behind](protocol/SURFACE-RECOVERY.md)

## Gather, find and return with the Working Set

Press ⌥⌘F for the Working Set, or find its commands in the palette. The panel docks beside the page. In a narrow window it takes the place of the page, and **Back to task** returns. **Lists** and **Tray** are always in its row. The other tabs are under **More**, and **Keep** pins one in the row. To put the panel above the page instead, choose **Float** under **More**.

- **Lists** collect what needs you: decisions, failures and finished work from every task, review notes (press c on a changed line) and rows captured from the terminal (⌥⌘K). F2 and ⇧F2 step through them, ⇧⌘U jumps to the most urgent unread one, and Esc returns to where you were. ⌃− and ⌃⇧− walk back and forward.
- The **Tray** (⌥⌘T) holds exactly what your next send adds: files with roles, gathered items, review notes and matching rules, with an approximate token budget and **Fit**. Once sent, it stays with the task, and the models read it again in later revisions. A paired browser shows what was attached but cannot attach anything. [What goes along and its limits](protocol/TRAY.md)
- **Recipes** fill the draft. Choose **Insert** beside one, or type `/name args` in the request and press Tab.
- **Compare** lists what two tasks changed and where they overlap. **Aside** (⌥⌘/) saves a side question as a draft in New work.
- **Layout** hides, pins and reorders the entries of the request, the rail and other slots.

In the file list that ⌘P or `@` opens, Space on the list or ⇧↑ and ⇧↓ select several files across filters and ⌘↩ adds them to the Tray. Tab still moves between the search field, the list and the other controls. ⌥⌘F inside the terminal floats it above the page, and again puts it back.

Nothing in the Working Set sends, approves or runs. Its state stays private on this Mac. [Working Set reference](protocol/SURFACES.md#working-set)

## Reuse a request

Commit a [checklist](examples/checkout.flow.md) in an approved folder of your project. Use a name ending in `.flow.md`. Open it with **Open files** and choose **Open checklist**. Tick the steps you want, read the preview, then choose **Add to request**. The steps become ordinary text in the current draft. You can edit or undo them before starting a task.

The [file format](protocol/CHECKLIST.md) accepts a title and a short list of unchecked steps. Studio never runs commands from the file. A checklist prepares the request, and Smithers handles the work when you press **Start**.

## Run the host

To have Smithers Cloud choose which jobs run next and confirm their results while your model clients run locally, follow [Run local agents with Smithers Cloud](host/CLOUD-DELEGATION.md). This experimental mode uses its own Studio folder.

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
| `voice-status` | Shows the current grant and the one-time setup command |
| `voice-inspect` | Also shows whether Studio handled a status check during the current grant |
| `voice-focus REPO MODEL BASE TASK REVISION` | Lets ChatGPT work on [one existing task](host/CHATGPT.md#limit-access-to-one-task) and nothing else |
| `voice-close` | Ends access from ChatGPT immediately |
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

To check who handled a task, see the [model request log](host/MONITORING.md). Entries include the requested and selected routes, verified model and effort when available, duration and outcome. The log excludes prompts, replies and file contents.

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
- Linux supports the host and browser. We’ve tested both with scripted workers. We haven’t verified live inference there.
- If the host dies, the next start compares your branches with its journal. It never repeats a prompt or an approval by itself.
- `logs/host.jsonl` holds identifiers, codes and durations. Requests, source, names and paths never enter it.
- Every model that `settings.json` allows can read the folders you list there. Models propose text edits and run no commands.

## Run the native app

Install the host dependencies and Rust toolchain in [Run the checks](#run-the-checks). From `studio`, start the app and use the setup screen or your existing host settings.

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

You need a Mac with Apple silicon and macOS 27. Install Bun 1.4.1, Rust 1.100.0 and the Xcode command line tools. From `studio`, run `(cd host && bun install --frozen-lockfile --ignore-scripts)`. Choose an output folder that does not already contain an app by this name. The build refuses to overwrite an existing copy.

For macOS 27, use the system SQLite.

```sh
mac/bundle.sh ~/Applications
```

An app for macOS 26 must carry [a compatible SQLite library](mac/README.md#build-the-app-for-macos-26) at version 3.51.3 or newer. For example, with a current Homebrew SQLite installation on Apple silicon, use the following command instead.

```sh
mac/bundle.sh ~/Applications --sqlite /opt/homebrew/opt/sqlite/lib/libsqlite3.0.dylib
```

Run `open ~/Applications/"Smithers Studio.app"` and follow [First task](#first-task).

- `Smithers Studio.app` carries its own Bun, host, browser client and dictation helper. You can close this checkout. Studio needs Git 2.32 or later at `/usr/bin/git` to work with repositories. On a new Mac, install the Xcode command line tools if `/usr/bin/git --version` prompts you.
- The default ad hoc signature is for local builds. Gatekeeper may refuse a downloaded copy. `--sign IDENTITY` uses your own certificate. The script never uploads or notarizes anything. A separate [manual workflow](mac/RELEASE.md) signs and notarizes. It is still being tested, and no notarized app is published.
- The first dictation asks for the microphone and for speech recognition. A rebuilt app with an ad hoc signature is new to macOS, so it asks again.
- The setup screen writes settings once, for one or more repositories. For command-line setup of a single repository, use the copy of Bun inside the app.

```sh
app=~/Applications/"Smithers Studio.app"/Contents
"$app/Helpers/bun" "$app/Resources/studio/host/src/main.js" init --repo /path/to/repository
```

### Pair a browser with the Mac app

Once you have set up a workspace and its host is running, use Terminal to get the local address and pairing code.

```sh
(cd ~/Applications/"Smithers Studio.app"/Contents &&
  Helpers/bun --no-install Resources/studio/host/src/main.js pair)
```

Open the first address, choose **Connect host**, and enter the code. A second address appears only if this app includes the optional [GPUI page](#build-the-gpui-page-for-the-browser). Keep the code private. Anyone with it can approve a branch as you. If Studio can’t find the host, open the Mac app and check the connection. To inspect the latest host events without printing a pairing code, use the same command with `status` in place of `pair`.

### Build the GPUI page for the browser

The host always serves its HTML interface. You can also build a second page that draws the interface with GPUI in the browser. It is optional, and nothing else needs the tools below. Run this once, with the same Rust version as the rest of Studio.

```sh
rustup toolchain install 1.100.0 --profile minimal --target wasm32-unknown-unknown --no-self-update
export RUSTUP_TOOLCHAIN=1.100.0
cargo install wasm-bindgen-cli --version 0.2.131 --locked
```

Then choose one of these from `studio`. The first is for a host that runs from this checkout. The second puts the page into a new app bundle.

```sh
bash web/build-gpui.sh
STUDIO_GPUI_WEB=1 mac/bundle.sh ~/Applications
```

Restart the host and run `pair`. Below the usual lines it now prints a second address, which ends in `/gpui/index.html`. Open that link and enter the pairing code on the page. Never put the code in the address.

- The page is the Mac app’s GPUI interface, compiled to WebAssembly. It has no voice input, and the host tells the browser to refuse it a microphone. Use the HTML interface or the Mac app for dictation.
- The page asks for the code again after a reload. Unsent drafts stay in that tab’s `sessionStorage` and return once you pair again in the same tab. Other tabs, the HTML interface and the Mac app don’t see them.
- If `pair` prints only one address, the page was not built, is incomplete or is older than its source. Build it again and restart the host. The HTML interface works either way.
- The files go to `web/gpui-dist`, which Git ignores. `CARGO_TARGET_DIR` moves only Cargo's own output. A failed build keeps the page you had.
- `wasm-bindgen` must have the version in `Cargo.lock`. The script stops and names it if yours differs.

To test the built page in Chrome with a scripted model and no microphone, run this from `studio/host`. Without the variable these tests are skipped.

```sh
STUDIO_TEST_GPUI=1 bun test --no-install ./test/gpui-browser.test.ts
```

## Tasks

The host accepts `task.start`, `task.revise`, `task.followup`, `task.queue`, `task.replace_queued`, `task.unqueue`, `task.stop`, `task.recheck`, `task.propose` and `task.deny`. See the [task rules](protocol/TASKS.md) and [follow-up rules](protocol/FOLLOWUP.md). An older host may support queuing without replacement. Check the offered tool schema before sending a ticket.

- After `task.start`, each command names the revision it applies to. Outdated commands are refused, except `task.stop`.
- Repeating an identical request never acts twice, even after a restart.
- People and delegates such as speech or MCP can submit commands. Only a person can approve a branch, and that approval is tied to the exact change they reviewed.

## Local branches

The `git` module gives each attempt its own checkout. Applying an approved change creates one local branch such as `smithers/make-slugs-unique-1f0c2a9b-r1`. The name holds words of the request, the start of the task id and the revision.

- Your files, index, current branch and Git config are never written.
- Apply verifies the reviewed change again. It stops if the branch name is taken.
- You can commit while an agent works. Its branch still starts at the original commit. If your repository has moved on by then, Studio asks you to approve the branch a second time. Once Studio has seen the move, the confirmation names both commits before you approve. If your current branch no longer contains that commit, no branch is created until it does. [Rules and recovery](protocol/BASE.md)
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

### Measure native performance

From `studio` on macOS, the command below starts a temporary project, a local host and scripted workers. It reports median, p95 and maximum timings for each stage, including opening, typing and switching work. The GPU readback time includes copying a frame for measurement. It does not measure input to display latency.

```sh
cargo run --locked --release -p studio-app --example page -- --measure 200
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

- There is no notarized download. You build the app yourself, and the [workflow that notarizes it](mac/RELEASE.md) is still being tested.
- Never open an older build on a Studio folder that a newer one has used. Builds from a commit without `host/src/state-reader.ts` do not check for that and ignore newer rules, such as the hold after a failed proposal test. Copy the folder before you update, and [restore that copy to go back](mac/RELEASE.md#go-back-to-the-earlier-version).
- Dictation and [ChatGPT Voice](host/CHATGPT.md) are experimental until a complete spoken session has been verified with a live microphone.
- Models cannot read or change build and config files, shell scripts or data files. If a task needs such a change, make it yourself. [Files that models can use](protocol/FIRST-RUN.md#files-that-models-can-use)
- The browser needs a running host and uses its own HTML interface by default.
- The [GPUI page for the browser](#build-the-gpui-page-for-the-browser) is opt-in, needs WebGPU or WebGL2 and has no voice input. CI tests its build script and how the host serves it with stand-in compilers. It does not build the real page or open it in a browser.
- Setup runs once. It connects up to 32 repositories, which must share one Git author. To add others later, [edit the host settings](protocol/FIRST-RUN.md#change-it-later) and restart the host.
- Work keeps the commit that it started from. Studio never rebases it and does not look for conflicts with what you committed since. Start new work to build on the new commit, or [create the branch and merge it yourself](protocol/BASE.md).
- A follow-up needs the Git objects of the last finished change, and no branch protects them before you create one. If `git gc` has removed them from an old task, start new work.
- A model can delete approved source files one by one, but no folders. Look for deleted files in **Changes** before you create a branch. A turn that leaves no difference from the starting commit ends without a new change, for example when it deletes the only file that the task created. See [file edits](protocol/FILE-EDITS.md).
- The unbundled host refuses the system SQLite on macOS 26. Build with `--sqlite` as above because older versions can [corrupt a write-ahead log](https://www.sqlite.org/wal.html).
- A model that becomes unavailable is shown with its reason. Studio switches only to the alternates that you list, and only within one account.
- If the host dies in the few milliseconds between recording a launch and starting it, that launch waits up to 30 seconds after the restart.
- [Test proposal](#what-each-test-covers) runs only Bun tests, and only in the Mac app. A test that needs a package, a server or another program while it runs usually fails, and that holds the branch. A project check requires an explicit file list and a Cloudflare sandbox. You can include [specific build files](host/CHECKS.md#send-a-build-file) by digest. Projects that need installed dependencies or a full checkout may still need a separate CI run.
- The `wasm32` check compiles code without running it.
- Window layouts apply to the Mac app only. The paired browser does not show them, and a layout's flows can only read the task, read listed files and ask to run listed commands.
- Studio refuses submodules, tracked symbolic links, content filters such as Git LFS, sparse checkouts, partial clones and linked worktrees. Setup names every limit it finds, with [a way around it](protocol/FIRST-RUN.md#repositories-that-work) where there is one. A later commit that adds such a feature [closes the repository for new work](protocol/BASE.md#repositories-that-studio-refuses).
