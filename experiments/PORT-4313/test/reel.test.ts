import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { makeFlood, makeSession } from "../bench/session.ts"
import { Reel, Screen } from "../src/reel.ts"
import { encodeKey } from "../src/surface.ts"

const module = new WebAssembly.Module(readFileSync(new URL("../build/reel.wasm", import.meta.url)))
const screen = (cols: number, rows: number, s: string) => { const x = new Screen(module, cols, rows, false); x.feed(new TextEncoder().encode(s)); return x }
const play = (reel: Reel, writes: { data: string; t: number }[]) => { for (const w of writes) reel.write(w.data, w.t) }

describe("screen", () => {
  test("origin mode, margins and saved cursor follow the DEC manuals", () => {
    const s = screen(10, 6, "\x1b[2;4r\x1b[?6h\x1b[2;3HX\x1b[9;1HY\x1b[?6l\x1b[1;1HZ")
    expect(s.lines()).toEqual(["Z", "", "  X", "Y", "", ""])
    expect(screen(10, 3, "\x1b[2;5H\x1b7\n\n\n\x1b8Q").cursor).toEqual({ x: 5, y: 1 })
  })
  test("bytes that are not UTF-8 or not finished do not disturb what follows", () => {
    const s = new Screen(module, 20, 2, false)
    s.feed(Uint8Array.of(0x41, 0xe4, 0xb8, 0x42, 0xc0, 0x43, 0xf0, 0x9f, 0x98, 0x80, 0x44))
    expect(s.text(0)).toBe("A\ufffdB\ufffdC😀D")
  })
  test("resize keeps the cursor's line", () => {
    const reel = new Reel(module, 20, 6)
    reel.write("1\r\n2\r\n3\r\n4\r\n5")
    reel.resize(20, 3)
    expect(reel.live.lines()).toEqual(["3", "4", "5"])
    expect(reel.at(10).lines()).toEqual(["1", "2", "3", "4", "", ""])
  })
  test("a damaged keyframe is refused", () => {
    const s = screen(10, 3, "hello")
    const key = s.snapshot()
    new DataView(key.buffer).setInt32(0, 9999, true)
    expect(() => s.restore(key)).toThrow("Corrupt keyframe")
    expect(s.text(0)).toBe("hello")
  })
})

describe("history", () => {
  const { writes, planted } = makeSession(3000)
  const reel = new Reel(module, 120, 36, { keyEvery: 16 << 10 })
  play(reel, writes)

  test("text painted over in under a second is found, at the right moment, on the right screen", () => {
    expect(planted).toHaveLength(5)
    for (const { needle, t } of planted) {
      expect(reel.live.lines().join("\n")).not.toContain(needle)
      const { hits } = reel.search(needle)
      expect(hits).toHaveLength(1)
      expect(hits[0]!.time).toBe(t)
      expect(reel.at(hits[0]!.pos).text(hits[0]!.row)).toContain(needle)
    }
  })
  test("every hit shows its text on its row (all of them, not a sample)", () => {
    const { hits, more } = reel.search("e", 1e9)
    expect(more).toBe(false)
    expect(hits.length).toBeGreaterThan(3000)
    for (const h of hits) if (reel.at(h.pos).text(h.row) !== h.text) throw new Error(`${h.pos} ${h.row} ${h.text}`)
  })
  test("any position equals a from-scratch replay", () => {
    const all = new TextEncoder().encode(writes.map((w) => w.data).join(""))
    for (let i = 0; i < 60; i++) {
      const pos = (i * 7919 * 13) % all.length
      const fresh = new Screen(module, 120, 36, false)
      fresh.feed(all.subarray(0, pos))
      expect(reel.at(pos).snapshot()).toEqual(fresh.snapshot())
    }
  })
  test("negative control: text that was never shown is not found", () => {
    expect(reel.search("FAIL router/never.test.ts").hits).toEqual([])
    expect(reel.search("").hits).toEqual([])
  })
  test("progress overwritten inside a single write is still found", () => {
    const r = new Reel(module, 40, 4)
    r.write(Array.from({ length: 101 }, (_, i) => `\rstep ${i}%`).join(""))
    const { hits } = r.search("step 42%")
    expect(hits.length).toBeGreaterThan(0)
    expect(r.at(hits[0]!.pos).text(0)).toBe("step 42%")
  })
  test("nothing scrolled past is lost, whatever the write size", () => {
    const text = Array.from({ length: 5000 }, (_, i) => `line-${i}.`).join("\r\n")
    for (const size of [7, 1000, 1e9]) {
      const r = new Reel(module, 40, 10)
      for (let i = 0; i < text.length; i += size) r.write(text.slice(i, i + size))
      const seen = new Set(r.search("line-", 1e9).hits.map((h) => h.text))
      expect(Array.from({ length: 5000 }, (_, i) => `line-${i}.`).filter((l) => !seen.has(l))).toEqual([])
    }
  })
  test("reconnecting keeps earlier screens and never mixes the two attachments", () => {
    const r = new Reel(module, 40, 4)
    r.write("before the drop\x1b[31")
    const mark = r.end
    r.attach()
    r.write("mafter")
    expect(r.live.text(0)).toBe("mafter")
    expect(r.at(mark).text(0)).toBe("before the drop")
    expect(r.search("before the").hits).toHaveLength(1)
  })
  test("stepping back through plain output scrolls it line by line, across keyframes", () => {
    const r = new Reel(module, 20, 4, { keyEvery: 100 })
    for (let i = 0; i < 100; i++) r.write(`${i ? "\r\n" : ""}n${i}`)
    let pos = r.end
    for (let i = 0; i < 50; i++) pos = r.step(pos, -1)
    expect(r.at(pos).text(0)).toMatch(/^n4[5-8]$/)
    expect(r.step(r.start, -5)).toBe(r.start)
    expect(r.step(pos, 1e6)).toBe(r.end)
  })
  test("raw input cannot forge host records", () => {
    const r = new Reel(module, 40, 4)
    r.write(Uint8Array.of(0x41, 0xff, 2, 0x42))
    expect(r.live.text(0)).toStartWith("A")
  })
  test("memory stays under the cap and what remains is still exact", () => {
    const cap = 4 << 20
    const r = new Reel(module, 120, 36, { capBytes: cap, keyEvery: 64 << 10 })
    for (const w of makeFlood(12 << 20)) r.write(w)
    expect(r.bytes).toBeLessThanOrEqual(cap)
    expect(r.start).toBeGreaterThan(0)
    const { hits } = r.search("[0100")
    for (const h of hits) expect(r.at(h.pos).text(h.row)).toBe(h.text)
    expect(r.at(0).lines()).toEqual(r.at(r.start).lines())
  })
})

test("keys encode as terminals expect", () => {
  const key = (key: string, m = {}) => ({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...m })
  expect(encodeKey(key("ArrowUp"), 0)).toBe("\x1b[A")
  expect(encodeKey(key("ArrowUp"), 16)).toBe("\x1bOA")
  expect(encodeKey(key("ArrowLeft", { ctrlKey: true }), 16)).toBe("\x1b[1;5D")
  expect(encodeKey(key("c", { ctrlKey: true }), 0)).toBe("\x03")
  expect(encodeKey(key("v", { ctrlKey: true }), 0)).toBeUndefined()
  expect(encodeKey(key("Escape"), 0)).toBe("\x1b")
  expect(encodeKey(key("é"), 0)).toBeUndefined()
})
