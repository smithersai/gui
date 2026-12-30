/**
 * Writes stand-ins for installed programs, so the code under test can start one by its path alone.
 *
 * A `#!` line cannot name Bun itself, because that line has no quotes and a space ends the path. The Bun of the
 * installed Mac app is inside "Smithers Studio.app".
 */
import { chmodSync, writeFileSync } from "node:fs"

/** Single quotes keep every character literal except a single quote. */
const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Puts `source` into `<program>.mjs` and makes `program` run it with Bun. Each `exec` keeps the process, so its id,
 * signals and pipes are those of the script. A shell adds three names to the environment, and `env` removes them.
 * `env` would take a Bun path with an equals sign for a variable, so such a path does not work.
 */
export function writeProgram(program: string, source: string, bun: string = process.execPath): void {
  const script = `${program}.mjs`
  writeFileSync(script, source)
  writeFileSync(program, `#!/bin/sh
exec /usr/bin/env -u PWD -u SHLVL -u _ ${quote(bun)} --no-install ${quote(script)} "$@"
`)
  chmodSync(program, 0o700)
}
