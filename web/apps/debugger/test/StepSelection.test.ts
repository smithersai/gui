// @vitest-environment happy-dom
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Schemas from "../src/catalog/Schemas.ts"
import { App, LoadLists, LoadView, Message } from "../src/ui/App.ts"

type RunView = typeof Schemas.RunView.Type

const root: RunView = {
  runId: "root",
  rootRunId: "root",
  scriptId: "build",
  revision: 1,
  skill: null,
  flow: "build",
  status: "running",
  createdAtMs: 0,
  startedAtMs: 0,
  finishedAtMs: null,
  input: "{}",
  result: null,
  failure: null,
  stack: [{ runId: "root", flow: "build", status: "running", line: null, callLine: null }],
  steps: [],
  source: { text: "", line: null, endLine: null },
  events: []
}

const lists = Message.LoadedLists({ scripts: [], runs: [root] })

// Rank by category, breaking ties by execution order.
const priority = { completed: 0, cancelled: 0, failed: 1, running: 2, pending: 2, waiting: 2, suspended: 2 }
type Status = keyof typeof priority

// Every ordered list of zero through three statuses, including repetitions.
function* sequences(maxLength: number): Generator<Status[]> {
  yield []
  if (maxLength === 0) return
  for (const prefix of sequences(maxLength - 1)) {
    for (const status of Object.keys(priority) as Status[]) yield [...prefix, status]
  }
}

const call = (status: Status, index: number) =>
  ({
    nodeId: "node-" + index,
    kind: "child",
    tag: "call-" + index,
    status,
    line: null,
    handlerLine: null,
    childRunId: "child-" + index,
    scheduledAtMs: 0,
    settledAtMs: null,
    output: null,
    attempts: []
  }) satisfies typeof Schemas.Step.Type

const open = (view: RunView) =>
  Story.start(App, {}).resolve(LoadLists, lists).resolve(LoadView, Message.LoadedView({ view })).expectNone()

const best = (statuses: Status[]) => {
  const ranks = statuses.map((status) => priority[status])
  return ranks.length === 0 ? 0 : ranks.indexOf(Math.max(...ranks))
}

describe("Step selection", () => {
  it("chooses the earliest highest-priority call on a fresh frame", () => {
    for (const statuses of sequences(3)) {
      const s = open({ ...root, steps: statuses.map(call) })
      assert.strictEqual(s.model.step, best(statuses), JSON.stringify(statuses))
    }
  })

  it("restores the child by run ID after a call disappears, falling back to status if that child is gone", () => {
    for (const statuses of sequences(3)) {
      // Removing the first call shifts every survivor away from its old index.
      const before = { ...root, steps: [call("completed", -1), ...statuses.map(call)] }
      const after = { ...root, steps: statuses.map(call) }
      for (const [index, step] of before.steps.entries()) {
        const runId = step.childRunId
        const stack = [...root.stack, { runId, flow: step.tag, status: step.status, line: null, callLine: null }]
        const s = open(before)
          .send(Message.SelectedStep({ index }))
          .send(Message.SteppedInto())
          .expectExact(LoadView.make({ runId }))
          .resolve(LoadView, Message.LoadedView({ view: { ...root, runId, flow: step.tag, stack } }))
          .send(Message.SteppedOut())
          .expectExact(LoadView.make({ runId: root.runId }))
          .resolve(LoadView, Message.LoadedView({ view: after }))
          .expectNone()
        const expected = index === 0 ? best(statuses) : index - 1
        assert.strictEqual(s.model.step, expected, JSON.stringify({ statuses, runId }))
        assert.isNull(s.model.cameFrom)
      }
    }
  })

  it.effect("keeps a keyboard selection across refreshes and clamps it as the live frame shrinks", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(App, {})
      const source = { text: "one\ntwo\nthree", line: 1, endLine: 3 }
      const frame = (...statuses: Status[]) =>
        Message.LoadedView({
          view: {
            ...root,
            source,
            steps: statuses.map((status, index) => ({ ...call(status, index), line: index + 1 }))
          }
        })
      const current = Locator.inside(HtmlLocator.role("list", { name: "Steps" }), Locator.attr("aria-current", "step"))
      const refresh = (...statuses: Status[]) =>
        s
          .subscription("tick", Message.Ticked())
          .resolve(LoadLists, lists)
          .resolve(LoadView, frame(...statuses))
          .expectNone()

      s.resolve(LoadLists, lists)
        .resolve(LoadView, frame("running", "completed", "completed"))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .fireDocument("keydown", { key: "j" })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .fireDocument("keydown", { key: "ArrowDown" })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.inside(current, Locator.text("call-2")))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Journal" }))
        .fireDocument("keydown", { key: "j" })
        .expectNone()
      refresh("failed", "waiting", "completed")
        .expect(Locator.inside(current, Locator.text("call-2")))
        .toExist()
      refresh("running", "completed")
        .expect(Locator.inside(current, Locator.text("call-1")))
        .toExist()
      refresh().expect(current).toHaveCount(0).expect(Locator.text("Planning")).toExist()
      refresh("completed", "running")
        .expect(Locator.inside(current, Locator.text("call-0")))
        .toExist()
      s.expect(HtmlLocator.role("button", { name: "Journal" }))
        .toHaveAttribute("aria-pressed", "true")
        .fireDocument("keydown", { key: "ArrowDown" })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(HtmlLocator.role("button", { name: "Step" }))
        .toHaveAttribute("aria-pressed", "true")
        .expect(Locator.inside(current, Locator.text("call-1")))
        .toExist()
    })
  )
})
