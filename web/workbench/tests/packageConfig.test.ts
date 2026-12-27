import { readFileSync } from "node:fs"
import { afterEach, expect, test, vi } from "vitest"

// Load the local projects without changing the worker's loader or starting a server.
vi.mock("vibelang/register", () => ({}))
vi.mock("../e2e/target", () => ({ baseURL: "https://localhost:1443", onThisMachine: () => true, target: "local" }))
vi.mock("../e2e/ship", () => ({ assertShipPrerequisites: () => {}, shipAcceptance: () => false }))
afterEach(() => vi.unstubAllEnvs())

test("WebKit projects do not inherit Chromium launch arguments", async () => {
  vi.stubEnv("NODE_OPTIONS", "--import=vibelang/register")
  const { default: base } = await import("../playwright.config")
  const { default: progress } = await import("../playwright.progress.config")
  for (const config of [base, progress]) {
    const args = (name: string) => {
      const project = config.projects!.find((project) => project.name === name)!
      return { ...config.use, ...project.use }.launchOptions?.args ?? []
    }
    expect.soft(args(config === base ? "webkit" : "progress-webkit")).toEqual([])
    expect(args(config === base ? "local" : "progress-chromium")).toHaveLength(1)
  }
})

// Capture the generated worker options without building the host.
const pwa = vi.hoisted(() => vi.fn((_options: unknown) => ({ name: "test-pwa" })))
vi.mock("vite-plugin-pwa", () => ({ VitePWA: pwa }))
vi.mock("vibelang-vite", () => ({ default: () => ({ name: "test-vibelang" }) }))
vi.mock("@vitejs/plugin-react", () => ({ default: () => ({ name: "test-react" }) }))
vi.mock("../dev/build.ts", () => ({ buildOf: () => ({}), smithersBuild: () => ({ name: "test-build" }) }))
vi.mock("../dev/https.ts", () => ({ devHttps: () => ({ name: "test-https" }) }))
vi.mock("../dev/sdk.ts", () => ({ sdkRevision: "test" }))
vi.mock("../src/features/sandbox/config.ts", async () => {
  const { Effect } = await import("effect")
  return { commandMaxSeconds: { parse: () => Effect.succeed(30) } }
})
vi.mock("../src/pwa.ts", () => ({ DOCS_SITE: /^\/docs\//, shellCaches: () => true, FRAME_POLICY: "", PAGE_HEADERS: {} }))

test("the runtime cache for hashed assets has a size limit and handles quota errors", async () => {
  const { default: config } = await import("../vite.config")
  await config({ command: "build", mode: "production" })
  expect(pwa).toHaveBeenCalledWith(expect.objectContaining({
    workbox: expect.objectContaining({
      runtimeCaching: expect.arrayContaining([expect.objectContaining({
        handler: "CacheFirst",
        options: { cacheName: "smithers-assets", expiration: { maxEntries: 500, purgeOnQuotaError: true } },
      })]),
    }),
  }))
})

test("the package test command leaves suite selection to Vitest", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  expect(scripts.test).toBe("vitest run")
})

test("check includes each test runner configuration", () => {
  const { include } = JSON.parse(readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"))
  expect(include).toEqual(expect.arrayContaining([
    "playwright.config.ts", "playwright.progress.config.ts", "vitest.config.ts", "vitest.fuzz.config.ts",
  ]))
})
