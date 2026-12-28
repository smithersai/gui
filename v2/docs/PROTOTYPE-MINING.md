# Prototype mining: what v2 takes, refuses and must beat

Our prototypes already contain tested designs for the hard parts: durable flows, revision-bound approvals, resumable terminals, safe worktrees and a speech reducer.
No prototype combined them. Each one bound them to tabs, to one machine, to one account or to a second store.
T3 Code now ships durable workflows, cross-provider delegation and inline apps, so v2 wins on automatic mid-run failover, voice that controls work, one journal for everything and measured speed, not on having those features.

Snapshot: 2026-12-28. Inputs: 21 scout reports, Will's spec, the December unification notes and `PROTOCOL.md`.

## How to read the sources

A source reads `repo@commit:path:line`. Section 2 maps each short repository name to its full name.

| Mark | Meaning |
|---|---|
| no mark | The cited lines were opened at that commit while this document was written |
| `†` | The scout report is the only witness. The clone is gone, or the file was read from a moving branch |
| `spec:N` | Line N of `~/projects/voice-01a2ba76/ops/original.txt`, Will's own words |
| `rulings:ID` | A numbered ruling in `smithers@6141989:apps/mvp/docs/rulings.md` |
| Path with `*` | A v2 path that did not exist on 2026-12-28. Other work was adding host files that day |

Two limits apply to the whole document. Nobody ran a prototype, a test suite or a benchmark for this study. Every performance number is a committed result, a constant in code or a vendor claim, and the text says which.

Some scout claims were wrong. Section 8 lists each correction.

## 2. Prototypes that mattered

| Short name | Repository and commit | What it was | The one idea to take | Why it is not the base |
|---|---|---|---|---|
| `smithers` | `smithersai/smithers` 6141989 | The flow runtime, the hosted app `apps/mvp`, the terminal app `apps/sh`, and CI | `@smthrs/flows` as the only durable engine | v2 depends on it. `apps/mvp` is a hosted web app with no voice and one registry file that lists every feature |
| `gui` | `smithersai/gui` 557722d | Swift app over a Zig core, the web clients, and Studio | A registry that owns live state while views attach and detach | Navigation is a sidebar of tabs. The core has a slow event queue. Studio is deprecated |
| `gui` (Studio) | `smithersai/gui` 557722d, `studio/` | Bun host, SQLite journal, GPUI page, dictation helper | Approvals bound to a digest and to a moment of display | One Mac, one account per role, no sandbox, GPUI |
| `terminal` | `roninjin10/smithers-terminal` 3d8886b † | Ghostty fork with an agent overlay in Swift and Zig | Host the terminal surface as an `NSView` that owns its renderer | The overlay never opens, and tool results never reach the model |
| `zmux` | `smithersai/zmux` 218cf24 | PTY daemon in Zig | Byte offset plus generation as the terminal cursor | It is a dependency, not an app |
| `claude-p` | `smithersai/claude-p` bfe4b5d | Drives interactive Claude Code inside zmux | Stateful answers to terminal queries that arrive split across reads | It automates one vendor's screen |
| `svvy` | `smithersai/svvy` 8d55dfb † | Bun and Electrobun workbench with an orchestrator and handler threads | A child ends by calling a report tool with an explicit outcome | Tabs are the product model. Most progress items were unchecked |
| `burns-2` | `smithersai/burns-2` 475811c | Daemon that supervises one Smithers process per workspace | Capped restart backoff that resets on a healthy start | No orchestrator. Health is `healthy` whenever the folder exists |
| `code` | `smithersai/code` f323243 | Multi-app web UI with shared rooms | One focused area shared by file and diff | About 13 of 15 surfaces rendered seed data. An access key leaked through the URL |
| `hub` | `smithersai/hub` f0c1140 | Version-control hub with proofs | Benchmarks that commit before and after files | It has no agents |
| `workroom` | `smithersai/workroom` 05a54f2 | Company board with on-device voice | One short spoken reply per turn, with no tools | Its interface is a walkable town. Tabs merge by hand |
| `ui` | `smithersai/ui` 1094bbd | Vite client that mounts a workflow page in an iframe | Every button calls a named command that the agent can also call | The bearer token travels in the iframe URL |
| `webui` | `smithersai/webui` 0389c8c | CLI that renders agent MDX in a window | A strict gate on every state-changing route | Agent MDX runs with full page trust |
| `chat-app-factory` | `smithersai/chat-app-factory` 5185ea1 | Generator for a local chat app with cards | A card expands, changes form and returns with Escape | No model, no sync, no arbitrary app |
| `apron` | `smithersai/apron-client-factory` 24a9873 | Generator for native chat clients | Clear a draft only when it still equals the sent text | One 1,535-line controller, replaced by a generated core that is not in the clone |
| `relay` | `smithersai/takopi-smithers` fa4ae14, `relay/` | Phone approvals over chat | An approval that can be spent once | No outside user has completed an approval |
| `tui` | `smithersai/tui` ea1466e | Go terminal client | None. It shows the cost of a tab per resource | Tab per resource, and polling |
| `super-ralph` | `roninjin10/super-ralph` 5e89193 | Merge queue driven by agents | Speculative merge window over ready tickets | Its reviewer approves when it fails |
| `uivibe` | `roninjin10/uivibe` 70ff3fd | UI language experiment with a checked reducer | Check every short key sequence against the reducer | It is a language, not a product |
| `comments` | `smithersai/smithers-comments` 3c46a9c | Comment checks and virtual sources | Cache a model verdict by the hash of everything that shaped it | It solves one narrow job |
| `t3code` | `pingdotgg/t3code` 2be168c | The competitor | Bounded windows on every read path | Node, Electron and two mobile clients |
| `pi` | `earendil-works/pi` d5c6ac0 | Minimal terminal agent, MIT | A route function that runs before every model request | Terminal only, no subagents in the core |
| `opencode` | `anomalyco/opencode` 1049305 | Open source agent with a native Rust desktop | One durable wake bit per session | Desktop navigation returned to tabs |

The December voice-board study was an unapproved simulation. It still supplies the best answer to "who is acting, on what, and what is saved". Its source is `~/projects/voice-01a2ba76/transfer/history/unification-voice-board.md`.

## 3. Adopt

"Goes to" names a v2 location. The Zig client is `core/`. The Bun host is `host/src/`. The protocol is `docs/PROTOCOL.md`.

### Conversation and orchestration

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 1 | **One dispatcher for every actor.** Call `dispatch(name, payload, {door})`. The doors are `button slash view composer agent sync key`. A person-only operation is refused as `person_only` unless the door is `button`, `slash`, `composer` or `key`. A button, a spoken command and an MCP call reach the same operation. | `smithers@6141989:apps/mvp/src/flows/dispatch.vibe:281`; `smithers@6141989:apps/mvp/src/flows/contract.ts:13` | `host/src/ops.ts*`, `welcome.ops[].who` |
| 2 | **Steer and follow-up are two queues.** `Enter` steers: the message joins after the current response and its tool calls. `Alt+Enter` follows up: it waits until the agent stops. Each queue delivers one item at a time. Stopping returns queued messages to the editor. | `pi@d5c6ac0:packages/coding-agent/docs/usage.md:40`; `pi@d5c6ac0:packages/coding-agent/docs/settings.md:34-35` | `say` operation, composer |
| 3 | **Save the message, then wake.** Insert the inbox row and set one `doorbell` bit. OpenCode supplies the bit; v2 writes the row and the bit in one transaction. Taking the bit clears it and reports whether it was set, so repeated wakes collapse into one. After a crash the host finds either a claim or a ringing bit. | `opencode@1049305:packages/core/src/session/doorbell.ts:15-26`; `opencode@1049305:packages/core/src/session/doorbell.ts:64-73`; `opencode@1049305:AGENTS.md:229` | `host/src/store.ts` |
| 4 | **Rank attention.** Order is needs you 0, failed 1, working or waiting 2, done 3, update 4, newest first inside a rank. This list answers "what needs me?" by voice and on screen. | `smithers@6141989:apps/mvp/src/features/attention/entries.ts:26-33` | Client read of `ask` and `run` |

### Routing and failover

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 5 | **Route before every request.** `route()` receives `reason` (`user`, `continuation`, `retry`, `direct`), `previous`, `failed` and saved `state`. It returns a physical model and an effort. Keep `previous` on `continuation` so the prompt cache survives. Record the selected role and the dispatched model separately. | `pi@d5c6ac0:packages/coding-agent/docs/virtual-models.md:65-84` | `host/src/router.ts`, `route` table |
| 6 | **Never repeat a request that may have run.** Studio walks an ordered list and moves on only while the phase is `preflight` or `admitted`. At `sent` it stops, because the spend is unknown. v2 keeps the three phases and adds two rules of its own. A refusal that arrives before any output or tool call counts as not run, so the next model takes the same request. After output or a tool call, the step ends as failed, and a new step on the next model continues from the replay in row 9. Finished tool calls never run again. Tell the person which model stood in and why. | `gui@557722d:studio/host/src/enact.ts:296-316`; `gui@557722d:studio/host/src/worker.ts:119-124` | `host/src/router.ts`. It ranks and rests providers today and records no send phase |
| 7 | **Give each fault its own retry budget.** General faults: exponential from 2 s, capped at 10 s, 10 retries. No network path: 30 s cap for 1 hour, outside the general budget. Timeouts: 3 retries. Certificate faults: never. Cap a provider's `retry-after` at 15 minutes. Try the next model before spending the budget. | `opencode@1049305:packages/core/src/model-retry.ts:12`; `opencode@1049305:packages/core/src/model-retry.ts:26-27`; `opencode@1049305:packages/core/src/model-retry.ts:42-45`; `opencode@1049305:packages/core/src/model-retry.ts:73` | `host/src/router.ts`, `Fault` in `wire.ts` |
| 8 | **Skip a provider whose quota is spent.** Read its usage windows. When a window that covers the model is exhausted, start on the next model and show `resetsAt`. A model the person chose explicitly never moves. | `t3code@2be168c:packages/shared/src/usageLimits.ts:156-192` | `agent.until`, `route.pinned` |
| 9 | **Hand over by replay, not by summary.** Keep signed and redacted thinking for the same model. Drop thinking when the model changes: a signature is valid only for the model that made it, and plain-text thinking reads as part of the reply. Skip turns that ended in `error` or `aborted`. Give each tool call without a result the text `No result provided`. | `pi@d5c6ac0:packages/ai/src/api/transform-messages.ts:128-140`; `pi@d5c6ac0:packages/ai/src/api/transform-messages.ts:196`; `pi@d5c6ac0:packages/ai/src/api/transform-messages.ts:222` | `host/src/agents/handoff.ts*` |

### Durable execution

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 10 | **Use the client's operation id as the execution id.** `execute(flow, {executionId, payload, discard: true})` returns at once. The same id joins the existing run. The same id with another payload is refused. This gives `op.id` its idempotency without a second ledger. | `smithers@6141989:packages/smithers/flows/flow/src/FlowRuntime/FlowRuntime.ts:126-148` | `host/src/engine.ts`, which uses the run id today. Derive the run id from `op.id` |
| 11 | **Build the graph from the payload.** The planner writes a list of steps. The flow body returns `Node.all({[id]: Work.call(...)})`. Width is fixed when the body runs. A list that a step discovers goes into the next round's payload. | `smithers@6141989:packages/smithers/flows/plan/src/Node.ts:338-355` | `host/src/engine.ts` |
| 12 | **Reclaim runs after a crash.** The owner beats every 1 s and goes stale at 30 s. A dead process on the same host (`ESRCH`) is reclaimed. An owner on another host counts as alive. Register every flow before the engine resumes. | `smithers@6141989:packages/smithers/flows/journal/src/Consensus.ts:49`; `smithers@6141989:packages/smithers/flows/journal/src/Consensus.ts:58`; `smithers@6141989:packages/smithers/flows/platform-node/src/HostLiveness.ts:66-120` | `host/src/main.ts*` |
| 13 | **Park on a token.** A question parks the run with `{reason, token}`. `deferredDoneIfWaiting` completes it only while the run is parked on that exact token. A stale or guessed answer changes nothing. | `smithers@6141989:packages/smithers/flows/flow/src/FlowRuntime/FlowRuntime.ts:313-336`; `smithers@6141989:packages/smithers/flows/flow/src/WaitFor.ts:218-230` | `ask` table |
| 14 | **Key every side effect.** The engine refuses attempt 2 of an irreversible action that has no idempotency key. Pass a stable key to each push, pull request, message and payment. | `smithers@6141989:packages/smithers/flows/engine-store/src/internal/ActionPersistence.ts:1890-1895` | Every action in `host/` and `plugins/` |

### Agents and sessions

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 15 | **An external agent session is one durable step.** Save the provider's session id as soon as it is known. Resume from the agent's own checkpoint. Do not pretend to journal its private model calls. | `smithers@6141989:apps/mvp/docs/rulings.md:126` | `host/src/agents/`, step kind `agent` |
| 16 | **Stop a crash loop.** Count crashes per task. End the task with `restart_limit` after 5. Between restarts wait `min(30 s, 1 s × 2^(n-1))`, and reset the count on a healthy start. | `pi@d5c6ac0:packages/durable/src/harness/agent.ts:61-66`; `burns-2@475811c:apps/daemon/src/services/smithers-instance-service.ts:231-234` | `host/src/agents/` |
| 17 | **A child reports through a tool.** A report without `outcome` is progress. A report with `outcome` concludes the task and wakes the parent once. Silence is never success. | `svvy@8d55dfb:src/bun/thread-report-tool.ts:133-153` † | Agent tools, `step.note` |
| 18 | **Cut tool output twice.** The model sees 2,000 lines or 50 KB. A program sees up to 1 MiB. The cut names how many bytes it removed. | `pi@d5c6ac0:packages/durable/src/truncate.ts:12-13`; `pi@d5c6ac0:packages/durable/src/tools/bash.ts:187` | Step log, scope `RUN/STEP` |

### Terminals

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 19 | **Reconcile by offset and generation.** Keep `nextOffset` and `generation`. On attach, skip `nextOffset - replayStart` bytes. If the ring wrapped past the cursor, report the lost byte count and resume at `replayStart`. Ignore output from an older generation. | `zmux@218cf24:sdk/ts/src/attached-pane.ts:107-186` | `core/src/`, binary frames |
| 20 | **Drop output, keep the connection, say so.** Queue at most 1 MiB of output per connection. On overflow, drop the queue and send one notice per terminal with the resume offset. Close the connection only when 4 MiB of control messages wait. | `zmux@218cf24:src/server/conn_queue.zig:54-80`; `zmux@218cf24:src/server/limits.zig:20-28` | `host/src/term.ts*` and a new protocol frame |
| 21 | **Restore a screen, not a log.** The host keeps a terminal model per session. On first attach it sends an ANSI restore of the screen plus 64 lines of scrollback. A client that kept its cursor gets raw bytes instead. | `zmux@218cf24:src/vt/snapshot.zig:60-76`; `smithers@6141989:apps/sh/infra/sandbox/smithers-terminal-attach.mjs:88-96` | `term.attach` |
| 22 | **Stop in stages, then drain.** Send `SIGHUP`. Send `SIGTERM` after 100 ms. Send `SIGKILL` at the deadline. After the exit, read the PTY to its end for at most 250 ms or 1 MiB, then report the exit once. | `zmux@218cf24:src/native.zig:52-56`; `zmux@218cf24:src/native.zig:38-45`; `zmux@218cf24:src/native/control.zig:56-84` | zmux, `host/src/term.ts*` |

### Subapps and view identity

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 23 | **A view has an id and a revision.** Opening the same id again returns the stored view. The same id with other content is `id_taken`. Each move carries the revision it saw and its own id. A mismatch is `stale`. A repeated move id returns its first result. | `smithers@6141989:apps/mvp/worker/Views.vibe:591-606`; `smithers@6141989:apps/mvp/worker/Views.vibe:625-633`; `smithers@6141989:apps/mvp/worker/Views.vibe:521` | `view` table, `view.move*` |
| 24 | **Three sizes and one way back.** A result is an inline card, then one inspector, then a full workbench. Escape steps back one size. There is no free tiling. | `smithers@6141989:apps/mvp/docs/decisions/0172-progressive-disclosure-and-cause-receipts.md:14-15` | `view.place` values `inline`, `side`, `full` |
| 25 | **State outlives the view.** A registry owns the stream, the log and the cursor for each run. A view attaches and detaches. Closing a view never stops work. | `gui@557722d:LiveRunSessionRegistry.swift:3-7` | `core/` timelines, view stores |
| 26 | **Gate every subapp server.** Require an allowed `Host`, an `Origin` that equals `http://<Host>` or is absent, and a constant-time token check on each route that changes state. Accept 1 MiB per signal and 1,024 queued signals. | `webui@0389c8c:src/route.ts:80-85`; `webui@0389c8c:src/security.ts:13-18`; `webui@0389c8c:src/security.ts:132-154`; `webui@0389c8c:src/signals.ts:29-59` | `host/src/apps.ts*` |

### Plugins

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 27 | **A plugin is data before it is code.** The manifest names the operations it uses, its capabilities and its views. The host reads the manifest without running the plugin. A plugin command never replaces a core command. | `smithers@6141989:apps/mvp/plugins/queue/plugin.json:5-10`; `smithers@6141989:apps/mvp/src/plugins/facts.ts:67-73` | `plugins/*/plugin.json*`, `plugin` table |

### Worktrees, sandboxes and CI

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 28 | **Record the worktree before the folder.** Save `state: creating`, create the folder, then save `ready`. A crash leaves a record that cleanup can finish or undo. | `smithers@6141989:packages/smithers/src/internal/Worktrees.ts:36-52`; `smithers@6141989:packages/smithers/src/internal/Worktrees.ts:841` | `plugins/worktrees*`, through `smthrs worktrees` |
| 29 | **Name the work that a delete would lose.** Return sentences such as `1 uncommitted file: src/index.js`. A worktree is removable only when that list is empty and nobody uses it. | `smithers@6141989:packages/smithers/src/internal/Worktrees.ts:535-551` | `ask.body` before a delete |
| 30 | **Clone in one system call.** On APFS, batch `clonefile`. The source comment records 28,800 files in 1.2 s, against 24 s with one `cp -c` per file. On Linux, probe reflink with a real file, then overlay, then copy. | `smithers@6141989:packages/smithers/src/internal/WorktreeFiles.ts:114-116`; `smithers@6141989:packages/smithers/src/internal/WorktreeFiles.ts:234-305` | `smthrs worktrees` |
| 31 | **One sandbox contract.** A provider gives `acquire(session)`. A retained provider adds `attach` and an idempotent `destroy`. `fanOut` forks 1 to 128 children from one base, 8 at a time. | `smithers@6141989:packages/smithers/flows/sandbox/src/Sandbox/Provider.ts:41-53`; `smithers@6141989:packages/smithers/flows/sandbox/src/Sandbox/fanOut.ts:53-62` | `plugins/sandbox*` |
| 32 | **Test the queue ahead.** Take the first `maxSpeculativeDepth` ready changes. Rebase each onto the one before. When change k fails, land the changes before k and test the rest again. | `super-ralph@5e89193:src/mergeQueue/coordinator.ts:485-515` | `plugins/ci*` |

### Protocol and sync

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 33 | **Bound every resume.** Replay at most 128 events and 1 MiB. Beyond either limit, send one snapshot. | `t3code@2be168c:apps/server/src/orchestration-v2/ThreadStream.ts:31-33`; `t3code@2be168c:apps/server/src/orchestration-v2/ThreadStream.ts:129-140` | `Store.since`, rule 7 |
| 34 | **Never block the socket with one frame.** Split frames above 48 KiB and count each part as a sign of life. Let terminal output queue at most 60 ms on the link. Beat from the host every 20 s, because proxies close a silent socket after 60 s. | `t3code@2be168c:packages/shared/src/socketFrameParts.ts:17-19`; `t3code@2be168c:apps/server/src/terminal/OutputProtocol.ts:14-20`; `t3code@2be168c:apps/server/src/socketHeartbeat.ts:6-8` | `docs/PROTOCOL.md` |

### Rendering and speed

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 35 | **Space content frames by their cost.** Wait twice the median cost of the last 5 content frames, from 16 ms to 100 ms. Scrolling ignores this and always draws at the minimum. | `pi@d5c6ac0:packages/tui/src/tui.ts:861-867`; `pi@d5c6ac0:packages/tui/src/tui.ts:1446-1451` | Swift frame scheduler |
| 36 | **Keep live command output out of the journal.** Send a frame every 100 ms to a client that has the row open. A client that falls behind gets the whole tail. Save the final tail once. | `t3code@2be168c:apps/server/src/orchestration-v2/CommandOutputHub.ts:29-38`; `t3code@2be168c:docs/internals/16_performance-regressions.md:57-60` | `text` frames, scope `RUN/STEP` |

### Voice

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 37 | **A pure reducer decides what speech does.** `step(state, event)` returns the next state and effects as data. Only fresh speech addressed to the app acts. Open-mic speech asks first. Interim words can silence playback and do nothing else. A stop command uses the key `epoch/item`, so a replay stops nothing twice. | `gui@557722d:studio/host/src/speech.ts:61-77`; `gui@557722d:studio/host/src/speech.ts:268-291` | `core/` or `host/src/voice.ts*`, one port per platform |

### Approvals and safety

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 38 | **Bind an approval to what the person saw.** The subject is a hash of the task, revision, decision, repository, base, branch, tree and evidence. The host refuses a press that arrives before the client confirms it drew that subject, or within 400 ms after. | `gui@557722d:studio/host/src/domain.ts:297-305`; `gui@557722d:studio/host/src/server.ts:722-733` | `ask.subject`, plus a "shown" operation |
| 39 | **Spend an approval once.** One conditional update moves `approved` with no outcome to an outcome. The caller continues only when it changed one row. A text reply is a note and never a decision. | `relay@fa4ae14:relay/src/store.ts:208-218`; `relay@fa4ae14:relay/src/engine.ts:111-123` | `host/src/asks.ts` |

### Testing

| # | Mechanism | Source | Goes to |
|---|---|---|---|
| 40 | **Kill the real host at every boundary.** Send `SIGKILL` during a prompt, restart, and assert that the prompt count is still one. Repeat at each child process call for worktrees. Run one behavior suite against every agent adapter. Feed speech events in all 5,040 orders and require one result. | `gui@557722d:studio/host/test/app-recovery.test.ts:27-55`; `smithers@6141989:packages/smithers/test/Worktrees.test.ts:708-737`; `t3code@2be168c:apps/server/src/orchestration-v2/Adapters/AdapterContract.test.ts:40-62`; `gui@557722d:studio/host/test/speech.test.ts:75-100` | `host/test/`, `protocol/vectors/` |

### Order of work

Rows 10, 12, 15, 5 and 6 form the first walking skeleton: one message, one flow, one agent, one forced failover, one host kill.
Rows 19, 20 and 34 change the wire format. Settle them before the Swift client hardens.
Rows 27 to 32 are plugins. The default product works without them (`spec:43`, `spec:47`).

## 4. Delete

Will's spec decides these. A row without a `spec` or `rulings` source is an engineering refusal with evidence.

### Interface

| We refuse | Reason | Source |
|---|---|---|
| Tabs that the person manages | "Tabslop is bad." The agent may hold hidden surfaces, and v2 resumes them by id. | `spec:42`; `svvy@8d55dfb:src/shared/shortcut-registry.ts:85-106` † |
| A tab per resource | The Go client keeps five tab kinds, each with its own router, and removes duplicates by string id. | `tui@ea1466e:internal/ui/model/tab_manager.go:7-16` |
| A sidebar of tabs as native navigation | The Swift app shows one destination at a time and cycles tabs by index. | `gui@557722d:SharedNavigation.swift:25-51` |
| Free panels and tiling | A layout that the person must arrange is tabs with more edges. Decision 0172 rejected it. | `smithers@6141989:apps/mvp/docs/decisions/0172-progressive-disclosure-and-cause-receipts.md:28` |
| Beginner and Pro modes | A mode hides shipped features, breaks shared links and doubles the test matrix. | `smithers@6141989:apps/mvp/docs/decisions/0172-progressive-disclosure-and-cause-receipts.md:8-10` |
| Zed GPUI | Will replaced it with Swift, AppKit and Metal on 2026-12-28. | `spec:64-65` |
| Notices that move the page | Each toast pushed the conversation and the composer down and back. Notices overlay the page. | `smithers@6141989:apps/mvp/docs/decisions/0137-toasts-overlay-the-page.md:10-12` |
| Time and Copy on every message | Will ruled that they appear on hover, focus or tap. Recovery states stay visible. | `smithers@6141989:apps/mvp/docs/features/chat.md:64` |
| A world to walk through | The town in Workroom is the opposite of one calm conversation. | `workroom@05a54f2:README.md:96-124` |

### Configuration

| We refuse | Reason | Source |
|---|---|---|
| Settings that stack and interact | T3 Code documents three sidebar modes and how they combine. v2 ships one arrangement. | `t3code@2be168c:docs/user/thread-sidebar.md:48-79`; `spec:43` |
| Bulk settings across connected machines | The edit reaches only the machines that are online, so the person must remember which ones. | `t3code@2be168c:docs/internals/01_architecture.md:25-28` |
| A model picker as the main control | v2 is opinionated about models and asks for several providers. The person edits a role, not each message. | `spec:3` |
| Fallbacks limited to one account | Studio required the same provider, account, payer and destination. An outage or a spent quota then stops all work. Keep the disclosure and drop the limit. | `gui@557722d:studio/host/src/settings.ts:268-275`; `spec:3` |

### Architecture

| We refuse | Reason | Source |
|---|---|---|
| A second durability layer | Will: "Never reimplement durability in app code." A missing capability is a change to Smithers. | `smithers@6141989:apps/mvp/docs/rulings.md:127` |
| Two engines behind a flag | The old engine ran a legacy path and a shadow comparison that only logged mismatches. | `svvy@8d55dfb:docs/references/smithers/packages/engine/src/engine.js:4426-4431` † |
| Two worktree implementations | `smthrs worktrees` keeps its records in `.git/smithers/worktrees`, and `smithers-ci worktree` keeps its own in `.git/smithers-ci`. v2 calls `smthrs worktrees` only. | `smithers@6141989:packages/smithers/src/internal/Worktrees.ts:252`; `smithers@6141989:packages/smithers/flows/platform-node/src/NodeGitWorkspace.ts:4` |
| Two mobile clients | Every T3 Code feature ships twice, on `apps/mobile` and `apps/mobile-nitro`. | `t3code@2be168c:docs/internals/18_client-parity.md:9-11` |
| Visibility spread across stores | One bit, "may this conversation show", needed a row, two storage keys, a generation token and a lock. | `smithers@6141989:apps/mvp/docs/features/conversations.md:128-135` |
| A core file that lists every feature | One registry file imports each feature, so each feature edits the core. Plugins register themselves. | `smithers@6141989:apps/mvp/src/flows/registry.vibe:1-52`; `smithers@6141989:apps/mvp/docs/rulings.md:58` |
| A flag per client capability | `subscribeOrchestrationV2Thread` takes 10 `accept*` flags. v2 has one protocol version and refuses the others. | `t3code@2be168c:apps/server/src/ws.ts:1580-1589` |
| Polling for live state | The Swift host sleeps 50 ms and the chat stream rereads every 500 ms. The host pushes instead. | `gui@557722d:macos/Sources/Smithers/Smithers.Client.swift:388`; `gui@557722d:libsmithers/src/devtools/ChatStream.zig:62` |
| A stand-in core in the default build | The Linux build linked a fake library whose stub reports a pending approval. A missing core must fail the build. | `gui@557722d:linux/build.zig:79-84`; `gui@557722d:linux/stub/libsmithers_stub.zig:9-13` |

### Worktrees, safety and trust

| We refuse | Reason | Source |
|---|---|---|
| A forced worktree per conversation | Claude Code desktop users filed repeated requests to turn it off. A space opens in the person's own folder. A flow asks for isolation when it needs it. | [issue 50109](https://claudeissues.com/issue/50109-option-to-disable-automatic-worktree-isolation-in-claude-code-desktop) †; [issue 12513](https://claudeissues.com/issue/12513-bug-option-to-disable-automatic-worktree-creation-for-solo-developers-for-the-st) † |
| An overlay mount as the default worktree | After a restart the folder holds only `NOT-MOUNTED.txt` until a command mounts it again. | `smithers@6141989:packages/smithers/docs/guides/worktrees.md:58-60` |
| Permission bypass by default | Burns set `yolo` to true and passed the skip-permissions flag unless the caller refused. | `burns-2@475811c:apps/daemon/src/agents/BaseCliAgent.ts:204`; `burns-2@475811c:apps/daemon/src/agents/ClaudeCodeAgent.ts:385-392` |
| A folder presented as a sandbox | `DirectorySandbox` runs host processes with the host network and says it is not a boundary. The interface calls it a folder. | `smithers@6141989:packages/smithers/flows/sandbox/src/DirectorySandbox/make.ts:85-107` |
| Credentials in a URL | The iframe client put a bearer token in the page address. | `ui@1094bbd:src/ui/components/RunViewCard.tsx:33-35` |
| Hosted-only execution | Will wants local-first apps that run anywhere. Cursor users reported about 24 hours of failed cloud agents. | `spec:43`; [Cursor forum](https://forum.cursor.com/t/repeated-cloud-agent-failures-going-on-24h/161038) † |

## 5. Lessons that cost us

| What happened | Cause | Rule for v2 | Source |
|---|---|---|---|
| Users saw "done" for an overlay that could not open | The checklist recorded code that existed, not a path that ran. The parser had no caller. | A feature is done when an end-to-end test drives it from the product's own input. | `terminal@3d8886b:Prompt.md:271-274` †; `terminal@3d8886b:src/terminal/osc.zig:700-760` † |
| The model received each prompt twice | Swift saved the message, and the stream then loaded history and appended it again. | One writer adds a message. The request is built from saved history only. | `terminal@3d8886b:src/smithers/api.zig:127-147` † |
| Cancel could free a stream that was still in use | Swift and Zig both believed they owned the handle. | Each handle has one owner and one free. A test runs cancel against poll under the address sanitizer. | `terminal@3d8886b:macos/Sources/Features/Agent/AgentBridge.swift:162-179` † |
| Draining 10 times more events took 16.6 times longer | `orderedRemove(0)` shifts the array for each event: 3.77 ms for 1,000 and 62.4 ms for 10,000. | A queue in `core/` is a ring or a batch swap. A benchmark checks that cost grows linearly. | `gui@557722d:libsmithers/src/session/event_stream.zig:120`; `gui@557722d:libsmithers/bench/baseline.txt:32-33` |
| 350 summary calls ran for 19 answers and emptied a key | Each tab and device summarized the same window, and the lock was local to a tab. | The host claims derived model work once per message revision, with a daily cap. | `smithers@6141989:apps/mvp/docs/features/timeline.md:54-59` |
| A resumed run can pay for a model call twice | The process stopped after the provider accepted the call and before the result was saved. | Record "sent" before sending. After a crash in that window, show `unknown` and ask. | `smithers@6141989:apps/mvp/docs/features/views.md:45` |
| A merge queue approved code when its reviewer crashed | The `catch` block returned `approved: true`. | A failed check is a failed check. Only a person can override it. | `super-ralph@5e89193:src/mergeQueue/coordinator.ts:578-580` |
| Repeated gates could approve the wrong round | The client left out the iteration, and the server used 0. | An answer repeats the subject digest. A missing field is refused, never defaulted. | `gui@557722d:docs/reviews/runs-dashboard-review.md:18` |
| New states looked like active work | The client mapped any status it did not know to `running`. | Unknown maps to `unknown`, with its own drawing. | `gui@557722d:docs/reviews/models-transport-ffi-review.md:35` |
| A failed request showed "0 pending approvals" | Partial failure filled the numbers with zeros. | Missing data draws as missing, with a reason and a retry. | `gui@557722d:docs/reviews/runs-dashboard-review.md:56` |
| A turn finished before its last item arrived | Each parsed event started its own task, so order was lost. | One ordered reader handles each agent's output. | `gui@557722d:docs/reviews/landings-issues-workspaces-review.md:9` |
| Terminal output could read the clipboard | The app approved OSC 52 requests on its own. | Clipboard access from a terminal asks the person. | `gui@557722d:docs/reviews/terminal-review.md:9` |
| A share key reached the log system | The key was a query parameter. | Secrets travel in the first socket message or a header, never in an address. | `code@f323243:docs/BUGS-from-bughunt.md:7-18` |
| Health was green for a dead process | The check asked whether the folder existed. | Health needs a recent heartbeat from the process itself. | `burns-2@475811c:apps/daemon/src/services/supervisor-service.ts:5-14` |
| Status summaries vanished when a sentence changed | The board matched English phrases in agent logs. | Status comes from typed events and never from prose. | `workroom@05a54f2:service.ts:97-110` |
| A host refused to start on macOS 26 | SQLite before 3.51.3 can corrupt a write-ahead log, and Bun uses the system library on macOS. | Check `sqlite_version()` before enabling WAL. `host/src/store.ts` has no check today. | `gui@557722d:studio/host/src/store.ts:60-61`; `gui@557722d:studio/README.md:167` |
| Documents described files that had moved | The code changed language and the text did not. | A test resolves every path that a v2 document cites. | `smithers@6141989:apps/mvp/docs/features/flows.md:31-36` |

## 6. T3 Code, Pi and OpenCode

### 6.1 T3 Code

T3 Code claims more than 500,000 users (`t3code@2be168c:AGENTS.md:9`). Its server package is version 0.1.18.

| It does better than us today | Detail | Source | What v2 must beat |
|---|---|---|---|
| Bounded reads everywhere | A history page stops at 10 user turns, 75 items (500 when the window holds a user turn) or 1 MiB. A resume stops at 128 events or 1 MiB. | `t3code@2be168c:apps/server/src/orchestration-v2/threadHistoryPaging.ts:26-32`; `t3code@2be168c:apps/server/src/orchestration-v2/ThreadStream.ts:31-33` | Opening a conversation of 10,000 items costs the same as one of 100 |
| Performance checks in CI | Wire budgets run on each pull request. Comparisons alternate two checkouts on one machine and measure noise first. | `t3code@2be168c:docs/internals/16_performance-regressions.md:11-22` | The same discipline, with committed results. T3 commits none |
| Reconnection | It allows 150 ms for a remembered route on cold start, 500 ms to leave a silent local network, and 1,500 ms for a dead socket after a long sleep. | `t3code@2be168c:packages/client-runtime/benchmarks/routingAndFailover.test.ts:18-37` | Match all three in a fault test |
| Delegation | `delegate_task` picks another provider, a worktree or a linked machine. A child never exceeds its parent's permissions. | `t3code@2be168c:docs/user/subagents.md:9`; `t3code@2be168c:docs/user/subagents.md:21` | Delegation by default, with the plan visible as one run |
| Durable workflows | TypeScript files with saved steps, questions, schedules, webhooks and pools. The setting is under Labs and defaults to off. | `t3code@2be168c:docs/user/workflows.md:3`; `t3code@2be168c:packages/contracts/src/settings.ts:1683` | Ordinary work is a flow with no setting and no file |
| Inline apps | HTML replies and MCP apps draw in the thread, expand to full screen and return with Escape. | `t3code@2be168c:docs/user/html-renders.md:3`; `t3code@2be168c:docs/user/html-renders.md:20` | An app keeps working after its agent session ends. T3 needs the session |
| Dictation | Local and cloud models, dictionaries, a 300 ms tap-or-hold rule, and edits that survive a transcript. | `t3code@2be168c:docs/user/voice-input.md:3`; `t3code@2be168c:apps/web/src/speech/useDictationShortcut.ts:18-22`; `t3code@2be168c:packages/client-runtime/src/voice-input/controller.ts:191-215` | Speech that starts, corrects and stops work. T3 speech fills a draft |
| Provider switching | It moves a budgeted history to the new provider, 16,000 tokens by default. | `t3code@2be168c:docs/user/portable-handoffs.md:19` | The host does it when a provider fails |

T3 Code is beatable in these exact places:

| Its limit | Number | Source | v2 target (ours, not measured) |
|---|---|---|---|
| Text waits before it leaves the server | Codex text flushes every 50 ms | `t3code@2be168c:apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts:407-409` | Host to screen in one display frame. `Store.append` already publishes at once and saves within 100 ms |
| Default mode holds text for a paragraph | An idle hold ends after 800 ms. `paragraph` is the default | `t3code@2be168c:apps/server/src/orchestration-v2/assistantStreaming.ts:174-176`; `t3code@2be168c:packages/contracts/src/settings.ts:1565-1566` | Words appear as they arrive. The parser handles an open fence |
| One lane publishes every thread's events | A semaphore of 1 | `t3code@2be168c:apps/server/src/orchestration-v2/EventSink.ts:466` | 100 working agents do not slow the open conversation |
| One socket carries everything | Terminal output may delay other replies by up to 60 ms | `t3code@2be168c:apps/server/src/terminal/OutputProtocol.ts:19-20` | A keystroke echo under a 50 MB/s flood stays inside two frames |
| A spent quota stops a running thread | The person presses Resume, or sets it to resume at the reset time | `t3code@2be168c:docs/user/thread-sidebar.md:122` | The run moves to the next model and says so |
| A fallback exists only at the start | It applies when a new thread or workflow agent starts and a usage window is exhausted | `t3code@2be168c:packages/shared/src/usageLimits.ts:156-192`; `t3code@2be168c:apps/server/src/workflows/WorkflowAgentThreads.ts:214-226` | Failover in the middle of a run, under the rule in row 6 |
| Large files | The Claude adapter is 20,416 lines and the projection store is 15,502 | `t3code@2be168c:apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts:20416`; `t3code@2be168c:apps/server/src/orchestration-v2/ProjectionStore.ts:15502` | An adapter is one short file that passes the shared suite |

T3 Code commits no cold-start or frame-time results. Run `vp run profile:startup` and `vp run report:client` on the same Mac as v2 before anyone claims a multiple.

### 6.2 Pi

Will calls Pi's taste the closest to his (`spec:48`). Pi calls itself "a minimal, extensible agent harness that you can make your own" (`pi@d5c6ac0:README.md:15`).

| It does better than us today | Number | Source | What v2 must beat |
|---|---|---|---|
| Long transcripts | A frame of a 50,000-line transcript takes about 8 ms, down from 57 ms. Changelog claim | `pi@d5c6ac0:packages/coding-agent/CHANGELOG.md:91` | A 50,000-line conversation scrolls with no frame above 8.3 ms, which is 120 Hz |
| Long prompts | The Up key in a 1,000-line prompt takes 0.5 ms, down from 365 ms. Changelog claim | `pi@d5c6ac0:packages/coding-agent/CHANGELOG.md:25` | The same test in the Swift composer |
| Commit to frame | 0.037 ms per appended item, benchmarked by hand on an i9-13900 | `pi@d5c6ac0:packages/chord/docs/benchmarks.md:54` | Report the same measure for `Store.change` |

**Pi decisions that v2 copies**

| Decision | Detail | Source |
|---|---|---|
| Four default tools | `read`, `bash`, `edit` and `write`. Everything else is added by name. | `pi@d5c6ac0:packages/coding-agent/src/core/settings-manager.ts:87` |
| A short, sectioned prompt | Named sections: `tools`, `rules`, `docs`, `project_context`, `skills`, `model`, `cwd`. The two fixed style rules are "Be concise in your responses" and "Show file paths clearly when working with files". | `pi@d5c6ac0:packages/coding-agent/src/core/system-prompt.ts:135-136`; `pi@d5c6ac0:packages/coding-agent/src/core/system-prompt.ts:177-217` |
| Send only the sections that changed | A changed section is sent again. A removed one is sent as `null`. The cached prefix survives. | `pi@d5c6ac0:packages/coding-agent/src/core/system-prompt.ts:237-249` |
| Skills load on demand | The prompt lists skill descriptions. The model reads the file when it needs it. | `pi@d5c6ac0:packages/coding-agent/docs/how-pi-works.md:21` |
| Routing is a function | The host calls one function before each request. A person selects one name. | `pi@d5c6ac0:packages/coding-agent/docs/virtual-models.md:65` |
| `Enter` steers, `Alt+Enter` follows up | One message at a time. Stop returns the queue to the editor. | `pi@d5c6ac0:packages/coding-agent/docs/usage.md:35-40` |
| Compact in the background | Reserve 16,384 tokens, keep the last 20,000, start 32,768 early. On overflow, compact and retry once. | `pi@d5c6ac0:packages/durable/src/harness/agent.ts:30-35` |
| History is a tree | Each entry has an id and a parent. A branch moves a pointer and rewrites nothing. | `pi@d5c6ac0:packages/coding-agent/docs/how-pi-works.md:27-31` |
| Every interface shares one session mechanism | Terminal, print, JSON, RPC and SDK use the same agent and session. | `pi@d5c6ac0:packages/coding-agent/docs/how-pi-works.md:39` |
| Say plainly what is not a boundary | Pi states that it does not sandbox and points to containers. | `pi@d5c6ac0:README.md:88-96` |
| Remove what did not ship | Pi deleted its experimental server, client and plugin stack instead of keeping it. | `pi@d5c6ac0:packages/coding-agent/CHANGELOG.md:833-836` |

**Pi decisions that v2 rejects**

| Decision | Why |
|---|---|
| No subagents in the core (`pi@d5c6ac0:README.md:19`) | Will wants the top agent to delegate "pretty much everything" (`spec:46`) |
| No approval before a tool call (`pi@d5c6ac0:packages/coding-agent/docs/security.md:3`) | v2 acts for a person who may be listening and not reading |
| Routing only through an extension (`pi@d5c6ac0:packages/coding-agent/docs/virtual-models.md:5`) | Fallbacks are part of the default product (`spec:3`) |
| Session files as the store | v2 already has one SQLite store. JSONL is an export format |

### 6.3 OpenCode

| It does better than us today | Detail | Source | What v2 must beat |
|---|---|---|---|
| A native GPU desktop on three systems | Its changelog claims up to 100 times faster than its Electron app, 40 MB of UI memory on CPU rendering and 90 MB on GPU, as Windows Task Manager reports it. It gives no method. | `opencode@1049305:CHANGELOG.md:440`; `opencode@1049305:CHANGELOG.md:554` | The Mac app's own memory under 90 MB with a 10,000-item conversation, measured by a committed script |
| Patient retries | The budgets in row 7. | `opencode@1049305:packages/core/src/model-retry.ts:26-45` | The same budgets plus a second provider |
| Provider count | Its site claims more than 200 providers. The scout read that page remotely. | Scout report `opencode.md` † | We do not compete on count. We ship roles that work |
| Safe wake after a crash | One durable bit plus an execution claim. | `opencode@1049305:packages/core/src/session/doorbell.ts:15-26` | Row 3, tested with `SIGKILL` |
| A landing page that states facts | Headline "The open source coding agent", one mono font, few colors. | Scout report `opencode.md` † | Our page shows one real recorded failover |

OpenCode's exact openings:

| Its limit | Source | v2 |
|---|---|---|
| Desktop navigation was rebuilt around tabs or a sidebar | `opencode@1049305:CHANGELOG.md:558` | One conversation and hidden surfaces |
| When retries end, the original error returns. No other model is tried | `opencode@1049305:packages/core/src/model-retry.ts:101-112` | Rows 5 to 8 |
| Dictation needs a separate installed program | `opencode@1049305:CHANGELOG.md:565` | Voice works on first launch |
| A subscriber that falls 4,096 events behind is removed, with no cursor to resume from | `opencode@1049305:packages/server/src/event-feed.ts:69-71` † | Rows 20 and 33 |
| The server answers before plugins load, so lists can be partial | `opencode@1049305:AGENTS.md:221-223` | `plugin.state` says `starting`, and an operation waits or refuses by name |

## 7. Market

Rows come from vendor pages and press, read on 2026-12-28. "None found" means the scout found no statement. It does not prove absence.

| Product | Isolation | Voice | Model choice and failover | Known weakness |
|---|---|---|---|---|
| Cursor | Cloud VMs | Reported, secondary source | Picker. No failover found | Users reported about 24 h of cloud failures |
| Codex app | Git worktree in a fixed folder | Sources conflict | None found | The fixed path breaks some network volumes |
| Antigravity | Linux sandbox | None found | None found | Users report features removed without notice |
| Claude Code desktop | Worktree per session | Dictation | None found | Forced worktrees |
| Conductor | Worktree and branch per workspace | None found | Wraps three agents | Not searched |
| Zed | Optional worktree per thread | None found | Agent per thread over ACP | Users asked for tabs |
| Warp Oz | Docker environment | None in the launch post | Chooses among harnesses | Not searched |
| Amp | None found | None found | None found | Not searched |
| Factory | Remote machines | None found | Model per specialist | It deprecated Missions |
| Devin | One cloud machine per session | Call or text a named agent | Slash commands pick a model | Not searched |
| Vibe Kanban | Worktree per task | None found | Many CLI agents | Shut down 2026-04-10. "The vast majority are free users" |
| Crystal | Worktree per session | None found | Two agents | Deprecated |
| Sculptor | Its documents disagree | None found | Claude | Not searched |
| Superset | Worktree per task | None found | Any terminal agent | Not searched |
| Emdash | Pool of ready worktrees | None found | 22 or more CLI agents | Not searched |
| T3 Code | Optional worktree | Dictation and audio messages | Fallback at thread start | Section 6.1 |
| Pi | None. It points to containers | None found | Router by extension | Section 6.2 |
| OpenCode | Not established | Dictation with a separate program | Retry only | Section 6.3 |

Source for the first 15 rows: scout report `market.md` †, which holds a link for each claim.

### Claims that are ours

| Claim | Why it holds today | What would end it |
|---|---|---|
| **A run survives a provider failure on its own.** It moves to the next model under the rule in row 6 and says so. | T3 pauses. OpenCode returns the error. Pi needs an extension. No market product documents it. | T3 already has the setting, the usage data and the handoff. It lacks only the mid-run trigger |
| **You control running work by voice.** Speech starts, narrows and stops work, with the target visible. | T3 states that nothing is sent until you submit (`t3code@2be168c:docs/user/voice-input.md:3`). Devin offers a call to a cloud agent. | A realtime voice mode in T3 or Codex |
| **Everything is one journal.** Messages, steps, approvals, voice commands and subapp actions resume from the same record, with no setting. | T3 workflows sit beside threads and are off by default. Pi Durable is a library marked experimental (`pi@d5c6ac0:packages/durable/README.md:3`). | T3 turns workflows on by default |
| **No surface to manage.** The agent opens hidden surfaces and brings them back by id, with their state. | T3 opens subagents as tabs (`t3code@2be168c:docs/user/subagents.md:17`). OpenCode returned to tabs. Zed uses a sidebar. | A design change that any of them could make |

### Claims that are not unique

Do not put these on the landing page as firsts.

| Claim | Who already has it |
|---|---|
| Durable, resumable workflows | T3 Code Labs, Pi Durable |
| Subagents on several providers | T3 Code `delegate_task` |
| A fallback model | T3 Code, at thread start |
| Moving a conversation between providers | T3 Code, Pi |
| Apps inside the conversation that expand and collapse | T3 Code, for HTML and MCP apps |
| Local dictation | T3 Code, OpenCode, Claude Code |
| Talking to an agent | Devin |
| Bring your own subscription | T3 Code, OpenCode |
| Drive the workbench from another agent over MCP | T3 Code (`t3code@2be168c:docs/user/outside-agents.md:3`) |
| Native GPU desktop app | OpenCode, Zed |
| Phone and browser clients | T3 Code |
| Steer and queue | T3 Code, Pi, OpenCode |
| Worktrees and parallel agents | Most of the table |

## 8. Open questions and contradictions

### 8.1 Where `PROTOCOL.md` and the evidence disagree

| # | `PROTOCOL.md` today | Evidence | Fix |
|---|---|---|---|
| 1 | A terminal client attaches again when it sees a gap in offsets. | A gap is visible only when more output follows. If the host drops the last bytes and the program goes quiet, the screen stays wrong. zmux sends a notice for this case (row 20). | Add a frame that says "dropped, resume at N". |
| 2 | A terminal frame carries a terminal number and an offset. No rule covers a shell that restarts. | Offsets start again at 0, so a client that kept its cursor skips new output (row 19). | Give each new shell a new `terminal` number and state that rule, or add a generation. |
| 3 | One text frame may be 8 MiB, on the socket that also carries keystrokes. | T3 splits at 48 KiB and holds terminal queueing to 60 ms (row 34). | Lower the frame limit or split frames. Send terminal input and `done` first. |
| 4 | Only the client sends `ping`. | Proxies close a socket after 60 s without bytes from the server, and a suspended client stops pinging (row 34). | The host sends a frame after 20 s of silence. |
| 5 | An answer repeats `subject`. Nothing records that the client drew the ask. | The 400 ms press guard needs that moment (row 38). | Add an operation that reports the subject as shown. |
| 6 | `item.via` records `text`, `voice` or `mcp`. No row records who acted. | A door is not an actor. An agent that calls a button's operation is still an agent (`unification-app-model.md`, "One core, several clients"). | The host adds the actor to the item and to the answer. |
| 7 | `stale` is a refusal code. No rule says how an operation states the revision it saw. | Views compare a revision on each move (row 23). | Operations that change a row carry its `rev`. |
| 8 | A resume is accepted while every frame is held. `store.ts` keeps 2,048 batches with no byte limit. | T3 stops at 128 events or 1 MiB (row 33). | Add a byte limit to rule 7. |
| 9 | `store.ts` leaves old settled rows out of the first copy and says they "can be read by id". No client frame reads a row by id. | An old `item.ref` then points at a row that the client cannot get. | Send referenced rows with each page. |
| 10 | Voice appears only as `item.via`. | The product is voice first. The speech reducer needs session epochs, playback state and a stop path that works with sound off (row 37). | Decide whether voice state is host state or client state, and write it down. |

The evidence supports these existing decisions: byte offsets for text, one replayed reply per `op.id`, terminal input that is never replayed, a token inside `hello`, `unknown` as a state, and hidden views that reopen by id.

### 8.2 Where the scout reports were wrong

| Report | Claim | Correction |
|---|---|---|
| `market.md` | No product renders an app that collapses back into the thread | T3 Code does. The report did not cover T3 Code |
| `market.md` | No automatic failover exists | True for a running thread. T3 Code falls back when a new thread starts |
| `pi-now.md` | Pi has no generic failover chain | Pi has virtual models, and a retry can switch models (`pi@d5c6ac0:packages/coding-agent/docs/virtual-models.md:84`) |
| `pi.md` | Pi sends another model's thinking as text | At head, Pi drops it (`pi@d5c6ac0:packages/ai/src/api/transform-messages.ts:128-140`) |
| `flows-api.md` | The flows package does not exist | It read an old vendored copy. `flows-now.md` replaces it |
| `t3-arch.md` | Line counts of the largest T3 files | They are longer: 20,416 and 15,502 lines |

### 8.3 What the sources could not settle

| Question | Why it matters | What settles it |
|---|---|---|
| Can ChatGPT voice call our MCP tools? | Will recommends it for the top agent (`spec:46`). One community thread from May 2026 reports failures, and OpenAI did not reply. | One live call from the ChatGPT app to a test MCP server |
| What is the release-to-text delay of on-device speech? | It sets the feel of the product. No prototype measured it. | A signed build and 50 recorded phrases |
| What does realtime voice cost per hour? | The scout derived $2.88 for 30 minutes each way on `gpt-realtime-2`, which shuts down on 2027-06-01. | A metered session on the current model |
| Does `layerHost` expose the SQL client that `RunInspection` needs? | v2 needs run lists and journals. The scout inferred it. | A ten-line Bun program |
| Do runs resume after `SIGKILL` on Bun? | The kill fixture in Smithers runs on Node only. | Row 40, first test |
| How wide can `Node.all` go? | Will wants fan-out. No measurement exists. | A benchmark with 1, 10, 100 and 1,000 fake agents |
| Which `@smthrs/flows` version does v2 use? | `host/package.json` pins rc.29. The scout read rc.30. | Compare the two, then pin one |
| Does zmux keep sessions when its own daemon restarts? | "Persistent terminal" is a promise. The scout found no code for it. | Kill `zmuxd` with a shell open |
| Will anyone pay? | Vibe Kanban closed with mostly free users. No source here shows demand for v2. | A paid pilot with one named team |

## 9. Inspected but not used

The two inventories list 300 repositories: 200 under `roninjin10` and 100 under `smithersai`. Of these, 122 are forks. We cloned 30 repositories, counting T3 Code, Pi and OpenCode; section 2 uses 22 of them, and these 8 supplied no row there: `roninjin10/mvp`, `roninjin10/devtool`, `roninjin10/plue-cli`, `smithersai/cli`, `smithersai/plue`, `smithersai/jjhub`, `smithersai/dangerouslyusebrowser` and `smithersai/t3code`, an old fork at server version 0.1.3 that upstream supersedes.
