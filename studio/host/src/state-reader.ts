/**
 * Keeps a host away from a Studio folder that only a later version can read safely.
 *
 *   const problem = checkMarker(home)     // writes nothing, so it comes before everything else
 *   const problem = keepMarker(home)      // the same under the lease, and then it marks the folder
 *
 * `reader.json` in the Studio folder holds the lowest reader number that may open the state beside it, as in
 * `{"minimumReader":1}`. It is on the disk before the state is opened, so no crash leaves newer state without it. The
 * number only ever goes up. Unknown fields are ignored, so a later version can add some.
 *
 * A folder that delegates its work has the number 2 and names its one sandbox in the same file, as in
 * `{"minimumReader":2,"delegation":{"sandbox":"sb-0a1b2c3d","location":"cloud"}}`. An older host stops at the number.
 * This host stops in `keepBinding` when the delegation is missing, damaged or different. All other folders stay at 1.
 *
 * `coordination.json` is a second copy of such a marker, so losing one of the two never makes a delegated folder local.
 * It is written after `reader.json` and before any state is opened. A start with the same delegation restores a lost
 * copy. Every other start is refused, and so is every start beside two copies that disagree.
 *
 * When to raise the numbers below
 * - Raise both by one in the change that first writes something an older host would misread, drop or act against. A
 *   rule that an older host would not follow counts too, even if it can open every file. The hold of a failed proposal
 *   test is such a rule.
 * - Leave both alone when an older host can ignore the addition without harm.
 * - The number 2 is taken, and `keepBinding` treats every number from 2 up as a delegated folder. So the next raise sets
 *   both to 3, has to change `keepBinding` too and has to raise the number in `coordination.json` as well.
 *
 * Limits
 * - Versions from before this file never look for the marker. Nothing here stops them, and nothing shows afterwards
 *   that one of them has run. Only a complete backup makes it safe to go back to them. See ../../mac/RELEASE.md.
 * - Hosts that do not know `coordination.json` ignore it. A folder that lost both copies looks like a local one.
 * - Only the host asks. The Mac app's own files in `app/` and the two helpers `surfaces` and `test-proposal` do not.
 */
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync
} from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"

export const MARKER_FILE = "reader.json"
/** The second copy of the marker. Only a folder that delegates its work has one. */
export const PIN_FILE = "coordination.json"
const MARKER_BYTES = 1024

export interface Reader {
  /** The newest state that this host understands. */
  readonly reads: number
  /** The oldest host that may open what this host writes. */
  readonly needs: number
}
/** The number of a folder that delegates its work. Only `keepBinding` gives it to a folder. */
const BOUND_READER = 2
const THIS_HOST: Reader = { reads: BOUND_READER, needs: 1 }

/** The one place that a folder delegates its work to. */
export interface Binding {
  readonly sandbox: string
  readonly location: "cloud" | "local"
}

interface Marker {
  readonly minimumReader: number
  /** As found in the file. Only `keepBinding` decides whether it is right. */
  readonly delegation?: unknown
}

export type MarkerProblem = "marker_unreadable" | "state_too_new"

/** Null without a marker, as in a new folder and in one from an earlier version. Anything but a valid marker throws. */
function readMarker(home: string, name: string = MARKER_FILE): Marker | null {
  let file: number
  try {
    // A link is refused, and a pipe is never waited for.
    file = openSync(join(home, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
  try {
    const info = fstatSync(file)
    if (!info.isFile() || info.size > MARKER_BYTES) throw new Error("not a marker")
    const { minimumReader, delegation } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    if (typeof minimumReader !== "number" || !Number.isSafeInteger(minimumReader) || minimumReader < 1) {
      throw new Error("not a marker")
    }
    return { minimumReader, delegation }
  } finally {
    closeSync(file)
  }
}

/** True for anything with this name, also for a link or a folder. */
function isThere(home: string, name: string): boolean {
  return lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined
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
function writeMarker(home: string, marker: Marker, name: string = MARKER_FILE): void {
  const path = join(home, name)
  const draft = `${path}.${randomUUID()}`
  try {
    writeFileSync(draft, `${JSON.stringify(marker)}\n`, { mode: 0o600, flag: "wx" })
    sync(draft)
    renameSync(draft, path)
  } catch (error) {
    rmSync(draft, { force: true })
    throw error
  }
  sync(home)
}

/** Says why this host must not open the folder, or null. It changes nothing, and `keepBinding` still has to agree. */
export function checkMarker(home: string, { reads }: Reader = THIS_HOST): MarkerProblem | null {
  try {
    return (readMarker(home)?.minimumReader ?? 0) > reads ? "state_too_new" : null
  } catch {
    return "marker_unreadable"
  }
}

/** Only for the holder of the lease, before it opens any state. A problem with writing, such as a full disk, throws. */
export function keepMarker(home: string, reader: Reader = THIS_HOST): MarkerProblem | null {
  const problem = checkMarker(home, reader)
  if (problem !== null) return problem
  const marker = readMarker(home)
  // A delegated folder that lost its marker is left as it is. Only `keepBinding` may restore it.
  if (marker === null && isThere(home, PIN_FILE)) return null
  if ((marker?.minimumReader ?? 0) < reader.needs) {
    // A raise keeps the delegation, so it never turns a delegated folder into a local one.
    writeMarker(home, { minimumReader: reader.needs, delegation: marker?.delegation })
  }
  return null
}

/**
 * Only for the holder of the lease, after `keepMarker` and before it opens any state. True when the folder may be opened
 * with exactly this binding, or without one. An unused folder gets its first binding here, and that never changes.
 * A delegated folder that lost one of its two copies gets it back here.
 * A problem with reading or writing throws.
 */
export function keepBinding(home: string, binding: Binding | undefined): boolean {
  // Only these two fields are ever written, whatever else the caller's object holds.
  const delegation = binding === undefined ? undefined : { sandbox: binding.sandbox, location: binding.location }
  const marker = readMarker(home)
  const pin = readMarker(home, PIN_FILE)
  const isLocal = pin === null &&
    (marker === null || (marker.minimumReader < BOUND_READER && marker.delegation === undefined))
  if (delegation === undefined) return isLocal
  if (isLocal) {
    // Work that is already here was not delegated. A link or a file in its place counts as work too.
    if (isThere(home, "workspaces")) return false
  } else {
    // One copy may be lost, but each copy that is there has to name exactly this delegation.
    const agrees = (copy: Marker | null): boolean =>
      copy === null || (copy.minimumReader === BOUND_READER && isDeepStrictEqual(copy.delegation, delegation))
    if (!agrees(marker) || !agrees(pin)) return false
  }
  const bound: Marker = { minimumReader: BOUND_READER, delegation }
  if (marker?.minimumReader !== BOUND_READER) writeMarker(home, bound)
  // The host that wrote the marker may have stopped before the folder itself was on the disk.
  sync(home)
  // The second copy comes last, so a crash before it still leaves the number that stops older software.
  if (pin === null) writeMarker(home, bound, PIN_FILE)
  return true
}
