/**
 * `main.ts surfaces`. The runner of Surface flows is a process of its own beside the host and stays open
 * as long as the app, so this program loads the runner and nothing of the host. See
 * ../../protocol/SURFACES.md.
 */
import { serveSurfaces } from "../surfaces/runner.ts"

/** Runs until the app closes the input. Returns the exit code. */
export async function surfaces(home: string): Promise<number> {
  try {
    await serveSurfaces(home)
    return 0
  } catch (error) {
    process.stderr.write("Studio stopped because of an unexpected problem.\n")
    if (process.env.STUDIO_DEBUG === "1") console.error(error)
    return 1
  }
}
