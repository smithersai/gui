import { expect, test } from "vitest"
import { restoreConversationSnapshot, saveConversationSnapshot } from "./conversationState"
import {
  parseWorkbenchSearch,
  reduceWorkbenchLayout,
  serializeWorkbenchSearch,
  workbenchShortcutAction,
  type WorkbenchLayout,
} from "./layout"

type Cursor = WorkbenchLayout["frame"]
type Command = { readonly input: "[" | "]" | "0" | number; readonly totalFrames: number }

const focus = {
  pane: "workflow",
  size: "full",
  selectedId: "step/α + β",
  causeRef: "output?x=1&y=2#result",
  audience: "contributor",
  diffScope: "branch",
} as const

// Model replay as an ordered list of available frame numbers. Live and stale cursors
// display the newest frame. A seek picks the last frame at or before its target.
const model = (cursor: Cursor, { input, totalFrames }: Command): Cursor => {
  const frames = Array.from({ length: totalFrames }, (_, i) => i)
  if (input === "0" || frames.length === 0) return "live"
  if (typeof input === "number") return frames.filter((frame) => frame <= input).at(-1) ?? frames[0]!
  const shown = frames.find((frame) => frame === cursor) ?? frames.at(-1)!
  return input === "["
    ? frames.filter((frame) => frame < shown).at(-1) ?? frames[0]!
    : frames.find((frame) => frame > shown) ?? "live"
}

const apply = (layout: WorkbenchLayout, { input, totalFrames }: Command) => {
  if (typeof input === "number") return reduceWorkbenchLayout(layout, { type: "seek", frame: input, totalFrames })
  const action = workbenchShortcutAction({ key: input }, layout, totalFrames)
  return action === null ? layout : reduceWorkbenchLayout(layout, action)
}

test("two replay commands preserve focus and follow the available frames across a URL reload and a count change", () => {
  const inputs = ["[", "]", "0", -1.5, 0, 0.75, 1.9, 3, 5] as const
  const commands = [0, 1, 2, 3, 4].flatMap((totalFrames) => inputs.map((input) => ({ input, totalFrames })))
  let cases = 0
  for (const frame of ["live", 0, 1, 2, 3, 4, 5] as const) {
    for (const first of commands) {
      const expected = model(frame, first)
      const moved = apply(Object.freeze({ ...focus, frame }), first)
      const params = serializeWorkbenchSearch(moved, "maintainer")
      const restored = Object.freeze(parseWorkbenchSearch(params.toString(), "maintainer"))
      const context = JSON.stringify({ frame, first })
      expect(moved, context).toEqual({ ...focus, frame: expected })
      expect(params.get("frame"), context).toBe(expected === "live" ? null : String(expected))
      expect(restored, context).toEqual(moved)
      for (const second of commands) {
        expect(apply(restored, second), JSON.stringify({ frame, first, second })).toEqual({
          ...focus, frame: model(expected, second),
        })
        cases++
      }
    }
  }
  expect(cases).toBe(14_175)
})

test("a frame-only link to zero overrides saved focus without replacing the draft or the saved cursor", () => {
  const saved = { conversationKey: "repo#thread", layout: { ...focus, frame: 4 }, draft: "Unsent" }
  const store = saveConversationSnapshot(new Map(), saved)
  const options = { store, conversationKey: saved.conversationKey, maxRole: "maintainer" } as const
  const firstFrame = { pane: "plan", size: "inline", frame: 0, audience: "maintainer", diffScope: "turn" } as const
  const params = serializeWorkbenchSearch(firstFrame, "maintainer")
  expect(params.toString()).toBe("frame=0")
  for (const search of [params, params.toString(), { frame: 0 }]) {
    expect(restoreConversationSnapshot({ ...options, search })).toEqual({ ...saved, layout: firstFrame })
  }
  expect(restoreConversationSnapshot({ ...options, search: "?tab=chat" })).toEqual(saved)
})

test("repeated brackets step through the last safe frames while a held zero cannot abandon replay", () => {
  const total = Number.MAX_SAFE_INTEGER
  const stale = parseWorkbenchSearch(`?frame=${total}`)
  expect(stale.frame).toBe(total)
  const back = workbenchShortcutAction({ key: "[", repeat: true }, stale, total)
  expect(back).toEqual({ type: "stepBack", totalFrames: total })
  const prior = reduceWorkbenchLayout(stale, back!)
  expect(prior.frame).toBe(total - 2)
  expect(workbenchShortcutAction({ key: "0", repeat: true }, prior, total)).toBeNull()
  const forward = workbenchShortcutAction({ key: "]", repeat: true }, prior, total)
  expect(forward).toEqual({ type: "stepForward", totalFrames: total })
  const last = reduceWorkbenchLayout(prior, forward!)
  expect(last.frame).toBe(total - 1)
  expect(reduceWorkbenchLayout(last, forward!).frame).toBe("live")
  expect(parseWorkbenchSearch(`?frame=${total + 1}`).frame).toBe("live")
  expect(apply(last, { input: "[", totalFrames: total + 1 }).frame).toBe("live")
})
