/**
 * The Smithers plugin through the host that runs it, with real Git repositories. `gh`, `cfbox` and `smthrs`
 * are programs in `fakes/`, so nothing here needs a login or the network.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { policy } from "../../../host/src/apps.ts"
import { Repo } from "../../../host/src/git.ts"
import { type Host, type HostOptions, openHost } from "../../../host/src/host.ts"
import { Plugins } from "../../../host/src/plugins.ts"
import type { Actor, Args } from "../../../host/src/wire.ts"
import { fenced as hostFence } from "../../../host/src/sandbox.ts"
import { TestClient } from "../../../host/test/client.ts"
import { project, sh, temp } from "../../../host/test/rig.ts"
import { clone } from "../clone.ts"
import { allows, evaluate, fill, text, Unknown } from "../expression.ts"
import { page } from "../pages.ts"
import { fenced } from "../programs.ts"

const PLUGIN = join(import.meta.dir, ".."), bin = temp("fakes-"), calls = join(bin, "calls"), old = process.env.PATH
const called = (start: string) => readFileSync(calls, "utf8").split("\n").filter((l) => l.startsWith(start))
beforeAll(() => { cpSync(join(PLUGIN, "test/fakes"), bin, { recursive: true }); for (const f of readdirSync(bin)) chmodSync(join(bin, f), 0o755); writeFileSync(calls, ""); process.env.PATH = `${bin}:${old}`; process.env.MY_SECRET_KEY = "never" })
afterAll(() => { process.env.PATH = old; delete process.env.MY_SECRET_KEY; rmSync(bin, { recursive: true, force: true }) })

type Scene = { c: TestClient; host: Host; plugins: Plugins; folder: string; space: string; talk: Actor; shown(name: string): any; run(op: string, args: Args): Promise<any> }
const scene = (files: Record<string, string>, work: (s: Scene) => Promise<void>) => async () => {
  const data = temp("host-"), folder = project(files), shelf = temp("shelf-"), o = { bundled: shelf, log: () => {} }
  symlinkSync(realpathSync(PLUGIN), join(shelf, "smithers"))
  const host = await openHost({ data, agents: [], log: () => {}, plugins: o } as HostOptions), built = (host as { plugins?: Plugins }).plugins, plugins = built ?? new Plugins(host.ops, { data, version: "test", ...o })
  if (!built) { for (const op of plugins.ops()) host.ops.add(op); await plugins.load() }
  await host.ops.perform("space.open", { folder }, { kind: "person", client: "test" })
  const c = await new TestClient(host.url, host.token).open(), space = c.table("space")[0]![0]
  try {
    await c.until(() => c.table("plugin").some(([, p]) => p.state === "on"), "the plugin")
    await work({
      c, host, plugins, folder, space, talk: { kind: "talk", space }, shown: (name) => c.table("view").find(([, v]) => v.data.uri === `ui://smithers/${name}`)?.[1].data,
      /** Starts long work and gives its run when it is over. */
      run: async (op, args) => { const { run } = await c.op(op, args); return (await c.until(() => c.table("run").find(([id, r]) => id === run && ["done", "failed", "stopped"].includes(r.state)), op))[1] }
    })
    expect(c.faults).toEqual([])
  } finally { c.close(); if (!built) await plugins.close(); await host.close(); for (const d of [folder, `${folder}.worktrees`, data, shelf]) rmSync(d, { recursive: true, force: true }) }
}
const running = (command: string): boolean => Bun.spawnSync(["pgrep", "-f", command]).stdout.toString().trim() !== ""
const words = (p: Promise<unknown>): Promise<string> => p.then(() => "fine", (e) => e.message)
const WARM = { "a.txt": "1\n", "package.json": "{}\n", "package-lock.json": "{}\n", ".gitignore": "node_modules\n.env\nnotes\nout\n" }
const install = (folder: string) => { mkdirSync(join(folder, "node_modules/x"), { recursive: true }); writeFileSync(join(folder, "node_modules/x/index.js"), "module.exports = 1\n"); symlinkSync("x/index.js", join(folder, "node_modules/link")) }

/** The server alone, with only these programs on its PATH. */
async function alone(programs: string[], work: (call: (name: string, args: object) => Promise<any>, end: () => Promise<unknown>, cancel: () => void, path: string) => Promise<void>): Promise<void> {
  const home = temp("alone-"), path = join(home, "bin"), waiting = new Map<number, (r: any) => void>()
  mkdirSync(path); for (const p of ["git", "sh", "bash", "env", "du", "rm", "cp", "cat", "mktemp", "date", "sleep", "dirname", "head", "sed", "grep", ...programs]) symlinkSync(existsSync(join(bin, p)) ? join(bin, p) : Bun.which(p, { PATH: old! })!, join(path, p))
  // Not the Child of the host, because that one keeps a list of its programs for the host that this process opened last.
  const child = Bun.spawn([process.execPath, join(PLUGIN, "server.ts")], { cwd: home, env: { PATH: path, HOME: home, TMPDIR: home }, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  void (async () => { let rest = ""; const decoder = new TextDecoder(); for await (const b of child.stdout) { rest += decoder.decode(b, { stream: true }); const lines = rest.split("\n"); rest = lines.pop()!; for (const l of lines) { const m = JSON.parse(l); waiting.get(m.id)?.(m) } } })()
  let n = 0
  const ask = (method: string, params: object) => new Promise<any>((ok) => { waiting.set(++n, ok); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); void child.stdin.flush() })
  try { await work((name, args) => ask("tools/call", { name, arguments: args }).then((m) => m.result), () => { void child.stdin.end(); return child.exited }, () => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: n } })}\n`); void child.stdin.flush() }, path) } finally { child.kill(); await child.exited; rmSync(home, { recursive: true, force: true }) }
}

describe.concurrent("smithers", () => {
  test("a worktree comes with its dependencies, is listed with its owner, and goes without losing work", scene(WARM, async ({ c, host, folder, talk, shown }) => {
    install(folder); writeFileSync(join(folder, ".env"), "KEY=1"); writeFileSync(join(folder, "a.txt"), "changed\n")
    const made = await c.op("smithers.worktree_make", { name: "try/it", owner: "r_1/write", title: "Add a parser" }), to = `${folder}.worktrees/try-it`
    expect(made).toMatchObject({ folder: to, branch: "try/it", how: "git", warm: [{ path: "node_modules" }], notes: expect.arrayContaining([".env did not come along, because it can hold keys."]) })
    expect(readFileSync(join(to, "a.txt"), "utf8")).toBe("1\n"); expect(readFileSync(join(to, "node_modules/link"), "utf8")).toBe("module.exports = 1\n"); expect(existsSync(join(to, ".env"))).toBe(false); expect(sh(to, "git status --porcelain")).toBe("")
    writeFileSync(join(to, "node_modules/x/index.js"), "other"); expect(readFileSync(join(folder, "node_modules/x/index.js"), "utf8")).toBe("module.exports = 1\n")
    const { view } = await c.op("smithers.worktrees"); expect(shown("worktrees").result.structuredContent.worktrees).toMatchObject([{ folder, main: true, branch: "main", dirty: 1 }, { folder: to, branch: "try/it", dirty: 0, owner: "r_1/write", title: "Add a parser", state: "ready", kb: expect.any(Number) }])
    expect((await c.op("app.read", { view })).csp).toBe(policy(undefined).csp)

    writeFileSync(join(to, "new.txt"), "n"); writeFileSync(join(to, "notes"), "n"); sh(to, "git switch -q --detach; git -c user.name=t -c user.email=t@t commit -q --allow-empty -m loose")
    expect(await words(c.op("smithers.worktree_drop", { worktree: "try-it" }))).toBe("try-it was not removed. It holds 1 file not committed: new.txt; 1 ignored file: notes; 1 commit on no branch. Use force to remove it anyway.")
    // The question tells an agent's person what would be gone, before anything is.
    const asked = host.ops.perform("smithers.worktree_drop", { worktree: "try-it", force: true }, talk), [ask, q] = await c.until(() => c.table("ask").find(([, a]) => a.state === "open"), "the question")
    expect(q.body).toStartWith(`try-it holds 1 file not committed: new.txt; 1 ignored file: notes; 1 commit on no branch. "Add a parser" works there.`); expect(existsSync(to)).toBe(true)
    await c.op("seen", { ask, subject: q.subject }); await Bun.sleep(420); await c.op("answer", { ask, choice: "yes", subject: q.subject })
    expect(await asked).toMatchObject({ folder: to, kept: [expect.stringMatching(/^Its commits stay at refs\/smithers\/dropped\/try-it-/)] }); expect(existsSync(to)).toBe(false); expect(sh(folder, "git log -1 --format=%s $(git for-each-ref --format='%(refname)' refs/smithers)")).toBe("loose")
    expect(await words(c.op("smithers.worktree_drop", { worktree: "main" }))).toBe("That is the repository itself, not a worktree."); expect(await words(c.op("smithers.worktree_make", { at: "nowhere" }))).toBe("There is no branch or commit nowhere."); expect(await words(c.op("smithers.worktree_make", { name: "a..b" }))).toBe("\"a..b\" cannot be the name of a branch.")
  }), 20_000)

  test("the host makes the folders of its runs with it", scene(WARM, async ({ plugins, folder, host, c }) => {
    install(folder)
    const data = temp("work-"), to = join(data, "r_9-write"), repo = await Repo.open(folder, data), at = sh(folder, "git rev-parse HEAD")
    try {
      expect((await plugins.worktree(repo, to, at)).root).toBe(to); expect(existsSync(join(to, "node_modules/x/index.js"))).toBe(true); writeFileSync(join(to, "left"), "x")
      await plugins.dropWorktree(repo, to); expect(existsSync(to)).toBe(false); expect(sh(folder, "git worktree list | wc -l").trim()).toBe("1")
      // Without the plugin Git does it, and a run does not notice.
      await c.op("plugin.set", { plugin: "smithers", on: false }); expect((await plugins.worktree(repo, to, at)).root).toBe(to); expect(existsSync(join(to, "node_modules"))).toBe(false); await plugins.dropWorktree(repo, to); expect(existsSync(to)).toBe(false)
    } finally { rmSync(data, { recursive: true, force: true }) }
    expect(host.ops.for("person").some((o) => o.name.startsWith("smithers."))).toBe(false)
  }), 20_000)

  test("smthrs makes the folder once it is known that it can", async () => {
    const folder = project(WARM); install(folder); writeFileSync(join(folder, ".git/has-worktrees"), "")
    try {
      await alone(["smthrs", "bun"], async (call) => {
        // Nobody waits for smthrs to answer the first time.
        expect((await call("worktree_make", { folder, name: "first" })).structuredContent.how).toBe("git")
        let made: any; for (let i = 0; i < 100 && made?.how !== "smthrs"; i++) { await Bun.sleep(50); made = (await call("worktree_make", { folder, name: `next-${i}` })).structuredContent }
        expect(made).toMatchObject({ how: "smthrs", warm: [{ path: "node_modules" }], notes: expect.arrayContaining(["Its files are shared."]) }); expect(existsSync(join(made.folder, "node_modules/x/index.js"))).toBe(true); expect(sh(made.folder, "git status --porcelain; git branch --show-current")).toBe(made.branch)
      })
    } finally { for (const d of [folder, `${folder}.worktrees`]) rmSync(d, { recursive: true, force: true }) }
  }, 20_000)

  test("a command fans out to sandboxes, takes no keys along, and tells each verdict", scene({ "a.txt": "1", ".env.production": "K=1", ".env.example": "K=", "id_rsa.pub": "x", "deploy.pem": "x", ".npmrc": "//r/:_authToken=abc", ".gitignore": "junk\n" }, async ({ run, shown, folder, host, talk, c }) => {
    writeFileSync(join(folder, "junk"), "x"); writeFileSync(join(folder, "new.txt"), "n")
    const r = await run("smithers.sandbox_run", { command: "ls -A; test {shard} != 2 || { echo part $SHARD of {shards} broke; exit 7; }", shards: 3 }), d = shown("sandboxes").result.structuredContent
    expect(r).toMatchObject({ state: "failed" }); expect(d.shards.map((s: any) => [s.state, s.code])).toEqual([["done", 0], ["failed", 7], ["done", 0]]); expect(d.shards[0].tail.split("\n").sort()).toEqual([".env.example", ".gitignore", "a.txt", "id_rsa.pub", "new.txt"]); expect(d.shards[1].tail).toEndWith("part 2 of 3 broke")
    expect(d).toMatchObject({ where: "cfbox", place: "sandboxes on Cloudflare", files: 5, left: [".env.production", ".npmrc", "deploy.pem"] }); expect(shown("sandboxes").live).toBeUndefined()
    expect(called("cfbox saw")).toEqual([]); for (const l of called("cfbox run")) expect(l).not.toMatch(/ --env| --via|:\//)
    // An agent does not send files to another computer by itself.
    const { run: theirs } = await host.ops.perform("smithers.sandbox_run", { command: "true" }, talk) as any, [ask, q] = await c.until(() => c.table("ask").find(([, a]) => a.state === "open"), "the question"); expect(q).toMatchObject({ run: theirs, title: "Smithers: Run in sandboxes" })
    await c.op("seen", { ask, subject: q.subject }); await Bun.sleep(420); await c.op("answer", { ask, choice: "no", subject: q.subject }); await c.until(() => c.table("run").find(([id, x]) => id === theirs && x.state === "failed"), "its end")
  }), 30_000)

  test("a broken stream is read again, a box that never started is no verdict, and a stop ends the box", scene({ "a.txt": "1" }, async ({ run, shown, c, host }) => {
    expect((await run("smithers.sandbox_run", { command: "echo BREAK" })).state).toBe("done"); expect(shown("sandboxes").result.structuredContent.shards[0]).toMatchObject({ state: "done", tail: "it went well after all" })
    await run("smithers.sandbox_run", { command: "echo NO-START" }); expect(c.table("view").map(([, v]) => v.data.result?.structuredContent?.shards[0]).find((s) => s?.state === "lost")).toMatchObject({ tail: "cfbox could not start it: no box is free" })
    // The host passes the stop of a run on to the plugin once it opens the plugins itself.
    if (!(host as { plugins?: Plugins }).plugins) return
    const { run: id } = await c.op("smithers.sandbox_run", { command: "sleep 47" }); await c.until(() => running("sleep 47"), "the command"); const stops = called("cfbox stop smithers-").length
    await c.op("stop", { run: id }); await c.until(() => called("cfbox stop smithers-").length > stops && !running("sleep 47"), "the end of the box")
  }), 30_000)

  test("a workspace of Smithers Cloud is used and removed", async () => {
    const folder = project({ "a.txt": "1" })
    try {
      await alone(["smthrs", "bun"], async (call) => {
        const r = await call("sandbox_run", { folder, command: "cat a.txt; exit {shard}", shards: 2 }); expect(r.isError).toBe(true); expect(r.structuredContent).toMatchObject({ where: "smthrs", shards: [{ state: "failed", code: 1, tail: "1" }, { state: "failed", code: 2 }] })
        expect(called("smthrs workspace delete").length).toBe(2); expect(readdirSync(bin).filter((f) => f.startsWith("ws-"))).toEqual([])
      })
    } finally { rmSync(folder, { recursive: true, force: true }) }
  }, 20_000)

  test("CI runs here what the change needs, in copies, and says what it could not run", scene({
    ...WARM, "src/a.txt": "a", ".github/workflows/docs.yml": "name: Docs\non: { pull_request: { paths: ['docs/**'] } }\njobs: { d: { runs-on: ubuntu-latest, steps: [{ run: 'true' }] } }\n",
    ".github/workflows/checks.yml": `name: Checks
on: { pull_request: { paths: ['src/**'] }, push: { branches: [main] } }
env: { TOP: one, TOKEN: "\${{ secrets.X }}" }
jobs:
  good:
    strategy: { matrix: { node: [20, 22], os: [ubuntu-latest, windows-latest] } }
    runs-on: \${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - { id: deps, run: npm ci }
      - run: npm ci && test "$TOP" = one && test -z "$TOKEN" && echo "it's fine" && echo A=b >> $GITHUB_ENV
      - { if: steps.deps.outcome == 'success', run: 'test "$A" = b && test "\${{ github.workspace }}" = "$PWD" && echo made > out && test -f node_modules/x/index.js' }
      - { run: "exit 3", continue-on-error: true }
      - { name: Publish, run: npm publish }
  bad:
    runs-on: ubuntu-latest
    steps: [{ run: "test \\"$(cat src/a.txt)\\" = fixed || { echo not fixed; false; }" }, { run: "echo never" }]
  db: { runs-on: ubuntu-latest, services: { pg: { image: postgres } }, steps: [{ run: "true" }] }
  tagged: { if: "startsWith(github.ref, 'refs/tags/')", runs-on: ubuntu-latest, steps: [{ run: "true" }] }
  after: { needs: tagged, runs-on: ubuntu-latest, steps: [{ run: "true" }] }
` }, async ({ c, folder, run, shown }) => {
    install(folder); sh(folder, "git switch -qc work"); writeFileSync(join(folder, "src/a.txt"), "changed")
    const head = sh(folder, "git rev-parse HEAD"), ran = (id: number, workflowName: string, conclusion: string, ms: number, headSha = head) => ({ databaseId: id, workflowName, displayTitle: "t", headSha, headBranch: "work", status: "completed", conclusion, createdAt: "2026-12-01T10:00:00Z", updatedAt: new Date(Date.parse("2026-12-01T10:00:00Z") + ms).toISOString(), url: "https://github.com/x/y/1" })
    writeFileSync(join(folder, ".git/gh.json"), JSON.stringify([ran(2, "Checks", "failure", 200_000), ran(1, "Checks", "success", 300_000, "0".repeat(40))]))
    const { text: before } = await c.op("smithers.ci_status"); expect(before).toStartWith("For 1 changed file CI runs 5 jobs. 2 of them can run here: good (20, ubuntu-latest), bad."); expect(before).toContain("GitHub says for the last commit, without your open changes: Checks failed.")
    expect(shown("ci").result.structuredContent.idle.map((i: any) => i.title)).toEqual(["Checks, tagged", "Checks, after", "Docs"])

    expect((await run("smithers.ci_run", {})).state).toBe("failed")
    const d = shown("ci").result.structuredContent, job = (t: string) => d.jobs.find((j: any) => j.title === t); expect(d.ran).toMatchObject({ verdict: "failed", where: "here" })
    expect(job("good (20, ubuntu-latest)")).toMatchObject({ state: "done", steps: [{ fine: true }, { skip: "It is installed already.", fine: true }, { state: "done" }, { state: "done" }, { state: "tolerated" }, { skip: "It changes something outside this computer." }] }); expect(job("bad")).toMatchObject({ state: "failed", tail: "not fixed", steps: [{ state: "failed" }, {}] }); expect(job("bad").steps[1].state).toBeUndefined()
    expect(d.jobs.filter((j: any) => j.skip).map((j: any) => j.skip)).toEqual(["It needs Windows.", "Here it is the same as good (20, ubuntu-latest).", "It needs Windows.", "It needs a container beside it."])
    expect(existsSync(join(folder, "out"))).toBe(false); expect(sh(folder, "git status --porcelain")).toBe("M src/a.txt")

    // Half a check never counts as a pass, and the words say what is left to GitHub.
    writeFileSync(join(folder, "src/a.txt"), "fixed"); const again = await run("smithers.ci_run", {}); expect(again.state).toBe("done"); expect(shown("ci").result.structuredContent.ran.verdict).toBe("passed in part")
    expect(shown("ci").result.content[0].text).toMatch(/^2 jobs passed in .*, in (fenced )?copies on this computer\. GitHub also runs 3 other jobs and 1 step of these jobs that did not run here\. GitHub usually takes 5 min 0 s\./)
    expect((await c.op("smithers.ci_status")).text).toContain("for exactly these files."); writeFileSync(join(folder, "src/a.txt"), "other"); expect((await c.op("smithers.ci_status")).text).toContain("The files have changed since they last ran here.")
    expect(c.table("view").length).toBe(1); expect(new Set(called("gh ").map((l) => l.split(" ").slice(0, 3).join(" ")))).toEqual(new Set(["gh run list"]))
  }), 30_000)

  test("the watch puts what waits for a person first, and says what it cannot see", scene({ "a.txt": "1" }, async ({ c, folder, shown }) => {
    expect(await words(c.op("smithers.watch"))).toBe("The flows of Smithers cannot be read: This is not a Smithers project. CI on GitHub is not known: failed to determine base repo: no git remotes found.")
    writeFileSync(join(folder, ".git/runs.json"), JSON.stringify([{ runId: "a", flowId: "nightly", status: "completed", createdAt: 1000, updatedAt: 61_000 }, { runId: "b", flowId: "notes", status: "waiting-approval", waitingReason: "Approve the notes", createdAt: 500, updatedAt: 600 }]))
    writeFileSync(join(folder, ".git/gh.json"), JSON.stringify([{ databaseId: 1, workflowName: "CI", displayTitle: "Fix", headBranch: "main", headSha: "x", status: "in_progress", conclusion: "", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:01:00Z", url: "javascript:alert(1)" }]))
    const { text: t } = await c.op("smithers.watch"); expect(t).toBe("2 things going on, and 1 of them waits for you.\nnotes waits for you. Approve the notes\nCI is running. main: Fix")
    const { items } = shown("watch").result.structuredContent; expect(items.map((i: any) => [i.title, i.state, i.ms])).toEqual([["notes", "asks", undefined], ["CI", "working", undefined], ["nightly", "done", 60_000]]); expect(items[1].url).toBeUndefined()
  }), 20_000)

  test("a tool says which program is missing and never makes a result up", async () => {
    const folder = project({ "a.txt": "1", ".github/workflows/c.yml": "on: push\njobs: { a: { runs-on: ubuntu-latest, steps: [{ run: 'true' }] } }\n" }), said = (r: any) => [r.isError === true, r.content[0].text]
    try {
      await alone([], async (call) => {
        expect(said(await call("sandbox_run", { folder, command: "true" }))).toEqual([true, "There is no sandbox to use. cfbox is not installed. It runs commands in Cloudflare containers: put it on your PATH, then try again. smthrs is not installed. Install it with npm install -g @smthrs/cli, then run smthrs login. To run it in copies on this computer instead, say where: here."])
        expect(said(await call("watch", { folder }))).toEqual([true, "smthrs is not installed, so its flows are not shown. Install it with npm install -g @smthrs/cli. gh is not installed, so CI on GitHub is not known. Install it from cli.github.com."])
        expect(said(await call("ci_status", { folder }))[1]).toContain("gh is not installed, so CI on GitHub is not known.")
        const here = await call("sandbox_run", { folder, command: "echo $PWD; echo x > a.txt", where: "here" }); expect(here.structuredContent).toMatchObject({ where: "here", shards: [{ state: "done" }] }); expect(here.structuredContent.shards[0].tail).not.toBe(folder); expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("1")
        for (const t of ["worktrees", "ci_status", "watch"]) { expect(said(await call(t, { folder: "/" }))).toEqual([true, "/ is not in a Git repository."]); expect(said(await call(t, {}))[1]).toBe("Give the full path of the folder.") }
      })
    } finally { rmSync(folder, { recursive: true, force: true }) }
  }, 20_000)

  test("a cancel ends the box, and nothing outlives the server", async () => {
    const folder = project({ "a.txt": "1" })
    try {
      await alone(["cfbox"], async (call, end, cancel, path) => {
        const soon = async (what: () => boolean) => { for (let i = 0; i < 300 && !what(); i++) await Bun.sleep(20); expect(what()).toBe(true) }
        const away = call("sandbox_run", { folder, command: "sleep 51" }); await soon(() => running("sleep 51")); cancel(); expect((await away).content[0].text).toBe("It was stopped."); expect(running("sleep 51")).toBe(false)
        const lines = readFileSync(join(path, "calls"), "utf8").split("\n"), id = lines[0]!.split(" ")[4]; expect(id).toStartWith("smithers-"); expect(lines).toContain(`cfbox stop ${id}`)
        void call("sandbox_run", { folder, command: "sleep 53", where: "here" }); await soon(() => running("sleep 53")); await end(); await soon(() => !running("sleep 53") && !readdirSync(join(path, "..")).some((f) => f.startsWith("smithers-")))
      })
    } finally { rmSync(folder, { recursive: true, force: true }) }
  }, 20_000)

  test("a clone never replaces what is there, and says why it could not", async () => {
    const d = temp("clone-"), from = join(d, "from"), to = join(d, "to")
    try {
      mkdirSync(join(from, "deep"), { recursive: true }); writeFileSync(join(from, "deep/a"), "1"); chmodSync(join(from, "deep/a"), 0o755); symlinkSync("deep/a", join(from, "l"))
      const [first] = await clone([[from, to]]); expect(["clone", "copy"]).toContain(first!.how); expect(readFileSync(join(to, "l"), "utf8")).toBe("1"); expect(statSync(join(to, "deep/a")).mode & 0o777).toBe(0o755)
      appendFileSync(join(to, "deep/a"), "2"); const [second, third] = await clone([[from, to], [join(d, "no"), join(d, "x")]]); expect(second).toMatchObject({ how: "none", why: expect.any(String) }); expect(readFileSync(join(to, "deep/a"), "utf8")).toBe("12"); expect(third!.how).toBe("none"); expect(existsSync(join(d, "x"))).toBe(false)
    } finally { rmSync(d, { recursive: true, force: true }) }
  }, 20_000)
})

test("the expressions of GitHub Actions", () => {
  const f = { github: { event_name: "push", ref: "refs/heads/main", token: new Unknown("It needs a secret.") }, matrix: { os: "ubuntu-latest", n: 20 }, env: {}, steps: { a: { outcome: "success", outputs: {} } }, list: [{ name: "x" }, { name: "y" }] }
  for (const [e, v] of [["github.event_name == 'PUSH'", true], ["!(1 == 2) && 'a' || 'b'", "a"], ["startsWith(github.ref, 'refs/tags/') && secrets.X", false], ["contains(list.*.name, 'y')", true], ["format('{0}-{1}', matrix.os, matrix.n)", "ubuntu-latest-20"], ["matrix['n'] >= 20", true], ["fromJSON('[1,2]')[1]", 2], ["github.nothing.at.all", null], ["'it''s'", "it's"], ["success() && !cancelled()", true], ["steps.a.outputs.hit != 'true'", true]] as const) expect([e, evaluate(e, f)]).toEqual([e, v])
  for (const e of ["secrets.X", "github.token", "needs.a.outputs.b", "hashFiles('x')", "1 +", "nope()", "(1"]) expect(() => evaluate(e, f)).toThrow(Unknown)
  expect(text("os ${{ matrix.os }} n ${{ matrix.n }}", f)).toBe("os ubuntu-latest n 20"); expect(fill("${{ matrix.n }}", f)).toBe(20); expect(allows("github.ref == 'x'", f)).toBe(false); expect(allows("${{ always() }}", f)).toBe(true); expect(allows(undefined, f)).toBe(true); expect(allows(false, f)).toBe(false)
})
test("the plugin stands alone, and its fence is the fence of the host", () => {
  expect(fenced(["true"], ["/a \"b\"", PLUGIN])).toEqual(hostFence(["true"], { write: ["/a \"b\"", PLUGIN] }))
  // It ships without the host's files beside it.
  for (const f of readdirSync(PLUGIN).filter((f) => f.endsWith(".ts"))) for (const [, from] of readFileSync(join(PLUGIN, f), "utf8").matchAll(/^import .* from "(.+)"$/gm)) expect([f, from]).toEqual([f, expect.stringMatching(/^(node:|bun:|\.\/)/)])
})
test("each page is one file that asks for nothing from outside", async () => {
  for (const name of ["worktrees", "sandboxes", "ci", "watch"]) { const html = (await page(name))!; expect(html).toContain("ui/initialize"); expect(html).toContain("--color-background-primary"); expect(html).not.toMatch(/\/\* kit|src=|href=|https?:|innerHTML|@import|url\(/); expect(() => new Function(html.split("<script>")[2]!.split("</script>")[0]!)).not.toThrow() }
  expect(await page("../plugin")).toBeUndefined(); expect(await page("none")).toBeUndefined()
})
