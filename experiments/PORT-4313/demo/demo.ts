/** Plays the made-up agent session into the surface. ?frames=N preloads N frames; ?idle stops there. */
import { makeSession } from "../bench/session.ts"
import { makeReelSurfaceFactory } from "../src/surface.ts"

const params = new URLSearchParams(location.search)
const surface = makeReelSurfaceFactory(await WebAssembly.compileStreaming(fetch("/reel.wasm")))(document.getElementById("t")!, { readOnly: false })
const { cols, rows } = surface.reel.live
const { writes, planted } = makeSession(20000, cols, rows)
const preload = Number(params.get("frames") ?? 5000)
surface.replace("")
const shift = Date.now() - writes[Math.min(preload, writes.length - 1)]!.t
let i = 0
for (; i < preload && i < writes.length; i++) surface.reel.write(writes[i]!.data, writes[i]!.t + shift)
surface.write("")
if (!params.has("idle")) setInterval(() => { if (i < writes.length) surface.write(writes[i++]!.data) }, 80)
Object.assign(globalThis, { surface, planted: planted.map((p) => p.needle) })
console.log("Try searching for:", planted.map((p) => p.needle))
