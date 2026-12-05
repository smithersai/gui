// @vitest-environment happy-dom
import { Effect, Exit, Layer, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import { HubClient, type HubClientService } from "../src/client/HubClient.ts"
import {
  Clipboard,
  ClipboardBrowser,
  ClipboardError,
  PairingCredential,
} from "../src/client/PairingCredential.ts"
import { HubTransportError } from "../src/protocol/Errors.ts"

const makeHarness = (options?: {
  readonly tokens?: ReadonlyArray<{ readonly token: string; readonly mcpUrl: string }>
  readonly mintError?: HubTransportError
  readonly failClipboard?: boolean
}) => {
  const minted: Array<string> = []
  const copied: Array<string> = []
  let nextIndex = 0
  const queue = options?.tokens ?? [
    { token: "secret-alice-1", mcpUrl: "https://sh.smithers.dev/api/mcp" },
    { token: "secret-bob-2", mcpUrl: "https://sh.smithers.dev/api/mcp" },
  ]

  const hubLayer = Layer.succeed(HubClient, {
    mintToken: () => {
      if (options?.mintError) return Effect.fail(options.mintError)
      const entry = queue[Math.min(nextIndex++, queue.length - 1)]!
      minted.push(entry.token)
      return Effect.succeed({
        token: entry.token,
        mcpUrl: entry.mcpUrl,
        cliAttachExample: `SMITHERS_TOKEN=${entry.token} smithers-sh attach`,
      })
    },
  } as unknown as HubClientService)

  const clipboardLayer = Layer.succeed(Clipboard, {
    writeText: (text) => {
      if (options?.failClipboard) {
        return Effect.fail(new ClipboardError({ message: "Copy failed. Allow clipboard access and retry." }))
      }
      copied.push(Redacted.value(text))
      return Effect.void
    },
  })

  const layer = PairingCredential.layer.pipe(Layer.provide(Layer.merge(hubLayer, clipboardLayer)))
  return { layer, minted, copied }
}

describe("PairingCredential", () => {
  it("keeps bearer tokens out of PairingInfo, reuses per-user token on copy, and isolates account switches", async () => {
    const { layer, minted, copied } = makeHarness()

    const info = await Effect.runPromise(
      Effect.gen(function* () {
        const pairing = yield* PairingCredential
        const first = yield* pairing.mint("user-alice")
        yield* pairing.copy("user-alice", "token")
        yield* pairing.copy("user-alice", "command")
        // Switching accounts must never reuse user-alice's held credential.
        yield* pairing.copy("user-bob", "token")
        // Explicit clear invalidates user-bob's held credential as well.
        yield* pairing.clear()
        yield* pairing.copy("user-bob", "command")
        return first
      }).pipe(Effect.provide(layer)),
    )

    expect(info).toEqual({
      mcpUrl: "https://sh.smithers.dev/api/mcp",
      cliCommand: "smithers-sh attach --url https://sh.smithers.dev",
    })
    expect(JSON.stringify(info)).not.toContain("secret-alice-1")
    expect(minted).toEqual(["secret-alice-1", "secret-bob-2", "secret-bob-2"])
    expect(copied).toEqual([
      "secret-alice-1",
      "SMITHERS_TOKEN=secret-alice-1 smithers-sh attach --url https://sh.smithers.dev",
      "secret-bob-2",
      "SMITHERS_TOKEN=secret-bob-2 smithers-sh attach --url https://sh.smithers.dev",
    ])
  })

  it("propagates HubTransportError without caching a credential and redacts clipboard errors", async () => {
    const failedMint = makeHarness({
      mintError: new HubTransportError({ status: 401, message: "session expired" }),
    })
    const mintExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const pairing = yield* PairingCredential
        return yield* pairing.mint("user-alice")
      }).pipe(Effect.provide(failedMint.layer)),
    )
    expect(Exit.isFailure(mintExit)).toBe(true)
    expect(failedMint.copied).toEqual([])

    const failedCopy = makeHarness({ failClipboard: true })
    const copyResult = await Effect.runPromise(
      Effect.gen(function* () {
        const pairing = yield* PairingCredential
        return yield* Effect.flip(pairing.copy("user-alice", "token"))
      }).pipe(Effect.provide(failedCopy.layer)),
    )
    expect(copyResult).toBeInstanceOf(ClipboardError)
    expect(copyResult.message).not.toContain("secret-alice-1")
  })

  it("ClipboardBrowser writes the unwrapped secret and returns a redacted ClipboardError on rejection", async () => {
    const written: Array<string> = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          written.push(text)
        },
      },
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        const clipboard = yield* Clipboard
        yield* clipboard.writeText(Redacted.make("top-secret-token"))
      }).pipe(Effect.provide(ClipboardBrowser)),
    )
    expect(written).toEqual(["top-secret-token"])

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("denied: top-secret-token")
        },
      },
    })

    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const clipboard = yield* Clipboard
        return yield* Effect.flip(clipboard.writeText(Redacted.make("top-secret-token")))
      }).pipe(Effect.provide(ClipboardBrowser)),
    )
    expect(err).toBeInstanceOf(ClipboardError)
    expect(err.message).toBe("Copy failed. Allow clipboard access and retry.")
    expect(err.message).not.toContain("top-secret-token")
  })
})
