/** A second computer, played by a home folder of its own and an `ssh` that runs its line here. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Elsewhere } from "../src/elsewhere.ts"
import { TestClient } from "./client.ts"
import { type Fakes, installFakes } from "./fake/install.ts"
import { project, temp } from "./rig.ts"

let fakes: Fakes, home = "", bin = "", programs = "", before: string | undefined
const kind = `${process.platform}-${process.arch}`
const script = (path: string, body: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755) }
beforeAll(() => {
  fakes = installFakes(); home = temp("far-"); bin = temp("far-bin-"); programs = temp("far-programs-"); before = process.env.PATH; process.env.PATH = `${bin}:${before}`
  // ssh -T -o BatchMode=yes -o ServerAliveInterval=15 NAME LINE
  script(join(bin, "ssh"), `echo "$6" >> "${bin}/calls"\n[ "$6" = down ] && { echo "ssh: connect to host down port 22: Connection refused" >&2; exit 255; }\nexec env -u XDG_STATE_HOME HOME="${home}" sh -c "$7"`)
  // smthrs environment exec NAME -- sh -c LINE
  script(join(bin, "smthrs"), `[ "$1 $2 $4 $5 $6" = "environment exec -- sh -c" ] || exit 9\nexec env -u XDG_STATE_HOME HOME="${home}" sh -c "$7"`)
  script(join(programs, kind, "smithers-host"), process.env.HOST_PROGRAM ? `exec "${process.env.HOST_PROGRAM}" "$@"` : `exec "${process.execPath}" "${join(import.meta.dir, "../src/main.ts")}" "$@"`)
})
const stop = () => { for (const f of ["Library/Application Support/Smithers/host", ".local/state/smithers"]) { const file = join(home, f, "host.json"); if (existsSync(file)) { try { process.kill(JSON.parse(readFileSync(file, "utf8")).pid) } catch { /* It ended. */ } Bun.spawnSync(["pkill", "-f", `(termd.ts|--shells) ${join(home, f)}`]) } } }
afterAll(async () => { stop(); await Bun.sleep(300); process.env.PATH = before; fakes.remove(); for (const d of [home, bin, programs]) rmSync(d, { recursive: true, force: true }) })
const code = (work: () => unknown): Promise<string> => Promise.resolve().then(work).then(() => "fine", (e) => `${e.code}: ${e.message}`)

test("a host on another computer is installed once, does work, and goes on when the line is cut", async () => {
  const data = temp("near-"), said: string[] = [], here = new Elsewhere({ data, version: "2.0.0-dev", programs, log: (t) => said.push(t) }), at = { name: "me@far", by: "ssh" as const, own: false }
  const [o, same] = await Promise.all([here.open(at), here.open(at)]); expect(same).toBe(o); expect(said).toEqual(["sending the host to me@far"]); expect((await fetch(`${o.url}/health`)).status).toBe(200)
  const c = await new TestClient(o.url, o.token).open(), { space } = await c.op("space.open", { folder: project() }); c.send({ t: "watch", scope: space, limit: 200 })
  await c.until(() => c.table("agent").filter(([, a]) => a.state === "ready").length === 5, "agents")
  await c.op("say", { space, text: `@op delegate {"title":"Slow","task":"@wait 1200\\n@write c.txt far\\n@say Done far away."}\n@say I started it.` }); await c.until(() => c.table("run").length === 1, "the run")
  // The line breaks, and this computer goes away. The work does not notice.
  c.close(); here.close(); await Bun.sleep(1500)
  const again = new Elsewhere({ data, version: "2.0.0-dev", programs, log: (t) => said.push(t) }); expect(again.places()).toEqual([at])
  const o2 = await again.open(at), d = await new TestClient(o2.url, o2.token).open(); expect(said.length).toBe(1); d.send({ t: "watch", scope: space, limit: 200 }); await d.until(() => d.talk().includes("say: Done far away."), "the report"); expect(d.table("run")[0]![1].state).toBe("done")
  // Much text both ways at once arrives whole.
  const long = "0123456789abcdef".repeat(60_000), { path } = await (await fetch(`${o2.url}/file?name=long.txt`, { method: "POST", body: long, headers: { authorization: `Bearer ${o2.token}` } })).json() as { path: string }; expect(readFileSync(path, "utf8")).toBe(long)
  expect(d.faults).toEqual([]); d.close(); again.forget("me@far"); expect(again.places()).toEqual([]); again.close(); expect(readdirSync(join(home, ".local/share/smithers")).length).toBe(1)
}, 60_000)
test("a Smithers environment is reached the same way", async () => {
  const here = new Elsewhere({ data: temp("near-"), version: "2.0.0-dev", programs, log: () => {} }), o = await here.open({ name: "cloud", by: "environment", own: true })
  const c = await new TestClient(o.url, o.token).open(); expect((await c.op("watch")).host.clients).toBe(1); c.close(); here.close()
}, 60_000)
test("says what is wrong", async () => {
  const data = temp("near-"), here = new Elsewhere({ data, version: "v", programs: join(data, "none"), log: () => {} })
  expect(await code(() => here.open({ name: "down", by: "ssh", own: false }))).toBe("elsewhere: down: ssh: connect to host down port 22: Connection refused")
  expect(await code(() => here.open({ name: "far", by: "ssh", own: false }))).toBe(`missing: This app has no program for ${kind}, which is what far is.`)
  expect(here.places()).toEqual([]); for (const name of ["-oProxyCommand=touch /tmp/x", "a b", "", "a;b"]) expect(await code(() => here.open({ name, by: "ssh", own: false }))).toStartWith("args")
})
