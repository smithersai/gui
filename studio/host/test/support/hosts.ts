/** Starts whole hosts as processes, so a test can end one with SIGKILL and start the next. */
import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { git, makeProject } from "./scripted.ts"

export interface Host {
  readonly child: ChildProcess
  readonly url: string
  readonly socket: string
  readonly tokens: { readonly web: string; readonly native: string }
  readonly kill: () => Promise<void>
}

/** `delay` is how long the scripted model thinks. The caller ends the host with `kill`. */
export async function launch(home: string, project: string, delay: number | "held"): Promise<Host> {
  const child = spawn(process.execPath, ["--no-install", join(import.meta.dir, "host-process.ts"), home, project, String(delay)], {
    stdio: ["ignore", "pipe", "inherit"], env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp" }
  })
  const ended = new Promise<void>((done) => child.once("exit", () => done()))
  const line = await new Promise<string>((done, fail) => {
    child.stdout?.once("data", (chunk: Buffer) => done(chunk.toString()))
    child.once("exit", () => fail(new Error("the host did not start")))
  })
  return {
    ...JSON.parse(line), child,
    kill: async () => {
      child.kill("SIGKILL")
      await ended
    }
  }
}

export interface Place {
  readonly base: string
  readonly project: string
  readonly home: string
  /** One route name for every prompt that reached the scripted model. */
  readonly prompts: () => string[]
  readonly remove: () => void
}

export function makePlace(): Place {
  const { base, project, root } = makeProject()
  const home = join(root, "home")
  return {
    base, project, home,
    prompts: () => {
      const path = join(home, "prompts.log")
      // The file exists a moment before its first line does. Only a line that has ended counts.
      return existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1) : []
    },
    remove: () => rmSync(root, { recursive: true, force: true })
  }
}

export const branches = (project: string): string[] =>
  git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n")
