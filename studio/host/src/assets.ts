/** The complete list of files that the browser surface may load. Nothing else is ever served. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const PAPER = ["mark.svg", "Geist.woff2", "GeistMono.woff2"] as const
const PAGE = ["index.html", "style.css", "surface.mjs", "review.mjs", "diff.mjs"] as const

/** `studio` is the folder that holds `web/` and `host/`. The brand files live beside it in `site/`. */
export async function loadBrowser(studio: string): Promise<Map<string, Uint8Array>> {
  const assets = new Map<string, Uint8Array>()
  for (const name of PAGE) assets.set(`/${name}`, readFileSync(join(studio, "web", name)))
  // Both clients read the same sentences. The native app compiles this file in.
  assets.set("/problems.json", readFileSync(join(studio, "protocol", "problems.json")))
  for (const name of PAPER) assets.set(`/paper/${name}`, readFileSync(join(studio, "..", "site", "paper", name)))
  // The app bundle carries the finished client, because it holds no TypeScript.
  const finished = join(studio, "web", "main.mjs")
  if (existsSync(finished)) return assets.set("/main.mjs", readFileSync(finished))
  const built = await Bun.build({
    entrypoints: [join(studio, "web", "boot.ts")],
    target: "browser",
    // The surface is served as its own files, so a broken view cannot take the session with it.
    external: ["*.mjs"],
    minify: true
  })
  const [bundle] = built.outputs
  if (!built.success || bundle === undefined) throw new Error("The browser client could not be built")
  assets.set("/main.mjs", new Uint8Array(await bundle.arrayBuffer()))
  return assets
}
