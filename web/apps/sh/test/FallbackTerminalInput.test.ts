// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { TerminalKey } from "../src/protocol/TerminalInput.ts"
import { makeFallbackSurface } from "../src/ui/TerminalMount.ts"

describe("terminal fallback input", () => {
  it("hides control sequences and redraws lines split across writes", async () => {
    const host = document.createElement("div")
    const surface = await makeFallbackSurface(host, { readOnly: true })
    try {
      for (const chunk of ["\x1b[", "31mred", "\x1b]0;ti", "tle\x07", "\x1b]0;title\x1b", "\\"]) surface.write(chunk)
      expect(host.textContent).toBe("red")
      for (const chunk of ["\r", "\x1b[2K$ hi", "\r", "\n"]) surface.write(chunk)
      expect(host.textContent).toBe("$ hi\n")
      const replay = "line\r\n\x1b]0;title\x1b\\\x1b[31mold\x1b[0m\r\x1b[2Knew"
      for (let index = 0; index <= replay.length; index++) {
        surface.replace(replay.slice(0, index))
        surface.write(replay.slice(index))
        expect(host.textContent).toBe("line\nnew")
      }
      surface.write("\x1b[")
      surface.replace("31m")
      expect(host.textContent).toBe("31m")
    } finally {
      surface.dispose()
    }
  })

  it("sends Escape, Ctrl+[ and composed characters but leaves other Alt chords alone", async () => {
    const host = document.createElement("div")
    const surface = await makeFallbackSurface(host, { readOnly: false })
    const pre = host.querySelector("pre")!
    const input: string[] = []
    surface.onInput((text) => input.push(text))
    const key = (name: string, options: KeyboardEventInit = {}, altGraph = false) => {
      const event = new KeyboardEvent("keydown", { key: name, cancelable: true, ...options })
      Object.defineProperty(event, "getModifierState", { value: (state: string) => altGraph && state === "AltGraph" })
      return pre.dispatchEvent(event)
    }
    const original = Object.getOwnPropertyDescriptor(navigator, "platform")
    const platform = (value: string) => Object.defineProperty(navigator, "platform", { configurable: true, value })
    try {
      platform("Win32")
      expect(key("Escape")).toBe(false)
      expect(key("[", { ctrlKey: true })).toBe(false)
      expect(key("@", { ctrlKey: true, altKey: true }, true)).toBe(false)
      expect(key("f", { altKey: true })).toBe(true)
      platform("MacIntel")
      expect(key("@", { altKey: true })).toBe(false)
      expect(input).toEqual(["\x1b", "\x1b", "@", "@"])
    } finally {
      if (original) Object.defineProperty(navigator, "platform", original)
      else Reflect.deleteProperty(navigator, "platform")
      surface.dispose()
    }
  })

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
