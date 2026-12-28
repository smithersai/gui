/**
 * Asks GitHub what its CI did. It only reads.
 *
 * The person has one allowance of requests for everything on this computer. So the two tools that need
 * this list share one answer, and a page that is looked at often does not ask each time.
 */
import { json, which } from "./shell.ts"

export type State = "asks" | "working" | "queued" | "failed" | "done" | "stopped"
export type Ran = { id: string; workflow: string; title: string; branch: string; commit: string; state: State; at: number; /** From the push to the verdict, with the time that it waited. */ ms?: number; url?: string }
export type Told = { runs: Ran[]; missing?: string }
const FRESH = 20_000, FIELDS = "databaseId,workflowName,displayTitle,headSha,headBranch,status,conclusion,createdAt,updatedAt,url"
const ENDED: Record<string, State> = { success: "done", neutral: "done", skipped: "done", cancelled: "stopped", action_required: "asks" }
const OPEN: Record<string, State> = { in_progress: "working", waiting: "asks" }
const answers = new Map<string, { at: number; told: Promise<Told> }>()

async function ask(root: string): Promise<Told> {
  if (which("gh") === null) return { runs: [], missing: "gh is not installed, so CI on GitHub is not known. Install it from cli.github.com." }
  const { value, error } = await json(["gh", "run", "list", "--limit", "60", "--json", FIELDS], root)
  if (!Array.isArray(value)) return { runs: [], missing: `CI on GitHub is not known: ${(error || "gh gave an answer that is not a list").replace(/\.$/, "")}.` }
  return { runs: value.map((r: any): Ran => {
    const ended = r.status === "completed", at = Date.parse(r.createdAt) || 0, end = Date.parse(r.updatedAt) || 0
    return { id: String(r.databaseId), workflow: String(r.workflowName), title: String(r.displayTitle ?? ""), branch: String(r.headBranch ?? ""), commit: String(r.headSha ?? ""), at, state: ended ? ENDED[r.conclusion] ?? "failed" : OPEN[r.status] ?? "queued", ...(ended && end > at ? { ms: end - at } : {}), ...(/^https:\/\//.test(r.url) ? { url: r.url } : {}) }
  }) }
}
export function github(root: string): Promise<Told> {
  const old = answers.get(root)
  if (old && Date.now() - old.at < FRESH) return old.told
  const told = ask(root)
  answers.set(root, { at: Date.now(), told })
  // A reason that something is missing can be gone a moment later, such as after an install.
  void told.then((t) => { if (t.missing) answers.delete(root) })
  return told
}
