/** The complete list of files that the browser surface may load. Nothing else is ever served. */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const PAPER = ["mark.svg", "Geist.woff2", "GeistMono.woff2"] as const
const PAGE = ["index.html", "style.css", "surface.mjs", "review.mjs", "diff.mjs"] as const
/** The optional GPUI page. `web/build-gpui.sh` writes these files together into `web/gpui-dist`. */
const GPUI = ["index.html", "style.css", "boot.mjs", "studio_browser.js", "studio_browser_bg.wasm"] as const
/** What that page is built from, relative to `studio`. */
const GPUI_SOURCE = ["Cargo.toml", "Cargo.lock", "crates", "web/gpui", "protocol/problems.json", "../site/paper/mark.svg"] as const

/** Looks at files only. Hidden ones, such as those of Finder and editors, are no source. */
function changedAfter(path: string, time: number): boolean {
  const found = lstatSync(path, { throwIfNoEntry: false })
  if (found === undefined) return false
  if (!found.isDirectory()) return found.mtimeMs > time
  return readdirSync(path).some((name) => !name.startsWith(".") && changedAfter(join(path, name), time))
}

/**
 * Every file of the GPUI page, or none. A build that is absent, incomplete or older than its source is left
 * out, and the usual page never depends on it. It says nothing, because the app shows the first error line of
 * a host that ends as the reason.
 */
function readGpui(studio: string): ReadonlyArray<readonly [string, Uint8Array]> {
  const folder = join(studio, "web", "gpui-dist")
  try {
    const { ino } = statSync(folder)
    // The build copies this file before it starts the compiler.
    const started = statSync(join(folder, "index.html")).mtimeMs
    // The app bundle carries no source, so its copy cannot be out of date.
    const checkout = existsSync(join(studio, "crates"))
    if (checkout && GPUI_SOURCE.some((path) => changedAfter(join(studio, path), started))) return []
    const files = GPUI.map((name) => [`/gpui/${name}`, readFileSync(join(folder, name))] as const)
    // A new build replaces the whole folder. The same folder at the end proves that no file is from another one.
    const whole = files.every(([, bytes]) => bytes.length > 0) && statSync(folder).ino === ino
    return whole ? files : []
  } catch {
    return []
  }
}

/** `studio` is the folder that holds `web/` and `host/`. The brand files live beside it in `site/`. */
export async function loadBrowser(studio: string): Promise<Map<string, Uint8Array>> {
  const assets = new Map<string, Uint8Array>()
  for (const name of PAGE) assets.set(`/${name}`, readFileSync(join(studio, "web", name)))
  // Both clients read the same sentences. The native app compiles this file in.
  assets.set("/problems.json", readFileSync(join(studio, "protocol", "problems.json")))
  for (const name of PAPER) assets.set(`/paper/${name}`, readFileSync(join(studio, "..", "site", "paper", name)))
  for (const [path, bytes] of readGpui(studio)) assets.set(path, bytes)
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
