/** A whole host in its own process, so a test can end it with SIGKILL. The model is scripted. */
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { openStudio } from "../../src/app.ts"
import { loadBrowser } from "../../src/assets.ts"
import { build, judge, makeSettings, scripted } from "./scripted.ts"

const [home = "", project = "", delay = "0"] = process.argv.slice(2)
const studio = await openStudio({
  home, settings: makeSettings(project), assets: await loadBrowser(join(import.meta.dir, "../../..")),
  connect: ({ route }) => scripted(route, async (prompt) => {
    // One line for every prompt that reached a model, in a file that outlives this process.
    appendFileSync(join(home, "prompts.log"), `${route.id}\n`)
    await Bun.sleep(Number(delay))
    return route.id === "builder" ? build(prompt) : judge(prompt)
  })
})
process.on("SIGTERM", () => void studio.close().then(() => process.exit(0)))
console.log(JSON.stringify({ url: studio.url, socket: studio.socket, tokens: studio.tokens }))
