/**
 * Says whether the person's own tests hold the branch of one exact proposal.
 *
 *   const code = holdOf(home, { repo, task, revision, base, candidate, tree })     // null when nothing holds it
 *
 * The Mac app keeps one private record for each proposal that it tested. ../../protocol/PROPOSAL-UI.md holds the
 * contract, and `crates/app/src/proposal.rs` writes the records. The host only reads them. No client can send one, name
 * one or clear one, so the rule is the same for the Mac app, a paired browser, an agent and voice.
 *
 * When it is asked
 * - The catalog asks when a branch is proposed and again when it is approved.
 * - `enact` asks once more right before Git creates the branch.
 * - A test saves "started" before its helper reads the journal, and an approval is in the journal before `enact` reads
 *   the record. Each side writes first and then looks, so at least one of them sees the other. Both may step back. A
 *   branch and a new test of the same proposal never both go ahead. proposal-test.ts holds the other half.
 *
 * Only a missing file means that nothing is known. Everything that is not exactly the record of this proposal holds the
 * branch, because it could hide a failure.
 */
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import problems from "../../protocol/problems.json" with { type: "json" }

/** The six values that name one sealed proposal. */
export interface ProposalIdentity {
  readonly repo: string
  readonly task: string
  readonly revision: number
  readonly base: string
  /** The digest of the sealed change. */
  readonly candidate: string
  /** The Git tree of the sealed change. */
  readonly tree: string
}

export type HoldCode =
  /** A test runs now, or Studio ended before it did. The record is the same for both. */
  | "proposal_testing"
  /** A test failed, and this proposal has not passed since. */
  | "proposal_unresolved"
  | "proposal_unreadable"

export type Hold = (proposal: ProposalIdentity) => HoldCode | null

const said = ({ next, what }: { readonly what: string; readonly next: string }): string => `${what} ${next}`
/** What a client is told. It has neither a summary nor a count, because an agent can ask for a branch as well. */
export const HOLD_DETAILS: Readonly<Record<HoldCode, string>> = {
  proposal_testing: said(problems.proposal_testing),
  proposal_unresolved: said(problems.proposal_unresolved),
  proposal_unreadable: said(problems.proposal_unreadable)
}

const VERSION = 1
const COMMAND = "bun --no-install test"
const RECORD_BYTES = 16 * 1024
const SUMMARY_CHARACTERS = 600
/** The same characters as `safe_summary` in crates/ui/src/proposal.rs. */
const HIDDEN = /[\p{Cc}\u061C\u200B-\u200F\uFEFF\u2028-\u202E\u2060-\u206F\u{E0000}-\u{E007F}]/u

/** The fields in the order in which the app writes them. The name of the file is the digest of exactly this text. */
const ordered = ({ base, candidate, repo, revision, task, tree }: ProposalIdentity): ProposalIdentity =>
  ({ repo, task, revision, base, candidate, tree })

/** The record of this proposal in the private Studio folder. */
export function recordPath(home: string, proposal: ProposalIdentity): string {
  const name = createHash("sha256").update(JSON.stringify(ordered(proposal))).digest("hex")
  return join(home, "app", "proposals", `${name}.json`)
}

/** Null only when there is no such file. A link, a pipe and a file that is too large are refused before they are read. */
function readRecord(path: string): string | null {
  let file: number
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
  try {
    const info = fstatSync(file)
    if (!info.isFile() || info.size > RECORD_BYTES) throw new Error("not a record")
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
  } finally {
    closeSync(file)
  }
}

/** What a whole and valid record of this proposal says. Anything else throws. */
function judge(text: string, proposal: ProposalIdentity): HoldCode | null {
  const { outcome, summary, unresolved } = JSON.parse(text) as Record<string, unknown>
  // Another version, identity or command and a missing, repeated or additional field all make another text.
  const expected = JSON.stringify({
    version: VERSION, identity: ordered(proposal), command: COMMAND, outcome, summary, unresolved
  })
  const isValid = text === expected && typeof unresolved === "boolean" && typeof summary === "string" &&
    summary.trim() !== "" && [...summary].length <= SUMMARY_CHARACTERS && !HIDDEN.test(summary)
  if (!isValid) throw new Error("not a record")
  switch (outcome) {
    case "passed":
      // A pass settles everything before it, so it never leaves something unresolved.
      if (unresolved) throw new Error("not a record")
      return null
    case "started":
      return "proposal_testing"
    case "failed":
      return "proposal_unresolved"
    // Tests are optional. One that could not run or was stopped holds nothing by itself.
    case "unavailable":
    case "stopped":
      return unresolved ? "proposal_unresolved" : null
    default:
      throw new Error("not a record")
  }
}

/** Reads the disk every time and never throws. `Evidence::hold` in crates/ui/src/proposal.rs follows the same rule. */
export function holdOf(home: string, proposal: ProposalIdentity): HoldCode | null {
  try {
    const text = readRecord(recordPath(home, proposal))
    return text === null ? null : judge(text, proposal)
  } catch {
    return "proposal_unreadable"
  }
}
