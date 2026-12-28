/**
 * Shows the work that goes on in a repository, wherever it runs: flows of Smithers and CI on the forge.
 *
 * Both have their own words for how something is going. Here they get the same few, sorted by what needs
 * a person first, because that is the only reason to look.
 */
import { github, type State as Ran } from "./github.ts"
import { No, type Tool } from "./mcp.ts"
import { count, json, time, top, which } from "./shell.ts"

type State = Ran | "paused"
type Item = { from: "smithers" | "github"; id: string; title: string; detail: string; state: State; at: number; ms?: number; url?: string }
const ORDER: State[] = ["asks", "working", "queued", "paused", "failed", "done", "stopped"]
const FLOW: Record<string, State> = { accepted: "queued", running: "working", parked: "paused", "waiting-approval": "asks", completed: "done", failed: "failed", cancelled: "stopped" }
const when = (v: unknown): number => typeof v === "number" ? v : Date.parse(String(v)) || 0

async function flows(root: string): Promise<{ items: Item[]; missing?: string }> {
  if (which("smthrs") === null) return { items: [], missing: "smthrs is not installed, so its flows are not shown. Install it with npm install -g @smthrs/cli." }
  const { value, error } = await json(["smthrs", "runs", "list", "--format", "json", "--root", root, "--limit", "50"], root)
  if (!Array.isArray(value?.items)) return { items: [], missing: `The flows of Smithers cannot be read: ${error || "smthrs gave an answer without a list."}` }
  return { items: value.items.map((r: any): Item => {
    const state = FLOW[r.status] ?? "working", at = when(r.createdAt), end = when(r.updatedAt)
    return { from: "smithers", id: String(r.runId), title: String(r.flowId ?? r.runId), detail: typeof r.waitingReason === "string" ? r.waitingReason : "", state, at, ...(end > at && ["done", "failed", "stopped"].includes(state) ? { ms: end - at } : {}) }
  }) }
}
async function ci(root: string): Promise<{ items: Item[]; missing?: string }> {
  const { runs, missing } = await github(root)
  return { items: runs.slice(0, 30).map(({ id, workflow, branch, title, state, at, ms, url }): Item => ({ from: "github", id, title: workflow, detail: `${branch}: ${title}`, state, at, ...(ms === undefined ? {} : { ms }), ...(url ? { url } : {}) })), ...(missing ? { missing } : {}) }
}

export const tools: Tool[] = [{
  name: "watch", title: "Watch", page: "watch", hints: { readOnlyHint: true, openWorldHint: true }, smithers: { key: ["folder"] },
  description: "Lists what is running for this repository: flows of Smithers and CI on GitHub, with their state. What waits for a person comes first.",
  input: { folder: { type: "string", description: "The full path of the folder. Leave it out for the current one." } },
  async run({ folder }) {
    const root = await top(folder), [a, b] = await Promise.all([flows(root), ci(root)]), missing = [a.missing, b.missing].filter((m) => m !== undefined)
    if (missing.length === 2) throw new No(missing.join(" "))
    const items = [...a.items, ...b.items].sort((x, y) => ORDER.indexOf(x.state) - ORDER.indexOf(y.state) || y.at - x.at), open = items.filter((i) => ORDER.indexOf(i.state) < 4), asks = open.filter((i) => i.state === "asks"), said = { asks: "waits for you", working: "is running", queued: "is waiting to start", paused: "is paused", failed: "failed", done: "is done", stopped: "was stopped" }
    const say = [
      open.length === 0 ? `Nothing is running.${items.length > 0 ? ` The last ${count(Math.min(items.length, 5), "one")}:` : ""}` : `${count(open.length, "thing")} going on${asks.length > 0 ? `, and ${asks.length} of them ${asks.length === 1 ? "waits" : "wait"} for you` : ""}.`,
      ...(open.length > 0 ? open.slice(0, 15) : items.slice(0, 5)).map((i) => `${i.title} ${said[i.state]}${i.ms ? ` after ${time(i.ms)}` : ""}.${i.detail ? ` ${i.detail}` : ""}`), ...missing
    ].join("\n")
    return { text: say, data: { folder: root, items, missing, at: Date.now() } }
  }
}]
