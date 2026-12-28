/**
 * Every run is one execution of one Smithers flow.
 *
 * The engine remembers which steps have ended. After a crash it enters only the others again. The
 * action always succeeds with one word, because a step that failed is a result that people and later
 * steps read, not an error that throws away its neighbors.
 *
 * `Node.all` has no edges between its members, and a chain of levels would make a step wait for work
 * that it does not need. So all steps of a run are members at once, and `enter` waits for the needs
 * of a step before it starts the work.
 */
import { Action, Flow, Interpreter, Plan } from "@smthrs/flows"
import { BunRuntime } from "@smthrs/platform-bun"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Schema from "effect/Schema"
import { chmodSync, mkdirSync } from "node:fs"
import { join } from "node:path"

/** The step that runs after all others and settles the run. */
export const END = "$end"
/** The engine tells a live owner from a dead one by process, so this stays the same after a restart. */
const OWNER = "smithers-v2"

export type Enter = (run: string, step: string, signal: AbortSignal) => Promise<string>
export interface Engine {
  /** Runs, or continues, one run. It is safe to call again with the same run after a crash. */
  run(run: string, steps: readonly string[]): Promise<void>
  /** Aborts the steps that work now. The caller settles the rows. */
  stop(run: string): Promise<void>
  close(): Promise<void>
}

// These definitions are pinned. A change to a name, a payload or a body needs a new version beside
// the old one, because an execution that started before an update continues after it.
const StepV1 = Action.make("v2/StepV1", { payload: { run: Schema.String, step: Schema.String }, success: Schema.String })
const RunV1 = Flow.make("v2/RunV1", {
  payload: { run: Schema.String, steps: Schema.Array(Schema.String) },
  success: Schema.String,
  body: ({ run, steps }) =>
    Plan.Node.all(Object.fromEntries(steps.map((step) => [step, StepV1.call({ run, step })]))).pipe(Plan.Node.andThen(StepV1.call({ run, step: END })))
})

/**
 * One engine for all runs. It opens for the first one and closes when none is left, because an open
 * engine asks its database about work many times a second, also when there is none.
 */
export function onDemand(open: () => Promise<Engine>, rest = 5_000): Engine {
  let held: Promise<Engine> | undefined, before: Promise<unknown> = Promise.resolve(), users = 0, timer: Timer | undefined
  const end = (): Promise<unknown> => { clearTimeout(timer); const old = held; held = undefined; return before = old ? old.then((e) => e.close(), () => {}) : before }
  const use = async (work: (e: Engine) => Promise<void>): Promise<void> => {
    clearTimeout(timer); users++
    const mine = held ??= before.then(open)
    try { await work(await mine) } catch (e) { if (held === mine) await mine.catch(() => { held = undefined }); throw e } finally { if (--users === 0) timer = setTimeout(end, rest) }
  }
  return { run: (run, steps) => use((e) => e.run(run, steps)), stop: (run) => use((e) => e.stop(run)), close: async () => { await end() } }
}

export async function openEngine(folder: string, enter: Enter, warn: (text: string) => void = () => {}): Promise<Engine> {
  mkdirSync(folder, { recursive: true, mode: 0o700 }); chmodSync(folder, 0o700)
  const work = StepV1.toLayer(({ run, step }) => Effect.promise((signal) => enter(run, step, signal)))
  const flows = Interpreter.layer(RunV1).pipe(Layer.provideMerge(work), Layer.provideMerge(Action.layerImplementations))
  const quiet = Logger.layer([Logger.make(({ logLevel, message }) => { if (logLevel === "Warn" || logLevel === "Error" || logLevel === "Fatal") warn(String(Array.isArray(message) ? message[0] : message).slice(0, 500)) })])
  const runtime = ManagedRuntime.make(BunRuntime.layerHost({ filename: join(folder, "flows.db"), workspaceRoot: folder, owner: { hostId: OWNER } }, flows).pipe(Layer.provideMerge(quiet)))
  await runtime.runPromise(Effect.void)
  return {
    run: async (run, steps) => { await runtime.runPromise(RunV1.execute({ run, steps: [...steps] }, { executionId: run } as never)) },
    stop: async (run) => { await runtime.runPromise(RunV1.interrupt(run) as Effect.Effect<unknown>).catch((e) => warn(String(e))) },
    close: () => runtime.dispose()
  }
}
