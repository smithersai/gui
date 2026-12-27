import { expect, spyOn, test } from "bun:test"
import { createClock } from "../src/clock"

/** Runs a synchronous body with hand-driven intervals, restoring the real timers afterwards. */
const withManualTicks = (body: (tick: () => void) => void): void => {
  const callbacks = new Set<() => void>()
  const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
    callbacks.add(callback)
    return callback
  }) as unknown as typeof setInterval)
  const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((handle: unknown) => {
    callbacks.delete(handle as () => void)
  }) as unknown as typeof clearInterval)
  try {
    body(() => {
      for (const callback of [...callbacks]) callback()
    })
  } finally {
    setSpy.mockRestore()
    clearSpy.mockRestore()
  }
}

test("a changed sample notifies each active subscriber exactly once per tick", () => {
  withManualTicks(tick => {
    let source = 1
    let first = 0
    let second = 0
    const clock = createClock(() => source, 1000)
    const stopFirst = clock.subscribe(() => { first++ })
    const stopSecond = clock.subscribe(() => { second++ })
    expect([first, second]).toEqual([0, 0])
    source = 2
    tick()
    expect([first, second]).toEqual([1, 1])
    source = 3
    tick()
    expect([first, second]).toEqual([2, 2])
    stopFirst()
    source = 4
    tick()
    expect([first, second]).toEqual([2, 3])
    expect(clock.snapshot()).toBe(4)
    stopSecond()
  })
})

test("a NaN sample counts as unchanged on the immediate subscribe tick", () => {
  withManualTicks(() => {
    let notifications = 0
    const clock = createClock(() => NaN, 1000)
    const stop = clock.subscribe(() => { notifications++ })
    expect(notifications).toBe(0)
    expect(clock.snapshot()).toBeNaN()
    stop()
  })
})

test("the same sampled object reference does not notify across ticks", () => {
  withManualTicks(tick => {
    const source = { value: 1 }
    let samples = 0
    let notifications = 0
    const clock = createClock(() => {
      samples++
      return source
    }, 1000)
    const stop = clock.subscribe(() => { notifications++ })
    const sampledOnSubscribe = samples
    source.value = 2
    tick()
    tick()
    expect(samples).toBe(sampledOnSubscribe + 2)
    expect(notifications).toBe(0)
    expect(clock.snapshot()).toBe(source)
    stop()
  })
})

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test("clock snapshots stay stable until notification and stop with the last reader", async () => {
  let source = 1
  const clock = createClock(() => source, 5)
  source = 2
  expect(clock.snapshot()).toBe(1)
  let notifications = 0
  const first = clock.subscribe(() => notifications++)
  const second = clock.subscribe(() => notifications++)
  expect(clock.snapshot()).toBe(2)
  source = 3
  await sleep(20)
  expect(clock.snapshot()).toBe(3)
  const before = notifications
  await sleep(20)
  expect(notifications).toBe(before)
  first()
  source = 4
  await sleep(20)
  expect(clock.snapshot()).toBe(4)
  second()
  source = 5
  await sleep(20)
  expect(clock.snapshot()).toBe(4)
  const reconnect = clock.subscribe(() => {})
  expect(clock.snapshot()).toBe(5)
  reconnect()
})

test("a paused clock does not advance or notify", async () => {
  let source = 1
  const clock = createClock(() => source, 5, false)
  let notifications = 0
  const stop = clock.subscribe(() => notifications++)
  source = 2
  await sleep(20)
  expect(clock.snapshot()).toBe(1)
  expect(notifications).toBe(0)
  stop()
})
