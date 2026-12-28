# Wire protocol, version 1

One WebSocket connects a client (Mac app, iPhone app, browser) to a host. The host is local or in Smithers Cloud, and the client cannot tell the difference. Text frames are JSON. Binary frames carry terminal bytes only.

The host owns the truth. A client holds a projection, unsent drafts and scroll positions.

## Objects

| Table | What one row is | Fields |
|---|---|---|
| `space` | A folder with one conversation | `name` `folder` `branch` `at` |
| `item` | One entry in a conversation or in a step's own log | `scope` `n` `kind` `len` `live` `ref` `via` `cid` `at` `meta` |
| `run` | One durable Smithers flow execution | `space` `item` `title` `state` `at` `end` `steps[]` `note` |
| `view` | One surface with an identity: diff, file, terminal or subapp | `space` `kind` `title` `key` `place` `rev` `data` |
| `ask` | One decision that waits for a person | `space` `run` `title` `body` `choices[]` `subject` `state` `answer` |
| `agent` | One provider and whether it can work now | `name` `state` `until` `models[]` `why` |
| `route` | One role and its ordered models | `title` `use[]` `pinned` |
| `plugin` | One plugin | `name` `version` `state` `ops[]` `why` |

- An item's `scope` is a space id, or `RUN/STEP` for the log of one step. One timeline component draws both.
- `n` orders items in a scope. It is unique and grows. It may have gaps.
- `len` is the length of the item's text in UTF-8 bytes. The text itself travels in `text` frames and pages.
- `item.kind`: `you` `say` `run` `view` `ask` `note` `tool`. For `run`, `view` and `ask`, `ref` is the id of the row to draw.
- `view.place`: `hidden` `inline` `side` `full`. A closed view stays `hidden` and reopens by id with its state.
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
```

`op.id` is the idempotency key. The client sends an op again after a reconnect until it sees `done`. The host answers a repeated id with the stored reply and does the work once.

## Host to client

```jsonc
{"t":"welcome","v":1,"epoch":"…","cursor":812,"host":{"name":"…","version":"…","cloud":false},"ops":[{"name":"say","title":"…","who":"both","args":{…}}]}
{"t":"rows","cursor":813,"full":false,"put":[["run","r_1",4,{…}]],"del":[["view","v_2"]]}
{"t":"page","scope":"s_1","items":[["i_1",1,{…},"text"]],"more":true}
{"t":"text","item":"i_9","at":2048,"s":"more words"}
{"t":"done","id":"…","ok":true,"value":{…}}
{"t":"done","id":"…","ok":false,"code":"stale","text":"A sentence for a person."}
{"t":"pong","n":7}
```

## Rules

1. `welcome` is the first host frame. Anything else before it closes the socket.
2. `rows` with `full:true` replaces every table except `item`. It follows `welcome` unless the resume was accepted.
3. Items arrive only for watched scopes, in a `page` first and in `rows` after it.
4. A row applies when its `rev` is higher than the one held. An equal or lower `rev` is ignored.
5. Text applies when `at` equals the bytes held. When `at` is lower, the overlap is skipped. When `at` is higher, the client sends `need` once and drops the frame.
6. `cursor` grows by one for each `rows` frame. A client that sees a gap closes the socket and connects with `resume`.
7. The host accepts a resume when the epoch matches and it still holds every frame after the cursor. Otherwise it sends `full:true` rows, and the client watches its scopes again.
8. Text offsets never split a UTF-8 sequence.
9. A text frame is at most 8 MiB. A longer one closes the socket.

## Terminals

Binary, little endian.

| Direction | Bytes |
|---|---|
| Client to host, input | `01` `u32 terminal` bytes |
| Host to client, output | `02` `u32 terminal` `u64 offset` bytes |

`term.attach {view, from}` returns `{terminal, from, cols, rows}`. Output starts at `from`, or at the oldest byte that is still held. `offset` is the position of the first byte in the terminal's whole output. A client that sees a gap attaches again. Input typed while the socket is closed is dropped and never replayed.
