import { defineConfig } from "@playwright/test"
import { resolve } from "node:path"

const baseURL = process.env.BASE_URL ?? "http://127.0.0.1:4173"
const server = process.env.SMITHERS_SH_SERVER
if (!process.env.BASE_URL && !server) throw new Error("Set SMITHERS_SH_SERVER to the host LocalServer.ts entry or BASE_URL to a running service.")
const isRemote = Boolean(process.env.BASE_URL)
const distDir = resolve(import.meta.dirname, "dist")

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    baseURL,
    viewport: { width: 1280, height: 800 },
    trace: "off",
  },
  ...(isRemote
    ? {}
    : {
        webServer: {
          command: "pnpm run build && node --input-type=module -e \"import { pathToFileURL } from 'node:url'; const host = await import(pathToFileURL(process.env.SMITHERS_SH_SERVER)); await host.startLocalServer();\"",
          env: {
            PORT: "4173", SMITHERS_SH_DIST: distDir,
            SH_PUBLIC_APPROVED_REPOSITORIES: "smithersai/smithers,e2e/virtual-mono,e2e/awaiting-setup",
            SH_REPOSITORY_PROVISIONERS: "will",
          },
          url: "http://127.0.0.1:4173/api/session",
          reuseExistingServer: false,
          timeout: 60_000,
        },
      }),
})
