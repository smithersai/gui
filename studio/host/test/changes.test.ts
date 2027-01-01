import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CHANGE_LIMITS, ChangeError, isSourcePath, SourceChange } from "../src/changes.ts"
import type { ChangeErrorCode, EarlierChange } from "../src/changes.ts"
import { GitWorkspaces } from "../src/git.ts"
import { marksOf, type Part, replyTo } from "./support/reply.ts"

const root = await realpath(await mkdtemp(join(tmpdir(), "studio-changes-")))
afterAll(() => rm(root, { recursive: true, force: true }))

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex")

let made = 0
/** Lays out a state directory as GitWorkspaces leaves it, without running Git. */
async function checkoutWith(files: Record<string, string | Uint8Array>) {
  const stateDir = join(root, `state-${made++}`)
  const project = join(root, "project")
  const checkout = join(stateDir, "checkouts", "one")
  const adminDir = join(project, ".git", "worktrees", "one")
  await mkdir(join(stateDir, "scratch"), { recursive: true })
  await mkdir(checkout, { recursive: true })
  await writeFile(join(checkout, ".git"), `gitdir: ${adminDir}\n`)
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(checkout, path)), { recursive: true })
    await writeFile(join(checkout, path), content)
  }
  return { stateDir, workspace: { project, checkout, adminDir } }
}

/** Returns the refusal code and checks that its message is fixed text. */
async function refusal(work: () => unknown): Promise<string> {
  try {
    await work()
  } catch (error) {
    if (!(error instanceof ChangeError)) throw error
    expect(error.message).toMatch(/^[a-z_]+(?: \([A-Za-z0-9 -]+\))?$/)
    return error.code
  }
  return "accepted"
}

async function contents(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  for (const name of (await readdir(directory, { recursive: true })).sort()) {
    const info = await lstat(join(directory, name))
    if (info.isFile()) found[name] = `${info.mode} ${(await readFile(join(directory, name))).toString("base64")}`
  }
  return found
}

function generator(seed: number): (limit: number) => number {
  let state = seed
  return (limit) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
}

test("a model reply becomes exactly the diff that Git seals", async () => {
  const git = Bun.which("git")
  if (git === null) throw new Error("git is required")
  const project = join(root, "repository")
  const stateDir = join(root, "git-state")
  const original = "export const slug = (text: string) => text.toLowerCase()\n"
  await mkdir(join(project, "src"), { recursive: true })
  await mkdir(stateDir, { mode: 0o700 })
  await writeFile(join(project, "src/slug.ts"), original)
  for (const args of [
    ["init", "--quiet"],
    ["add", "."],
    ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--quiet", "-m", "base"]
  ]) {
    const env = { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
    expect(spawnSync(git, ["-C", project, ...args], { env }).status).toBe(0)
  }
  const workspaces = await GitWorkspaces.open({ git, stateDir })
  const work = { project, workId: "attempt-1" }
  const workspace = await workspaces.prepare(work, (await workspaces.inspect(project)).head)
  const change = await SourceChange.open({
    workspace, stateDir, request: "Trim slugs and add a café.", files: ["src/slug.ts"], create: ["src/café.ts"]
  })
  const reply = replyTo(change.prompt, [
    { path: "src/slug.ts", kind: "edit", pairs: [[original, original.replace("text.toLowerCase", "text.trim().toLowerCase")]] },
    { path: "src/café.ts", kind: "create", content: 'export const café = "☕"\n' }
  ], "Slugs are trimmed now.\n")
  const outcome = await change.apply(change.plan(`Here it is.\n\`\`\`\n${reply}\`\`\`\n`))
  expect(outcome.kind).toBe("applied")

  const candidate = await workspaces.seal(work)
  expect(candidate.blockers).toEqual([])
  expect(candidate.files.map((file) => file.path)).toEqual(outcome.files.map((file) => file.path))
  expect(new TextDecoder().decode(candidate.patch).replace(/^index .*\n/gm, "")).toBe([
    "diff --git a/src/café.ts b/src/café.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/café.ts",
    "@@ -0,0 +1 @@",
    '+export const café = "☕"',
    "diff --git a/src/slug.ts b/src/slug.ts",
    "--- a/src/slug.ts",
    "+++ b/src/slug.ts",
    "@@ -1 +1 @@",
    "-export const slug = (text: string) => text.toLowerCase()",
    "+export const slug = (text: string) => text.trim().toLowerCase()",
    ""
  ].join("\n"))
  expect(await readFile(join(project, "src/slug.ts"), "utf8")).toBe(original)
}, 60_000)

test("the prompt carries exact content and ignores approval order", async () => {
  const text = "\ufeffconst a = '𝒜'\r\nEND"
  const at = await checkoutWith({ "src/a.ts": text, "src/z.ts": "" })
  const scope = { ...at, request: "Do it", files: ["src/z.ts", "src/a.ts"], create: ["src/é.ts", "src/b.ts"] }
  const { prompt, brief } = await SourceChange.open(scope)
  const quoted = (path: string, body: string) =>
    `FILE "${path}"\nBEGIN ${brief}\n${body}\nEND ${brief}`
  expect(prompt).toContain(`${quoted("src/a.ts", text)}\n${quoted("src/z.ts", "")}`)
  expect(prompt).toContain(`BEGIN ${brief}\nDo it\nEND ${brief}`)
  expect(prompt).toContain('NEW FILES\n"src/b.ts"\n"src/é.ts"\n')
  expect(prompt).not.toContain(root)
  const reordered = { ...scope, files: scope.files.toReversed(), create: scope.create.toReversed() }
  expect((await SourceChange.open(reordered)).prompt).toBe(prompt)
  expect((await SourceChange.open({ ...scope, request: "Do more" })).brief).not.toBe(brief)

  const names = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]
  const big = await checkoutWith(Object.fromEntries(names.map((name) => [name, "x".repeat(CHANGE_LIMITS.fileBytes)])))
  expect(await refusal(() => SourceChange.open({ ...big, request: "r", files: names, create: [] }))).toBe("too_large")
  for (const request of [" ", "a\0", "\ud800", "é".repeat(CHANGE_LIMITS.requestBytes)]) {
    expect(await refusal(() => SourceChange.open({ ...scope, request }))).toBe("invalid_input")
  }
})

test("edits are exact, keep modes and do not depend on order", async () => {
  const long = "\ufeffconst a = '𝒜'\r\nconst b = 'é'\r\nconst c = 3\r\n"
  const at = await checkoutWith({ "src/long.ts": long, "src/cli.ts": "old\n", "docs/empty.md": "", "src/same.ts": "same\n" })
  const file = (path: string) => join(at.workspace.checkout, path)
  await chmod(file("src/cli.ts"), 0o755)
  const files = ["src/long.ts", "src/cli.ts", "docs/empty.md", "src/same.ts"]
  const change = await SourceChange.open({ ...at, request: "r", files, create: ["src/[id].tsx", "src/unused.ts"] })
  const pairs: Array<[string, string]> = [["const c = 3", "const c = 4\nconst d = 5"], ["const a = '𝒜'", "const a = '🧵'"], ["const b = 'é'", ""]]
  const parts: Part[] = [
    { path: "src/cli.ts", kind: "replace", content: "" },
    { path: "src/long.ts", kind: "edit", pairs },
    { path: "src/[id].tsx", kind: "create", content: "" },
    { path: "docs/empty.md", kind: "replace", content: "# Now\n\n\n" }
  ]
  const plan = change.plan(replyTo(change.prompt, parts))
  pairs.reverse()
  expect(change.plan(replyTo(change.prompt, parts.toReversed()))).toEqual(plan)
  // The line breaks of the reply itself have no meaning.
  expect(change.plan(replyTo(change.prompt, parts).replaceAll("\n", "\r\n"))).toEqual(plan)
  expect(await refusal(() => change.apply({ ...plan }))).toBe("unknown_plan")

  expect(await change.apply(plan)).toEqual({ kind: "applied", files: plan.files })
  expect(plan.files.map(({ path, kind }) => [path, kind])).toEqual([
    ["docs/empty.md", "modified"], ["src/[id].tsx", "created"], ["src/cli.ts", "modified"], ["src/long.ts", "modified"]
  ])
  expect(await readFile(file("src/long.ts"), "utf8")).toBe("\ufeffconst a = '🧵'\r\nconst c = 4\r\nconst d = 5\r\n")
  // Blank lines that a model leaves before the next marker are not part of the file.
  expect(await readFile(file("docs/empty.md"), "utf8")).toBe("# Now\n")
  expect(await readFile(file("src/same.ts"), "utf8")).toBe("same\n")
  expect((await lstat(file("src/cli.ts"))).mode & 0o777).toBe(0o755)
  expect((await lstat(file("src/[id].tsx"))).mode & 0o777).toBe(0o644)
  expect(await readdir(join(at.stateDir, "scratch"))).toEqual([])
  expect(await refusal(() => change.apply(plan))).toBe("already_used")
})

test("code that would need escaping elsewhere arrives unchanged", async () => {
  const code = 'test("a \\"quoted\\" title\\n", () => `${a}\\u0041`)\n@@@ not a marker\n```ts\n{"edits":[]}\n```\n<<<<<<< a\n'
  const at = await checkoutWith({ "a.ts": "const a = 1\n" })
  const change = await SourceChange.open({ ...at, request: "r", files: ["a.ts"], create: ["b.md"] })
  await change.apply(change.plan(replyTo(change.prompt, [
    { path: "a.ts", kind: "edit", pairs: [["const a = 1", code]] }, { path: "b.md", kind: "create", content: code }
  ])))
  for (const name of ["a.ts", "b.md"]) expect(await readFile(join(at.workspace.checkout, name), "utf8")).toBe(code)
})

test("the marker never occurs in what the model reads", async () => {
  const at = await checkoutWith({ "a.ts": "a\n" })
  const plain = await SourceChange.open({ ...at, request: "r", files: ["a.ts"], create: [] })
  const { mark } = marksOf(plain.prompt)
  expect(plain.brief).toStartWith(mark)
  expect(mark).toHaveLength(8)
  // A person can paste an earlier reply into the next request. Its marker belongs to another brief.
  const pasted = await SourceChange.open({ ...at, request: `Why?\n${replyTo(plain.prompt, [])}`, files: ["a.ts"], create: [] })
  expect(marksOf(pasted.prompt.slice(0, pasted.prompt.indexOf("REQUEST"))).mark).not.toBe(mark)
})

test("the model can tell the person what it did or why it did nothing", async () => {
  const at = await checkoutWith({ "a.ts": "a\n" })
  const change = await SourceChange.open({ ...at, request: "r", files: ["a.ts"], create: [] })
  const part: Part = { path: "a.ts", kind: "replace", content: "b\n" }
  const note = (text: string) => change.plan(replyTo(change.prompt, [part], text)).note
  expect(note("")).toBeNull()
  expect(note("\n```\n")).toBeNull()
  expect(note("Titles are trimmed.\nA test\u202e covers\tit.\u0007\n")).toBe("Titles are trimmed. A test covers it.")
  const long = note("word ".repeat(100))
  expect(long).toEndWith("word…")
  expect(long?.length).toBeLessThanOrEqual(CHANGE_LIMITS.noteLength + 1)
  const nothing = await Promise.resolve().then(() => change.plan(replyTo(change.prompt, [], "The list lives in config.json."))).catch((error) => error)
  expect(nothing).toMatchObject({ code: "no_change", message: "no_change", note: "The list lives in config.json." })
})

test("random line edits in any order match a direct construction", async () => {
  const random = generator(11)
  for (const [ending, closed] of [["\n", true], ["\n", false], ["\r\n", true], ["\r\n", false]] as const) {
    const rows = Array.from({ length: 40 }, (_, index) => `  ${index}é𝒜 "x" `)
    const join = (lines: string[]) => lines.join(ending) + (closed && lines.length > 0 ? ending : "")
    const at = await checkoutWith({ "a.ts": join(rows) })
    const change = await SourceChange.open({ ...at, request: "r", files: ["a.ts"], create: [] })
    for (let round = 0; round < 200; round += 1) {
      const expected: string[] = []
      const pairs: Array<[string, string]> = []
      for (let at = 0; at < rows.length;) {
        const taken = rows.slice(at, at + random(3) + 1)
        at += taken.length
        // The last line of a file without a final break cannot simply vanish, because the break before it stays.
        const last = !closed && at === rows.length
        if (random(4) !== 0) expected.push(...taken)
        else {
          const next = Array.from({ length: last ? 1 + random(3) : random(4) }, () => `🧵${random(9)}`)
          expected.push(...next)
          pairs.splice(random(pairs.length + 1), 0, [taken.join("\n"), next.join("\n")])
        }
      }
      if (pairs.length === 0) continue
      const plan = change.plan(replyTo(change.prompt, [{ path: "a.ts", kind: "edit", pairs }]))
      expect(plan.files[0]?.after).toBe(sha256(join(expected)))
    }
  }
})

test("only ordinary source paths in one spelling can be approved", async () => {
  const at = await checkoutWith({ "src/a.ts": "a\n" })
  const open = (files: string[], create: string[]) => () => SourceChange.open({ ...at, request: "r", files, create })
  for (const path of [
    "", "/etc/a.ts", "../a.ts", "src/../a.ts", "./a.ts", "src//a.ts", "src/a.ts/", "src\\a.ts", "a:b.ts",
    ".github/a.ts", ".GIT/a.ts", "src/.env.ts", "．git/a.ts", "src/．hidden.ts", "NODE_MODULES/a.ts", "vendor/a.ts",
    "git~1/a.ts", "secrets/a.ts", "src/credentials.ts", "id_rsa.txt", "server.pem", "package.json", "bun.lock",
    "vite.config.ts", "build.rs", "AGENTS.md", "requirements-dev.txt", "Dockerfile", "run.sh", "logo.png",
    "src/cafe\u0301.ts", "src/a\u200b.ts", "src/a\0.ts", "src/\ud800.ts", "src/ a.ts", "src/a./b.ts",
    "packages/eliza/a.ts", "@elizaos/core.ts", "src/ElizaClient.ts", `${"d/".repeat(16)}a.ts`, `${"x".repeat(400)}.ts`
  ]) {
    expect([path, await refusal(open([], [path]))]).toEqual([path, "forbidden_path"])
  }
  const allowed = ["src/日本語.ts", "src/é.ts", "src/$post (1).tsx", "src/config.ts", "src/Elizabeth.ts", "notes.md"]
  expect(await refusal(open(["src/a.ts"], allowed))).toBe("accepted")
  expect(await refusal(open(["src/a.ts"], ["src/A.ts"]))).toBe("invalid_input")
  expect(await refusal(open(["src/a.ts", "src/a.ts"], []))).toBe("invalid_input")
  expect(await refusal(open([], []))).toBe("invalid_input")
  const many = Array.from({ length: CHANGE_LIMITS.paths + 1 }, (_, index) => `src/n${index}.ts`)
  expect(await refusal(open([], many))).toBe("invalid_input")
})

test("the first-run page tells people which files a model can use", async () => {
  const page = await readFile(new URL("../../protocol/FIRST-RUN.md", import.meta.url), "utf8")
  const told = page.split("## Files that models can use\n")[1]?.split("\n## ")[0] ?? ""
  const rows = told.split("\n").filter((line) => line.startsWith("| ")).slice(1).map((line) => line.split("|").slice(1, 3))
  const column = (at: number) => rows.map((row) => row[at] ?? "").join("\n")
  const can = column(0)
  const never = column(1)
  for (const [kind, name] of Object.entries({
    TypeScript: "a.ts", JavaScript: "a.js", Python: "a.py", Rust: "a.rs", Go: "a.go", Swift: "a.swift", Java: "a.java",
    Kotlin: "a.kt", "C,": "a.c", "C++": "a.cpp", "C#": "a.cs", Ruby: "a.rb", PHP: "a.php", SQL: "a.sql",
    HTML: "a.html", CSS: "a.css", Markdown: "a.md", "plain text": "a.txt"
  })) {
    expect(can).toContain(kind)
    expect([name, isSourcePath(`src/${name}`)]).toEqual([name, true])
  }
  for (const [kind, name] of Object.entries({
    JSON: "a.json", YAML: "a.yml", TOML: "a.toml", "lock files": "Cargo.lock", "`package.json`": "package.json",
    "Shell scripts": "a.sh", "`Dockerfile`": "Dockerfile", "project files": "a.csproj",
    "`vite.config.ts`": "vite.config.ts", "`build.rs`": "build.rs", "`setup.py`": "setup.py",
    "Hidden files": ".a.ts", images: "a.png", credentials: "credentials.ts"
  })) {
    expect(never).toContain(kind)
    expect([name, isSourcePath(`src/${name}`)]).toEqual([name, false])
  }
  const { fileBytes, paths, promptBytes } = CHANGE_LIMITS
  expect(told).toContain(`up to ${fileBytes / 1024} KiB`)
  expect(told).toContain(`room for ${paths} files and ${promptBytes / 1024 ** 2} MiB`)
})

test("links, special files and unsupported content never enter a prompt", async () => {
  const at = await checkoutWith({
    "src/a.ts": "a\n", "src/linked.ts": "b\n", "src/locked.ts": "c\n", "src/dir.ts/a.ts": "",
    "src/latin.ts": Uint8Array.of(0x63, 0xe9), "src/nul.ts": "a\0b",
    "src/large.ts": "x".repeat(CHANGE_LIMITS.fileBytes + 1),
    "src/key.ts": `-----BEGIN RSA ${"PRIVATE"} KEY-----`, "src/agent.ts": 'import "@elizaos/core"\n'
  })
  const file = (path: string) => join(at.workspace.checkout, path)
  await symlink("a.ts", file("src/soft.ts"))
  await symlink("nowhere", file("src/dangling.ts"))
  await symlink("src", file("alias"))
  await link(file("src/linked.ts"), file("src/hard.ts"))
  await chmod(file("src/locked.ts"), 0o444)
  expect(spawnSync("mkfifo", [file("src/pipe.ts")]).status).toBe(0)
  const cases: Array<[ChangeErrorCode, string[], string[]]> = [
    ["unsafe_file", ["src/soft.ts", "src/hard.ts", "src/pipe.ts", "src/dir.ts", "src/locked.ts", "src/gone.ts", "alias/a.ts"],
      ["src/a.ts", "src/dangling.ts", "missing/a.ts", "alias/new.ts", "src/a.ts/new.ts"]],
    ["unsupported_content", ["src/latin.ts", "src/nul.ts", "src/key.ts", "src/agent.ts"], []],
    ["too_large", ["src/large.ts"], []]
  ]
  for (const [code, files, create] of cases) {
    for (const path of files) {
      const open = () => SourceChange.open({ ...at, request: "r", files: [path], create: [] })
      expect([path, await refusal(open)]).toEqual([path, code])
    }
    for (const path of create) {
      const open = () => SourceChange.open({ ...at, request: "r", files: [], create: [path] })
      expect([path, await refusal(open)]).toEqual([path, code])
    }
  }
})

test("only the checkout that the host prepared is accepted", async () => {
  const at = await checkoutWith({ "a.ts": "a\n" })
  const other = await checkoutWith({ "a.ts": "a\n" })
  const open = (place: typeof at) => SourceChange.open({ ...place, request: "r", files: ["a.ts"], create: [] })
  expect(await refusal(() => open({ ...at, stateDir: other.stateDir }))).toBe("unsafe_checkout")
  expect(await refusal(() => open({ ...at, workspace: { ...at.workspace, project: root } }))).toBe("unsafe_checkout")
  await rm(join(other.workspace.checkout, ".git"))
  await mkdir(join(other.workspace.checkout, ".git"))
  expect(await refusal(() => open(other))).toBe("unsafe_checkout")

  const change = await open(at)
  const plan = change.plan(replyTo(change.prompt, [{ path: "a.ts", kind: "replace", content: "b\n" }]))
  await rename(at.workspace.checkout, `${at.workspace.checkout}-old`)
  await cp(`${at.workspace.checkout}-old`, at.workspace.checkout, { recursive: true })
  expect(await refusal(() => change.apply(plan))).toBe("unsafe_checkout")
  expect(await readFile(join(at.workspace.checkout, "a.ts"), "utf8")).toBe("a\n")
})

test("a reply that breaks any rule is refused as a whole", async () => {
  const at = await checkoutWith({ "src/a.ts": "one\ntwo\ntwo\nthree\n", "src/b.ts": "b\n" })
  const change = await SourceChange.open({ ...at, request: "r", files: ["src/a.ts", "src/b.ts"], create: ["src/c.ts"] })
  const before = await contents(at.workspace.checkout)
  const good: Part = { path: "src/b.ts", kind: "replace", content: "ok\n" }
  const reply = (...parts: Part[]) => replyTo(change.prompt, parts)
  const whole = (extra: { path?: string; content?: string }) => reply(good, { path: "src/a.ts", kind: "replace", content: "x", ...extra })
  const made = (extra: { path?: string; content?: string }) => reply(good, { path: "src/c.ts", kind: "create", content: "x", ...extra })
  const edit = (...pairs: Array<[string, string]>) => reply(good, { path: "src/a.ts", kind: "edit", pairs })
  const { mark } = marksOf(change.prompt)
  const line = (rest: string) => `@@@ ${mark} ${rest}\n`
  const without = (rest: string, text = reply(good)) => text.replace(line(rest), "")
  expect(await refusal(() => change.plan(reply(good)))).toBe("accepted")

  const cases: Array<[ChangeErrorCode, string[]]> = [
    ["bad_reply", [
      "", "Done.", '{"version":1,"edits":[]}', without("end"), reply(good).slice(0, -3), without(`change ${change.brief}`),
      `${line(`change ${change.brief}`)}${reply(good)}`, reply(good).replace("ok", "\ud800"), reply(good, good),
      reply(good).replace(`@@@ ${mark} replace`, `@@@ ${mark} delete`), reply(good).replace(`@@@ ${mark} replace`, `@@@ ${mark}replace`),
      reply(good).replace(' "src/b.ts"', ""), reply(good).replace('"src/b.ts"', '"src/b.ts'), reply(good).replace('"src/b.ts"', '"src/b.ts" 0755'),
      reply(good).replace(line("end"), `${line("new")}x\n${line("end")}`), reply(good).replace(line("end"), line("end now")),
      reply(good).replace(line('replace "src/b.ts"'), `stray\n${line('replace "src/b.ts"')}`),
      edit(), edit(["absent", ""]), edit(["two", "2"]), edit(["", "x"]), edit(["tw", "x"]), edit([" one", "x"]),
      edit(["one\ntwo", "1"], ["two\ntwo", ""]), without("new", edit(["one", "1"])), without("old", edit(["one", "1"])),
      edit(["one", "1"]).replace(line("old"), `stray\n${line("old")}`)
    ]],
    ["stale_base", [reply(good).replace(change.brief, sha256("other"))]],
    ["out_of_scope", [
      whole({ path: "src/A.ts" }), whole({ path: "../a.ts" }), whole({ path: "src/c.ts" }), whole({ path: "__proto__" }),
      made({ path: "src/a.ts" }), made({ path: "src/d.ts" }), made({ path: "package.json" })
    ]],
    ["no_change", [reply(), whole({ content: "one\ntwo\ntwo\nthree\n" }), edit(["one", "one"])]],
    ["unsupported_content", [whole({ content: "\0" }), made({ content: 'import "@elizaos/core"' })]],
    ["too_large", [" ".repeat(CHANGE_LIMITS.replyBytes + 1), made({ content: "é".repeat(CHANGE_LIMITS.fileBytes / 2 + 1) })]]
  ]
  for (const [code, replies] of cases) {
    for (const text of replies) {
      expect([text.slice(0, 400), await refusal(() => change.plan(text))]).toEqual([text.slice(0, 400), code])
    }
  }
  expect(await contents(at.workspace.checkout)).toEqual(before)
})

test("damaged replies never leave the scope or change a byte", async () => {
  const at = await checkoutWith({ "src/a.ts": "one\ntwo\n", "src/b.ts": "é\n" })
  const scope = ["src/a.ts", "src/b.ts", "src/c.ts"]
  const change = await SourceChange.open({ ...at, request: "r", files: scope.slice(0, 2), create: scope.slice(2) })
  const before = await contents(at.workspace.checkout)
  const valid = replyTo(change.prompt, [
    { path: "src/a.ts", kind: "edit", pairs: [["two", "é"]] },
    { path: "src/b.ts", kind: "replace", content: "🧵\n" },
    { path: "src/c.ts", kind: "create", content: "" }
  ])
  const { mark } = marksOf(change.prompt)
  const verbs = ["change", "edit", "create", "replace", "old", "new", "end"].map((verb) => `\n@@@ ${mark} ${verb}`)
  const pieces = ["\n", "\r", '"', "\\", "@@@", ` ${mark}`, "\0", "../", "/etc/a.ts", "🧵", "```", " ", ...verbs]
  const random = generator(7)
  let refused = 0
  for (let round = 0; round < 6_000; round += 1) {
    let reply = valid
    for (let left = random(3) + 1; left > 0; left -= 1) {
      const from = random(reply.length + 1)
      const cut = random(3) === 0 ? random(60) : random(2)
      reply = reply.slice(0, from) + (pieces[random(pieces.length)] ?? "") + reply.slice(from + cut)
    }
    if ((await refusal(() => change.plan(reply))) !== "accepted") refused += 1
    else for (const { path } of change.plan(reply).files) expect(scope).toContain(path)
  }
  expect(refused).toBeGreaterThan(3_000)
  expect(refused).toBeLessThan(6_000)
  expect(await contents(at.workspace.checkout)).toEqual(before)
})

test("anything that moved after the prompt stops the whole plan", async () => {
  const disturbances: Array<[ChangeErrorCode, (checkout: string) => Promise<void>]> = [
    ["stale_base", (checkout) => writeFile(join(checkout, "src/a.ts"), "mine\n")],
    ["stale_base", (checkout) => writeFile(join(checkout, "src/context.ts"), "moved\n")],
    ["stale_base", (checkout) => chmod(join(checkout, "src/a.ts"), 0o755)],
    ["unsafe_file", (checkout) => writeFile(join(checkout, "src/new.ts"), "mine\n")],
    ["unsafe_file", (checkout) => rm(join(checkout, "src/context.ts"))]
  ]
  for (const [code, disturb] of disturbances) {
    const at = await checkoutWith({ "src/a.ts": "a\n", "src/context.ts": "c\n" })
    const { checkout } = at.workspace
    const files = ["src/a.ts", "src/context.ts"]
    const change = await SourceChange.open({ ...at, request: "r", files, create: ["src/new.ts"] })
    const plan = change.plan(replyTo(change.prompt, [
      { path: "src/a.ts", kind: "replace", content: "b\n" },
      { path: "src/new.ts", kind: "create", content: "new\n" }
    ]))
    await disturb(checkout)
    const before = await contents(checkout)
    expect(await refusal(() => change.apply(plan))).toBe(code)
    expect(await contents(checkout)).toEqual(before)
    expect(await readdir(join(at.stateDir, "scratch"))).toEqual([])
  }
})

// The superuser ignores directory permissions, so this failure cannot be produced as root.
test.skipIf(process.getuid?.() === 0)("a write that fails midway reports what is on disk", async () => {
  const at = await checkoutWith({ "lib/a.ts": "a\n", "src/b.ts": "b\n" })
  const change = await SourceChange.open({ ...at, request: "r", files: ["lib/a.ts", "src/b.ts"], create: ["src/c.ts"] })
  const plan = change.plan(replyTo(change.prompt, [
    { path: "src/c.ts", kind: "create", content: "c\n" },
    { path: "src/b.ts", kind: "replace", content: "B\n" },
    { path: "lib/a.ts", kind: "replace", content: "A\n" }
  ]))
  const locked = join(at.workspace.checkout, "src")
  await chmod(locked, 0o555)
  const outcome = await change.apply(plan)
  await chmod(locked, 0o755)
  expect(outcome).toMatchObject({
    kind: "incomplete",
    files: [
      { path: "lib/a.ts", state: "after" },
      { path: "src/b.ts", state: "before" },
      { path: "src/c.ts", state: "before" }
    ]
  })
  expect(await readFile(join(at.workspace.checkout, "lib/a.ts"), "utf8")).toBe("A\n")
  expect(await readFile(join(locked, "b.ts"), "utf8")).toBe("b\n")
  const [staging = ""] = await readdir(join(at.stateDir, "scratch"))
  expect((await readdir(join(at.stateDir, "scratch", staging))).sort()).toEqual(["1", "2"])
})

test("a folder grant lets the reply name new source files and nothing else", async () => {
  const { stateDir, workspace } = await checkoutWith({ "src/a.ts": "one\n", "src/data.json": "{}\n", "docs/x.md": "x\n" })
  const open = (createIn: readonly string[]) =>
    SourceChange.open({ workspace, stateDir, request: "Add a helper", files: ["src/a.ts"], create: [], createIn })
  for (const folder of ["src", "/src/", "../", "src//", ".git/", "node_modules/", ""]) {
    expect(await refusal(() => open([folder]))).toBe("forbidden_path")
  }

  const change = await open(["src/"])
  expect(change.prompt).toContain('any new source file in an existing folder under "src/"')
  const create = (path: string) => change.plan(replyTo(change.prompt, [{ path, kind: "create", content: "new\n" }]))
  for (const path of ["docs/y.md", "src/a.ts", "src/.env", "src/secrets.ts", "src/../b.ts", "src/data.json", "src/build.rs"]) {
    expect(await refusal(() => create(path))).toBe("out_of_scope")
  }
  // The folder must exist. A missing one is found before anything is written.
  expect(await refusal(async () => (await open(["src/"])).apply(create("src/deep/b.ts")))).toBe("unknown_plan")
  expect((await change.apply(create("src/b.ts"))).kind).toBe("applied")
  expect(await readFile(join(workspace.checkout, "src/b.ts"), "utf8")).toBe("new\n")

  const second = await open(["src/"])
  const reply = (path: string) => replyTo(second.prompt, [{ path, kind: "create", content: "again\n" }])
  // The file appeared after the prompt was written, so it is never replaced.
  expect(await refusal(() => second.apply(second.plan(reply("src/b.ts"))))).toBe("unsafe_file")
  const third = await open(["./"])
  const missing = third.plan(replyTo(third.prompt, [{ path: "src/deep/c.ts", kind: "create", content: "c\n" }]))
  expect(await refusal(() => third.apply(missing))).toBe("unsafe_file")
  expect(await readFile(join(workspace.checkout, "src/b.ts"), "utf8")).toBe("new\n")
})

/** Lays out the files of an earlier change in a folder of their own, as an export of its sealed tree does. */
async function earlierWith(files: Record<string, readonly [change: string, text: string]>): Promise<EarlierChange> {
  const folder = await mkdtemp(join(root, "earlier-"))
  for (const [path, [, text]] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await writeFile(join(folder, path), text)
  }
  return { folder, files: Object.entries(files).map(([path, [change]]) => ({ change, path })) }
}

const START = { "src/a.ts": "a\n", "src/b.ts": "\ufeffone\r\ntwo", "src/c.ts": "c\n" }
const EARLIER = {
  "src/a.ts": ["modified", "a\nmore\n"], "src/b.ts": ["modified", "\ufeffone\r\n2"], "src/new.ts": ["added", "new\n"]
} as const

test("a change on top of an earlier one edits its text and is planned from the starting content", async () => {
  const at = await checkoutWith(START)
  const file = (path: string) => join(at.workspace.checkout, path)
  await chmod(file("src/a.ts"), 0o755)
  const scope = { ...at, request: "r", files: Object.keys(START), create: ["src/new.ts", "src/next.ts"] }
  const earlier = await earlierWith(EARLIER)
  const change = await SourceChange.open({ ...scope, earlier })
  // Everything was read above, so nothing depends on this folder any more.
  await rm(earlier.folder, { recursive: true })
  const { brief, prompt } = change
  const current = { ...START, ...Object.fromEntries(Object.entries(EARLIER).map(([path, [, text]]) => [path, text])) }
  expect(prompt).toContain(Object.entries(current).map(([path, text]) =>
    `FILE "${path}"\nBEGIN ${brief}\n${text}\nEND ${brief}\n`).join(""))
  // The earlier change made one of the new files already, so only the other one can still be created.
  expect(prompt).toContain('\nNEW FILES\n"src/next.ts"\n\nCURRENT FILES\n')
  expect((await SourceChange.open(scope)).brief).not.toBe(brief)

  const planned = (...parts: Part[]) => change.plan(replyTo(prompt, parts)).files
    .map(({ after, before, kind, path }) => [path, kind, before, after])
  const kept = (["src/a.ts", "src/b.ts"] as const).map((path) => [path, "modified", sha256(START[path]), sha256(EARLIER[path][1])])
  const newer: Part = { path: "src/new.ts", kind: "edit", pairs: [["new", "newer"]] }
  expect(planned(newer)).toEqual([...kept, ["src/new.ts", "created", null, sha256("newer\n")]])
  expect(planned({ path: "src/next.ts", kind: "create", content: "next\n" })).toEqual([
    ...kept, ["src/new.ts", "created", null, sha256("new\n")], ["src/next.ts", "created", null, sha256("next\n")]
  ])
  // A file with its starting bytes is no longer part of the change.
  expect(planned({ path: "src/b.ts", kind: "edit", pairs: [["2", "two"]] }, newer).map(([path]) => path)).toEqual(["src/a.ts", "src/new.ts"])

  expect((await change.apply(change.plan(replyTo(prompt, [newer])))).kind).toBe("applied")
  const written = { ...current, "src/new.ts": "newer\n" }
  for (const [path, text] of Object.entries(written)) expect((await readFile(file(path))).equals(Buffer.from(text)), path).toBe(true)
  expect((await lstat(file("src/a.ts"))).mode & 0o777).toBe(0o755)
  expect((await lstat(file("src/new.ts"))).mode & 0o777).toBe(0o644)
  expect(await readdir(join(at.stateDir, "scratch"))).toEqual([])
})

test("a reply on top of an earlier change has to add something and cannot make its files again", async () => {
  const at = await checkoutWith(START)
  const scope = { ...at, request: "r", files: Object.keys(START), create: ["src/new.ts"], createIn: ["src/"] }
  const change = await SourceChange.open({ ...scope, earlier: await earlierWith(EARLIER) })
  const cases: Array<[ChangeErrorCode, Part[]]> = [
    ["no_change", []],
    ["no_change", [{ path: "src/a.ts", kind: "replace", content: "a\nmore\n" }]],
    ["out_of_scope", [{ path: "src/new.ts", kind: "create", content: "again\n" }]],
    ["out_of_scope", [{ path: "docs/a.md", kind: "create", content: "x\n" }]],
    // This line stood in the starting text, and the earlier change has replaced it.
    ["bad_reply", [{ path: "src/b.ts", kind: "edit", pairs: [["two", "three"]] }]]
  ]
  for (const [code, parts] of cases) {
    expect([parts, await refusal(() => change.plan(replyTo(change.prompt, parts)))]).toEqual([parts, code])
  }

  // Taking back everything leaves no change, and the person still reads why.
  const only = await SourceChange.open({ ...scope, earlier: await earlierWith({ "src/a.ts": EARLIER["src/a.ts"] }) })
  const undone = replyTo(only.prompt, [{ path: "src/a.ts", kind: "replace", content: "a\n" }], "It is as before.")
  const error = await Promise.resolve().then(() => only.plan(undone)).catch((thrown) => thrown)
  expect(error).toMatchObject({ code: "no_change", note: "It is as before." })
})

test("an earlier change outside the scope, or one that does not fit the checkout, is never continued", async () => {
  const at = await checkoutWith(START)
  const scope = { ...at, request: "r", files: Object.keys(START), create: ["src/new.ts"] }
  const cases: Array<[ChangeErrorCode, Parameters<typeof earlierWith>[0]]> = [
    // The folder still holds this file, so the list describes some other change. See delete-file.test.ts.
    ["out_of_scope", { "src/c.ts": ["deleted", ""] }],
    ["out_of_scope", { "src/c.ts": ["retyped", "x\n"] }],
    ["out_of_scope", { "src/other.ts": ["added", "x\n"] }],
    ["out_of_scope", { "src/other.ts": ["modified", "x\n"] }],
    ["invalid_input", { "src/c.ts": ["added", "x\n"] }],
    ["forbidden_path", { "src/build.rs": ["added", "x\n"] }],
    ["unsupported_content", { "src/c.ts": ["modified", "a\0"] }],
    ["too_large", { "src/c.ts": ["modified", "x".repeat(CHANGE_LIMITS.fileBytes + 1)] }]
  ]
  for (const [code, files] of cases) {
    const earlier = await earlierWith(files)
    expect([files, await refusal(() => SourceChange.open({ ...scope, earlier }))]).toEqual([files, code])
  }
  const lost = await earlierWith(EARLIER)
  await rm(join(lost.folder, "src/b.ts"))
  expect(await refusal(() => SourceChange.open({ ...scope, earlier: lost }))).toBe("unsafe_file")

  // The checkout must hold the starting content until the first write, also for files that only the earlier change touched.
  for (const [code, path] of [["stale_base", "src/b.ts"], ["unsafe_file", "src/new.ts"]] as const) {
    const moved = await checkoutWith(START)
    const change = await SourceChange.open({ ...scope, ...moved, earlier: await earlierWith(EARLIER) })
    const plan = change.plan(replyTo(change.prompt, [{ path: "src/c.ts", kind: "replace", content: "C\n" }]))
    await writeFile(join(moved.workspace.checkout, path), "mine\n")
    const before = await contents(moved.workspace.checkout)
    expect(await refusal(() => change.apply(plan))).toBe(code)
    expect(await contents(moved.workspace.checkout)).toEqual(before)
  }
  await writeFile(join(at.workspace.checkout, "src/new.ts"), "mine\n")
  expect(await refusal(async () => SourceChange.open({ ...scope, earlier: await earlierWith(EARLIER) }))).toBe("unsafe_file")
})

const whole = (content: string): Part => ({ path: "a.ts", kind: "replace", content })
const swap = (before: string, after: string): Part => ({ path: "a.ts", kind: "edit", pairs: [[before, after]] })

/** What a part makes of a file that an earlier change may have left in another state than the starting commit. */
async function rewritten(start: string, current: string, part: Part): Promise<string> {
  const at = await checkoutWith({ "a.ts": start, "b.ts": "b\n" })
  const earlier = current === start ? undefined : await earlierWith({ "a.ts": ["modified", current] })
  const change = await SourceChange.open({ ...at, request: "r", files: ["a.ts", "b.ts"], create: [], earlier })
  // The other file keeps the plan alive when this one gets its starting bytes back.
  const other: Part = { path: "b.ts", kind: "replace", content: "B\n" }
  const plan = change.plan(replyTo(change.prompt, [part, other]))
  expect((await change.apply(plan)).kind).toBe("applied")
  const text = (await readFile(join(at.workspace.checkout, "a.ts"))).toString()
  expect(plan.files.some(({ path }) => path === "a.ts")).toBe(text !== start)
  return text
}

test("new lines take the line breaks of the file, and its end stays as it was", async () => {
  const cases: Array<[text: string, part: Part, after: string]> = [
    // An open last line has no break of its own to copy.
    ["a\r\nb", swap("b", "b\nc"), "a\r\nb\r\nc"],
    ["a\r\nb\r\nc", swap("b\nc", "x\ny\nz"), "a\r\nx\r\ny\r\nz"],
    ["a\nb", swap("b", "b\nc"), "a\nb\nc"],
    ["b", swap("b", "b\nc"), "b\nc"],
    // With both kinds in one file, the nearest line decides.
    ["\ufeffa\r\nb\nc", swap("c", "c\nd"), "\ufeffa\r\nb\nc\nd"],
    ["a\nb\r\nc", swap("c", "c\nd"), "a\nb\r\nc\r\nd"],
    ["a\nb\r\nc\n", swap("b", "x\ny"), "a\nx\r\ny\r\nc\n"],
    // A blank line after an open last line is the way to ask for the missing break.
    ["a\r\nb", swap("b", "b\n\n"), "a\r\nb\r\n"],
    ["a\r\nb", swap("b", ""), "a\r\n"],
    // A whole file has one kind of line break and ends like the file that it replaces.
    ["a\r\nb", whole("x\ny\n"), "x\r\ny"],
    ["a\nb", whole("x\n\n\n"), "x"],
    ["a\r\nb\r\n", whole("x\ny"), "x\r\ny\r\n"],
    ["a\nb\r\nc\n", whole("x\ny\n"), "x\r\ny\r\n"],
    ["a\n\n\n", whole("a\n"), "a\n"],
    ["a", whole(""), ""],
    // The prompt shows the byte order mark, and a model may copy it or leave it out.
    ["\ufeffa\r\n", whole("x\ny\n"), "\ufeffx\r\ny\r\n"],
    ["\ufeffa\r\n", whole("\ufeffx\ny\n"), "\ufeffx\r\ny\r\n"],
    ["\ufeffa\r\nb", whole(""), "\ufeff"],
    // A file that starts empty has no style.
    ["", whole("x\ny"), "x\ny\n"],
    ["\ufeff", whole("x"), "\ufeffx\n"]
  ]
  for (const [text, part, after] of cases) {
    expect([text, part, await rewritten(text, text, part)]).toEqual([text, part, after])
  }
})

test("a later turn still knows the style and the bytes of the starting commit", async () => {
  const cases: Array<[start: string, current: string, part: Part, after: string]> = [
    // An emptied file and a single open line do not show the line breaks any more.
    ["a\r\nb\r\n", "", whole("x\ny\n"), "x\r\ny\r\n"],
    ["\ufeffa\r\nb", "\ufeff", whole("x\ny\n"), "\ufeffx\r\ny"],
    ["a\nb\n", "", whole("x\ny\n"), "x\ny\n"],
    ["a\r\nb", "b", swap("b", "b\nc"), "b\r\nc"],
    ["a\r\nb", "x", whole("x\ny\n"), "x\r\ny"],
    // All starting lines are back, and so are the starting bytes.
    ["a\nb", "x\n", whole("a\nb\n"), "a\nb"],
    ["\ufeffa\r\nb", "\ufeff", whole("\ufeffa\nb\n"), "\ufeffa\r\nb"],
    ["a\r\nb\nc", "x\r\n", whole("a\nb\nc\n"), "a\r\nb\nc"],
    ["a\r\n\n\n", "x\r\n", whole("a\n\n\n"), "a\r\n\n\n"],
    ["a\nb", "a\nb\n", whole("a\nb\n"), "a\nb"],
    ["a\nb\r\nc\n", "x\r\nb\r\nc\r\n", swap("x", "a"), "a\nb\r\nc\n"],
    ["a\r\nb\nc\n", "a\r\nz\n", swap("z", "b\nc"), "a\r\nb\nc\n"],
    ["a", "a\nb", swap("b", ""), "a"],
    ["a\nb", "a\n", swap("a", "a\nb"), "a\nb"],
    // An earlier turn added the last break, and this reply says nothing about the last line.
    ["a\nb", "x\nb\n", swap("x", "a"), "a\nb\n"],
    ["a\nb", "a\nb\n", swap("b", "c"), "a\nc\n"]
  ]
  for (const [start, current, part, after] of cases) {
    expect([start, current, part, await rewritten(start, current, part)]).toEqual([start, current, part, after])
  }
})

test("an exact copy of the current file is no change, whatever its line breaks are", async () => {
  const cases: Array<[start: string, current: string, copy: string]> = [
    ["a\nb", "a\nb", "a\nb\n"],
    ["\ufeffa\r\nb\n\n", "\ufeffa\r\nb\n\n", "\ufeffa\nb\n\n"],
    ["z\n", "a\r\nb\n\n", "a\nb\n\n"]
  ]
  for (const [start, current, copy] of cases) {
    expect([start, current, await refusal(() => rewritten(start, current, whole(copy)))]).toEqual([start, current, "no_change"])
  }
})
