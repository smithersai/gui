/**
 * The link between one Studio folder and the sandbox that keeps the durable record of its work.
 *
 *   pinDelegation(home, delegation)       // under the lease, after `keepMarker` and before any state is opened
 *   await preflight(delegation, signal)   // once, before the first real job
 *
 * - Each attempt, check and review first begins as a parked run in the sandbox. Then the host does the work once, and a
 *   second command has to confirm the receipt of that run. `cloud-dispatch.ts` builds both commands.
 * - Only true or false comes back. After false the host must not show a success or go on without the sandbox.
 * - The token stays in memory and goes only into the request header. It is never part of a command, of the delegation
 *   or of the Studio folder.
 */
import { randomBytes } from "node:crypto"
import { dispatchCommand, type Kind } from "./cloud-dispatch.ts"
import { execute, readyToSend } from "./cloud-exec.ts"
import { keepBinding } from "./state-reader.ts"

export type Delegation = {
  readonly sandbox: string
  readonly location: "cloud" | "local"
  /** Begins the run without a receipt and confirms it with one. True only when the sandbox confirmed exactly that. */
  readonly dispatch: (kind: Kind, run: string, receipt: string | undefined, signal: AbortSignal) => Promise<boolean>
}

const SANDBOX = /^sb-[0-9a-z]{8}$/

/** Delegates to the user's own sandbox. Nothing is sent before the first dispatch. */
export function cloudDelegation(sandbox: string, token: string): Delegation {
  if (!SANDBOX.test(sandbox)) throw new Error("The sandbox id is not valid.")
  if (!readyToSend(token)) throw new Error("The cloud connection is not ready.")
  return {
    sandbox,
    location: "cloud",
    dispatch: async (kind, run, receipt, signal) => {
      try {
        const command = dispatchCommand(sandbox, kind, run, receipt)
        const outcome = await execute(sandbox, command, token, () => !signal.aborted, signal)
        return outcome.status === "exited" && outcome.code === 0 && !signal.aborted
      } catch {
        return false
      }
    },
  }
}

/** Begins and confirms one run with random values. It does no local work and shows that the whole path works. */
export async function preflight(delegation: Delegation, signal: AbortSignal): Promise<boolean> {
  const run = randomDigest()
  const send = async (receipt?: string): Promise<boolean> =>
    !signal.aborted && (await delegation.dispatch("check", run, receipt, signal))
  try {
    return (await send()) && (await send(randomDigest())) && !signal.aborted
  } catch {
    return false
  }
}

/**
 * Only for the holder of the lease, after `keepMarker` and before it opens any state.
 * It binds an unused folder to this delegation for good. A bound folder opens only with the same sandbox and location,
 * and a folder that was used without a delegation never gets one. Every refusal throws the same error.
 */
export function pinDelegation(home: string, delegation?: Delegation): void {
  let agreed = false
  try {
    agreed = (delegation === undefined || isValid(delegation)) && keepBinding(home, delegation)
  } catch {
    // The error can hold a private path, so it goes no further.
  }
  if (!agreed) throw new Error("This Studio folder does not match the cloud setting.")
}

function isValid({ sandbox, location }: Delegation): boolean {
  return SANDBOX.test(sandbox) && (location === "cloud" || location === "local")
}

function randomDigest(): string {
  return randomBytes(32).toString("hex")
}
