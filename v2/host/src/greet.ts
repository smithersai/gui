/**
 * What a person sees who starts the host in a terminal: a page that is already signed in.
 *
 * A program that starts the host reads JSON instead. See main.ts.
 */
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { which } from "./agents/child.ts"

const read = (data: string, name: string): string => readFileSync(join(data, name), "utf8").trim()

/** `BROWSER` names another program for pages. `BROWSER=none` opens nothing. */
function browser(): string | undefined {
  if (process.env.BROWSER) return process.env.BROWSER === "none" ? undefined : process.env.BROWSER
  // Over SSH the page would open on a screen that nobody sees.
  if (process.env.SSH_CONNECTION) return undefined
  return process.platform === "darwin" ? "/usr/bin/open" : which("xdg-open") ?? undefined
}

export function greet(url: string, data: string, already: boolean): string {
  const link = `${url}/#${read(data, "token")}`, page = join(data, "open.html"), program = browser()
  if (program) {
    // Every user of the computer can read a command line, so the link goes through a private file.
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>Smithers</title><script>location.replace(${JSON.stringify(link)})</script>`, { mode: 0o600 })
    spawn(program, [page], { stdio: "ignore", detached: true }).on("error", () => {}).unref()
  }
  return [
    `Smithers ${already ? "already runs" : "runs"} at ${url}.${program ? " It opens in your browser." : ""}`,
    `${program ? "If it does not, use this link." : "Open this link."} It signs you in, so keep it to yourself:`, "", `  ${link}`, "",
    ...(already ? [] : ["Press Ctrl+C to stop it."])
  ].join("\n")
}

/** Opens a folder in a host that runs already. */
export async function openIn(url: string, data: string, folder: string): Promise<void> {
  const r = await fetch(`${url}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${read(data, "mcp-token")}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "space_open", arguments: { folder } } })
  })
  const m = await r.json() as { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } }
  if (m.error || m.result?.isError) throw new Error(m.error?.message ?? m.result!.content[0]!.text)
}
