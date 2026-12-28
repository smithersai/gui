import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CHANGE_LIMITS, ChangeError, SourceChange } from "../src/changes.ts"
import type { ChangeErrorCode } from "../src/changes.ts"
import { GitWorkspaces } from "../src/git.ts"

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
  const reply = JSON.stringify({
    version: 1,
    brief: change.brief,
    edits: [
      {
        path: "src/slug.ts", kind: "edit", base: sha256(original),
        changes: [{ old: "text.toLowerCase", new: "text.trim().toLowerCase" }]
      },
      { path: "src/café.ts", kind: "create", content: 'export const café = "☕"\n' }
    ]
  }, null, 2)
  const outcome = await change.apply(change.plan(`\n${reply}\n`))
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
    `FILE "${path}" base ${sha256(body)}\nBEGIN ${brief}\n${body}\nEND ${brief}`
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
  const changes = [
    { old: "3", new: "4" },
    { old: "'𝒜'", new: "'🧵'" },
    { old: "const b = 'é'\r\n", new: "" }
  ]
  const edits = [
    { path: "src/cli.ts", kind: "replace", base: sha256("old\n"), content: "" },
    { path: "src/long.ts", kind: "edit", base: sha256(long), changes },
    { path: "src/[id].tsx", kind: "create", content: "" },
    { path: "docs/empty.md", kind: "replace", base: sha256(""), content: "# Now\n" }
  ]
  const plan = change.plan(JSON.stringify({ version: 1, brief: change.brief, edits }))
  changes.reverse()
  expect(change.plan(JSON.stringify({ edits: edits.toReversed(), brief: change.brief, version: 1 }))).toEqual(plan)
  expect(await refusal(() => change.apply({ ...plan }))).toBe("unknown_plan")

  expect(await change.apply(plan)).toEqual({ kind: "applied", files: plan.files })
  expect(plan.files.map(({ path, kind }) => [path, kind])).toEqual([
    ["docs/empty.md", "modified"], ["src/[id].tsx", "created"], ["src/cli.ts", "modified"], ["src/long.ts", "modified"]
  ])
  expect(await readFile(file("src/long.ts"), "utf8")).toBe("\ufeffconst a = '🧵'\r\nconst c = 4\r\n")
  expect(await readFile(file("docs/empty.md"), "utf8")).toBe("# Now\n")
  expect(await readFile(file("src/same.ts"), "utf8")).toBe("same\n")
  expect((await lstat(file("src/cli.ts"))).mode & 0o777).toBe(0o755)
  expect((await lstat(file("src/[id].tsx"))).mode & 0o777).toBe(0o644)
  expect(await readdir(join(at.stateDir, "scratch"))).toEqual([])
  expect(await refusal(() => change.apply(plan))).toBe("already_used")
})

test("random edits in any order match a direct construction", async () => {
  const tokens = Array.from({ length: 40 }, (_, index) => `<${index}é𝒜>`)
  const text = tokens.join("")
  const at = await checkoutWith({ "a.ts": text })
  const change = await SourceChange.open({ ...at, request: "r", files: ["a.ts"], create: [] })
  const random = generator(11)
  for (let round = 0; round < 300; round += 1) {
    const expected = [...tokens]
    const changes: Array<{ old: string; new: string }> = []
    for (let left = random(12) + 1; left > 0; left -= 1) {
      const index = random(tokens.length)
      const old = tokens[index]
      if (old === undefined || expected[index] !== old) continue
      const next = "🧵\n".repeat(random(3))
      expected[index] = next
      changes.splice(random(changes.length + 1), 0, { old, new: next })
    }
    const edits = [{ path: "a.ts", kind: "edit", base: sha256(text), changes }]
    const plan = change.plan(JSON.stringify({ version: 1, brief: change.brief, edits }))
    expect(plan.files[0]?.after).toBe(sha256(expected.join("")))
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
  const edits = [{ path: "a.ts", kind: "replace", base: sha256("a\n"), content: "b\n" }]
  const plan = change.plan(JSON.stringify({ version: 1, brief: change.brief, edits }))
  await rename(at.workspace.checkout, `${at.workspace.checkout}-old`)
  await cp(`${at.workspace.checkout}-old`, at.workspace.checkout, { recursive: true })
  expect(await refusal(() => change.apply(plan))).toBe("unsafe_checkout")
  expect(await readFile(join(at.workspace.checkout, "a.ts"), "utf8")).toBe("a\n")
})

test("a reply that breaks any rule is refused as a whole", async () => {
  const at = await checkoutWith({ "src/a.ts": "one two two\n", "src/b.ts": "b\n" })
  const change = await SourceChange.open({ ...at, request: "r", files: ["src/a.ts", "src/b.ts"], create: ["src/c.ts"] })
  const before = await contents(at.workspace.checkout)
  const base = sha256("one two two\n")
  const good = { path: "src/b.ts", kind: "replace", base: sha256("b\n"), content: "ok\n" }
  const reply = (...edits: unknown[]) => JSON.stringify({ version: 1, brief: change.brief, edits })
  const whole = (extra: object) => reply(good, { path: "src/a.ts", kind: "replace", base, content: "x", ...extra })
  const made = (extra: object) => reply(good, { path: "src/c.ts", kind: "create", content: "x", ...extra })
  const edit = (...changes: unknown[]) => reply(good, { path: "src/a.ts", kind: "edit", base, changes })
  expect(await refusal(() => change.plan(reply(good)))).toBe("accepted")

  const cases: Array<[ChangeErrorCode, string[]]> = [
    ["bad_reply", [
      "", "null", "[]", "{}", `\`\`\`json\n${reply(good)}\n\`\`\``, `Done. ${reply(good)}`, `${reply(good)}}`,
      `\ufeff${reply(good)}`, "[".repeat(50_000), reply(good).replace("ok", "\\ud800"), reply(good, good), reply([good]),
      reply(good).replace('"version":1', '"version":2,"version":1'), reply(good).replace('"version":1', '"version":2'),
      reply(good).replace('"content"', '"content":"no","content"'), JSON.stringify({ brief: change.brief, edits: [good] }),
      whole({ mode: "100755" }), whole({ kind: "delete" }), whole({ content: null }), whole({ path: 1 }),
      made({ base: null }), edit({ old: "absent", new: "" }), edit({ old: "two", new: "2" }), edit({ old: "", new: "x" }),
      edit({ old: "one", new: "1" }, { old: "e t", new: "" }), edit({ old: "one", new: "1", all: true })
    ]],
    ["stale_base", [whole({ base: sha256("other") }), reply(good).replace(change.brief, sha256("other"))]],
    ["out_of_scope", [
      whole({ path: "src/A.ts" }), whole({ path: "../a.ts" }), whole({ path: "src/c.ts" }), whole({ path: "__proto__" }),
      made({ path: "src/a.ts" }), made({ path: "src/d.ts" }), made({ path: "package.json" })
    ]],
    ["no_change", [reply(), whole({ content: "one two two\n" }), edit(), edit({ old: "one", new: "one" })]],
    ["unsupported_content", [whole({ content: "\0" }), made({ content: 'import "@elizaos/core"' })]],
    ["too_large", [" ".repeat(CHANGE_LIMITS.replyBytes + 1), made({ content: "é".repeat(CHANGE_LIMITS.fileBytes / 2 + 1) })]]
  ]
  for (const [code, replies] of cases) {
    for (const text of replies) {
      expect([text.slice(0, 300), await refusal(() => change.plan(text))]).toEqual([text.slice(0, 300), code])
    }
  }
  expect(await contents(at.workspace.checkout)).toEqual(before)
})

test("damaged replies never leave the scope or change a byte", async () => {
  const at = await checkoutWith({ "src/a.ts": "one\ntwo\n", "src/b.ts": "é\n" })
  const scope = ["src/a.ts", "src/b.ts", "src/c.ts"]
  const change = await SourceChange.open({ ...at, request: "r", files: scope.slice(0, 2), create: scope.slice(2) })
  const before = await contents(at.workspace.checkout)
  const valid = JSON.stringify({
    version: 1,
    brief: change.brief,
    edits: [
      { path: "src/a.ts", kind: "edit", base: sha256("one\ntwo\n"), changes: [{ old: "two", new: "é" }] },
      { path: "src/b.ts", kind: "replace", base: sha256("é\n"), content: "🧵\n" },
      { path: "src/c.ts", kind: "create", content: "" }
    ]
  })
  const pieces = ['"', "\\", "{", "}", "[", "]", ",", ":", "null", "\\ud800", "\0", "../", "🧵", '"mode":7,', "1e999", "```"]
  const random = generator(7)
  let refused = 0
  for (let round = 0; round < 4_000; round += 1) {
    let reply = valid
    for (let left = random(3) + 1; left > 0; left -= 1) {
      const from = random(reply.length + 1)
      const cut = random(3) === 0 ? random(40) : random(2)
      reply = reply.slice(0, from) + (pieces[random(pieces.length)] ?? "") + reply.slice(from + cut)
    }
    if ((await refusal(() => change.plan(reply))) !== "accepted") refused += 1
    else for (const { path } of change.plan(reply).files) expect(scope).toContain(path)
  }
  expect(refused).toBeGreaterThan(3_000)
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
    const edits = [
      { path: "src/a.ts", kind: "replace", base: sha256("a\n"), content: "b\n" },
      { path: "src/new.ts", kind: "create", content: "new\n" }
    ]
    const plan = change.plan(JSON.stringify({ version: 1, brief: change.brief, edits }))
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
  const edits = [
    { path: "src/c.ts", kind: "create", content: "c\n" },
    { path: "src/b.ts", kind: "replace", base: sha256("b\n"), content: "B\n" },
    { path: "lib/a.ts", kind: "replace", base: sha256("a\n"), content: "A\n" }
  ]
  const plan = change.plan(JSON.stringify({ version: 1, brief: change.brief, edits }))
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
  const create = (path: string) => change.plan(JSON.stringify({
    version: 1, brief: change.brief, edits: [{ path, kind: "create", content: "new\n" }]
  }))
  for (const path of ["docs/y.md", "src/a.ts", "src/.env", "src/secrets.ts", "src/../b.ts", "src/data.json", "src/build.rs"]) {
    expect(await refusal(() => create(path))).toBe("out_of_scope")
  }
  // The folder must exist. A missing one is found before anything is written.
  expect(await refusal(async () => (await open(["src/"])).apply(create("src/deep/b.ts")))).toBe("unknown_plan")
  expect((await change.apply(create("src/b.ts"))).kind).toBe("applied")
  expect(await readFile(join(workspace.checkout, "src/b.ts"), "utf8")).toBe("new\n")

  const second = await open(["src/"])
  const reply = (path: string) => JSON.stringify({
    version: 1, brief: second.brief, edits: [{ path, kind: "create", content: "again\n" }]
  })
  // The file appeared after the prompt was written, so it is never replaced.
  expect(await refusal(() => second.apply(second.plan(reply("src/b.ts"))))).toBe("unsafe_file")
  const third = await open(["./"])
  const missing = third.plan(JSON.stringify({
    version: 1, brief: third.brief, edits: [{ path: "src/deep/c.ts", kind: "create", content: "c\n" }]
  }))
  expect(await refusal(() => third.apply(missing))).toBe("unsafe_file")
  expect(await readFile(join(workspace.checkout, "src/b.ts"), "utf8")).toBe("new\n")
})
