/** The sentences that both clients show for a failure code. */
import { expect, test } from "bun:test"
import problems from "../../protocol/problems.json"
import type { ChangeErrorCode } from "../src/changes.ts"
import type { CheckErrorCode } from "../src/checks.ts"
import type { EnactErrorCode } from "../src/enact.ts"
import type { EvidenceErrorCode } from "../src/evidence.ts"
import type { FlowErrorCode } from "../src/flows.ts"

/** Codes that the workspace and the launch flow write as text. */
type Written =
  | "aborted" | "cloud_not_started" | "confirmed_ended" | "disk_full" | "enact_failed" | "host_lost" | "ledger_behind"
  | "report_refused" | "result_lost" | "result_refused" | "settlement_failed" | "unreconciled" | "withdrawn"
type Code = ChangeErrorCode | EnactErrorCode | EvidenceErrorCode | FlowErrorCode | Written
interface Problem {
  readonly what: string
  readonly next: string
}

// The type checker rejects a code without a sentence, and a sentence for a code that no longer exists.
const known: Record<Code, Problem> = problems
const everyCodeExists: Exclude<keyof typeof problems, Code> extends never ? true : false = true

test("every code of the host has one cause and one next action", () => {
  expect(everyCodeExists).toBeTrue()
  expect(Object.keys(known)).toEqual(Object.keys(known).sort())
  for (const [code, { what, next, ...rest }] of Object.entries(known)) {
    expect(rest).toEqual({})
    // The list on the left shows only the cause, so it has to fit on a line or two.
    expect(what.length, code).toBeLessThanOrEqual(90)
    expect(next.length, code).toBeLessThanOrEqual(90)
    for (const sentence of [what, next]) {
      expect(sentence, code).toMatch(/^[A-Z][^_\n]*[.]$/)
    }
  }
})

test("a check without a verdict says whether something may still run on Cloudflare", () => {
  const every: Record<CheckErrorCode, true> = {
    cancelled: true, check_input_missing: true, check_unavailable: true, check_unknown: true
  }
  for (const code of Object.keys(every)) expect(Object.keys(problems)).toContain(code)
  expect(problems.check_unknown.what).toBe("Studio cannot confirm that a check on Cloudflare has ended.")
  // Checks no longer run on this computer, so no sentence may explain how to repair one that does.
  expect(Object.keys(problems).filter((code) => /sandbox|check_copy/.test(code))).toEqual([])
})
