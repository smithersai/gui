/**
 * What a person's own commits do to work that has already started. The host, the repository and its dirty checkout are
 * real, and so is every commit here. Only the models are scripted. The rules are in protocol/BASE.md.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import type { TaskRow } from "../src/domain.ts"
import {
  build, fingerprint, git, judge, makeProject, makeSettings, Peer, type Scripted, scripted, SLUG
} from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PAGE = new Map([["/index.html", "<!doctype html><title>Studio</title>"]])
const REQUEST = "append src/slug.ts export const limit = 40\nappend src/slug.test.ts export const tested = true"
const MORE = "append src/slug.ts export const more = true"
/** The person's own version of the file that the agent changes. None of it may reach a model or a branch. */
const PERSONAL = "export const slug = (text: string): string => text.trim() // PERSONAL-EDIT\n"

async function desk() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const models = new Map<string, Scripted>()
  const open = async (): Promise<{ studio: Studio; page: Peer }> => {
    const studio = await openStudio({
      home: join(root, "home"), settings: makeSettings(project), assets: PAGE,
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "builder" ? build : judge)
        models.set(route.id, known)
        return known
      }
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return { studio, page: await Peer.web(studio.url, studio.tokens.web) }
  }
  const prompts = (id: string): string[] => models.get(id)?.prompts ?? []
  /** Keeps the builder busy until the returned function is called. */
  const hold = (): (() => void) => {
    const builder = models.get("builder")
    if (builder === undefined) throw new Error("no host has connected the builder")
    const { promise, resolve } = Promise.withResolvers<void>()
    builder.reply = async (prompt) => {
      await promise
      return build(prompt)
    }
    return resolve
  }
  /** Commits what the person has staged. Their other edits stay where they are. */
  const commit = (...more: readonly string[]): string => {
    git(project, "commit", "--quiet", "--allow-empty", "--message", "mine", ...more)
    return git(project, "rev-parse", "HEAD")
  }
  const branches = (): string[] => git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n")
  return { base, project, open, prompts, hold, commit, branches }
}

/** The task once every run of this revision has ended. */
async function reviewed(page: Peer, studio: Studio, id: string, revision = 1): Promise<TaskRow> {
  await page.until(() => {
    const task = page.task(id)
    return task.revision === revision && task.phase === "review" && task.runs.length === 0
  })
  await studio.idle()
  return page.task(id)
}

/** Approves the branch and expects that the host creates none and says why. */
async function refused(page: Peer, id: string, code: string): Promise<void> {
  expect((await page.approve(id)).t).toBe("accepted")
  // The phase is another one while the decision is open and while Apply runs, so an earlier problem never counts.
  await page.until(() => page.task(id).phase === "review" && page.task(id).problem === code)
  expect(page.task(id)).toMatchObject({ applied: null, blocked: null, decision: null, runs: [] })
}

async function applied(page: Peer, id: string): Promise<TaskRow> {
  expect((await page.approve(id)).t).toBe("accepted")
  await page.until(() => page.task(id).phase === "applied")
  return page.task(id)
}

const followup = (page: Peer, id: string, revision: number, text: string) =>
  page.ask({ t: "submit", tag: "task.followup", payload: { text, route: "builder" }, expect: { task: id, revision } })

test("an agent finishes from its own commit while the person commits, and its branch needs a second yes", async () => {
  const f = await desk()
  const { page, studio } = await f.open()
  const release = f.hold()
  const id = await page.start(REQUEST, f.base)
  await page.until(() => f.prompts("builder").length === 1)

  // The person finishes their own edit of the very file that the agent changes, commits it and goes on.
  writeFileSync(join(f.project, "src/slug.ts"), PERSONAL)
  git(f.project, "add", "src/slug.ts")
  const first = f.commit()
  writeFileSync(join(f.project, "src/slug.ts"), `${PERSONAL}// half finished again\n`)
  await page.until(() => page.row("repo", "orchard")?.base === first)
  expect(page.task(id)).toMatchObject({ phase: "starting", problem: null })
  const before = fingerprint(f.project)
  release()

  const done = await reviewed(page, studio, id)
  expect(done).toMatchObject({
    plan: { base: f.base }, problem: null, blocked: null, workersUpdated: true,
    evidence: { label: "verified", passed: 1, reviews: 1 }
  })
  expect(done.note).toContain(`Your repository has moved to another commit. This change still starts from commit ${f.base.slice(0, 12)}.`)
  // The change, the check and the review compare with the commit of the task. Nobody was asked twice.
  const tree = done.candidate?.tree ?? ""
  expect(git(f.project, "diff", "--name-status", f.base, tree)).toBe("A\tsrc/slug.test.ts\nM\tsrc/slug.ts")
  expect(git(f.project, "cat-file", "blob", `${tree}:src/slug.ts`)).toBe(`${SLUG}export const limit = 40`)
  for (const model of ["builder", "second"]) {
    expect(f.prompts(model)).toHaveLength(1)
    expect(f.prompts(model).join()).not.toContain("PERSONAL-EDIT")
  }
  expect(await page.blob(done.candidate?.diff ?? "")).not.toContain("PERSONAL-EDIT")

  // The first approval creates nothing and says why. It counts for the commit of that moment only.
  await refused(page, id, "base_unconfirmed")
  expect(fingerprint(f.project)).toEqual(before)
  const second = f.commit()
  await page.until(() => page.row("repo", "orchard")?.base === second)
  await refused(page, id, "base_unconfirmed")
  expect(f.branches()).toEqual(["main"])

  const last = fingerprint(f.project)
  const { applied: made, branch, problem } = await applied(page, id)
  expect(problem).toBeNull()
  expect(f.branches()).toEqual(["main", branch])
  expect(git(f.project, "rev-parse", branch)).toBe(made?.commit ?? "")
  // The branch grows from the commit of the task. Nothing was rebased, merged or moved.
  expect(git(f.project, "rev-parse", `${branch}^`)).toBe(f.base)
  expect(git(f.project, "merge-base", "main", branch)).toBe(f.base)
  expect(git(f.project, "diff", "--name-status", f.base, branch)).toBe("A\tsrc/slug.test.ts\nM\tsrc/slug.ts")
  expect(git(f.project, "rev-parse", "HEAD")).toBe(second)
  expect(fingerprint(f.project)).toEqual(last)
})

test("a person continues a task from its commit, and the next host still knows what they were told", async () => {
  const f = await desk()
  const { page, studio } = await f.open()
  const id = await page.start(REQUEST, f.base)
  const first = await reviewed(page, studio, id)
  const head = f.commit()
  await page.until(() => page.row("repo", "orchard")?.base === head)

  // A new task cannot start from the earlier commit. This one goes on from there, with its earlier change.
  expect(await page.ask({
    t: "submit", tag: "task.start", payload: { text: MORE, repo: "orchard", base: f.base, route: "builder", branch: "smithers/auto" }
  })).toMatchObject({ t: "refused", code: "plan_mismatch" })
  expect(await followup(page, id, 1, MORE)).toMatchObject({ t: "accepted", run: id })
  const next = await reviewed(page, studio, id, 2)
  expect(next).toMatchObject({ plan: first.plan, seed: first.candidate?.digest, problem: null, evidence: { label: "verified" } })
  expect(next.note).toContain(`This change still starts from commit ${f.base.slice(0, 12)}.`)
  expect(git(f.project, "cat-file", "blob", `${next.candidate?.tree}:src/slug.ts`))
    .toBe(`${SLUG}export const limit = 40\nexport const more = true`)

  await refused(page, id, "base_unconfirmed")
  expect(await studio.close()).toBe(true)
  const again = await f.open()
  expect(again.page.task(id)).toMatchObject({ phase: "review", problem: "base_unconfirmed" })
  const { branch } = await applied(again.page, id)
  expect(git(f.project, "rev-parse", `${branch}^`)).toBe(f.base)
  expect(f.branches()).toEqual(["main", branch])
  expect(f.prompts("builder")).toHaveLength(2)
})

test("no approval creates a branch while the person's history lacks its commit, and one does once it is back", async () => {
  const f = await desk()
  const { page, studio } = await f.open()
  const id = await page.start(REQUEST, f.base)
  await reviewed(page, studio, id)

  // The person rewrites the very commit that the task started from.
  const rewritten = f.commit("--amend")
  expect(rewritten).not.toBe(f.base)
  await page.until(() => page.row("repo", "orchard")?.base === rewritten)
  await refused(page, id, "base_diverged")
  await refused(page, id, "base_diverged")

  // The work itself is safe. The person can still go on with it, and its commit stays the same one.
  expect(await followup(page, id, 1, MORE)).toMatchObject({ t: "accepted", run: id })
  expect(await reviewed(page, studio, id, 2)).toMatchObject({ plan: { base: f.base }, problem: null, evidence: { label: "verified" } })
  await refused(page, id, "base_diverged")
  expect(f.branches()).toEqual(["main"])

  git(f.project, "reset", "--quiet", "--soft", f.base)
  await page.until(() => page.row("repo", "orchard")?.base === f.base)
  const before = fingerprint(f.project)
  const { branch } = await applied(page, id)
  expect(git(f.project, "rev-parse", `${branch}^`)).toBe(f.base)
  expect(fingerprint(f.project)).toEqual(before)
})

test("a commit or a setting that Studio cannot handle is named, and it never damages work that has started", async () => {
  const f = await desk()
  const { page, studio } = await f.open()
  const shows = async (reason: string | null): Promise<void> => {
    await studio.refresh()
    await page.until(() => {
      const row = page.row("repo", "orchard")
      return row?.ready === (reason === null) && (reason === null ? row.reason === null : String(row.reason).includes(reason))
    })
  }
  const release = f.hold()
  const id = await page.start(REQUEST, f.base)
  await page.until(() => f.prompts("builder").length === 1)
  symlinkSync("/etc/hosts", join(f.project, "hosts"))
  git(f.project, "add", "hosts")
  f.commit()
  await shows("This commit has symbolic links, which Studio never follows.")

  // The attempt has a checkout of a commit without the link, so it ends as it would have before.
  release()
  const done = await reviewed(page, studio, id)
  expect(done).toMatchObject({ problem: null, blocked: null, evidence: { label: "verified" } })
  expect(git(f.project, "ls-tree", "--name-only", done.candidate?.tree ?? "").split("\n")).not.toContain("hosts")
  // Nothing new starts in a repository that is not ready, and that includes the next turn.
  expect(await followup(page, id, 1, MORE)).toMatchObject({ t: "refused", code: "plan_mismatch" })

  git(f.project, "rm", "--quiet", "hosts")
  f.commit()
  await shows(null)
  await refused(page, id, "base_unconfirmed")
  // The person has been told about this commit. Another reason to stop still counts.
  git(f.project, "config", "remote.origin.promisor", "true")
  await shows("This is a partial clone, and Studio never downloads what it lacks.")
  await refused(page, id, "unsupported")
  expect(f.branches()).toEqual(["main"])
  git(f.project, "config", "--unset", "remote.origin.promisor")
  await shows(null)
  const { branch } = await applied(page, id)
  expect(git(f.project, "rev-parse", `${branch}^`)).toBe(f.base)
  expect(f.prompts("builder")).toHaveLength(1)
})
