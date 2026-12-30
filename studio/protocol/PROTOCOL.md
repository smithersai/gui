# Studio wire protocol, version 1

`host/src/wire.ts` defines the frame shapes. `vectors.json` holds the exact bytes. Rust and TypeScript must accept and re-encode every accepted vector byte for byte, and must refuse every rejected vector with the listed code.

## Framing

| Binding | JSON frame | Audio |
|---|---|---|
| Unix socket | `u32` big-endian body length, kind byte `1`, body | Same header with kind byte `2` |
| WebSocket | One text message | One binary message holding only the body |

The length counts the body and excludes the five header bytes. A body holds 1 to 262,144 bytes. Check the kind and length as soon as the header is complete, before allocating.

Audio is refused until the host's `welcome` lists `audio.pcm16` as `proven`. After that, either side may send audio only inside a voice session that an accepted command opened. The WebSocket binding must apply the same gate to binary messages.

## Canonical JSON

Each value has one spelling, and a receiver refuses any other. This removes duplicate keys, number rounding and escape differences between parsers.

- UTF-8 without a byte order mark or whitespace.
- Object keys sorted by Unicode code point, which equals UTF-8 byte order. JavaScript's default sort differs for astral characters.
- Only `"`, `\` and characters below U+0020 are escaped. Use `\b \t \n \f \r` where they exist and lowercase `\u00xx` otherwise.
- Numbers are integers from -(2^53 - 1) to 2^53 - 1, without fraction, exponent or negative zero. Send other quantities as scaled integers or strings.
- Keys hold 1 to 128 bytes. `__proto__`, `constructor` and `prototype` are refused as keys at any depth and as identifiers.
- At most 32 nested containers counting the frame, 4,096 items per container and 32,768 values per frame.

Check in this order.

1. Body size.
2. One pass over the bytes for depth, counts, number spelling and any `\u` escape not starting with `00`.
3. UTF-8, then JSON syntax.
4. Key and integer rules, then byte equality with the canonical spelling.
5. Tag, then `proto`, then fields.

**Rust.** Sort objects explicitly, since a dependency can enable the `preserve_order` feature of `serde_json` for the whole build. Refuse `null` in an optional field, which serde's `Option` accepts by default.

## Fields

Unknown and missing envelope fields are refused. An optional field is absent, never `null`.

| Kind | Used by | Rule |
|---|---|---|
| Identifier | `client` `req` `decision` `task` `run` `epoch`, row `id` | `[A-Za-z0-9][A-Za-z0-9._:-]*`, up to 128 |
| Name | `tag` `query` `table` `code` `reason`, capability `id` | Lowercase words of `[a-z0-9]` joined by one `.`, `_` or `-`, starting with a letter, up to 64 |
| Opaque | `cursor` `from` `to` `next` `build` `token` | `[A-Za-z0-9._~+/=:-]`, 1 to 512, with `token` at least 16 |
| Digest | `digest` `subject` in `press` | SHA-256 as 64 lowercase hex digits |
| Count | `rev` `revision` `seq` `offset` | Zero or more. `offset` leaves room for one chunk |
| Bounded | `limit` 1 to 500, `length` 1 to 131,072, `parts` 1 to 4,096 | `part` starts at 0 and is below `parts` |
| Text | `detail` | Up to 1,024 bytes |
| Base64 | `bytes` | Standard alphabet, padded, unused bits zero, up to 131,072 decoded bytes. Empty only when `last` is true |

Names are extensible. The decoder checks their form, and the receiver decides whether it knows them. A client ignores rows in a table it does not know and shows an unknown refusal code as a plain refusal.

`row` is an object. `null` is a tombstone and appears only in `delta`. One frame names each `(table, id)` at most once.

## Connection

1. The client sends `hello` once, first. The host answers `welcome`, or `refused` with `req` set to `hello`, then closes. No other frame may use that request identity.
2. A `hello` with another `proto` fails with `version` before its other fields are read. The host answers `unsupported_version`.
3. The host resumes with `delta` when it still has the client's epoch and cursor. Otherwise it sends a full snapshot.

**Cursors** are opaque and compared only for equality. A client applies a `delta` when `epoch` and `from` match what it holds, and then holds `to`. Any mismatch leaves the screen unchanged until a complete snapshot arrives.

**Snapshots** arrive as parts 0 to `parts - 1` in order, with one epoch and cursor. Build them aside and swap once the last part arrives. Discard the partial set on `resync`, disconnection or a part that does not fit. Only a complete snapshot or a tombstone removes a row.

**Blobs** are read by digest. Verify the SHA-256 of the assembled bytes before use.

## Malformed input and refusal

| | Malformed | Refused |
|---|---|---|
| Meaning | The bytes are not a valid frame | The frame is valid and the host declines it |
| Signal | `WireError` locally, then close | `refused` with the request's `req` |
| Connection | Ends, since later bytes cannot be trusted | Continues, except after `hello` |
| Retry | Fix the sender | Follow the code |

Apart from the version case, a host sends no reply to malformed input. Closing is never evidence that an earlier request failed. The client reconnects and repeats the same `req` with the same content to learn the stored result.

`WireError` holds a code and a known field name. It never holds input, so it can be logged. Never log a `hello` frame or raw bytes. `detail` is shown to people and must not contain credentials or private paths.

Initial refusal codes are `unauthenticated`, `unsupported_version`, `forbidden`, `unknown_tag`, `invalid_payload`, `identity_conflict`, `stale_subject`, `not_found`, `over_limit`, `disk_full` and `unavailable`. After `disk_full` the host has recorded nothing. Initial resync reasons are `gap`, `epoch` and `overflow`.

## Examples

Accepted

```
{"cursor":"c1","t":"ack"}
{"expect":{"revision":2,"task":"t1"},"payload":{},"req":"r2","t":"submit","tag":"task.revise"}
```

Refused as `canonical`, `number` and `field`

```
{"t":"ack","cursor":"c1"}
{"payload":1.0,"req":"r1","t":"submit","tag":"a"}
{"cursor":"c1","t":"ack","x":1}
```

## Left to other owners

- Shapes of `payload`, `args` and each table's `row`, along with the list of tags, queries and tables. They receive bounded JSON and must still validate it. [TASKS.md](TASKS.md) covers tasks. [LAYOUT.md](LAYOUT.md) covers `task.layout`, `task.suggest` and the `layouts` table.
- Frame order, authentication, request replay, subject recomputation and the rule that a press needs an acknowledged cursor.
- Audio sample layout, session control, queue limits and close timing.

`canonical` is exported so request and subject digests hash the same bytes in both languages. Any change to a shape, limit or check order here needs a new `proto`. New names do not.
