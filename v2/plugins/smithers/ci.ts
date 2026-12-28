/**
 * Finds what CI would run for a change and runs that here, now.
 *
 * Hosted CI waits for a computer, fetches the repository and installs everything before the first test.
 * Here all of that is done already, so the verdict comes in the time that the tests need. The workflows
 * of the repository say what to run. Nobody writes it down a second time.
 *
 * Every job runs in a copy of the folder, so the person can keep working and two jobs cannot break each
 * other's files. What cannot run here is named with its reason. A job that did not run never counts as
 * one that passed, and the forge has its own verdict beside ours.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { allows, type Facts, fill, text, Unknown } from "./expression.ts"
import { github, type Ran } from "./github.ts"
import { No, type Tool } from "./mcp.ts"
import { type Backend, BACKENDS, choose, fanOut, type Job as Run, pack } from "./sandboxes.ts"
import { count, git, time, top, which } from "./shell.ts"

type Step = { title: string; /** The words for the shell, when it runs. */ run?: string; soft?: boolean; skip?: string; /** Nothing is missed when it does not run. */ fine?: boolean; state?: "done" | "failed" | "tolerated"; ms?: number }
export type Job = { id: string; title: string; workflow: string; file: string; on: string; steps: Step[]; skip?: string; state: "waiting" | "queued" | "working" | "done" | "failed" | "lost" | "skipped"; ms?: number; tail?: string }
type Forge = { runs: (Ran & { /** It is for this commit. */ here: boolean })[]; /** What each workflow takes, from the push to the verdict. */ usual: Record<string, number>; missing?: string }
type Change = { files: string[]; since: string; event: "pull_request" | "push"; branch: string; main: string; head: string }

// --- The change

export async function change(root: string, given?: string[]): Promise<Change> {
  const line = async (...args: string[]) => (await git(root, args, [0, 1, 128])).trim()
  const [head, branch, far] = await Promise.all([line("rev-parse", "--verify", "--quiet", "HEAD"), line("symbolic-ref", "--quiet", "--short", "HEAD"), line("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD")])
  if (!head) throw new No("This repository has no commit yet.")
  const mains = await Promise.all(["origin/main", "origin/master", "main", "master"].map((b) => line("rev-parse", "--verify", "--quiet", `${b}^{commit}`).then((is) => is && b))), base = far || mains.find(Boolean) || branch || "HEAD", main = base.replace(/^origin\//, "")
  const list = async (...args: string[]) => (await git(root, args)).split("\0").filter(Boolean), event = branch === main ? "push" : "pull_request"
  if (given && given.length > 0) return { files: given, since: "", event, branch, main, head }
  const from = await line("merge-base", "HEAD", base) || head
  const [tracked, fresh] = await Promise.all([list("diff", "--name-only", "--no-renames", "-z", from, "--"), list("ls-files", "--others", "--exclude-standard", "-z")]), files = [...new Set([...tracked, ...fresh])]
  if (files.length > 0) return { files, since: from === head ? "the last commit" : base, event, branch, main, head }
  // Nothing is new. The last commit is then what CI looked at most recently.
  return { files: await list("diff-tree", "--root", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", "HEAD"), since: "the commit before", event, branch, main, head }
}

// --- What the workflows say

const array = (v: unknown): any[] => Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]
/** The last pattern that matches decides, as on GitHub, and `!` takes back. */
const matches = (patterns: string[], value: string): boolean => patterns.reduce((yes, p) => new Bun.Glob(p.replace(/^!/, "")).match(value) ? !p.startsWith("!") : yes, false)
/** Says why the event does not start this workflow, or undefined when it does. */
function notStarted(on: any, { event, branch, main, files }: Change): string | undefined {
  const events: Record<string, any> = typeof on === "string" ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((e) => [e, null])) : on ?? {}
  if (!(event in events)) return "push" in events && event === "pull_request" ? "It runs after a push, not for this change." : `It starts on ${Object.keys(events).join(", ").replaceAll("_", " ") || "nothing"}.`
  const f = events[event] ?? {}, target = event === "push" ? branch : main
  if (f.branches && !matches(array(f.branches), target) || f["branches-ignore"] && matches(array(f["branches-ignore"]), target) || event === "push" && !f.branches && !f["branches-ignore"] && (f.tags || f["tags-ignore"])) return `It does not run for the branch ${target}.`
  if (f.paths && !files.some((x) => matches(array(f.paths), x)) || f["paths-ignore"] && files.every((x) => matches(array(f["paths-ignore"]), x))) return "Nothing that it looks at has changed."
  return undefined
}
/** Every combination of a matrix, with `exclude` and `include` as GitHub reads them. */
export function expand(matrix: any): Record<string, unknown>[] {
  if (!matrix || typeof matrix !== "object") return [{}]
  const { include, exclude, ...axes } = matrix, has = (all: any, part: any): boolean => Object.entries(part).every(([k, v]) => JSON.stringify(all[k]) === JSON.stringify(v))
  let all: Record<string, unknown>[] = Object.keys(axes).length === 0 ? [] : [{}]
  for (const [k, values] of Object.entries(axes)) all = all.flatMap((c) => array(values).map((v) => ({ ...c, [k]: v }))).slice(0, 256)
  all = all.filter((c) => !array(exclude).some((x) => has(c, x)))
  const made = all.length
  for (const extra of array(include)) {
    const old = Object.fromEntries(Object.entries(extra).filter(([k]) => k in axes)), fits = all.slice(0, made).filter((c) => has(c, old))
    if (fits.length > 0) for (const c of fits) Object.assign(c, extra); else all.push({ ...extra })
  }
  return all.length > 0 ? all : [{}]
}

/** Commands that change something outside this computer. A check never needs them, so they never run from here. */
const OUTWARD = /\bgit\s+(\S+\s+)*push\b|\bgh\s+\w|\b(npm|pnpm|yarn|bun|cargo|gem|twine|uv|poetry)\s+(publish|yank|unpublish)\b|\b(terraform|pulumi|tofu)\s+(apply|destroy|up)\b|\b(kubectl|helm|fly|flyctl|vercel|netlify|wrangler|heroku|aws|gcloud|az)\s|\bdocker\s+(push|login)\b|\b(ssh|scp)\s|\bcurl\b.*(-X\s*(POST|PUT|PATCH|DELETE)|--data|\s-d\s|\s-F\s|--upload)/i
const SYSTEM = /\bsudo\b|\b(apt|apt-get|dnf|yum|apk|brew|choco)\s+(\S+\s+)*(install|update|upgrade|add)\b|\bnpm\s+(install|i)\s+(\S+\s+)*(-g|--global)\b|\bxcode-select\b|\brustup\s+(default|toolchain|component|target)\b|playwright\s+install\b/
const INSTALL = /^\s*(npm (ci|install|i)|pnpm (install|i)|yarn( install)?|bun install|bundle install|composer install|uv sync|poetry install|pip install -r \S+)((\s+--?[\w-]+)(=\S+)?)*\s*$/
const LOCKS = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Gemfile\.lock|composer\.lock|uv\.lock|poetry\.lock|requirements[^/]*\.txt)$/
/** The programs of the computer stand in for these actions. */
const READY = /^(actions\/(checkout|setup-[\w-]+|cache(\/.*)?)|pnpm\/action-setup|oven-sh\/setup-bun|astral-sh\/setup-uv|denoland\/setup-deno|ruby\/setup-ruby|dtolnay\/rust-toolchain|Swatinem\/rust-cache|goto-bus-stop\/setup-zig|mlugg\/setup-zig|gradle\/actions\/.*)@/i

/** These only hand files over, so the verdict does not need them. */
const KEEPS = /^(actions\/upload-[\w-]+|codecov\/codecov-action)@/i
const UNMET = "Its condition is not met."

// The copy has its own path, which is known when the job runs. These marks stand for it until then.
const PLACE = "\u0001", TEMP = "\u0002"
const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`).replaceAll(PLACE, `'"$GITHUB_WORKSPACE"'`).replaceAll(TEMP, `'"$RUNNER_TEMP"'`)}'`
const SHELLS: Record<string, string> = { "": "bash -e -c", bash: "bash --noprofile --norc -eo pipefail -c", sh: "sh -e -c", python: "python3 -c", pwsh: "pwsh -command" }

type Values = (env: any, facts: Facts, old: Record<string, string>) => Record<string, string>
type Place = { away: boolean; values: Values; /** The dependencies of this folder are there and fit the change. */ installed(cwd: string): boolean }
function readStep(s: any, defaults: { shell?: string; cwd?: string }, env: Record<string, string>, facts: Facts, place: Place): Step {
  const title = (() => { try { return text(s.name ?? (s.run ? String(s.run).trim().split("\n")[0] : s.uses) ?? "A step", facts).slice(0, 120) } catch { return String(s.name ?? s.uses ?? "A step").slice(0, 120) } })(), skip = (why: string, fine = false): Step => ({ title, skip: why, ...(fine ? { fine } : {}) })
  try {
    if (!allows(s.if, facts)) return skip(UNMET, true)
    if (s.uses) return READY.test(s.uses) ? skip("The programs that are here do this.", true) : KEEPS.test(s.uses) ? skip("It keeps files for GitHub.", true) : skip(`It uses the action ${String(s.uses).split("@")[0]}, which runs only on GitHub.`)
    if (typeof s.run !== "string") return skip("It has nothing to run.")
    const own = place.values(s.env, facts, env)
    let script = text(s.run, { ...facts, env: own })
    const cwd = text(s["working-directory"] ?? defaults.cwd ?? ".", facts), shell = s.shell ?? defaults.shell ?? ""
    if (OUTWARD.test(script)) return skip("It changes something outside this computer.")
    if (!place.away && SYSTEM.test(script)) return skip("It changes the system of this computer.")
    // What is installed already is the reason that this is fast.
    if (place.installed(cwd)) script = script.split("\n").map((l) => { const [first, ...rest] = l.split(" && "); return INSTALL.test(first!) ? rest.join(" && ") : l }).join("\n")
    if (script.trim() === "") return skip("It is installed already.", true)
    const base = String(shell).split(" ")[0]!, start = SHELLS[shell] ?? (base in SHELLS && base !== "" ? SHELLS[base] : undefined)
    if (!start) return skip(`It needs the shell ${shell}.`)
    if (!place.away && which(start.split(" ")[0]!) === null) return skip(`It needs ${start.split(" ")[0]}, which is not installed.`)
    const soft = s["continue-on-error"] !== undefined && allows(s["continue-on-error"], facts), names = Object.entries(own).filter(([k]) => /^[A-Za-z_]\w*$/.test(k))
    return { title, ...(soft ? { soft } : {}), run: `${soft ? 1 : 0} ${quote(cwd)} env ${names.map(([k, v]) => `${k}=${quote(v)} `).join("")}${start} ${quote(script)}` }
  } catch (e) { if (e instanceof Unknown) return skip(e.message); throw e }
}

const SYSTEMS: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" }
const systemOf = (runsOn: unknown): string | undefined => { const s = JSON.stringify(runsOn ?? "").toLowerCase(); return /windows/.test(s) ? "Windows" : /macos|xcode/.test(s) ? "macOS" : /ubuntu|linux/.test(s) ? "Linux" : undefined }
/** Reads the workflows and says for each job what it would run for this change, or why it would not. */
export function plan(root: string, c: Change, away: boolean): { jobs: Job[]; idle: { title: string; why: string }[]; notes: string[] } {
  const dir = join(root, ".github/workflows"), files = existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort() : []
  const empty = new Set<string>(), jobs: Job[] = [], idle: { title: string; why: string }[] = [], notes = new Set<string>(), seen = new Map<string, string>(), system = away ? "Linux" : SYSTEMS[process.platform] ?? process.platform
  const locked = c.files.filter((f) => LOCKS.test(f)).map((f) => dirname(f))
  const installed = (cwd: string): boolean => {
    if (away || cwd.includes(PLACE)) return false
    for (let at = join(".", cwd); ; at = dirname(at)) { if (locked.includes(at)) return false; if (["node_modules", ".venv", "vendor/bundle"].some((d) => existsSync(join(root, at, d)))) return true; if (at === "." || at.startsWith("..")) return false }
  }
  const name = root.split("/").at(-1)!
  const github: Facts = { event_name: c.event, sha: c.head, ref: c.event === "push" ? `refs/heads/${c.branch}` : "refs/pull/0/merge", ref_name: c.event === "push" ? c.branch : "0/merge", ref_type: "branch", head_ref: c.event === "push" ? "" : c.branch, base_ref: c.event === "push" ? "" : c.main, repository: `local/${name}`, repository_owner: "local", actor: "local", workspace: PLACE, run_id: "0", run_number: "0", run_attempt: "1", server_url: "https://github.com", token: new Unknown("It needs a secret."), event: c.event === "push" ? { ref: `refs/heads/${c.branch}` } : { action: "synchronize", pull_request: { draft: false, head: { ref: c.branch, sha: c.head }, base: { ref: c.main } } } }
  const base: Facts = { github, runner: { os: system, arch: process.arch === "arm64" ? "ARM64" : "X64", temp: TEMP, name: "local" }, vars: {}, env: {} }
  /** Values that hold a secret stay empty, as they do for a change from a stranger. */
  const values: Values = (env, facts, old) => { const all = { ...old }; for (const [k, v] of Object.entries(env ?? {})) try { all[k] = text(v, { ...facts, env: all }) } catch (e) { if (!(e instanceof Unknown)) throw e; all[k] = ""; empty.add(k) } return all }
  for (const file of files) {
    let w: any
    try { w = Bun.YAML.parse(readFileSync(join(dir, file), "utf8")) } catch (e) { idle.push({ title: file, why: `The file cannot be read: ${String((e as Error).message).split("\n")[0]}` }); continue }
    const workflow = String(w?.name ?? file), why = notStarted(w?.on ?? w?.true, c)
    if (why) { idle.push({ title: workflow, why }); continue }
    if (JSON.stringify(w).includes("vars.")) notes.add("The variables of the repository are empty here.")
    const env = values(w.env, base, {}), off = new Set<string>()
    for (const [id, j] of Object.entries<any>(w.jobs ?? {})) {
      const add = (title: string, rest: Partial<Job>) => jobs.push({ id: `${file}/${id}${jobs.some((x) => x.id === `${file}/${id}`) ? `/${jobs.length}` : ""}`, title, workflow, file, on: String(systemOf(j["runs-on"]) ?? array(j["runs-on"]).join(", ")), steps: [], state: "waiting", ...rest })
      const no = (why: string, title = String(j.name ?? id)) => add(title.includes("${{") ? id : title, { skip: why, state: "skipped" })
      try {
        if (!allows(j.if, base) || array(j.needs).some((n) => off.has(n)) && !/always\(\)|!\s*cancelled\(\)/.test(String(j.if))) { off.add(id); idle.push({ title: `${workflow}, ${id}`, why: UNMET }); continue }
        if (j.uses) { no("It calls another workflow."); continue }
        if (j.services || j.container) { no("It needs a container beside it."); continue }
        if (array(j.steps).some((s) => /^actions\/download-artifact@/.test(s.uses ?? ""))) { no("It needs files that another job makes."); continue }
        for (const matrix of expand(fill2(j.strategy?.matrix, base))) {
          const facts: Facts = { ...base, matrix, strategy: { "job-index": 0, "job-total": 1 } }, title = j.name ? text(j.name, facts) : Object.keys(matrix).length > 0 ? `${id} (${Object.values(matrix).filter((v) => typeof v !== "object").join(", ")})` : id
          const wants = systemOf(fill2(j["runs-on"], facts))
          if (wants === "Windows" && system !== "Windows" || wants === "macOS" && system !== "macOS") { no(`It needs ${wants}.`, title); continue }
          const own = values(j.env, { ...facts, env }, env), defaults = { shell: j.defaults?.run?.shell ?? w.defaults?.run?.shell, cwd: j.defaults?.run?.["working-directory"] ?? w.defaults?.run?.["working-directory"] }
          // A job here ends at its first failure, so a step can rely on those before it. What a step printed is not known.
          const known: Record<string, unknown> = {}, needs = Object.fromEntries(array(j.needs).map((n) => [n, { result: "success", outputs: new Unknown("It depends on what another job found out.") }]))
          const steps = array(j.steps).map((s) => {
            const step = readStep(s, defaults, own, { ...facts, env: own, steps: known, needs }, { away, installed, values }), outcome = step.skip === UNMET ? "skipped" : "success"
            if (s.id) known[s.id] = { outcome, conclusion: outcome, outputs: step.fine ? {} : new Unknown("It depends on what an earlier step found out.") }
            return step
          }), same = JSON.stringify(steps.map((s) => s.run)), like = seen.get(same)
          if (!steps.some((s) => s.run)) { add(title, { steps, skip: "It has nothing that can run here.", state: "skipped" }); continue }
          if (like) { no(`Here it is the same as ${like}.`, title); continue }
          seen.set(same, title); add(title, { steps, on: wants ?? system })
          if (wants && wants !== system) notes.add(`CI uses ${wants} and this is ${system}, so a difference between the two is not seen.`)
        }
      } catch (e) { if (!(e instanceof Unknown)) throw e; no(e.message) }
    }
  }
  if (empty.size > 0) notes.add(`${[...empty].slice(0, 12).join(", ")} ${empty.size === 1 ? "is" : "are"} empty here, because the value is a secret or comes from another step.`)
  return { jobs, idle, notes: [...notes] }
}
/** Fills the expressions in a whole structure. */
function fill2(v: any, facts: Facts): any { return Array.isArray(v) ? v.map((x) => fill2(x, facts)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill2(x, facts)])) : fill(v, facts) }

// --- Running it

/** One script for a job, the same for a copy here and for a sandbox. It ends with a line that tells each step's code and time. */
const script = (job: Job, c: Change): string => `GITHUB_WORKSPACE=$(pwd) RUNNER_TEMP=$(mktemp -d)
GITHUB_ENV=$RUNNER_TEMP/.env GITHUB_PATH=$RUNNER_TEMP/.path GITHUB_OUTPUT=$RUNNER_TEMP/.output GITHUB_STEP_SUMMARY=$RUNNER_TEMP/.summary
export CI=true GITHUB_WORKSPACE RUNNER_TEMP GITHUB_ENV GITHUB_PATH GITHUB_OUTPUT GITHUB_STEP_SUMMARY GITHUB_EVENT_NAME=${c.event} GITHUB_SHA=${c.head} GITHUB_REF_NAME=${quote(c.branch)}
: >"$GITHUB_ENV" >"$GITHUB_PATH" >"$GITHUB_OUTPUT" >"$GITHUB_STEP_SUMMARY"
seen=
carry() {
  while IFS= read -r l; do case $l in
    [A-Za-z_]*'<<'*) k=\${l%%<<*} d=\${l#*<<} v= first=1; while IFS= read -r x && [ "$x" != "$d" ]; do if [ $first = 1 ]; then v=$x first=0; else v="$v
$x"; fi; done; export "$k=$v";;
    [A-Za-z_]*=*) export "$l";;
  esac; done <"$GITHUB_ENV"
  while IFS= read -r l; do [ -z "$l" ] || PATH=$l:$PATH; done <"$GITHUB_PATH"
  : >"$GITHUB_ENV" >"$GITHUB_PATH"
}
step() {
  n=$1 soft=$2 dir=$3 at=$(date +%s) code=0; shift 3
  printf '::step %s\\n' "$n"
  (cd "$dir" && exec "$@") </dev/null || code=$?
  seen="$seen $n:$code:$(($(date +%s) - at))"; carry
  [ $code = 0 ] || [ $soft = 1 ] || { printf '\\n::steps%s\\n' "$seen"; exit $code; }
}
${job.steps.flatMap((s, i) => s.run ? [`step ${i} ${s.run}`] : []).join("\n")}
printf '\\n::steps%s\\n' "$seen"`

/** Puts what the script told about its steps into the job. */
function settle(job: Job, tail: string): void {
  const all = /^::steps((?: \d+:\d+:\d+)*)\s*$/m.exec(tail)
  for (const s of all?.[1]!.trim().split(" ").filter(Boolean) ?? []) { const [n, code, seconds] = s.split(":").map(Number) as [number, number, number], step = job.steps[n]; if (step) Object.assign(step, { state: code === 0 ? "done" : step.soft ? "tolerated" : "failed", ms: seconds * 1000 }) }
  job.tail = tail.replace(/^::steps?( .*)?$\n?/gm, "").trim()
}

// --- What the forge says

async function forge(root: string, c: Change): Promise<Forge> {
  const { runs: all, missing } = await github(root), usual: Record<string, number> = {}, newest = new Map<string, Ran>()
  for (const w of new Set(all.map((x) => x.workflow))) { const t = all.filter((x) => x.workflow === w && x.state === "done").flatMap((x) => x.ms ?? []).sort((a, b) => a - b); if (t.length > 0) usual[w] = t[t.length >> 1]! }
  // The newest run of this branch is shown for each workflow, and `here` says if it was for this commit.
  for (const x of all) if ((x.commit === c.head || x.branch === c.branch) && x.at > (newest.get(x.workflow)?.at ?? -1)) newest.set(x.workflow, x)
  return { runs: [...newest.values()].map((x) => ({ ...x, here: x.commit === c.head })), usual, ...(missing ? { missing } : {}) }
}
const spoken = (f: Forge, dirty: boolean): string => {
  if (f.missing) return f.missing
  const now = f.runs.filter((r) => r.here), names = (state: string) => now.filter((r) => r.state === state).map((r) => r.workflow).join(", ")
  if (now.length === 0) return "GitHub has not run anything for this commit."
  return `GitHub says for ${dirty ? "the last commit, without your open changes" : "this commit"}: ${[["done", "passed"], ["failed", "failed"], ["working", "is running"], ["queued", "is waiting for a computer"], ["asks", "waits for a person"], ["stopped", "was stopped"]].flatMap(([s, say]) => names(s!) ? [`${names(s!)} ${say}`] : []).join("; ")}.`
}

/** The last verdict here of each folder, with the state of the files that it was about. */
const verdicts = new Map<string, { of: string; jobs: Job[]; ms: number; at: number; where: string; verdict: string }>()
const stateOf = async (root: string): Promise<string> => {
  const [head, diff, status] = await Promise.all([git(root, ["rev-parse", "HEAD"]), git(root, ["diff", "HEAD"]), git(root, ["status", "--porcelain=v1", "-z", "-uall"])])
  // Git knows only the names of new files, so their size and time stand for what is in them.
  const fresh = status.split("\0").filter((l) => l.startsWith("?? ")).map((l) => { const s = statSync(join(root, l.slice(3)), { throwIfNoEntry: false }); return `${s?.size} ${s?.mtimeMs}` })
  return Bun.hash([head, diff, status, ...fresh].join("\n")).toString(36)
}
const listed = (jobs: Job[]): string => jobs.filter((j) => j.skip).slice(0, 12).map((j) => `${j.title}: ${j.skip}`).join("\n")
/** The steps that GitHub runs and that did not run here. */
const missing = (j: Job): Step[] => j.skip ? [] : j.steps.filter((s) => s.skip && !s.fine)
const twin = (j: Job): boolean => j.skip?.startsWith("Here it is the same") === true

async function status(folder: unknown): Promise<{ text: string; data: object }> {
  const root = await top(folder), [c, now, dirty] = await Promise.all([change(root), stateOf(root), git(root, ["status", "--porcelain"])]), f = await forge(root, c), p = plan(root, c, false), last = verdicts.get(root), fresh = last?.of === now ? last : undefined, runs = p.jobs.filter((j) => !j.skip)
  const say = [
    p.jobs.length + p.idle.length === 0 ? "This repository has no GitHub workflows, so CI runs nothing." : runs.length === 0 ? "CI runs nothing for this change that can also run here." : `For ${count(c.files.length, "changed file")} CI runs ${count(p.jobs.filter((j) => !twin(j)).length, "job")}. ${runs.length === p.jobs.filter((j) => !twin(j)).length ? "All of them" : `${runs.length} of them`} can run here: ${runs.map((j) => j.title).join(", ")}.`,
    fresh ? `Here they ${fresh.verdict} in ${time(fresh.ms)}, ${time(Date.now() - fresh.at)} ago, for exactly these files.` : last ? "The files have changed since they last ran here." : "", spoken(f, dirty !== ""), listed(p.jobs)
  ].filter(Boolean).join("\n")
  return { text: say, data: { folder: root, change: { ...c, files: c.files.slice(0, 200), count: c.files.length, dirty: dirty !== "" }, jobs: fresh?.jobs ?? p.jobs.map(shown), idle: p.idle, notes: p.notes, forge: f, ...(fresh ? { ran: { ms: fresh.ms, at: fresh.at, where: fresh.where, verdict: fresh.verdict } } : {}) } }
}
/** The words for the shell are long and of no use to a page. */
const shown = (j: Job): Job => ({ ...j, steps: j.steps.map(({ run: _, ...s }) => s) })

const FOLDER = { type: "string", description: "The full path of the folder. Leave it out for the current one." }
export const tools: Tool[] = [
  {
    name: "ci_status", title: "CI", page: "ci", hints: { readOnlyHint: true, openWorldHint: true }, smithers: { key: ["folder"] },
    description: "Says what CI would run for the change in this folder, what of it passed here, and what GitHub says about the commit. It runs nothing.",
    input: { folder: FOLDER }, run: ({ folder }) => status(folder)
  },
  {
    name: "ci_run", title: "Run CI here", page: "ci", hints: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    // Sandboxes get the files of the repository, so an agent asks before it uses them.
    smithers: { key: ["folder"], long: true, ask: { where: ["sandboxes"] } },
    description: "Runs what CI would run for this change, and only that, on this computer in copies of the folder. The verdict comes much earlier than from hosted CI. Use it before you push and after you fix a check.",
    input: { folder: FOLDER, changed: { type: "array", items: { type: "string" }, maxItems: 5000, description: "The files that changed, from the top of the repository. Leave it out to let Git say." }, where: { type: "string", enum: ["here", "sandboxes"], description: "Where it runs. here when it is left out." } },
    async run({ folder, changed, where = "here" }, { signal, grow }) {
      const root = await top(folder), began = performance.now(), away = where === "sandboxes", backend: Backend = away ? (await choose("away", root)).backend : BACKENDS.find((b) => b.id === "here")!
      const [c, of] = await Promise.all([change(root, changed), stateOf(root)]), p = plan(root, c, away), runs = p.jobs.filter((j) => !j.skip)
      if (p.jobs.length + p.idle.length === 0) throw new No("This repository has no GitHub workflows, so there is nothing that CI would run.")
      const hosted = forge(root, c), facts = { folder: root, change: { ...c, files: c.files.slice(0, 200), count: c.files.length }, idle: p.idle, notes: p.notes, where: backend.id, place: backend.place }
      if (runs.length === 0) { const f = await hosted; return { text: `${p.jobs.length === 0 ? "CI runs nothing for this change." : `Nothing of it can run here.\n${listed(p.jobs)}`}\n${spoken(f, true)}`, data: { ...facts, jobs: p.jobs.map(shown), forge: f } } }
      const packed = away ? await pack(root, undefined) : undefined
      try {
        await fanOut(backend, packed?.folder ?? root, runs.map((j): Run => ({ title: j.title, script: script(j, c) })), signal, (shards) => {
          for (const s of shards) { const j = runs[s.n - 1]!; j.state = s.state; if (s.ms !== undefined) j.ms = s.ms; settle(j, s.tail) }
          grow({ ...facts, jobs: p.jobs.map(shown) })
        })
      } finally { packed?.remove() }
      const f = await hosted, ms = Math.round(performance.now() - began), bad = runs.filter((j) => j.state === "failed"), lost = runs.filter((j) => j.state === "lost"), missed = runs.flatMap((j) => missing(j).map((s) => `${j.title}, ${s.title}: ${s.skip}`)), others = p.jobs.filter((j) => j.skip && !twin(j)).length, usual = [...new Set(runs.map((j) => j.workflow))].flatMap((w) => f.usual[w] ?? [])
      // Half a check is not a pass. The first sentence has to say so, because it can be the only one that is read.
      const verdict = bad.length > 0 ? "failed" : lost.length > 0 ? "gave no verdict" : missed.length + others > 0 ? "passed in part" : "passed", jobs = p.jobs.map(shown)
      verdicts.set(root, { of, jobs, ms, at: Date.now(), where: backend.id, verdict })
      const say = [
        `${verdict.startsWith("passed") ? `${count(runs.length, "job")} passed` : [bad.length > 0 ? `${bad.length} of ${count(runs.length, "job")} failed` : "", lost.length > 0 ? `${count(lost.length, "job")} gave no verdict` : ""].filter(Boolean).join(" and ")} in ${time(ms)}, in ${backend.place}.${missed.length + others > 0 ? ` GitHub also runs ${[others > 0 ? count(others, "other job") : "", missed.length > 0 ? `${count(missed.length, "step")} of these jobs` : ""].filter(Boolean).join(" and ")} that did not run here.` : ""}${usual.length > 0 ? ` GitHub usually takes ${time(Math.max(...usual))}.` : ""}`,
        ...[...bad, ...lost].slice(0, 6).map((j) => { const s = j.steps.find((x) => x.state === "failed"), before = s ? missing(j).filter((x) => j.steps.indexOf(x) < j.steps.indexOf(s)) : []; return `${j.title}${s ? `, ${s.title}` : ""}:\n${(j.tail ?? "").slice(-2500)}${before.length > 0 ? `\nThis can be because an earlier step did not run here: ${before.map((x) => x.title).join(", ")}.` : ""}` }),
        [listed(p.jobs), ...missed].some(Boolean) && `Not run here:\n${[listed(p.jobs), ...missed.slice(0, 20), missed.length > 20 ? `And ${missed.length - 20} more.` : ""].filter(Boolean).join("\n")}`, packed && packed.left.length > 0 ? `These files stayed here, because they look like keys: ${packed.left.slice(0, 20).join(", ")}.` : "", p.notes.join("\n"), spoken(f, true)
      ].filter(Boolean).join("\n\n")
      return { text: say, data: { ...facts, jobs, forge: f, ran: { ms, at: Date.now(), where: backend.id, verdict } }, failed: !verdict.startsWith("passed") }
    }
  }
]
