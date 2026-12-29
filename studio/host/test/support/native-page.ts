/**
 * Uses the real native page through the compiled `crates/app/examples/page.rs`. The page joins a host that
 * already runs and can never start one: without `settings.json` in the folder the app refuses to.
 *
 * The page shows what a model wrote, and the driver prints the page when it gives up. So nothing of its output
 * is passed on. An error names the command, a place in the source and, for a known cause, fixed words.
 */
import { spawn } from "node:child_process"
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"

/** The driver itself gives up after 60 seconds, and then says where. */
const COMMAND_MS = 75_000
const QUIT_MS = 10_000
const MAX_ERRORS = 64 * 1024
/** How the messages of the driver start that say something without the page. */
const KNOWN = ["waited too long", "the keyboard cannot reach", "usage: page", "this needs Bun", "the host", "no window", "a picture"]

type Fields = Record<string, unknown>

export interface NativePage {
  readonly type: (text: string) => Promise<void>
  /** Moves with Tab to the control whose label starts like this and presses Return. It waits until it can. */
  readonly choose: (label: string) => Promise<void>
  readonly wait: (text: string) => Promise<void>
  /** Everything that a screen reader can say about the page. */
  readonly page: () => Promise<string>
  readonly picture: (path: string) => Promise<void>
  /** Quits the app and leaves the host alone. Every command was answered, so the exit status is not judged. */
  readonly close: () => Promise<void>
}

export function checkNativePage(program: string): void {
  let usable = false
  try {
    usable = isAbsolute(program) && statSync(program).isFile()
    accessSync(program, constants.X_OK)
  } catch {
    usable = false
  }
  if (!usable) throw new Error("STUDIO_ACCEPTANCE_GPUI must be the absolute path of the compiled page example")
}

/** `WIDTHxHEIGHT` in pixels, or other words when the file is no PNG. */
export function pictureSize(path: string): string {
  const bytes = readFileSync(path)
  const png = bytes.length > 24 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
  return png ? `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}` : "not a PNG"
}

/** Opens the app on the folder of a running host. `scratch` is its home and working folder. */
export function openNativePage(program: string, home: string, scratch: string): NativePage {
  if (existsSync(join(home, "settings.json"))) throw new Error("With settings.json the native page could start a host")
  if (!existsSync(join(home, "run/session.json"))) throw new Error("The native page needs a running host")
  const child = spawn(program, ["--home", home, "--size", "1280x810"], {
    cwd: scratch, stdio: ["pipe", "pipe", "pipe"],
    // The driver looks for Bun before it opens the page, although it starts nothing here.
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: scratch, TMPDIR: process.env.TMPDIR ?? "/tmp" }
  })

  let over = false
  let errors = ""
  let held = ""
  /** The one command without an answer. Null as an answer means that the driver ended. */
  let waiting: PromiseWithResolvers<Fields | null> | undefined
  const ended = new Promise<void>((done) => {
    const end = (): void => {
      over = true
      waiting?.resolve(null)
      done()
    }
    child.once("close", end)
    child.once("error", end)
  })
  // Writing to a driver that has just ended fails, and its end is reported anyway.
  child.stdin.on("error", () => {})
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk: string) => {
    if (errors.length < MAX_ERRORS) errors += chunk
  })
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    const lines = (held + chunk).split("\n")
    held = lines.pop() ?? ""
    for (const line of lines) {
      try {
        const value: unknown = JSON.parse(line)
        if (typeof value === "object" && value !== null) waiting?.resolve(value as Fields)
      } catch {
        // Only a line of JSON is an answer.
      }
    }
  })

  /** Only the name of a source file, a line number and fixed words leave this function. */
  const cause = (): string => {
    const [, place = "no known place", message = ""] = /panicked at (?:[^\n]*\/)?([\w.-]+:\d+):\d+:\n([^\n]*)/.exec(errors) ?? []
    const known = KNOWN.find((words) => message.startsWith(words)) ?? "it stopped"
    return `${known}, ${place}, exit ${child.exitCode ?? child.signalCode ?? "unknown"}`
  }
  const tell = async (word: string, rest = ""): Promise<Fields> => {
    // The words come from the test. A path is left out, because it says nothing about the page.
    const step = word === "picture" ? word : `${word} ${rest}`.trim().slice(0, 60)
    if (/[\r\n]/.test(rest)) throw new Error("A command for the native page is one line")
    if (over) throw new Error(`The native page was gone before "${step}": ${cause()}`)
    const reply = Promise.withResolvers<Fields | null>()
    waiting = reply
    const timer = setTimeout(() => child.kill("SIGKILL"), COMMAND_MS)
    child.stdin.write(rest === "" ? `${word}\n` : `${word} ${rest}\n`)
    const answer = await reply.promise
    clearTimeout(timer)
    waiting = undefined
    if (answer === null) throw new Error(`The native page did not finish "${step}": ${cause()}`)
    if ("error" in answer) throw new Error(`The native page refused "${step}"`)
    return answer
  }

  return {
    type: async (text) => void await tell("type", text),
    choose: async (label) => void await tell("choose", label),
    wait: async (text) => void await tell("wait", text),
    page: async () => String((await tell("page")).page ?? ""),
    picture: async (path) => {
      if (!isAbsolute(path) || existsSync(path)) throw new Error("A picture needs a new absolute path")
      await tell("picture", path)
    },
    close: async () => {
      if (over) return
      const timer = setTimeout(() => child.kill("SIGKILL"), QUIT_MS)
      child.stdin.end("quit\n")
      await ended
      clearTimeout(timer)
    }
  }
}
