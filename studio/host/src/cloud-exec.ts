import { randomBytes } from "node:crypto"
import { posix } from "node:path"
import { isSourcePath } from "./changes.ts"
import { flowLines } from "./cloud-flow.ts"
import { type Round, scheduleCommand } from "./cloud-schedule.ts"
import type { Snapshot } from "./cloud-snapshot.ts"

export const CLOUD_ORIGIN = "https://smithers.sh"
/** `test` comes first, because flags before it can make Bun run a package script instead of its test runner. */
export const TEST_ARGUMENTS = "test --no-env-file --no-install"
export const TEST_TIMEOUT = "45s"

/** `exited` says only that the test command ended with this code. It is not a passing proof. */
export type Outcome =
  | { readonly status: "exited"; readonly code: number }
  | { readonly status: "unavailable" | "unknown" | "moved" }

/** `replied` holds the JSON reply to the command. Nothing in it is checked yet. */
type Delivery =
  | { readonly status: "replied"; readonly value: unknown }
  | { readonly status: "unavailable" | "unknown" | "moved" }

const SANDBOX = /^sb-[0-9a-z]{8}$/
/** Visible ASCII only, so a token is never blank and cannot add a header line. */
const TOKEN = /^[!-~]+$/
const JSON_TYPE = /^application\/json\s*(?:;|$)/i
const SIMPLE_PATH = /^[A-Za-z0-9_./-]+$/
const FLOW_RUN = /^[0-9a-f]{64}$/
const TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/
const MAX_FILES = 32
const MAX_SOURCE_BYTES = 48 * 1024
/** Linux refuses one argument above 128 KiB. */
const MAX_COMMAND_BYTES = 100_000
const MAX_RESPONSE_BYTES = 128 * 1024
const TOTAL_MS = 90_000
/** Asks the service to wait longer than the remote test limit but less than `TOTAL_MS`. It may ignore this field. */
const EXEC_TIMEOUT_MS = 75_000
/** GNU `timeout` and the shell use this code and above for their own failures and for signals. */
const FIRST_RESERVED_CODE = 124
const REMOTE_PATH = "/usr/local/bin:/usr/bin:/bin"
const REMOTE_BUN = "/usr/local/bin/bun"
const PROXY_SETTINGS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]

/**
 * Builds the exact command for one sandbox. The same files always give the same text.
 * The text holds private source, so callers show its digest and never the text.
 * With `flowRun` the sandbox runs the tests as an action of its own Smithers Flow. Everything else stays the same.
 */
export function prepare(sandbox: string, files: Snapshot["files"], flowRun?: string): string {
  if (!SANDBOX.test(sandbox)) throw new Error("The sandbox id is not valid.")
  if (flowRun !== undefined && !FLOW_RUN.test(flowRun)) throw new Error("The flow run is not valid.")
  if (files.length === 0 || files.length > MAX_FILES) throw new Error("The cloud check needs 1 to 32 files.")
  if (!files.every(({ path }) => SIMPLE_PATH.test(path) && isSourcePath(path))) {
    throw new Error("A file path is not allowed in the cloud check.")
  }
  if (new Set(files.map(({ path }) => path)).size !== files.length) throw new Error("A file path is repeated.")
  if (files.reduce((total, { content }) => total + content.byteLength, 0) > MAX_SOURCE_BYTES) {
    throw new Error("The files are too large for the cloud check.")
  }
  const ordered = [...files].sort((a, b) => (a.path < b.path ? -1 : 1))
  const tests = ordered.filter(({ path }) => isTestFile(path)).map(({ path }) => `./${path}`)
  if (tests.length === 0) throw new Error("The cloud check needs a test file.")

  // Both forms only set `code` to the exit code of the tests. A flow that cannot confirm it exits before the marker.
  const check =
    flowRun === undefined
      ? [
          "code=0",
          `env -i PATH=${REMOTE_PATH} HOME="$root/home" TMPDIR="$root/tmp" ` +
            `timeout --kill-after=5s ${TEST_TIMEOUT} ${REMOTE_BUN} ${TEST_ARGUMENTS} ` +
            `${tests.map((test) => `"${test}"`).join(" ")} ` +
            "</dev/null >/dev/null 2>&1 || code=$?",
        ]
      : flowLines(tests, flowRun)
  // The whole script is one single-quoted argument.
  if (check.some((line) => line.includes("'"))) throw new Error("The cloud check cannot be quoted.")

  // Only base64, simple paths, the sandbox id and the flow run are inserted, so no value can end a quote.
  // The marker comes last. A failed setup, timeout or cleanup exits without it.
  const script = [
    "exec 2>/dev/null",
    "set -euo pipefail",
    "umask 077",
    `[ -x ${REMOTE_BUN} ]`,
    "root=$(mktemp -d /tmp/studio-check.XXXXXXXXXX)",
    // A test can leave a directory that its owner cannot write to, and `rm` cannot empty it. Only real directories
    // are changed, because a symbolic or hard link can lead outside the root. `rm` alone decides the result.
    'cleanup() { cd / && { find "$root" -type d ! -perm -700 -exec chmod u+rwX {} ";" || true; } && rm -rf -- "$root"; }',
    "trap cleanup EXIT",
    'trap "exit 1" HUP INT TERM',
    'mkdir "$root/home" "$root/tmp" "$root/work"',
    'cd "$root/work"',
    ...ordered.flatMap(({ path, content }) => [
      `mkdir -p "./${posix.dirname(path)}"`,
      `printf %s "${content.toString("base64")}" | base64 -d >"./${path}"`,
    ]),
    ...check,
    `[ "$code" -lt ${FIRST_RESERVED_CODE} ]`,
    "cleanup",
    "trap - EXIT",
    `echo "${marker(sandbox)} $code"`,
    'exit "$code"',
  ].join("\n")
  const command = `/usr/bin/env -i PATH=${REMOTE_PATH} /bin/bash --noprofile --norc -c '${script}'`
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) throw new Error("The cloud command is too large.")
  return command
}

/**
 * Checks the token and the settings of this process. It uses no network and changes nothing.
 * It is false when Bun could print the request, skip the TLS check or use a proxy.
 */
export function readyToSend(token: string): boolean {
  const { env } = process
  return (
    TOKEN.test(token) &&
    env.BUN_CONFIG_VERBOSE_FETCH === undefined &&
    // More than one value turns the TLS check off, so only "1" or no value is accepted.
    (env.NODE_TLS_REJECT_UNAUTHORIZED ?? "1") === "1" &&
    PROXY_SETTINGS.every((name) => !env[name])
  )
}

/**
 * Sends a prepared command once to the user's own scratch sandbox.
 * Before the send, every failure is `unavailable`. After it, the command may have run, so every failure is `unknown`.
 */
export async function execute(
  sandbox: string,
  command: string,
  token: string,
  current: () => boolean,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<Outcome> {
  // The marker ties the command to the sandbox it was prepared for.
  if (!command.includes(marker(sandbox))) return { status: "unavailable" }
  const delivery = await deliver(sandbox, command, token, current, signal, request)
  if (delivery.status !== "replied") return delivery
  const code = exitedCode(delivery.value, sandbox)
  return code === null ? { status: "unknown" } : { status: "exited", code }
}

/**
 * Asks the user's own scratch sandbox once which queued jobs run next. The result holds places in the queue, in order.
 * Every failure, doubt or abort gives null. This process never makes the choice itself and never asks again.
 */
export async function scheduleInCloud(
  sandbox: string,
  token: string,
  round: Round,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<readonly number[] | null> {
  try {
    // A fresh nonce ties the reply to this round, so an older reply never counts.
    const nonce = randomBytes(32).toString("hex")
    const command = scheduleCommand(sandbox, nonce, round)
    const delivery = await deliver(sandbox, command, token, () => !signal.aborted, signal, request)
    if (delivery.status !== "replied" || signal.aborted) return null
    return chosenPlaces(delivery.value, `studio-cloud-schedule ${sandbox} ${nonce} `, round)
  } catch {
    return null
  }
}

/** The only way to send a command. It checks the user and the sandbox first and sends the command at most once. */
async function deliver(
  sandbox: string,
  command: string,
  token: string,
  current: () => boolean,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<Delivery> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(TOTAL_MS)])
  const call = async (path: string, body?: string): Promise<unknown> => {
    const response = await request(`${CLOUD_ORIGIN}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      // Bun can resend a request when a reused connection closes. A fresh connection sends it once.
      keepalive: false,
      signal: limit,
    })
    const value = await readJson(response)
    limit.throwIfAborted()
    return value
  }

  let sent = false
  try {
    limit.throwIfAborted()
    if (!SANDBOX.test(sandbox)) return { status: "unavailable" }
    if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) return { status: "unavailable" }
    if (!readyToSend(token)) return { status: "unavailable" }

    const user = userId(await call("/api/session"))
    if (user === null) return { status: "unavailable" }
    const path = `/api/sandboxes/${sandbox}`
    if (!isOwnScratch(await call(path), sandbox, user)) return { status: "unavailable" }

    if (!current()) return { status: "moved" }
    limit.throwIfAborted()
    sent = true
    const body = JSON.stringify({ command, timeoutMs: EXEC_TIMEOUT_MS })
    return { status: "replied", value: await call(`${path}/exec`, body) }
  } catch {
    // The error can hold server data or the request, so it goes no further.
    return { status: sent ? "unknown" : "unavailable" }
  }
}

function marker(sandbox: string): string {
  return `studio-cloud-check ${sandbox} exited`
}

function isTestFile(path: string): boolean {
  return TEST_FILE.test(path) && !path.split("/").includes("node_modules")
}

/** Returns the id of the signed-in GitHub user. */
function userId(session: unknown): string | null {
  if (!isRecord(session) || session.authenticated !== true || session.authMode !== "github") return null
  const user = session.user
  return isRecord(user) && typeof user.id === "string" && user.id !== "" ? user.id : null
}

/**
 * True when the reply is exactly `{ sandbox }` and shows a ready, empty scratch sandbox that this user owns,
 * with no commits and no other user in it. The service reuses empty sandboxes and the reply can be out of date,
 * so this does not show that the sandbox is clean or unshared.
 */
function isOwnScratch(reply: unknown, sandbox: string, user: string): boolean {
  if (!isRecord(reply) || Object.keys(reply).length !== 1 || !isRecord(reply.sandbox)) return false
  const value = reply.sandbox
  if (!isRecord(value.lease)) return false
  const { driver, viewers } = value.lease
  return (
    value.id === sandbox &&
    value.ownerId === user &&
    value.kind === "empty" &&
    value.repo === null &&
    value.branch === "scratch" &&
    value.isMain === false &&
    value.parentSandboxId === null &&
    value.headCommit === null &&
    Array.isArray(value.commits) &&
    value.commits.length === 0 &&
    value.status === "ready" &&
    Array.isArray(viewers) &&
    viewers.length === 0 &&
    (driver === null || (isRecord(driver) && driver.type === "human" && driver.id === user))
  )
}

/** The service reports its own failures as exit code 1, so a code counts only with its exact marker. */
function exitedCode(value: unknown, sandbox: string): number | null {
  const result = finished(value)
  return result !== null && result.output === `${marker(sandbox)} ${result.code}\n` ? result.code : null
}

/**
 * Returns the chosen places in the queue. Writing them again must give the exact output, so a padded number or any
 * extra character is refused. It does not check that the choice is fair, because the sandbox decides that.
 */
function chosenPlaces(value: unknown, start: string, { slots, queue }: Round): readonly number[] | null {
  const result = finished(value)
  if (result === null || result.code !== 0 || typeof result.output !== "string") return null
  const places = result.output.slice(start.length, -1).split(",").map(Number)
  const valid =
    result.output === `${start}${places.join(",")}\n` &&
    places.length === Math.min(slots, queue.length) &&
    new Set(places).size === places.length &&
    places.every((place) => Number.isInteger(place) && place >= 0 && place < queue.length)
  return valid ? places : null
}

/** Returns an ordinary exit code with the output, which the caller still has to check. */
function finished(value: unknown): { readonly code: number; readonly output: unknown } | null {
  if (!isRecord(value)) return null
  const { exitCode, output, durationMs } = value
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return null
  if (exitCode < 0 || exitCode >= FIRST_RESERVED_CODE) return null
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return null
  return { code: exitCode, output }
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (reader === undefined) throw new Error("The response is empty.")
  try {
    if (response.status !== 200) throw new Error("The request was refused.")
    if (!JSON_TYPE.test(response.headers.get("content-type") ?? "")) throw new Error("The response is not JSON.")
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error("The response is too large.")
      chunks.push(next.value)
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
  } finally {
    void reader.cancel().catch(() => undefined)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
