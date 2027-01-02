/**
 * Every command of main.ts but `surfaces`, which surfaces.ts runs. main.ts lists them all with their exit codes
 * and loads this file only for these.
 */
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { homedir } from "node:os"
import { basename, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { AppError, connectClient, GIT, openStudio, SESSION_FILE, type Studio } from "./app.ts"
import { type Arguments, HOME } from "./arguments.ts"
import { loadBrowser } from "./assets.ts"
import { cloudCheck } from "./cloud-check.ts"
import { type Delegation, preflight } from "./cloud-delegation.ts"
import { cloudTerminal, promptDelegation } from "./cloud-terminal.ts"
import { ProposalTestError, serveProposalTest } from "./proposal-test.ts"
import { LOOPBACK } from "./server.ts"
import { CONFIRMATIONS, readSettings, SettingsError } from "./settings.ts"
import { askVoice, bridgeVoice, previewCloud, registration } from "./voice-client.ts"
import { VoiceError } from "./voice-session.ts"

const STUDIO = fileURLToPath(new URL("../../", import.meta.url))
/** Studio installs no command of its own, so a next step repeats the way that the person started this one. */
const quoted = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`
const ENTRY = resolve(process.argv[1] ?? "")
const near = relative(process.cwd(), ENTRY)
/**
 * ChatGPT starts `voice-mcp` in `/`, and a person then pastes the next step in any folder. So from there both
 * paths are absolute, and Bun is kept out of that folder as in `registration`.
 */
const PROGRAM = (process.cwd() === "/"
  ? [process.execPath, "--cwd=/", "--no-env-file", "--no-install", ENTRY]
  : [process.argv0, near.startsWith("..") ? ENTRY : near]).map(quoted).join(" ")
const IN_APP = ENTRY.endsWith(".app/Contents/Resources/studio/host/src/main.js")
const next = (home: string, command: string): string =>
  `${PROGRAM} ${command}${home === HOME ? "" : ` --home ${quoted(home)}`}`
const USAGE = `Usage: ${PROGRAM} <command> [--home PATH]
  init --repo PATH   write a settings file for one repository, then review it
  check              explain the settings and test every account
  serve              run the host until it is stopped
  pair               print the browser address and its pairing code
  mcp AGENT          connect an agent from settings over standard input and output
  status             show whether the host runs
  stop               end the host and keep all work

ChatGPT voice, explained in CHATGPT.md
  voice-status       print whether access is open, and the command that registers Studio once
  voice-inspect      print the same, and whether a task status was read through this access
  voice-open REPO MODEL BASE
                     let ChatGPT start, follow up and stop tasks there for up to 60 minutes
  voice-focus REPO MODEL BASE TASK REVISION
                     let ChatGPT follow up and stop only this task for up to 60 minutes
  voice-preview-cloud TASK REVISION CONFIRMATION EXPIRES_AT
                     print the saved exit code of that manual Cloud command and a ticket for it
                     while voice-focus is open on exactly this task and revision, and share nothing,
                     EXPIRES_AT is the expiresAt that voice-focus or voice-status showed you
  voice-share-cloud TASK REVISION CONFIRMATION EXPIRES_AT TICKET
                     let ChatGPT read the exit code that voice-preview-cloud showed you,
                     TICKET comes from that preview and fits only that code on that same access
  voice-close        end that access and drop its connections
  voice-mcp          connect ChatGPT over standard input and output while access is open

Smithers Cloud, for the tests of one proposal in your own scratch sandbox
  cloud-flow TASK REVISION REPO BASE CANDIDATE TREE
                     ask for the sandbox and files, preview a run through a flow in that sandbox,
                     and send it only after you type SEND and a hidden token in this terminal,
                     Evidence in Smithers Studio copies this command for the proposal it shows
  cloud-status CONFIRMATION
                     print the saved result of an earlier send, and send nothing

Smithers Cloud scheduling for a separate Studio folder
  cloud-serve SANDBOX --home PATH
                     let your scratch sandbox pick the next jobs from the local queue,
                     start a flow for each attempt, check and review, and confirm each result.
                     Agent clients and Git run on this computer. Type CONNECT and enter a hidden
                     token to test the connection and start the host. If Cloud pauses,
                     type RETRY here and press Return to retry scheduling or confirmation.
                     This can start queued jobs without repeating finished work.`
/** How many words a command takes, including its own name. Every other one stands alone. */
const WORDS: Readonly<Record<string, number>> = {
  mcp: 2, "voice-open": 4, "voice-focus": 6, "voice-preview-cloud": 5, "voice-share-cloud": 6,
  "cloud-flow": 7, "cloud-status": 2, "cloud-serve": 2
}
const GPUI_PAGE = "/gpui/index.html"
const GPUI_SERVED = "HTTP/1.1 200 "
/** How long `pair` waits for the host to say whether it serves that page. */
const GPUI_MS = 1_000

/** Carries a message for the person who typed the command. */
class Stop extends Error {}
const say = (line: string): void => void process.stdout.write(`${line}\n`)
/** Goes to standard error, so the ready line of `serve` stays alone on its own. */
const tell = (line: string): void => void process.stderr.write(`${line}\n`)

interface Session {
  readonly pid: number
  readonly url: string
  readonly socket: string
}

/**
 * The running host, or null. Only an answer on its private socket counts. The process id alone proves
 * nothing, because after a crash the system may give it to a program that `stop` must never end.
 */
async function readSession(home: string): Promise<Session | null> {
  let found: Session
  try {
    found = JSON.parse(readFileSync(join(home, "run", SESSION_FILE), "utf8")) as Session
  } catch {
    return null
  }
  const socket = connect(found.socket)
  const answers = await new Promise<boolean>((done) => {
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
  socket.destroy()
  return answers ? found : null
}

async function requireSession(home: string): Promise<Session> {
  const session = await readSession(home)
  if (session !== null) return session
  // The app starts the host of the usual folder by itself. Any other folder needs the command.
  throw new Stop(`Studio is not running. ${IN_APP && home === HOME
    ? "Open Smithers Studio, or choose Reconnect if it is already open."
    : `Start it with: ${next(home, "serve")}`}`)
}

const settingsFile = (home: string): string => join(home, "settings.json")

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

const RETRY = "RETRY"
/** Fixed words without a cause, because a cause could repeat something private. */
const PENDING = "Cloud paused. Work is waiting for the sandbox to schedule a job or confirm a saved result.\n" +
  "Check the sandbox and your connection. Then type RETRY here and press Return. This can start queued jobs " +
  "without repeating finished work. “Stop work” in Studio cancels the job and discards any pending result. " +
  "What you type here stays hidden."

/**
 * Lets the person ask the sandbox again with RETRY and Return. What they type could be a secret, so it is never shown
 * and only its first few letters are held until Return. Returns the way to end this and restore the terminal.
 */
function listenForRetry(studio: Studio, stop: () => void): () => void {
  const { stdin } = process
  if (!stdin.isTTY) return () => undefined
  let typed = ""
  const enter = (): void => {
    const line = typed
    typed = ""
    if (line === "") return
    if (line !== RETRY) return tell("That was not RETRY, so nothing was sent.")
    tell(studio.retryReceipts() === 0
      ? "No jobs or results are waiting for a retry."
      : "Studio is retrying pending Cloud requests. If a retry fails, this terminal will let you know.")
  }
  const read = (chunk: Buffer): void => {
    for (const key of chunk.toString("latin1")) {
      // A terminal in raw mode sends no signal for Ctrl-C, so it is read here.
      if (key === "\x03") stop()
      else if (key === "\r" || key === "\n") enter()
      else if (key === "\x7f" || key === "\b") typed = typed.slice(0, -1)
      else if (typed.length <= RETRY.length) typed += key
    }
  }
  // A closed terminal ends the host through SIGHUP. This stays, because restoring such a terminal fails as well.
  stdin.on("error", () => undefined)
  stdin.setRawMode(true)
  stdin.on("data", read)
  stdin.resume()
  return () => {
    stdin.off("data", read)
    stdin.setRawMode(false)
    stdin.pause()
  }
}

async function serve(home: string, delegation?: Delegation): Promise<void> {
  const studio = await openStudio({
    home, settings: readSettings(settingsFile(home)), assets: await loadBrowser(STUDIO),
    ...(delegation === undefined ? {} : { delegation, onReceiptPending: () => tell(PENDING) })
  })
  const done = Promise.withResolvers<void>()
  for (const name of SIGNALS) process.on(name, () => done.resolve())
  // One line for the app that started this process. It holds no token.
  say(JSON.stringify({ ready: true, url: studio.url, socket: studio.socket }))
  // Only `cloud-serve` has a delegation, and its token was read before this starts.
  const unlisten = delegation === undefined ? undefined : listenForRetry(studio, () => done.resolve())
  await done.promise
  unlisten?.()
  await studio.close()
}

/** True if both paths lead to one folder, also through a link or in another letter case. */
function isSameFolder(one: string, other: string): boolean {
  if (one === other) return true
  const [first, second] = [one, other].map((path) => statSync(path, { throwIfNoEntry: false }))
  return first !== undefined && second !== undefined && first.dev === second.dev && first.ino === second.ino
}

/** Runs the real test in the sandbox. The first signal cancels it, and a second one ends this process as usual. */
async function isConfirmed(delegation: Delegation): Promise<boolean> {
  const canceled = new AbortController()
  const cancel = (): void => canceled.abort()
  for (const name of SIGNALS) process.once(name, cancel)
  try {
    return await preflight(delegation, canceled.signal) && !canceled.signal.aborted
  } catch {
    // The reason stays unsaid, because it might repeat the token.
    return false
  } finally {
    for (const name of SIGNALS) process.off(name, cancel)
  }
}

/** Runs a host that accepts a job only after a flow in the person's own sandbox confirmed it. Returns the exit code. */
async function cloudServe(home: string, sandbox: string): Promise<number> {
  if (isSameFolder(home, HOME)) {
    throw new Stop("Name a fresh private folder with --home PATH. The usual Studio folder cannot be used for this.")
  }
  // Both of these stop before the person types a token. `serve` reads the settings again.
  readSettings(settingsFile(home))
  if ((await readSession(home)) !== null) throw new Stop("Studio already runs in that folder. Stop it first.")
  const delegation = await promptDelegation(home, sandbox)
  if (delegation === undefined) return 2
  tell("Testing scheduling in the sandbox, then starting a test flow and confirming its result. Ctrl-C cancels this.")
  if (!await isConfirmed(delegation)) {
    throw new Stop("Studio could not verify all three steps and did not start. The test may have run in the sandbox. " +
      "Check the sandbox, the token and your connection before you try again.")
  }
  tell("The sandbox chose the expected jobs, started a test flow and confirmed its result. Studio starts here. Ctrl-C stops it.")
  tell("The native app reaches this host only if it uses exactly this folder. Opened as usual, it starts its own host " +
    `without this sandbox.\n  ${quoted(home)}`)
  tell("After the ready line appears, open a second terminal in the current folder. This command prints the browser " +
    `address and pairing code there.\n  ${next(home, "pair")}`)
  await serve(home, delegation)
  return 0
}

/**
 * Whether the host at this address serves the optional GPUI page. The question goes over a plain socket to this
 * computer alone, so it uses no proxy and follows no redirect. Any doubt counts as no.
 */
async function servesGpui(url: string): Promise<boolean> {
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url)?.[1])
  if (!(port <= 65_535)) return false
  const socket = connect({ host: LOOPBACK, port })
  let timer: ReturnType<typeof setTimeout> | undefined
  const served = await new Promise<boolean>((done) => {
    timer = setTimeout(() => done(false), GPUI_MS)
    let answer = ""
    socket.on("connect", () => socket.write(`HEAD ${GPUI_PAGE} HTTP/1.1\r\nHost: ${LOOPBACK}:${port}\r\nConnection: close\r\n\r\n`))
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1")
      if (answer.length >= GPUI_SERVED.length) done(answer.startsWith(GPUI_SERVED))
    })
    socket.on("error", () => done(false))
    socket.on("close", () => done(false))
  })
  clearTimeout(timer)
  socket.destroy()
  return served
}

async function pair(home: string): Promise<void> {
  const { url } = await requireSession(home)
  const { web } = JSON.parse(readFileSync(join(home, "run", "identity.json"), "utf8")) as { web: string }
  say(`Open ${url}`)
  say(`Pairing code: ${web}`)
  say("Give this code to nobody. Whoever has it can approve work as you.")
  // Alone on its line, so a terminal makes it a link. The person enters the code on the page.
  if (await servesGpui(url)) say(`${url}${GPUI_PAGE}`)
}

async function mcp(home: string, agent: string): Promise<void> {
  if (!/^[a-z0-9-]{1,40}$/.test(agent)) throw new Stop("Name an agent from settings.json.")
  await requireSession(home)
  const path = join(home, "run", `agent-${agent}.sock`)
  if (!existsSync(path)) throw new Stop("Settings do not list this agent.")
  const socket = connect(path)
  const done = Promise.withResolvers<void>()
  socket.once("error", () => done.reject(new Stop("The Studio host ended this connection.")))
  socket.once("close", () => done.resolve())
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
  await done.promise
}

/** The folder as the host names it. Links are resolved, so `--home /tmp/x` finds the same sockets. */
async function voiceHome(home: string): Promise<string> {
  await requireSession(home)
  return realpathSync(home)
}

/** Prints one line for the native app. Only the person runs its `connect`, once, and nothing here ever does. */
async function voice(home: string, ...words: readonly string[]): Promise<void> {
  const folder = await voiceHome(home)
  const { active, base, expiresAt, focus, model, repository, statusChecked } = await askVoice(folder, ...words)
  const register = registration(process.execPath, ENTRY, folder)
  // Without a focus the line has no such key at all. The same holds for `statusChecked` outside `voice-inspect`.
  say(JSON.stringify({ active, repository, model, base, expiresAt, connect: register, focus, statusChecked }))
}

/**
 * Prints one line with the saved Cloud exit code and its ticket, and shares nothing. `voice-share-cloud` needs that ticket,
 * so the host shares the code that the person saw here, on the same access, or nothing.
 */
async function voicePreview(home: string, words: readonly string[]): Promise<void> {
  const [task = "", revision = "", confirmation = "", expiresAt = ""] = words
  const { code, ticket } = await previewCloud(await voiceHome(home), task, revision, confirmation, expiresAt)
  say(JSON.stringify({ code, ticket }))
}

/** Prints one line with the saved result of an earlier Cloud send. It needs no token and no terminal, and sends nothing. */
async function cloudStatus(home: string, confirmation: string): Promise<number> {
  const { exit, result } = await cloudCheck([home, "--status", confirmation], undefined)
  say(JSON.stringify(result))
  return exit
}

/** Keeps a link as it is. An update of Claude Code moves the link and later removes the old version. */
function find(name: string): string | null {
  for (const folder of [join(homedir(), ".local/bin"), ...(process.env.PATH ?? "").split(":")]) {
    const path = resolve(folder, name)
    if (folder !== "" && existsSync(path)) return path
  }
  return null
}

const gitConfig = (repo: string, key: string): string =>
  spawnSync(GIT, ["-C", repo, "config", "--get", key], { encoding: "utf8" }).stdout.trim()

/** Writes what this computer can tell and leaves every permission open for the person to give. */
function init(home: string, repo: string | undefined): void {
  if (repo === undefined) throw new Stop("Name the repository with --repo PATH.")
  const file = settingsFile(home)
  if (existsSync(file)) throw new Stop(`Settings already exist at ${file}. Edit that file.`)
  const path = realpathSync(resolve(repo))
  if (!existsSync(join(path, ".git")) || !lstatSync(join(path, ".git")).isDirectory()) {
    throw new Stop("That folder is not the main checkout of a Git repository.")
  }
  const folders = ["src/", "lib/", "app/", "test/", "tests/", "docs/"].filter((name) => existsSync(join(path, name)))
  const claude = find("claude")
  const [name, email] = [gitConfig(path, "user.name"), gitConfig(path, "user.email")]
  const id = basename(path).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "repository"
  const settings = {
    version: 1,
    author: { name: name || "Your name", email: email || "you@example.com" },
    repositories: [{ id, name: basename(path), path, folders: folders.length > 0 ? folders : ["./"] }],
    models: [{
      id: "opus", name: "Claude Opus", role: "build", family: "opus", model: "claude-opus-5-6", effort: "xhigh",
      account: "Personal Max", client: { kind: "claude-max", program: claude ?? "/path/to/claude", login: "you@example.com" },
      confirmed: []
    }],
    checks: ["merge-markers"], reviewer: null, agents: []
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" })
  say(`Wrote ${file}`)
  say("Review it before you start.")
  const steps = [
    `${settings.repositories[0]?.folders.join(" ")} in ${id} may be sent to the model and changed in private copies.`,
    name === "" || email === "" ? "Set author to your name and address, because the commits carry them." : "",
    claude === null ? "Set client.program to the path of Claude Code. It was not found." : "",
    "Set client.login to the address that is signed in to Claude Code.",
    `Add these words to "confirmed" once each one is true. ${CONFIRMATIONS["claude-max"].join(", ")}`
  ].filter((step) => step !== "")
  for (const [index, step] of steps.entries()) say(`${index + 1}. ${step}`)
  say(`Then run: ${next(home, "check")}`)
}

async function check(home: string): Promise<void> {
  const settings = readSettings(settingsFile(home))
  for (const { files, create, folders, name, path } of settings.repositories) {
    say(`${name} at ${path}`)
    say(`  models may read and change: ${[...folders, ...files, ...create].join(" ")}`)
  }
  const scratch = join(home, "check")
  let ready = 0
  for (const model of settings.models) {
    const { name, role, route, unconfirmed } = model
    say(`${name} (${role}) ${route.model} at ${route.effort} on ${route.account}, paid by ${route.payer}`)
    if (unconfirmed.length > 0) {
      say(`  not ready: confirm ${unconfirmed.join(", ")} in settings.json`)
      continue
    }
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    try {
      await connectClient(model, realpathSync(scratch)).inspect(new AbortController().signal)
      ready += 1
      say("  ready: the account, model and effort were confirmed. No prompt was sent.")
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unexpected"
      say(`  not ready: ${code}`)
    }
  }
  if (ready === 0) throw new Stop("No model is ready yet, so tasks cannot start. Everything else works.")
}

async function status(home: string): Promise<void> {
  const { pid, url } = await requireSession(home)
  say(`Studio runs at ${url} (process ${pid})`)
  const log = join(home, "logs", "host.jsonl")
  if (existsSync(log)) for (const line of readFileSync(log, "utf8").trimEnd().split("\n").slice(-8)) say(line)
}

async function stop(home: string): Promise<void> {
  const { pid } = await requireSession(home)
  process.kill(pid, "SIGTERM")
  for (let waited = 0; waited < 15_000; waited += 50) {
    if ((await readSession(home)) === null) return say("Studio stopped. Unfinished work is kept and shown at the next start.")
    await Bun.sleep(50)
  }
  throw new Stop("Studio is still ending its work. Check again shortly.")
}

/** Runs one command. Null stands for words that could not be read. Returns the exit code. */
export async function main(asked: Arguments | null): Promise<number> {
  const [command, name] = asked?.words ?? []
  if (asked === null || asked.words.length !== (WORDS[command ?? ""] ?? 1) || (asked.repo !== undefined && command !== "init")) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const { home, repo, words } = asked
  try {
    switch (command) {
      case "init": init(home, repo); break
      case "check": await check(home); break
      case "serve": await serve(home); break
      case "test-proposal": await serveProposalTest(home); break
      case "pair": await pair(home); break
      case "mcp": await mcp(home, name ?? ""); break
      case "status": await status(home); break
      case "stop": await stop(home); break
      case "voice-status": await voice(home, "status"); break
      case "voice-inspect": await voice(home, "inspect"); break
      case "voice-open": await voice(home, "open", ...words.slice(1)); break
      case "voice-focus": await voice(home, "focus", ...words.slice(1)); break
      case "voice-preview-cloud": await voicePreview(home, words.slice(1)); break
      case "voice-share-cloud": await voice(home, "share-cloud", ...words.slice(1)); break
      case "voice-close": await voice(home, "close"); break
      case "voice-mcp": await bridgeVoice(await voiceHome(home)); break
      case "cloud-flow": return await cloudTerminal(home, words.slice(1))
      case "cloud-status": return await cloudStatus(home, name ?? "")
      case "cloud-serve": return await cloudServe(home, name ?? "")
      default:
        process.stderr.write(`${USAGE}\n`)
        return 2
    }
    return 0
  } catch (error) {
    const known = error instanceof Stop || error instanceof SettingsError || error instanceof AppError ||
      error instanceof VoiceError || error instanceof ProposalTestError
    process.stderr.write(`${known ? error.message : "Studio stopped because of an unexpected problem."}\n`)
    // `cloud-serve` holds a token, so its raw errors are never shown.
    if (!known && command !== "cloud-serve" && process.env.STUDIO_DEBUG === "1") console.error(error)
    return error instanceof VoiceError && error.code === "not_inspectable" ? 2 : 1
  }
}
