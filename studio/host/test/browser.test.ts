/** A real Chrome, the real page and a real host. Only the model is scripted. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { renameSync, writeFileSync } from "node:fs"
import { Chrome, type Tab } from "./support/chrome.ts"
import { branches, type Host, launch as start, makePlace } from "./support/hosts.ts"
import { fingerprint, git, Peer } from "./support/scripted.ts"

setDefaultTimeout(90_000)

const REQUEST = "append src/slug.ts export const limit = 40"
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function launch(...words: Parameters<typeof start>): Promise<Host> {
  const host = await start(...words)
  cleanups.push(host.kill)
  return host
}
async function open(delay: number) {
  const place = makePlace()
  cleanups.push(place.remove)
  const [host, chrome] = await Promise.all([launch(place.home, place.project, delay), Chrome.open()])
  cleanups.push(chrome.close)
  return { ...place, host, chrome }
}
async function pair(tab: Tab, code: string): Promise<void> {
  await tab.click("Connect host")
  await tab.type("dialog[open] input", code)
  await tab.click("Connect")
  await tab.until("the page is online", `[...document.querySelectorAll(".online")].some((item) => item.checkVisibility())`)
}
/** Set STUDIO_PICTURES to a folder to see what the tests saw. */
const picture = async (tab: Tab, name: string): Promise<void> => {
  const folder = process.env.STUDIO_PICTURES
  if (folder !== undefined) await tab.picture(`${folder}/${name}.png`)
}
async function request(tab: Tab, text = REQUEST): Promise<void> {
  await tab.type("#request", text)
  await tab.pick("Repository", "Orchard")
  await tab.pick("Model for this request", "builder")
  await tab.click("Start")
}

test("a person takes a task from the browser to a branch", async () => {
  const { base, chrome, host, project } = await open(0)
  const tab = await chrome.visit(host.url)
  await pair(tab, host.tokens.web)
  await picture(tab, "start")
  await request(tab)
  await tab.shows("+export const limit = 40")
  // The person edits the same file by hand while the change waits. The branch gets what was reviewed, and the
  // file keeps what they wrote.
  writeFileSync(`${project}/src/slug.ts`, "export const slug = 2\n")
  const before = fingerprint(project)
  await picture(tab, "review")
  // The summary shows a name as code, and its backticks are gone.
  const summary = `(() => { const name = document.querySelector("article p code"); return [name?.textContent, name?.closest("p")?.textContent] })()`
  expect(await tab.read<unknown>(summary)).toEqual(["src/slug.ts", "I added the lines that you asked for to src/slug.ts."])
  await tab.click("Create branch…")
  await tab.click("Review decision…")
  await tab.shows("Nothing is pushed.")
  await picture(tab, "decision")
  // The button is on screen without scrolling, and the identifiers are one click away.
  const onScreen = `(() => { const button = [...document.querySelectorAll("dialog[open] button")].find((item) => item.innerText.trim() === "Create local branch"); const { bottom } = button.getBoundingClientRect(); return bottom <= innerHeight })()`
  expect(await tab.read<boolean>(onScreen)).toBe(true)
  expect(await tab.text()).not.toContain("Subject SHA-256")
  await tab.read(`document.querySelector("dialog[open] summary").click()`)
  await tab.shows("Subject SHA-256")
  expect(await tab.read<boolean>(onScreen)).toBe(true)
  // A script on the page cannot decide for the person, even after the time to read has passed.
  await Bun.sleep(500)
  await tab.read(`[...document.querySelectorAll("dialog[open] button")].find((item) => item.innerText.trim() === "Create local branch").click()`)
  await Bun.sleep(300)
  expect(branches(project)).toEqual(["main"])
  await tab.click("Create local branch")
  await tab.shows("Local branch created")
  await picture(tab, "branch")

  const branch = branches(project).find((name) => name !== "main") ?? ""
  expect(branch).toMatch(/^smithers\/[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{8}-r1$/)
  expect(git(project, "rev-parse", `${branch}^`)).toBe(base)
  expect(git(project, "show", `${branch}:src/slug.ts`)).toEndWith("export const limit = 40")
  expect(fingerprint(project)).toEqual(before)
  expect(tab.problems).toEqual([])
  // The pairing code stays out of everything that outlives the tab or leaves the browser.
  expect(await tab.read("JSON.stringify(localStorage) + location.href + document.cookie")).not.toContain(host.tokens.web)
})

test("a commit of the person ends no work, and the page says what a second approval does", async () => {
  const { base, chrome, host, project, prompts } = await open(1_000)
  const tab = await chrome.visit(host.url)
  await pair(tab, host.tokens.web)
  await request(tab)
  while (prompts().length === 0) await Bun.sleep(10)
  git(project, "commit", "-q", "-m", "Mine")
  await tab.shows("+export const limit = 40")
  await tab.shows(`This change still starts from commit ${base.slice(0, 12)}.`)
  const before = fingerprint(project)
  const confirm = async (): Promise<void> => {
    await tab.click("Create branch…")
    await tab.click("Review decision…")
    await tab.click("Create local branch")
  }
  await confirm()
  await tab.shows("Your repository moved on, so no branch was created yet. Create it again to use the original commit, or start new work from the current one.")
  await picture(tab, "moved")
  expect(branches(project)).toEqual(["main"])
  await confirm()
  await tab.shows("Local branch created")
  const branch = branches(project).find((name) => name !== "main") ?? ""
  expect(git(project, "rev-parse", `${branch}^`)).toBe(base)
  expect(fingerprint(project)).toEqual(before)
  expect(prompts()).toEqual(["builder", "second"])
  expect(tab.problems).toEqual([])
})

test("a short task fills the window, and a long request folds", async () => {
  const { chrome, host } = await open(60_000)
  const tab = await chrome.visit(host.url)
  await pair(tab, host.tokens.web)
  await request(tab)
  await tab.shows("Edit request")
  // No banner shows here. The rail and the request row still end where the window ends.
  const ends = await tab.read<Array<number>>(`[".rail", ".composer"].map((name) => Math.round(innerHeight - document.querySelector(name).getBoundingClientRect().bottom))`)
  await picture(tab, "short-task")
  expect(ends).toEqual([0, 0])

  // A long request is folded to six lines, so that the rest of the page stays in view.
  await tab.click("New work")
  await request(tab, `${REQUEST}\n${"because of this ".repeat(60)}`)
  await tab.shows("Show the whole request")
  const lines = `Math.round(document.querySelector("h1.scope").getBoundingClientRect().height / (16 * 1.55))`
  expect(await tab.read<number>(lines)).toBe(6)
  await tab.click("Show the whole request")
  expect(await tab.read<number>(lines)).toBeGreaterThan(6)
  await tab.click("Show less")
  expect(await tab.read<number>(lines)).toBe(6)

  // Two tasks with one title are told apart by the start of their ids, as their branches are.
  await tab.click("New work")
  await request(tab)
  const rows = `[...document.querySelectorAll(".task-link")].map((row) => row.innerText)`
  await tab.until("three tasks are listed", `${rows}.length === 3`)
  const twins = (await tab.read<string[]>(rows)).filter((row) => row.startsWith(`${REQUEST}\n`))
  expect(twins.map((row) => /\n[0-9a-f]{8} · \w/.test(row))).toEqual([true, true])
  expect(tab.problems).toEqual([])
})

test("the native app starts, the browser continues and a reload keeps the draft and the pairing", async () => {
  const { base, chrome, host } = await open(1_000)
  const native = await Peer.native(host.socket, host.tokens.native)
  await native.until(() => native.row("route", "builder")?.ready === true && native.row("repo", "orchard")?.ready === true)
  const id = await native.start(REQUEST, base)
  native.close()

  const tab = await chrome.visit(host.url)
  await tab.type("#request", "typed before pairing")
  await pair(tab, host.tokens.web)
  await tab.click(REQUEST)
  await tab.shows("+export const limit = 40")
  await tab.click("New work")
  await tab.type("#request", "the next idea")
  // The page saves a quarter of a second after the last key.
  await Bun.sleep(400)
  await tab.call("Page.reload")
  await tab.until("the draft is back", `document.querySelector("#request")?.value === "the next idea"`)
  await tab.shows(REQUEST)
  await picture(tab, "reload")
  expect(id).not.toBe("")
  expect(tab.problems).toEqual([])
  // Another tab is another place, so it asks for the code.
  const other = await chrome.visit(host.url)
  await other.shows("Connect host")
  expect(await other.text()).not.toContain(REQUEST)
})

test("a choice stays when only its status changes", async () => {
  const place = makePlace()
  cleanups.push(place.remove)
  const { base, home, project } = place
  // This host cannot read the repository, so the page knows no commit when the person chooses.
  renameSync(`${project}/.git`, `${project}/away`)
  const [host, chrome] = await Promise.all([launch(home, project, 0), Chrome.open()])
  cleanups.push(chrome.close)
  const tab = await chrome.visit(host.url)
  await pair(tab, host.tokens.web)
  await tab.type("#request", REQUEST)
  await tab.pick("Repository", "Orchard")
  await tab.pick("Model for this request", "builder")
  expect(await tab.text()).not.toContain("Detached")
  // The next host reads the repository and checks the account again.
  await host.kill()
  await tab.until("the page says that it is offline", `![...document.querySelectorAll(".online")].some((item) => item.checkVisibility())`)
  renameSync(`${project}/away`, `${project}/.git`)
  await launch(home, project, 0)
  await tab.until("the page may start", `[...document.querySelectorAll("button")].some((item) => item.innerText.trim() === "Start" && !item.disabled)`, 40_000)
  await tab.click("Start")
  await tab.shows("+export const limit = 40")
  // Another commit is another choice.
  await tab.click("New work")
  await tab.type("#request", REQUEST)
  await tab.pick("Repository", "Orchard")
  git(project, "commit", "-q", "--allow-empty", "-m", "Someone else's work")
  const warning = "The repository changed. Choose the destination again."
  await tab.shows(warning)
  expect(git(project, "rev-parse", "HEAD")).not.toBe(base)
  // Another answer is no answer to this question.
  await tab.pick("Model for this request", "builder")
  await tab.shows(warning)
  await tab.pick("Repository", "Orchard")
  await tab.until("the warning is answered", `!document.body.innerText.includes(${JSON.stringify(warning)})`)
})

test("one repository and one model need no choice, until one of them changes under a request", async () => {
  const { chrome, host, project } = await open(0)
  const tab = await chrome.visit(host.url)
  await pair(tab, host.tokens.web)
  const chosen = (row: string) => tab.until(`${row} is chosen`, `[...document.querySelectorAll("select")].some((item) => item.checkVisibility() && item.selectedOptions[0].innerText.includes(${JSON.stringify(row)}))`)
  await chosen("Orchard / main")
  await chosen("builder-1")
  // Nobody wrote anything yet, so the empty request follows the repository.
  git(project, "commit", "-q", "--allow-empty", "-m", "Work before the request")
  const base = git(project, "rev-parse", "HEAD")
  await tab.until("the request follows the repository", `document.body.innerText.includes(${JSON.stringify(base)})`)
  await chosen("Orchard / main")
  await tab.type("#request", REQUEST)
  await tab.click("Start")
  await tab.shows("+export const limit = 40")
  await tab.click("Create branch…")
  await tab.click("Review decision…")
  await tab.shows("Nothing is pushed.")
  await tab.read(`document.querySelector("dialog[open] summary").click()`)
  await tab.shows(base)
})

/** A recognizer that hears what the test says. The one in Chrome needs a microphone and a language pack. */
const RECOGNIZER = `
  navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] })
  globalThis.SpeechRecognition = class {
    static available = async () => "available"
    #local = false
    get processLocally() { return this.#local }
    set processLocally(value) { this.#local = value }
    start() {
      globalThis.hear = (transcript) => this.onresult({ results: [Object.assign([{ transcript }], { isFinal: true })] })
      setTimeout(() => this.onstart())
    }
    stop() { setTimeout(() => this.onend()) }
    abort() {}
  }`

test("dictated words only ever reach the draft", async () => {
  const { chrome, host, project, prompts } = await open(0)
  const tab = await chrome.visit("about:blank")
  await tab.call("Page.addScriptToEvaluateOnNewDocument", { source: RECOGNIZER })
  await tab.call("Page.navigate", { url: host.url })
  await pair(tab, host.tokens.web)
  await tab.click("Turn on microphone")
  await tab.click("Allow microphone")
  const field = `document.querySelector("#request").value`
  await tab.click("Dictate")
  await tab.shows("Listening locally")
  await tab.read(`hear(${JSON.stringify(REQUEST)})`)
  expect(await tab.read<string>(field)).toBe("")
  await tab.click("Finish dictation")
  await tab.until("the words are in the request", `${field} === ${JSON.stringify(REQUEST)}`)
  // Words start nothing. A person still presses Start.
  await Bun.sleep(300)
  expect(prompts()).toEqual([])
  await tab.click("Start")
  await tab.shows("+export const limit = 40")

  // A person who types while they speak places the words themselves. They count as something written, so
  // the page does not follow another commit in silence.
  await tab.click("New work")
  await tab.click("Dictate")
  await tab.shows("Listening locally")
  await tab.type("#request", "x")
  await tab.type("#request", "")
  await tab.read(`hear("add a limit")`)
  await tab.click("Finish dictation")
  await tab.shows("Transcript to review")
  expect(await tab.read<string>(field)).toBe("")
  git(project, "commit", "-q", "--allow-empty", "-m", "Someone else's work")
  await tab.shows("The repository changed. Choose the destination again.")
  await tab.shows("Select and copy the words you want to keep.")
  await tab.type("#request", "add a limit")
  await tab.shows("The repository changed. Choose the destination again.")
  await tab.pick("Repository", "Orchard")
  await tab.until("the page may start", `[...document.querySelectorAll("button")].some((item) => item.innerText.trim() === "Start" && !item.disabled)`)
  expect(tab.problems).toEqual([])
})

test("a crashed host is found again and the prompt is not repeated", async () => {
  const { chrome, home, host, project, prompts } = await open(60_000)
  const tab = await chrome.visit(host.url)
  await pair(tab, host.tokens.web)
  await request(tab)
  await tab.shows("Request accepted")
  while (prompts().length === 0) await Bun.sleep(10)
  await host.kill()
  await tab.until("the page says that it is offline", `![...document.querySelectorAll(".online")].some((item) => item.checkVisibility())`)
  expect(await tab.text()).toContain(REQUEST)
  await launch(home, project, 0)
  // The page keeps its pairing in memory and finds the next host by itself.
  await tab.until("the task says what happened and what to do", `
    document.querySelector("article")?.innerText.includes("Studio stopped while this step was running. Send the request again.")`, 40_000)
  await picture(tab, "failed")
  expect(prompts()).toEqual(["builder"])
  expect(branches(project)).toEqual(["main"])
})
