/** Ends whole hosts with SIGKILL and checks what the next one makes of the remains. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { openStudio, type ProcessList, type Studio } from "../src/app.ts"
import { branches, type Host, launch as start, makePlace, type Place } from "./support/hosts.ts"
import { fingerprint, git, makeSettings, Peer, scripted } from "./support/scripted.ts"

setDefaultTimeout(90_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function launch(...words: Parameters<typeof start>): Promise<Host> {
  const host = await start(...words)
  cleanups.push(host.kill)
  return host
}
function place() {
  const made = makePlace()
  cleanups.push(made.remove)
  return made
}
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

const isReady = (page: Peer): boolean =>
  page.row("route", "builder")?.ready === true && page.row("repo", "orchard")?.ready === true
const logged = (home: string, event: string): Array<Record<string, unknown>> =>
  readFileSync(join(home, "logs/host.jsonl"), "utf8").trimEnd().split("\n")
    .map((line): Record<string, unknown> => JSON.parse(line)).filter((line) => line.event === event)

/** A task whose model had the prompt when the host died. */
async function cutOff(): Promise<Place & { readonly id: string }> {
  const made = place()
  const first = await launch(made.home, made.project, 60_000)
  const page = await Peer.native(first.socket, first.tokens.native)
  await page.until(() => isReady(page))
  const id = await page.start(REQUEST, made.base)
  await page.until(() => made.prompts().length === 1)
  await first.kill()
  return { ...made, id }
}

/** Opens the next host in this process, so a test decides how it lists processes. `sent` holds each prompt that it sends. */
async function reopen({ home, project }: Place, processes: ProcessList): Promise<{ studio: Studio; page: Peer; sent: string[] }> {
  const sent: string[] = []
  const studio = await openStudio({
    home, settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]), processes,
    connect: ({ route }) => scripted(route, (prompt) => {
      sent.push(prompt)
      throw new Error("no prompt was expected")
    })
  })
  cleanups.push(() => studio.close())
  const page = await Peer.native(studio.socket, studio.tokens.native)
  await page.until(() => isReady(page))
  return { studio, page, sent }
}

/** Stands in for ps. It hangs until `answer`, and from then on it finds no process. */
function hangingList(home: string, limitMs: number): { list: ProcessList; looks: () => number; answer: () => void } {
  const program = join(dirname(home), "ps")
  const [looks, answers] = [`${program}.looks`, `${program}.answers`]
  writeFileSync(program, `#!/bin/sh
echo look >> "$0.looks"
while [ ! -e "$0.answers" ]; do /bin/sleep 0.05; done
`, { mode: 0o700 })
  return {
    list: { program, limitMs },
    looks: () => (existsSync(looks) ? readFileSync(looks, "utf8").split("\n").length - 1 : 0),
    answer: () => writeFileSync(answers, "")
  }
}

/** The task says that nobody knows its outcome, and the host refuses to start it again. */
async function expectHeld(page: Peer, id: string): Promise<void> {
  expect(page.task(id)).toMatchObject({ phase: "unknown", problem: "host_lost", blocked: "outcome_unknown" })
  const again = { text: REQUEST, route: "builder" }
  expect(await page.ask({ t: "submit", tag: "task.revise", payload: again, expect: { task: id, revision: 1 } }))
    .toMatchObject({ t: "refused", code: "outcome_unknown" })
}

test("a process listing that hangs settles nothing, and a later one that answers does", async () => {
  const made = await cutOff()
  const ps = hangingList(made.home, 2_000)
  const { page, sent } = await reopen(made, ps.list)
  // The second look proves that the first one did not hold up the recovery for good.
  await page.until(() => ps.looks() >= 2, 45_000)
  await expectHeld(page, made.id)
  expect(logged(made.home, "inspect.waiting")[0]).toMatchObject({ code: "process_list_timed_out", ms: expect.any(Number) })
  expect(logged(made.home, "launch.reconciled")).toEqual([])

  ps.answer()
  await page.until(() => page.task(made.id).phase === "failed", 45_000)
  expect(page.task(made.id)).toMatchObject({ problem: "host_lost", candidate: null, applied: null, runs: [] })
  expect(logged(made.home, "launch.reconciled")).toMatchObject([{ task: made.id, found: false, ms: expect.any(Number) }])
  expect([made.prompts(), sent]).toEqual([["builder"], []])
})

test("a host that closes during a hanging look leaves the task to the next host", async () => {
  const made = await cutOff()
  const ps = hangingList(made.home, 600_000)
  const second = await reopen(made, ps.list)
  await second.page.until(() => ps.looks() === 1, 45_000)
  await expectHeld(second.page, made.id)
  expect(await second.studio.close()).toBe(true)
  expect(logged(made.home, "launch.reconciled")).toEqual([])

  ps.answer()
  const third = await reopen(made, ps.list)
  await third.page.until(() => third.page.task(made.id).phase === "failed", 45_000)
  expect([made.prompts(), second.sent, third.sent]).toEqual([["builder"], [], []])
})

const PS: ProcessList = { program: "/bin/ps", limitMs: 60_000 }

// The Mac app starts a host again when its connection ends while session.json still exists.
test("a killed host leaves session.json, and a host that is stopped removes it before any connection ends", async () => {
  const made = await cutOff()
  const session = join(made.home, "run/session.json")
  expect(existsSync(session)).toBe(true)

  const { studio } = await reopen(made, PS)
  expect(JSON.parse(readFileSync(session, "utf8"))).toMatchObject({ pid: process.pid })
  const closing = studio.close()
  // Nothing was awaited since the call, so no client can have seen its connection end yet.
  expect(existsSync(session)).toBe(false)
  // The folder still belongs to the host that is stopping.
  await expect(reopen(made, PS)).rejects.toMatchObject({ code: "already_running" })
  expect(studio.close()).toBe(closing)
  expect(await closing).toBe(true)
  expect(existsSync(session)).toBe(false)
})

test("a host that cannot remove session.json still stops completely and reports the failure", async () => {
  const made = place()
  const session = join(made.home, "run/session.json")
  const { studio } = await reopen(made, PS)
  // A folder takes the place of the file, because unlink refuses a folder.
  unlinkSync(session)
  mkdirSync(session)
  await expect(studio.close()).rejects.toMatchObject({ code: expect.stringMatching(/^(EPERM|EISDIR)$/) })
  // The cleanup of this host would only meet the same rejection again.
  cleanups.pop()
  expect(existsSync(session)).toBe(true)

  // This process can open the folder again only if the stopped host gave back its lease.
  rmdirSync(session)
  await reopen(made, PS)
  expect(existsSync(session)).toBe(true)
})

test("a process of the dead host keeps its task unknown until that process ends", async () => {
  const { home, id, project, prompts } = await cutOff()
  const { workspace }: { workspace: string } = JSON.parse(readFileSync(join(home, "run/session.json"), "utf8"))
  // Its arguments name the folder, as those of a Git command do, and it is no child of the next host.
  const left = spawn(process.execPath, ["--no-install", "-e", "setInterval(() => {}, 1_000)", join(home, "workspaces", workspace)], { stdio: "ignore" })
  cleanups.push(() => left.kill("SIGKILL"))

  const second = await launch(home, project, 0)
  const page = await Peer.native(second.socket, second.tokens.native)
  await page.until(() => isReady(page))
  const waits = (): number => logged(home, "inspect.waiting").filter(({ code }) => code === "process_left").length
  await page.until(() => waits() >= 2, 45_000)
  await expectHeld(page, id)

  left.kill("SIGKILL")
  await page.until(() => page.task(id).phase === "failed", 45_000)
  expect(page.task(id)).toMatchObject({ problem: "host_lost", runs: [] })
  expect(prompts()).toEqual(["builder"])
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
  const press = { req: "the-press", decision: decision?.id ?? "", subject: decision?.subject ?? "" }
  page.send({ t: "press", ...press })
  const ref = join(project, ".git/refs/heads", branch)
  if (from === "branch") while (!existsSync(ref)) await new Promise(setImmediate)
  if (delay > 0) await Bun.sleep(delay)
  await first.kill()

  const second = await launch(home, project, 0)
  const back = await Peer.native(second.socket, second.tokens.native)
  // The engine gives a claim that it never activated 30 seconds, even when its process is gone.
  await back.until(() => SETTLED.has(back.task(id).phase), 45_000)
  const seen = back.task(id).phase
  // The same press is sent again, because its reply was lost. It never makes a second branch.
  expect((await back.press(press)).t).toBe("accepted")
  await back.until(() => SETTLED.has(back.task(id).phase) && back.task(id).phase !== "deciding")
  await Bun.sleep(100)
  const task = back.task(id)
  const found = branches(project)
  if (task.applied === null) expect(found).toEqual(["main"])
  else {
    expect(found).toEqual(["main", task.branch])
    expect(git(project, "rev-parse", task.branch)).toBe(task.applied.commit)
    expect(git(project, "rev-parse", `${task.branch}^`)).toBe(base)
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
