/**
 * One task over three turns with real model answers that a coordinator carries by hand. It runs only when somebody
 * names this file, because `bun run test` reads other folders. Without its two variables it fails at once and
 * writes nothing, so it never counts as skipped or passed.
 *
 *   cd studio/host
 *   folder=$(mktemp -d)    # mode 0700, empty, outside every repository, used once and only for the files named below
 *   STUDIO_ACCEPTANCE_DIR="$folder" STUDIO_ACCEPTANCE_MODEL=claude-opus-5-6 \
 *     bun --no-install test ./acceptance/live-followup.test.ts
 *
 * With STUDIO_ACCEPTANCE_PROPOSAL=1 beside them, each change is also tested on this Mac, as described below. That value
 * is the consent of the person who starts the run. Any other value fails at once.
 *
 * What the coordinator does for N = 1, 2 and 3, one after the other, with and without proposal tests
 * 1. Waits for `turn-N.ready.json`. It appears after `turn-N.prompt.txt` is complete, and it names that file, its
 *    SHA-256, the model, the effort and the time until which the test waits, which is 15 minutes.
 * 2. Compares the SHA-256 and sends exactly the bytes of the prompt file once, without tools and without a system text
 *    of its own, to that model at effort xhigh. Nothing is ever sent a second time.
 * 3. Checks the model and the effort in the metadata of the service, not in what was asked for.
 * 4. Writes {"model", "effort", "text"} and no other field to another name in the folder, then renames it to
 *    `turn-N.answer.json`. `text` is the unchanged reply. Without a proven answer it writes nothing.
 * Nothing else may be in the folder, so the coordinator keeps its notes and the metadata of the service elsewhere. The
 * test compares the names before the first prompt, after each turn, after each proposal test and before the result. One
 * other entry ends the run, also a hidden file such as the one that Finder writes, and the message names it.
 * The test ends by itself. When it ends early no later prompt comes, so the coordinator also watches the process.
 *
 * What the journey covers
 * - The native client starts a first change. A browser client then quotes one changed line of its diff in a follow-up.
 * - The host closes and opens again. Work, route and proof are the same, and a repeated request costs no prompt.
 * - A third turn adds a file and leaves the earlier one alone. The change is still the whole difference from the base.
 * - A person opens the decision and presses it, and only then is there a branch. The checkout, with its staged,
 *   unstaged and untracked work, stays byte for byte as it was.
 *
 * What STUDIO_ACCEPTANCE_PROPOSAL=1 adds, on macOS only
 * - The disposable repository has one more commit with a fixed Bun test. It asks for slugs of 60 characters and lies
 *   outside the shared folder, so no model is shown it or can change it.
 * - Nothing of an answer runs because a model sent it. Before each test every path, mode and byte of the sealed tree and
 *   the whole diff are compared with texts that stand in ../test/support/live-followup.ts. One difference ends the run.
 * - The real `test-proposal` command then exports that tree and runs Bun in the macOS sandbox, without network, other
 *   programs or the homes of this Mac. The command itself gets the private state folder of this run as HOME, because Bun
 *   writes its cache there. The tests in the sandbox get a scratch folder as HOME.
 * - The first change, with a limit of 40, fails while its decision is open. The browser and the native client are both
 *   refused, with that decision and with a new one. The second change passes. The third one passes after the restart.
 * - An approval that names an earlier change is refused as stale, also when that earlier change had passed its test.
 * - Each result is saved and read as one record in the exact bytes of ../../protocol/proposal-records-v1.json. The
 *   person's branch then holds the tree that passed last.
 * - `proposal-tests.json` lists each result with its candidate and tree, which are those of `result.json`.
 * Run `bun --no-install test ./test/support/live-followup.test.ts` on the same Mac first. It takes the same steps with
 * scripted answers, so it finds what would stop the helper before a prompt costs anything.
 *
 * What it cannot see
 * - Who wrote an answer. Model and effort are the coordinator's words, and `result.json` lists them as claimed.
 * - The product's own model client, its sign-in, Cloudflare and the real windows. Protocol clients take the steps.
 * - Without proposal tests, whether the code works. It then compares the exact lines that were asked for and runs
 *   nothing. The only proof in the task itself is the merge marker check, with and without them.
 * - With them, whether any other code works. They prove one fixed rule about slugs. No test calls the label of the third
 *   change, which is only compared. A model whose code is right in other words still fails this run.
 * - The confirmation in the Mac app, its own writer of the records and the helper inside a built app. The variable
 *   stands for the first, the harness writes the records, and the helper runs from source with the Bun that runs this.
 *   `crates/app/tests/page.rs` covers the first two with a scripted model.
 *
 * It reads no credential and opens no connection beyond this computer. Failures print codes, digests, paths and fixed
 * words, and never a prompt or an answer. The folder keeps both, so delete it when the evidence is recorded.
 * `result.json` exists only after everything held, and its digests link each prompt and each reply to the revision that
 * came of it. ../test/support/live-followup.test.ts runs the same journey offline.
 *
 * The state of the host is never in that folder. It is in `studio-run-*` in TMPDIR, whose real path may have at most 64
 * bytes, and the disposable repository is in `studio-app-*` beside it. Both are private and are removed when the run
 * ends, also after a failure. A run that is killed or exceeds its whole time can leave them, so delete them then.
 */
import { expect, test } from "bun:test"
import { rmSync } from "node:fs"
import {
  consentOf, EFFORT, modelOf, rehearsalFolder, rehearse, REHEARSAL_MS, stateFolder, TURNS
} from "../test/support/live-followup.ts"

test("three live answers become one reviewed change across a restart, and a person makes the branch", async () => {
  const { STUDIO_ACCEPTANCE_DIR = "", STUDIO_ACCEPTANCE_MODEL = "", STUDIO_ACCEPTANCE_PROPOSAL = "" } = process.env
  const model = modelOf(STUDIO_ACCEPTANCE_MODEL)
  const testProposals = consentOf(STUDIO_ACCEPTANCE_PROPOSAL)
  const folder = rehearsalFolder(STUDIO_ACCEPTANCE_DIR)
  const state = stateFolder()
  try {
    const result = await rehearse({ folder, state, model, answeredBy: "coordinator", testProposals })
    expect(result).toMatchObject({ answeredBy: "coordinator", claimed: { model, effort: EFFORT }, restarts: 1 })
    expect(result.turns).toHaveLength(TURNS)
  } finally {
    rmSync(state, { recursive: true, force: true })
  }
}, REHEARSAL_MS)
