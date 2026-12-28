# Smithers v2

You say what you want. Smithers gets it done with the coding agents you already pay for, shows you what matters, and keeps going when one of them stops.

```
 Mac and iPhone (Swift)        Browser
        └────────── core/ (Zig) ──────────┘
                      │ one WebSocket
              host/ (TypeScript on Bun)
     talk · router · runs · questions · terminals · plugins
        │                │                  │
  Smithers engine   Claude, Codex,      your folder,
  (durable flows)   Gemini, OpenCode    in a sandbox
```

## Run it

You need [Bun](https://bun.sh) 1.4, [Zig](https://ziglang.org) 0.17, and at least one signed-in agent: Claude Code, Codex, Antigravity (Gemini), OpenCode or Cursor.

```bash
./build.sh out                      # one program, 70 MB, with the web app beside it
./out/smithers-host ~/code/my-project
```

A page opens in your browser and is already signed in. On a Mac, `native/app.sh` builds the app.

| To | Run |
|---|---|
| Open another project in the host that runs | `smithers-host FOLDER` |
| Work on another computer over SSH | Choose it in the menu of the page, which lists your SSH hosts |
| Give Claude Code the tools of Smithers | `claude mcp add smithers -- $PWD/out/smithers-host --mcp` |

## Read it

| Start with | It answers |
|---|---|
| [`docs/PRODUCT-SPEC.md`](docs/PRODUCT-SPEC.md) | What we build, what we leave out, and how fast it must be |
| [`docs/PROTOCOL.md`](docs/PROTOCOL.md) | What goes over the socket |
| [`docs/UI-CONTRACT.md`](docs/UI-CONTRACT.md) | What a client must show |
| [`docs/VOICE.md`](docs/VOICE.md) | How speech works |
| [`docs/TESTING.md`](docs/TESTING.md) | What is proven, what is not, and which bugs are open |
| [`AGENTS.md`](AGENTS.md) | How to work in this code |

## Check it

```bash
./check.sh                  # everything, here
./check.sh runs voice       # two parts
./check.sh --box            # each part in a clean Cloudflare machine of its own
```

No test uses a model, an account or the network. A fake agent speaks each vendor's protocol. The programs in `host/test/live/` use a real one and cost about a cent.
