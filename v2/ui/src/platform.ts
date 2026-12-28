/**
 * What the page needs from the computer. A surface gets these from outside and never calls the
 * browser itself, so the same surfaces run in a browser, in a test and inside another app.
 */
export type Stop = () => void
export type Heard = { text: string; final: boolean }
export interface Speech {
  /** Why speech cannot be recognized here, or undefined when it can. */
  readonly unavailable: string | undefined
  /** Listens until `Stop`. `ended` says why it ended by itself. */
  listen(heard: (h: Heard) => void, level: (from0to1: number) => void, ended: (why?: string) => void): Stop
  speak(text: string, done: () => void): Stop
}
export interface Sound {
  /** The microphone as PCM16 mono, 24,000 samples a second. */
  capture(frame: (pcm: Int16Array) => void, ended: (why?: string) => void): Promise<Stop>
  play(item: number, offset: number, pcm: Int16Array): void
  /** Set by `Voice`. Call it often while an item plays, and at the end of what came: how many of its samples were heard. */
  heard?: (item: number, samples: number) => void
  /** Silence at once. Returns the item and how many of its samples were really heard. */
  hush(): { item: number; samples: number } | undefined
}
export interface Platform {
  /** The page or the app that this runs in. */
  readonly kind: "browser" | "mac" | "ios" | "test"
  now(): number
  frame(draw: (now: number) => void): Stop
  speech: Speech
  sound: Sound
  copy(text: string): Promise<void>
  open(url: string): void
  notify(title: string, body: string, pressed: () => void): void
  /** Small things that must survive a restart: drafts, the edge of the side view, the token. */
  keep: { get(key: string): string | undefined; set(key: string, value: string | undefined): void }
  /** Tells whether the person can see the page. */
  watch(seen: (visible: boolean) => void): Stop
}
