/**
 * Reads a few named files of the proposal that a Studio task shows now, for a check that a person starts by hand.
 *
 * It only reads Studio's state. The files come from an exact copy of the sealed tree in a private temporary folder, and
 * never from the project's own folder. Anything unclear is refused, and no file is ever cut short. The messages of the
 * errors are for developers only.
 */
import { realpathSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isSourcePath, isSourceText } from "./changes.ts"
import { GitWorkspaces } from "./git.ts"
import { findGit } from "./git-program.ts"
import { checkMarker } from "./state-reader.ts"
import {
  type Current, isForbiddenProject, isSameProposal, isTestFile, type ProposalRequest, readCurrent, requirePrivate
} from "./proposal-test.ts"

export type Snapshot = {
  readonly proposal: ProposalRequest
  readonly files: readonly { readonly path: string; readonly content: Buffer }[]
}

/** The task shows a newer proposal, or a branch is being made from this one. */
export class MovedError extends Error {}

const MAX_FILES = 32
/** For the contents of all files together. */
const MAX_BYTES = 48 * 1024
const GIT_MS = 30_000
const SIMPLE_PATH = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/

/** Reads the named files of the proposal that this task shows at this revision. */
export async function snapshot(home: string, task: string, revision: number, paths: readonly string[]): Promise<Snapshot> {
  requirePaths(paths)
  const { project, proposal } = requireShown(home, task, revision)
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "studio-cloud-"))
  try {
    const state = join(scratch, "state")
    const copy = join(scratch, "copy")
    await mkdir(state, { mode: 0o700 })
    await mkdir(copy, { mode: 0o700 })
    const git = await GitWorkspaces.open({ git: await findGit(), stateDir: state, limits: { commandMs: GIT_MS } })
    await git.export(project, proposal.tree, copy)
    const files = await readFiles(copy, paths)
    // Studio may have moved on while the files were copied.
    if (!isSameProposal(requireShown(home, task, revision).proposal, proposal)) throw new MovedError("stale proposal")
    return { proposal, files }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** True only if the task still shows exactly this proposal. A state that cannot be read counts as a change. */
export function stillCurrent(home: string, proposal: ProposalRequest): boolean {
  try {
    return isSameProposal(requireShown(home, proposal.task, proposal.revision).proposal, proposal)
  } catch {
    return false
  }
}

/** The real path of a private Studio home whose state this version can read. */
export function requireHome(home: string): string {
  const folder = requirePrivate(realpathSync(home))
  if (checkMarker(folder) !== null) throw new Error("unsupported state")
  return folder
}

function requireShown(home: string, task: string, revision: number): Current {
  const current = readCurrent(requireHome(home), task)
  // A revision that Studio has not reached is a wrong argument and not a move.
  if (current === null || current.proposal.revision < revision) throw new Error("unknown proposal")
  if (current.proposal.revision > revision) throw new MovedError("stale proposal")
  if (current.isApplying) throw new MovedError("branch in progress")
  if (isForbiddenProject(current.project, current.proposal.repo)) throw new Error("forbidden project")
  return current
}

function requirePaths(paths: readonly string[]): void {
  // Names that differ only in case can be the same file on a Mac.
  const distinct = new Set(paths.map((path) => path.toLowerCase()))
  if (paths.length < 1 || paths.length > MAX_FILES || distinct.size !== paths.length) throw new Error("file list")
  if (!paths.every((path) => SIMPLE_PATH.test(path) && isSourcePath(path))) throw new Error("file name")
  if (!paths.some((path) => isTestFile(path))) throw new Error("no test file")
}

async function readFiles(copy: string, paths: readonly string[]): Promise<Snapshot["files"]> {
  const files: { path: string; content: Buffer }[] = []
  let total = 0
  for (const path of paths) {
    const at = join(copy, path)
    const info = await lstat(at)
    // A link in any part of the path, or another spelling of it, has a different real path.
    if (!info.isFile() || info.nlink !== 1 || (await realpath(at)) !== at) throw new Error("not a plain file")
    total += info.size
    if (total > MAX_BYTES) throw new Error("too large")
    const content = await readFile(at)
    const text = content.toString("utf8")
    const isExact = content.length === info.size && Buffer.from(text, "utf8").equals(content)
    if (!isExact || !isSourceText(text)) throw new Error("file content")
    files.push({ path, content })
  }
  return files
}
