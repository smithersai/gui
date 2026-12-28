/**
 * Reads a page and puts what all pages share into it.
 *
 * A page must be one file that needs nothing from outside. Four copies of the same bridge would drift
 * apart, so each page has two marks, and the style and the bridge go in when a client asks for the page.
 */
import { join } from "node:path"

const UI = join(import.meta.dir, "ui"), read = (name: string): Promise<string> => Bun.file(join(UI, name)).text()
export async function page(name: string): Promise<string | undefined> {
  if (!/^[a-z]+$/.test(name) || !await Bun.file(join(UI, `${name}.html`)).exists()) return undefined
  const [html, css, js] = await Promise.all([read(`${name}.html`), read("kit.css"), read("kit.js")])
  return html.replace("/* kit.css */", () => css).replace("/* kit.js */", () => js)
}
