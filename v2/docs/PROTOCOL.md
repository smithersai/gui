# Wire protocol, version 1

One WebSocket connects a client (Mac app, iPhone app, browser) to a host. The host is local or in Smithers Cloud, and the client cannot tell the difference. Text frames are JSON. Binary frames carry terminal bytes and sound.

The host owns the truth. A client holds a projection, unsent drafts and scroll positions.

## Objects

| Table | What one row is | Fields |
|---|---|---|
| `space` | A folder with one conversation | `name` `folder` `branch` `at` |
| `item` | One entry in a conversation or in a step's own log | `scope` `n` `kind` `len` `live` `ref` `via` `cid` `at` `meta` |
| `run` | One durable Smithers flow execution | `space` `item` `title` `state` `at` `end` `steps[]` `note` `undo` (true while its changes can be taken back) |
| `view` | One surface with an identity: diff, file, terminal or subapp | `space` `kind` `title` `key` `place` `rev` `data` |
| `ask` | One decision that waits for a person | `space` `run` `step` `title` `body` `choices[]` `subject` `state` `answer` `note` `seen` `at` |
| `agent` | One provider and whether it can work now | `name` `state` `used` `until` `models[]` `why` `version` `at` |
| `route` | One role and its ordered models | `title` `use[]` `pinned` |
| `plugin` | One plugin | `name` `version` `state` `ops[]` `why` |

- An item's `scope` is a space id, or `RUN/STEP` for the log of one step. One timeline component draws both.
- `n` orders items in a scope. It is unique and grows. It may have gaps.
- `len` is the length of the item's text in UTF-8 bytes. The text itself travels in `text` frames and pages.
- `item.kind`: `you` `say` `run` `view` `ask` `note` `tool`. For `run`, `view` and `ask`, `ref` is the id of the row to draw.
- `view.place`: `hidden` `inline` `side` `full`. A closed view stays `hidden` and reopens by id with its state. The host allows one `side` view and one `full` view for each space, and hides the one that was there.
- `run.state` and `step.state`: `queued` `working` `waiting` `done` `failed` `stopped` `unknown`.
- Every step is `{id, title, kind, state, needs[], role, agent, model, effort, note, add, del, at, end}`. `kind` is `agent` `command` `op` or `ask`.

## Client to host

```jsonc
{"t":"hello","v":1,"client":"UUID","token":"…","resume":{"epoch":"…","cursor":812}}   // resume is optional
{"t":"op","id":"CLIENT-UNIQUE","name":"say","args":{…}}
{"t":"watch","scope":"s_1","before":120,"limit":200}   // `before` is optional. Newest first when absent
{"t":"unwatch","scope":"s_1"}
{"t":"need","item":"i_9","at":2048}                    // ask for the text from this byte
{"t":"ping","n":7}
{"t":"played","item":3,"at":48000,"cut":false}         // how far the client played. See Voice
```

`op.id` is the idempotency key. It is unique for one client. The client sends an op again after a reconnect until it sees `done`. The host answers a repeated id with the stored reply and does the work once.

## Host to client

```jsonc
{"t":"welcome","v":1,"epoch":"…","cursor":812,"host":{"name":"…","version":"…","cloud":false},"ops":[{"name":"say","title":"…","who":"both","args":{…}}]}
{"t":"rows","cursor":813,"full":false,"put":[["run","r_1",4,{…}]],"del":[["view","v_2"]]}
{"t":"page","scope":"s_1","items":[["i_1",1,{…},"text"]],"more":true}
{"t":"text","item":"i_9","at":2048,"s":"more words"}
{"t":"done","id":"…","ok":true,"value":{…}}
{"t":"done","id":"…","ok":false,"code":"stale","text":"A sentence for a person."}
{"t":"pong","n":7}
{"t":"voice","space":"s_1","state":"hearing","way":"sound","quiet":2,"words":"fix the"}   // `words` and `text` are optional
{"t":"speak","space":"s_1","item":"i_9","n":4,"s":"I started it."}
```

## Rules

1. `welcome` is the first host frame. Anything else before it closes the socket.
2. `rows` with `full:true` replaces every table except `item`. It follows `welcome` unless the resume was accepted.
3. Items arrive only for watched scopes, in a `page` first and in `rows` after it. After every `welcome`, the client watches its scopes again.
4. A row applies when its `rev` is higher than the one held. An equal or lower `rev` is ignored.
5. An item's words follow its row in `text` frames, also when the item is complete. Text applies when `at` equals the bytes held. When `at` is lower, the overlap is skipped. When `at` is higher, the client sends `need` once and drops the frame.
6. `cursor` grows by one for each `rows` frame. A client that sees a gap closes the socket and connects with `resume`.
7. The host accepts a resume when the epoch matches and it still holds every frame after the cursor. It answers with the client's own cursor in `welcome` and sends the missed rows without items. Otherwise it sends `full:true` rows. The epoch changes each time the host starts.
8. Text offsets never split a UTF-8 sequence.
9. A page holds at most 200 items and about 512 KiB of text. `more` says whether older items exist. When the oldest item of a new page is newer than the newest one held, the client drops what it held in that scope.
10. A text frame is at most 8 MiB. A longer one closes the socket.
11. The host sends a WebSocket ping every 20 seconds. A client that hears nothing for 45 seconds connects again. The client waits 0 ms, then 250 ms, doubling to 8 s, and tries at once when the network or the app comes back.
12. Close codes: 4400 bad frame, 4401 wrong token, 4426 other version, 1012 the host restarts. After 4401 and 4426 the client does not try again by itself.

## Files

A file that a person drops or pastes goes to `POST /file?name=NAME` with `Authorization: Bearer TOKEN` and the bytes as the body, at most 32 MB. The host answers `{"path": …}`, a place under its data folder that only its owner can read. The words that follow name that path, so every agent can read it. Only the person's token works here.

## Another computer, or Smithers Cloud

The same host runs anywhere, and a client never knows the difference. `elsewhere.open {name, by}` on the host here reaches the other computer through a command: `ssh`, or `smthrs environment exec`, which also reaches a Smithers Cloud workspace. It sends the host program once, starts it in a session of its own, and answers `{url, token}`. The address is a port on this computer. Each connection to it is one command that copies bytes both ways, so nothing listens to the network there, and a cut line is a cut socket (rule 7). Work goes on there when this computer sleeps. The agents that work there are the ones that are signed in there.

## Decisions

1. When a client draws an `ask`, it sends the operation `seen {ask, subject}`.
2. `answer {ask, choice, subject}` counts when `subject` equals the row's digest and the host heard `seen` at least 400 ms before. Otherwise it is refused with `stale` or `soon`.
3. The first answer counts. The same answer again succeeds. Another one is refused with `answered`.
4. No agent can answer. Only a person's socket has the operation.

## Terminals

Binary, little endian.

| Direction | Bytes |
|---|---|
| Client to host, input | `01` `u32 terminal` bytes |
| Host to client, output | `02` `u32 terminal` `u64 offset` bytes |

- `term.attach {view, cols, rows, terminal?, from?}` returns `{terminal, from, cols, rows}`. The client sends the number and the offset that it held.
- `offset` is the position of the first byte in the whole output of that shell. A new shell always has a new number and starts at 0.
- The host goes on from `from` when it still holds that byte. Otherwise the reply has another `from`, and the client clears the screen first.
- Each client reads at its own speed. A client that is slower than the shell sees the offset jump. It clears the screen and goes on. No byte after the jump is missing, so the last screen is always right.
- Input that is typed while the socket is closed is dropped and never replayed.
- `term.resize {view, cols, rows}` follows the window. The last client that resizes wins.

## Voice

Sound is PCM16, mono, 24 kHz, little endian. One frame of the microphone holds about 20 ms and at most one second.

| Direction | Bytes |
|---|---|
| Client to host, microphone | `03` samples |
| Host to client, loudspeaker | `04` `u32 item` `u32 sample offset` samples |

- `voice.start {space?, hold?, words?, way?}` turns voice on for this socket. When the socket ends, voice ends. The newest microphone in a space wins.
- A `voice` frame says what to draw: `off` `listening` `hearing` `thinking` `speaking` `muted` `failed`. `way` is `sound`, or `words` when the client recognizes and reads by itself. `text` is one sentence for the person.
- `item` and `n` share one growing number. Nothing up to `quiet` may be heard any more.
- A client that hears a person stops the sound at once and sends `played` with `cut: true`. It does not wait for the host. While it plays, it sends `played` about every 200 ms and at the end of each item. `at` counts samples from the start of the item.
- `speak` is one sentence to read aloud. When it was read, the client sends `played` with its `n` as `item` and `at: 0`.

[VOICE.md](VOICE.md) has the reasons and the rules for clients.

## What a view shows

| `kind` | `key` | `data` |
|---|---|---|
| `diff` | `diff:RUN` | `run` `add` `del`. Files and patches come from the operation `diff` |
| `file` | `file:PATH` | `path` `line`. The text comes from the operation `read` |
| `term` | `term:ID` | `terminal` `command` `exit` |
| `web` | `web:ORIGIN` | `url` |
| `app` | `app:PLUGIN:URI:IDENTITY` | `plugin` `tool` `uri` `input` `result` `state`. The page comes from the operation `app.read` |

## What `item.meta` can hold

| Item | Keys |
|---|---|
| `say` | `from`: `RUN/STEP` whose agent speaks. `by`: the provider, or `reflex` for an answer without a model. `state` of the run. `cut: true` when the person stopped a spoken answer: the words are what was heard |
| `note` | `why`: `moved` `fault` `voice`. `think: true` for reasoning. `from` `to` `fault` when work moved to another provider |
| `tool` | `name` `title` `ok` |

## Limits

| What | Limit |
|---|---|
| Watched scopes for each socket | 64 |
| Frames kept for a resume | 2048 |
| Settled runs, asks and views in the first copy | 200 of each |
| Output kept for each terminal | 2 MiB |
| Tool output kept in a log | the first and the last 16,000 characters |
| Steps in a plan | 64 |
