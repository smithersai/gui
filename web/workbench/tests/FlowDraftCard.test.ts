// @vitest-environment happy-dom
import { Collection } from "@smthrs/effect-tanstack-db"
import { Effect, Exit, Scope } from "effect"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, test } from "vitest"
import { DraftCard } from "../src/features/flows-ui/components/DraftCard"
import { FlowsUiProvider } from "../src/features/flows-ui/components/FlowsUiContext"
import { NO_SUCH_DRAFT } from "../src/features/flows-ui/contract"
import { FlowsUi } from "../src/features/flows-ui/flowsUi.vibe"
import { AnswerRow, Code, Draft, FlowRow, Form } from "../src/features/flows-ui/schema"
import {
  Editor, RoundRun, SHOWN, Shown, answersQuery, codeQuery, draftQuery, draftsQuery, editorQuery, flowsQuery, formQuery, roundQuery,
} from "../src/features/flows-ui/store.vibe"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const first: Draft = {
  id: "first", scope: "person", target: "flow", repoId: null, flowId: null, name: "greet", request: "Say hello",
  status: "drafting", round: 0, summary: null, files: [], questions: [], checks: [], failure: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
}

test.each(["empty", "unrelated", "selected"])("the draft card follows selection through sync and edits (initial batch: %s)", async (batch) => {
  const scope = Effect.runSync(Scope.make())
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    // Hold the drafts' first sync while the tab already knows which draft to show.
    let ready!: () => void
    let publish!: (type: "insert" | "update" | "delete", value: Draft) => void
    const { view, shown } = await Effect.runPromise(Scope.provide(scope)(Effect.gen(function* () {
      const drafts = yield* Collection.make<Draft, Collection.Key>(Draft, {
        id: "drafts", getKey: (row) => row.id,
        sync: { sync({ begin, write, commit, markReady }) {
          ready = markReady
          publish = (type, value) => {
            begin()
            write({ type, value })
            commit()
          }
        } },
      })
      const shown = yield* Collection.local<Shown, string>({ id: "shown", schema: Shown, getKey: (row) => row.id,
        initialData: [{ id: SHOWN, draftId: first.id, refusal: null, busy: false }],
      })
      const editor = yield* Collection.local<Editor, string>({ id: "editor", schema: Editor, getKey: (row) => row.id })
      const answers = yield* Collection.local({ id: "answers", schema: AnswerRow, getKey: (row) => row.id })
      const round = yield* Collection.local<RoundRun, string>({ id: "round", schema: RoundRun, getKey: (row) => row.id })
      const flows = yield* Collection.local<FlowRow, Collection.Key>({ id: "flows", schema: FlowRow, getKey: (row) => row.id })
      const form = yield* Collection.local({ id: "form", schema: Form, getKey: (row) => row.id })
      const code = yield* Collection.local({ id: "code", schema: Code, getKey: (row) => row.id })
      const unexpected = () => { throw new Error("No interaction expected") }
      return { shown, view: FlowsUi.of({ queries: {
        draft: (yield* draftQuery(shown, drafts)).tanstack, drafts: (yield* draftsQuery(drafts)).tanstack,
        answers: (yield* answersQuery(answers, "tab")).tanstack, round: (yield* roundQuery(round)).tanstack,
        editor: (yield* editorQuery(editor)).tanstack, flows: (yield* flowsQuery(flows)).tanstack,
        form: (yield* formQuery(form, "form")).tanstack, code: (yield* codeQuery(code, "code")).tanstack,
      }, actions: {
        openNew: unexpected, openDraft: unexpected, openCode: unexpected, setName: unexpected, setRequest: unexpected,
        startDraft: unexpected, setAnswer: unexpected, answer: unexpected, draftAgain: unexpected, deleteDraft: unexpected,
        save: unexpected, editCode: unexpected, saveCode: unexpected, run: unexpected, edit: unexpected, remove: unexpected,
      } }) }
    })))
    await act(async () => root.render(createElement(FlowsUiProvider, { value: view }, createElement(DraftCard))))
    const skeleton = () => container.querySelector('[data-slot="skeleton"]')
    const save = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")
    const second = { ...first, id: "second", request: "Say goodbye" }
    expect(skeleton()).not.toBeNull()
    expect(container.textContent).not.toContain(NO_SUCH_DRAFT)
    expect(container.querySelector("button")).toBeNull()
    if (batch !== "empty") {
      await act(async () => publish("insert", second))
      expect(skeleton()).not.toBeNull()
      expect(container.textContent).not.toContain(NO_SUCH_DRAFT)
      expect(container.textContent).not.toContain(second.request)
      expect(container.querySelector("button")).toBeNull()
    }
    if (batch === "selected") {
      // A row may be visible while the rest of the initial batch is still loading.
      await act(async () => publish("insert", first))
      expect(container.textContent).toContain(first.request)
      expect(skeleton()).toBeNull()
      await act(async () => ready())
    } else {
      // No row changed. Readiness alone must replace the skeleton with the empty state.
      await act(async () => ready())
      expect(container.textContent).toBe(NO_SUCH_DRAFT)
      expect(skeleton()).toBeNull()
      expect(container.querySelector("button")).toBeNull()
      await act(async () => publish("insert", first))
    }
    expect(container.textContent).toContain(first.request)
    expect(container.textContent).not.toContain(second.request)
    expect(save()?.disabled).toBe(true)
    await act(async () => publish("update", { ...first, status: "ready", checks: [{ check: "parses", ok: true }] }))
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Ready")
    expect(save()?.disabled).toBe(false)
    if (batch === "empty") {
      await act(async () => publish("insert", second))
      expect(container.textContent).toContain(first.request)
      expect(container.textContent).not.toContain(second.request)
      expect(save()?.disabled).toBe(false)
    }

    // A tab can be busy even when its draft has passed all checks.
    const setBusy = (busy: boolean) => Effect.runPromise(shown.update(SHOWN, (row) => { row.busy = busy }))
    await act(async () => { await setBusy(true) })
    expect(save()?.disabled).toBe(true)
    await act(async () => { await setBusy(false) })
    expect(save()?.disabled).toBe(false)

    await act(async () => { await Effect.runPromise(shown.update(SHOWN, (row) => { row.draftId = second.id })) })
    expect(container.textContent).toContain(second.request)
    expect(container.textContent).not.toContain(first.request)
    expect(save()?.disabled).toBe(true)
    await act(async () => publish("update", { ...first, request: "Late edit" }))
    expect(container.textContent).toContain(second.request)
    expect(container.textContent).not.toContain("Late edit")
    await act(async () => publish("delete", second))
    expect(container.textContent).toBe(NO_SUCH_DRAFT)
    expect(container.querySelector("button")).toBeNull()
  } finally {
    await act(async () => root.unmount())
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
})
