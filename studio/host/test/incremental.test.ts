/** Turns that build on each other. The scripted model sends only what is new, and nothing from before may get lost. */
import { Database } from "bun:sqlite"
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio } from "../src/app.ts"
import type { Candidate } from "../src/domain.ts"
import { openEnactment } from "../src/enact.ts"
import { EvidenceStore } from "../src/evidence.ts"
import type { TerminalReport } from "../src/flows.ts"
import { GitWorkspaces } from "../src/git.ts"
import type { WorkerRoute } from "../src/worker.ts"
import { marksOf, type Part, replyTo } from "./support/reply.ts"
import { fingerprint, git, judge, makeProject, makeSettings, Peer, type Reply, type Scripted, scripted } from "./support/scripted.ts"

setDefaultTimeout(120_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const APP = `export function App({ items }: { items: string[] }) {
  return <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>
}
`
const LIMITED = `export function App({ items, maxCount }: { items: string[]; maxCount?: number }) {
  return <ul>{items.slice(0, maxCount).map((item) => <li key={item}>{item}</li>)}</ul>
}
`
const TESTS = `import { expect, test } from "bun:test"
import { App } from "./App.tsx"

test("maxCount limits the list", () => {
  expect(App({ items: ["a", "b"], maxCount: 1 }).props.children).toHaveLength(1)
})
`
const MORE = `
test("an empty list stays empty", () => {
  expect(App({ items: [] }).props.children).toEqual([])
})
`
/** Two edits that turn the first text into the second one. Their last lines are the same. */
const turnInto = (from: string, to: string): Part => {
  const after = to.split("\n")
  return { path: "src/App.tsx", kind: "edit", pairs: from.split("\n").slice(0, 2).map((line, at) => [line, after[at] ?? ""] as const) }
}
const LIMIT = turnInto(APP, LIMITED)
const UNLIMIT = turnInto(LIMITED, APP)
const ADD_TESTS: Part = { path: "src/App.test.tsx", kind: "create", content: TESTS }
const ADD_MORE: Part = { path: "src/App.test.tsx", kind: "edit", pairs: [["})", `})\n${MORE}`]] }

/** What the prompt says about one current file. */
const current = (prompt: string, path: string, text: string): string => {
  const { brief } = marksOf(prompt)
  return `FILE ${JSON.stringify(path)}\nBEGIN ${brief}\n${text}\nEND ${brief}\n`
}

test("a queued turn that names only its own file keeps the turn before it, up to the branch", async () => {
  const { project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(project, "src/App.tsx"), APP)
  git(project, "add", "src/App.tsx")
  git(project, "commit", "--quiet", "--message", "app", "--", "src/App.tsx")
  const base = git(project, "rev-parse", "HEAD")
  const before = fingerprint(project)

  const turns = [[LIMIT], [ADD_TESTS], [ADD_MORE], [UNLIMIT]]
  const gate = Promise.withResolvers<void>()
  const prompts: string[] = []
  const answer: Reply = async (prompt) => {
    prompts.push(prompt)
    const parts = turns[prompts.length - 1] ?? []
    if (prompts.length === 1) await gate.promise
    return replyTo(prompt, parts, "Done.")
  }
  const models = new Map<string, Scripted>()
  const studio = await openStudio({
    home: join(root, "home"), settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html>"]]),
    connect: ({ route }) => {
      const known = models.get(route.id) ?? scripted(route, route.id === "builder" ? answer : judge)
      models.set(route.id, known)
      return known
    }
  })
  cleanups.push(() => studio.close())
  await studio.idle()
  const page = await Peer.web(studio.url, studio.tokens.web)
  const say = (tag: string, revision: number, text: string) =>
    page.ask({ t: "submit", tag: `task.${tag}`, payload: { text, route: "builder" }, expect: { task: id, revision } })
  /** The files that revision changed, once all of its checks have passed. */
  const reviewed = async (revision: number): Promise<{ changed: string; text: (path: string) => string }> => {
    await page.until(() => {
      const task = page.task(id)
      return task.revision === revision && task.phase === "review" && task.runs.length === 0
    })
    await studio.idle()
    expect(page.task(id)).toMatchObject({ blocked: null, problem: null, evidence: { label: "verified" } })
    const tree = page.task(id).candidate?.tree ?? ""
    return {
      changed: git(project, "diff", "--name-status", base, tree),
      text: (path) => `${git(project, "cat-file", "blob", `${tree}:${path}`)}\n`
    }
  }

  const id = await page.start("Add maxCount to src/App.tsx", base)
  await page.until(() => prompts.length === 1)
  expect(await say("queue", 1, "Add tests in src/App.test.tsx only")).toMatchObject({ t: "accepted", run: id })
  gate.resolve()

  const second = await reviewed(2)
  expect(second.changed).toBe("A\tsrc/App.test.tsx\nM\tsrc/App.tsx")
  expect([second.text("src/App.tsx"), second.text("src/App.test.tsx")]).toEqual([LIMITED, TESTS])
  expect(prompts[0]).toContain(current(prompts[0] ?? "", "src/App.tsx", APP))
  expect(prompts[1]).toContain(current(prompts[1] ?? "", "src/App.tsx", LIMITED))
  expect(prompts.map((prompt) => prompt.includes("\nEARLIER CHANGE\n"))).toEqual([false, true])
  // The person, the check and the reviewer get the whole difference, and not only what this turn added.
  const diff = await page.blob(page.task(id).candidate?.diff ?? "")
  for (const added of ["+++ b/src/App.tsx\n", "maxCount?: number", "+++ b/src/App.test.tsx\n"]) expect(diff).toContain(added)
  expect(models.get("second")?.prompts[1]).toContain(diff)
  const log = page.task(id).proofs.find((proof) => proof.id === "merge-markers")?.log ?? ""
  expect(await page.blob(log)).toContain("8 added lines read, 0 with a marker")

  // The next turn changes a file that exists only because of an earlier turn.
  expect(await say("followup", 2, "Also test an empty list")).toMatchObject({ t: "accepted" })
  const third = await reviewed(3)
  expect(prompts[2]).toContain(current(prompts[2] ?? "", "src/App.test.tsx", TESTS))
  expect(third.changed).toBe("A\tsrc/App.test.tsx\nM\tsrc/App.tsx")
  expect([third.text("src/App.tsx"), third.text("src/App.test.tsx")]).toEqual([LIMITED, TESTS + MORE])

  // Taking back the first turn on purpose removes it from the change, and nothing else goes with it.
  expect(await say("followup", 3, "Remove maxCount again and keep the tests")).toMatchObject({ t: "accepted" })
  const fourth = await reviewed(4)
  expect(fourth.changed).toBe("A\tsrc/App.test.tsx")
  expect([fourth.text("src/App.tsx"), fourth.text("src/App.test.tsx")]).toEqual([APP, TESTS + MORE])

  expect((await page.approve(id)).t).toBe("accepted")
  await page.until(() => page.task(id).phase === "applied")
  expect(git(project, "diff", "--name-status", base, page.task(id).branch)).toBe("A\tsrc/App.test.tsx")
  expect(prompts).toHaveLength(4)
  expect(fingerprint(project)).toEqual(before)
})

const ROUTE: WorkerRoute = {
  id: "builder", provider: "anthropic", family: "opus", account: "work", payer: "plan",
  destination: "anthropic", model: "fixture-build-1", effort: "xhigh"
}
const LEGACY = "\ufeffexport const legacy = 1\r\nexport const kept = 'é'"

/** One task on a real repository, enacted turn by turn without the rest of the host. */
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-incremental-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, "project")
  const stateDir = join(root, "git-state")
  mkdirSync(join(project, "src"), { recursive: true })
  mkdirSync(stateDir, { mode: 0o700 })
  git(project, "init", "--quiet", "--initial-branch=main")
  writeFileSync(join(project, "src/App.tsx"), APP)
  writeFileSync(join(project, "src/legacy.ts"), LEGACY)
  git(project, "add", "--all")
  git(project, "commit", "--quiet", "--message", "fixture")
  const base = git(project, "rev-parse", "HEAD")

  const db = new Database(":memory:")
  cleanups.push(() => db.close())
  const builder = scripted(ROUTE, () => "")
  const { enact } = await openEnactment({
    grant: {
      repos: [{ id: "orchard", project, files: [], create: [], folders: ["src/"] }],
      routes: [{ role: "build", route: ROUTE }],
      author: { name: "Test Person", email: "person@example.invalid" }
    },
    workers: [builder], git: await GitWorkspaces.open({ git: "/usr/bin/git", stateDir }), stateDir,
    evidence: new EvidenceStore(db), baseOf: () => base
  })
  const notes: string[] = []
  let revision = 0
  /** The next turn of the one task, on top of the given change. */
  const run = (
    seed: Candidate | null, parts: readonly Part[], during: () => unknown = () => {}, signal = new AbortController().signal
  ): Promise<TerminalReport> => {
    builder.reply = (prompt) => {
      during()
      return replyTo(prompt, parts, "Done.")
    }
    revision += 1
    return enact({
      flow: "attempt", run: `run-${revision}`, task: "task-1", revision, repo: "orchard", base, route: "builder",
      text: `Turn ${revision}`, seed: seed?.digest ?? null
    }, signal, () => {}, {
      acknowledge: async () => ({ ok: true, task: "task-1", seq: 1 }),
      progress: async (note) => {
        notes.push(note)
        return { ok: true, task: "task-1", seq: 1 }
      }
    })
  }
  return {
    project, base, notes, run, prompts: builder.prompts,
    checkouts: (): string[] => readdirSync(join(stateDir, "checkouts")).map((name) => join(stateDir, "checkouts", name)),
    scratch: (): string[] => readdirSync(join(stateDir, "scratch")),
    seals: (): number => db.query("SELECT run FROM evidence_seal").all().length,
    changed: ({ tree }: Candidate): string => git(project, "diff", "--name-status", base, tree),
    /** Names the exact bytes of a file in a commit or tree. */
    blob: (tree: string, path: string): string => git(project, "rev-parse", `${tree}:${path}`),
    /** The name that Git gives to exactly these bytes. */
    idOf: (text: string): string => {
      const file = join(root, "expected")
      writeFileSync(file, text)
      return git(project, "hash-object", "--no-filters", file)
    },
    object: (id: string): string => join(project, ".git/objects", id.slice(0, 2), id.slice(2))
  }
}

const candidateOf = (report: TerminalReport): Candidate => {
  if (report.t !== "candidate") throw new Error(`expected a candidate and got ${JSON.stringify(report)}`)
  return report.candidate
}

test("what a turn leaves out is carried byte for byte and never comes from an old checkout", async () => {
  const f = await fixture()
  const first = candidateOf(await f.run(null, [
    LIMIT, { path: "src/legacy.ts", kind: "edit", pairs: [["export const legacy = 1", "export const legacy = 2"]] }
  ]))
  const legacy = f.idOf(LEGACY.replace("legacy = 1", "legacy = 2"))
  expect(f.blob(first.tree, "src/legacy.ts")).toBe(legacy)

  // Another program wrote into the checkout of the first turn after its change was sealed.
  for (const checkout of f.checkouts()) {
    writeFileSync(join(checkout, "src/App.tsx"), "tampered\n")
    writeFileSync(join(checkout, "src/planted.ts"), "tampered\n")
  }
  const second = candidateOf(await f.run(first, [ADD_TESTS]))
  expect(f.prompts[1]).toContain(current(f.prompts[1] ?? "", "src/App.tsx", LIMITED))
  expect(f.prompts[1]).not.toContain("tampered")
  expect(f.changed(second)).toBe("A\tsrc/App.test.tsx\nM\tsrc/App.tsx\nM\tsrc/legacy.ts")
  expect([f.blob(second.tree, "src/App.tsx"), f.blob(second.tree, "src/legacy.ts")]).toEqual([f.idOf(LIMITED), legacy])

  // A line of an earlier turn can be changed again, also in a file without a last line break.
  const third = candidateOf(await f.run(second, [
    { path: "src/legacy.ts", kind: "edit", pairs: [["export const legacy = 2", "export const legacy = 1"]] }
  ]))
  expect(f.blob(third.tree, "src/legacy.ts")).toBe(f.blob(f.base, "src/legacy.ts"))
  expect(f.changed(third)).toBe("A\tsrc/App.test.tsx\nM\tsrc/App.tsx")
  expect(f.scratch()).toEqual([])
})

test("a turn without a new change keeps the earlier one and says why", async () => {
  const f = await fixture()
  const first = candidateOf(await f.run(null, [LIMIT]))
  const unchanged = { t: "settled", outcome: "ended", code: "no_change" }
  // No edit, the same text again, and an undo after which nothing differs from the starting commit
  for (const parts of [[], [{ path: "src/App.tsx", kind: "replace", content: LIMITED }], [UNLIMIT]] satisfies Part[][]) {
    f.notes.length = 0
    expect(await f.run(first, parts)).toMatchObject(unchanged)
    expect(f.notes).toEqual(parts[0]?.kind === "replace" ? [] : ["Done."])
  }
  expect(f.seals()).toBe(1)

  const next = candidateOf(await f.run(first, [ADD_TESTS]))
  expect(f.changed(next)).toBe("A\tsrc/App.test.tsx\nM\tsrc/App.tsx")
  expect(f.scratch()).toEqual([])
})

test("a sealed change that is lost or damaged in the repository ends the turn before any model", async () => {
  const damages: Array<(f: Awaited<ReturnType<typeof fixture>>, tree: string) => void> = [
    (f, tree) => rmSync(f.object(f.blob(tree, "src/App.tsx"))),
    (f, tree) => rmSync(f.object(tree)),
    // The name of the sealed text now holds the text from before it.
    (f, tree) => {
      const [sealed, start] = [tree, f.base].map((from) => f.object(f.blob(from, "src/App.tsx")))
      if (sealed === undefined || start === undefined) throw new Error("expected two objects")
      rmSync(sealed)
      copyFileSync(start, sealed)
    }
  ]
  for (const [at, damage] of damages.entries()) {
    const f = await fixture()
    const first = candidateOf(await f.run(null, [LIMIT]))
    damage(f, first.tree)
    expect([at, await f.run(first, [ADD_TESTS])])
      .toEqual([at, { t: "settled", task: "task-1", run: "run-2", outcome: "ended", code: "workspace_damaged" }])
    expect([f.prompts.length, f.seals(), f.scratch()]).toEqual([1, 1, []])
  }
})

test("work that came too late for its commit starts there once the person sends it again", async () => {
  const f = await fixture()
  git(f.project, "commit", "--quiet", "--allow-empty", "--message", "mine")
  expect(await f.run(null, [LIMIT])).toMatchObject({ outcome: "ended", code: "head_moved" })
  expect([f.prompts.length, f.checkouts(), f.seals()]).toEqual([0, [], 0])
  const again = candidateOf(await f.run(null, [LIMIT]))
  expect(f.changed(again)).toBe("M\tsrc/App.tsx")
})

test("a later turn stays in its scope, still answers to a stop and keeps its starting commit", async () => {
  const f = await fixture()
  const first = candidateOf(await f.run(null, [LIMIT, ADD_TESTS]))
  for (const part of [ADD_TESTS, { path: "docs/a.md", kind: "create", content: "x\n" }] satisfies Part[]) {
    expect(await f.run(first, [part]), part.path).toMatchObject({ outcome: "ended", code: "out_of_scope" })
  }
  const stopping = new AbortController()
  expect(await f.run(first, [ADD_MORE], () => stopping.abort(), stopping.signal)).toMatchObject({ outcome: "ended", code: "cancelled" })

  // The person commits another text of the same file while the model works. Neither this turn nor the next one
  // takes anything from there, and both say where they start.
  const commit = (): void => {
    writeFileSync(join(f.project, "src/App.tsx"), "export const mine = true\n")
    git(f.project, "commit", "--quiet", "--all", "--message", "mine")
  }
  const second = candidateOf(await f.run(first, [ADD_MORE], commit))
  const third = candidateOf(await f.run(second, [UNLIMIT]))
  expect(git(f.project, "rev-parse", "HEAD")).not.toBe(f.base)
  expect([second, third].map(f.changed)).toEqual(["A\tsrc/App.test.tsx\nM\tsrc/App.tsx", "A\tsrc/App.test.tsx"])
  expect(f.blob(second.tree, "src/App.tsx")).toBe(f.idOf(LIMITED))
  expect(f.prompts.at(-1)).toContain(current(f.prompts.at(-1) ?? "", "src/App.tsx", LIMITED))
  const told = `Your repository has moved to another commit. This change still starts from commit ${f.base.slice(0, 12)}. Done.`
  expect(f.notes.slice(-2)).toEqual([told, told])
  expect([f.seals(), f.scratch()]).toEqual([3, []])
})
