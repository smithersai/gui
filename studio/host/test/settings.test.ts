import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { connectClient } from "../src/app.ts"
import { NEON_ROUTE } from "../src/neon.ts"
import { MAX_SETTINGS_BYTES, type ModelSettings, parseSettings, readSettings, SettingsError } from "../src/settings.ts"

const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-settings-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const orchard = join(root, "orchard")
mkdirSync(orchard)

type Json = Record<string, unknown>
const repository = (changes: Json = {}): Json => ({ id: "orchard", name: "Orchard", path: orchard, folders: ["src/"], ...changes })
const model = (changes: Json = {}): Json => ({
  id: "opus", name: "Claude Opus", role: "build", family: "opus", model: "claude-opus-5-6", effort: "xhigh",
  account: "Personal Max", client: { kind: "claude-max", program: "/usr/bin/false", login: "ada@example.invalid" },
  confirmed: ["account-names-login", "plan-covers-use", "extra-usage-off", "single-profile"], ...changes
})
const settings = (changes: Json = {}): Json => ({
  version: 1, author: { name: "Ada", email: "ada@example.invalid" }, repositories: [repository()], models: [model()], ...changes
})
function problem(value: unknown): string {
  try {
    parseSettings(value)
  } catch (error) {
    if (error instanceof SettingsError) return error.message
    throw error
  }
  return "accepted"
}

test("a small file gets safe defaults and nothing more", () => {
  const found = parseSettings(settings())
  expect(found).toMatchObject({ checks: [], reviewer: null, agents: [], port: null })
  expect(found.repositories).toEqual([{ id: "orchard", name: "Orchard", path: orchard, folders: ["src/"], files: [], create: [], checks: [] }])
  expect(found.models[0]).toMatchObject({
    unconfirmed: [], route: { id: "opus", provider: "anthropic", family: "opus", account: "Personal Max", effort: "xhigh" }
  })
})

test("a model names each confirmation that is still missing", () => {
  const partial = parseSettings(settings({ models: [model({ confirmed: ["extra-usage-off"] })] }))
  expect(partial.models[0]?.unconfirmed).toEqual(["account-names-login", "plan-covers-use", "single-profile"])
  const codex = { kind: "codex-chatgpt", program: "/usr/bin/false", profile: "/var/empty" }
  expect(problem(settings({ models: [model({ client: codex })] })))
    .toStartWith("settings.models[0].confirmed[3] must be one of account-names-login, ")
  expect(parseSettings(settings({ models: [model({ client: codex, confirmed: [] })] })).models[0]).toMatchObject({
    unconfirmed: { length: 6 }, route: { provider: "openai", payer: "chatgpt-subscription" }
  })
})

test("a Claude client may name its own profile folder", () => {
  const client = { kind: "claude-max", program: "/usr/bin/false", login: "ada@example.invalid" }
  expect(parseSettings(settings()).models[0]?.client).toEqual(client as never)
  const named = settings({ models: [model({ client: { ...client, profile: "/var/empty" } })] })
  expect(parseSettings(named).models[0]?.client).toEqual({ ...client, profile: "/var/empty" } as never)
  expect(problem(settings({ models: [model({ client: { ...client, profile: "empty" } })] })))
    .toStartWith("settings.models[0].client.profile ")
})

test("a path is resolved, so two names for one repository are found", () => {
  const link = join(root, "link")
  symlinkSync(orchard, link)
  expect(parseSettings(settings({ repositories: [repository({ path: link })] })).repositories[0]?.path).toBe(orchard)
  expect(problem(settings({ repositories: [repository(), repository({ id: "again", path: link })] })))
    .toBe("settings.repositories must not repeat an entry")
})

test("every problem names its field and never repeats the value", () => {
  const agent = (changes: Json): Json => settings({
    models: [model(), model({ id: "judge", role: "review" })],
    agents: [{ id: "helper", name: "Helper", repository: "orchard", model: "opus", may: ["start"], ...changes }]
  })
  const secret = "SECRET-VALUE"
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    [null, "settings must be an object"],
    [[], "settings must be an object"],
    [settings({ version: 2 }), "settings.version must be 1"],
    [settings({ chekcs: [secret] }), "settings.chekcs is not a known setting"],
    [settings({ author: { name: "Ada" } }), "settings.author.email is missing"],
    [settings({ author: { name: `${secret} <x>`, email: "a" } }), "settings.author must not contain < or >"],
    [settings({ author: { name: `${secret}\n`, email: "a" } }), "settings.author.name must be plain text of at most 200 bytes"],
    [settings({ repositories: [repository({ id: secret })] }), "settings.repositories[0].id must hold 1 to 40 lowercase letters, digits or hyphens"],
    [settings({ repositories: [repository({ path: "orchard" })] }), "settings.repositories[0].path must be an absolute path"],
    [settings({ repositories: [repository({ path: `/none/${secret}` })] }), "settings.repositories[0].path does not exist or cannot be opened"],
    [settings({ repositories: [repository({ folders: [] })] }), "settings.repositories[0] must allow at least one folder or file, or no model can work in it"],
    [settings({ models: [model({ role: "approve" })] }), "settings.models[0].role must be one of build, ui, review"],
    [settings({ models: [model(), model()] }), "settings.models must not repeat an entry"],
    [settings({ models: [model({ client: { kind: "claude-max", program: "/a", login: "b", key: secret } })] }), "settings.models[0].client.key is not a known setting"],
    [settings({ checks: ["tests"] }), "settings.checks[0] must be one of merge-markers"],
    [settings({ reviewer: "opus" }), "settings.reviewer must name a model whose role is review"],
    [settings({ port: 80 }), "settings.port must be a whole number from 1024 to 65535"],
    [agent({ repository: "other" }), "settings.agents[0].repository is not listed in repositories"],
    [agent({ model: "judge" }), "settings.agents[0].model is not a build or ui model in models"],
    [agent({ may: ["start", "approve"] }), "settings.agents[0].may[1] must be one of text, start, revise, followup, queue, unqueue, stop, recheck, propose"],
    [agent({ may: ["start", "start"] }), "settings.agents[0].may must not repeat an entry"],
    [agent({ hours: 0.5 }), "settings.agents[0].hours must be a whole number from 1 to 168"]
  ]
  for (const [value, message] of cases) expect(problem(value)).toBe(message)
  expect(problem(agent({}))).toBe("accepted")
})

test("an agent gets exactly the listed permissions, so no older list includes the queue", () => {
  const lists = [
    [], ["followup"], ["text", "start", "revise", "followup", "stop", "recheck", "propose"], ["queue"], ["unqueue"],
    ["start", "followup", "queue", "unqueue", "stop"]
  ]
  for (const may of lists) {
    const agents = [{ id: "helper", name: "Helper", repository: "orchard", model: "opus", may }]
    expect(parseSettings(settings({ agents })).agents).toEqual([
      { id: "helper", name: "Helper", repository: "orchard", model: "opus", may, hours: 8 } as never
    ])
  }
})

test("no folder or file setting can leave the repository", () => {
  for (const entry of ["/etc/", "../", "src/../../", "src", "src//", ".git/", "src\\", "", 7]) {
    expect(problem(settings({ repositories: [repository({ folders: [entry] })] }))).toStartWith("settings.repositories[0].folders[0] ")
  }
  for (const entry of ["/etc/passwd", "../a", "src/", ".git/config", "a/../b", ""]) {
    for (const name of ["files", "create"]) {
      expect(problem(settings({ repositories: [repository({ [name]: [entry] })] }))).toStartWith(`settings.repositories[0].${name}[0] `)
    }
  }
})

// Checks on Cloudflare. No program below is ever started.

const CONSENT = "send-listed-files-to-cloudflare"
/** Puts a small program at this path and returns the path. */
function install(path: string, mode = 0o700): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, "#!/bin/sh\nexit 1\n")
  chmodSync(path, mode)
  return path
}
const cfbox = install(join(root, "tools/cfbox"))
const AT = "settings.repositories[0].checks"
const item = (changes: Json = {}): Json => ({
  id: "tests", runner: cfbox, run: ["bun", "--no-install", "test"], files: ["src/slug.ts", "tests/slug.test.ts"],
  confirmed: CONSENT, ...changes
})
const checks = (...entries: readonly unknown[]): Json => settings({ repositories: [repository({ checks: entries })] })
const commandIn = (value: Json) => parseSettings(value).repositories[0]?.checks[0]?.command

test("a check is exact consent for one runner, one command and its listed files", () => {
  // Without the list nothing is sent, even though the runner is installed.
  expect(parseSettings(settings()).repositories[0]?.checks).toEqual([])
  expect(parseSettings(checks(item())).repositories[0]?.checks).toEqual([{
    id: "tests",
    command: {
      runner: cfbox, run: ["bun", "--no-install", "test"], files: ["src/slug.ts", "tests/slug.test.ts"], minutes: 5,
      confirmed: CONSENT
    }
  }])
  const files = Array.from({ length: 512 }, (_, index) => `src/file-${index}.ts`)
  const run = ["bun", ...Array.from({ length: 31 }, (_, index) => `--define=a.b:${index}`)]
  expect(commandIn(checks(item({ files, run, minutes: 30 })))).toMatchObject({ files, run, minutes: 30 })
  expect(parseSettings(checks(...Array.from({ length: 6 }, (_, index) => item({ id: `t${index}` })))).repositories[0]?.checks).toHaveLength(6)

  const minutes = "[0].minutes must be a whole number from 1 to 30"
  const word = "must be one plain word without spaces or shell characters"
  const exact = "[0].files[0] must be the exact relative path of one source file"
  const cases: ReadonlyArray<readonly [Json, string]> = [
    [{ id: "Tests" }, "[0].id must hold 1 to 40 lowercase letters, digits or hyphens"],
    [{ id: "merge-markers" }, "[0].id is a name that Studio uses itself"],
    [{ id: "model-review" }, "[0].id is a name that Studio uses itself"],
    // These would widen what leaves this computer, and the older local checks had some of them.
    ...["artifact", "cache", "copy", "credentials", "env", "folders", "read", "shell"].map((name): readonly [Json, string] =>
      [{ [name]: "SECRET-VALUE" }, `[0].${name} is not a known setting`]),
    ...[true, "yes", "", null, [CONSENT], "send-repository-to-cloudflare"].map((confirmed): readonly [Json, string] =>
      [{ confirmed }, `[0].confirmed must be one of ${CONSENT}`]),
    [{ run: "bun test" }, "[0].run must be a list of at most 32 entries"],
    [{ run: [...run, "more"] }, "[0].run must be a list of at most 32 entries"],
    [{ run: [] }, "[0].run must hold a program and then its arguments"],
    ...["", "a b", "a;b", "a|b", "a&b", "a>b", "$(id)", "$HOME", "`id`", "a*", "a?", "~", "a\nb", "a\0b", "a'b", 'a"b', "a\\b", "{a,b}", "#a", "!a", "é",
      "x".repeat(201), 7, null].map((entry): readonly [Json, string] => [{ run: ["bun", entry] }, `[0].run[1] ${word}`]),
    [{ run: ["--artifact", "."] }, "[0].run[0] must name a program"],
    [{ run: ["KEY=value", "bun"] }, "[0].run[0] must name a program"],
    [{ files: "src/slug.ts" }, "[0].files must be a list of at most 512 entries"],
    [{ files: [...files, "src/more.ts"] }, "[0].files must be a list of at most 512 entries"],
    [{ files: [] }, "[0].files must list every file that the command needs"],
    ...["", ".", "./", "src", "src/", "/etc/a.ts", "../a.ts", "src/../a.ts", "./src/a.ts", "src//a.ts", "src/*.ts", "src/**", "src/?.ts",
      "src/[ab].ts", "src/{a,b}.ts", "!src/a.ts", "-a.ts", ".env", "src/.hidden.ts", ".git/config", "src/secrets.ts", "id_rsa.txt",
      "node_modules/a.ts", "src\\a.ts", "src/a\n.ts", 7, null].map((entry): readonly [Json, string] => [{ files: [entry] }, exact]),
    [{ files: ["src/a.ts", "src/a.ts"] }, "[0].files must not repeat an entry"],
    [{ files: ["src/a.ts", "src/A.ts"] }, "[0].files must not repeat an entry"],
    ...[0, 31, 1.5, -1, "5", null].map((value): readonly [Json, string] => [{ minutes: value }, minutes])
  ]
  for (const [change, message] of cases) expect([change, problem(checks(item(change)))]).toEqual([change, `${AT}${message}`])
  for (const name of ["id", "runner", "run", "files", "confirmed"]) {
    const partial = Object.fromEntries(Object.entries(item()).filter(([key]) => key !== name))
    expect(problem(checks(partial))).toBe(`${AT}[0].${name} is missing`)
  }
  expect(problem(checks(item(), item()))).toBe(`${AT} must not repeat an entry`)
  expect(problem(checks(...Array.from({ length: 7 }, (_, index) => item({ id: `t${index}` }))))).toBe(`${AT} must be a list of at most 6 entries`)
})

test("only an installed cfbox that no other user and no repository can change may carry a check", () => {
  const refused = (runner: unknown, message: string): void => {
    expect([runner, problem(checks(item({ runner })))]).toEqual([runner, `${AT}[0].runner ${message}`])
  }
  refused("cfbox", "must be an absolute path")
  refused(7, "must be an absolute path")
  refused(join(root, "SECRET-VALUE/cfbox"), "does not exist or cannot be opened")
  const untrusted = "must be the installed cfbox program, as a file that only you or the system can change"
  refused("/bin/sh", untrusted)
  refused(install(join(root, "other/cfbox-next")), untrusted)
  for (const mode of [0o720, 0o702, 0o600]) refused(install(join(root, `mode-${mode}/cfbox`), mode), untrusted)
  mkdirSync(join(root, "folder/cfbox"), { recursive: true })
  refused(join(root, "folder/cfbox"), untrusted)

  // A link is followed once and here, so the permission names the real file and a new link changes nothing.
  const linked = join(root, "linked")
  mkdirSync(linked)
  symlinkSync(cfbox, join(linked, "box"))
  expect(commandIn(checks(item({ runner: join(linked, "box") })))?.runner).toBe(cfbox)
  symlinkSync("/bin/sh", join(linked, "cfbox"))
  refused(join(linked, "cfbox"), untrusted)

  // A model can change files in every listed repository, so the runner is outside all of them.
  const outside = "must be outside every repository"
  const meadow = join(root, "meadow")
  const inside = install(join(meadow, "tools/cfbox"))
  symlinkSync(inside, join(linked, "inside"))
  refused(install(join(orchard, "cfbox")), outside)
  const both = (runner: string): Json => settings({
    repositories: [repository({ checks: [item({ runner })] }), repository({ id: "meadow", path: meadow })]
  })
  for (const runner of [inside, join(linked, "inside")]) expect(problem(both(runner))).toBe(`${AT}[0].runner ${outside}`)
  expect(problem(both(cfbox))).toBe("accepted")
})

test("an alternate model shares the account, the payer and the destination of the first choice", () => {
  const models = (changes: object, other: object = {}): unknown =>
    settings({ models: [model({ alternates: ["backup"], ...changes }), model({ id: "backup", ...other })] })
  expect(parseSettings(models({})).models[0]?.alternates).toEqual(["backup"])
  expect(parseSettings(settings()).models[0]?.alternates).toEqual([])
  const at = "settings.models[0].alternates"
  expect(problem(models({ alternates: ["nobody"] }))).toBe(`${at}[0] must name another build or ui model in models`)
  expect(problem(models({}, { role: "review" }))).toBe(`${at}[0] must name another build or ui model in models`)
  expect(problem(models({ role: "review" }))).toBe(`${at} is not available for a review model`)
  expect(problem(models({}, { account: "Another account" })))
    .toBe(`${at}[0] must use the same provider, account, payer and destination`)
  expect(problem(models({ alternates: ["backup", "backup"] }))).toStartWith(at)
})

// The Gemini Neon reviewer. Its program is a stand-in that no test starts.

const NEON = "gemini-4-neon-xhigh"
const NEON_NEED = "model must name a Gemini Neon model by its full id, such as gemini-4-neon-xhigh"
const NEON_LOGIN = "client.login must be one email address for a gemini-neon client"
const NOT_ADDRESSES = [
  "ada", "ada@", "@example.invalid", "ada@home@example.invalid", "ada@example.invalid bob@example.invalid"
]
/** Aliases, other efforts, other models and ids with something around them. */
const NOT_NEON = [
  "neon", "gemini-neon", "gemini-neon-xhigh", "gemini-neon-latest", "gemini-4-neon", "gemini-3.5-neon", "gemini-4-neon-latest",
  "gemini-4-neon-high", "gemini-4-neon-low", "gemini-4-neon-XHIGH", "Gemini-4-Neon-xhigh", "gemini-3.5-pro", "gemini-4-pro-xhigh",
  "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-neon-xhigh", "gemini-4.-neon-xhigh", "gemini-4.5.1-neon-xhigh",
  "gemini-1234-neon-xhigh", "gemini-0-neon-xhigh", "gemini-0.5-neon-xhigh", "gemini-04-neon-xhigh",
  "gemini-4.05-neon-xhigh", "gemini-4.00-neon-xhigh", "gemini-4-neon-max", `google/${NEON}`, `${NEON}-preview`, `${NEON} ${NEON}`
]
const NEON_CONFIRMED = ["account-names-login", "plan-covers-use", "extra-usage-off", "trusted-review-only"]
const neonClient = { kind: "gemini-neon", program: install(join(root, "tools/agy")), login: "ada@example.invalid" }
const neonState = join(root, "neon-state")
mkdirSync(neonState, { mode: 0o700 })
const neon = (changes: Json = {}): Json => model({
  id: "neon", name: "Gemini Neon", role: "review", family: "neon", model: NEON, account: "Personal Google",
  client: neonClient, confirmed: NEON_CONFIRMED, ...changes
})
const withNeon = (changes: Json = {}, more: Json = {}): Json => settings({ models: [model(), neon(changes)], ...more })
function neonIn(changes: Json = {}): ModelSettings {
  const found = parseSettings(withNeon(changes)).models[1]
  if (found === undefined) throw new Error("The settings lost a model")
  return found
}

test("a confirmed Gemini Neon client connects as a reviewer that only a person can choose", () => {
  expect(parseSettings(withNeon()).reviewer).toBeNull()
  expect(parseSettings(withNeon({}, { reviewer: "neon" })).reviewer).toBe("neon")
  const reviewer = neonIn()
  expect(reviewer).toMatchObject({
    role: "review", alternates: [], unconfirmed: [], route: { id: "neon", ...NEON_ROUTE, effort: "xhigh" }
  })
  expect(reviewer.client).toEqual(neonClient as never)
  expect(connectClient(reviewer, neonState).route).toEqual(reviewer.route)
  // The settings and the worker accept the same form of an id.
  for (const name of [NEON, "gemini-4.0-neon-xhigh", "gemini-3.5-neon-xhigh", "gemini-12.10-neon-xhigh"]) {
    const pinned = neonIn({ model: name })
    expect(pinned.route.model).toBe(name)
    expect(connectClient(pinned, neonState).route).toEqual(pinned.route)
  }
})

test("settings refuse every other use of a Gemini Neon client", () => {
  const { login, ...signedOut } = neonClient
  const cases: ReadonlyArray<readonly [Json, string]> = [
    [{ role: "build" }, "role must be review for a gemini-neon client"],
    [{ role: "ui" }, "role must be review for a gemini-neon client"],
    [{ family: "pro" }, "family must be neon for a gemini-neon client"],
    [{ effort: "high" }, "effort must be xhigh for a gemini-neon client"],
    ...NOT_NEON.map((name): readonly [Json, string] => [{ model: name }, NEON_NEED]),
    [{ alternates: ["opus"] }, "alternates is not available for a review model"],
    [{ payer: "google-account" }, "payer is not a known setting"],
    [{ destination: "google" }, "destination is not a known setting"],
    [{ client: { ...neonClient, kind: "gemini" } }, "client.kind must be one of claude-max, codex-chatgpt, gemini-neon"],
    [{ client: signedOut }, "client.login is missing"],
    [{ client: { ...signedOut, login: "" } }, "client.login must be plain text of at most 200 bytes"],
    ...NOT_ADDRESSES.map((name): readonly [Json, string] => [{ client: { ...signedOut, login: name } }, NEON_LOGIN]),
    [{ client: { ...signedOut, login, profile: "/var/empty" } }, "client.profile is not a known setting"],
    [{ confirmed: ["single-profile"] }, `confirmed[0] must be one of ${NEON_CONFIRMED.join(", ")}`]
  ]
  for (const [change, message] of cases) {
    expect([change, problem(withNeon(change))]).toEqual([change, `settings.models[1].${message}`])
  }
  expect(problem(settings({ models: [model({ alternates: ["neon"] }), neon()] })))
    .toBe("settings.models[0].alternates[0] must name another build or ui model in models")
  const agents = [{ id: "helper", name: "Helper", repository: "orchard", model: "neon", may: ["start"] }]
  expect(problem(withNeon({}, { agents }))).toBe("settings.agents[0].model is not a build or ui model in models")
})

test("connecting Gemini Neon checks the permission again", () => {
  const refused = (changed: ModelSettings, message: string): void => {
    expect(() => connectClient(changed, neonState)).toThrow(`model.${message}`)
  }
  for (const name of NEON_CONFIRMED) {
    const partial = neonIn({ confirmed: NEON_CONFIRMED.filter((item) => item !== name) })
    expect(partial.unconfirmed).toEqual([name])
    refused(partial, "confirmed must hold every confirmation of a gemini-neon client")
  }
  const reviewer = neonIn()
  const { route } = reviewer
  for (const role of ["build", "ui"] as const) refused({ ...reviewer, role }, "role must be review for a gemini-neon client")
  refused({ ...reviewer, alternates: ["opus"] }, "alternates is not available for a gemini-neon client")
  for (const field of ["provider", "family", "payer", "destination"] as const) {
    refused({ ...reviewer, route: { ...route, [field]: "other" } }, `${field} must be ${NEON_ROUTE[field]} for a gemini-neon client`)
  }
  for (const name of NOT_ADDRESSES) {
    refused({ ...reviewer, client: { ...neonClient, kind: "gemini-neon", login: name } }, NEON_LOGIN)
  }
  refused({ ...reviewer, route: { ...route, effort: "high" } }, "effort must be xhigh for a gemini-neon client")
  for (const name of [...NOT_NEON, `${NEON}\n`]) refused({ ...reviewer, route: { ...route, model: name } }, NEON_NEED)
})

test("a file that another user could have written is refused", () => {
  const file = join(root, "settings.json")
  expect(() => readSettings(file)).toThrow("There is no settings file at")
  writeFileSync(file, JSON.stringify(settings()), { mode: 0o600 })
  expect(readSettings(file).author.name).toBe("Ada")
  for (const mode of [0o620, 0o602]) {
    chmodSync(file, mode)
    expect(() => readSettings(file)).toThrow("only you can change")
  }
  chmodSync(file, 0o600)
  const link = join(root, "settings-link.json")
  symlinkSync(file, link)
  expect(() => readSettings(link)).toThrow("must be a regular file")
  writeFileSync(file, "{ version: 1 }")
  expect(() => readSettings(file)).toThrow("The settings file is not valid JSON")
  writeFileSync(file, " ".repeat(MAX_SETTINGS_BYTES + 1))
  expect(() => readSettings(file)).toThrow("The settings file is too large")
})
