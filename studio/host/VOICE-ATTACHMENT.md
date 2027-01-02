# Talk to running work

An agent client that you already use can hand work to Studio and keep steering it while a model works. If that client has a voice mode, the conversation can be spoken. Studio sees only the tool calls and never your audio.

**Not verified:** We have not tested a ChatGPT or Codex app in voice mode with this server. The client must be able to start a local MCP server over standard input and output, and it must offer those tools while you speak. Try it with typed messages first. If the tools are missing in voice mode, that client cannot do this yet. Studio offers no remote MCP address, so a client that only accepts a URL cannot connect. Do not publish the socket through a tunnel.

## Turn it on

`followup`, `queue` and `unqueue` are three permissions of their own. No other permission includes them and none of them includes another, so an agent gets each one only when you add its word. With both `queue` and `unqueue`, an agent can also replace a queued message.

1. Add an agent to `settings.json`. `repository` and `model` are ids from the same file.

```json
"agents": [
  { "id": "voice", "name": "Voice client", "repository": "my-app", "model": "opus", "may": ["start", "followup", "queue", "unqueue", "stop"], "hours": 8 }
]
```

2. Restart the host. It reads the file only when it starts.
3. Register the command in your client. This is the form for the Codex CLI, run from `studio/host`. Absolute paths matter, because an app does not see the `PATH` of your terminal.

```sh
codex mcp add studio -- "$(command -v bun)" "$PWD/src/main.ts" mcp voice
```

Other clients ask for the same command and arguments in their MCP settings. If your host uses another folder, add `--home PATH` at the end. Let a tool call take at least 30 seconds, because `task__wait` can use 25.

4. Ask the client to list its Studio tools. With the settings above it has `task__status`, `task__wait`, `task__start`, `task__followup`, `task__queue`, `task__unqueue` and `task__stop`, and nothing else.

## What each word in `may` allows

| Permission | Tool | Allows |
|---|---|---|
| Always | `task__status` `task__wait` | Read phase, checks, problem codes, the created branch and whether a message is queued |
| `text` | `task__text` | Read the whole current request and the latest note of the model. A queued message is not part of the request until it starts |
| `start` | `task__start` | Start a task |
| `followup` | `task__followup` | Add a message to a request at once |
| `queue` | `task__queue` | Keep one message until the running work is done |
| `unqueue` | `task__unqueue` | Discard a queued message, also one from you |
| `queue` and `unqueue` together | `task__queue` with `ticket` | [Replace a queued message](#replace-a-queued-message) in one step, also one from you |
| `revise` | `task__revise` | Replace a whole request |
| `stop` | `task__stop` | Stop running work |
| `recheck` | `task__recheck` | Repeat failed or missing checks |
| `propose` | `task__propose` | Ask you for a branch |

- Every tool is limited to one repository, its commit at the time of connecting, and one model. This includes tasks that you started there yourself. After you commit, reconnect the client.
- `task__status` with `{}` lists those tasks, 20 at a time. To read the next page, the client passes `next` as `after`. The list leaves out tasks whose branch Studio has created, so the client has to name such a task. With [ChatGPT access to one task](CHATGPT.md#limit-access-to-one-task), `{}` always shows that task.
- No tool can approve a branch, whatever anyone says in the conversation. You do that in Studio.
- No word in `may` lets an agent suggest a view of a task. `task__suggest_view` exists only in [ChatGPT access to one task](CHATGPT.md#ask-for-another-view).
- No word in `may` tells an agent how many files a change touches. That too comes only with [ChatGPT access to one task](CHATGPT.md#ask-how-many-files-changed). The same holds for `priorChange`, the record of [an earlier change](CHATGPT.md#ask-what-is-on-record-after-a-failed-follow-up).
- No word in `may` tells an agent what became of a message that left the queue. `ticket` in an accepted answer and `lastQueue` in a status come only with [ChatGPT access](CHATGPT.md#ask-what-became-of-a-queued-message), to one task or to all of them.
- Give `text` only if the client should read requests back. What a tool returns goes to the provider of your client. Without `text`, that still includes the branch name, which holds words of the request.
- Access ends `hours` after the host started. To end it sooner, remove the agent and restart the host. Accepted work continues, and you can stop it in Studio.

## What a follow-up does

The client sends only the new message. The host adds it to the full request and starts a new revision.

```
Make project slugs unique.

Follow-up:
Keep the old links working.
```

- It works while a model is working. That attempt is interrupted, and a new one starts with the longer request. Edits that the interrupted attempt had not finished are lost.
- It also works when a change is ready for review or a check failed. The new attempt then builds on the last finished change.
- If the new attempt fails, `nextStep` says “This revision has no change.” That is only about the current revision. It does not say that an earlier change was lost, and it does not confirm one either. Look at the task in Studio. “There is no change.” appears only when no earlier revision had one.
- It is refused after a stop, while you decide about a branch and after you approved one. Continue in Studio or start another task.
- It is also refused while a [message is queued](#what-a-queued-message-does). Discard that one first.
- Repository, commit and model stay the same. A follow-up cannot widen the files that your settings allow.
- The whole request, with every follow-up, may hold 16 KiB.
- The answer names the new revision and never repeats the earlier request.

`task` is the name from the last answer, such as `1f0c2a9b@1`. The part after `@` is the revision that the client saw. If you or another client changed the task since then, the follow-up is refused as `stale_subject` and nothing changes. The client reads the status and decides again.

`key` is a new name for each new message. After a lost reply, the client repeats the same call with the same key, and the message is added only once. The same key with other words is refused as `identity_conflict`. A change to the agent's settings starts a new set of keys, so settle open calls first.

## What a queued message does

`task__queue` is for “after that”. It keeps one message in the task and changes nothing else. The work goes on, and the answer repeats the current task name.

| How the running work ends | The message |
|---|---|
| With a change, and every required check and review passed | Starts by itself, once, as the next revision. It is added to the request like a follow-up and builds on that change |
| In any other way, such as a failure, a stop, a weaker pass or an unknown outcome, or after a new commit in the repository | Is held. It never starts by itself, not even after a restart |

- `queued` is in the status only while a message waits, as `{"id":"<ticket>","held":false}`. No tool returns its words. You see them in Studio.
- A task holds one queued message. Until it starts or is discarded, a second one and every other change except a stop is refused as `queue_pending`. Only a client with both permissions can [replace it](#replace-a-queued-message).
- To discard it, the client calls `task__unqueue` with `queued.id` as `ticket`. The running work goes on. If that message has started, is gone or was replaced, the call is refused as `stale_subject` and nothing is discarded.
- `task__queue` works only while a model, a check or a review is running and nothing has failed. If the work ended just before, it is refused as `nothing_running`. Studio never turns the message into a follow-up. The client reads the status and decides.
- The message has the same limits as a follow-up. The joined request may hold 16 KiB, and a message cannot change which source the model receives.
- An accepted message stays when the client disconnects or its access ends.
- A repeat with the same key gets the first answer, also after the message has started or was discarded.
- For an agent from `settings.json`, a missing `queued` says only that no message waits now. Together with a newer revision it still does not prove that the message started, because you can discard it and change the task yourself. The client should ask you before it sends the message again.

When a message is held, `nextStep` tells the client to ask you. After the discard, the status says what is possible, for example a follow-up that says what to correct.

### Replace a queued message

With both `queue` and `unqueue`, `task__queue` takes one more argument, `ticket`. It is the `queued.id` from the status. `text` is then the whole new message, and Studio puts it in the place of the old one in one step. Without `ticket`, the call works as before.

```json
{ "name": "task__queue", "arguments": { "key": "slugs-next-2", "task": "1f0c2a9b@2", "text": "Update the changelog.", "ticket": "7d3b91c4" } }
```

- The answer is the same as for any queued message. The running work goes on, the task keeps its name, and the new message gets its own id. The client reads the status to learn it.
- Every rule for a queued message applies to the new one. If Studio refuses it for any reason, the old message, its id and the work stay as they were.
- If the message has started, is held, is gone or was already replaced, the call is refused as `stale_subject`. A held message can only be discarded.
- A repeat with the same key and the same old ticket gets the first answer. The same key with another ticket, or without one, is refused as `identity_conflict`.
- A client with only one of the two permissions does not see `ticket`. If it sends one anyway, the call is refused.

The client is told to replace a message only when you explicitly ask for it, and to ask you if the new text is not complete. It cannot read the old words, so it must not merge anything. After a refusal it tells you, and it neither tries a newer ticket nor discards a message by itself. Studio cannot check what you said. It checks only the ticket, the permissions and the state of the task.

## When a pass proves less

A check can pass and still prove less than usual. `nextStep` in `task__status` and `task__wait` then says why.

| What happened | `nextStep` says |
|---|---|
| A test, a script, config or a file that the command names was changed and sent to the check | “the change also edits what a check uses to judge the result” |
| The check did not get every changed file | “some changed files were left out of a check” |
| Both, for one check or for several together | Both, joined by “and” |
| Studio cannot tell for certain | “the change edits its definition or it did not get every changed file” |

- The client is always told to send you to the changed tests, check definitions and check log in Studio. As long as you can still approve a branch, it is told that you should look before you do.
- An approval does not turn a weaker pass into a full one. The client hears the same reason while you decide, while Studio creates the branch and after that.
- For a created branch, `nextStep` says “Nothing is left to do” only if every required check and review passed in full, and not if the [built-in check](CHATGPT.md#what-chatgpt-can-do) was the only one. It also says that the current Git state of the branch is unknown, because Studio does not look at it again.
- Studio works the reason out from the sealed list of changed files and the exact command that you approved. It does not read the log for this, and the answer is the same after a reconnect or a restart.
- The words are fixed. They never name a file, a check or a command. The check log does.
- Studio recognises tests, scripts and config by their path, so the first reason does not say which kind of file it was.
- A changed test that was not sent counts only as left out, because the check cannot have used it. The log mentions both reasons in that case.

## A short conversation

This example uses an agent from `settings.json`. The answers show the fields that Studio returns.

[ChatGPT access](CHATGPT.md#what-chatgpt-can-do) uses the same wait mechanism. Its instructions ask for a quick acknowledgement after a request and a single status read for a progress question. A person can still ask ChatGPT to wait for a result. These instructions guide the client. They give it no new permissions.

> **You:** In my app, make project slugs unique.

```json
{ "name": "task__start", "arguments": { "key": "slugs-start-1", "text": "Make project slugs unique." } }
```

```json
{ "outcome": "accepted", "task": "1f0c2a9b@1" }
```

> **Client:** Studio has the task.
>
> **You:** How is it going?

```json
{ "name": "task__status", "arguments": { "task": "1f0c2a9b@1" } }
```

```json
{
  "repo": "my-app", "base": "0123456789abcdef0123456789abcdef01234567", "route": "opus",
  "tasks": [{
    "task": "1f0c2a9b@1", "phase": "working",
    "nextStep": "The model is working. Call task__wait. To correct this work now, call task__followup, which replaces it. To add something after this work, call task__queue.",
    "blocked": "busy", "problem": null, "candidate": null,
    "checks": { "required": 0, "passed": 0, "definitionsChanged": 0 },
    "reviews": { "passed": 0, "independent": 0 },
    "failures": 0, "created": null
  }],
  "next": null
}
```

> **Client:** The model is still working. There is no change to look at yet.
>
> **You:** Also keep the old links working.

```json
{ "name": "task__followup", "arguments": { "key": "slugs-links-1", "task": "1f0c2a9b@1", "text": "Keep the old links working." } }
```

```json
{ "outcome": "accepted", "task": "1f0c2a9b@2" }
```

> **Client:** Added. The work started again with both requests.
>
> **You:** After that, write a test for it.

```json
{ "name": "task__queue", "arguments": { "key": "slugs-test-1", "task": "1f0c2a9b@2", "text": "Write a test for it." } }
```

```json
{ "outcome": "accepted", "task": "1f0c2a9b@2" }
```

> **Client:** Queued. It starts by itself if this work passes its checks.

Later, `task__wait` returns `1f0c2a9b@3` in the phase `review` and without `queued`. Nobody else changed the task in this example, so the message has started and that work is done as well.

> **You:** Looks good, create the branch.
>
> **Client:** I can't approve that. Open the task in Studio, look at the change and choose **Create branch…** there.

`accepted` means that the message is recorded. It does not mean that the work is done or correct.

## Limits

- One connection handles one call after the other, except for one open `task__wait`. While it is open, a status, a follow-up, a queued message or a stop is answered at once, and changes keep the order in which they were sent. The wait stays with the task and answers when the task needs somebody.
- Only one wait can be open. Another one returns the status at once.
- A client can end its wait with `notifications/cancelled` and the exact request id. It gets no answer to it, and the work goes on. No other call can be cancelled. To stop work, the client calls `task__stop`.
- Studio cannot make a client send a call while another one is open. If yours waits for each answer first, what you say during a wait can still arrive up to 25 seconds later. Let such a client use `task__status` in a live conversation.
- Studio does not call the client. The client learns about a finished change when it asks.
- [`voice-inspect`](CHATGPT.md#see-whether-a-status-check-reached-studio) covers only ChatGPT access. A status that an agent from `settings.json` reads does not show there.
- Studio cannot tell whether the client understood you. The task in Studio shows the exact request that the model received.
