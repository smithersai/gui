/**
 * The command line side of voice access. It asks the running host and decides nothing itself.
 *
 *   const state = await askVoice(home, "open", repository, model, base)
 *   const state = await askVoice(home, "focus", repository, model, base, task, revision)
 *   const { statusChecked } = await askVoice(home, "inspect")
 *   await bridgeVoice(home)
 *   const command = registration(process.execPath, entry, home)
 *
 * `home` must be the canonical path. A link such as /tmp on macOS can be longer than the folder it names, and
 * the system limits a socket path to about 100 bytes.
 */
import { connect } from "node:net"
import { join } from "node:path"
import {
  CONTROL_MS, MAX_CONTROL_BYTES, VOICE_CONTROL, VOICE_SOCKET, VoiceError, type VoiceProblem, type VoiceReply, type VoiceState
} from "./voice-session.ts"

const quoted = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`

/**
 * The command that registers Studio once. All three paths are absolute. ChatGPT may start the server in any
 * repository, so Bun is told to read neither the `.env` nor the `bunfig.toml` there. The second can run code.
 * The native app compares this text word for word before it offers to copy it.
 */
export const registration = (bun: string, entry: string, home: string): string => [
  "codex", "mcp", "add", "smithers-studio", "--",
  bun, "--cwd=/", "--no-env-file", "--no-install", entry, "voice-mcp", "--home", home
].map(quoted).join(" ")

/** Sends one command and returns the state after it. Every refusal is a VoiceError with a fixed sentence. */
export async function askVoice(home: string, ...words: readonly string[]): Promise<VoiceState> {
  const request = `${JSON.stringify(words)}\n`
  if (Buffer.byteLength(request) > MAX_CONTROL_BYTES) throw new VoiceError("invalid")
  const { promise, reject, resolve } = Promise.withResolvers<string>()
  // A host from before an update answers on its other sockets and does not have this one.
  let problem: VoiceProblem = "unsupported"
  const fail = (): void => reject(new VoiceError(problem))
  const timer = setTimeout(fail, CONTROL_MS)
  let line = ""
  const socket = connect(join(home, "run", VOICE_CONTROL))
  socket.on("connect", () => {
    problem = "unavailable"
    socket.write(request)
  })
  socket.on("data", (chunk: Buffer) => {
    line += chunk.toString("latin1")
    if (line.length > MAX_CONTROL_BYTES) fail()
    else if (line.endsWith("\n")) resolve(line)
  })
  socket.on("error", fail)
  socket.on("close", fail)
  try {
    const reply = JSON.parse(await promise) as VoiceReply
    if (!reply.ok) {
      // `inspect` alone is always valid, so only a host from before it can call it invalid.
      const isOlder = reply.code === "invalid" && words.length === 1 && words[0] === "inspect"
      throw new VoiceError(isOlder ? "not_inspectable" : reply.code)
    }
    return reply.state
  } finally {
    clearTimeout(timer)
    socket.destroy()
  }
}

/**
 * Joins standard input and output to the MCP socket until one side ends. Input goes nowhere else, so ChatGPT
 * cannot send a command of `askVoice`. Rejects when access is closed or ends before the client leaves.
 */
export async function bridgeVoice(home: string): Promise<void> {
  if (!(await askVoice(home, "status")).active) throw new VoiceError("not_open")
  const { promise, reject, resolve } = Promise.withResolvers<void>()
  let hasLeft = false
  const socket = connect(join(home, "run", VOICE_SOCKET))
  const over = (): void => (hasLeft ? resolve() : reject(new VoiceError("ended")))
  socket.on("error", over)
  socket.on("close", over)
  process.stdin.once("end", () => {
    hasLeft = true
  })
  process.stdout.on("error", () => {
    hasLeft = true
    socket.destroy()
  })
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
  await promise
}
