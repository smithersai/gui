# Talk to running work

An agent client that you already use can hand work to Studio and keep steering it while a model works. If that client has a voice mode, the conversation can be spoken. Studio sees only the tool calls and never your audio.

**Not verified:** We have not tested a ChatGPT or Codex app in voice mode with this server. The client must be able to start a local MCP server over standard input and output, and it must offer those tools while you speak. Try it with typed messages first. If the tools are missing in voice mode, that client cannot do this yet. Studio offers no remote MCP address, so a client that only accepts a URL cannot connect. Do not publish the socket through a tunnel.

## Turn it on

`followup` is a permission of its own. No other permission includes it, and an agent that already has all the others does not get it until you add the word.

1. Add an agent to `settings.json`. `repository` and `model` are ids from the same file.

```json
"agents": [
  { "id": "voice", "name": "Voice client", "repository": "my-app", "model": "opus", "may": ["start", "followup", "stop"], "hours": 8 }
]
```

2. Restart the host. It reads the file only when it starts.
3. Register the command in your client. This is the form for the Codex CLI, run from `studio/host`. Absolute paths matter, because an app does not see the `PATH` of your terminal.

```sh
codex mcp add studio -- "$(command -v bun)" "$PWD/src/main.ts" mcp voice
```

Other clients ask for the same command and arguments in their MCP settings. If your host uses another folder, add `--home PATH` at the end. Let a tool call take at least 30 seconds, because `task__wait` can use 25.

4. Ask the client to list its Studio tools. With the settings above it has `task__status`, `task__wait`, `task__start`, `task__followup` and `task__stop`, and nothing else.

## What each word in `may` allows

| Permission | Tool | Allows |
|---|---|---|
| Always | `task__status` `task__wait` | Read phase, checks, problem codes and the created branch |
| `text` | `task__text` | Read the whole current request and the latest note of the model |
| `start` | `task__start` | Start a task |
| `followup` | `task__followup` | Add a message to a request |
| `revise` | `task__revise` | Replace a whole request |
| `stop` | `task__stop` | Stop running work |
| `recheck` | `task__recheck` | Repeat failed or missing checks |
| `propose` | `task__propose` | Ask you for a branch |

- Every tool is limited to one repository, its commit at the time of connecting, and one model. This includes tasks that you started there yourself. After you commit, reconnect the client.
- No tool can approve a branch, whatever anyone says in the conversation. You do that in Studio.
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
- It is refused after a stop, while you decide about a branch and after you approved one. Continue in Studio or start another task.
- Repository, commit and model stay the same. A follow-up cannot widen the files that your settings allow.
- The whole request, with every follow-up, may hold 16 KiB.
- The answer names the new revision and never repeats the earlier request.

`task` is the name from the last answer, such as `1f0c2a9b@1`. The part after `@` is the revision that the client saw. If you or another client changed the task since then, the follow-up is refused as `stale_subject` and nothing changes. The client reads the status and decides again.

`key` is a new name for each new message. After a lost reply, the client repeats the same call with the same key, and the message is added only once. The same key with other words is refused as `identity_conflict`. A change to the agent's settings starts a new set of keys, so settle open calls first.

## A short conversation

The words are an example. The answers show the fields that Studio returns.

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
    "nextStep": "The model is working. Call task__wait. To add something to the request, call task__followup.",
    "blocked": null, "problem": null, "candidate": null,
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
> **You:** Looks good, create the branch.
>
> **Client:** I can't approve that. Open the task in Studio, look at the change and choose **Create branch…** there.

`accepted` means that the message is recorded. It does not mean that the work is done or correct.

## Limits

- One connection answers one call at a time. A follow-up sent during `task__wait` is read when that wait ends, up to 25 seconds later. In a live conversation, let the client use `task__status` when you ask and `task__wait` only when you have nothing to add.
- Studio does not call the client. The client learns about a finished change when it asks.
- Studio cannot tell whether the client understood you. The task in Studio shows the exact request that the model received.
