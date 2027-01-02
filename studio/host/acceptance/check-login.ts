/**
 * Tells whether a coding account on this computer would pass the checks that Studio makes before a prompt. Nobody
 * has to confirm anything first, and nothing counts as confirmed afterwards. Run it from `studio/host`.
 *
 *   bun --no-install --no-env-file acceptance/check-login.ts claude-max \
 *     --program /absolute/path/to/claude --login ada@example.com --model claude-opus-5-6 --effort xhigh \
 *     [--profile /absolute/path/to/profile]
 *   bun --no-install --no-env-file acceptance/check-login.ts codex-chatgpt \
 *     --program /absolute/path/to/codex --profile /absolute/path/to/profile --model gpt-6.3-astra --effort xhigh
 *
 * What it runs
 * - The `inspect` of the host's own workers, with the same limits on the program, the profile and the version of
 *   Codex. The client answers from its own login. Nothing here signs in, signs out or updates a client.
 * - Claude Code proves the login, the Max plan, the newest Opus and its effort. Codex proves a ChatGPT login, the
 *   newest model of the family and its effort. It reports no plan and no address, so its code claims neither and
 *   `--login` is refused.
 *
 * What it cannot do
 * - Send a prompt. The checks have no function for it, and every command and its input are fixed.
 * - Approve an account. It neither reads nor writes `settings.json`, and the host still asks for every confirmation.
 * - Take a request through Studio. It is no command of Studio and no part of the app, it listens nowhere and it
 *   takes its values from this command line alone.
 *
 * Standard output carries one JSON line with a fixed code, the client, the model and the effort. The last two are
 * null until their form was accepted, so a value in the wrong place is never repeated. No login, path, profile or
 * client output is ever printed. The exit code is 0 when everything was proven, 1 when it was not and 2 for a wrong
 * command. The codes are in ../../protocol/FIRST-RUN.md.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { CodexFailure, createCodexLoginCheck } from "../src/codex.ts"
import type { ClientKind } from "../src/settings.ts"
import { createClaudeMaxLoginCheck, WorkerError } from "../src/worker.ts"

/** The clients that can write code. A client that can only review has no check here. */
export type LoginClient = Extract<ClientKind, "claude-max" | "codex-chatgpt">

/** What each client proved. Only Claude Code reports a plan. */
export const VERIFIED = {
  "claude-max": "login_plan_model_effort_verified",
  "codex-chatgpt": "login_model_effort_verified"
} as const satisfies Record<LoginClient, string>

/** Everything that is ever printed. */
export interface LoginReport {
  readonly code: string
  readonly client: LoginClient
  readonly model: string | null
  readonly effort: string | null
}

interface Pin {
  readonly program: string
  readonly model: string
  readonly effort: string
}
type Request =
  | Pin & { readonly client: "claude-max"; readonly login: string; readonly profile: string | undefined }
  | Pin & { readonly client: "codex-chatgpt"; readonly profile: string }

const USAGE = `Usage: bun --no-install --no-env-file acceptance/check-login.ts <client> <options>
  claude-max     --program PATH --login ADDRESS --model ID --effort LEVEL [--profile PATH]
  codex-chatgpt  --program PATH --profile PATH --model ID --effort LEVEL
`

/** Null stands for words that are not exactly one complete request. */
function readRequest(args: string[]): Request | null {
  try {
    const { positionals, values } = parseArgs({
      args, allowPositionals: true,
      options: {
        program: { type: "string" }, profile: { type: "string" }, login: { type: "string" },
        model: { type: "string" }, effort: { type: "string" }
      }
    })
    const [client, ...others] = positionals
    const { effort, login, model, profile, program } = values
    if (others.length > 0 || program === undefined || model === undefined || effort === undefined) return null
    if (client === "claude-max" && login !== undefined) return { client, program, model, effort, login, profile }
    // Codex cannot say who is signed in. An address that was taken and ignored would look checked.
    if (client === "codex-chatgpt" && login === undefined && profile !== undefined) {
      return { client, program, model, effort, profile }
    }
    return null
  } catch {
    return null
  }
}

/** Each of these codes is one of a fixed list. Any other error could carry a path, so only its presence is told. */
const codeOf = (error: unknown): string =>
  error instanceof WorkerError || error instanceof CodexFailure ? error.code : "unexpected"

async function checkLogin(request: Request, signal: AbortSignal): Promise<LoginReport> {
  const { client, effort, model } = request
  let pin: Pick<LoginReport, "model" | "effort"> = { model: null, effort: null }
  let stateDir: string | null = null
  try {
    // The worker of Claude Code wants a private folder outside every project. The one of Codex makes its own.
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), "studio-login-")))
    const check = request.client === "claude-max"
      ? createClaudeMaxLoginCheck({
        program: request.program, stateDir, login: request.login, model, effort,
        ...(request.profile === undefined ? {} : { profile: request.profile })
      })
      : createCodexLoginCheck({ executable: request.program, profile: request.profile, model, effort })
    pin = { model, effort }
    await check.inspect(signal)
    return { code: VERIFIED[client], client, ...pin }
  } catch (error) {
    return { code: codeOf(error), client, ...pin }
  } finally {
    try {
      if (stateDir !== null) rmSync(stateDir, { recursive: true, force: true })
    } catch {
      // The folder is empty by now, and its error would name a path.
    }
  }
}

async function main(): Promise<number> {
  const request = readRequest(process.argv.slice(2))
  if (request === null) {
    process.stderr.write(USAGE)
    return 2
  }
  // The client has a process group of its own, so Ctrl-C reaches only this program. It then stops the client
  // politely, because one that is killed while it renews its login could sign the person out.
  const stop = new AbortController()
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, () => stop.abort())
  const report = await checkLogin(request, stop.signal)
  process.stdout.write(`${JSON.stringify(report)}\n`)
  return report.code === VERIFIED[report.client] ? 0 : 1
}

if (import.meta.main) process.exit(await main())
