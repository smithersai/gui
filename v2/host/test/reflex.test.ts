/** What people say most, and what happens without a model. A sentence that means more goes to the talking agent. */
import { describe, expect, test } from "bun:test"
import { type Around, reflex } from "../src/reflex.ts"
import type { Ask, Run, View } from "../src/wire.ts"

const run = (title: string, at: number, more: Partial<Run> = {}): Run => ({ space: "s", item: "i", title, state: "done", at, end: at + 5, steps: [{ id: "a", title, kind: "agent", state: "done", needs: [] }], ...more })
const diff = (id: string, at: number): readonly [string, View] => [`v_${id}`, { space: "s", kind: "diff", title: id, key: `diff:${id}`, place: "hidden", rev: 1, at, data: { run: id } }]
const ask = (more: Partial<Ask> = {}): Ask => ({ space: "s", title: "git push", body: "", choices: [{ id: "yes", label: "Allow", style: "main" }, { id: "no", label: "No" }], subject: "d", state: "open", at: 1, seen: 1_000, ...more })
const around = (more: Partial<Around> = {}): Around => ({ space: "s", now: 10_000, ops: new Map(), runs: [["old", run("Old", 1)], ["new", run("New", 50)]], asks: [], views: [diff("old", 1), diff("new", 50)], ...more })
const does = (said: string, a = around()) => { const r = reflex(said, a); return r === undefined ? "model" : "ops" in r ? r.ops.map((o) => `${o.op} ${Object.entries(o.args).filter(([k]) => k !== "space" && k !== "subject").map(([, v]) => String(v)).join(" ")}`.trim()).join("; ") : "says" }

describe("a reflex", () => {
  const working = around({ runs: [["w", run("Build", 60, { state: "working", steps: [{ id: "a", title: "Build", kind: "agent", state: "working", needs: [], note: "npm test" }] })]] })
  test.each([
    ["undo", "undo new"], ["Undo that.", "undo new"], ["show me the changes", "place v_new side"], ["what changed?", "place v_new side"],
    ["open a terminal", "open term"], ["new terminal", "open term true"], ["open the monitor", "open watch"], ["why was it slow?", "open watch new"], ["where did the time go", "open watch new"], ["show the trace", "open watch new"],
    ["status", "says"], ["what's going on?", "says"], ["what needs me", "says"],
    // These say more than a reflex knows.
    ["undo the rename but keep the tests", "model"], ["why was the build slow yesterday", "model"], ["show me the changes in add.ts", "model"], ["open the terminal settings file", "model"], ["fix add", "model"], ["", "model"]
  ])("%p", (said, does_) => { expect(does(said)).toBe(does_) })
  test("says what works and what waits", () => { expect(reflex("status", working)).toEqual({ say: "Build: npm test" }); expect(reflex("what needs me?", around({ asks: [["q", ask()]] }))).toEqual({ say: "git push" }); expect(reflex("status", around())).toEqual({ say: "Nothing is running." }) })
  test("answers only the question that a person has read, and never a destructive one", () => {
    expect(does("yes", around({ asks: [["q", ask()]] }))).toBe("answer q yes"); expect(does("no", around({ asks: [["q", ask()]] }))).toBe("answer q no"); expect(does("yes")).toBe("model")
    expect(does("yes", around({ asks: [["q", ask({ seen: 9_900 })]] }))).toBe("says"); expect(does("yes", around({ asks: [["q", ask()], ["r", ask({ title: "deploy" })]] }))).toBe("says")
    expect(does("yes", around({ asks: [["q", ask({ choices: [{ id: "yes", label: "Delete", style: "danger" }, { id: "no", label: "No" }] })]] }))).toBe("says")
  })
})
