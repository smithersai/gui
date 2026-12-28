import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_SETTINGS_BYTES, parseSettings, readSettings, SettingsError } from "../src/settings.ts"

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
  expect(found.repositories).toEqual([{ id: "orchard", name: "Orchard", path: orchard, folders: ["src/"], files: [], create: [] }])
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
    [agent({ may: ["start", "approve"] }), "settings.agents[0].may[1] must be one of text, start, revise, stop, recheck, propose"],
    [agent({ may: ["start", "start"] }), "settings.agents[0].may must not repeat an entry"],
    [agent({ hours: 0.5 }), "settings.agents[0].hours must be a whole number from 1 to 168"]
  ]
  for (const [value, message] of cases) expect(problem(value)).toBe(message)
  expect(problem(agent({}))).toBe("accepted")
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
