import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { reflex } from "../src/reflex.ts"
import { checkPlan, firstSentence, type Job, outward } from "../src/runs.ts"
import { type Fakes, installFakes } from "./fake/install.ts"
import { agent, sh, states, withRig } from "./rig.ts"

let fakes: Fakes
beforeAll(() => { fakes = installFakes() }); afterAll(() => fakes.remove())

describe.concurrent("one agent", () => {
  test("works in the folder, reports and counts its lines", withRig(async (r) => {
    const id = r.start(agent("fix", "@write c.txt hello\n@say I added c.txt. It holds hello.")), run = await r.over(id)
    expect(run.state).toBe("done"); expect(run.steps[0]).toMatchObject({ state: "done", agent: "claude", model: "claude-opus-5-6", effort: "high", note: "I added c.txt.", add: 1 })
    expect(r.read("c.txt")).toBe("hello\n"); expect(r.runs.report(id, "fix")).toBe("I added c.txt. It holds hello."); expect(r.store.get("view", `v_${id}`)).toMatchObject({ kind: "diff", data: { add: 1, del: 0 } })
    expect((await r.runs.files(id)).map((f) => f.path)).toEqual(["c.txt"])
  }))
  test("undo takes its change back, once, and keeps mine", withRig(async (r) => {
    const id = r.start(agent("fix", "@write a.txt new")); await r.over(id); writeFileSync(join(r.folder, "mine.txt"), "mine")
    expect(await r.runs.undo(id)).toEqual(["a.txt"]); expect(r.read("a.txt")).toStartWith("1\n2\n"); expect(r.read("mine.txt")).toBe("mine"); expect(await r.runs.undo(id)).toEqual([])
  }))
  test("a failed check goes back to the same agent, which remembers", withRig(async (r) => {
    const id = r.start(agent("fix", "@write c.txt x\n@say first", { check: `echo try >> ${r.data}/tries; [ $(wc -l < ${r.data}/tries) -ge 3 ] || { echo not yet; exit 4; }` }))
    const run = await r.over(id), words = r.store.page(`${id}/fix`).items; expect(run.state).toBe("done"); expect(r.runs.report(id, "fix")).toStartWith("ok: Fix the cause.")
    expect(words.filter((i) => i[2].kind === "tool" && i[3].includes("not yet")).length).toBe(2); expect(new Set(r.meter.totals(0).map((t) => t.turns))).toEqual(new Set([3]))
  }))
  test("a check that never passes fails the step and says so", withRig(async (r) => {
    const run = await r.over(r.start(agent("fix", "@write c.txt bad", { check: "exit 4" }))); expect(run.state).toBe("failed"); expect(run.steps[0]!.note).toBe("The check still fails after 3 tries. It ended with code 4."); expect(run.steps[0]!.add).toBe(1)
  }))
  test("stop ends it at once and keeps what it did", withRig(async (r) => {
    const id = r.start(agent("fix", "@write c.txt x\n@wait 60000")); await r.until(() => existsSync(join(r.folder, "c.txt")))
    const at = Date.now(); await r.runs.stop(id); expect(Date.now() - at).toBeLessThan(2000)
    expect(r.store.get("run", id)).toMatchObject({ state: "stopped", steps: [{ state: "stopped" }] }); expect(r.ended).toEqual([id]); await r.runs.undo(id); expect(existsSync(join(r.folder, "c.txt"))).toBe(false)
  }))
  test("words during the work reach it", withRig(async (r) => {
    const id = r.start(agent("fix", "@say hi\n@wait 300\n@say end")); await r.until(() => r.store.page(`${id}/fix`).items.some((i) => i[3].startsWith("hi")))
    expect(r.runs.steer(id, "also tests")).toBe("fix"); await r.over(id); expect(r.runs.report(id, "fix")).toBe("steered: also tests"); expect(() => r.runs.steer(id, "late")).toThrow("No agent is working")
  }))
  test("later work continues the same session", withRig(async (r) => {
    const one = r.start(agent("fix", "the word is plum")); await r.over(one); const two = r.start(agent("more", "@recall", { continues: `${one}/fix` })); await r.over(two); expect(r.runs.report(two, "more")).toContain("plum")
  }))
  test("a command that a sandbox holds does not interrupt anyone", withRig(async (r) => {
    const id = r.start(agent("fix", `@permit ${JSON.stringify({ input: { command: "npm test; echo $?" }, decision_reason_type: "subcommandResults" })}`)); expect((await r.over(id)).state).toBe("done"); expect(r.runs.report(id, "fix")).toBe("allowed"); expect(r.store.all("ask")).toEqual([])
  }, { fence: "machine" }))
  test("a push on the second line of a command still needs a press", withRig(async (r) => {
    const id = r.start(agent("fix", `@permit ${JSON.stringify({ input: { command: "npm test\ngit push" }, decision_reason_type: "other" })}`)), [ask, row] = await r.question()
    expect(row).toMatchObject({ title: "npm test …", body: "npm test\ngit push" }); expect(row.choices.map((c) => c.style)).toEqual(["danger", "plain"]); r.answer(ask, "no"); await r.over(id); expect(r.runs.report(id, "fix")).toBe("denied")
  }))
  test("a risky call waits for a person", withRig(async (r) => {
    const id = r.start(agent("fix", "@permit git push")), [ask, row] = await r.question(); expect(row).toMatchObject({ title: "git push", run: id, step: "fix" }); expect(r.store.get("run", id)!.state).toBe("waiting")
    r.answer(ask, "yes"); expect((await r.over(id)).state).toBe("done"); expect(r.runs.report(id, "fix")).toBe("allowed")
  }))
})

describe.concurrent("several steps", () => {
  test("run together when they can, and in order when they must", withRig(async (r) => {
    const id = r.start(agent("a", "@wait 300\n@say A", { hands: "read" }), agent("b", "@wait 300\n@say B", { hands: "read" }), agent("c", "@recall", { hands: "read", needs: ["a", "b"] })), run = await r.over(id), [a, b, c] = run.steps
    expect(a!.at!).toBeLessThan(b!.end!); expect(b!.at!).toBeLessThan(a!.end!); expect(c!.at!).toBeGreaterThanOrEqual(Math.max(a!.end!, b!.end!)); expect(r.runs.report(id, "c")).toContain('Result of "a": A')
  }))
  test("two writers never share a folder, and both changes arrive", withRig(async (r) => {
    const id = r.start(agent("a", "@write a.txt ONE\n@run pwd\n@wait 200"), agent("b", "@write z.txt Z\n@run pwd")), run = await r.over(id); expect(run.state).toBe("done"); expect(r.read("a.txt")).toBe("ONE\n"); expect(r.read("z.txt")).toBe("Z\n")
    const places = ["a", "b"].map((s) => r.store.page(`${id}/${s}`).items.find((i) => i[2].meta?.title === "pwd")![3].trim()); expect(new Set(places).size).toBe(2); expect(places).toContain(r.folder)
    expect(sh(r.folder, "git worktree list | wc -l")).toBe("1"); expect(run.steps.every((s) => s.add! > 0)).toBe(true); await r.runs.undo(id); expect(r.read("a.txt")).toStartWith("1\n"); expect(existsSync(join(r.folder, "z.txt"))).toBe(false)
  }))
  test("the same lines changed twice go back to the agent to join", withRig(async (r) => {
    const id = r.start(agent("a", "@wait 400\n@write a.txt ONE"), agent("b", "@write a.txt TWO")); const run = await r.over(id, 15_000); expect(run.state).toBe("done")
    const scope = run.steps.map((s) => `${id}/${s.id}`).find((s) => r.notes(s).length > 0)!; expect(r.notes(scope)).toEqual(["a.txt changed at the same time. The agent joins both versions."]); expect(r.read("a.txt")).toContain("<<<<<<<")
  }), 20_000)
  test("a failure skips what needs it and nothing else", withRig(async (r) => {
    const run = await r.over(r.start({ id: "t", title: "t", kind: "command", command: "echo no; exit 3" }, agent("after", "x", { needs: ["t"] }), agent("other", "@say x", { hands: "read" }))); expect(run.state).toBe("failed"); expect(states(run)).toEqual({ t: "failed", after: "stopped", other: "done" })
    expect(run.steps[1]!.note).toBe('Skipped, because "t" failed.'); expect(run.steps[0]!.note).toBe("It ended with code 3.")
  }))
  test("a review comes from another provider than the work", withRig(async (r) => { const run = await r.over(r.start(agent("build", "@write c.txt x", { use: { agent: "codex", model: "sol" } }), agent("review", "@say fine", { role: "review", hands: "read", needs: ["build"] }))); expect(run.steps[0]!.agent).not.toBe(run.steps[1]!.agent) }))
  test("operations and questions are steps too", withRig(async (r) => {
    const id = r.start({ id: "q", title: "Ship it?", kind: "ask" }, { id: "o", title: "o", kind: "op", op: "thing", args: { x: 1 }, needs: ["q"] }, { id: "bad", title: "bad", kind: "op", op: "boom" }), [ask, row] = await r.question()
    expect(() => r.asks.answer(ask, "yes", row.subject)).toThrow("just appeared"); expect(() => r.asks.answer(ask, "yes", "other")).toThrow("changed after you read it"); r.answer(ask, "yes"); r.answer(ask, "yes"); expect(() => r.answer(ask, "no")).toThrow("already Allow")
    expect(states(await r.over(id))).toEqual({ q: "done", o: "done", bad: "failed" }); expect(JSON.parse(r.runs.report(id, "o"))).toEqual({ op: "thing", args: { x: 1 } })
  }))
  test("a command cannot write outside the folder", withRig(async (r) => {
    const out = join(process.env.HOME!, `smithers-escape-${process.pid}`), run = await r.over(r.start({ id: "t", title: "t", kind: "command", command: `echo in > in.txt; echo x > ${out}` })); expect(r.read("in.txt")).toBe("in\n"); expect(existsSync(out)).toBe(false); expect(run.state).toBe("failed")
  }))
  test("with no fence a person is asked before a command", withRig(async (r) => {
    const id = r.start({ id: "t", title: "t", kind: "command", command: "echo in > in.txt" }, { id: "u", title: "u", kind: "command", command: "echo no > no.txt", needs: ["t"] })
    const [one, row] = await r.question(); expect([row.title, row.body]).toEqual(["echo in > in.txt", "Nothing on this computer keeps the command inside its folder. Install bubblewrap to stop this question."]); expect(existsSync(join(r.folder, "in.txt"))).toBe(false); r.answer(one, "yes")
    const two = await r.until(() => r.store.all("ask").find(([a, x]) => a !== one && x.state === "open")?.[0]); r.answer(two, "no"); expect(states(await r.over(id))).toEqual({ t: "done", u: "failed" }); expect(r.read("in.txt")).toBe("in\n"); expect(existsSync(join(r.folder, "no.txt"))).toBe(false)
  }, { fence: "none" }))
  test("a push needs a press, and a typed yes is not one", withRig(async (r) => {
    const id = r.start({ id: "t", title: "t", kind: "command", command: "git push nowhere" }), [ask, row] = await r.question(); expect(row.choices.map((c) => c.style)).toEqual(["danger", "plain"])
    expect(reflex("yes", { asks: [[ask, { ...row, seen: 1 }]], runs: [], now: Date.now() } as never)).toEqual({ say: "This one needs a press: git push nowhere." }); r.answer(ask, "no"); expect(states(await r.over(id))).toEqual({ t: "failed" })
  }))
  test("a stop that comes while a command starts still ends it", withRig(async (r) => {
    const id = r.start({ id: "t", title: "t", kind: "command", command: "sleep 30" }), working = () => r.store.get("run", id)!.steps[0]!.state === "working"
    for (const end = Date.now() + 10_000; Date.now() < end && !working();) await new Promise((ok) => setImmediate(ok))
    expect(working()).toBe(true); const at = Date.now(); await r.runs.stop(id); expect(Date.now() - at).toBeLessThan(3000); expect(r.store.get("run", id)!.state).toBe("stopped")
  }))
  test("sixty steps at once all end", withRig(async (r) => { const run = await r.over(r.start(...Array.from({ length: 60 }, (_, i): Job => ({ id: `s${i}`, title: `${i}`, kind: "op", op: "x" }))), 20_000); expect(run.state).toBe("done"); expect(run.steps.every((s) => s.state === "done")).toBe(true) }), 25_000)
})

test("a plan that cannot end is refused", () => {
  const j = (id: string, needs: string[] = []): Job => ({ id, title: id, kind: "agent", needs })
  expect(() => checkPlan([])).toThrow("at least one"); expect(() => checkPlan([j("a"), j("a")])).toThrow("Two steps"); expect(() => checkPlan([j("a", ["b"])])).toThrow("does not exist"); expect(() => checkPlan([j("a", ["c"]), j("b", ["a"]), j("c", ["b"]), j("d")])).toThrow("wait for each other: a, b, c"); expect(() => checkPlan([j("../x")])).toThrow("not a good step id"); checkPlan([j("a"), j("b", ["a"]), j("c", ["a", "b"])])
})
test("knows which commands reach outside", () => {
  for (const c of ["git push", "git -C x push origin main", "gh pr create", "npm publish", "cd a && pnpm publish --no-git-checks", "terraform apply", "kubectl delete pod x", "ssh box ls", "curl -X POST https://x", "curl https://x -d a=1", "docker push x"]) expect([c, outward(c)]).toEqual([c, true])
  for (const c of ["git status", "git commit -m 'push it'", "npm test", "ls ~/.ssh", "curl https://x", "bun run publish-docs-check", "echo aws", "terraform plan"]) expect([c, outward(c)]).toEqual([c, false])
})
test("takes the first sentence of a report", () => { expect(firstSentence("## Result\n\nAll good. More.")).toBe("Result"); expect(firstSentence("**Fixed** `add` in v1.2. Tests pass.")).toBe("Fixed add in v1.2."); expect(firstSentence("")).toBe(""); expect(firstSentence("x".repeat(500)).length).toBe(160) })
