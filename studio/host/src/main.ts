/**
 * The command line of Studio. The native app starts `serve`, `surfaces` and `test-proposal`, and everything
 * else is for people. `surfaces` runs declared Surface flows for the app over standard input and output. It
 * never listens on a socket, so no peer and no page can reach it. See ../../protocol/SURFACES.md.
 * `test-proposal` runs the tests of one sealed proposal in a sandbox, after the person confirmed that run in the
 * app. It answers one line and ends. See ../../protocol/PROPOSAL-TESTS.md.
 *
 *   bun src/main.ts init --repo PATH      writes a settings file to review
 *   bun src/main.ts check                 explains the settings and tests every account
 *   bun src/main.ts serve                 runs the host until it is stopped
 *   bun src/main.ts pair                  prints the browser address and its pairing code
 *   bun src/main.ts mcp AGENT             connects an agent over standard input and output
 *   bun src/main.ts status                tells whether the host runs and what it recorded last
 *   bun src/main.ts stop                  ends the host and keeps all work
 *
 * Access for ChatGPT voice, which CHATGPT.md explains. The first five print one line of JSON.
 *
 *   bun src/main.ts voice-status                    tells whether it is open, for what and until when
 *   bun src/main.ts voice-inspect                   adds whether a task status was read through it
 *   bun src/main.ts voice-open REPO MODEL BASE      opens it for one repository, model and commit
 *   bun src/main.ts voice-focus REPO MODEL BASE TASK REVISION
 *                                                   opens it for one task there and nothing else
 *   bun src/main.ts voice-close                     ends it and drops its connections
 *   bun src/main.ts voice-mcp                       connects ChatGPT over standard input and output
 *
 * Tests of one proposal in the person's own sandbox on Smithers Cloud. The first one asks its questions in a
 * terminal and sends nothing before the person typed SEND and a hidden token. The second one only reads.
 *
 *   bun src/main.ts cloud-flow TASK REVISION REPO BASE CANDIDATE TREE
 *                                                   previews one run through a flow there, then asks
 *   bun src/main.ts cloud-status CONFIRMATION       prints the saved result of an earlier send
 *
 * A host whose local attempts, checks and reviews are scheduled and confirmed in the person's Smithers Cloud sandbox.
 * After CONNECT and a hidden token, it tests scheduling, starting a flow and confirming its result before running
 * like `serve`. It refuses the usual folder, so it always needs `--home`. If Cloud pauses, type RETRY and press
 * Return in that terminal to retry scheduling or confirmation. Queued jobs may start. Finished work won't run again.
 *
 *   bun src/main.ts cloud-serve SANDBOX --home PATH
 *                                                   runs that host until it is stopped
 *
 * `--home PATH` selects another private folder. Exit codes are 0 for success, 1 for a problem that the
 * message explains and 2 for a wrong command. `voice-inspect` also ends with 2 if the running host is too old for
 * it, so a caller sees the same code whichever side is older and can ask `voice-status` instead.
 * `cloud-flow` and `cloud-status` end with 0 if the tests exited with 0, with 1 for another exit code of the tests
 * and with 2 for everything else, such as a canceled or unknown run.
 * `cloud-serve` ends with 2 if its questions were canceled or an answer could not be used, and then it sent nothing.
 *
 * This file only chooses what to load. surfaces.ts is the runner, and cli.ts is everything else. The runner is a
 * second process beside the host and has to stay small, so neither one ever loads the other.
 */
import { extname } from "node:path"
import { readArguments } from "./arguments.ts"

/**
 * A program beside this one: its TypeScript in a checkout, and in the app the file that mac/bundle.sh built from
 * it. The name is put together here, so the bundler keeps the programs in files of their own.
 */
const beside = (name: string): string => `./${name}${extname(import.meta.url)}`

const asked = readArguments()
if (asked !== null && asked.words.length === 1 && asked.words[0] === "surfaces" && asked.repo === undefined) {
  const { surfaces } = await import(beside("surfaces")) as typeof import("./surfaces.ts")
  process.exit(await surfaces(asked.home))
}
const { main } = await import(beside("cli")) as typeof import("./cli.ts")
process.exit(await main(asked))
