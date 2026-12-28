# Smithers: product spec

You say what you want. Smithers gets it done by the best agents you have, shows you what matters, and keeps going when something breaks.

It is a coding workbench for the Mac, the iPhone and the browser. It runs on your computer or on Smithers Cloud. It uses the agents that you already pay for.

## The model

> A conversation holds the context. A workflow does the work. A view lets you look at it or change it.

| Thing | What it is | How many you manage |
|---|---|---|
| Space | A folder with one conversation | One per project |
| Run | Work: a durable flow of steps. A step is an agent, a command, an operation or a question | None. They start, end and report by themselves |
| View | A surface with an identity: changes, file, terminal, subapp | None. It comes when needed and goes away without being lost |
| Ask | A decision that only you can make | The only thing that waits for you |

There are no threads to name, no tabs, no agents to pick, no modes and no settings that you need before the first result.

## One screen

```
┌──────────────────────────────────────────────────────────────────────────┐
│  parser                                                       ◐ 2 working │
│                                                                          │
│                                    The add function gives wrong answers. │
│                                    Fix it and run the tests.             │
│                                                                          │
│  I started it.                                                           │
│  ┌──────────────────────────────────────────────────────────────┐        │
│  │ Fix add                                    Claude Opus · 9 s  │        │
│  │ ✓ Fix add   +1 −1                          Tests pass         │        │
│  └──────────────────────────────────────────────────────────────┘        │
│  add subtracted. It adds now, and bun test passes.                       │
│                                                                          │
│  ( ●  Say something, or type                                          )  │
└──────────────────────────────────────────────────────────────────────────┘
```

One conversation. One composer. One line at the top that says where you are and what works. A view opens beside the conversation or over it. `Esc` goes back one step, always.

## What it does

**1. You talk, and it acts.** Hold a key and speak, or type. The agent that listens is the fastest and cheapest model you have. It has no hands: it turns words into runs and says in a sentence how they went. The recommended voice is ChatGPT voice. Speech on the device works at first launch with no key.

**2. Common words need no model.** "Stop", "undo", "what needs me", "show the changes" and "open a terminal" take less than a millisecond, cost nothing and work when every provider is down.

**3. Everything is a flow.** Each piece of work is one execution of the Smithers engine. Kill the host in the middle and start it again: finished steps stay finished, the others go on. Steps without a dependency run at the same time. This is not a feature with a name. It is how a normal request works.

**4. Work survives its provider.** Five roles choose models, and each has fallbacks from other providers:

| Role | For | Default order |
|---|---|---|
| Talk | Listening and answering | Claude Haiku, Gemini Hydrogen, GPT Luna, Claude Sonnet |
| Look | Reading and research | Claude Sonnet, Gemini Carbon, GPT Sol |
| Build | Writing code | Claude Opus, GPT Sol, Gemini Neon |
| Think | Plans and hard problems | Claude Opus, GPT Astra, Gemini Neon |
| Review | Checking work | GPT Astra, Claude Opus, Gemini Neon. Never the author when another can |

When one hits a limit, is overloaded, signed out or gone, the next one takes over in the same folder with what was done so far. One quiet line says so. When none is left, the run waits and goes on by itself when one is back. A refusal does not shop for another answer.

**5. Done means checked.** A task can carry a command that proves it. The agent repairs its work until the command passes, and the report says what was run. Every change can be taken back with one word, and your own edits stay.

**6. Many hands, one folder.** The first writer works in your folder. Others get a copy of their own, and their changes are joined at the end. If two changed the same lines, the agent that came second joins both. You never see a worktree unless you ask for one.

**7. Anything can draw.** A subapp is an MCP App: a page with an identity inside the conversation, beside it or over it. It keeps its state when it is put away. Any MCP server that ships one works without a change.

**8. Your agent can drive it.** Smithers is an MCP server. Claude Code, Codex or anything else can start, watch and steer runs. It cannot answer a question that is meant for you.

## What we ask before doing

An agent works inside a sandbox. It can change its folder and read what a build needs. It cannot read your keys. A step outside asks first: push, publish, deploy, send. The question names exactly what will happen. An answer counts only for what you saw, and speech cannot approve something that destroys.

## Simple at first, strong when you want

The app is small. Power comes as plugins, and a plugin is an MCP server with a manifest: nothing new to learn, nothing new to trust.

**The Smithers plugin** ships with the app and turns on when its tools exist:

| | What it does |
|---|---|
| Worktrees | A warm copy of the project in about a second, with its dependencies, sharing disk space |
| Sandboxes | One command on many clean machines at once |
| CI | A verdict for this change in seconds, from the checks that it can affect |
| Watch | Every long flow and every check, live, in one view |

## How fast

Speed is a feature with a budget. A change that breaks a budget does not land.

| What | Budget |
|---|---|
| Key press to character on screen | One frame |
| Start to a usable window with the last conversation | 300 ms |
| Host start to an open socket | 150 ms |
| Model text from the host to the screen | One frame. We never hold text back |
| A frame while scrolling 50,000 rows | 8.3 ms (120 Hz) |
| Opening a conversation with 10,000 items | The same as one with 100 |
| Terminal echo while another terminal prints 50 MB/s | Two frames |
| "Stop" to a stopped agent | 100 ms to accept, 2 s to end |
| Memory of the Mac app with 10,000 items | 90 MB |

T3 Code is measured on the same computer with the same script. We publish both numbers or none.

## How it is built

```
 Mac and iPhone (Swift, Metal)        Browser (canvas, WebAssembly)
            └──────────── core (Zig) ─────────────┘
                 state · text layout model · sync
                              │ one socket
                  host (TypeScript on Bun)
      talk · router · runs · asks · views · plugins · terminals
         │                 │                      │
   Smithers engine   agents by their own    shells that outlive
   (durable flows)   protocol: Claude,      the host
                     Codex, ACP
        on your computer, or in a Smithers Cloud workspace
```

- **The host owns the truth.** A client can vanish at any moment and lose nothing but a scroll position.
- **One client core.** Swift and the browser share the same compiled code for sync, text and height. They differ only in pixels and in the platform parts that are given to them: sound, speech, notifications, files, secrets.
- **Local and cloud are one program.** The client changes an address and a token.
- **Data-oriented.** Rows live in flat arrays. A row is one Markdown block, so an answer of 5,000 lines costs only what is on screen. Zig follows Tiger Style.

## How we know that it works

Unit, end-to-end, fuzz, model checking, crash and benchmark tests, each on every change. A fake agent speaks every vendor's protocol, so the whole product runs in tests without a login. The host is killed at random moments, again and again, and nothing may be lost or done twice. `TESTING.md` says what is proven and what is not.

## Monitoring

"What is going on?" has one answer, by voice or on one view: what works now, what waits, what failed and why, how long each step took, what each model cost, how much of each plan is left, and whether the host itself is well. Every turn is measured: first word, duration, tokens, money, fault.

## What we leave out

| Left out | Because |
|---|---|
| Tabs, split panes, a session list to tidy | You came to get work done. Surfaces come back by name |
| An agent or model picker in the composer | Roles choose. You can say "use Codex" |
| A code editor | You have one. We show changes and files |
| A plan mode, an ask mode, a yolo mode | The words say what you want. The sandbox makes it safe |
| A plugin store, a settings screen | Say what you want on or off. Everything is an operation |
| Forced worktrees | They confuse people. We use them when two agents would collide |
| Our own model, our own account for local use | Bring your own. Cloud needs an account |
| Zed GPUI, Electron | Native Swift and a light page |

## What is ours

1. Work moves to another provider in the middle of a run, by itself.
2. Your voice controls work that is running.
3. Everything is one durable record, by default.
4. Nothing to manage: no tabs, no threads, no agents.

These are not firsts, and we do not say so: durable workflows, several providers, dictation, MCP apps, worktrees, a phone client. T3 Code has them. We have to do them with less.

## Who pays

Developers who pay for two or more agent plans and lose time when one stops. The app is free with your own plans. Smithers Cloud is paid: runs that go on when the computer sleeps, sandboxes, faster CI. The first proof is not a waitlist. It is ten people whose work stopped when Smithers did.
