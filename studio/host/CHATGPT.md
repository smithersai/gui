# Use Studio from ChatGPT voice

**Experimental.** We have not verified a complete spoken session with a live microphone. Studio works without voice, so type a request when it matters. To try voice, use a project without secrets, go through [the check with your voice](#with-your-voice) first and compare every spoken result with the task in Studio.

With [ChatGPT voice](https://learn.chatgpt.com/docs/features/voice) in the ChatGPT desktop app, you can ask to start, correct, continue and stop coding tasks in Studio. ChatGPT reaches Studio through a [local MCP server](https://learn.chatgpt.com/docs/extend/mcp) that you register once. It works only while you have opened access.

| ChatGPT desktop owns | Studio owns |
|---|---|
| The microphone, the audio and the conversation | Which repository, commit and model may be used, and for how long |
| Its list of MCP servers | The tasks, the checks and the evidence |
| | Every decision about a branch, which only you can make |

Studio needs no API key for this and never calls the OpenAI API for it. The conversation uses your ChatGPT plan.

## Register Studio once

Start the host, then ask for the command. These examples run from `studio/host`. In the app bundle, replace `bun --no-install src/main.ts` with the [paths of its own copy](../README.md#pair-a-browser-with-the-mac-app).

```sh
bun --no-install src/main.ts voice-status
```

The value of `connect` is a complete command for your terminal. It looks like this.

```sh
codex mcp add smithers-studio -- /path/to/bun --cwd=/ --no-env-file --no-install /path/to/main.ts voice-mcp --home /path/to/home
```

ChatGPT may start the server inside any repository. `--cwd=/` and `--no-env-file` keep Bun from reading the `bunfig.toml` and `.env` files there, and `--no-install` keeps it from downloading packages. In the app bundle the file is `main.js`. A path with a space or another special character appears in single quotes.

1. Run `codex mcp list` first. If `smithers-studio` is already there, adding it again can overwrite that entry. Compare the two before you continue.
2. Run the command yourself. Studio only prints it. It never runs it and never edits the settings of Codex or ChatGPT.
3. Restart ChatGPT if the server does not show up there.

The value is JSON text. If your paths contain a quote or a backslash, copy the command from the app or decode the JSON first.

Registering allows nothing by itself. The command holds no token. If you move or rename the app, its paths change, so remove the old entry and register again. Do the same if your entry lacks `--cwd=/` or `--no-env-file`.

## Open access, talk, close it

```sh
bun --no-install src/main.ts voice-open my-app opus "$(git -C /path/to/my-app rev-parse HEAD)"
```

| Command | Result |
|---|---|
| `voice-status` | Shows whether access is open |
| `voice-inspect` | Shows the same and [whether a status check reached Studio](#see-whether-a-status-check-reached-studio) |
| `voice-open REPO MODEL BASE` | Opens access for 60 minutes or [a shorter time](#choose-how-long-access-lasts). `REPO` and `MODEL` are ids from `settings.json`. `BASE` is the full current commit |
| `voice-focus REPO MODEL BASE TASK REVISION` | Opens access for the same time to [one task](#limit-access-to-one-task) and nothing else |
| `voice-preview-cloud TASK REVISION CONFIRMATION EXPIRES_AT` | [Preview one saved result](CLOUD-CHECK.md#use-the-terminal) for an open focus |
| `voice-share-cloud TASK REVISION CONFIRMATION EXPIRES_AT TICKET` | Share the previewed exit code on the same access and return its state |
| `voice-close` | Ends access and drops every connection. Without open access it changes nothing |
| `voice-mcp` | Connects ChatGPT over standard input and output. ChatGPT starts this one |

Open access before you start the conversation, because the server ends at once when access is closed. `--home PATH` selects another private folder.

Right after the host starts, `voice-open` and `voice-focus` wait up to 15 seconds for its first check of the model that you name.

If the host is not running, `voice-mcp` ends with the next step on standard error. The app's copy tells you to open Smithers Studio, or to choose **Reconnect** if it is already open. A checkout, or a host with another private folder, prints a start command that works from any folder. Then open access, because a new host starts without it.

`voice-status`, `voice-inspect`, `voice-open`, `voice-focus` and `voice-close` print exactly one line of JSON with these fields.

| Field | Value |
|---|---|
| `active` | `true` while access is open |
| `repository`, `model`, `base` | What it is open for, or `null` |
| `expiresAt` | When it ends, in UTC milliseconds since 1970, or `null` |
| `connect` | The command that registers Studio. It is always present |
| `focus` | `{"task":"<id>","revision":N}` while access is limited to one task. Otherwise the field is missing |
| `statusChecked` | `true` or `false`, only from `voice-inspect` and only while access is open. Otherwise the field is missing |

A problem prints one line to standard error and nothing to standard output. The exit code is then 1, or 2 for a wrong command.

### Choose how long access lasts

In the app, each button grants the time that it names. **15 min** is recommended. **30 min** and **1 hour** are beside it. The host keeps the time, so access ends even if Studio is closed by then. Nothing extends open access. For more time, disconnect and allow it again, then start a new chat.

In a terminal, add the minutes to `BASE`, from `+1m` to `+60m`. Without them, access lasts 60 minutes.

```sh
bun --no-install src/main.ts voice-open my-app opus "$(git -C /path/to/my-app rev-parse HEAD)+15m"
```

A host from before this choice refuses the shorter time and opens nothing. Studio then shows **Access unknown** and does not ask for an hour instead. Run `bun --no-install src/main.ts stop`, open Studio again and choose the time once more. You can also choose **1 hour**, which every host knows.

### End access when you are done

**Closing the chat, ending Voice or quitting either app does not end access.** Studio sees when a client connects or leaves, but a client can leave in the middle of a conversation. So Studio never guesses that you are done.

- While access is active, the button beside your request shows the time that is left, such as **ChatGPT Voice · 12 min left**. Choose **Disconnect** next to it. The sheet has the same button.
- Studio shows **Access off** once the host has confirmed it. Every client is dropped at once, and no chat can reach Studio until you allow access again.
- If the host does not confirm it, the sheet shows **Access unknown** and **Disconnect** stays. Choose it again. Without open access it changes nothing.
- When the time is over, the button shows **Access expired**.
- After you quit and reopen Studio, open **ChatGPT Voice** once. Until then the button does not know whether access from before is still open. The same holds for access that you opened in a terminal.
- Running and queued work continues. Stop or discard it in the task.

### If status works but a task does not start

Check the local ChatGPT conversation for a request to approve the action. A client can read status while its approval rules prevent it from starting a worker. Review the project and request before approving. If the answer got lost, ask for the current status and check the task in Studio before trying again.

### See whether a status check reached Studio

`voice-inspect` prints the line of `voice-status` and adds `statusChecked` while access is open. It becomes `true` once Studio has answered a valid `task__status` call through this access, even if the list of tasks was empty.

- It is about the past. It does not show who called, whether the answer arrived or whether anybody is connected now. Any local program can use open access, so it does not prove that ChatGPT did. It says nothing about audio.
- Connecting, listing the tools, `task__wait`, a refused call, the commands above and an agent from `settings.json` do not count.
- It starts as `false` each time you open access. It never extends access, and Studio writes it neither to disk nor to the log.
- If the running host is older than this command, the exit code is 2 and nothing is printed to standard output. `voice-status` still works there.

### Limit access to one task

Open the task in Studio and choose **ChatGPT Voice**. If access is already active, disconnect it first. Check the title and task ID, then choose **Allow this task for 15 min** or [a longer time](#choose-how-long-access-lasts) beside it. Selecting a different task in Studio leaves access where you granted it.

Then choose **Open ChatGPT**. On a Mac it opens a new local chat with this draft.

> Check task status in Smithers Studio once now. For every follow-up about current status, check Studio once again. Use only that fresh result. In 30 words or fewer, name the project and say what needs attention. Skip IDs. Change nothing. Do not wait or promise updates.

You choose when to send the draft or use Voice. Studio leaves your microphone alone.

Switch back to Studio with the sheet open. Studio checks once for a [status request during the current grant](#see-whether-a-status-check-reached-studio). You can also choose **Refresh**. Match the answer to the project and task you selected. If you opened the sheet before the model was ready, select the ready model in **New work** and reopen the sheet.

To let ChatGPT start other tasks, disconnect first and open **ChatGPT Voice** from **New work**.

From a terminal, you can give access to one task with `voice-focus`.

```sh
bun --no-install src/main.ts voice-focus my-app opus "$(git -C /path/to/my-app rev-parse HEAD)" 1f0c2a9b-5d3e-4c1a-9b7f-2e6d8a4c0b13 2
```

- `TASK` is the task id alone, without `@`. `REVISION` is its current revision as a plain number. Once a model has finished with that revision, its [model request](MONITORING.md) in the host log names both.
- Access opens only if the task is on that repository, commit and model and still at that revision. If it changed, look at it again before you repeat the command.
- ChatGPT can read, wait for, follow up and stop this task. It can queue one message for it, and replace or discard that message. It can also [suggest a view](#ask-for-another-view) of it. It cannot start another one. Any other task looks to it like one that does not exist.
- Access stays with the task when you or ChatGPT change the request. `focus.revision` keeps the number that you opened it with.
- A new chat needs no task name. Its first `task__status` with `{}` shows the task in every state, also after you approved a branch and Studio created it. ChatGPT is then told the name and commit of the branch that Studio created, and that its current Git state is unknown.
- ChatGPT can say [how many files the change touches](#ask-how-many-files-changed). While the current revision has no change, it can name [an earlier one](#ask-what-is-on-record-after-a-failed-follow-up). Only access to one task tells it either.
- To choose another task or the whole repository, run `voice-close` first. Studio never widens access by itself.

## What ChatGPT can do

Ask “How’s it going?” for a snapshot. ChatGPT should check once and answer, even if Studio is still working. After you start, queue or correct a task, expect a short acknowledgement. The work can continue after the turn ends. Acceptance means that Studio recorded your request.

For a longer update, say “Wait for both changes and tell me what passed.” ChatGPT can wait across revisions. Studio answers each wait within about 25 seconds, so a long review can take several calls. Some clients finish the current call before listening again. Ending a wait leaves the task running. Studio cannot send a later update on its own.

| Tool | Use |
|---|---|
| `task__status` | Read the state of the tasks |
| `task__wait` | Wait up to 25 seconds until a task needs somebody. Studio answers every other tool meanwhile |
| `task__start` | Start a task from a complete description. Missing while access is limited to one task |
| `task__followup` | Add a message to the same task on the same model at once |
| `task__queue` | Keep one message until the running work is done, or [replace the one that waits](#now-or-after-that) |
| `task__unqueue` | Discard the queued message |
| `task__stop` | Stop a task |
| `task__suggest_view` | Suggest which parts of the task you see first. Only there while access is limited to one task |

- A follow-up replaces work that is still running. Unfinished edits are lost, and the new attempt builds on the last finished change with the whole request.
- A queued message leaves the running work alone. See [Now or after that](#now-or-after-that).
- After a lost reply, ChatGPT repeats the same call with the same key, and Studio acts on it only once. Keys end with access. After you open it again, let ChatGPT read the status before it repeats a request.
- A check proves less when the change edits its definition or the check did not get every changed file. Studio counts it as `definitionsChanged` and not as `passed`. ChatGPT is told [which of the two applies](VOICE-ATTACHMENT.md#when-a-pass-proves-less), or both, and to send you to the changed tests, check definitions and check log. It hears this before you approve a branch and also afterwards, because an approval proves nothing more.
- The built-in check only looks for merge markers. When it is the only check and it passed, ChatGPT is told to say exactly that, and that Studio did not run your project tests. The numbers in `checks` alone never prove that tests ran. To run your own, [add a project check](CHECKS.md).
- In [Cloud mode](CLOUD-DELEGATION.md#if-a-connection-drops), a wait ends early if Cloud pauses. ChatGPT can tell you that the current task needs attention. It cannot tell whether a job is waiting to start or a saved result needs confirmation. Check Studio and the sandbox before typing `RETRY` in the host terminal. This may start queued work across the workspace. ChatGPT cannot retry it for you.
- ChatGPT cannot start **Test proposal** in the Mac app, and its answers never include that result. You can [start a Cloud flow from Evidence](CLOUD-CHECK.md#start-from-the-mac-app). ChatGPT cannot start it or see tests you ran in your own checkout. With access to one task, it can read [a Cloud exit code you share](CLOUD-CHECK.md#share-a-result-with-chatgpt) for the current revision through `task__status`. [What each test covers](../README.md#what-each-test-covers)
- A required [Gemini review](NEON.md) can hold a queued message. In `reviews`, `independent` counts passes by a different provider. When present, `failed` and `noResult` each give a total and an independent count for the current candidate. A missing verdict can still be pending. A reviewer cannot approve a branch.
- A failed check and a check without a result are two different things, and so are checks and reviews. ChatGPT is told which of them it is, also when several apply. It cannot see why something failed, so it is told not to name a test or cause. Read the log in Studio for that. No result, for example after an interruption, is neither a pass nor a failure.
- After `voice-open`, it sees every task on that repository, commit and model, including those you started, and it can follow up or stop them. After `voice-focus`, it sees only the one task.
- After `voice-open`, a list of tasks leaves out those whose branch Studio has created. ChatGPT can still read such a task by its name. After `voice-focus`, `task__status` with `{}` always shows the one task.
- It has no tool that reads the text of a request, a queued message, a diff, a file, a log or your saved view. No tool can ask for a branch, approve one, change your view or change its own access.
- What you say goes to OpenAI, and so does every answer of these tools. An answer holds task ids, states, counts, digests and the commit. While access is limited to one task, the counts include [how many files changed](#ask-how-many-files-changed), or the revision number and the counts of [an earlier change](#ask-what-is-on-record-after-a-failed-follow-up). For a queued message it holds only an id and whether the message is held. For the last message that left the queue it holds [an id, what happened and a revision number](#ask-what-became-of-a-queued-message). Once Studio has created a branch, it also holds the branch name, which contains words of the request.

### Now or after that

While a model works on a task, say which of these you mean.

| You say | ChatGPT uses | Running work |
|---|---|---|
| “No, keep the old links working.” | `task__followup` | Replaced at once |
| “After that, add a test.” | `task__queue` | Goes on. The message waits for a change that passes the required checks and reviews |
| “Instead of the queued test, update the changelog after this.” | `task__queue` with a `ticket` | Goes on. The new message takes the place of the queued one |
| “Forget the test.” | `task__unqueue` | Goes on. The queued message is discarded |

- Studio can handle other requests while a wait is open. How quickly ChatGPT sends them depends on your client. If ChatGPT cancels its wait to listen to you, only the wait ends and the work goes on. [More about waits](VOICE-ATTACHMENT.md#limits)
- A queued message starts by itself only if the running work ends with a change and every required check and review has passed. It builds on that change, and the task gets its next revision.
- After anything else, Studio holds the message and never starts it by itself. That covers a failure, a stop, a check that [proves less](#what-chatgpt-can-do), an outcome that Studio cannot prove, a new commit in your repository and a model that is no longer offered. ChatGPT is told to tell you. Decide whether to discard the message, then say what should happen next.
- One task holds one queued message. Until it has started or been discarded, Studio refuses a second one, a follow-up, a changed request, a repeated check and a request for a branch. You can always stop the work.
- To replace the queued message, ask for exactly that and say the whole new message. ChatGPT cannot read the old one, so it cannot add to it. Studio swaps the two in one step. If it refuses, the old message stays as it was.
- ChatGPT names the message to replace by its ticket from the status. If that message has started, is held, is gone or was already replaced, nothing changes. ChatGPT is told to tell you, and not to try the newer message or discard anything by itself.
- If the work finished just before your message arrived, nothing is queued. ChatGPT should check the status and ask before turning the message into an immediate follow-up. That would start another revision.
- If the message has already started, it can no longer be discarded. Stop the task or correct it.
- A message that Studio accepted stays in Studio when the conversation or access ends. You see its words in the task and can discard it there.

### If the request is full

Your request and all its follow-ups share 16,384 UTF-8 bytes. Each follow-up adds a 13-byte separator. An emoji can take several bytes. When space runs low, ask ChatGPT how much room is left.

- **Shorten the follow-up.** Ask ChatGPT to show you the exact shorter text and wait for your approval before sending it.
- **Shorten the whole request.** If even a short message won’t fit, choose **Edit request** when available. Let any work you want to keep finish first. Editing replaces running work.
- **Check the queue.** If Studio refuses a replacement, the original message may still run. Discard it only if you no longer want it.

### If a stopped task holds your message

1. Choose **Use in draft** if offered. Otherwise choose **Copy** before removing the message, then **Edit request** and paste the words.
2. Check the text. Saving a draft sends nothing.
3. If you want to submit a correction, remove the held copy before choosing **Review correction**.

### Ask what became of a queued message

Ask “Did the message that I queued start?” ChatGPT can compare two answers from Studio. This works with both kinds of access.

When Studio accepts a queued message, the answer holds its ticket. After a replacement, this is the ticket of the new message.

```json
{ "outcome": "accepted", "task": "1f0c2a9b@2", "ticket": "7d3b91c4" }
```

Once a message has left the queue, the status and wait tools can return this field for its task.

```json
{
  "lastQueue": { "id": "7d3b91c4", "outcome": "advanced", "revision": 2 }
}
```

| `outcome` | What happened to that message |
|---|---|
| `advanced` | Studio made the next revision from it, which is revision 3 here. This does not prove that the model received it or finished the work |
| `discarded` | You or ChatGPT removed it. It never ran |
| `replaced` | Another message took its place. It never ran |

- `revision` is the one in which the message waited, not the one that it made.
- `queued` shows the message that is there now, and both fields can appear together. A held message has not left, so it stays in `queued`.
- Studio keeps only the latest departure of each task, also across a restart. If the ticket matches neither `queued.id` nor `lastQueue.id`, nobody can tell from the status what happened. ChatGPT is told to ask you then. It must not conclude from a newer revision that the message ran, and it must not send it again on its own.
- Studio leaves out what it cannot prove. Messages that left before you installed this version have no record. If an accepted answer has no `ticket`, the message is queued all the same.
- A repeat with the same key returns the same ticket, even if the message has left since. It does not show that the message still waits.
- Neither field holds words of the message. Agents from `settings.json` get neither.

### Ask how many files changed

With [access to one task](#limit-access-to-one-task), ask “How many files changed overall? Did anything get deleted? Which checks ran?” The status and wait tools can return this field.

```json
{
  "changedFiles": { "total": 5, "added": 1, "modified": 4, "deleted": 0 }
}
```

The counts compare the whole change across all revisions with the starting commit. Studio counts entries in the file list saved with the candidate. The field contains no filenames, paths or code. Open **Changes** in Studio to read the patch and **Evidence** to check the result.

Studio leaves out the counts when there is no finished candidate or its file list is missing or inconsistent. A request naming an older revision also gets no counts. If a queued message started during a wait, ask for the current status again once work finishes. Repository-wide access and agents from `settings.json` never get these counts.

### Ask what is on record after a failed follow-up

A follow-up can fail or be stopped after an earlier revision already made a change. With [access to one task](#limit-access-to-one-task), ask “That failed. What can we build on?” While the current revision has no change of its own, the status and wait tools can return this field.

```json
{
  "task": "1f0c2a9b@3",
  "candidate": null,
  "priorChange": { "revision": 1, "changedFiles": { "total": 5, "added": 1, "modified": 4, "deleted": 0 } }
}
```

Here revision 3 is the current one and has no change. Revision 1 made the change that new work on this task starts from. Its counts compare it with the starting commit. ChatGPT also hears what that means now.

| The current work | What `nextStep` adds |
|---|---|
| Failed | This revision has no change, and a new follow-up can build on the earlier one |
| Failed as `reference_incomplete` | This revision has no change, and you have to [edit the references](#if-the-request-leaves-out-changed-files) |
| Failed because of another reference | This revision has no change, and you have to [correct the request](#if-a-reference-does-not-hold) |
| Was stopped | This revision has no confirmed result, and a new attempt can build on the earlier one. A stopped task takes no follow-up, so change the request in Studio |
| Is starting or running | This revision has no confirmed result. A follow-up would replace this work and can build on the earlier change |
| Is stopping, or ended in a way that nobody can prove | This revision has no confirmed result, and an earlier change is on record. ChatGPT gets no advice to build on it |

- `priorChange` is a record. It does not say that the earlier change passed its checks, was approved or is in a branch. It says nothing about whether the current work will succeed.
- Studio reads only the saved list of files for it, not the patch or Git. If Git no longer holds the files themselves, new work can still fail to start from that change.
- The revision number comes from the saved evidence. Studio never works it out from the current number, and several failed attempts can lie between the two.
- A missing field does not mean that a change was lost. Studio leaves it out when there was no earlier change, when it cannot confirm one and when the request names an older revision. ChatGPT is told not to guess then.
- It never appears together with the counts of a current change.
- Repository-wide access and agents from `settings.json` never get this field. If a follow-up fails there after an earlier change, they hear only that this revision has no change. If a reference caused the failure, they also hear that you have to edit the request.

#### If the request leaves out changed files

A request with [source references](CONTEXT.md#what-a-correction-can-reach) must reference every file of the earlier change. Otherwise the work ends as `reference_incomplete` before a model starts. A follow-up keeps the same references, so ChatGPT is told not to send one and to send you to Studio instead.

1. If a queued message is held, decide about it first. Studio takes no edited request while it is there.
2. Choose **Edit references** and review the whole request. Studio shows this button only for this failure.
3. Reference every file of the earlier change, or remove every reference. If the earlier change added a file, only removing them all works, because no reference can name that file.

Without references, the model can receive every file that your settings approve. Check that scope before you send the request.

#### If a reference does not hold

One reference that Studio cannot use also ends the work before a model starts. A follow-up cannot change it, so ChatGPT is told to send you to the full request in Studio. If a queued message is held, decide about it first.

| `problem` | The reference | What you can do |
|---|---|---|
| `bad_reference` | Cannot be read | Remove it, or insert it again from the source reader |
| `reference_repository` | Names another repository | Remove it, or reference a file from this repository |
| `reference_moved` | Names another commit than the one this task starts from | Remove it, or insert it again from the source reader |
| `reference_denied` | Names a path that your settings do not allow | Remove it, or reference an allowed file |
| `reference_missing` | Names a file that the starting commit does not have | Remove it, or reference a file from that commit |
| `reference_line` | Names a line that its file does not have | Remove it, or insert it again from the source reader |

If you remove the last reference, the model can receive every file that your settings approve.

### Ask for another view

While access is [limited to one task](#limit-access-to-one-task), ChatGPT can suggest what you see of that task and in which order. Say that you mean the view.

| You say | ChatGPT sends as `blocks` |
|---|---|
| “Suggest a view with changes first, then checks.” | `changes,proofs,evidence,runs,request` |
| “Suggest a view with only checks and changes.” | `proofs,changes` |

- Open **Work** if hidden, then **Needs you**. Choose the task marked **View suggestion** and open **My view**.
- Try **Preview** on the Mac or **Preview suggestion** in the browser. Only **Use view** saves the suggestion. **Dismiss** keeps your current view. You can also reorder the view yourself.
- A suggestion never stops, restarts or changes work, and you can ask for one while a model works. A follow-up does replace running work. If ChatGPT starts to send your wish as one, say “only suggest a view, do not change the task”.
- `blocks` holds one to seven different names from `request`, `branch`, `runs`, `proofs`, `changes`, `evidence` and `activity`. Studio shows `proofs` as Checks. A name that is left out is not in the view.
- ChatGPT cannot see your draft, preview or saved view, so tell it what to keep.
- One suggestion waits at a time. Until you use or dismiss it, Studio refuses another one as `busy`.
- If the task changed since ChatGPT last looked, the suggestion is refused as `stale_subject`. ChatGPT reads the status and can suggest it again. One that already waits stays with the task through later revisions.

## When access ends

Access ends at the first of these, and every connection is dropped.

- The time that you chose has passed, 60 minutes at most.
- You choose **Disconnect** or run `voice-close`. The end of a conversation [does not count](#end-access-when-you-are-done).
- The host stops or crashes. Access is never written to disk, so a new host always starts without it.
- The current commit of the repository changes, or Studio cannot read the repository.
- The model becomes unavailable. A configured alternate does not take its place here. Open access for the alternate instead.
- Access is limited to one task, and you move that task to another model or Studio cannot read it.

Access that ended stays closed, even if the old commit, model or task comes back. To change anything, close it and open it again. Tasks that Studio already accepted continue.

`voice-mcp` exits when access ends, so ChatGPT has to start the server again after you open new access. Start a new chat for that. When we closed and reopened access with the ChatGPT app's own client, chats from before failed 4 of 4 times. New chats worked 4 of 4 times without a restart of the app.

## Check it yourself

Studio's own tests use a stand-in for ChatGPT. They never open the ChatGPT app, use a microphone or send audio, so they cannot show that a spoken request arrives. Only you can check that, with your own account and your own voice.

### Without a microphone

This optional check sends one status request through the registered server, the way ChatGPT does. It starts no task, opens no app and uses no audio. Open access first, then run it from `studio/host`. Add `--home PATH` at the end if you use another private folder.

```sh
{
  printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"self-check","version":"1"}}}' \
    '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"task__status","arguments":{}}}'
  sleep 5
} | bun --no-install src/main.ts voice-mcp
```

It prints two lines. The second one holds your tasks, or an empty list. `voice-inspect` then shows `"statusChecked":true`. This proves the path from the server to Studio. It proves nothing about ChatGPT, its registration or your microphone.

**Disconnect and allow access again before the live check.** Otherwise this request already counts as the status check.

### With your voice

Use a project without secrets. What you say and what the tools answer goes to OpenAI.

| Do this | Expect this | If not |
|---|---|---|
| 1. Run `codex mcp list` | `smithers-studio` is there | [Register Studio](#register-studio-once) |
| 2. In Studio, open **ChatGPT Voice** and allow 15 minutes | **Access active** and about 15 min left | Choose **Refresh**. If it stays unknown, disconnect |
| 3. Choose **Open ChatGPT** and start Voice in the new chat | macOS may ask about the microphone for ChatGPT, not for Studio | Look under System Settings › Privacy & Security › Microphone. If there is no Voice, your app or plan may not offer it |
| 4. Say “Use Smithers Studio to check task status. Change nothing.” | You hear the project that you allowed | Look in the chat for a request to approve the tool. Then try a new chat |
| 5. Return to Studio | **Studio handled a status check after you allowed access** | Choose **Refresh**. If it says **No status check**, the spoken request did not reach Studio |
| 6. End Voice and close the chat | Studio still shows active access and the time left | |
| 7. Choose **Disconnect** | **Access off** | Choose it again until Studio confirms it |
| 8. Ask for the status in the same chat once more | ChatGPT cannot reach Studio | Run `voice-status`. If `active` is `true`, run `voice-close` |

A complete spoken session means that all eight steps went as expected, with your own voice. Voice stays experimental until we have verified one.

Steps 4 and 5 count only together. Studio cannot tell who asked, and ChatGPT can answer without Studio. Write down the date, the versions of macOS, ChatGPT and Studio, and the steps that failed. One pass says nothing about a later version of ChatGPT.

## Limits

- Studio cannot see whether a conversation is open, whether the microphone works or whether you heard an answer.
- Only ChatGPT desktop tasks that support local MCP servers can use this. OpenAI decides which ones do, and other ChatGPT apps cannot reach your computer this way.
- The microphone inside Studio is separate. It writes into your draft and is not ChatGPT voice. That dictation is [experimental too](../mac/README.md#not-verified).
- Every program that runs as you can run `voice-open` and `voice-focus`, just as it can read your other private files. Do not give an agent an unrestricted shell on this account if it must not be able to do that.

## In the host log

`logs/host.jsonl` records these events and names no repository, model, commit or task in them.

| Event | Meaning |
|---|---|
| `voice.opened` | You opened access |
| `voice.connected`, `voice.disconnected` | A client came or left. `code` is `closed`, `revoked`, `expired` or `too_large` |
| `voice.ended` | Access ended. `code` is `closed`, `expired`, `host_stopped`, `head_moved`, `repository_unavailable`, `model_unavailable` or `task_unavailable` |

[`src/voice-session.ts`](src/voice-session.ts) holds the rules and [`src/voice-client.ts`](src/voice-client.ts) the command line side.
