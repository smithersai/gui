/**
 * A folder that delegates its work belongs to one sandbox for good. These tests use the real marker, the real host and
 * the real command text. The sandbox is always scripted, so nothing here needs a network or a login.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { cloudDelegation, type Delegation, pinDelegation, preflight } from "../src/cloud-delegation.ts"
import { dispatchCommand, type Kind } from "../src/cloud-dispatch.ts"
import { checkMarker, keepMarker, MARKER_FILE, PIN_FILE } from "../src/state-reader.ts"
import { build, git, judge, makeProject, makeSettings, Peer, scripted } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SANDBOX = "sb-0a1b2c3d"
const OTHER = "sb-9z8y7x6w"
const RUN = "a1".repeat(32)
const RECEIPT = "b2".repeat(32)
const DIGEST = /^[0-9a-f]{64}$/
const SECRET = "fixture-token-5c1e"
const LOCAL = '{"minimumReader":1}\n'
const NAMED = `"delegation":{"sandbox":"${SANDBOX}","location":"cloud"}`
const BOUND = `{"minimumReader":2,${NAMED}}\n`
/** What `pinDelegation` throws. */
const MISMATCH = "This Studio folder does not match the cloud setting."
/** What the real host tells the person instead. */
const CHANGED = "Studio cannot confirm that this folder was set up to run its work this way. If it was made with cloud-serve, start cloud-serve again with the same sandbox and the same --home. Otherwise start with a new, empty folder."
/** What a host from before delegation understands. */
const OLD = { reads: 1, needs: 1 }
const BAD_SANDBOXES = [
  "", "sb-0a1b2c3", `${SANDBOX}4`, "sb-0A1B2C3D", "xx-0a1b2c3d", `${SANDBOX}\n`, `${SANDBOX}'\nid\n'`, "sb-$(id)abc",
  "sb-../../aa"
]

function fake(changes: Partial<Delegation> = {}): Delegation {
  return {
    sandbox: SANDBOX, location: "cloud", dispatch: async () => true,
    // Any order of the first places is valid, and this one is also the fair choice for the round of `preflight`.
    schedule: async ({ slots, queue }) => queue.map((_, place) => place).slice(0, slots).reverse(),
    ...changes
  }
}
/** Every way to open a bound folder that is not its own. */
const OTHERS = [undefined, fake({ sandbox: OTHER }), fake({ location: "local" })]

/** The whole text of a problem, because a value or a private path must never be part of it. */
function problem(act: () => unknown): string {
  try {
    act()
  } catch (error) {
    return error instanceof Error ? error.message : "not an error"
  }
  return "none"
}
const pin = (home: string, delegation?: Delegation): string => problem(() => pinDelegation(home, delegation))

/** An empty Studio folder without a host. */
function makeHome(): { readonly home: string; readonly marker: string; readonly copy: string } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-binding-")))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  return { home, marker: join(home, MARKER_FILE), copy: join(home, PIN_FILE) }
}

/** The text of the marker and of its second copy. */
const copies = (home: string): string[] =>
  [MARKER_FILE, PIN_FILE].map((name) => readFileSync(join(home, name), "utf8"))

/** The bytes, the rights and the last change of the folder and of everything directly in it. */
function snapshot(home: string): string[] {
  return [".", ...readdirSync(home).sort()].map((name) => {
    const path = join(home, name)
    const info = lstatSync(path)
    return `${name} ${info.mode} ${info.mtimeMs} ${info.isFile() ? readFileSync(path, "hex") : ""}`
  })
}

/** A real project and a real host with scripted models. */
function makeDesk() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  /** The models that answered, in order. */
  const ran: string[] = []
  const open = async (delegation?: Delegation, onReceiptPending?: () => void): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
      connect: ({ route }) => scripted(route, (prompt) => {
        ran.push(route.id)
        return route.id === "builder" ? build(prompt) : judge(prompt)
      }),
      ...(delegation === undefined ? {} : { delegation }),
      ...(onReceiptPending === undefined ? {} : { onReceiptPending })
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  return { base, home, marker: join(home, MARKER_FILE), open, project, ran }
}
const visit = (studio: Studio): Promise<Peer> => Peer.native(studio.socket, studio.tokens.native)
/** Every row that the client sees, as text. */
const shown = (page: Peer): string => JSON.stringify([...page.rows.values()])
const cloudIs = (page: Peer, state: "flows" | "paused"): boolean =>
  shown(page).includes(`"This Mac · Cloud ${state}"`)

/** Long enough for a host that retries on its own to give itself away. */
const QUIET_MS = 500
type Sent = readonly [Kind, string, string | undefined]

/** A sandbox that begins every run but loses the first confirmations of an attempt. */
function losing(losses: number) {
  const sent: Sent[] = []
  let left = losses
  const delegation = fake({
    dispatch: async (kind, run, receipt) => {
      sent.push([kind, run, receipt])
      if (kind !== "attempt" || receipt === undefined) return true
      left -= 1
      return left < 0
    }
  })
  return { delegation, sent, attempts: () => sent.filter(([kind]) => kind === "attempt") }
}

/** Answers as the real program does when the engine confirmed. */
const CONFIRM = 'echo "studio-cloud-dispatch $2 $3 $4 ${7:-parked}"'
/** What a command prints in `makeShell` for each removal of its temporary folder. */
const REMOVED = "rm -rf -- TEMP\n"
const SUCCESS = `studio-cloud-check ${SANDBOX} exited 0\n`

/**
 * Runs the real text of a command with its fixed places moved into a folder of the test. Small scripts stand in for
 * Node, `timeout` and `rm`. The one for `rm` prints its arguments first, so the output also shows the order.
 */
function makeShell(node: string, rm = 'exec /bin/rm "$@"') {
  const { home } = makeHome()
  const bin = join(home, "bin")
  const root = join(home, `studio-dispatch-${RUN}`)
  const programs = {
    // It reads the whole program first, so the pipe never breaks early.
    node: `cat >/dev/null\necho helper >"$TMPDIR/helper"\necho "$2" >>"$6/state/engine.db"\n${node}`,
    rm: `echo "rm $*"\n${rm}`,
    timeout: 'shift 2\nexec "$@"'
  }
  mkdirSync(bin)
  for (const [name, text] of Object.entries(programs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 })
  }
  const run = (receipt?: string) => {
    const command = dispatchCommand(SANDBOX, "check", RUN, receipt)
      // The quotes keep a temporary path with spaces in one piece.
      .replaceAll("/usr/local/bin", `"${bin}"`).replaceAll("/tmp/studio-dispatch-", `"${home}"/studio-dispatch-`)
    const { status, stdout } = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" })
    const output = stdout.replaceAll(root, "ROOT").replace(/ROOT\/tmp\.\w{6}/g, "TEMP")
    return { ok: status === 0, output }
  }
  return { root, run }
}

/** Retries as soon as the host has put the receipt aside, and returns how many receipts that affected. */
async function retry(studio: Studio): Promise<number> {
  for (let tries = 0; tries < 200; tries += 1) {
    const affected = await studio.retryReceipts()
    if (affected !== 0) return affected
    await Bun.sleep(20)
  }
  return 0
}

test("an unused folder is bound once, with only the sandbox and the location", () => {
  for (const location of ["cloud", "local"] as const) {
    const { home, marker, copy } = makeHome()
    const delegation = Object.assign(fake({ location }), { token: SECRET })
    expect([keepMarker(home), pin(home, delegation)]).toEqual([null, "none"])
    const text = BOUND.replace("cloud", location)
    expect(copies(home)).toEqual([text, text])
    expect([marker, copy].map((path) => statSync(path).mode & 0o777)).toEqual([0o600, 0o600])
    expect(readdirSync(home).sort()).toEqual([PIN_FILE, MARKER_FILE])

    const kept = snapshot(home)
    expect([keepMarker(home), pin(home, delegation)]).toEqual([null, "none"])
    expect(snapshot(home)).toEqual(kept)
  }
})

test("a crash before the binding leaves the folder free, and a crash after it leaves the folder bound", () => {
  const before: ReadonlyArray<(home: string) => void> = [
    () => {},
    (home) => writeFileSync(join(home, `${MARKER_FILE}.half`), '{"minimumReader":2,"del'),
    (home) => writeFileSync(join(home, MARKER_FILE), LOCAL)
  ]
  for (const crash of before) {
    const { home, marker } = makeHome()
    crash(home)
    expect([keepMarker(home), pin(home, fake()), readFileSync(marker, "utf8")]).toEqual([null, "none", BOUND])
  }
  // The second copy is still missing here, as after a crash between the two.
  for (const started of [false, true]) {
    const { home, marker } = makeHome()
    writeFileSync(marker, BOUND)
    if (started) mkdirSync(join(home, "workspaces"))
    const kept = snapshot(home)
    for (const other of OTHERS) expect([keepMarker(home), pin(home, other)]).toEqual([null, MISMATCH])
    expect(snapshot(home)).toEqual(kept)
    expect([keepMarker(home), pin(home, fake())]).toEqual([null, "none"])
    expect(copies(home)).toEqual([BOUND, BOUND])
  }
})

test("losing one copy never makes a bound folder local, and only the same start restores it", () => {
  for (const lost of [MARKER_FILE, PIN_FILE]) {
    const { home } = makeHome()
    expect(pin(home, fake())).toBe("none")
    mkdirSync(join(home, "workspaces"))
    rmSync(join(home, lost))
    const kept = snapshot(home)
    for (const other of OTHERS) {
      expect([checkMarker(home), keepMarker(home), pin(home, other)]).toEqual([null, null, MISMATCH])
    }
    expect(snapshot(home)).toEqual(kept)

    expect([keepMarker(home), pin(home, fake())]).toEqual([null, "none"])
    expect(copies(home)).toEqual([BOUND, BOUND])
    expect(pin(home)).toBe(MISMATCH)
  }
})

test("two copies that disagree open for nobody and stay as they are", () => {
  const different = [LOCAL, BOUND.replace(SANDBOX, OTHER), BOUND.replace("cloud", "local")]
  const pairs = different.flatMap((text) => [[text, BOUND], [BOUND, text]] as const)
  for (const [first, second] of pairs) {
    const { home, marker, copy } = makeHome()
    writeFileSync(marker, first)
    writeFileSync(copy, second)
    const kept = snapshot(home)
    for (const delegation of [fake(), ...OTHERS]) {
      expect([keepMarker(home), pin(home, delegation)]).toEqual([null, MISMATCH])
    }
    expect(snapshot(home)).toEqual(kept)
  }
})

test("older software stops at the number, and a later raise keeps the delegation", () => {
  const { home, marker } = makeHome()
  expect(pin(home, fake())).toBe("none")
  const kept = snapshot(home)
  expect([checkMarker(home, OLD), keepMarker(home, OLD), checkMarker(home)])
    .toEqual(["state_too_new", "state_too_new", null])
  expect(snapshot(home)).toEqual(kept)

  expect(keepMarker(home, { reads: 3, needs: 3 })).toBeNull()
  expect(readFileSync(marker, "utf8")).toBe(`{"minimumReader":3,${NAMED}}\n`)
  expect([checkMarker(home), pin(home, fake()), pin(home)]).toEqual(["state_too_new", MISMATCH, MISMATCH])
})

test("a damaged or hostile marker opens for nobody and stays as it is", () => {
  const { home, marker, copy } = makeHome()
  const real = makeHome()
  writeFileSync(real.marker, BOUND)
  const delegations = [
    "null", "1", `"${SANDBOX}"`, "[]", "{}", `["${SANDBOX}","cloud"]`, `{"sandbox":"${SANDBOX}"}`, '{"location":"cloud"}',
    `{"sandbox":["${SANDBOX}"],"location":"cloud"}`, `{"sandbox":"${SANDBOX}\\n","location":"cloud"}`,
    `{"sandbox":"${SANDBOX}","location":"Cloud"}`, `{"sandbox":"${SANDBOX}","location":"cloud","token":"x"}`,
    `{"__proto__":{"sandbox":"${SANDBOX}","location":"cloud"}}`
  ]
  const texts = [
    "", "{", "null", "1", '{"minimumReader":2}', '{"minimumReader":2,',
    ...delegations.map((value) => `{"minimumReader":2,"delegation":${value}}`),
    `{${NAMED}}`, `{"minimumReader":1,${NAMED}}`, '{"minimumReader":1,"delegation":null}', `{"minimumReader":3,${NAMED}}`,
    `{"minimumReader":"2",${NAMED}}`, `{"minimumReader":2.5,${NAMED}}`, `${BOUND}${" ".repeat(1024)}`,
    `{"__proto__":{"minimumReader":2,${NAMED}}}`
  ]
  const ways = (path: string): ReadonlyArray<() => unknown> => [
    ...texts.map((text) => () => writeFileSync(path, text)),
    () => symlinkSync(real.marker, path), () => symlinkSync(join(real.home, "missing.json"), path),
    () => mkdirSync(path), () => execFileSync("/usr/bin/mkfifo", [path])
  ]
  // Either copy can be the damaged one, and the other one is lost or as it should be.
  for (const [path, other] of [[marker, copy], [copy, marker]] as const) {
    for (const whole of [false, true]) {
      if (whole) writeFileSync(other, BOUND)
      for (const make of ways(path)) {
        make()
        const kept = snapshot(home)
        expect([pin(home), pin(home, fake())]).toEqual([MISMATCH, MISMATCH])
        expect(snapshot(home)).toEqual(kept)
        rmSync(path, { recursive: true })
      }
      rmSync(other, { force: true })
    }
  }
  expect(readFileSync(real.marker, "utf8")).toBe(BOUND)

  // The order of the fields means nothing, and a later version may add one beside the delegation.
  const extended = `{"note":"later","delegation":{"location":"cloud","sandbox":"${SANDBOX}"},"minimumReader":2}`
  for (const path of [marker, copy]) writeFileSync(path, extended)
  const kept = snapshot(home)
  expect([keepMarker(home), pin(home, fake())]).toEqual([null, "none"])
  expect(snapshot(home)).toEqual(kept)
})

test("a folder that was used without a delegation stays local for good", () => {
  const places: ReadonlyArray<(path: string) => unknown> = [
    (path) => mkdirSync(path), (path) => writeFileSync(path, ""), (path) => symlinkSync(`${path}-missing`, path)
  ]
  for (const text of [undefined, LOCAL]) {
    for (const make of places) {
      const { home, marker } = makeHome()
      if (text !== undefined) writeFileSync(marker, text)
      make(join(home, "workspaces"))
      const kept = snapshot(home)
      expect([pin(home, fake()), pin(home), checkMarker(home, OLD)]).toEqual([MISMATCH, "none", null])
      expect(snapshot(home)).toEqual(kept)
    }
  }
})

test("a delegation that is not valid never reaches the folder", () => {
  const { home } = makeHome()
  for (const sandbox of BAD_SANDBOXES) {
    expect(pin(home, fake({ sandbox }))).toBe(MISMATCH)
    expect(problem(() => cloudDelegation(sandbox, ""))).toBe("The sandbox id is not valid.")
  }
  expect(pin(home, fake({ location: "moon" as never }))).toBe(MISMATCH)
  expect(problem(() => cloudDelegation(SANDBOX, ""))).toBe("The cloud connection is not ready.")
  expect(readdirSync(home)).toEqual([])
})

test("preflight begins a new run each time and then confirms it with a receipt of its own", async () => {
  const { signal } = new AbortController()
  const sent: Array<readonly [Kind, string, string | undefined]> = []
  const delegation = fake({
    dispatch: async (kind, run, receipt, given) => {
      sent.push([kind, run, receipt])
      return given === signal
    }
  })
  expect(await preflight(delegation, signal)).toBe(true)
  expect(await preflight(delegation, signal)).toBe(true)
  const digests = [sent[0]?.[1], sent[1]?.[2], sent[2]?.[1], sent[3]?.[2]].map((digest) => digest ?? "")
  const [run = "", receipt = "", nextRun = "", nextReceipt = ""] = digests
  expect(sent).toEqual([
    ["check", run, undefined], ["check", run, receipt], ["check", nextRun, undefined], ["check", nextRun, nextReceipt]
  ])
  expect(digests.every((digest) => DIGEST.test(digest))).toBe(true)
  expect(new Set(digests).size).toBe(4)
})

test("preflight fails after any refusal, error or stop, and sends nothing more", async () => {
  type Way = (stop: () => void) => boolean
  const yes: Way = () => true
  const no: Way = () => false
  const broken: Way = () => {
    throw new Error("private detail")
  }
  const stopped: Way = (stop) => {
    stop()
    return true
  }
  const cases: ReadonlyArray<readonly Way[]> = [[no], [broken], [stopped], [yes, no], [yes, broken], [yes, stopped]]
  for (const ways of cases) {
    const control = new AbortController()
    let calls = 0
    const delegation = fake({ dispatch: async () => ways[calls++]?.(() => control.abort()) ?? true })
    expect(await preflight(delegation, control.signal)).toBe(false)
    expect(calls).toBe(ways.length)
  }

  let calls = 0
  const delegation = fake({
    dispatch: async () => {
      calls += 1
      return true
    }
  })
  expect([await preflight(delegation, AbortSignal.abort()), calls]).toEqual([false, 0])
})

test("preflight begins a run only after the sandbox made one fair choice for a known round", async () => {
  const { signal } = new AbortController()
  const steps: unknown[] = []
  const delegation = fake({
    schedule: async (round, given) => {
      // The answer takes a moment, so a run that does not wait for it would be the first step.
      await Bun.sleep(5)
      steps.push([round, given === signal])
      return [1, 0]
    },
    dispatch: async (kind, _, receipt, given) =>
      steps.push([kind, receipt === undefined ? "begin" : "finish", given === signal]) > 0
  })
  expect(await preflight(delegation, signal)).toBe(true)
  expect(steps).toEqual([
    [{ slots: 2, busy: [1, 0], queue: [0, 1, 1] }, true], ["check", "begin", true], ["check", "finish", true]
  ])
})

test("preflight dispatches nothing when the choice is missing, wrong, broken or stopped", async () => {
  let dispatched = 0
  const dispatch = async (): Promise<boolean> => ++dispatched > 0
  const { signal } = new AbortController()
  const bare = { sandbox: SANDBOX, dispatch }
  expect([await preflight({ ...bare, location: "cloud" }, signal), dispatched]).toEqual([false, 0])

  const ways: ReadonlyArray<(stop: () => void) => readonly number[] | null> = [
    ...[null, [], [1], [0, 1], [1, 1], [1, 2], [1, 0, 2], [1, Number.NaN]].map((choice) => () => choice),
    () => {
      throw new Error("private detail")
    },
    (stop) => {
      stop()
      return [1, 0]
    }
  ]
  for (const way of ways) {
    const control = new AbortController()
    let asked = 0
    const delegation = fake({
      dispatch,
      schedule: async () => {
        asked += 1
        return way(() => control.abort())
      }
    })
    expect([await preflight(delegation, control.signal), asked, dispatched]).toEqual([false, 1, 0])
    // After a stop it does not even ask.
    control.abort()
    expect([await preflight(delegation, control.signal), asked, dispatched]).toEqual([false, 1, 0])
  }
  // Only a local delegation can go without a schedule, and a wrong choice stops it too.
  expect(await preflight(fake({ location: "local", dispatch, schedule: async () => null }), signal)).toBe(false)
  expect([await preflight({ ...bare, location: "local" }, signal), dispatched]).toEqual([true, 2])
})

test("a command varies only in the sandbox, the kind and the two digests", () => {
  const run = "c3".repeat(32)
  const receipt = "d4".repeat(32)
  const programs = new Set<string | undefined>()
  for (const kind of ["attempt", "review", "check"] as const) {
    const begin = dispatchCommand(SANDBOX, kind, RUN)
    const finish = dispatchCommand(SANDBOX, kind, RUN, RECEIPT)
    expect(begin).toContain(`"studio-cloud-dispatch begin ${kind} ${RUN} parked"`)
    expect(finish).toContain(`"studio-cloud-dispatch finish ${kind} ${RUN} ${RECEIPT}"`)
    expect(dispatchCommand(OTHER, kind, run)).toBe(begin.replaceAll(SANDBOX, OTHER).replaceAll(RUN, run))
    expect(dispatchCommand(OTHER, kind, run, receipt))
      .toBe(finish.replaceAll(SANDBOX, OTHER).replaceAll(RUN, run).replaceAll(RECEIPT, receipt))
    for (const command of [begin, finish]) {
      // The whole script is one quoted argument, so nothing in it can end the quote.
      expect(command.split("'")).toHaveLength(3)
      programs.add(/printf %s "([A-Za-z0-9+/=]+)"/.exec(command)?.[1])
    }
  }
  expect([programs.size, programs.has(undefined)]).toEqual([1, false])
})

test("a command removes only its temporary folder, once and before its marker", () => {
  const { root, run } = makeShell(CONFIRM)
  expect(run()).toEqual({ ok: true, output: REMOVED + SUCCESS })
  expect(readdirSync(root)).toEqual(["check"])
  expect(run(RECEIPT)).toEqual({ ok: true, output: REMOVED + SUCCESS })
  // A repeated begin stops before it has a folder of its own, so it removes nothing.
  expect(run()).toEqual({ ok: false, output: "" })
  // The store outlives every command.
  expect(readdirSync(root)).toEqual(["check"])
  expect(readFileSync(join(root, "check", "state", "engine.db"), "utf8")).toBe("begin\nfinish\n")
})

test("a command that fails still removes its temporary folder once and prints no marker", () => {
  for (const node of ["exit 3", "exit 0", "echo other", `${CONFIRM}\nexit 3`]) {
    const { root, run } = makeShell(node)
    expect(run()).toEqual({ ok: false, output: REMOVED })
    expect(readdirSync(root)).toEqual(["check"])
  }
})

test("a finish that fails cleans up once, keeps older data and succeeds when it is repeated", () => {
  // Every call adds its stage to the store first, so only the first finish counts exactly one.
  const { root, run } = makeShell(`[ "$(grep -c finish "$6/state/engine.db")" != 1 ] || exit 3\n${CONFIRM}`)
  expect(run()).toEqual({ ok: true, output: REMOVED + SUCCESS })
  const existing = join(root, "tmp.existing")
  writeFileSync(existing, "kept")
  for (const expected of [{ ok: false, output: REMOVED }, { ok: true, output: REMOVED + SUCCESS }]) {
    expect(run(RECEIPT)).toEqual(expected)
    expect(readdirSync(root).sort()).toEqual(["check", "tmp.existing"])
    expect(readFileSync(existing, "utf8")).toBe("kept")
  }
  expect(readFileSync(join(root, "check", "state", "engine.db"), "utf8")).toBe("begin\nfinish\nfinish\n")
})

test("a temporary folder that cannot be removed is tried once and fails the command", () => {
  for (const node of [CONFIRM, "exit 3"]) {
    const { run } = makeShell(node, "exit 1")
    expect(run()).toEqual({ ok: false, output: REMOVED })
  }
})

test("a malformed or hostile value never becomes part of a command", () => {
  /** As long as a digest, so only its characters can give it away. */
  const hostile = (text: string): string => text + RUN.slice(text.length)
  const digests: readonly unknown[] = [
    "", RUN.slice(1), `${RUN}0`, RUN.toUpperCase(), `${RUN}\n`, `\n${RUN}`, hostile("$(id)"), hostile("`id`"),
    hostile("'\nid\n'"), hostile('" && id "'), hostile("../../"), hostile("\0"), null, 7, {}
  ]
  for (const value of digests) {
    expect(problem(() => dispatchCommand(SANDBOX, "check", value as string))).toBe("The cloud run is not valid.")
    expect(problem(() => dispatchCommand(SANDBOX, "check", RUN, value as string))).toBe("The cloud receipt is not valid.")
  }
  for (const kind of ["", "Check", "check ", "check\nid", "check && id", "$(id)", "../check", "proposal", "__proto__"]) {
    expect(problem(() => dispatchCommand(SANDBOX, kind as Kind, RUN))).toBe("The kind of cloud job is not valid.")
  }
  for (const sandbox of BAD_SANDBOXES) {
    expect(problem(() => dispatchCommand(sandbox, "check", RUN))).toBe("The sandbox id is not valid.")
  }
})

test("the real host shows the cloud flows, keeps no secret and opens a bound folder only the same way", async () => {
  const { home, marker, open } = makeDesk()
  const first = await open(Object.assign(fake(), { token: SECRET }))
  const page = await visit(first)
  await page.until(() => shown(page).includes('"This Mac · Cloud flows"'))
  expect(shown(page)).not.toContain(SECRET)
  expect(await first.close()).toBe(true)
  expect(readFileSync(marker, "utf8")).toBe(BOUND)
  const files = readdirSync(home, { recursive: true, encoding: "utf8" })
    .map((path) => join(home, path)).filter((path) => lstatSync(path).isFile())
  expect(files.filter((path) => readFileSync(path).includes(SECRET))).toEqual([])

  for (const other of OTHERS) {
    await expect(open(other)).rejects.toThrow(CHANGED)
    expect(readFileSync(marker, "utf8")).toBe(BOUND)
  }
  const again = await open(fake())
  const later = await visit(again)
  await later.until(() => shown(later).includes('"This Mac · Cloud flows"'))
  expect(await again.close()).toBe(true)
  expect(copies(home)).toEqual([BOUND, BOUND])

  // Without its marker the folder is still not a local one, and the refused start does not make it one.
  rmSync(marker)
  await expect(open()).rejects.toThrow(CHANGED)
  expect(existsSync(marker)).toBe(false)
  expect(await (await open(fake())).close()).toBe(true)
  expect(copies(home)).toEqual([BOUND, BOUND])
})

test("the real host opens no state beside a marker that names no sandbox", async () => {
  const { home, marker, open } = makeDesk()
  const unnamed = '{"minimumReader":2}\n'
  mkdirSync(home, { mode: 0o700 })
  writeFileSync(marker, unnamed)
  for (const delegation of [undefined, fake()]) {
    await expect(open(delegation)).rejects.toThrow(CHANGED)
    expect([readFileSync(marker, "utf8"), existsSync(join(home, "workspaces"))]).toEqual([unnamed, false])
  }
  // Nothing of the refused starts is left in the way.
  rmSync(marker)
  expect(await (await open(fake())).close()).toBe(true)
  expect(readFileSync(marker, "utf8")).toBe(BOUND)
})

test("a lost confirmation pauses the real host until a retry confirms the same receipt", async () => {
  const { base, open, project, ran } = makeDesk()
  const { attempts, delegation, sent } = losing(2)
  let pending = 0
  const first = await open(delegation, () => {
    pending += 1
  })
  const page = await visit(first)
  await page.until(() => cloudIs(page, "flows"))
  const id = await page.start("append src/slug.ts export const limit = 40", base)
  await page.until(() => pending > 0 && cloudIs(page, "paused"))
  expect(cloudIs(page, "flows")).toBe(false)
  const run = attempts()[0]?.[1] ?? ""
  const receipt = attempts()[1]?.[2] ?? ""
  expect([run, receipt].every((digest) => DIGEST.test(digest))).toBe(true)
  const begin: Sent = ["attempt", run, undefined]
  const finish: Sent = ["attempt", run, receipt]

  // Nothing is sent without a retry, and the unconfirmed result stays unseen.
  const waiting = [...sent]
  await Bun.sleep(QUIET_MS)
  expect(sent).toEqual(waiting)
  expect(attempts()).toEqual([begin, finish])
  expect(ran).toEqual(["builder"])
  expect(page.task(id).candidate?.digest).toBeUndefined()

  expect(await retry(first)).toBe(1)
  await page.until(() => attempts().length === 3 && cloudIs(page, "paused"))
  expect(page.task(id).candidate?.digest).toBeUndefined()
  expect(await retry(first)).toBe(1)
  await page.until(() => page.task(id).phase === "review" && cloudIs(page, "flows"))
  await first.idle()
  expect(cloudIs(page, "paused")).toBe(false)
  expect(attempts()).toEqual([begin, finish, finish, finish])
  expect(ran).toEqual(["builder", "second"])

  // Every check and review began once and was confirmed once.
  const others = sent.filter(([kind]) => kind !== "attempt")
  expect(new Set(others.map(([kind]) => kind))).toEqual(new Set<Kind>(["check", "review"]))
  expect(others).toHaveLength(2 * new Set(others.map(([, digest]) => digest)).size)

  // A new start repeats nothing, and the approved change reaches the repository without the cloud.
  const confirmed = [...sent]
  expect(await first.close()).toBe(true)
  const again = await open(delegation)
  const later = await visit(again)
  await later.until(() => cloudIs(later, "flows"))
  expect(later.task(id).phase).toBe("review")
  expect(await again.retryReceipts()).toBe(0)
  expect((await later.approve(id)).t).not.toBe("refused")
  await later.until(() => git(project, "log", "--all", "--format=%H", "-S", "export const limit = 40") !== "")
  await again.idle()
  expect(sent).toEqual(confirmed)
  expect(ran).toEqual(["builder", "second"])
})

test("Stop during a lost confirmation ends the task without the cloud or another local run", async () => {
  const { base, open, ran } = makeDesk()
  const { attempts, delegation, sent } = losing(Number.POSITIVE_INFINITY)
  const first = await open(delegation)
  const page = await visit(first)
  const id = await page.start("append src/slug.ts export const limit = 40", base)
  await page.until(() => cloudIs(page, "paused"))
  // The row has to be at rest, because Stop names its exact revision.
  await Bun.sleep(QUIET_MS)
  expect(attempts()).toHaveLength(2)
  const waiting = [...sent]

  const { revision } = page.task(id)
  const reply = await page.ask({ t: "submit", tag: "task.stop", payload: {}, expect: { task: id, revision } })
  expect(reply.t).toBe("accepted")
  await page.until(() => page.task(id).phase === "stopped" && cloudIs(page, "flows"))
  expect(cloudIs(page, "paused")).toBe(false)
  expect(await first.retryReceipts()).toBe(0)
  await Bun.sleep(QUIET_MS)
  expect(sent).toEqual(waiting)
  expect(ran).toEqual(["builder"])

  expect(await first.close()).toBe(true)
  const again = await open(delegation)
  const later = await visit(again)
  await later.until(() => cloudIs(later, "flows"))
  expect(later.task(id).phase).toBe("stopped")
  expect(await again.retryReceipts()).toBe(0)
  expect(sent).toEqual(waiting)
  expect(ran).toEqual(["builder"])
})

test("the real host keeps a local folder local, with its work and its plain name", async () => {
  const { base, marker, open } = makeDesk()
  const first = await open()
  const page = await visit(first)
  await page.until(() => shown(page).includes('"This Mac"'))
  expect(shown(page)).not.toContain("Cloud flows")
  const id = await page.start("append src/slug.ts export const limit = 40", base)
  await page.until(() => page.task(id).phase === "review")
  await first.idle()
  expect(await first.close()).toBe(true)
  expect(readFileSync(marker, "utf8")).toBe(LOCAL)

  await expect(open(fake())).rejects.toThrow(CHANGED)
  expect(readFileSync(marker, "utf8")).toBe(LOCAL)

  const second = await open()
  const later = await visit(second)
  expect(later.task(id).phase).toBe("review")
  expect(shown(later)).not.toContain("Cloud flows")
  expect(readFileSync(marker, "utf8")).toBe(LOCAL)
})
