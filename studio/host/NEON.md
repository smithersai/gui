# Require a Gemini review

**Experimental, macOS source host only.** A local Claude worker can write the patch and a local Antigravity client can ask Gemini Neon for a second opinion. Each revision gets its own Smithers review. The next queued instruction waits for the required checks and reviews to pass. A review never runs your project tests or approves a branch.

## Decide what to share

Enabling a reviewer applies to **every repository in this Studio home**. Google can receive requests, attachments and diffs. The client may keep history. Use a separate private Studio home outside Git, with only trusted, public material. Keep personal settings and sign-ins out of the checkout.

Use an existing Google OAuth login with permission to use the plan for this work. Check that paid credits are off. This adapter supports the signed Google Antigravity CLI 1.6.7 and requests strict permissions, sandboxing, no credits and no file, command, MCP or URL access. It rejects reported tool use. Treat the client and its local profile as trusted. See Google's [permissions guide](https://antigravity.google/docs/permissions/) and [settings schema](https://antigravity.google/schemas/v1/settings.json).

## Turn it on

1. Start with a working source host and build model. Stop that host. In its private `settings.json`, append the object below to `models`. Replace the program path, account label and expected email. Use `agy login --status`, `agy usage --json` and `agy models` to check this same client locally.
2. Add each confirmation below only when true. An empty list deliberately prevents the client from serving a review.
3. Set the top-level `"reviewer": "neon"`. Keep the existing `checks` list. The reviewer is separate.

```json
{
  "id": "neon",
  "name": "Gemini Neon",
  "role": "review",
  "family": "neon",
  "model": "gemini-4-neon-xhigh",
  "effort": "xhigh",
  "account": "Personal Google",
  "client": {
    "kind": "gemini-neon",
    "program": "/Users/you/.local/bin/agy",
    "login": "you@example.com"
  },
  "confirmed": []
}
```

| String to add to `confirmed` | What you confirm |
|---|---|
| `account-names-login` | Your public account label names this exact login. |
| `plan-covers-use` | The plan and terms cover this use. |
| `extra-usage-off` | Paid credits are off. |
| `trusted-review-only` | You trust the profile and permit the sharing described above, for review only. |

From `studio/host`, with dependencies installed, Bun 1.4.1 and SQLite 3.51.3 or newer, point the command at that private folder.

```sh
bun --no-env-file --no-install src/main.ts check --home "$studio_home"
```

Look for a separate `ready` line under **both** the builder and the reviewer. The exit code alone cannot confirm both. Before each review Studio checks the signed client, profile, login, remaining five-hour and weekly capacity, and newest Neon model with xhigh effort. It stops if those checks fail. If a new version appears, check support before updating the exact model id. There is no automatic substitution.

Restart the source host with the same home. Try [a typed instruction](CHATGPT.md) and queue a second one. Check the review and the project checks separately in Evidence. A review with no verdict can still be running. If it stops, inspect the host log and correct the cause before asking to check again.

To disable future reviews, close ChatGPT access, finish any pending work, stop the host, set `reviewer` back to `null`, remove the model entry and restart. This does not remove prior records or client history.
