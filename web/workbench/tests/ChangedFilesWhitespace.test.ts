import "./fixtures/dom"
import { useLiveQuery } from "@tanstack/react-db"
import { Effect, ManagedRuntime } from "effect"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, test } from "vitest"
import { appLayer, realServices } from "../src/boot"
import { ChangedFiles } from "../src/features/pulls/components/ChangedFiles"
import { PullsProvider, usePulls } from "../src/features/pulls/components/PullsContext"
import { Pulls } from "../src/features/pulls/pulls.vibe"
import type { ChangedFile } from "../src/features/pulls/schema"
import { nodeDevice } from "../src/test/chatApi"

const file = (filename: string, ...patch: string[]): ChangedFile =>
  ({ filename, status: "modified", additions: 1, deletions: 1, patch: patch.join("\n") })

const files = [
  file("indent.ts", "@@ -1,3 +1,3 @@", " if (a) {", "-b()", "+  b()", " }"),
  file("mixed.ts", "@@ -1,2 +1,2 @@", "-first()", "-old()", "+  first()", "+  new()"),
  file("edit.ts", "@@ -1 +1 @@", "-before", "+after"),
]

// The Files tab's own wiring, over the whole browser layer on an offline Node device: the view row holds the choice.
function Files() {
  const { queries, actions } = usePulls()
  const { data: view } = useLiveQuery(queries.view)
  return createElement(ChangedFiles, { files, hideWhitespace: view?.hideWhitespace === true, onHideWhitespace: actions.hideWhitespace })
}

describe("Hide whitespace on changed files", () => {
  test("a press leaves whitespace changes out and says so, a second shows them, and the choice outlives the page", async () => {
    const options = {
      origin: "http://offline.test",
      host: nodeDevice(),
      fetch: (() => Promise.reject(new TypeError("offline"))) as typeof fetch,
      reload: () => {},
    }
    const app = ManagedRuntime.make(appLayer(options, realServices(options)))
    try {
      const pulls = await app.runPromise(Effect.service(Pulls))
      pulls.queries.view.startSyncImmediate()
      const mount = async () => {
        const host = document.createElement("div")
        document.body.append(host)
        const root = createRoot(host)
        await act(async () => root.render(createElement(PullsProvider, { value: pulls }, createElement(Files))))
        const card = (name: string) => host.querySelector(`[data-filename="${name}"]`)!
        const changed = (name: string) =>
          [...card(name).querySelectorAll(".sui-diff-add, .sui-diff-del")].map((row) => row.querySelector(".sui-diff-text")!.textContent)
        const toggle = () => host.querySelector("button[aria-pressed]")!
        const press = () => act(async () => { toggle().dispatchEvent(new MouseEvent("click", { bubbles: true })) })
        return { root, card, changed, toggle, press }
      }
      const page = await mount()
      expect(page.toggle().getAttribute("aria-pressed")).toBe("false")
      expect(page.changed("indent.ts")).toEqual(["b()", "  b()"])
      expect(page.changed("mixed.ts")).toEqual(["first()", "old()", "  first()", "  new()"])

      await page.press()
      expect(page.toggle().getAttribute("aria-pressed")).toBe("true")
      expect(page.card("indent.ts").textContent).toBe("indent.tsWhitespace changes only")
      expect(page.changed("mixed.ts")).toEqual(["old()", "  new()"])
      expect(page.changed("edit.ts")).toEqual(["before", "after"])
      expect(page.card("edit.ts").textContent).not.toContain("Whitespace")

      await act(async () => page.root.unmount())
      const next = await mount()
      expect(next.toggle().getAttribute("aria-pressed")).toBe("true")
      await next.press()
      expect(next.changed("indent.ts")).toEqual(["b()", "  b()"])
      await act(async () => next.root.unmount())
    } finally {
      await app.dispose()
    }
  }, 60_000)

  test("a comparison with no files has nothing to toggle", async () => {
    const host = document.createElement("div")
    const root = createRoot(host)
    await act(async () => root.render(createElement(ChangedFiles, { files: [], hideWhitespace: false, onHideWhitespace: () => {} })))
    expect(host.querySelector("button")).toBeNull()
    await act(async () => root.unmount())
  })
})
