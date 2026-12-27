import { basename, join } from "node:path"
import { test as base, type TestInfo } from "@playwright/test"
import { ResourceLocks } from "./resource-locks.ts"

// These specs answer in the same local conversation in both browsers.
const sharedFiles = [
  "agent", "coedit", "factory", "files", "forms", "generated-view", "notifications", "pin-message",
  "queue", "repo-in-chat", "run-credentials", "run-graph", "sandbox-tools", "status", "sync", "timeline", "timeline-look", "toast-overlap",
  "todos",
].map((name) => `${name}.spec.ts`)

export const TAKES_TURNS = sharedFiles.map((file) => `**/${file}`)

// workers: 1 serializes tests within each project, but WebKit and local-turns run concurrently.
// The shared output directory belongs to this run. A focused run needn't start the other project.
type LocalProject = Pick<TestInfo["project"], "dependencies" | "outputDir">
const waitBudget = 60 * 60_000

export const withConversationTurn = async (file: string, project: LocalProject, use: () => Promise<void>) => {
  if (!project.dependencies.includes("local-setup") || !sharedFiles.includes(basename(file))) return use()
  const locks = new ResourceLocks(join(project.outputDir, ".conversation-turns"), {
    signal: AbortSignal.timeout(waitBudget),
  })
  const turn = await locks.acquire({ name: "conversation", mode: "write" })
  try { await use() } finally { await turn.release() }
}

export const test = base.extend<{ conversationTurn: void }>({
  // A long sandbox exercise in the other browser must not use this test's own timeout.
  conversationTurn: [
    async ({}, use, info) => withConversationTurn(info.file, info.project, use),
    { auto: true, timeout: waitBudget + 60_000 },
  ],
})
