/**
 * The debugger: saved scripts and their runs on the left, the selected run's
 * source in the middle with the lines its steps were called from, and the
 * stack, steps and inspector on the right. It reads the engine's records
 * through the command API and never pauses or steps a run: "into" and "out"
 * move the view between a run and the child run it started.
 */
import { Command, Head, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "@effect/ui/html"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Schemas from "../catalog/Schemas.ts"
import { Api } from "./Api.ts"

type RunView = typeof Schemas.RunView.Type
type Step = typeof Schemas.Step.Type

const Model = Schema.Struct({
  loaded: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  scripts: Schema.Array(Schemas.ScriptSummary),
  runs: Schema.Array(Schemas.RunSummary),
  /** The run whose frame is shown: a root run, or a child stepped into. */
  frame: Schema.NullOr(Schema.String),
  /** The sidebar selection stays on the root while a child frame loads. */
  rootRunId: Schema.NullOr(Schema.String),
  view: Schema.NullOr(Schemas.RunView),
  viewError: Schema.NullOr(Schema.String),
  step: Schema.Number,
  /** The child run stepped out of, so its call site is selected when the caller loads. */
  cameFrom: Schema.NullOr(Schema.String),
  pane: Schema.Literals(["step", "run", "journal"]),
  /** Reads in flight, so a tick never replaces one that is slower than the tick. */
  listing: Schema.Boolean,
  viewing: Schema.Boolean,
  starting: Schema.Boolean,
  /** Whether `error` is a refused rerun, which a list refresh must not clear. */
  refused: Schema.Boolean
})
export type Model = typeof Model.Type

export const Message = UiSchema.TaggedEnum({
  Ticked: {},
  LoadedLists: { scripts: Schema.Array(Schemas.ScriptSummary), runs: Schema.Array(Schemas.RunSummary) },
  LoadedView: { view: Schemas.RunView },
  FailedLists: { message: Schema.String },
  FailedView: { runId: Schema.String, message: Schema.String },
  StartedRun: { runId: Schema.String },
  FailedStart: { message: Schema.String },
  SelectedRun: { runId: Schema.String },
  SelectedScript: { scriptId: Schema.String },
  SelectedStep: { index: Schema.Number },
  SelectedPane: { pane: Schema.Literals(["step", "run", "journal"]) },
  MovedStep: { by: Schema.Number },
  MovedRun: { by: Schema.Number },
  SteppedInto: {},
  SteppedOut: {},
  RequestedRerun: {},
  ScrolledToLine: {}
})
export type Message = typeof Message.Type

export class LoadLists extends Command.Service<LoadLists>()("debugger/LoadLists", {
  success: Message,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const api = yield* Api
      return () =>
        Effect.all({ scripts: api.scripts, runs: api.runs }).pipe(
          Effect.match({
            onSuccess: ({ runs, scripts }) => Message.LoadedLists({ scripts: scripts.scripts, runs: runs.runs }),
            onFailure: (error) => Message.FailedLists({ message: error.message })
          })
        )
    })
  )
}

export class LoadView extends Command.Service<LoadView>()("debugger/LoadView", {
  args: { runId: Schema.String },
  success: Message,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const api = yield* Api
      return ({ runId }) =>
        api.show(runId).pipe(
          Effect.match({
            onSuccess: (view) => Message.LoadedView({ view }),
            onFailure: (error) => Message.FailedView({ runId, message: error.message })
          })
        )
    })
  )
}

export class StartRun extends Command.Service<StartRun>()("debugger/StartRun", {
  args: { scriptId: Schema.String, revision: Schema.Number, input: Schema.String },
  success: Message
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const api = yield* Api
      return ({ input, revision, scriptId }) =>
        api.start(scriptId, revision, input).pipe(
          Effect.match({
            onSuccess: (started) => Message.StartedRun({ runId: started.runId }),
            onFailure: (error) => Message.FailedStart({ message: error.message })
          })
        )
    })
  )
}

export const CommandsLayer = Layer.mergeAll(LoadLists.layer, LoadView.layer, StartRun.layer)

const Line = Html.ref("Debugger.line", "div")

const live = (status: string): boolean => status === "running" || status === "pending" || status === "waiting" || status === "suspended"

const clock = (ms: number | null): string => ms === null ? "" : new Date(ms).toLocaleTimeString("en-GB", { hour12: false })

const took = (from: number | null, to: number | null): string => {
  if (from === null || to === null) return ""
  const ms = to - from
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

const pretty = (text: string | null): string => {
  if (text === null) return ""
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

const short = (runId: string): string => runId.length > 24 ? runId.slice(0, 10) : runId

const selectedStep = (model: Model): Step | undefined => model.view?.steps[model.step]

/** The line the source pane centers on: the selected step's call, else the flow's declaration. */
const focusLine = (view: RunView, step: number): number | null => view.steps[step]?.line ?? view.source.line

// Only a root frame carries the script input. A start is shared by the button and shortcut.
const canRerun = (model: Model, view: RunView): boolean =>
  !model.starting && view.stack.length > 0 && view.runId === view.rootRunId

const openFrame = (frame: string, rootRunId: string | null = frame, cameFrom: string | null = null) =>
  ({ frame, rootRunId, view: null, viewError: null, step: 0, cameFrom, viewing: true })

const Def = Html.component({ name: "SmithersDebugger", model: Model, message: Message })

const scroll = (view: RunView, step: number) => {
  const line = focusLine(view, step)
  return line === null ? [] : [HtmlCommand.scrollIntoView(Line.at(String(line)), () => Message.ScrolledToLine(), { block: "center" })]
}

export const App = Def.make({
  init: ($) =>
    $.set({
      loaded: false,
      error: null,
      scripts: [],
      runs: [],
      frame: null,
      rootRunId: null,
      view: null,
      viewError: null,
      step: 0,
      cameFrom: null,
      pane: "step",
      listing: true,
      viewing: false,
      starting: false,
      refused: false
    }).run(LoadLists.make()),

  update: {
    Ticked: ($) => {
      // A settled run's records no longer change; only a live frame is read again.
      const frame = $.model.frame
      const stale = frame !== null && !$.model.viewing &&
        ($.model.view === null || $.model.view.runId !== frame || live($.model.view.status) || $.model.viewError !== null)
      const commands = [
        ...($.model.listing ? [] : [LoadLists.make()]),
        ...(stale ? [LoadView.make({ runId: frame })] : [])
      ]
      return commands.length === 0 ? $.model : $.evolve({ listing: true, viewing: $.model.viewing || stale }).run(...commands)
    },

    LoadedLists: ($, { runs, scripts }) => {
      // A refused rerun stays on screen; only an answer clears "the debugger is not answering".
      const error = $.model.refused ? $.model.error : null
      const next = $.evolve({ loaded: true, error, scripts, runs, listing: false })
      const first = runs[0]
      // Open the newest run once, so the page is never an empty debugger beside a list of runs.
      return $.model.frame === null && first !== undefined
        ? $.evolve({ loaded: true, error, scripts, runs, listing: false, ...openFrame(first.runId) }).run(LoadView.make({ runId: first.runId }))
        : next
    },

    FailedLists: ($, { message }) => $.evolve({ loaded: true, error: message, refused: false, listing: false }),

    LoadedView: ($, { view }) => {
      // A view for a frame the person already left: drop it, and let the next tick read the current one.
      if (view.runId !== $.model.frame) return $.evolve({ viewing: false })
      const arrived = $.model.view?.runId !== view.runId
      const returned = $.model.cameFrom === null ? -1 : view.steps.findIndex((step) => step.childRunId === $.model.cameFrom)
      const running = view.steps.findIndex((step) => live(step.status))
      const failed = view.steps.findIndex((step) => step.status === "failed")
      const step = !arrived
        ? Math.min($.model.step, Math.max(view.steps.length - 1, 0))
        : returned !== -1
        ? returned
        : running !== -1
        ? running
        : failed !== -1
        ? failed
        : 0
      const next = $.evolve({ view, rootRunId: view.rootRunId, viewError: null, step, cameFrom: null, viewing: false })
      return arrived ? next.run(...scroll(view, step)) : next
    },

    FailedView: ($, { message, runId }) => runId === $.model.frame ? $.evolve({ viewError: message, viewing: false }) : $.model,

    StartedRun: ($, { runId }) =>
      $.evolve({ ...openFrame(runId), error: null, refused: false, starting: false, listing: true })
        .run(LoadLists.make(), LoadView.make({ runId })),

    FailedStart: ($, { message }) => $.evolve({ error: message, refused: true, starting: false }),

    SelectedRun: ($, { runId }) => {
      if (runId === $.model.frame) return $.model
      const inStack = $.model.view?.stack.some((frame) => frame.runId === runId)
      return $.evolve(openFrame(runId, inStack ? $.model.rootRunId : runId)).run(LoadView.make({ runId }))
    },

    SelectedScript: ($, { scriptId }) => {
      // A script opens on its newest run, which is where its source is shown.
      const newest = $.model.runs.find((run) => run.scriptId === scriptId)
      return newest === undefined || newest.runId === $.model.frame
        ? $.model
        : $.evolve(openFrame(newest.runId)).run(LoadView.make({ runId: newest.runId }))
    },

    SelectedStep: ($, { index }) => {
      const view = $.model.view
      if (view === null || view.steps[index] === undefined) return $.model
      return $.evolve({ step: index, pane: "step" }).run(...scroll(view, index))
    },

    SelectedPane: ($, { pane }) => $.evolve({ pane }),

    MovedStep: ($, { by }) => {
      const view = $.model.view
      if (view === null || view.steps.length === 0) return $.model
      const index = Math.min(Math.max($.model.step + by, 0), view.steps.length - 1)
      return index === $.model.step ? $.model : $.evolve({ step: index, pane: "step" }).run(...scroll(view, index))
    },

    MovedRun: ($, { by }) => {
      const roots = $.model.runs
      if (roots.length === 0) return $.model
      const current = roots.findIndex((run) => run.runId === $.model.rootRunId)
      const target = roots[Math.min(Math.max((current === -1 ? 0 : current) + by, 0), roots.length - 1)]
      return target === undefined || target.runId === $.model.frame
        ? $.model
        : $.evolve(openFrame(target.runId)).run(LoadView.make({ runId: target.runId }))
    },

    SteppedInto: ($) => {
      const child = selectedStep($.model)?.childRunId ?? null
      return child === null
        ? $.model
        : $.evolve(openFrame(child, $.model.rootRunId)).run(LoadView.make({ runId: child }))
    },

    SteppedOut: ($) => {
      const view = $.model.view
      const caller = view?.stack.at(-2)
      return view === null || caller === undefined
        ? $.model
        : $.evolve(openFrame(caller.runId, view.rootRunId, view.runId)).run(LoadView.make({ runId: caller.runId }))
    },

    RequestedRerun: ($) => {
      const view = $.model.view
      if (view === null || !canRerun($.model, view)) return $.model
      return $.evolve({ starting: true }).run(StartRun.make({
        scriptId: view.scriptId, revision: view.revision, input: view.input
      }))
    },

    ScrolledToLine: ($) => $.model
  },

  subscriptions: () => [
    Subscription.make("tick", Stream.tick("1 second").pipe(Stream.drop(1), Stream.map(() => Message.Ticked()))),
    HtmlSubscription.shortcuts([
      { key: "j", message: Message.MovedStep({ by: 1 }) },
      { key: "ArrowDown", message: Message.MovedStep({ by: 1 }) },
      { key: "k", message: Message.MovedStep({ by: -1 }) },
      { key: "ArrowUp", message: Message.MovedStep({ by: -1 }) },
      // Enter is left to the focused control: a document-wide Enter would take over every button.
      { key: "i", message: Message.SteppedInto() },
      { key: "l", message: Message.SteppedInto() },
      { key: "ArrowRight", message: Message.SteppedInto() },
      { key: "o", message: Message.SteppedOut() },
      { key: "Escape", message: Message.SteppedOut() },
      { key: "h", message: Message.SteppedOut() },
      { key: "ArrowLeft", message: Message.SteppedOut() },
      { key: "]", message: Message.MovedRun({ by: 1 }) },
      { key: "[", message: Message.MovedRun({ by: -1 }) },
      { key: "r", message: Message.RequestedRerun() }
    ])
  ],

  head: ({ model }) => [
    Head.title(model.view === null ? "Smithers debugger" : `${model.view.flow} · ${model.view.status} · Smithers debugger`)
  ],

  view: (h, model) => {
    const view = model.view
    const step = selectedStep(model)
    // The latest runs are a bounded page, while each script's count covers its history.
    const listed = new Set(model.runs.map((run) => run.scriptId))

    const dot = (status: string) => h.span.class("dot", `is-${status}`).attr("role", "img").attr("aria-label", status).attr("title", status)

    const sidebar = h.aside.class("side").attr("aria-label", "Scripts and runs").children(
      h.h2("Scripts"),
      model.scripts.length === 0
        ? h.p.class("empty").children(model.loaded ? "No scripts saved" : "")
        : h.ul.class("list").children(
          model.scripts.map((script) => {
            const available = listed.has(script.id)
            const missing = script.runs > 0 && !available
            return h.li.key(script.id).children(
              h.button
                .class("row", "script", view?.scriptId === script.id && "is-open")
                .attr("title", missing
                  ? "No run for this script appears in the current run list."
                  : script.description ?? script.id)
                .disabled(!available)
                .on("click", Message.SelectedScript({ scriptId: script.id }))
                .children(
                  h.span.class("name").children(script.id),
                  h.span.class("meta").children(`r${script.revision}`),
                  script.running > 0
                    ? h.span.class("badge", "is-running").attr("title", "running").children(String(script.running))
                    : h.span.class("meta").attr("title", "runs").children(String(script.runs)),
                  missing ? h.span.class("meta").children("No listed run") : null
                )
            )
          })
        ),
      h.h2("Runs"),
      model.runs.length === 0
        ? h.p.class("empty").children(model.loaded ? "No runs yet" : "")
        : h.ul.class("list").children(
          model.runs.map((run) =>
            h.li.key(run.runId).children(
              h.button
                .class("row", "run", run.runId === model.rootRunId && "is-selected")
                .attr("aria-current", run.runId === model.rootRunId ? "true" : undefined)
                .on("click", Message.SelectedRun({ runId: run.runId }))
                .children(
                  dot(run.status),
                  h.span.class("name").children(run.skill === null ? run.scriptId : `${run.skill} › ${run.scriptId}`),
                  h.span.class("meta").children(`r${run.revision}`),
                  h.span.class("meta", "time").children(clock(run.createdAtMs))
                )
            )
          )
        )
    )

    const source = (current: RunView) => {
      // A line can issue several calls. Highlight and select its first failure, or its first call.
      const byLine = new Map<number, number>()
      current.steps.forEach((entry, index) => {
        if (entry.line === null) return
        const previous = byLine.get(entry.line)
        if (previous === undefined || (entry.status === "failed" && current.steps[previous]?.status !== "failed")) {
          byLine.set(entry.line, index)
        }
      })
      const lines = current.source.text.replace(/\n$/, "").split("\n")
      return h.div.class("code").attr("role", "list").attr("aria-label", `Source of ${current.scriptId} revision ${current.revision}`).children(
        lines.map((text, index) => {
          const number = index + 1
          const stepIndex = byLine.get(number) ?? -1
          const called = current.steps[stepIndex]
          const selected = step?.line === number
          const inFlow = current.source.line !== null && current.source.endLine !== null && number >= current.source.line && number <= current.source.endLine
          const row = h.div
            .key(String(number))
            .ref(Line.at(String(number)))
            .attr("role", "listitem")
            .class(
              "line",
              inFlow && "in-flow",
              called !== undefined && `has-step is-${called.status}`,
              selected && "is-current",
              step?.handlerLine === number && "is-handler"
            )
          const cells = [
            h.span.class("gutter").attr("aria-hidden", "true").children(called === undefined ? "" : called.kind === "child" ? "▸" : "●"),
            h.span.class("number").children(String(number)),
            h.span.class("text").children(text === "" ? " " : text)
          ] as const
          if (called === undefined) return row.children(...cells)
          return row.children(
            h.button
              .attr("type", "button")
              .attr("aria-label", `Line ${number}, ${called.tag}, ${called.status}: ${text.trim()}`)
              .attr("aria-current", selected ? "step" : undefined)
              .on("click", Message.SelectedStep({ index: stepIndex }))
              .children(...cells)
          )
        })
      )
    }

    const stack = (current: RunView) =>
      h.ol.class("stack").attr("aria-label", "Call stack").children(
        [...current.stack].reverse().map((frame, index) =>
          h.li.key(frame.runId).children(
            h.button
              .class("row", "frame", index === 0 && "is-selected")
              .attr("aria-current", index === 0 ? "true" : undefined)
              .on("click", Message.SelectedRun({ runId: frame.runId }))
              .children(
                dot(frame.status),
                h.span.class("name").children(frame.flow),
                h.span.class("meta").children(frame.callLine === null ? `:${frame.line ?? ""}` : `called :${frame.callLine}`)
              )
          )
        )
      )

    const steps = (current: RunView) =>
      current.steps.length === 0
        ? h.p.class("empty").children(live(current.status) ? "Planning" : "No steps")
        : h.ol.class("steps").attr("aria-label", "Steps").children(
          current.steps.map((entry, index) =>
            h.li.key(entry.nodeId).children(
              h.button
                .class("row", "step", index === model.step && "is-selected")
                .attr("aria-current", index === model.step ? "step" : undefined)
                .on("click", Message.SelectedStep({ index }))
                .children(
                  dot(entry.status),
                  h.span.class("name").children(entry.tag),
                  entry.attempts.length > 1 ? h.span.class("badge").children(`×${entry.attempts.length}`) : null,
                  h.span.class("meta").children(entry.kind === "child" ? "flow ▸" : entry.line === null ? "" : `:${entry.line}`)
                )
            )
          )
        )

    const field = (label: string, value: string, tone?: string) =>
      value === "" ? null : h.div.class("field").children(h.div.class("label").children(label), h.pre.class("value", tone).children(value))

    const inspector = (current: RunView) => {
      const tab = (pane: Model["pane"], label: string) =>
        h.button
          .class("tab", model.pane === pane && "is-selected")
          .attr("aria-pressed", model.pane === pane ? "true" : "false")
          .on("click", Message.SelectedPane({ pane }))
          .children(label)
      const body = model.pane === "journal"
        ? h.ol.class("journal").children(
          current.events.map((event) =>
            h.li.key(String(event.seq)).class("event").children(
              h.span.class("meta", "time").children(clock(event.atMs)),
              h.span.class("kind").children(event.type),
              h.span.class("text").children(event.text)
            )
          )
        )
        : model.pane === "run" || step === undefined
        ? h.div.class("fields").children(
          field("Status", current.status, `is-${current.status}`),
          field("Failure", current.failure === null ? "" : `${current.failure.code}${current.failure.step === null ? "" : ` in ${current.failure.step}`}\n${current.failure.message}`, "is-failed"),
          field("Input", pretty(current.input)),
          field("Result", pretty(current.result)),
          field("Took", took(current.startedAtMs, current.finishedAtMs)),
          field("Run", current.runId)
        )
        : h.div.class("fields").children(
          field("Status", step.status, `is-${step.status}`),
          field("Output", pretty(step.output)),
          step.attempts.length === 0 ? null : h.div.class("field").children(
            h.div.class("label").children("Attempts"),
            h.ol.class("attempts").children(
              step.attempts.map((attempt) =>
                h.li.key(String(attempt.attempt)).class("attempt").children(
                  dot(attempt.state),
                  h.span.class("name").children(`${attempt.attempt}  ${attempt.state}${attempt.error === null ? "" : `  ${attempt.error}`}`),
                  h.span.class("meta").children(took(attempt.startedAtMs, attempt.finishedAtMs))
                )
              )
            )
          ),
          field("Took", took(step.scheduledAtMs, step.settledAtMs)),
          step.childRunId === null ? null : h.button.class("action").on("click", Message.SteppedInto()).children("Step into →")
        )
      return h.section.class("inspector").children(
        h.div.class("tabs").children(tab("step", "Step"), tab("run", "Run"), tab("journal", "Journal")),
        body
      )
    }

    const main = view === null
      ? h.main.class("center", "is-blank").children(
        model.viewError !== null
          ? h.p.class("empty", "is-failed").attr("role", "alert").children(model.viewError)
          : model.frame !== null || !model.loaded
          ? h.div.class("skeleton").attr("aria-busy", "true").children(h.div, h.div, h.div)
          : h.p.class("empty").children("No runs yet")
      )
      : h.main.class("center").children(
        h.header.class("bar").children(
          h.nav.class("crumbs").attr("aria-label", "Frames").children(
            view.stack.flatMap((frame, index) => [
              index === 0 ? null : h.span.class("sep").children("›"),
              h.button
                .class("crumb", index === view.stack.length - 1 && "is-selected")
                .on("click", Message.SelectedRun({ runId: frame.runId }))
                .children(frame.flow)
            ])
          ),
          h.span.class("pill", `is-${view.status}`).children(view.status),
          h.span.class("meta").children(`${view.scriptId} r${view.revision}`),
          h.span.class("meta").children(short(view.rootRunId)),
          h.span.class("grow"),
          h.button
            .class("action")
            .disabled(view.stack.length < 2)
            .attr("title", "Step out (o, ←, Esc)")
            .on("click", Message.SteppedOut())
            .children("↑ Out"),
          h.button
            .class("action")
            .disabled(step === undefined || step.childRunId === null)
            .attr("title", "Step into (i, →)")
            .on("click", Message.SteppedInto())
            .children("↓ Into"),
          h.button
            .class("action")
            .disabled(!canRerun(model, view))
            .attr("title", "Run again with the same input (r)")
            .on("click", Message.RequestedRerun())
            .children("↻ Rerun")
        ),
        model.viewError === null ? null : h.div.class("banner", "is-failed").attr("role", "alert")
          .children("Refresh failed. ", model.viewError),
        view.failure === null ? null : h.div.class("banner", "is-failed").attr("role", "alert").children(
          h.strong(view.failure.step ?? view.failure.code),
          h.span(view.failure.message)
        ),
        source(view)
      )

    return h.div.class("debugger").children(
      sidebar,
      main,
      h.aside.class("detail").attr("aria-label", "Stack and inspector").children(
        model.error === null ? null : h.div.class("banner", "is-failed").attr("role", "alert").children(model.error),
        view === null ? null : h.h2("Stack"),
        view === null ? null : stack(view),
        view === null ? null : h.h2("Steps"),
        view === null ? null : steps(view),
        view === null ? null : inspector(view),
        h.footer.class("keys").children("j k step · i → into · o ← out · [ ] run · r rerun")
      )
    )
  }
})
