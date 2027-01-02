/**
 * Asks a person in their own terminal for one run of a proposal's tests in their scratch sandbox on Smithers Cloud,
 * through a flow inside that sandbox. The app copies the command with the identity of the proposal that it shows.
 *
 * It previews first. It sends only after the person typed SEND, and only then asks for the token. The token is never
 * an argument, an environment variable, a file or a part of any output.
 *
 * `promptDelegation` asks before a host lets a sandbox schedule and confirm its jobs. It sends nothing itself.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { writeSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { isatty } from "node:tty"
import { isDeepStrictEqual } from "node:util"
import { cloudCheck } from "./cloud-check.ts"
import { cloudDelegation, type Delegation } from "./cloud-delegation.ts"
import { CLOUD_ORIGIN, TEST_ARGUMENTS, TEST_TIMEOUT } from "./cloud-exec.ts"
import { CLOUD_FLOW } from "./cloud-flow.ts"

export interface CloudTerminalIO {
  /** True only if input, output and errors all belong to a terminal. */
  readonly tty: boolean
  /** One typed line, or null if the person ended or interrupted it. */
  ask(prompt: string, hidden: boolean): string | null
  write(line: string): void
  /** Comes right before the send. From then on a signal must not end this process, so that the ledger can close. */
  sending?(): void
  /** Gives the signals back, for a process that goes on after its questions. */
  close?(): void
}

/** These only stop a damaged command before the first question. The sealed proposal decides what is right. */
const TASK = /^\w[\w.:-]{0,199}$/
/** The same grammar as in settings.ts. */
const REPO = /^[a-z0-9][a-z0-9-]{0,39}$/
const OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SANDBOX = /^sb-[0-9a-z]{8}$/
const PATH = /^(?!-)[\w.-]+(?:\/[\w.-]+)*$/
/** The Smithers release that a manifest with a flow has to name. */
const FLOW_ENGINE = "1.0.0-rc.31"
/** The whole script of the reader. Nothing that a person typed is ever put into it. */
const READ = `IFS= read -r line && printf %s "$line"`
const MAX_LINE = 64 * 1024
/** Characters that a terminal does not show as they are, also those that turn the direction of a line. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u

const CANCELED = "Canceled. Nothing was sent."
const NO_TERMINAL = "Run this command yourself in a terminal, without a pipe or a file. Nothing was sent."
const NO_SANDBOX = "That is not a sandbox id. Nothing was sent."
const BAD_TOKEN = "The token must not contain a space or a control character. Nothing was sent."
/** What the person accepts with CONNECT. */
const DELEGATION = [
  "Smithers Cloud picks the next batch of jobs from your local queue. The sandbox must start a flow before " +
    "every attempt, check and review, then confirm its result. Studio waits for confirmation before accepting a result.",
  "If scheduling fails, jobs stay queued until you retry or stop them. If confirmation fails, Studio keeps the result here. " +
    "To retry either step, type RETRY in this terminal and press Return. This can start queued jobs without " +
    "repeating finished work.",
  "The sandbox gets fixed programs, a random ID per round, anonymous queue positions grouped by task, running job " +
    "counts per task, free slots, job types and hashes of runs and receipts. Scheduling and confirmation send no " +
    "names, source code, prompts, model answers or model credentials. Cloud proposal tests require separate approval " +
    "to upload files.",
  "This computer keeps the queue and files, runs your agent clients and Git, and enforces approvals and stops. " +
    "Clients keep their existing permissions. Tests configured to run elsewhere still run there. " +
    "You decide whether to apply a change here.",
  "Use a fresh private Studio folder and your own empty, unshared scratch sandbox. Restart with the same sandbox. " +
    "Each job leaves a record there until you delete the sandbox.",
  "Check your Smithers Cloud and model account quotas. After CONNECT and your token, Studio uses Cloud compute to " +
    "test scheduling, then start a test flow and confirm its result. Studio starts only if all three steps succeed."
].join("\n")
const WARNING = "SEND copies these files into that sandbox. A Smithers Flow there runs the test command once, and a " +
  "second process reads its exit code back. Code there can use the network, and the run uses compute. The flow is " +
  "deleted there at the end, so only the answer on this computer stays."

/** `cloudCheck` explains its own command line, but a person here only answers questions. */
const COMMAND_LINE = /--send|--status|SMITHERS_TOKEN/
const LOST_REPLY = " If an earlier reply was lost, use the status command that was shown before it."
/** The same advice for this terminal, by status. */
const GUIDANCE: Readonly<Record<string, string>> = {
  invalid: "These answers could not be used. This call sent nothing.",
  refused: "The proposal, files or sandbox name could not be used. This call sent nothing." + LOST_REPLY,
  preview: "Nothing was sent. Sending uploads the files and uses compute in the sandbox. Studio does not " +
    "reserve the sandbox. Read the manifest, then type SEND to send exactly this.",
  signed_out: "There was no token. This call sent nothing." + LOST_REPLY,
  not_ready: "The token has an unusable format, or the environment overrides TLS, sets a proxy or turns on " +
    "verbose fetch. Correct that first. This call sent nothing." + LOST_REPLY,
  moved: "The proposal was not current or was being applied, so no result applies to it. An attempt may still " +
    "have run. Look in the sandbox before you preview the current revision with a new attempt." + LOST_REPLY
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
const isPositive = (text: string): boolean => /^[1-9][0-9]*$/.test(text) && Number.isSafeInteger(Number(text))
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** A result as this terminal shows it. Only advice about the command line of `cloudCheck` changes. */
function forTerminal(result: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const { guidance, status } = result
  if (typeof guidance !== "string" || !COMMAND_LINE.test(guidance)) return result
  return { ...result, guidance: GUIDANCE[String(status)] ?? "Look in the sandbox before you send again." }
}

/** True for a full path that looks on the screen like the one that a shell gets. */
const isPlain = (path: string): boolean => isAbsolute(path) && !UNSEEN.test(path)

/** True for a token without a space or a character that a terminal hides. */
const isToken = (text: string): boolean => !/\s/.test(text) && !UNSEEN.test(text)

/** One word for a shell, whatever the path contains. */
const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`

/**
 * Works in any folder. Like the command that the app copies, it starts without the variables of the shell, and Bun
 * reads no settings from that folder.
 */
const statusCommand = (home: string, confirmation: string): string =>
  [
    "/usr/bin/env", "-i", "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    quoted(process.execPath), "--cwd=/", "--no-env-file", "--no-install", quoted(resolve(process.argv[1] ?? "")),
    "cloud-status", confirmation, "--home", quoted(resolve(home))
  ].join(" ")

/** Writes at once, because the next step may block this process until the person answers. */
function put(text: string): void {
  const bytes = Buffer.from(text)
  for (let at = 0; at < bytes.length;) at += writeSync(1, bytes, at)
}

/** Runs a fixed program on this terminal and returns its output, or null if it failed or was interrupted. */
function run(program: string, ...args: readonly string[]): string | null {
  try {
    const { status, stdout } = spawnSync(program, args, {
      cwd: "/", env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", maxBuffer: MAX_LINE, stdio: ["inherit", "pipe", "ignore"]
    })
    // A program that succeeded without any output gives an empty text, and never null.
    return status === 0 ? String(stdout ?? "") : null
  } catch {
    return null
  }
}

/**
 * Drops what was typed but not read. The rest of a hidden answer would otherwise reach the next program on this
 * terminal, which would show it. Without icanon an unfinished line can be read too, and min 0 never waits for more.
 */
function discard(): void {
  if (run("/bin/stty", "-icanon", "min", "0", "time", "0") !== null) run("/bin/cat")
}

/**
 * No echo, and no key that suspends. Otherwise Ctrl-Z would return to the shell in the middle of a hidden answer. Only
 * macOS has the second key. Ctrl-Z then becomes a part of the answer, and no token may contain it.
 */
export const hiddenMode = (platform: NodeJS.Platform): readonly string[] =>
  ["-echo", "susp", "undef", ...(platform === "darwin" ? ["dsusp", "undef"] : [])]

/**
 * Reads one line. Ctrl-C ends the reader at once, and this process then restores the terminal. A trap in the reader
 * would not do, because the Bash of macOS runs it only after the next Return.
 */
function ask(prompt: string, hidden: boolean): string | null {
  const flags = run("/bin/stty", "-g")?.trim()
  if (!flags) return null
  let line: string | null = null
  try {
    // The echo ends before the question appears, so an early paste stays hidden too.
    if (hidden && run("/bin/stty", ...hiddenMode(process.platform)) === null) return null
    put(prompt)
    line = run("/bin/bash", "--noprofile", "--norc", "-p", "-c", READ)
    return line
  } finally {
    // This comes before the echo returns, also after a signal or a paste of several lines.
    if (hidden) discard()
    if (run("/bin/stty", flags) === null) run("/bin/stty", "echo", "icanon", "susp", "^Z")
    if (hidden || line === null) put("\n")
  }
}

/**
 * The person at this terminal. A signal during a question waits until the terminal is restored. It then ends this
 * process before anything is sent, because `cloudTerminal` lets a waiting signal in before it sends. From the send on
 * a signal does nothing, and this process ends after the answer.
 */
function terminal(): CloudTerminalIO {
  let isSending = false
  const signals = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const
  const end = (): void => {
    // An exit during the send would lose its answer and leave the ledger open.
    if (!isSending) process.exit(2)
  }
  for (const name of signals) process.on(name, end)
  // After a line that could not be shown there are no more questions, so nobody confirms what they did not see.
  let isLost = false
  return {
    tty: [0, 1, 2].every((fd) => isatty(fd)),
    ask(prompt, hidden) {
      if (isLost) return null
      try {
        return ask(prompt, hidden)
      } catch {
        return null
      }
    },
    write(line) {
      try {
        put(`${line}\n`)
      } catch {
        isLost = true
      }
    },
    sending() {
      isSending = true
    },
    close() {
      for (const name of signals) process.off(name, end)
    }
  }
}

/** The path of one file in a manifest, or null if the entry is not usable. */
const pathOf = (file: unknown): string | null =>
  isRecord(file) && typeof file.path === "string" && isDigest(file.sha256) ? file.path : null

/** The confirmation of a preview, or null unless it covers a flow for exactly what was asked. */
function confirmationOf(result: Readonly<Record<string, unknown>>, asked: object): string | null {
  const { confirmation, manifest } = result
  if (!isRecord(manifest)) return null
  const {
    attempt, commandSha256, files, flow, homeSha256, origin, proposal, sandbox, test, timeout, version
  } = manifest
  if (!isRecord(flow) || !Array.isArray(files)) return null
  const shown = {
    attempt, files: files.map(pathOf).sort(), flow, origin, proposal, sandbox, test, timeout, version
  }
  const expected = {
    ...asked,
    flow: { name: CLOUD_FLOW, run: flow.run, engine: FLOW_ENGINE, replay: true },
    origin: CLOUD_ORIGIN,
    test: `bun ${TEST_ARGUMENTS}`,
    timeout: TEST_TIMEOUT,
    version: 1
  }
  const isExact = [flow.run, commandSha256, homeSha256].every(isDigest) && isDeepStrictEqual(shown, expected)
  // The person confirms the manifest on the screen, so the confirmation has to be the digest of exactly that one.
  const digest = sha256(JSON.stringify(manifest))
  return isExact && confirmation === digest ? digest : null
}

/**
 * Runs `cloud-flow` for the words TASK REVISION REPO BASE CANDIDATE TREE. Returns the exit code of `cloudCheck` after a
 * send, and 2 if nothing was sent or no answer was read.
 */
export async function cloudTerminal(
  home: string,
  words: readonly string[],
  io: CloudTerminalIO = terminal(),
  check: typeof cloudCheck = cloudCheck
): Promise<number> {
  // Only the hidden question gives a token. An inherited one is ignored, and nothing started here may see it.
  delete process.env.SMITHERS_TOKEN
  const stop = (line: string): number => {
    io.write(line)
    return 2
  }
  const [task = "", revision = "", repo = "", base = "", candidate = "", tree = ""] = words
  const isWhole = words.length === 6 && TASK.test(task) && isPositive(revision) && REPO.test(repo) &&
    isDigest(candidate) && OBJECT.test(base) && OBJECT.test(tree) && base.length === tree.length
  if (!isWhole) return stop("This command is not complete. Copy it again from Evidence in Smithers Studio. Nothing was sent.")
  if (!io.tty) return stop(NO_TERMINAL)
  // The status command is the only way back to a lost answer, so its paths have to be usable before the first question.
  if (![process.execPath, process.argv[1] ?? "", resolve(home)].every(isPlain)) {
    return stop("The path of Smithers Studio or of its folder is missing or cannot be shown safely. Nothing was sent.")
  }

  io.write(`Task ${task} at revision ${revision} in ${repo}. This makes a preview first and sends nothing yet.`)
  const sandbox = io.ask("Id of your own empty scratch sandbox: ", false)?.trim()
  if (!sandbox) return stop(CANCELED)
  if (!SANDBOX.test(sandbox)) return stop(NO_SANDBOX)
  const typed = io.ask("Test files and every file they need, such as scripts/check-bundle.test.mjs, with spaces between: ", false)?.trim()
  if (!typed) return stop(CANCELED)
  const files = typed.split(/ +/)
  if (new Set(files).size !== files.length || !files.every((file) => PATH.test(file))) {
    return stop("Name each file once by its plain path in the project, without quotes or options. Nothing was sent.")
  }
  const number = io.ask("Attempt number, or only Return for 1: ", false)?.trim()
  if (number === undefined) return stop(CANCELED)
  const attempt = number === "" ? "1" : number
  if (!isPositive(attempt)) return stop("The attempt must be a whole number from 1. Nothing was sent.")

  const args = [home, task, revision, sandbox, attempt, "--flow", ...files]
  const preview = await check(args, undefined).catch(() => null)
  if (preview === null) return stop("The preview failed. Nothing was sent.")
  if (preview.exit !== 0 || preview.result.status !== "preview") {
    return stop(JSON.stringify(forTerminal(preview.result)))
  }
  const confirmation = confirmationOf(preview.result, {
    attempt: Number(attempt),
    files: [...files].sort(),
    proposal: { task, repo, revision: Number(revision), base, candidate, tree },
    sandbox
  })
  if (confirmation === null) {
    return stop("The preview is not for exactly this proposal. Copy the command again from Evidence. Nothing was sent.")
  }
  const recovery = "If no answer appears or it is unknown, the tests may still have run. Do not send again. " +
    `This reads the saved result and sends nothing:\n  ${statusCommand(home, confirmation)}`
  io.write(JSON.stringify(forTerminal(preview.result), null, 2))
  io.write(WARNING)
  io.write(recovery)

  if (io.ask("Type SEND to send exactly this, or press Return to stop: ", false) !== "SEND") return stop(CANCELED)
  const token = io.ask("Smithers Cloud pairing token, not the Studio pairing code. It stays hidden and is not saved: ", true)?.trim()
  if (!token) return stop(CANCELED)
  if (!isToken(token)) return stop(BAD_TOKEN)
  // A signal that arrived during a question gets its turn here and ends this process before the send.
  await new Promise<void>((done) => setTimeout(done, 0))
  io.sending?.()
  io.write("Sending at most once. Ctrl-C does not stop it now. Keep this terminal open until the answer appears.")
  const answer = await check([...args, "--send", confirmation], token).catch(() => null)
  if (answer === null) return stop(`No answer could be read. ${recovery}`)
  // The answer stays the last line, so it is easy to copy.
  if (answer.result.status === "unknown") io.write(recovery)
  io.write(`Answer for task ${task} at revision ${revision}, tree ${tree}:`)
  io.write(JSON.stringify(forTerminal(answer.result)))
  return answer.exit
}

/**
 * Asks for everything that `cloud-serve` needs and sends nothing. Returns undefined if the person stopped or an answer
 * could not be used, after a line that says so. The signals are free again when it returns.
 */
export async function promptDelegation(
  home: string,
  sandbox: string,
  io: CloudTerminalIO = terminal(),
  connect: typeof cloudDelegation = cloudDelegation
): Promise<Delegation | undefined> {
  // Only the hidden question gives a token. An inherited one is ignored, and no client of the host may see it.
  delete process.env.SMITHERS_TOKEN
  const stop = (line: string): undefined => {
    io.write(line)
    return undefined
  }
  try {
    if (!SANDBOX.test(sandbox)) return stop(NO_SANDBOX)
    if (!io.tty) return stop(NO_TERMINAL)
    // These paths appear here and in the next steps, so they have to look like what a shell gets.
    if (![process.execPath, process.argv[1] ?? "", resolve(home)].every(isPlain)) {
      return stop("The path of Smithers Studio or of its folder is missing or cannot be shown safely. Nothing was sent.")
    }

    io.write(`Sandbox ${sandbox} on Smithers Cloud for the Studio folder ${quoted(resolve(home))}.`)
    io.write(DELEGATION)
    if (io.ask("Type CONNECT to accept this, or press Return to stop. ", false) !== "CONNECT") return stop(CANCELED)
    const token = io.ask("Enter your Smithers Cloud pairing token. The Studio pairing code won’t work here. " +
      "Your token stays hidden and is not saved. ", true)?.trim()
    if (!token) return stop(CANCELED)
    if (!isToken(token)) return stop(BAD_TOKEN)
    // A signal that arrived during a question gets its turn here and ends this process before anything is sent.
    await new Promise<void>((done) => setTimeout(done, 0))
    try {
      return connect(sandbox, token)
    } catch {
      // The reason stays unsaid, because it might repeat the token.
      return stop("The token or the network settings of this terminal could not be used. Nothing was sent.")
    }
  } finally {
    io.close?.()
  }
}
