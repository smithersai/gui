/** Ends whole hosts with SIGKILL and checks what the next one makes of the remains. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fingerprint, git, makeProject, Peer } from "./support/scripted.ts"

setDefaultTimeout(90_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Host {
  readonly child: ChildProcess
  readonly url: string
  readonly socket: string
  readonly tokens: { readonly web: string; readonly native: string }
  readonly kill: () => Promise<void>
}

async function launch(home: string, project: string, delay: number): Promise<Host> {
  const child = spawn(process.execPath, ["--no-install", join(import.meta.dir, "support/host-process.ts"), home, project, String(delay)], {
    stdio: ["ignore", "pipe", "inherit"], env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: process.env.TMPDIR ?? "/tmp" }
  })
  const ended = new Promise<void>((done) => child.once("exit", () => done()))
  cleanups.push(async () => {
    child.kill("SIGKILL")
    await ended
  })
  const line = await new Promise<string>((done, fail) => {
    child.stdout?.once("data", (chunk: Buffer) => done(chunk.toString()))
    child.once("exit", () => fail(new Error("the host did not start")))
  })
  return {
    ...JSON.parse(line), child,
    kill: async () => {
      child.kill("SIGKILL")
      await ended
    }
  }
}

function place() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const prompts = (): string[] => {
    const path = join(home, "prompts.log")
    return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : []
  }
  return { base, project, home, prompts }
}
const branches = (project: string): string[] =>
  git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n")
const REQUEST = "append src/slug.ts export const limit = 40"
const SETTLED = new Set(["review", "stopped", "failed", "applied", "deciding"])

test("a host that dies during a prompt never sends it again", async () => {
  const { base, home, project, prompts } = place()
  const before = fingerprint(project)
  const first = await launch(home, project, 60_000)
  const page = await Peer.native(first.socket, first.tokens.native)
  await page.until(() => page.row("route", "builder")?.ready === true && page.row("repo", "orchard")?.ready === true)
  const id = await page.start(REQUEST, base)
  await page.until(() => prompts().length === 1)
  await first.kill()

  const second = await launch(home, project, 0)
  expect([second.url, second.tokens]).toEqual([first.url, first.tokens])
  const back = await Peer.web(second.url, second.tokens.web)
  await back.until(() => back.task(id).phase === "failed")
  expect(back.task(id)).toMatchObject({ text: REQUEST, candidate: null, applied: null, runs: [] })
  await Bun.sleep(300)
  expect(prompts()).toEqual(["builder"])

  // The person decides to try again, and only that sends a second prompt.
  await back.until(() => back.row("repo", "orchard")?.ready === true && back.row("route", "builder")?.ready === true)
  const retried = await back.ask({
    t: "submit", tag: "task.revise", payload: { text: REQUEST, route: "builder" }, expect: { task: id, revision: 1 }
  })
  expect(retried.t).toBe("accepted")
  await back.until(() => back.task(id).phase === "review")
  expect(prompts()).toEqual(["builder", "builder", "second"])
  expect(branches(project)).toEqual(["main"])
  expect(fingerprint(project)).toEqual(before)
})

/** Kills the host at one moment after the press, or after the branch appears. The branch must exist exactly when the task says so. */
async function applyAndDie(delay: number, from: "press" | "branch"): Promise<{ readonly seen: string; readonly phase: string }> {
  const { base, home, project } = place()
  const before = fingerprint(project)
  const first = await launch(home, project, 0)
  const page = await Peer.native(first.socket, first.tokens.native)
  await page.until(() => page.row("route", "builder")?.ready === true && page.row("repo", "orchard")?.ready === true)
  const id = await page.start(REQUEST, base)
  await page.until(() => page.task(id).phase === "review")
  const { branch, candidate, revision } = page.task(id)
  await page.ask({
    t: "submit", tag: "task.propose", payload: { candidate: candidate?.digest ?? "", branch }, expect: { task: id, revision }
  })
  await page.until(() => page.task(id).decision !== null)
  await Bun.sleep(450)
  const { decision } = page.task(id)
  const press = { t: "press" as const, req: "the-press", decision: decision?.id ?? "", subject: decision?.subject ?? "" }
  page.send(press)
  const ref = join(project, ".git/refs/heads/smithers", `${id}-r1`)
  if (from === "branch") while (!existsSync(ref)) await new Promise(setImmediate)
  if (delay > 0) await Bun.sleep(delay)
  await first.kill()

  const second = await launch(home, project, 0)
  const back = await Peer.native(second.socket, second.tokens.native)
  // The engine gives a claim that it never activated 30 seconds, even when its process is gone.
  await back.until(() => SETTLED.has(back.task(id).phase), 45_000)
  const seen = back.task(id).phase
  // The same press is sent again, because its reply was lost. It never makes a second branch.
  if (seen === "deciding") await Bun.sleep(450)
  await back.ask(press)
  await back.until(() => SETTLED.has(back.task(id).phase) && back.task(id).phase !== "deciding")
  await Bun.sleep(100)
  const task = back.task(id)
  const found = branches(project)
  if (task.applied === null) expect(found).toEqual(["main"])
  else {
    expect(found).toEqual(["main", `smithers/${id}-r1`])
    expect(git(project, "rev-parse", `smithers/${id}-r1`)).toBe(task.applied.commit)
    expect(git(project, "rev-parse", `smithers/${id}-r1^`)).toBe(base)
  }
  expect(fingerprint(project)).toEqual(before)
  await second.kill()
  return { seen, phase: task.phase }
}

// An early death may lose the press or the work. Both leave a task that says so and can go on.
for (const delays of [[0, 8, 16, 24], [40, 100, 200, 300]]) {
  test(`a host that dies ${delays[0]} to ${delays.at(-1)} ms after the press leaves one truth`, async () => {
    const seen = await Promise.all(delays.map((delay) => applyAndDie(delay, "press")))
    for (const { phase } of seen) expect(["applied", "review"]).toContain(phase)
  })
}

test("a host that dies once the branch exists finds its own branch again", async () => {
  const seen = await Promise.all([0, 2, 5, 12].map((delay) => applyAndDie(delay, "branch")))
  expect(seen).toEqual(seen.map(() => ({ seen: "applied", phase: "applied" })))
})
