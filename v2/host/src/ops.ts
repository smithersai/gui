/**
 * Every action, once.
 *
 * A button, a spoken word, the talking agent, a worker and an outside agent over MCP all call the same
 * operation with the same checks. `who` says which of them may.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join, relative, resolve } from "node:path"
import type { Asks } from "./asks.ts"
import { Repo } from "./git.ts"
import type { Meter } from "./meter.ts"
import type { Router } from "./router.ts"
import type { Job, Runs } from "./runs.ts"
import { check, type Fields, fields, type Schema, text } from "./schema.ts"
import { newId, type Store } from "./store.ts"
import type { Views } from "./views.ts"
import { type Actor, type Args, isOver, type Json, type Place, Refusal, type Use } from "./wire.ts"

export type Who = Actor["kind"]
export type Op = {
  name: string; title: string
  /** What a model reads. It says when to use the operation, not only what it does. */
  about: string
  who: readonly Who[]
  args: Fields
  /** A read can run twice, so its reply is not kept. */
  reads?: true
  /** The subapp that draws the result. */
  ui?: string
  run(args: any, actor: Actor, id: string, signal: AbortSignal): Promise<Json> | Json
}

/** The projects of a person are nearly always one or two levels under these. */
const HOMES = ["", "projects", "code", "src", "dev", "work", "repos", "git", "Developer", "Projects", "Documents/GitHub"]
/** Folders without the hidden ones. A folder that cannot be read counts as empty. */
function inside(folder: string): string[] { try { return readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => join(folder, e.name)) } catch { return [] } }
const entry = (path: string) => { try { const git = statSync(join(path, ".git"), { throwIfNoEntry: false }); return { path, name: basename(path), repo: git !== undefined, at: Math.round((git ?? statSync(path)).mtimeMs) } } catch { return undefined } }
function folders(where?: string): Json {
  if (where !== undefined) {
    const path = resolve(where.replace(/^~(?=\/|$)/, homedir()))
    if (!existsSync(path)) throw new Refusal("missing", `There is no folder ${path}.`)
    const all = inside(path).sort((a, b) => a.localeCompare(b))
    return { in: path, folders: all.slice(0, 1000).map(entry).filter((e) => e !== undefined), more: Math.max(all.length - 1000, 0) }
  }
  const all = new Map(HOMES.flatMap((h) => inside(join(homedir(), h))).map((p) => [p, p] as const))
  return { in: homedir(), folders: [...all.keys()].map(entry).filter((e) => e?.repo).sort((a, b) => b!.at - a!.at).slice(0, 12) as Json, more: 0 }
}

const NEVER = new AbortController().signal
const ALL: Who[] = ["person", "talk", "outside"], EVERY: Who[] = [...ALL, "step"]
const SPACE = text("The space. Leave it out for the current one.")
const STEP: Schema = {
  type: "object", required: ["id", "title"],
  properties: {
    id: text("A short name, such as api or tests.", { maxLength: 40 }), title: text("What a person reads. Under eight words.", { maxLength: 120 }),
    task: text("For an agent: everything it needs to know. It cannot see this conversation."), command: text("For a shell command instead of an agent."), question: text("For a decision by the person instead of an agent."),
    op: text("For an operation of a plugin instead of an agent."), args: { type: "object", properties: {}, additionalProperties: true, description: "The arguments of op." },
    role: text("look reads and answers. build writes code. think plans or solves hard problems. review checks the work of the steps it needs, with another provider.", { enum: ["look", "build", "think", "review"] }),
    needs: { type: "array", items: text("A step id."), description: "The steps that must succeed first. Their results are given to this step. Steps without needs run at the same time.", maxItems: 64 },
    check: text("A command that proves the agent's work, such as npm test. The agent fixes its work until this succeeds."), own: { type: "boolean", description: "True to work in a separate copy of the folder." }
  }, additionalProperties: false
}

export type Parts = { store: Store; runs: Runs; asks: Asks; views: Views; router: Router; meter: Meter; data: string; say: (space: string, item: string, words: string, via: "text" | "voice" | "mcp") => void; wake: (space: string) => void }

export class Ops {
  readonly all = new Map<string, Op>()
  constructor(readonly parts: Parts) { for (const op of core(parts, this)) this.all.set(op.name, op) }

  add(op: Op): void { this.all.set(op.name, op) }
  drop(prefix: string): void { for (const name of [...this.all.keys()]) if (name.startsWith(prefix)) this.all.delete(name) }
  for(who: Who): Op[] { return [...this.all.values()].filter((o) => o.who.includes(who)) }

  /** The one door. It checks who asks and what they send, then does it. */
  async perform(name: string, args: Args, actor: Actor, id = newId("o"), signal = NEVER): Promise<Json> {
    const op = this.all.get(name)
    if (!op) throw new Refusal("unknown", `There is no operation named ${name}.`)
    if (!op.who.includes(actor.kind)) throw new Refusal("denied", actor.kind === "person" ? `${op.title} is for agents.` : `Only a person can do this: ${op.title}.`)
    const here = "space" in op.args.properties && args.space === undefined ? { ...args, space: this.space(actor) } : args
    check(here, op.args)
    // An agent works in one space. It cannot reach into another one.
    if ((actor.kind === "talk" || actor.kind === "step") && typeof here.space === "string" && here.space !== actor.space) throw new Refusal("denied", "That is another space.")
    return await op.run(here, actor, id, signal) ?? null
  }
  space(actor: Actor): string {
    if ("space" in actor) return actor.space
    const latest = this.parts.store.all("space").sort((a, b) => b[1].at - a[1].at)[0]
    if (!latest) throw new Refusal("missing", "Open a folder first.")
    return latest[0]
  }
}

function core({ store, runs, asks, views, router, meter, data, say, wake }: Parts, ops: Ops): Op[] {
  const run = (id: string) => { const r = store.get("run", id); if (!r) throw new Refusal("missing", "That run does not exist."); return r }
  const mine = (actor: Actor, space: string) => { if ((actor.kind === "talk" || actor.kind === "step") && actor.space !== space) throw new Refusal("denied", "That is another space.") }
  const inside = (space: string, path: string): string => {
    const root = store.get("space", space)!.folder, full = isAbsolute(path) ? resolve(path) : resolve(root, path)
    if (relative(root, full).startsWith("..")) throw new Refusal("denied", "That file is outside the folder.")
    return full
  }
  const job = (s: any): Job => {
    const base = { id: s.id, title: s.title, ...(s.needs ? { needs: s.needs } : {}) }
    if (s.command) return { ...base, kind: "command", command: s.command }
    if (s.question) return { ...base, kind: "ask", body: s.question }
    if (s.op) return { ...base, kind: "op", op: s.op, args: s.args ?? {} }
    const role = s.role ?? "build"
    return { ...base, kind: "agent", role, brief: s.task ?? s.title, hands: role === "build" ? "write" : "read", ...(s.check ? { check: s.check } : {}), ...(s.own ? { where: "own" as const } : {}), ...(s.continues ? { continues: s.continues } : {}), ...(s.agent ? { use: { agent: s.agent, model: s.model ?? "" } } : {}) }
  }
  const started = (id: string) => ({ run: id, note: "It runs. The person sees its progress, and you get the result when it ends. Do not wait or ask about it." })

  return [
    {
      name: "say", title: "Say something", about: "Says something in the conversation, as the person.", who: ["person", "outside"],
      args: fields({ space: SPACE, scope: text("The space, or RUN/STEP to talk to the agent of that step."), text: text("The words.", { maxLength: 100_000 }), via: text("How it was said.", { enum: ["text", "voice", "mcp"] }) }, ["text"]),
      run: ({ space: here, scope, text: words, via = "text" }, actor, id) => {
        if (words.trim() === "") throw new Refusal("args", "There is nothing to say.")
        const space = scope ?? here
        if (space.includes("/")) {
          const [r, s] = space.split("/") as [string, string], row = run(r), step = row.steps.find((x) => x.id === s)
          if (step?.kind !== "agent") throw new Refusal("missing", "There is no agent to talk to.")
          if (!isOver(step.state)) return { step: runs.steer(r, words, s, id) }
          // The agent has ended, so its session goes on as new work. The words show where they were said.
          store.change((tx) => store.add(tx, { scope: space, kind: "you", cid: id }, words))
          return { run: runs.start({ space: row.space, title: words.split("\n", 1)[0]!.slice(0, 80), steps: [job({ id: "work", title: step.title, task: words, role: step.role, continues: space })], cid: id, id: `r_${id}` }) }
        }
        if (!store.get("space", space)) throw new Refusal("missing", "That space does not exist.")
        const how = actor.kind === "outside" ? "mcp" as const : via as "text" | "voice"
        const item = store.change((tx) => { const at = Date.now(); tx.edit("space", space, { at }); return store.add(tx, { scope: space, kind: "you", via: how, cid: id }, words) })
        say(space, item, words, how)
        return { item }
      }
    },
    { name: "wake", title: "Get ready to listen", about: "Warms the talking agent.", who: ["person"], reads: true, args: fields({ space: SPACE }), run: ({ space }) => { wake(space); return null } },
    {
      name: "delegate", title: "Give a task to an agent", who: ALL,
      about: "Gives one piece of work to a stronger agent, which works in the folder with a shell and files. Use it for anything that needs reading, thinking, writing or running. The task must stand alone, because the agent cannot see this conversation. Give several tasks at once with plan.",
      args: fields({ space: SPACE, title: text("What a person reads. Under eight words.", { maxLength: 120 }), task: text("Everything the agent needs: the goal, what the person said that matters, limits, and how to know that it is done."), role: (STEP as Fields).properties.role!, check: (STEP as Fields).properties.check!, own: (STEP as Fields).properties.own!, continues: text("RUN/STEP of earlier work to go on with. The agent remembers it."), agent: text("Only when the person names one: claude, codex, gemini, opencode or cursor."), model: text("Only when the person names one.") }, ["title", "task"]),
      run: (a, actor, id) => { if (a.continues) mine(actor, run(a.continues.split("/")[0]).space); return started(runs.start({ space: a.space, title: a.title, steps: [job({ ...a, id: "work" })], cid: id, id: `r_${id}` })) }
    },
    {
      name: "plan", title: "Start several steps", who: ALL,
      about: "Starts work that has parts. Steps without needs run at the same time, each writer in a copy of its own, and their changes are joined. Use it when parts are independent, or when later work needs earlier results, such as build then review. It is durable: it goes on after a crash or a restart.",
      args: fields({ space: SPACE, title: text("What a person reads. Under eight words.", { maxLength: 120 }), steps: { type: "array", items: STEP, maxItems: 64, description: "The steps." } }, ["title", "steps"]),
      run: (a, _, id) => started(runs.start({ space: a.space, title: a.title, steps: a.steps.map(job), cid: id, id: `r_${id}` }))
    },
    {
      name: "check", title: "Run a command", who: ALL, about: "Runs one shell command in the folder and shows its output, such as a test or a build. Use it when the person asks to run something and no thinking is needed.",
      args: fields({ space: SPACE, command: text("The command."), title: text("What a person reads.", { maxLength: 120 }) }, ["command"]),
      run: (a, _, id) => started(runs.start({ space: a.space, title: a.title ?? a.command.slice(0, 120), steps: [{ id: "command", title: a.command.slice(0, 120), kind: "command", command: a.command }], cid: id, id: `r_${id}` }))
    },
    { name: "stop", title: "Stop a run", about: "Stops a run and everything in it. What it changed so far stays and can be undone.", who: ALL, args: fields({ run: text("The run.") }, ["run"]), run: async ({ run: r }, actor) => { mine(actor, run(r).space); await runs.stop(r); return { state: run(r).state } } },
    { name: "steer", title: "Tell a working agent", about: "Gives more words to an agent that is working now. Use it when the person adds or corrects something about work in progress.", who: ALL, args: fields({ run: text("The run."), step: text("The step, when several agents work."), text: text("The words.") }, ["run", "text"]), run: ({ run: r, step, text: words }, actor) => { mine(actor, run(r).space); return { step: runs.steer(r, words, step) } } },
    { name: "undo", title: "Take changes back", about: "Takes back what a run changed in the folder. Work that somebody did since stays. If the same lines changed since, nothing happens and the files are named.", who: ALL, args: fields({ run: text("The run.") }, ["run"]), run: async ({ run: r }, actor) => { mine(actor, run(r).space); return { files: await runs.undo(r) } } },
    {
      name: "ask", title: "Ask the person", who: ["step", "talk", "outside"], about: "Asks the person one question and waits for the answer. Use it only when a choice is theirs and work cannot go on without it.",
      args: fields({ space: SPACE, question: text("The question. One sentence.", { maxLength: 300 }), detail: text("What they need to decide.", { maxLength: 4000 }), choices: { type: "array", maxItems: 4, description: "Two to four answers. Leave it out for yes or no.", items: text("A short answer.", { maxLength: 60 }) } }, ["question"]),
      run: async ({ space, question, detail = "", choices }, actor, _, signal) => {
        const list = (choices as string[] | undefined)?.map((label, i) => ({ id: `c${i}`, label, style: i === 0 ? "main" as const : "plain" as const }))
        const id = asks.open({ space, title: question, body: detail, ...(actor.kind === "step" ? { run: actor.run, step: actor.step } : {}), ...(list ? { choices: list } : {}), subject: { question, detail, choices: choices ?? null } })
        const answer = await asks.wait(id, signal)
        return { answer: store.get("ask", id)!.choices.find((c) => c.id === answer)?.label ?? "No answer." }
      }
    },
    { name: "seen", title: "Mark a question as shown", about: "Tells the host that a person can see the question.", who: ["person"], reads: true, args: fields({ ask: text("The question."), subject: text("Its digest.") }, ["ask", "subject"]), run: ({ ask, subject }) => { asks.seen(ask, subject); return null } },
    {
      name: "answer", title: "Answer a question", about: "Records the person's decision.", who: ["person"],
      args: fields({ ask: text("The question."), choice: text("The id of the choice."), subject: text("The digest of the question that the person read.") }, ["ask", "choice", "subject"]),
      run: async ({ ask, choice, subject }, actor) => {
        const a = asks.answer(ask, choice, subject)
        return a.does && choice === a.choices[0]!.id ? await ops.perform(a.does.op, a.does.args, actor, `${ask}_does`) : { answer: choice }
      }
    },
    {
      name: "open", title: "Show something", who: EVERY, about: "Shows a file, the changes of a run, a terminal, a web page or what is going on (watch, or one run on a clock when run is given) beside the conversation. Use it when seeing helps more than words.",
      args: fields({ space: SPACE, kind: text("What to show.", { enum: ["file", "diff", "term", "web", "watch"] }), path: text("For a file: its path."), line: { type: "integer", minimum: 1, description: "For a file: the line to show." }, run: text("For diff: the run."), url: text("For web: the address."), command: text("For a terminal: what to run in it."), fresh: { type: "boolean", description: "For a terminal: true for another one." }, place: text("Where.", { enum: ["inline", "side", "full"] }) }, ["kind"]),
      run: async (a, actor) => {
        const place = (a.place ?? "side") as Place
        switch (a.kind) {
          case "file": { const full = inside(a.space, a.path ?? ""), path = relative(store.get("space", a.space)!.folder, full); if (!existsSync(full) || !statSync(full).isFile()) throw new Refusal("missing", `There is no file ${path}.`); return { view: views.open({ space: a.space, kind: "file", title: basename(path), key: `file:${path}`, data: { path, ...(a.line ? { line: a.line } : {}) }, place }) } }
          case "diff": { mine(actor, run(a.run ?? "").space); const v = store.get("view", `v_${a.run}`); if (!v) throw new Refusal("missing", "That run changed no files."); views.place(`v_${a.run}`, place); return { view: `v_${a.run}` } }
          case "term": {
            if (a.command && actor.kind !== "person") throw new Refusal("denied", "Only a person can start a command in a terminal. Use check.")
            const old = a.fresh ? undefined : store.all("view").filter(([, v]) => v.space === a.space && v.kind === "term").sort((x, y) => y[1].at - x[1].at)[0]
            return { view: old && !a.command ? (views.place(old[0], place), old[0]) : views.open({ space: a.space, kind: "term", title: a.command?.slice(0, 60) ?? "Terminal", key: `term:${newId("t")}`, data: a.command ? { command: a.command } : {}, place }) }
          }
          case "watch": {
            if (a.run) mine(actor, run(a.run).space)
            return { view: views.open({ space: a.space, kind: "watch", title: a.run ? run(a.run).title : "What is going on", key: a.run ? `watch:${a.run}` : "watch", data: a.run ? { run: a.run } : {}, place }) }
          }
          case "web": { const url = URL.canParse(a.url ?? "") ? new URL(a.url) : undefined; if (!url || !/^https?:$/.test(url.protocol)) throw new Refusal("args", "That is not a web address."); return { view: views.open({ space: a.space, kind: "web", title: url.host, key: `web:${url.origin}`, data: { url: url.href }, place }) } }
        }
        throw new Refusal("args", "Unknown kind.")
      }
    },
    { name: "place", title: "Move or hide a view", about: "Moves a view inline, beside or over the conversation, or hides it. A hidden view keeps its state.", who: ["person", "talk"], args: fields({ view: text("The view."), place: text("Where.", { enum: ["hidden", "inline", "side", "full"] }) }, ["view", "place"]), run: ({ view, place }, actor) => { mine(actor, views.get(view).space); views.place(view, place); return null } },
    {
      name: "runs", title: "List runs", about: "Lists recent runs with their steps, newest first.", who: EVERY, reads: true, args: fields({ space: SPACE, all: { type: "boolean", description: "True to include runs that ended." } }),
      run: ({ space, all = false }) => store.all("run").filter(([, r]) => r.space === space && (all || !isOver(r.state))).sort((a, b) => b[1].at - a[1].at).slice(0, 30).map(([id, r]) => ({ run: id, title: r.title, state: r.state, steps: r.steps.map((s) => ({ step: s.id, title: s.title, state: s.state, ...(s.note ? { note: s.note } : {}) })) }))
    },
    {
      name: "read", title: "Read a result or a file", who: EVERY, reads: true, about: "Reads the report of a step, given as RUN/STEP, or a file of the folder. Use it only to answer a question about something that you were not told.",
      args: fields({ space: SPACE, step: text("RUN/STEP."), path: text("A file."), from: { type: "integer", minimum: 1 }, lines: { type: "integer", minimum: 1, maximum: 2000 } }),
      run: ({ space, step, path, from = 1, lines = 400 }, actor) => {
        if (step) { const [r = "", s = ""] = step.split("/"); mine(actor, run(r).space); return { report: runs.report(r, s) || run(r).steps.find((x) => x.id === s)?.note || "" } }
        const full = inside(space, path ?? "")
        if (!existsSync(full) || !statSync(full).isFile()) throw new Refusal("missing", "There is no such file.")
        if (statSync(full).size > 4_000_000) throw new Refusal("size", "That file is too large to show.")
        const bytes = readFileSync(full)
        if (bytes.subarray(0, 8000).includes(0)) return { binary: true, size: bytes.length }
        const all = bytes.toString("utf8").split("\n")
        return { text: all.slice(from - 1, from - 1 + lines).join("\n"), from, total: all.length }
      }
    },
    {
      name: "diff", title: "Read changes", who: EVERY, reads: true, about: "Lists the files that a run changed, or gives the patch of one of them.",
      args: fields({ run: text("The run."), path: text("One file, for its patch."), context: { type: "integer", minimum: 0, maximum: 10_000, description: "Unchanged lines around each change." } }, ["run"]),
      run: async ({ run: r, path, context = 3 }, actor) => {
        const row = run(r); mine(actor, row.space)
        const files = await runs.files(r)
        if (path === undefined) return { files: files.map((f) => ({ path: f.path, ...(f.from ? { from: f.from } : {}), kind: f.kind, add: f.add, del: f.del, binary: f.binary, step: f.step })), undone: row.note === "Undone" }
        const repo = await runs.repo(row.space)
        return { patch: (await Promise.all(files.filter((f) => f.path === path).map((f) => repo.patch(f.fromCommit, f.toCommit, path, context)))).join("\n") }
      }
    },
    {
      name: "space.open", title: "Open a folder", about: "Opens a folder as a space with a conversation of its own.", who: ["person", "outside"], args: fields({ folder: text("The full path.") }, ["folder"]),
      run: async ({ folder }) => {
        const path = resolve(folder.replace(/^~(?=\/|$)/, homedir()))
        if (!existsSync(path) || !statSync(path).isDirectory()) throw new Refusal("missing", `There is no folder ${path}.`)
        if (path === "/" || path === homedir()) throw new Refusal("args", "Choose a project folder, not the whole disk or your home folder.")
        const old = store.all("space").find(([, s]) => s.folder === path), branch = await (await Repo.open(path, data)).branch()
        const id = old?.[0] ?? newId("s")
        store.change((tx) => tx.put("space", id, { name: old?.[1].name ?? basename(path), folder: path, branch, at: Date.now() }))
        return { space: id }
      }
    },
    {
      name: "folders", title: "Folders on this computer", about: "Lists folders that can be opened. Without `in` it gives the projects that changed last.", who: ["person"], reads: true, args: fields({ in: text("A folder to look into.") }),
      run: ({ in: where }) => folders(where)
    },
    {
      name: "route.set", title: "Choose models", about: "Sets the ordered models of one role. An empty list returns to the recommended ones.", who: ["person"],
      args: fields({ role: text("The role.", { enum: ["talk", "look", "build", "think", "review"] }), use: { type: "array", maxItems: 12, items: fields({ agent: text("The provider."), model: text("The model."), effort: text("The effort.") }, ["agent", "model"]) } }, ["role", "use"]),
      run: ({ role, use }) => { router.set(role, use.length === 0 ? undefined : use as Use[]); return null }
    },
    { name: "agents.look", title: "Look for agents", about: "Asks the installed agents again who is signed in and which models they have.", who: ["person"], args: fields({ agent: text("Only this one.") }), run: async ({ agent }) => { await router.detect(agent); return null } },
    { name: "usage", title: "Show what was used", about: "Totals of turns, failures, wait for the first word, tokens and money for each role and model.", who: ["person", "talk"], reads: true, args: fields({ hours: { type: "number", minimum: 0, maximum: 8784 } }), run: ({ hours = 24 }) => meter.totals(Date.now() - hours * 3_600_000) as unknown as Json }
  ]
}
