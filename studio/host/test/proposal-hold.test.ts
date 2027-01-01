/**
 * No client gets a branch of a proposal whose test on this Mac failed, still runs or cannot be read. The rules run
 * everywhere. The tests at the end run the real helper in the real sandbox, so they need a Mac.
 * `enact.test.ts` covers a test that begins after the approval, and `catalog.test.ts` covers agents and repeated requests.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import cases from "../../protocol/proposal-records-v1.json"
import { grantOf, openStudio, type Studio, workspaceIdOf } from "../src/app.ts"
import { HOLD_DETAILS, holdOf, type ProposalIdentity, recordPath } from "../src/proposal-hold.ts"
import { command, openDesk, sealOf, start, usual } from "./support/deferred.ts"
import { branches } from "./support/hosts.ts"
import { BROKEN, FIX, identityOf, recordOf, runHelper, save, testProposal, writeSettings } from "./support/proposals.ts"
import { build, fingerprint, judge, makeProject, makeSettings, Peer, scripted } from "./support/scripted.ts"

setDefaultTimeout(120_000)

const isMac = process.platform === "darwin"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe("a record", () => {
  const { identity, named, records, unreadable } = cases
  const filled = (text: string): string => text.replace("$IDENTITY", () => named)

  /** An empty Studio folder and the place of the one record in it. */
  function place(): { readonly home: string; readonly path: string; readonly says: () => string } {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-hold-")))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const path = recordPath(home, identity)
    mkdirSync(dirname(path), { recursive: true })
    return { home, path, says: () => String(holdOf(home, identity)) }
  }

  test("is found by the digest of the exact identity", () => {
    const { home, path, says } = place()
    expect(path).toBe(join(home, "app/proposals", `${createHash("sha256").update(named).digest("hex")}.json`))
    const { base, candidate, repo, revision, task, tree } = identity
    // Neither another order nor another field of a launch changes the name.
    expect(recordPath(home, { tree, candidate, base, revision, task, repo })).toBe(path)
    const launch = { flow: "apply", ...identity, branch: "smithers/auto" }
    expect(recordPath(home, launch)).toBe(path)
    expect(says()).toBe("null")

    save(home, identity, "failed")
    expect(says()).toBe("proposal_unresolved")
    const changes: ReadonlyArray<Partial<ProposalIdentity>> = [
      { repo: "another" }, { task: "task-2" }, { revision: 3 }, { base: "e".repeat(40) }, { candidate: "e".repeat(64) }, { tree: "e".repeat(40) }
    ]
    for (const change of changes) expect(holdOf(home, { ...identity, ...change })).toBeNull()
  })

  test("says the same here as in the Mac app", () => {
    const { path, says } = place()
    for (const { hold, text } of records) {
      writeFileSync(path, filled(text))
      expect(says(), text).toBe(String(hold))
    }
    for (const text of unreadable) {
      writeFileSync(path, filled(text))
      expect(says(), text).toBe("proposal_unreadable")
    }
  })

  test("that the app did not write like this holds the branch", () => {
    const { home, path, says } = place()
    const whole = recordOf(identity, "passed", "3 passed, 0 failed.")
    writeFileSync(path, whole)
    expect(says()).toBe("null")
    const other: Array<string | Uint8Array> = [
      ` ${whole}`, `${whole}\n`, `\uFEFF${whole}`, whole.replace('"version":1,', "").replace(/}$/, ',"version":1}'),
      whole.replace('"revision":2', '"revision":2.0'), `${whole}${" ".repeat(16 * 1024)}`,
      Buffer.from(whole.replace("3 passed", "\u00FF passed"), "latin1")
    ]
    for (const text of other) {
      writeFileSync(path, text)
      expect(says()).toBe("proposal_unreadable")
    }

    const summaries: ReadonlyArray<readonly [string, string]> = [
      ["x".repeat(600), "null"], ["\u{1F331}".repeat(600), "null"], ["x".repeat(601), "proposal_unreadable"], [" ", "proposal_unreadable"],
      ...["\0", "\x1B", "\x7F", "\x85", "\u061C", "\u200B", "\u200F", "\uFEFF", "\u2028", "\u202E", "\u2060", "\u206F", "\u{E0000}", "\u{E007F}"]
        .map((hidden) => [`3 passed${hidden}.`, "proposal_unreadable"] as const)
    ]
    for (const [summary, expected] of summaries) {
      save(home, identity, "passed", summary)
      expect(says(), JSON.stringify(summary)).toBe(expected)
    }
  })

  test("that is no plain file holds the branch and is never waited for", () => {
    const { home, path, says } = place()
    const real = join(home, "real.json")
    writeFileSync(real, recordOf(identity, "passed", "3 passed, 0 failed."))
    const ways: ReadonlyArray<() => unknown> = [
      () => symlinkSync(real, path), () => symlinkSync(join(home, "missing.json"), path),
      () => mkdirSync(path), () => execFileSync("/usr/bin/mkfifo", [path])
    ]
    for (const make of ways) {
      make()
      expect(says(), String(make)).toBe("proposal_unreadable")
      rmSync(path, { recursive: true })
      expect(says()).toBe("null")
    }
    rmSync(dirname(path), { recursive: true })
    expect(says()).toBe("null")
    writeFileSync(dirname(path), "in the way")
    expect(says()).toBe("proposal_unreadable")
  })
})

// The whole host, with a scripted model and real clients

function makeDesk() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const open = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
      connect: ({ route }) => scripted(route, route.id === "builder" ? build : judge)
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  return { base, home, open, project }
}

const reviewed = (peer: Peer, id: string, revision: number): Promise<void> =>
  peer.until(() => peer.tasks().some((task) => task.id === id && task.revision === revision && task.phase === "review"))

async function follow(peer: Peer, id: string, text: string): Promise<void> {
  const { revision } = peer.task(id)
  const reply = await peer.ask({ t: "submit", tag: "task.followup", payload: { text, route: "builder" }, expect: { task: id, revision } })
  expect(reply.t).toBe("accepted")
  await reviewed(peer, id, revision + 1)
}

/** Approves the current proposal and returns its branch once the host has created it. */
async function create(peer: Peer, id: string): Promise<string> {
  expect((await peer.approve(id)).t).toBe("accepted")
  await peer.until(() => peer.task(id).phase === "applied")
  return peer.task(id).branch
}

test("neither a browser nor the app gets a branch of a held proposal, also after a restart", async () => {
  const { base, home, open, project } = makeDesk()
  const studio = await open()
  const web = await Peer.web(studio.url, studio.tokens.web)
  const id = await web.start(BROKEN, base)
  await reviewed(web, id, 1)
  const before = fingerprint(project)
  save(home, identityOf(web.task(id)), "failed", "0 passed, 1 failed.")
  const held = { t: "refused", code: "proposal_unresolved", detail: HOLD_DETAILS.proposal_unresolved }
  for (const peer of [web, await Peer.native(studio.socket, studio.tokens.native)]) {
    expect(await peer.approve(id)).toMatchObject(held)
  }
  expect(web.task(id)).toMatchObject({ phase: "review", decision: null, problem: null })
  await studio.close()

  const again = await open()
  const later = await Peer.web(again.url, again.tokens.web)
  expect(await later.approve(id)).toMatchObject(held)
  expect(branches(project)).toEqual(["main"])

  // The fix is another proposal. The failure stays with the one that failed.
  await follow(later, id, FIX)
  const branch = await create(later, id)
  expect(branches(project)).toEqual(["main", branch])
  expect(fingerprint(project)).toEqual(before)
})

test("a decision that was open before the test waits for its end, and an accepted one keeps its answer", async () => {
  const { base, home, open, project } = makeDesk()
  const studio = await open()
  const web = await Peer.web(studio.url, studio.tokens.web)
  const id = await web.start(BROKEN, base)
  await reviewed(web, id, 1)
  const { branch, candidate } = web.task(id)
  const identity = identityOf(web.task(id))
  expect((await web.ask({
    t: "submit", tag: "task.propose", payload: { candidate: candidate?.digest ?? "", branch }, expect: { task: id, revision: 1 }
  })).t).toBe("accepted")
  await web.until(() => web.task(id).decision !== null)
  const { decision } = web.task(id)
  const press = { req: "yes-1", decision: decision?.id ?? "", subject: decision?.subject ?? "" }

  const refused = async (code: keyof typeof HOLD_DETAILS): Promise<void> =>
    expect(await web.press(press)).toEqual({ t: "refused", req: press.req, code, detail: HOLD_DETAILS[code] })
  save(home, identity, "started")
  await refused("proposal_testing")
  save(home, identity, "failed")
  await refused("proposal_unresolved")
  // A later run without a verdict does not clear the failure.
  save(home, identity, "unavailable", "The test ran out of time.", true)
  await refused("proposal_unresolved")
  writeFileSync(recordPath(home, identity), "{")
  await refused("proposal_unreadable")
  expect(web.task(id)).toMatchObject({ phase: "deciding", runs: [], decision })
  expect(branches(project)).toEqual(["main"])

  save(home, identity, "passed")
  const accepted = await web.press(press)
  expect(accepted.t).toBe("accepted")
  await web.until(() => web.task(id).phase === "applied")
  save(home, identity, "failed")
  expect(await web.ask({ t: "press", ...press })).toEqual(accepted)
  expect(branches(project)).toEqual(["main", branch])
})

describe.if(isMac)("with the real helper", () => {
  test("a failed test refuses the browser, and the tested fix gets its branch", async () => {
    const { base, home, open, project } = makeDesk()
    const studio = await open()
    writeSettings(home, project)
    const web = await Peer.web(studio.url, studio.tokens.web)
    const before = fingerprint(project)
    const id = await web.start(BROKEN, base)
    await reviewed(web, id, 1)

    const exact = "Bun tested an isolated copy of this exact proposal."
    expect(await testProposal(home, identityOf(web.task(id)))).toEqual({ status: "failed", summary: `0 passed, 1 failed. ${exact}` })
    const refused = await web.approve(id)
    expect(refused).toMatchObject({ t: "refused", code: "proposal_unresolved" })
    // The browser learns that a test holds the branch and nothing that the test said.
    expect(JSON.stringify(refused)).not.toMatch(/\d (passed|failed)|slug|limit/)
    expect(branches(project)).toEqual(["main"])

    await follow(web, id, FIX)
    expect(await testProposal(home, identityOf(web.task(id)))).toEqual({ status: "passed", summary: `1 passed, 0 failed. ${exact}` })
    const branch = await create(web, id)
    expect(branches(project)).toEqual(["main", branch])
    expect(fingerprint(project)).toEqual(before)
  })

  test("a failed test refuses the browser and the app, also when the next test kills Bun before its report", async () => {
    const { base, home, open, project } = makeDesk()
    const studio = await open()
    writeSettings(home, project)
    const web = await Peer.web(studio.url, studio.tokens.web)
    const before = fingerprint(project)
    const id = await web.start([
      'append src/slug.test.ts import { expect, test } from "bun:test"',
      'append src/slug.test.ts test("wrong", () => expect(1).toBe(2))',
      'append src/slug.test.ts test("last", async () => {',
      "append src/slug.test.ts   await Bun.sleep(100)",
      'append src/slug.test.ts   process.kill(process.pid, "SIGKILL")',
      "append src/slug.test.ts   await Bun.sleep(5_000)",
      "append src/slug.test.ts })"
    ].join("\n"), base)
    await reviewed(web, id, 1)

    expect(await testProposal(home, identityOf(web.task(id)))).toEqual({
      status: "failed", summary: "Bun's output shows a failure, but the run ended before Bun finished its own record."
    })
    const refused = { t: "refused", code: "proposal_unresolved", detail: HOLD_DETAILS.proposal_unresolved }
    for (const peer of [web, await Peer.native(studio.socket, studio.tokens.native)]) {
      expect(await peer.approve(id)).toMatchObject(refused)
    }
    expect(web.task(id)).toMatchObject({ phase: "review", decision: null })
    expect(branches(project)).toEqual(["main"])
    expect(fingerprint(project)).toEqual(before)
  })

  test("no test begins while an approval of the same proposal is not finished", async () => {
    const { home, project } = makeDesk()
    mkdirSync(home, { mode: 0o700 })
    writeSettings(home, project)
    const name = workspaceIdOf(grantOf(makeSettings(project)))
    const folder = join(home, "workspaces", name)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    // The journal is real. Its work ends only when this test says so, and its sealed change is no real one.
    const desk = await openDesk(folder, usual(), 16, name)
    cleanups.push(() => desk.shut())
    desk.workspace.start()
    const started = await desk.person(start("Make slugs unique"))
    if (!started.ok) throw new Error(`refused ${started.code}`)
    const id = started.run
    await desk.complete(id)
    const identity = identityOf(desk.task(id))
    // Nothing stands in the way of a test yet, so the helper gets as far as the copy.
    const free = { status: "unavailable" as const, summary: "Git could not write an exact copy of this proposal, so nothing was run." }
    expect(await runHelper(home, identity)).toEqual(free)

    const { branch } = desk.task(id)
    const proposed = await desk.person(command("propose", { candidate: sealOf(1).digest, branch }, desk.task(id)))
    expect(proposed.ok).toBeTrue()
    // An open question is no approval.
    expect(await runHelper(home, identity)).toEqual(free)
    const { decision } = desk.task(id)
    if (decision === null) throw new Error("expected a decision")
    const { id: asked, subject } = decision
    const pressed = await desk.workspace.service.press({ via: "web", client: "window", req: "yes-1", decision: asked, subject })
    expect(pressed.ok).toBeTrue()
    await desk.job(id, "apply")
    const applying = {
      status: "unavailable" as const,
      summary: "Studio is creating the branch of this proposal or cannot tell yet whether it did. Nothing was run."
    }
    expect(await runHelper(home, identity)).toEqual(applying)
    // Nobody knows whether that branch exists, so a test still waits.
    await desk.end(id, "apply", "lost")
    expect(await runHelper(home, identity)).toEqual(applying)
  })
})
