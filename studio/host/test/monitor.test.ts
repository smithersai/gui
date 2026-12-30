import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadBrowser } from "../src/assets.ts"
import { type ModelRequest, openMonitor } from "../src/monitor.ts"

const root = mkdtempSync(join(tmpdir(), "studio-monitor-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const lines = (folder: string, name = "host.jsonl"): Array<Record<string, unknown>> =>
  readFileSync(join(folder, name), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))

test("a line holds identifiers, codes and numbers, and no other text", () => {
  const folder = join(root, "safe")
  const monitor = openMonitor(folder, () => 7)
  monitor.record("launch.ended", { run: "a-1", flow: "attempt", ms: 12, ok: true, code: undefined, note: null })
  for (const text of ["fix the login page", "ada@example.invalid", "/Users/ada/orchard", "a\nb", "", "é", "x".repeat(129)]) {
    monitor.record("command", { text })
  }
  monitor.fault("two words", "code")
  expect(lines(folder)).toEqual([
    { at: 7, event: "launch.ended", run: "a-1", flow: "attempt", ms: 12, ok: true, note: null },
    ...Array.from({ length: 7 }, () => ({ at: 7, event: "command", text: "withheld" })),
    { at: 7, event: "fault", where: "withheld", code: "code" }
  ])
  expect(monitor.totals()).toEqual({ events: 9, faults: 1, dropped: 0 })
  expect([statSync(folder).mode & 0o777, statSync(join(folder, "host.jsonl")).mode & 0o777]).toEqual([0o700, 0o600])
})

test("a model request is one short line of listed fields", () => {
  const folder = join(root, "request")
  const monitor = openMonitor(folder, () => 7)
  const proven: ModelRequest = {
    task: "t-1", run: "r-1", revision: 2, role: "alternate", requestedRoute: "opus", selectedRoute: "backup",
    reason: "client_failed", model: "claude-opus-5-6", effort: "xhigh", servedModel: "claude-opus-5-6",
    servedEffort: "xhigh", outcome: "answered", ms: 12
  }
  // A caller that passes more than the type allows adds nothing to the file.
  const careless = { ...proven, prompt: "short", login: "ada", session: "s-1", account: "Personal", "/Users/ada": 1 }
  monitor.request(careless)
  const lost: ModelRequest = {
    task: "t-1", run: "r-2", revision: 2, role: "builder", requestedRoute: "opus", selectedRoute: "opus",
    model: "Users/ada/orchard", effort: "as high as it goes", outcome: "lost", code: "sk-ant-0123", ms: 3
  }
  monitor.request(lost)
  expect(lines(folder)).toEqual([
    { at: 7, event: "model.request", ...proven },
    { at: 7, event: "model.request", ...lost, model: "withheld", effort: "withheld", code: "withheld" }
  ])
  // A field that is not known is left out. It is never written as a guess or as null.
  expect(Object.keys(lines(folder)[1] ?? {})).not.toContain("servedModel")

  const long = "x".repeat(128)
  monitor.request({
    ...proven, task: long, run: long, requestedRoute: long, selectedRoute: long, model: long, effort: long,
    servedModel: long, servedEffort: long, reason: "x".repeat(40), code: "x".repeat(40), revision: Number.MAX_SAFE_INTEGER,
    ms: Number.MAX_SAFE_INTEGER
  })
  const [, , longest = ""] = readFileSync(join(folder, "host.jsonl"), "utf8").split("\n")
  expect(longest).toContain(long)
  expect(longest.length).toBeLessThan(2_048)
})

test("the log keeps one older file and never grows past twice its limit", () => {
  const folder = join(root, "bounded")
  const first = openMonitor(folder, () => 1, 200)
  for (let index = 0; index < 50; index += 1) first.record("tick", { index })
  // A later host continues the same file and its limit.
  const second = openMonitor(folder, () => 2, 200)
  for (let index = 50; index < 60; index += 1) second.record("tick", { index })
  expect(readdirSync(folder).sort()).toEqual(["host.1.jsonl", "host.jsonl"])
  for (const name of readdirSync(folder)) expect(statSync(join(folder, name)).size).toBeLessThanOrEqual(200)
  const kept = [...lines(folder, "host.1.jsonl"), ...lines(folder)].map(({ index }) => index)
  expect(kept).toEqual(Array.from({ length: kept.length }, (_, at) => 60 - kept.length + at))
})

test("a log that cannot be written is counted and stops nothing", () => {
  const folder = join(root, "gone")
  const monitor = openMonitor(folder)
  rmSync(folder, { recursive: true })
  monitor.record("tick")
  monitor.fault("disk", "full")
  monitor.request({
    task: "t-1", run: "r-1", revision: 1, role: "reviewer", requestedRoute: "second", selectedRoute: "second",
    model: "second-1", effort: "high", outcome: "unknown", code: "worker_failed", ms: 1
  })
  expect(monitor.totals()).toEqual({ events: 3, faults: 1, dropped: 3 })
})

test("the browser gets a complete page and nothing from another place", async () => {
  const assets = await loadBrowser(join(import.meta.dir, "../.."))
  // A checkout may also hold the optional GPUI page, which gpui-web.test.ts covers.
  expect([...assets.keys()].filter((name) => !name.startsWith("/gpui/")).sort()).toEqual([
    "/diff.mjs", "/index.html", "/main.mjs", "/paper/Geist.woff2", "/paper/GeistMono.woff2", "/paper/mark.svg", "/problems.json",
    "/review.mjs", "/style.css", "/surface.mjs"
  ])
  const text = (name: string): string => Buffer.from(assets.get(name) ?? []).toString("utf8")
  // Everything that the page, its styles and its modules load is in the list, or the page would break.
  const imports = ["/main.mjs", "/surface.mjs", "/review.mjs", "/diff.mjs"].flatMap((name) =>
    new Bun.Transpiler({ loader: "js" }).scanImports(text(name)).map(({ path }) => path))
  const wanted = [
    ...[...text("/index.html").matchAll(/(?:src|href)="([^"#]+)"/g)].map(([, target = ""]) => target),
    ...[...text("/style.css").matchAll(/url\("?([^")]+)"?\)/g)].map(([, target = ""]) => target), ...imports
  ].map((target) => new URL(target, "http://studio.invalid/").href)
  expect(wanted.length).toBeGreaterThan(3)
  for (const target of wanted) expect([...assets.keys()].map((name) => `http://studio.invalid${name}`)).toContain(target)
})
