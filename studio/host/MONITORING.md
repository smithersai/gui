# Model requests in the host log

The host writes one `model.request` line to `logs/host.jsonl` when a call to a model client ends. The line says which model was asked, which one was proven to answer, how long it took and whether the prompt may have left. [`src/monitor.ts`](src/monitor.ts) defines the fields and [`src/enact.ts`](src/enact.ts) fills them.

```sh
grep '"model.request"' "$HOME/Library/Application Support/Smithers Studio/logs/host.jsonl"
```

On Linux the folder is `~/.local/share/smithers-studio`.

An alternate that took over looks like this. Each entry is one line in the file.

```json
{"at":1767000004000,"event":"model.request","task":"t1","run":"a1","revision":1,"role":"builder","requestedRoute":"opus","selectedRoute":"opus","model":"claude-opus-5-6","effort":"xhigh","outcome":"not_sent","code":"client_failed","ms":812}
{"at":1767000093000,"event":"model.request","task":"t1","run":"a1","revision":1,"role":"alternate","requestedRoute":"opus","selectedRoute":"opus-second","reason":"client_failed","model":"claude-opus-5-6","effort":"high","servedModel":"claude-opus-5-6","servedEffort":"high","outcome":"answered","ms":88954}
```

## Fields

| Field | Meaning |
|---|---|
| `task`, `run`, `revision` | The launch that made the request |
| `role` | `builder` for the route that the task names, `alternate` for one that took over, `reviewer` for a review |
| `requestedRoute` | The model entry that the task or the review names, by its `id` in `settings.json` |
| `selectedRoute` | The entry that this request went to |
| `reason` | Only for an alternate. The code that ruled out the requested route |
| `model`, `effort` | What this request asked of `selectedRoute` |
| `servedModel`, `servedEffort` | What the client proved. Both are present when `outcome` is `answered`, and neither is otherwise |
| `outcome`, `code` | How the request ended. `answered` has no code |
| `ms` | Time from the call to the client until it returned, including its account and catalog checks |

`at` is the time when the request ended, so it started about `ms` earlier.

## Outcomes

| Outcome | What is known | Did the prompt leave? |
|---|---|---|
| `answered` | An answer came back, and its model and effort equal the approved route | Yes |
| `not_sent` | The call ended before the prompt was handed over for sending. `code` says what stopped it | No |
| `lost` | The client was started with the prompt and gave no accepted answer | Not known |
| `rejected` | The client returned an answer and the host did not accept it | Assume that it did |
| `unknown` | The client failed after it was admitted and did not say how far it got | Not known |

- `answered` is about the service only. The launch can still fail, for example with `bad_reply` or `bad_review`.
- `lost` with `model_mismatch`, `effort_mismatch` or `effort_unproven` means that the client adapter stopped on that evidence itself.
- `rejected` with `cancelled` means that the answer came after a stop. The host did not compare it with the route, so the line names no served model.
- The host never treats `lost` or `unknown` as permission to send again.

## Read it with the launch

`launch.started`, `model.request` and `launch.ended` share `run`. The outcome of the launch decides what happens to the task. The request only explains it.

| What the run shows | Meaning |
|---|---|
| `launch.started` alone | It is still running, or the host was killed. After a restart, `launch.reconciled` follows once the outcome is settled |
| An attempt or review that ended without a request | It stopped before any client was called. The code in `launch.ended` says why |
| Several requests | Each one before the last was `not_sent`. No request follows one that may have been sent |
| An `alternate` without a `builder` line | The requested route had no client, so `reason` is `route_unavailable` |

After a crash the host settles a cut-off launch only when a complete process listing shows that nothing of it is left. Each look that settles nothing writes one `inspect.waiting` line. It names no run, because one look covers all of them. The launch stays unknown, and the host looks again two seconds later, for about 150 looks. A restart begins anew.

| `code` in `inspect.waiting` | Meaning |
|---|---|
| `process_left` | A process of the earlier host still runs in this workspace |
| `process_list_timed_out` | The listing gave no answer within a minute and was ended |
| `process_list_failed` | The listing could not start or ended with an error |

`ms` in `inspect.waiting` and in `launch.reconciled` is the time that the process listing took. A large value means that the computer was busy, and the task was on hold for at least that long.

A Codex failure ends its launch as `worker_failed`. The request holds the client's own code, such as `account_unavailable`. If that failure comes after admission and before sending, the launch still ends as `unknown` while the request says `not_sent`.

## Limits

- No line reports tokens or cost.
- The proof is what each adapter accepts. For Codex the service confirms the model, and the effort is the setting that the client reported when it started. For Claude Code both come from the client's own messages.
- Account checks that send no prompt are not requests. Their failures are `fault` lines.
- A missing line proves nothing. The log drops lines when the disk is full, and it keeps two files of at most 4 MiB each.
- Prompts, answers, source, paths, accounts, logins and session ids are not fields of this event. Other fields are ignored, and a value that does not have the form of a name or code is written as `withheld`.
- A log that fails never changes a request, an alternate or a launch.
