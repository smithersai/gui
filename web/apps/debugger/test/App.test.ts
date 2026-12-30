// @vitest-environment happy-dom
/**
 * The debugger's view logic as pure steps: which records it asks for, how
 * "into" and "out" move between a run and its child, and what the keys do.
 */
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Schemas from "../src/catalog/Schemas.ts"
import { Api, ApiError, layerHttp } from "../src/ui/Api.ts"
import { App, LoadLists, LoadView, Message, StartRun } from "../src/ui/App.ts"

type RunView = typeof Schemas.RunView.Type

const source = ["export const Build = Flow.make(\"demo/build\", {", "  body: () => Compile.call({})", "})", "export default Flow.make(\"demo\", {", "  body: () => Build.child({})", "})"].join("\n")

const root: RunView = {
  runId: "demo-1",
  rootRunId: "demo-1",
  scriptId: "demo",
  revision: 2,
  skill: null,
  flow: "demo",
  status: "completed",
  createdAtMs: 1000,
  startedAtMs: 1000,
  finishedAtMs: 3000,
  input: "{\"target\":\"a\"}",
  result: "\"ok\"",
  failure: null,
  stack: [{ runId: "demo-1", flow: "demo", status: "completed", line: 4, callLine: null }],
  steps: [{
    nodeId: "root.flow",
    kind: "child",
    tag: "demo/build",
    status: "completed",
    line: 5,
    handlerLine: null,
    childRunId: "child-1",
    scheduledAtMs: 1000,
    settledAtMs: 2500,
    output: "\"ok\"",
    attempts: []
  }],
  source: { text: source, line: 4, endLine: 6 },
  events: [{ seq: 0, type: "run-decision", atMs: 1000, text: "created" }]
}

const child: RunView = {
  ...root,
  runId: "child-1",
  flow: "demo/build",
  stack: [...root.stack, { runId: "child-1", flow: "demo/build", status: "completed", line: 1, callLine: 5 }],
  steps: [{
    nodeId: "root.flow",
    kind: "action",
    tag: "demo/compile",
    status: "completed",
    line: 2,
    handlerLine: null,
    childRunId: null,
    scheduledAtMs: 1100,
    settledAtMs: 2400,
    output: "\"ok\"",
    attempts: [
      { attempt: 1, state: "failed", startedAtMs: 1100, finishedAtMs: 1500, error: "Flaky", outcome: null },
      { attempt: 2, state: "succeeded", startedAtMs: 1900, finishedAtMs: 2400, error: null, outcome: "\"ok\"" }
    ]
  }],
  source: { text: source, line: 1, endLine: 3 }
}

const lists = Message.LoadedLists({
  scripts: [{ id: "demo", description: "A demo.", revision: 2, savedAt: "2026-11-29T00:00:00.000Z", runs: 1, running: 0 }],
  runs: [{ runId: "demo-1", scriptId: "demo", revision: 2, skill: null, status: "completed", createdAtMs: 1000, finishedAtMs: 3000 }]
})

/** A frame arriving: its view, then the scroll to its current line. */
const arrive = <S extends { resolve: (...args: Array<any>) => S }>(s: S, view: RunView): S =>
  s.resolve(LoadView, Message.LoadedView({ view })).resolve(HtmlCommand.ScrollIntoView, { found: true })

/** Runs an effect against the HTTP layer with a stand-in fetch, restoring the original afterwards. */
const withFetch = <A, E>(stub: typeof globalThis.fetch, use: Effect.Effect<A, E, Api>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const original = globalThis.fetch
      globalThis.fetch = stub
      return original
    }),
    () => use.pipe(Effect.provide(layerHttp)),
    (original) =>
      Effect.sync(() => {
        globalThis.fetch = original
      })
  )

describe("Api", () => {
  const scripts = Effect.gen(function*() {
    const api = yield* Api
    return yield* api.scripts
  })

  const failures: ReadonlyArray<{ readonly name: string; readonly fetch: typeof globalThis.fetch; readonly message: string }> = [
    {
      name: "a rejected fetch",
      fetch: () => Promise.reject(new Error("offline")),
      message: "The debugger is not answering"
    },
    {
      name: "a body that is not JSON",
      fetch: async () => new Response("not json"),
      message: "The debugger is not answering"
    },
    {
      name: "an empty envelope",
      fetch: async () => new Response("{}"),
      message: "The command failed"
    },
    {
      name: "a refusal without a message",
      fetch: async () => new Response(JSON.stringify({ ok: false })),
      message: "The command failed"
    },
    {
      name: "data of the wrong shape",
      fetch: async () => new Response(JSON.stringify({ ok: true, data: null })),
      message: "script/list returned an unexpected shape"
    }
  ]

  for (const failure of failures) {
    it.effect(`reports ${failure.name} as an ApiError`, () =>
      Effect.gen(function*() {
        const error = yield* withFetch(failure.fetch, Effect.flip(scripts))
        assert.instanceOf(error, ApiError)
        assert.strictEqual(error.message, failure.message)
      }))
  }

  it.effect("posts the run limit to the run list command", () =>
    Effect.gen(function*() {
      const requests: Array<{ url: string; method: string | undefined; body: unknown }> = []
      const runs = Effect.gen(function*() {
        const api = yield* Api
        return yield* api.runs
      })
      // The reply is a refusal: only the request matters here.
      yield* withFetch(async (input, init) => {
        requests.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) })
        return new Response(JSON.stringify({ ok: false }))
      }, Effect.flip(runs))
      assert.deepStrictEqual(requests, [{ url: "/run/list", method: "POST", body: { limit: 100 } }])
    }))
})

describe("App", () => {
  it.effect("opens the newest run once the lists load, and reads a settled run only once", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      s.expectExact(LoadLists)
      assert.isFalse(s.model.loaded)
      s.resolve(LoadLists, lists).expectExact(LoadView)
      assert.deepStrictEqual(s.pending[0]!.command.args, { runId: "demo-1" })
      arrive(s, root)
      assert.strictEqual(s.model.view?.runId, "demo-1")
      assert.strictEqual(s.model.step, 0)
      // A tick refreshes the lists but not a completed frame.
      s.send(Message.Ticked()).expectExact(LoadLists)
      // A second tick while that read is in flight asks for nothing, so a slow read is never replaced.
      s.send(Message.Ticked())
      assert.strictEqual(s.pending.length, 1)
      s.resolve(LoadLists, lists)
      assert.isFalse(s.model.listing)
    }))

  it.effect("keeps polling a frame that is still running", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), { ...root, status: "running" })
      s.send(Message.Ticked())
      assert.deepStrictEqual(s.pending.map((entry) => entry.command.args), [{}, { runId: "demo-1" }])
      // The same frame again: its records refresh in place, with no scroll.
      s.resolve(LoadLists, lists).resolve(LoadView, Message.LoadedView({ view: root }))
      assert.strictEqual(s.model.view?.status, "completed")
    }))

  it.effect("steps into a child run and back out onto the call that started it", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.send(Message.SteppedInto()).expectExact(LoadView)
      assert.strictEqual(s.model.frame, "child-1")
      assert.isNull(s.model.view)
      arrive(s, child)
      assert.strictEqual((s.model.view as RunView | null)?.flow, "demo/build")
      // An action has no child: stepping into it changes nothing.
      s.send(Message.SteppedInto())
      assert.strictEqual(s.model.frame, "child-1")
      s.send(Message.SteppedOut())
      assert.strictEqual(s.model.frame, "demo-1")
      assert.strictEqual(s.model.cameFrom, "child-1")
      arrive(s, root)
      assert.strictEqual(s.model.step, 0)
      assert.isNull(s.model.cameFrom)
      // The root has no caller.
      s.send(Message.SteppedOut())
      assert.strictEqual(s.model.frame, "demo-1")
    }))

  it.effect("opens a script on its newest run", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      const two = Message.LoadedLists({
        scripts: lists.scripts,
        runs: [{ ...lists.runs[0]!, runId: "other-9", scriptId: "other" }, ...lists.runs]
      })
      s.resolve(LoadLists, two).resolve(LoadView, Message.FailedView({ runId: "other-9", message: "run_not_found" }))
      s.send(Message.SelectedScript({ scriptId: "demo" })).expectExact(LoadView)
      assert.strictEqual(s.model.frame, "demo-1")
      arrive(s, root)
      // Already open, or a script with no run: nothing to load.
      s.send(Message.SelectedScript({ scriptId: "demo" }))
      s.send(Message.SelectedScript({ scriptId: "never-run" }))
      assert.strictEqual(s.model.frame, "demo-1")
    }))

  it.effect("drops a view that arrives for a frame the person already left", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.send(Message.SteppedInto())
      s.resolve(LoadView, Message.LoadedView({ view: root }))
      assert.isNull(s.model.view)
      s.send(Message.Ticked())
      arrive(s.resolve(LoadLists, lists), child)
      assert.strictEqual((s.model.view as RunView | null)?.runId, "child-1")
    }))

  it.effect("reruns the root run's script with the same input, and reports a refusal", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.send(Message.RequestedRerun()).keepPending(StartRun)
      s.send(Message.RequestedRerun()).expectExact(StartRun)
      assert.deepStrictEqual(s.pending[0]!.command.args, { scriptId: "demo", revision: 2, input: "{\"target\":\"a\"}" })
      s.resolve(StartRun, Message.FailedStart({ message: "revision_busy: wait" }))
      assert.strictEqual(s.model.error, "revision_busy: wait")
      s.send(Message.RequestedRerun()).resolve(StartRun, Message.StartedRun({ runId: "demo-2" }))
      assert.strictEqual(s.model.frame, "demo-2")
      s.resolve(LoadLists, lists).resolve(LoadView, Message.FailedView({ runId: "demo-2", message: "run_not_found" }))
      assert.strictEqual(s.model.viewError, "run_not_found")
    }))

  it.effect("shows a skeleton while loading, then the empty state", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      s.expect(Locator.text("No runs yet")).toHaveCount(0)
      s.resolve(LoadLists, Message.LoadedLists({ scripts: [], runs: [] }))
      s.expect(Locator.text("No scripts saved")).toExist()
      s.expect(Locator.text("No runs yet")).toHaveCount(2)
    }))

  it.effect("leaves Enter and Space to the focused control", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.fireDocument("keydown", { key: "Enter" }).expectIgnored()
      s.fireDocument("keydown", { key: " " }).expectIgnored()
      s.expect(HtmlLocator.role("button", { name: "↑ Out" })).toBeDisabled()
    }))

  it.effect("says so when the debugger does not answer", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      s.resolve(LoadLists, Message.FailedLists({ message: "The debugger is not answering" }))
      s.expect(HtmlLocator.role("alert")).toHaveText("The debugger is not answering")
    }))

  it.effect("draws the source with the step's line current, and the keys move between frames", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.expect(Locator.text("  body: () => Build.child({})")).toExist()
      s.expect(HtmlLocator.role("button", { name: "↓ Into" })).toBeDisabled(false)
      s.expect(HtmlLocator.role("button", { name: "↑ Out" })).toBeDisabled()
      s.fireDocument("keydown", { key: "i" }).expectExact(LoadView)
      arrive(s, child)
      s.expect(Locator.text("1  failed  Flaky")).toExist()
      s.expect(HtmlLocator.role("button", { name: "↓ Into" })).toBeDisabled()
      s.fireDocument("keydown", { key: "Escape" }).expectExact(LoadView)
      arrive(s, root)
      s.expect(HtmlLocator.role("button", { name: "↑ Out" })).toBeDisabled()
    }))

  it.effect("disables the rerun button until a start succeeds or fails", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      const rerun = HtmlLocator.role("button", { name: "↻ Rerun" })
      arrive(s.resolve(LoadLists, lists), root)
      s.click(rerun).keepPending(StartRun)
        .expect(rerun).toBeDisabled()
        .fireDocument("keydown", { key: "r" }).expectExact(StartRun)
        .resolve(StartRun, Message.FailedStart({ message: "Busy" }))
        .expect(rerun).toBeDisabled(false)
        .fireDocument("keydown", { key: "r" }).expectExact(StartRun)
        .resolve(StartRun, Message.StartedRun({ runId: "demo-2" }))
        .resolve(LoadLists, lists)
      arrive(s, { ...root, runId: "demo-2", rootRunId: "demo-2", stack: [{ ...root.stack[0]!, runId: "demo-2" }] })
      s.expect(rerun).toBeDisabled(false).expectNone()
    }))

  it.effect("leaves Ctrl+R and Cmd+R to the browser", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.fireDocument("keydown", { key: "r", ctrl: true }).expectIgnored()
        .fireDocument("keydown", { key: "r", meta: true }).expectIgnored()
        .expectNone()
    }))

  it.effect("warns alongside a stale view until its next successful refresh", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      arrive(s.resolve(LoadLists, lists), { ...root, status: "running" })
      s.subscription("tick", Message.Ticked())
        .resolve(LoadLists, lists)
        .resolve(LoadView, Message.FailedView({ runId: root.runId, message: "Unavailable" }))
        .expect(HtmlLocator.role("alert")).toHaveText(/Refresh failed.*Unavailable/)
        .expect(Locator.text("  body: () => Build.child({})")).toExist()
        .subscription("tick", Message.Ticked())
        .resolve(LoadLists, lists)
        .expect(HtmlLocator.role("alert")).toExist()
        .resolve(LoadView, Message.LoadedView({ view: root }))
        .expect(HtmlLocator.role("alert")).toBeAbsent()
        .expectNone()
    }))

  it.effect("explains when a script has runs outside the current list", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      const missing = Message.LoadedLists({
        scripts: [...lists.scripts, { ...lists.scripts[0]!, id: "older", description: "Older script" }],
        runs: lists.runs
      })
      arrive(s.resolve(LoadLists, missing), root)
      s.expect(HtmlLocator.role("button", { name: /older/ })).toBeDisabled()
        .expect(Locator.text("No listed run")).toExist()
        .subscription("tick", Message.Ticked())
        .resolve(LoadLists, Message.LoadedLists({
          scripts: missing.scripts,
          runs: [...lists.runs, { ...lists.runs[0]!, scriptId: "older", runId: "older-1" }]
        }))
        .expect(Locator.text("No listed run")).toBeAbsent()
        .click(Locator.attr("title", "Older script"))
        .expectExact(LoadView.make({ runId: "older-1" }))
        .resolve(LoadView, Message.FailedView({ runId: "older-1", message: "Unavailable" }))
    }))

  it.effect("keeps the selected root while stepping into a child and moving to the next run", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      const runs = Array.from({ length: 7 }, (_, i) => ({ ...lists.runs[0]!, runId: "demo-" + (i + 1) }))
      arrive(s.resolve(LoadLists, Message.LoadedLists({ scripts: lists.scripts, runs })), root)
      for (const run of runs.slice(1, 6)) {
        s.fireDocument("keydown", { key: "]" }).expectExact(LoadView.make({ runId: run.runId }))
        arrive(s, { ...root, runId: run.runId, rootRunId: run.runId, stack: [{ ...root.stack[0]!, runId: run.runId }] })
      }
      s.fireDocument("keydown", { key: "i" }).keepPending(LoadView)
        .fireDocument("keydown", { key: "]" })
        .expectExact(LoadView.make({ runId: "demo-7" }))
        .resolve(LoadView, Message.FailedView({ runId: "demo-7", message: "Unavailable" }))
    }))

  it.effect("offers a button only for lines with calls and moves the current marker on selection", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      const compile = { ...child.steps[0]!, nodeId: "compile", handlerLine: 1 }
      const again = { ...compile, nodeId: "again", tag: "Another compile" }
      arrive(s.resolve(LoadLists, lists), { ...root, steps: [compile, again, ...root.steps] })
      const code = HtmlLocator.role("list", { name: "Source of demo revision 2" })
      const rows = s.all(Locator.inside(code, HtmlLocator.role("listitem")))
      assert.lengthOf(rows, 6)
      assert.include(rows[0]?.attrs?.class, "is-handler")
      const calls = Locator.inside(code, HtmlLocator.role("button"))
      const current = Locator.inside(code, Locator.attr("aria-current", "step"))
      const build = HtmlLocator.role("button", { name: "Line 5, demo/build, completed: body: () => Build.child({})" })
      s.expect(calls).toHaveCount(2)
        .expect(build).toExist()
        .expect(current).toHaveCount(1)
      assert.throws(() => s.click(Locator.text("export default Flow.make(\"demo\", {")), /nothing handles "click"/)
      assert.strictEqual(s.all(current)[0]?.attrs?.["aria-label"], "Line 2, demo/compile, completed: body: () => Compile.call({})")
      s.click(build)
        .expectExact(HtmlCommand.ScrollIntoView)
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(current).toHaveCount(1)
        .expect(Locator.inside(current, Locator.text("  body: () => Build.child({})"))).toExist()
        .expectNone()
    }))

  it.effect("marks a shared line as failed and selects its first failed step when clicked", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      const first = root.steps[0]!
      const failed = { ...first, nodeId: "second", tag: "Second call", status: "failed" }
      const later = { ...failed, nodeId: "third", tag: "Third call" }
      arrive(s.resolve(LoadLists, lists), { ...root, status: "failed", steps: [first, failed, later] })
      const lines = s.all(Locator.inside(Locator.attr("aria-label", "Source of demo revision 2"), Locator.attr("role", "listitem")))
      assert.include(lines[4]?.attrs?.class, "is-failed")
      const call = HtmlLocator.role("button", { name: "Line 5, Second call, failed: body: () => Build.child({})" })
      s.expect(call).toHaveCount(1)
      const [button] = s.all(call)
      assert.strictEqual(button?.tag, "button")
      assert.strictEqual(button?.attrs?.type, "button")
      assert.strictEqual(button?.attrs?.["aria-current"], "step")
      s.fireDocument("keydown", { key: "k" })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .click(Locator.text("  body: () => Build.child({})"))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.inside(Locator.attr("aria-current", "step"), Locator.text("Second call"))).toExist()
    }))
})
