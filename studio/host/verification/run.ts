/**
 * Command line entry of the Studio verification workflow. It always checks the checkout that
 * contains this file. Run it from `studio/host`.
 *
 *   bun --no-install verification/run.ts --group host --run host-1 --state "$HOME/.studio-verification"
 *
 * Standard output carries one JSON line. Progress and advice go to standard error. The exit code is
 * 0 after a pass, 1 when a stage did not pass and 2 when there is no verdict.
 */
import { writeSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { type ErrorCode, GROUPS, isGroup, runProgram, type Status, VerificationError, verify } from "./flow.ts"

const STUDIO = fileURLToPath(new URL("../../", import.meta.url))

const USAGE = `Usage
  bun --no-install verification/run.ts --group <group> --run <id> --state <directory>
      [--retry <id>] [--depth <4-7>]

  --group   ${GROUPS.join(", ")}
  --run     names this run, in lowercase letters, digits and hyphens
  --state   an absolute path to a private directory outside the checkout
  --retry   approves one repeat of the stage that stopped the run
  --depth   depth of the formal check, 4 by default`

const ADVICE: Record<Exclude<Status, "passed">, string> = {
  failed: "Read the log and fix the cause, then start a new run.",
  unverified: "The program exited cleanly without proof of its work. Look for an empty or truncated suite.",
  drifted: "The inputs changed during the run. Start a new run once the checkout is quiet.",
  interrupted: "The stage did not finish. Read its log, then approve a repeat with a new --retry id.",
  timed_out: "The stage reached its time limit. Find out why before you approve a repeat with a new --retry id.",
  output_limit: "The stage printed more than its limit. Read the log and fix the cause.",
  unavailable: "The program could not be started. Put it on PATH, then use a new --retry id.",
  faulted: "The records could not be kept. Read failure.log in the state directory, then use a new --retry id."
}

const REFUSALS: Record<ErrorCode, string> = {
  invalid_input: "An id or the depth is not valid. A retry id must differ from the run id.",
  unsafe_state: "The state directory must be absolute, private to you and outside the checkout.",
  state_locked: "Another invocation is using this state directory. Wait for it to end.",
  state_failed: "The records could not be read or written. Read failure.log in the state directory.",
  input_missing: "A required input is missing from the checkout.",
  unsafe_input: "An input is neither a regular file nor a directory. Links are refused.",
  input_too_large: "The inputs exceed the size limit. Look for generated files.",
  unknown_run: "There is no run with this id to retry. Start it without --retry first.",
  run_conflict: "This run id belongs to another group or depth. Choose a new run id.",
  inputs_changed: "The inputs, tools or rules differ from the ones this run recorded. Choose a new run id.",
  stage_running: "Programs of the interrupted stage are still running. End them, then repeat this command.",
  interrupted: "The run was stopped. Repeat this command to see which stage needs approval.",
  engine_failed: "The workflow engine failed. Read failure.log in the state directory."
}

function parse() {
  try {
    const { values: { depth, group, retry, run, state } } = parseArgs({
      args: process.argv.slice(2),
      options: {
        group: { type: "string" },
        run: { type: "string" },
        state: { type: "string" },
        retry: { type: "string" },
        depth: { type: "string" }
      }
    })
    if (group === undefined || !isGroup(group) || run === undefined || state === undefined) return null
    if (depth !== undefined && !/^\d$/.test(depth)) return null
    return { group, run, state, retry, depth: depth === undefined ? undefined : Number(depth) }
  } catch {
    return null
  }
}

// A blocking write is complete before the process exits, even if the reader is slow.
const print = (value: unknown): void => {
  writeSync(1, `${JSON.stringify(value)}\n`)
}

async function main(): Promise<number> {
  const request = parse()
  if (request === null) {
    console.error(USAGE)
    return 2
  }
  const stop = new AbortController()
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => stop.abort())
  try {
    const report = await verify({
      ...request,
      studio: STUDIO,
      env: process.env,
      runner: runProgram,
      notify: (stage, status) => console.error(`${stage} ${status}`)
    }, stop.signal)
    const last = report.stages.at(-1)
    if (last !== undefined && last.status !== "passed") console.error(ADVICE[last.status])
    print(report)
    return report.passed ? 0 : 1
  } catch (error) {
    const { code, detail } = error instanceof VerificationError ? error : new VerificationError("state_failed")
    console.error(detail === undefined ? REFUSALS[code] : `${REFUSALS[code]} (${detail})`)
    print({ run: request.run, passed: false, refused: code })
    return 2
  }
}

process.exit(await main())
