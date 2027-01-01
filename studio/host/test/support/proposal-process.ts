/**
 * What `crates/app/tests/page.rs` needs beside the real app, the real helper and a scripted host.
 *
 *   bun proposal-process.ts settings HOME PROJECT     writes the settings of the scripted host, which the helper reads
 *   bun proposal-process.ts branch HOME               pairs as a browser, asks for the branch of the only task, approves
 *                                                     it and prints "accepted" or the code of the refusal
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeSettings } from "./proposals.ts"
import { Peer } from "./scripted.ts"

const [command, home = "", project = ""] = process.argv.slice(2)
const read = (name: string): Record<string, string> => JSON.parse(readFileSync(join(home, "run", name), "utf8"))

if (command === "settings") writeSettings(home, project)
else if (command === "branch") {
  const browser = await Peer.web(read("session.json").url ?? "", read("identity.json").web ?? "")
  const [task, ...others] = browser.tasks()
  if (task === undefined || others.length > 0) throw new Error("expected one task")
  const reply = await browser.approve(task.id)
  console.log(reply.t === "refused" ? reply.code : reply.t)
  browser.close()
} else throw new Error("unknown command")
process.exit(0)
