/** Loads the shipped text surface's own code from a checkout; nothing is copied into this experiment. */
import { readFileSync } from "node:fs"

const cut = (source: string, from: string, to: string): string => {
  const a = source.indexOf(from), b = source.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`Original source changed: cannot find ${JSON.stringify(from)}`)
  return source.slice(a, b)
}
const js = (ts: string) => new Bun.Transpiler({ loader: "ts" }).transformSync(ts)

/** web/apps/sh/src/ui/TerminalMount.ts's transcript function, unmodified. */
export const originalApplyChunk = (guiRoot: string): ((base: string, chunk: string) => string) => {
  const source = readFileSync(`${guiRoot}/web/apps/sh/src/ui/TerminalMount.ts`, "utf8")
  return new Function(`${js(cut(source, "const applyChunk =", "pre.addEventListener(").replace("const applyChunk", "globalThis.__applyChunk"))}; return globalThis.__applyChunk`)()
}
/** The whole unmodified makeFallbackSurface, as browser JavaScript that sets window.originalSurface. */
export const originalSurfaceScript = (guiRoot: string, sdkRoot: string): string => {
  const source = readFileSync(`${guiRoot}/web/apps/sh/src/ui/TerminalMount.ts`, "utf8")
  const keys = readFileSync(`${sdkRoot}/apps/sh/src/protocol/TerminalInput.ts`, "utf8")
  return js(cut(keys, "export const TerminalKey", "interface LineIo").replace("export ", "")
    + cut(source, "export const makeFallbackSurface", "let activeSurfaceFactory").replace("export const makeFallbackSurface: TerminalSurfaceFactory", "globalThis.originalSurface"))
}
