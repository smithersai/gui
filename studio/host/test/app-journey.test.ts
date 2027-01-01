import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { openStudio, startProblem, type Studio, type StudioOptions } from "../src/app.ts"
import { CODEX_VERSION, CodexFailure } from "../src/codex.ts"
import { GitError } from "../src/git.ts"
import { CONFIRMATIONS, type Settings } from "../src/settings.ts"
import { StoreError } from "../src/store.ts"
import { WorkerError } from "../src/worker.ts"
import { writeProgram } from "./support/program.ts"
import {
  build, fingerprint, git, judge, makeProject, makeSettings, Peer, PRIVATE, type Scripted, scripted
} from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PAGE = new Map([["/index.html", "<!doctype html><title>Studio</title>"]])
const REQUEST = "append src/slug.ts export const limit = 40\nappend src/slug.test.ts export const tested = true"

async function desk(change: (settings: Settings) => Settings = (settings) => settings, more: Partial<StudioOptions> = {}) {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const models = new Map<string, Scripted>()
  const open = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: change(makeSettings(project)), assets: PAGE,
      connect: ({ route }) => {
        const known = models.get(route.id) ?? scripted(route, route.id === "builder" ? build : judge)
        models.set(route.id, known)
        return known
      },
      ...more
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  const model = (id: string): Scripted => {
    const found = models.get(id)
    if (found === undefined) throw new Error("no such model")
    return found
  }
  return { base, project, root, home, open, model }
}

const branches = (project: string): string[] =>
  git(project, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n")

test("a task moves from the native app to the browser and ends in a proven branch", async () => {
  const f = await desk()
  const before = fingerprint(f.project)
  const studio = await f.open()

  const app = await Peer.native(studio.socket, studio.tokens.native)
  expect(app.row("repo", "orchard")).toEqual({
    id: "orchard", name: "Orchard", base: f.base, branch: "main", excluded: 3, where: "This Mac", ready: true, reason: null
  })
  expect(app.row("route", "builder")).toMatchObject({ ready: true, reason: null, account: "Fixture" })
  const id = await app.start(REQUEST, f.base)

  // The app goes away while the work runs, and the browser shows the same task.
  app.close()
  const page = await Peer.web(studio.url, studio.tokens.web)
  await page.until(() => page.tasks().some(({ phase }) => phase === "review"))
  const reviewed = page.task(id)
  expect(reviewed).toMatchObject({
    text: REQUEST, blocked: null, workersUpdated: true, evidence: { label: "verified", passed: 1, reviews: 1, independent: 1 }
  })
  const diff = await page.blob(reviewed.candidate?.diff ?? "")
  expect(diff).toContain("+export const limit = 40")
  expect(diff).toContain("+++ b/src/slug.test.ts")
  expect(f.model("builder").prompts.join()).not.toContain(PRIVATE)
  expect(f.model("builder").prompts.join()).not.toContain("half finished")
  expect(branches(f.project)).toEqual(["main"])

  // A press that comes too soon is refused, and the same decision then works once.
  const back = await Peer.native(studio.socket, studio.tokens.native, "native-2")
  const { branch, candidate, revision } = back.task(id)
  await back.ask({
    t: "submit", tag: "task.propose", payload: { candidate: candidate?.digest ?? "", branch }, expect: { task: id, revision }
  })
  await back.until(() => back.task(id).decision !== null)
  const { decision } = back.task(id)
  const press = { t: "press", decision: decision?.id, subject: decision?.subject }
  expect(await back.ask(press)).toMatchObject({ t: "refused", code: "too_soon" })
  await Bun.sleep(450)
  const accepted = await back.ask({ ...press, req: "press-1" })
  expect(accepted.t).toBe("accepted")
  await back.until(() => back.task(id).applied !== null)
  // A lost reply is asked for again under the same name and changes nothing.
  back.replies.delete("press-1")
  expect(await back.ask({ ...press, req: "press-1" })).toEqual(accepted)
  await studio.idle()

  // Git and a real run of the code judge the result independently.
  const { applied } = back.task(id)
  expect(branches(f.project)).toEqual(["main", branch])
  expect(git(f.project, "rev-parse", branch)).toBe(applied?.commit ?? "")
  expect(git(f.project, "rev-parse", `${branch}^`)).toBe(f.base)
  expect(git(f.project, "diff", "--name-status", f.base, branch)).toBe("A\tsrc/slug.test.ts\nM\tsrc/slug.ts")
  const out = join(f.root, "checked-out")
  git(f.project, "clone", "--quiet", "--branch", branch, f.project, out)
  const made: { limit: number; slug: (text: string) => string } = await import(join(out, "src/slug.ts"))
  expect([made.limit, made.slug("ABC")]).toEqual([40, "abc"])
  expect(fingerprint(f.project)).toEqual(before)
  expect(f.model("builder").prompts).toHaveLength(1)
  expect(f.model("second").prompts).toHaveLength(1)

  // The record explains the run and holds nothing private.
  const log = readFileSync(join(f.home, "logs/host.jsonl"), "utf8")
  for (const event of ["host.started", "launch.started", "launch.ended", "command.task.start", "command.press"]) expect(log).toContain(event)
  for (const secret of ["limit = 40", f.project, studio.tokens.web, studio.tokens.native, "Fixture", PRIVATE]) expect(log).not.toContain(secret)

  // Each model request names what was asked and what was proven, inside the launch that made it.
  const lines = log.trimEnd().split("\n").map((line): Record<string, unknown> => JSON.parse(line))
  const requests = lines.filter(({ event }) => event === "model.request")
  const requested = (role: string, route: string): Record<string, unknown> => ({
    at: expect.any(Number), event: "model.request", task: id, run: expect.any(String), revision: 1, role,
    requestedRoute: route, selectedRoute: route, model: `${route}-1`, effort: "high",
    servedModel: `${route}-1`, servedEffort: "high", outcome: "answered", ms: expect.any(Number)
  })
  expect(requests).toEqual([requested("builder", "builder"), requested("reviewer", "second")])
  for (const { run } of requests) {
    expect(lines.filter((line) => line.run === run).map(({ event }) => event)).toEqual(["launch.started", "model.request", "launch.ended"])
  }
})

test("a changed requirement refuses the reply that the first one still earns", async () => {
  const f = await desk()
  const studio = await f.open()
  const model = f.model("builder")
  const first = Promise.withResolvers<void>()
  model.reply = async (prompt) => {
    if (model.prompts.length === 1) await first.promise
    return build(prompt)
  }
  const page = await Peer.web(studio.url, studio.tokens.web)
  const id = await page.start("append src/slug.ts export const scope = \"all\"", f.base)
  await page.until(() => model.prompts.length === 1)
  const revised = await page.ask({
    t: "submit", tag: "task.revise", payload: { text: "append src/slug.ts export const scope = \"tenant\"", route: "builder" },
    expect: { task: id, revision: 1 }
  })
  expect(revised.t).toBe("accepted")
  // The old worker answers only now, after its requirement was replaced.
  first.resolve()
  await page.until(() => page.task(id).phase === "review" && page.task(id).revision === 2)
  await studio.idle()
  const diff = await page.blob(page.task(id).candidate?.diff ?? "")
  expect(diff).toContain('"tenant"')
  expect(diff).not.toContain('"all"')
  // An action on the first revision is out of date.
  expect(await page.ask({
    t: "submit", tag: "task.revise", payload: { text: "anything", route: "builder" }, expect: { task: id, revision: 1 }
  })).toMatchObject({ t: "refused", code: "stale_subject" })
  expect(branches(f.project)).toEqual(["main"])
})

test("a person's own commit offers the new base and keeps every task", async () => {
  const f = await desk()
  const studio = await f.open()
  const page = await Peer.web(studio.url, studio.tokens.web)
  const id = await page.start(REQUEST, f.base)
  await page.until(() => page.task(id).phase === "review")

  git(f.project, "commit", "--quiet", "--message", "mine")
  const head = git(f.project, "rev-parse", "HEAD")
  await page.until(() => page.row("repo", "orchard")?.base === head)
  expect(page.row("repo", "orchard")).toMatchObject({ excluded: 2, ready: true })
  const refused = await page.ask({
    t: "submit", tag: "task.start", payload: { text: REQUEST, repo: "orchard", base: f.base, route: "builder", branch: "smithers/auto" }
  })
  expect(refused).toMatchObject({ t: "refused", code: "plan_mismatch" })
  const next = await page.start(REQUEST, head)
  await page.until(() => page.task(next).phase === "review")

  // The change on the old base stays. Its first approval creates nothing and says that the repository moved on.
  expect((await page.approve(id)).t).toBe("accepted")
  await page.until(() => page.task(id).problem === "base_unconfirmed")
  expect(page.task(id)).toMatchObject({ phase: "review", blocked: null, applied: null })
  expect((await page.approve(next)).t).toBe("accepted")
  await page.until(() => page.task(next).phase === "applied")
  expect(branches(f.project)).toEqual(["main", page.task(next).branch])

  await studio.close()
  const again = await f.open()
  // The same pairing code and address still work, so an open page can reconnect.
  expect([again.url, again.tokens]).toEqual([studio.url, studio.tokens])
  const later = await Peer.web(again.url, studio.tokens.web)
  expect(later.tasks().map((task) => task.id).sort()).toEqual([id, next].sort())
})

test("work that cannot start says why and calls no model", async () => {
  const f = await desk((settings) => ({
    ...settings,
    models: settings.models.map((model) => (model.route.id === "builder" ? { ...model, unconfirmed: ["extra-usage-off"] } : model))
  }))
  const studio = await f.open()
  const page = await Peer.web(studio.url, studio.tokens.web)
  expect(page.row("route", "builder")).toMatchObject({ ready: false, reason: 'Add to "confirmed" in settings.json what is true, then restart the host: extra-usage-off.' })
  expect(await page.ask({
    t: "submit", tag: "task.start", payload: { text: REQUEST, repo: "orchard", base: f.base, route: "builder", branch: "smithers/auto" }
  })).toMatchObject({ t: "refused", code: "plan_mismatch" })
  expect(() => f.model("builder")).toThrow("no such model")
})

test("a signed out account is shown and comes back after a check", async () => {
  const f = await desk()
  const studio = await f.open()
  const page = await Peer.web(studio.url, studio.tokens.web)
  f.model("builder").inspect = async () => {
    throw Object.assign(new Error("private words"), { code: "login_unverified" })
  }
  await studio.refresh()
  await page.until(() => page.row("route", "builder")?.ready === false)
  expect(page.row("route", "builder")?.reason).toBe("The client is signed out. Sign in, then check again.")
  f.model("builder").inspect = async () => {}
  await studio.refresh()
  await page.until(() => page.row("route", "builder")?.ready === true)
})

test("the page promises an alternate only when a run would ask it", async () => {
  const f = await desk((settings) => ({
    ...settings,
    models: settings.models.flatMap((model) => (model.route.id !== "builder" ? [model] : [
      { ...model, alternates: ["backup"] },
      { ...model, name: "Backup", route: { ...model.route, id: "backup", model: "backup-1" } }
    ]))
  }))
  const studio = await f.open()
  const page = await Peer.web(studio.url, studio.tokens.web)
  const builder = f.model("builder")
  const backup = f.model("backup")
  backup.reply = build
  const shows = (ready: boolean, name: string): Promise<void> => page.until(() =>
    page.row("route", "builder")?.ready === ready && page.row("route", "builder")?.name === name)
  // Null means that the alternate does the work. Otherwise the run ends with this code.
  const cases: Array<[error: Error, problem: string | null]> = [
    [new WorkerError("client_unavailable"), null], [new WorkerError("unsafe_program"), "unsafe_program"],
    [new WorkerError("timeout"), null], [new WorkerError("login_mismatch"), "login_mismatch"],
    [new CodexFailure("client_unavailable"), null], [new CodexFailure("effort_unsupported"), null],
    [new CodexFailure("client_unsafe"), "worker_failed"], [new CodexFailure("account_unavailable"), "worker_failed"],
    [new CodexFailure("model_superseded"), "worker_failed"], [new CodexFailure("timed_out"), "worker_failed"],
    // Only an error of a client counts, and not any error that carries the same word.
    [Object.assign(new Error("private words"), { code: "client_unavailable" }), "worker_failed"]
  ]
  for (const [error, problem] of cases) {
    const served = problem === null
    builder.inspect = async () => { throw error }
    await studio.refresh()
    await shows(served, served ? "builder (now Backup)" : "builder")
    expect(page.row("route", "builder")?.reason === null).toBe(served)

    // The same error reaches a run when the model fails after its last check. The run does what the page said.
    builder.inspect = async () => {}
    builder.answer = async () => { throw error }
    await studio.refresh()
    await shows(true, "builder")
    const before = backup.prompts.length
    const id = await page.start(REQUEST, f.base)
    await page.until(() => page.task(id).phase === "review" || page.task(id).problem !== null)
    await studio.idle()
    expect(page.task(id).problem).toBe(problem)
    expect(backup.prompts.length - before).toBe(served ? 1 : 0)
  }
  expect(builder.prompts).toEqual([])
})

// The real Codex adapter on a private stand-in for its client

const ASTRA = "gpt-6.3-astra"
const LUNA = "gpt-6-luna"
const listed = (slug: string, ...efforts: string[]) => ({ slug, supported_reasoning_levels: efforts.map((effort) => ({ effort })) })

/** What the stand-in does on its next calls. */
interface Plan {
  readonly login: string
  readonly models: ReadonlyArray<ReturnType<typeof listed>>
  /** Deletes the program once the catalog was read, which is after the last check before admission. */
  readonly vanishes: boolean
  /** The model that the service trace names, or null for the one that was asked. */
  readonly served: string | null
  readonly exit: number
}
const HEALTHY: Plan = {
  login: "Logged in using ChatGPT", models: [listed(ASTRA, "high", "xhigh"), listed(LUNA, "high")],
  vanishes: false, served: null, exit: 0
}

/** Lists each call beside itself, answers every prompt with one new file and never opens a connection. */
const CLIENT = `
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const here = import.meta.dir
const args = process.argv.slice(2)
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"))
const input = await Bun.stdin.text()
appendFileSync(join(here, "calls"), args[0] + "\\n")
if (args[0] === "--version") process.stdout.write("codex-cli ${CODEX_VERSION}\\n")
if (args[0] === "login") process.stderr.write(plan.login + "\\n")
if (args[0] === "debug") {
  const cache = join(process.env.CODEX_HOME, "models_cache.json")
  const file = { fetched_at: new Date().toISOString(), client_version: "${CODEX_VERSION}", models: plan.models }
  writeFileSync(cache + ".new", JSON.stringify(file))
  renameSync(cache + ".new", cache)
  process.stdout.write(JSON.stringify({ models: plan.models }))
  if (plan.vanishes) rmSync(join(here, "codex"))
}
if (args[0] === "exec") {
  const { replyTo } = await import(${JSON.stringify(join(import.meta.dir, "support/reply.ts"))})
  const model = args[args.indexOf("-m") + 1]
  const effort = JSON.parse(args[args.indexOf("-c") + 1].split("=")[1])
  const part = { path: "src/added.ts", kind: "create", content: "export const added = true\\n" }
  const answer = replyTo(input, [part], "I added one file.")
  writeFileSync(args[args.indexOf("-o") + 1], answer)
  process.stderr.write([
    "model: " + model, "reasoning effort: " + effort, "user", input,
    new Date().toISOString() + " TRACE codex_api::responses_websocket_timing: responses websocket timing model=" +
      JSON.stringify(plan.served ?? model),
    "codex", answer, ""
  ].join("\\n"))
  process.exitCode = plan.exit
}
`

/** A desk whose builder and its approved alternate are Codex routes that the product connects by itself. */
async function codexDesk() {
  const model = (root: string, id: string, family: string, slug: string, effort: string, more: object = {}) => ({
    id, name: id, role: "build", family, model: slug, effort, account: "Fixture",
    client: { kind: "codex-chatgpt", program: join(root, id, "codex"), profile: join(root, id, "profile") },
    confirmed: [...CONFIRMATIONS["codex-chatgpt"]], ...more
  })
  const f = await desk(({ repositories: [orchard] }) => {
    if (orchard === undefined) throw new Error("expected a repository")
    const root = join(dirname(orchard.path), "clients")
    return makeSettings(orchard.path, {
      models: [
        model(root, "builder", "astra", ASTRA, "xhigh", { alternates: ["backup"] }), model(root, "backup", "luna", LUNA, "high")
      ],
      reviewer: null
    })
  }, { connect: undefined })

  const at = (id: string, name: string): string => join(f.root, "clients", id, name)
  /** Puts a working client in place, changes what is asked for and forgets its earlier calls. */
  const install = (id: string, plan: Partial<Plan> = {}): void => {
    mkdirSync(at(id, "profile"), { recursive: true, mode: 0o700 })
    writeProgram(at(id, "codex"), CLIENT)
    writeFileSync(at(id, "plan.json"), JSON.stringify({ ...HEALTHY, ...plan }))
    writeFileSync(at(id, "calls"), "")
  }
  const steps = (id: string): string[] => readFileSync(at(id, "calls"), "utf8").split("\n").filter((step) => step !== "")
  /** Every line of the host log that belongs to this task. */
  const logged = (task: string): Array<Record<string, unknown>> => readFileSync(join(f.home, "logs/host.jsonl"), "utf8")
    .trimEnd().split("\n").map((line): Record<string, unknown> => JSON.parse(line)).filter((line) => line.task === task)
  install("builder")
  install("backup")
  return { ...f, program: (id: string): string => at(id, "codex"), install, steps, logged }
}

/** The exact line of one request to the builder. `more` holds its outcome and whatever differs. */
const requestLine = (task: string, more: Record<string, unknown>): Record<string, unknown> => ({
  at: expect.any(Number), event: "model.request", task, run: expect.any(String), revision: 1, role: "builder",
  requestedRoute: "builder", selectedRoute: "builder", model: ASTRA, effort: "xhigh", ms: expect.any(Number), ...more
})

test("a real Codex route hands over before its prompt exactly when the page promised it", async () => {
  const f = await codexDesk()
  const studio = await f.open()
  const page = await Peer.web(studio.url, studio.tokens.web)
  const named = (name: string): Promise<void> => page.until(() => page.row("route", "builder")?.name === name)
  const breaks: Array<[code: string, what: string, fail: () => void]> = [
    ["client_unavailable", "The model program could not be started.", () => rmSync(f.program("builder"))],
    ["effort_unsupported", "This model does not support the chosen effort setting.",
      () => f.install("builder", { models: [listed(ASTRA, "high"), listed(LUNA, "high")] })]
  ]
  for (const [code, what, fail] of breaks) {
    f.install("builder")
    await studio.refresh()
    await named("builder")
    expect(page.row("route", "builder")).toMatchObject({ ready: true, reason: null, model: ASTRA, effort: "xhigh" })

    fail()
    await studio.refresh()
    await named("builder (now backup)")
    expect(page.row("route", "builder")).toMatchObject({ ready: true, reason: null })

    f.install("backup")
    const id = await page.start(REQUEST, f.base)
    await page.until(() => page.task(id).phase === "review" || page.task(id).problem !== null)
    await studio.idle()
    expect(page.task(id)).toMatchObject({ phase: "review", problem: null })
    expect(page.task(id).note).toStartWith(
      `${ASTRA} was not available. ${what} The approved alternate ${LUNA} did this work.`)
    expect(f.steps("builder")).not.toContain("exec")
    expect(f.steps("backup")).toEqual(["--version", "login", "debug", "exec"])

    const lines = f.logged(id)
    expect(lines.filter(({ event }) => event === "model.request")).toEqual([
      requestLine(id, { outcome: "not_sent", code }),
      requestLine(id, {
        role: "alternate", selectedRoute: "backup", reason: code, model: LUNA, effort: "high",
        servedModel: LUNA, servedEffort: "high", outcome: "answered"
      })
    ])
    expect(lines.find(({ event, flow }) => event === "launch.ended" && flow === "attempt"))
      .toMatchObject({ outcome: "finished", code: "candidate" })
  }
  expect(branches(f.project)).toEqual(["main"])
})

test("a real Codex route that was admitted, sent or refused is never handed to its alternate", async () => {
  const f = await codexDesk()
  const studio = await f.open()
  const page = await Peer.web(studio.url, studio.tokens.web)
  expect(page.row("route", "builder")).toMatchObject({ ready: true, name: "builder" })
  type Ended = readonly [outcome: "ended" | "unknown", code: string]
  const cases: Array<[name: string, fail: () => void, request: readonly [string, string], launch: Ended, prompts: number]> = [
    // The code that hands over before admission closes the run after it.
    ["gone after admission", () => f.install("builder", { vanishes: true }),
      ["not_sent", "client_unavailable"], ["unknown", "client_unavailable"], 0],
    ["failed with the prompt", () => f.install("builder", { exit: 3 }), ["lost", "process_failed"], ["unknown", "worker_failed"], 1],
    ["served by another model", () => f.install("builder", { served: LUNA }),
      ["lost", "service_mismatch"], ["unknown", "worker_failed"], 1],
    ["open to other users", () => {
      f.install("builder")
      chmodSync(f.program("builder"), 0o720)
    }, ["not_sent", "client_unsafe"], ["ended", "worker_failed"], 0],
    ["signed in another way", () => f.install("builder", { login: "Logged in using an API key" }),
      ["not_sent", "account_unavailable"], ["ended", "worker_failed"], 0]
  ]
  f.install("backup")
  for (const [name, fail, [request, code], [outcome, problem], prompts] of cases) {
    // The page still shows the last good check, so the failure is first seen inside the run.
    fail()
    const id = await page.start(REQUEST, f.base)
    await page.until(() => page.task(id).problem !== null || page.task(id).candidate !== null)
    await studio.idle()
    expect(page.task(id), name).toMatchObject({ candidate: null, problem })
    const lines = f.logged(id)
    expect(lines.filter(({ event }) => event === "model.request"), name).toEqual([requestLine(id, { outcome: request, code })])
    expect(lines.filter(({ event }) => event === "launch.ended").map((line) => [line.outcome, line.code]), name)
      .toEqual([[outcome, problem]])
    expect(f.steps("builder").filter((step) => step === "exec"), name).toHaveLength(prompts)
  }
  // The alternate was healthy and approved the whole time, and nobody even started its client.
  expect(f.steps("backup")).toEqual([])
  expect(branches(f.project)).toEqual(["main"])
})

test("stop during a prompt ends in a stopped task that a new requirement continues", async () => {
  const f = await desk()
  const studio = await f.open()
  const model = f.model("builder")
  model.reply = (_prompt, signal) => new Promise((_, fail) => signal.addEventListener("abort", () => fail(new Error("cut off"))))
  const page = await Peer.web(studio.url, studio.tokens.web)
  const id = await page.start(REQUEST, f.base)
  await page.until(() => model.prompts.length === 1)
  await page.ask({ t: "submit", tag: "task.stop", payload: {}, expect: { task: id, revision: 1 } })
  await page.until(() => page.task(id).phase === "stopped")
  model.reply = build
  const revised = await page.ask({
    t: "submit", tag: "task.revise", payload: { text: REQUEST, route: "builder" }, expect: { task: id, revision: 1 }
  })
  expect(revised.t).toBe("accepted")
  await page.until(() => page.task(id).phase === "review")
  expect(branches(f.project)).toEqual(["main"])
})

test("an attached agent works through its own command and can never approve", async () => {
  const f = await desk()
  const studio = await f.open()
  const child = spawn(process.execPath, ["--no-install", join(import.meta.dir, "../src/main.ts"), "mcp", "helper", "--home", f.home], {
    stdio: ["pipe", "pipe", "inherit"], env: { PATH: "/usr/bin:/bin", HOME: f.root }
  })
  cleanups.push(() => child.kill())
  const answers: Array<Record<string, any>> = []
  let held = ""
  child.stdout.on("data", (chunk: Buffer) => {
    const lines = (held + chunk.toString()).split("\n")
    held = lines.pop() ?? ""
    for (const line of lines) answers.push(JSON.parse(line))
  })
  let next = 0
  const call = async (method: string, params: object): Promise<Record<string, any>> => {
    const id = ++next
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    for (let waited = 0; waited < 15_000; waited += 10) {
      const found = answers.find((answer) => answer.id === id)
      if (found !== undefined) return found.result ?? found.error
      await Bun.sleep(10)
    }
    throw new Error(`no answer to ${method}`)
  }
  const tool = async (name: string, args: object) => (await call("tools/call", { name, arguments: args })).structuredContent

  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } })
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
  const { tools } = await call("tools/list", {})
  const names = tools.map(({ name }: { name: string }) => name).sort()
  expect(names).toEqual(["task__propose", "task__start", "task__status", "task__stop", "task__wait"])

  const started = await tool("task__start", { key: "first-key-1", text: REQUEST })
  expect(started.outcome).toBe("accepted")
  expect(await tool("task__start", { key: "first-key-1", text: REQUEST })).toEqual(started)
  const [id = ""] = String(started.task).split("@")
  const page = await Peer.web(studio.url, studio.tokens.web)
  await page.until(() => page.task(id).phase === "review")
  const status = await tool("task__wait", { task: started.task })
  expect(status.tasks[0].phase).toBe("review")
  const proposed = await tool("task__propose", { key: "second-key-1", task: started.task, candidate: status.tasks[0].candidate })
  expect(proposed.outcome).toBe("accepted")
  await page.until(() => page.task(id).decision !== null)
  // The agent opened the question. Only a person can answer it.
  expect(page.task(id).decision?.by).toBe("agent-helper")
  expect(await call("tools/call", { name: "task__press", arguments: {} })).toMatchObject({ message: "Unknown tool" })
  await studio.idle()
  expect(branches(f.project)).toEqual(["main"])
  expect(f.model("builder").prompts).toHaveLength(1)
})

test("one folder has one host, and its files are private", async () => {
  const f = await desk()
  const studio = await f.open()
  await expect(openStudio({ home: f.home, settings: makeSettings(f.project), assets: PAGE })).rejects.toThrow("already running")
  await expect(Peer.web(studio.url, "x".repeat(32)).then((peer) => peer.closed)).resolves.toBe(true)
  // A token for one transport does not open the other.
  expect((await Peer.native(studio.socket, studio.tokens.web)).closed).toBe(true)
  for (const path of readdirSync(f.home, { recursive: true, encoding: "utf8" })) {
    if (path.includes("/checkouts/")) continue
    expect([path, statSync(join(f.home, path)).mode & 0o077]).toEqual([path, 0])
  }
  await studio.close()
  const shared = join(f.root, "shared")
  mkdirSync(shared)
  chmodSync(shared, 0o755)
  await expect(openStudio({ home: shared, settings: makeSettings(f.project), assets: PAGE })).rejects.toThrow("private directory")
  writeFileSync(join(f.home, "run/native.sock"), "not a socket")
  await expect(openStudio({ home: f.home, settings: makeSettings(f.project), assets: PAGE })).rejects.toThrow("already in use")
  // The refused start released the folder again.
  rmSync(join(f.home, "run/native.sock"))
  expect(await (await openStudio({ home: f.home, settings: makeSettings(f.project), assets: PAGE, connect: ({ route }) => scripted(route, build) })).close()).toBe(true)
})

test("a start that a person can repair says how", () => {
  const said = (error: unknown): string => String(startProblem(error))
  expect(said(new StoreError("sqlite_unsupported", "3.51.0"))).toBe(
    "AppError: This macOS has a database version that can lose data. Update to macOS 27 and start Studio again.")
  expect(said(new GitError("git_unavailable", "version"))).toStartWith("AppError: Studio needs Git 2.32 or later.")
  const full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" })
  expect(said(new StoreError("store_failed", undefined, { cause: full }))).toStartWith("AppError: This disk is full")
  // An unknown cause is passed on unchanged, so its details reach the debug output.
  const other = new StoreError("store_failed")
  expect(startProblem(other)).toBe(other)
})
