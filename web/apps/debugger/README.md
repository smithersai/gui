# Smithers debugger browser

The debugger reads script and run records from the Smithers command service.
The browser sends requests to the origin that served the page.

## Inspect a step from the source

Press `Tab` to move between source lines that recorded calls. Press `Enter`
or `Space` to open the focused line’s step in the inspector. Focus stays
on the line. Lines without calls are skipped.

If several calls share a line, its button names and selects the first
failed call, or the first call if none failed. Use `j` and `k` to move
through individual steps, including other calls on the same line.

## Local development

`pnpm dev` serves the frontend through Vite. The default Vite configuration
does not proxy API requests. To work with data, use a host that serves the
frontend and handles the following POST routes on the same origin.

| Route | Purpose |
| --- | --- |
| `/script/list` | Populate the script sidebar |
| `/run/list` | List up to 100 recent runs |
| `/run/show` | Read the selected frame |
| `/script/run` | Start a run when the user requests a rerun |

If the page loads but reports “The debugger is not answering”, check that
the page origin serves the command API. A script marked “No listed run”
has recorded runs outside the current list.

For UI development without a command service, `pnpm test` exercises the
debugger with synthetic records and simulated command results.
