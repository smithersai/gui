# Run local agents with Smithers Cloud

**Experimental.** The scheduling, start and confirmation commands have run in a local Smithers engine. Verification in an authenticated Smithers Cloud sandbox is still open.

Use this mode to let a private sandbox choose the next jobs while your signed-in agents work on your computer. Keep Studio running. If it closes, the sandbox has no agent clients and cannot advance the queue on its own.

| Where | What runs there |
|---|---|
| Studio host | Conversation, durable queue, repository, local model clients, permissions, Stop and Git |
| Smithers Cloud | A scheduling flow for each batch and a separate flow to start and confirm each job |
| Model providers | The requests you allow their local clients to send |
| Other configured services | Existing project checks, under their own settings |

## How the sandbox chooses work

When slots are free, Studio asks a Smithers flow in the sandbox which attempts, checks and reviews should start. The flow gives the next slot to a task with the fewest running jobs. Ties go to the oldest queued job. For example, with two slots free and two tasks waiting, a second job for one task waits until the other task gets its first slot.

The answer applies only to that batch. Studio checks that there is still capacity and skips any job you stopped. The sandbox must then start a separate flow for each selected job. Only when that flow is waiting can a local client run. Studio saves the result here and waits for that same flow to confirm its receipt before showing it. A branch always needs local approval.

The sandbox gets a fixed program, a fresh random scheduling ID, queue positions grouped by anonymous task number, running counts, free slots, job types and digests. The scheduling command removes its temporary store before returning. Job flows keep separate records for recovery. Scheduling and confirmation never send repository names, files, conversation text, model replies or model credentials. A [Cloud proposal test](CLOUD-CHECK.md) is a separate action that sends the files you select.

## Connect

1. Choose a dedicated, private, ready **empty scratch sandbox** in [Smithers Cloud](https://smithers.sh/app). Use a clean one with no repository, other viewers or shared processes. Keep it for the life of this Studio folder. Check your allowances. The connection test and each job use Cloud compute. The command never buys or opens a machine.
2. Use a **new** private folder. A folder that already holds local work cannot be converted. From `studio/host`, with the [host requirements](../README.md#run-the-host) installed, replace the example path and sandbox. After `init`, review the settings and configure your local logins before continuing.

```bash
desk="$HOME/Studio with Cloud"
sandbox=sb-12345678
bun --no-env-file --no-install src/main.ts init --repo /path/to/repository --home "$desk"
# Review settings.json in the new folder before continuing.
bun --no-env-file --no-install src/main.ts check --home "$desk"
bun --no-env-file --no-install src/main.ts cloud-serve "$sandbox" --home "$desk"
```

3. Review the terms in the terminal. Return cancels. To proceed, type `CONNECT` and enter the sandbox owner's **MCP / CLI** pairing token at the hidden prompt. Keep it out of settings, commands, environment variables and chat. The token stays in process memory and goes to Smithers Cloud in the authorization header. Before starting the host, Studio checks that the scheduler returns the expected order for a sample queue, then starts and confirms a test job. This uses Cloud compute and sends no prompt to a model.
4. Keep this terminal open. After the ready line appears, connect the native app to **the same folder**. For example, in a second terminal on a Mac with the app installed in Applications, run the following command.

```bash
open -n "/Applications/Smithers Studio.app" --args --home "$HOME/Studio with Cloud"
```

You can also use the browser pairing command printed by the host. Keep its pairing code private. For [ChatGPT access](CHATGPT.md), use the same `--home` on every command. The microphone is optional.

## If a connection drops

**Cloud paused** can mean either that jobs are waiting for a scheduling decision or that Studio has saved a result and needs confirmation. Check the connection and the private sandbox. Keep the existing task. A second request can create duplicate work.

| What happened | What Studio does |
|---|---|
| No scheduling decision | Keeps the jobs in the local queue. New jobs also wait. Already running jobs can finish. |
| No start confirmation after a job was chosen | Ends that job without running the local agent. A wait may remain in the sandbox. Check the task before asking again. |
| No result confirmation | Keeps the result here until the sandbox confirms it or you stop the task. |

To resume, type `RETRY` and press Return in the terminal that runs the host. Input stays hidden. This retries **all** pending scheduling decisions and confirmations for this workspace. It can start queued jobs. It never runs an agent again for a saved result. To withdraw work, use **Stop** in Studio before retrying. Stopping a task discards any result still waiting for confirmation.

To restart, use the same `cloud-serve` command and enter a fresh token if needed. Studio offers queued jobs again and reopens saved receipts with the original sandbox. It refuses a plain local start or a different sandbox for this folder.

**Keep the sandbox** until all results are settled. It stores a database per job under `/tmp/studio-dispatch-<digest>`. Deletion, eviction or a lost database can prevent further confirmation. An empty replacement cannot confirm an earlier run. A sandbox controlled by another process cannot be trusted. Retire this dedicated sandbox only when you no longer need it.

Studio records its local work in the [host log](MONITORING.md). A confirmed receipt establishes that this flow accepted a digest. Check **Evidence** to see what actually passed.

## Check the engine locally

Run `bun --no-install acceptance/cloud-delegation.ts NODE SMTHRS_PACKAGE_JSON TOOLS_DIRECTORY` from `studio/host`. Supply absolute paths to Node 26.15.1, the installed smthrs 1.0.0-rc.31 package manifest and a folder containing GNU timeout. The check substitutes those executable paths for the sandbox paths. It makes no network requests.
