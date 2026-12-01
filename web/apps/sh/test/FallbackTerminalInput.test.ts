// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { TerminalKey } from "../src/protocol/TerminalInput.ts"
import { makeFallbackSurface } from "../src/ui/TerminalMount.ts"

describe("terminal fallback input", () => {
  it("forwards editing keys and plain text for the driver and ignores input in read-only mode", async () => {
    const host = document.createElement("div")
    const surface = await makeFallbackSurface(host, { readOnly: false })
    const pre = host.querySelector("pre")!
    const input: string[] = []
    surface.onInput((text) => input.push(text))
    const key = (name: string, options: KeyboardEventInit = {}) =>
      pre.dispatchEvent(new KeyboardEvent("keydown", { key: name, cancelable: true, ...options }))
    try {
      expect(key("ArrowLeft")).toBe(false)
      expect(key("Backspace")).toBe(false)
      expect(key("Home")).toBe(false)
      expect(key("Delete")).toBe(false)
      expect(key("c", { ctrlKey: true })).toBe(false)
      expect(key("🪴")).toBe(false)
      expect(key("v", { ctrlKey: true })).toBe(true)
      const clipboardData = new DataTransfer()
      clipboardData.setData("text/plain", "two\nlines")
      pre.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }))
      expect(input).toEqual([TerminalKey.left, TerminalKey.backspace, TerminalKey.home, TerminalKey.delete, TerminalKey.interrupt, "🪴", "two\nlines"])
      surface.setReadOnly(true)
      key("q")
      pre.dispatchEvent(new ClipboardEvent("paste", { clipboardData }))
      expect(input).toHaveLength(7)
    } finally {
      surface.dispose()
    }
  })

  it("redraws the edited line identically during replay and live output", async () => {
    const host = document.createElement("div")
    const surface = await makeFallbackSurface(host, { readOnly: true })
    const chunks = ["history\r\n$ h", "\r\x1b[2K$ hi", "\r\x1b[2K$ hello"]
    try {
      for (const chunk of chunks) surface.write(chunk)
      expect(host.textContent).toBe("history\n$ hello")
      surface.replace(chunks.join(""))
      expect(host.textContent).toBe("history\n$ hello")
    } finally {
      surface.dispose()
    }
  })
})
