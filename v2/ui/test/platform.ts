import type { Platform } from "../src/platform.ts"
/** A computer with no screen: a frame is the next turn of the event loop. */
export function testPlatform(): Platform & { said: string[] } {
  const kept = new Map<string, string>(), said: string[] = []
  return {
    kind: "test", said, now: Date.now, frame: (draw) => { const t = setTimeout(() => draw(Date.now()), 0); return () => clearTimeout(t) },
    speech: { unavailable: "no microphone in a test", listen: () => () => {}, speak: (s, done) => { said.push(s); done(); return () => {} } },
    sound: { capture: async () => () => {}, play() {}, hush: () => undefined },
    copy: async () => {}, open() {}, notify() {}, watch: () => () => {},
    keep: { get: (k) => kept.get(k), set: (k, v) => { v === undefined ? kept.delete(k) : kept.set(k, v) } }
  }
}
