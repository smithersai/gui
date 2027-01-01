/**
 * Keeps a host away from a Studio folder that only a later version can read safely.
 *
 *   const problem = checkMarker(home)     // writes nothing, so it comes before everything else
 *   const problem = keepMarker(home)      // the same under the lease, and then it marks the folder
 *
 * `reader.json` in the Studio folder holds the lowest reader number that may open the state beside it, as in
 * `{"minimumReader":1}`. It is on the disk before the state is opened, so no crash leaves newer state without it. The
 * number only ever goes up. Other fields are ignored, so a later version can add some.
 *
 * When to raise the numbers below
 * - Raise both by one in the change that first writes something an older host would misread, drop or act against. A
 *   rule that an older host would not follow counts too, even if it can open every file. The hold of a failed proposal
 *   test is such a rule.
 * - Leave both alone when an older host can ignore the addition without harm.
 *
 * Limits
 * - Versions from before this file never look for the marker. Nothing here stops them, and nothing shows afterwards
 *   that one of them has run. Only a complete backup makes it safe to go back to them. See ../../mac/RELEASE.md.
 * - Only the host asks. The Mac app's own files in `app/` and the two helpers `surfaces` and `test-proposal` do not.
 */
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync
} from "node:fs"
import { join } from "node:path"

export const MARKER_FILE = "reader.json"
const MARKER_BYTES = 1024

export interface Reader {
  /** The newest state that this host understands. */
  readonly reads: number
  /** The oldest host that may open what this host writes. */
  readonly needs: number
}
const THIS_HOST: Reader = { reads: 1, needs: 1 }

export type MarkerProblem = "marker_unreadable" | "state_too_new"

/** Null without a marker, as in a new folder and in one from an earlier version. Anything but a valid marker throws. */
function readMarker(home: string): number | null {
  let file: number
  try {
    // A link is refused, and a pipe is never waited for.
    file = openSync(join(home, MARKER_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
  try {
    const info = fstatSync(file)
    if (!info.isFile() || info.size > MARKER_BYTES) throw new Error("not a marker")
    const { minimumReader } = JSON.parse(readFileSync(file, "utf8")) as { readonly minimumReader?: unknown }
    if (typeof minimumReader !== "number" || !Number.isSafeInteger(minimumReader) || minimumReader < 1) {
      throw new Error("not a marker")
    }
    return minimumReader
  } finally {
    closeSync(file)
  }
}

function sync(path: string): void {
  const file = openSync(path, "r")
  try {
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

/** Replaces the marker as a whole and waits for the disk, because the state that needs it comes next. */
function writeMarker(home: string, minimumReader: number): void {
  const path = join(home, MARKER_FILE)
  const draft = `${path}.${randomUUID()}`
  try {
    writeFileSync(draft, `${JSON.stringify({ minimumReader })}\n`, { mode: 0o600, flag: "wx" })
    sync(draft)
    renameSync(draft, path)
  } catch (error) {
    rmSync(draft, { force: true })
    throw error
  }
  sync(home)
}

/** Says why this host must not open the folder, or null. It changes nothing. */
export function checkMarker(home: string, { reads }: Reader = THIS_HOST): MarkerProblem | null {
  try {
    return (readMarker(home) ?? 0) > reads ? "state_too_new" : null
  } catch {
    return "marker_unreadable"
  }
}

/** Only for the holder of the lease, before it opens any state. A problem with writing, such as a full disk, throws. */
export function keepMarker(home: string, reader: Reader = THIS_HOST): MarkerProblem | null {
  const problem = checkMarker(home, reader)
  if (problem === null && (readMarker(home) ?? 0) < reader.needs) writeMarker(home, reader.needs)
  return problem
}
