/** These tests turn providers off for everybody, so they run one at a time. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type Fakes, installFakes } from "./fake/install.ts"
import { agent, sh, withRig } from "./rig.ts"

let fakes: Fakes
beforeAll(() => { fakes = installFakes() }); afterAll(() => fakes.remove())
beforeEach(() => { for (const v of ["claude", "codex", "agy"]) fakes.up(v) })

describe("when a provider fails", () => {
  test("a limit moves the work to the next provider before it starts", withRig(async (r) => {
    fakes.down("claude", "limit"); const id = r.start(agent("fix", "@write c.txt x\n@say done")), run = await r.over(id)
    expect(run.steps[0]).toMatchObject({ state: "done", agent: "codex" }); expect(r.notes(`${id}/fix`)).toEqual(["Claude reached its limit. Codex continues."]); expect(r.store.get("agent", "claude")).toMatchObject({ state: "cooling" })
    const before = fakes.starts().filter((s) => s.vendor === "claude").length; await r.over(r.start(agent("again", "@say x"))); expect(fakes.starts().filter((s) => s.vendor === "claude").length).toBe(before)
  }), 20_000)
  test("work in progress continues in the same folder with what was done", withRig(async (r) => {
    const id = r.start(agent("fix", "@write c.txt half\n@say I wrote half.\n@fault busy", { use: { agent: "claude", model: "opus" } }))
    // The next provider gets the same lines, so it meets the same fault. The hand-over text is what matters.
    await r.question(); const words = JSON.parse(readFileSync(join(fakes.home, sh(fakes.home, "ls -t | grep '^codex-.*memory$' | head -1")), "utf8"))[0] as string
    expect(words).toContain("Another agent began this task"); expect(words).toContain("- c.txt (+1 -0)"); expect(words).toContain("I wrote half."); await r.runs.stop(id)
  }), 20_000)
  test("two providers down use the third", withRig(async (r) => { fakes.down("claude", "signin"); fakes.down("codex", "network"); expect((await r.over(r.start(agent("fix", "@say x")))).steps[0]).toMatchObject({ state: "done", agent: "gemini" }); expect(r.store.get("agent", "claude")!.state).toBe("signedout") }))
  test("with none left it asks, and goes on when one comes back", withRig(async (r) => {
    for (const v of ["claude", "codex", "agy"]) fakes.down(v, "limit"); const id = r.start(agent("fix", "@say x")), [, row] = await r.question(); expect(row.title).toBe('No model can work on "fix" now'); expect(row.body).toContain("It continues by itself at")
    expect(r.store.get("run", id)!.state).toBe("waiting"); fakes.up("codex"); r.router.worked("codex"); expect((await r.over(id)).steps[0]).toMatchObject({ state: "done", agent: "codex" }); expect(r.store.all("ask").every(([, a]) => a.state !== "open")).toBe(true)
  }))
  test("a refusal stops and does not shop for another answer", withRig(async (r) => { const run = await r.over(r.start(agent("fix", "@fault refused"))); expect(run.steps[0]!.note).toStartWith("Claude refused"); expect(fakes.starts().filter((s) => s.argv.includes("app-server") && s.cwd === r.folder)).toEqual([]) }))
  test("a full context starts a new session of the same model", withRig(async (r) => { const id = r.start(agent("fix", "@fault context")); await r.until(() => r.notes(`${id}/fix`).length >= 3); expect(r.notes(`${id}/fix`).slice(0, 2)).toEqual(["Claude ran out of room and continues in a new session.", "Claude ran out of room and continues in a new session."]); await r.runs.stop(id) }))
})

