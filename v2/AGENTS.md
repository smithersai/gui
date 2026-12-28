# Working in v2

| Part | What it is |
|---|---|
| `host/` | TypeScript on Bun. Owns the truth: store, runs, agents, router, terminals, plugins, socket, MCP |
| `core/` | Zig. The client's half of the protocol, with a C ABI for Swift and WebAssembly for the browser |
| `plugins/` | Plugins that ship with the app. Each is an MCP server and one `plugin.json` |
| `ui/`, `native/` | The browser app and the Swift app. They draw what `core/` knows |
| `docs/` | `PRODUCT-SPEC.md` decides what we build. `PROTOCOL.md` decides what goes over the socket |

## Rules

- The host owns the truth. A client holds a projection, unsent drafts and scroll positions.
- Every action is one operation in `host/src/ops.ts` or in a plugin. A button, a voice, an agent and MCP call the same one.
- Work that can outlive a request is a flow step in `host/src/runs.ts`.
- Say who may do a thing with `who`. An agent never answers a question that is meant for a person.
- No tabs, no panels to manage. A surface has a key and comes back by it.
- No new dependency in `host/` without a reason that the code cannot answer. `core/` has none.

## Code

- Deep modules and linear flow. A file starts with what it is and why it is that way.
- Comments say why, in plain words. They never repeat the code.
- Text that a person reads uses short, plain sentences. It says what happened and what to do.
- A refusal is `new Refusal(code, "A sentence for a person.")`. Anything else that throws is a bug.
- Zig follows Tiger Style: fixed limits, assertions, no recursion, no allocation after start where possible.

## Tests

- A test drives behavior through a seam that will stay: a socket, an operation, a file. It does not repeat the code.
- `host/test/fake/agent.ts` speaks the protocol of every vendor without a model. No test needs a login or the network.
- Do not use Bun's `expect(promise).rejects`. It blocks the event loop, so a socket in the same test stops.
- A test with `withRig` has a host of its own, so tests of one file can run at the same time.
- Run `bun run check` in `host/`. Run `zig build test` in `core/`.
