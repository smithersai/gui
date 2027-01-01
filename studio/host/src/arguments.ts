/** How Studio reads the words that follow `main.ts`. It stays small, because main.ts needs it before it loads anything else. */
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

/** The private folder of one person. `--home PATH` names another one. */
export const HOME = join(homedir(), process.platform === "linux" ? ".local/share/smithers-studio" : "Library/Application Support/Smithers Studio")

export interface Arguments {
  readonly words: readonly string[]
  readonly home: string
  readonly repo: string | undefined
}

/** The words of this process, or null if it has an option that no command knows. */
export function readArguments(): Arguments | null {
  try {
    const { positionals, values } = parseArgs({
      args: process.argv.slice(2), allowPositionals: true,
      options: { home: { type: "string" }, repo: { type: "string" } }
    })
    return { words: positionals, home: resolve(values.home ?? HOME), repo: values.repo }
  } catch {
    return null
  }
}
