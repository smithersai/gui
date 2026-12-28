#!/usr/bin/env bun
/**
 * A host with fake agents that stays up while somebody draws the app: `bun stage.ts [port]`.
 *
 * It serves `ui/dist`, so a new build shows after a reload. No account and no model is used. The first
 * line says where the page is, with its token. What the fake agents understand is in `fake/agent.ts`.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { installFakes } from "./fake/install.ts"
import { project, sh, temp } from "./rig.ts"

const port = process.argv[2] ?? "47900", fakes = installFakes(), data = temp("stage-"), folder = join(temp("stage-projects-"), "parser")
sh(join(folder, ".."), `mv ${project({ "README.md": "# Parser\n\nReads numbers.\n", "src/add.ts": "export const add = (a: number, b: number) => a - b\n", "src/parse.ts": Array.from({ length: 80 }, (_, i) => `export const rule${i} = (text: string) => text.slice(${i})\n`).join("") })} parser`)
const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "--data", data, "--open", folder, "--port", port, "--name", "stage", "--tied"], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env })
const { url } = JSON.parse((await p.stdout.getReader().read().then((r) => Buffer.from(r.value!).toString()))) as { url: string }
console.log(`${url}/#${readFileSync(join(data, "token"), "utf8")}`)
const end = async () => { p.kill("SIGTERM"); await p.exited; Bun.spawnSync(["pkill", "-f", `termd.ts ${data}`]); fakes.remove(); sh("/", `rm -rf ${data} ${join(folder, "..")}`); process.exit(0) }
process.on("SIGTERM", end); process.on("SIGINT", end)
await p.exited; await end()
