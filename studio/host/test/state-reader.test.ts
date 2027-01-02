/**
 * No host opens a folder that only a later version can read. Each test starts the real host. No later version exists
 * yet, so the same code marks the folder with the numbers that one would have.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import {
  lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync
} from "node:fs"
import { dirname, join } from "node:path"
import { openStudio, type Studio } from "../src/app.ts"
import { checkMarker, keepMarker, MARKER_FILE } from "../src/state-reader.ts"
import { branches } from "./support/hosts.ts"
import { writeSettings } from "./support/proposals.ts"
import { build, fingerprint, judge, makeProject, makeSettings, Peer, scripted } from "./support/scripted.ts"

setDefaultTimeout(60_000)

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const REQUEST = "append src/slug.ts export const limit = 40"
const MARKER = '{"minimumReader":1}\n'
const TOO_NEW = "A newer version of Studio has used this folder, and this version cannot read its work safely. This start changed none of it. Open the newer version again, or restore the whole Studio folder from the backup made before the update."
const DAMAGED = "reader.json in it is damaged"
/** The number 2 belongs to folders that delegate their work, as cloud-binding.test.ts shows. A later version starts at 3. */
const LATER = { reads: 3, needs: 3 }

function makeDesk() {
  const { base, project, root } = makeProject()
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  /** Every prompt that reached a scripted model, across all hosts of this desk. */
  const prompts: string[] = []
  const open = async (): Promise<Studio> => {
    const studio = await openStudio({
      home, settings: makeSettings(project), assets: new Map([["/index.html", "<!doctype html><title>Studio</title>"]]),
      connect: ({ route }) => scripted(route, (prompt) => {
        prompts.push(route.id)
        return route.id === "builder" ? build(prompt) : judge(prompt)
      })
    })
    cleanups.push(() => studio.close())
    await studio.idle()
    return studio
  }
  /** A finished change that waits for a person, in a host that has ended. */
  const work = async (): Promise<string> => {
    const studio = await open()
    const page = await Peer.native(studio.socket, studio.tokens.native)
    const id = await page.start(REQUEST, base)
    await page.until(() => page.task(id).phase === "review")
    await studio.idle()
    expect(await studio.close()).toBe(true)
    return id
  }
  return { home, marker: join(home, MARKER_FILE), open, project, prompts, root, work }
}

/** Everything in the folder, with the bytes, the rights and the last change of each file. */
function snapshot(home: string): Record<string, string> {
  const paths = ["", ...readdirSync(home, { recursive: true, encoding: "utf8" }).sort()]
  return Object.fromEntries(paths.map((path) => {
    const full = join(home, path)
    const info = lstatSync(full)
    return [path, `${info.mode} ${info.mtimeMs} ${info.isFile() ? readFileSync(full, "hex") : ""}`]
  }))
}

/** The command that the Mac app runs. A host that did start would be ended after the time limit, with no exit code. */
function serve(home: string): { readonly code: number | null; readonly out: string; readonly err: string } {
  const main = join(import.meta.dir, "../src/main.ts")
  const { status, stderr, stdout } = spawnSync(process.execPath, ["--no-install", main, "serve", "--home", home], {
    encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
    env: { PATH: "/usr/bin:/bin", HOME: dirname(home), TMPDIR: process.env.TMPDIR ?? "/tmp" }
  })
  return { code: status, out: stdout, err: stderr }
}

test("a host refuses work of a later version, changes nothing, and a complete backup brings the earlier work back", async () => {
  const { home, open, project, prompts, root, work } = makeDesk()
  const id = await work()
  writeSettings(home, project)
  const [sent, repository] = [[...prompts], fingerprint(project)]
  const backup = join(root, "backup")
  execFileSync("/bin/cp", ["-Rp", home, backup])

  expect(keepMarker(home, LATER)).toBeNull()
  const before = snapshot(home)
  expect(serve(home)).toEqual({ code: 1, out: "", err: `${TOO_NEW}\n` })
  await expect(open()).rejects.toThrow(TOO_NEW)
  expect(snapshot(home)).toEqual(before)
  // The Mac app drops a longer line and then shows no reason at all.
  expect(Buffer.byteLength(TOO_NEW)).toBeLessThanOrEqual(400)

  // As mac/RELEASE.md says: the newer folder is kept under another name, and a copy of the backup takes its place.
  renameSync(home, join(root, "newer"))
  execFileSync("/bin/cp", ["-Rp", backup, home])
  const studio = await open()
  const page = await Peer.native(studio.socket, studio.tokens.native)
  expect(page.tasks()).toHaveLength(1)
  expect(page.task(id)).toMatchObject({ text: REQUEST, phase: "review" })
  expect([prompts, branches(project), fingerprint(project)]).toEqual([sent, ["main"], repository])
})

test("a folder from before the marker opens with its work and gets one, and later starts leave it alone", async () => {
  const { home, marker, open, prompts, work } = makeDesk()
  const id = await work()
  expect([readFileSync(marker, "utf8"), statSync(marker).mode & 0o777]).toEqual([MARKER, 0o600])

  rmSync(marker)
  const sent = [...prompts]
  const second = await open()
  const page = await Peer.native(second.socket, second.tokens.native)
  expect(page.task(id)).toMatchObject({ text: REQUEST, phase: "review" })
  expect([readFileSync(marker, "utf8"), prompts]).toEqual([MARKER, sent])
  await second.close()

  // A later version may add a field. It means nothing here and stays.
  const extended = '{"minimumReader":1,"note":"later"}'
  writeFileSync(marker, extended)
  const { ino, mtimeMs } = statSync(marker)
  await (await open()).close()
  expect([readFileSync(marker, "utf8"), statSync(marker).ino, statSync(marker).mtimeMs]).toEqual([extended, ino, mtimeMs])
  expect(readdirSync(home).filter((name) => name.startsWith(MARKER_FILE))).toEqual([MARKER_FILE])
})

test("a refused start does not even create the lease, whatever is in the place of the marker", async () => {
  const { home, marker, open, root } = makeDesk()
  mkdirSync(home, { mode: 0o700 })
  const real = join(root, "real.json")
  writeFileSync(real, MARKER)
  const texts = [
    "", "{", "null", "1", "[]", "{}", '{"minimumReader":"1"}', '{"minimumReader":0}', '{"minimumReader":-1}',
    '{"minimumReader":1.5}', '{"minimumReader":1e400}', `${MARKER}${" ".repeat(1024)}`
  ]
  const ways: ReadonlyArray<readonly [string, () => unknown]> = [
    ...texts.map((text) => [DAMAGED, () => writeFileSync(marker, text)] as const),
    [DAMAGED, () => symlinkSync(real, marker)], [DAMAGED, () => symlinkSync(join(root, "missing.json"), marker)],
    [DAMAGED, () => mkdirSync(marker)], [DAMAGED, () => execFileSync("/usr/bin/mkfifo", [marker])],
    [TOO_NEW, () => writeFileSync(marker, '{"minimumReader":3}')]
  ]
  for (const [problem, make] of ways) {
    make()
    await expect(open()).rejects.toThrow(problem)
    expect(readdirSync(home)).toEqual([MARKER_FILE])
    rmSync(marker, { recursive: true })
  }
  // Nothing of the refused starts is left in the way.
  expect(await (await open()).close()).toBe(true)
  expect(readFileSync(marker, "utf8")).toBe(MARKER)
})

test("the number never goes down, also when a later host could still write for earlier ones", () => {
  const { home, marker } = makeDesk()
  mkdirSync(home, { mode: 0o700 })
  expect([checkMarker(home), readdirSync(home)]).toEqual([null, []])
  expect([keepMarker(home), readFileSync(marker, "utf8")]).toEqual([null, MARKER])
  expect([keepMarker(home, LATER), readFileSync(marker, "utf8")]).toEqual([null, '{"minimumReader":3}\n'])
  expect([keepMarker(home, { reads: 4, needs: 1 }), readFileSync(marker, "utf8")]).toEqual([null, '{"minimumReader":3}\n'])
  expect([checkMarker(home), keepMarker(home), readFileSync(marker, "utf8")])
    .toEqual(["state_too_new", "state_too_new", '{"minimumReader":3}\n'])
})
