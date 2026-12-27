import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { withConversationTurn } from "./local-turn"
import { ResourceLocks } from "./resource-locks.ts"

test("local browsers take exclusive turns and a failed test releases its turn", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "local-turn-"))
  const local = { dependencies: ["local-setup"], outputDir }
  const locks = new ResourceLocks(join(outputDir, ".conversation-turns"))
  const available = async () => {
    const turn = await locks.tryAcquire({ name: "conversation", mode: "write" })
    await turn?.release()
    return turn !== undefined
  }
  try {
    await expect(withConversationTurn("agent.spec.ts", local, async () => {
      expect(await available()).toBe(false)
      throw new Error("fixture failure")
    })).rejects.toThrow("fixture failure")
    expect(await available()).toBe(true)
    await withConversationTurn("files.spec.ts", local, async () => { expect(await available()).toBe(false) })
    await withConversationTurn("other.spec.ts", local, async () => { expect(await available()).toBe(true) })
    const remote = { dependencies: ["deployment-auth"], outputDir }
    await withConversationTurn("agent.spec.ts", remote, async () => { expect(await available()).toBe(true) })
  } finally {
    await rm(outputDir, { recursive: true, force: true })
  }
})
