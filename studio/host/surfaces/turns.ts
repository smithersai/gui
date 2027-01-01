/**
 * Turns for flows, so the memory of the runner does not grow with the number of calls that arrive at once.
 *
 * - One flow at a time holds the turn while it reads its declaration, its input and its files and builds
 *   its patch. A call and a declaration can each be almost 1 MiB and take many times that as values.
 * - A flow gives the turn back while a person decides and takes it again before it builds its patch.
 *   So a question never holds up another flow. The runner turns what such a flow keeps into text first.
 * - Flows say how many bytes they read. After enough of them the next turn waits for one full garbage
 *   collection. The collector alone waits until the heap has about doubled, which is too late for a
 *   process that must stay small.
 * - Only the flow itself gives its turn back. A turn that passed on after a while would let the next flow
 *   read while the values of the first are still there, and nothing would bound the two together. So a
 *   flow that keeps its turn too long is told to stop, and one that still keeps it is reported. The turn
 *   then stays where it is for good, and the runner ends its process, which frees everything at once.
 * - Turns bound memory. Nothing may rely on one for the order or the safety of what a flow does.
 */

/** What a flow hears when it keeps its turn too long. It has the turn all the same. */
export interface Limits {
  /** It must stop and give the turn back. */
  readonly late?: () => void
  /** It did not. No flow gets a turn after this, because only the end of the process frees what it holds. */
  readonly stuck?: () => void
}

export interface Turn {
  /** Gives the turn back while the flow waits for a person. */
  readonly rest: () => void
  /**
   * Waits for the turn again. It never settles once the flow or `over` has ended, like every wait of such a
   * flow, and then it holds no place in the queue either.
   */
  readonly resume: (over?: AbortSignal) => Promise<void>
  /** Gives the turn back for good. */
  readonly end: () => void
}

export interface Turns {
  /** Waits for the next turn, in the order of the calls. */
  readonly take: (limits?: Limits) => Promise<Turn>
  /** Counts bytes that became values. */
  readonly spend: (bytes: number) => void
  /** Settles once no flow holds or wants the turn and nothing is left to collect. Never after a flow was stuck. */
  readonly settled: () => Promise<void>
}

export interface TurnOptions {
  /** How long one flow may keep the turn before it is told to stop. */
  readonly holdMs?: number
  /** How long a flow that was told to stop may still keep it. */
  readonly stopMs?: number
  /** How many bytes may become values before a collection. */
  readonly spendable?: number
  readonly collect?: () => unknown
}

/** A flow reads at most a few MiB, and the engine answers in milliseconds. */
export const HOLD_MS = 10_000
export const STOP_MS = 5_000
const SPENDABLE = 256 * 1024

/** One wait for the turn. */
interface Place {
  readonly flow: Limits
  readonly go: () => void
}

export function openTurns(options: TurnOptions = {}): Turns {
  const { collect = () => Bun.gc(true), holdMs = HOLD_MS, spendable = SPENDABLE, stopMs = STOP_MS } = options
  /** Who wants the turn, in the order in which they asked. */
  const queue: Place[] = []
  const idle: Array<() => void> = []
  let holder: Limits | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let spent = 0
  let collecting = false
  /** Set with the first report. What that flow does later changes nothing, because its process is about to end. */
  let broken = false

  const watch = (flow: Limits): void => {
    timer = setTimeout(() => {
      timer = setTimeout(() => {
        broken = true
        flow.stuck?.()
      }, stopMs)
      timer.unref()
      // Last, because the flow may give its turn back at once, which ends the timer above.
      flow.late?.()
    }, holdMs)
    timer.unref()
  }

  const pass = (): void => {
    if (broken || holder !== null || collecting) return
    if (spent >= spendable) {
      collecting = true
      // Not at once, because the flow that just ended is still on the stack with all its values.
      setImmediate(() => {
        spent = 0
        collect()
        collecting = false
        pass()
      })
      return
    }
    const first = queue.shift()
    if (first === undefined) {
      for (const wake of idle.splice(0)) wake()
      return
    }
    holder = first.flow
    watch(first.flow)
    first.go()
  }

  const give = (flow: Limits): void => {
    if (holder !== flow) return
    clearTimeout(timer)
    holder = null
    pass()
  }

  const leave = (which: (place: Place) => boolean): void => {
    const at = queue.findIndex(which)
    if (at >= 0) queue.splice(at, 1)
  }

  const wait = (flow: Limits, over?: AbortSignal): Promise<void> => new Promise<void>((go) => {
    const place: Place = { flow, go }
    queue.push(place)
    over?.addEventListener("abort", () => leave((each) => each === place), { once: true })
    pass()
  })

  return {
    take: async (limits = {}) => {
      // An object of its own, so it also tells this flow apart from every other.
      const flow: Limits = { ...limits }
      let ended = false
      await wait(flow)
      return {
        rest: () => give(flow),
        resume: (over) => {
          if (ended || over?.aborted === true) return new Promise<void>(() => {})
          return holder === flow ? Promise.resolve() : wait(flow, over)
        },
        end: () => {
          ended = true
          leave((each) => each.flow === flow)
          give(flow)
        }
      }
    },
    spend: (bytes) => {
      spent += bytes
    },
    settled: () => !broken && holder === null && !collecting && queue.length === 0
      ? Promise.resolve()
      : new Promise<void>((wake) => idle.push(wake))
  }
}
