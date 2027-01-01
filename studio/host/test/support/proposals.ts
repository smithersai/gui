/**
 * Proposal tests as the Mac app runs them. The helper is the real one. The record is written here, in the form that
 * `crates/app/src/proposal.rs` writes, and both sides test that form with protocol/proposal-records-v1.json.
 */
import { spawn } from "node:child_process"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { TaskRow } from "../../src/domain.ts"
import { type ProposalIdentity, recordPath } from "../../src/proposal-hold.ts"
import type { Verdict } from "../../src/proposal-test.ts"
import { rawSettings } from "./scripted.ts"

export type Outcome = "started" | "passed" | "failed" | "unavailable" | "stopped"

/** A proposal whose one test fails until a later turn asks for `FIX` as well. */
export const BROKEN = [
  'append src/slug.test.ts import { expect, test } from "bun:test"',
  'append src/slug.test.ts import * as slug from "./slug.ts"',
  'append src/slug.test.ts test("limit", () => expect(Object.keys(slug)).toContain("limit"))'
].join("\n")
export const FIX = "append src/slug.ts export const limit = 40"

export function identityOf({ candidate, id, plan, revision }: TaskRow): ProposalIdentity {
  if (candidate === null) throw new Error("the task has no proposal")
  return { repo: plan.repo, task: id, revision, base: plan.base, candidate: candidate.digest, tree: candidate.tree }
}

export const recordOf = (identity: ProposalIdentity, outcome: Outcome, summary: string, unresolved = false): string =>
  JSON.stringify({ version: 1, identity, command: "bun --no-install test", outcome, summary, unresolved })

/** Replaces the whole record at once, as the app does. */
export function save(
  home: string, identity: ProposalIdentity, outcome: Outcome, summary = "A fixture wrote this.", unresolved = false
): void {
  const path = recordPath(home, identity)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(`${path}.draft`, recordOf(identity, outcome, summary, unresolved), { mode: 0o600 })
  renameSync(`${path}.draft`, path)
}

/** The helper reads the settings from the disk. The scripted host gets the same ones in memory. */
export const writeSettings = (home: string, project: string): void =>
  writeFileSync(join(home, "settings.json"), JSON.stringify(rawSettings(project)), { mode: 0o600 })

/** The command of the app on one proposal. It saves nothing. */
export async function runHelper(home: string, identity: ProposalIdentity): Promise<Verdict> {
  const main = join(import.meta.dir, "../../src/main.ts")
  const child = spawn(process.execPath, ["--no-install", "--no-env-file", main, "test-proposal", "--home", home], {
    cwd: home, stdio: ["pipe", "pipe", "inherit"],
    env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8" }
  })
  let out = ""
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString() })
  child.stdin.end(`${JSON.stringify(identity)}\n`)
  const code = await new Promise<number | null>((done) => child.once("close", done))
  if (code !== 0) throw new Error(`the helper ended with ${code}`)
  const { status, summary, ...about } = JSON.parse(out) as ProposalIdentity & Verdict
  if (JSON.stringify(about) !== JSON.stringify(identity)) throw new Error("the answer is about another proposal")
  return { status, summary }
}

/** One whole run. "started" is on the disk before the helper exists, and its answer replaces it. */
export async function testProposal(home: string, identity: ProposalIdentity): Promise<Verdict> {
  save(home, identity, "started", "Studio ended before this test did.")
  const verdict = await runHelper(home, identity)
  save(home, identity, verdict.status, verdict.summary)
  return verdict
}
