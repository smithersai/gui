import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  control, DELAY_MS, hostile, LIMIT_MIB, measure, measureDelayed, peakOf, SETTINGS, STALL_MS
} from "../acceptance/surfaces-memory.ts"
import { HOLD_MS, STOP_MS } from "../surfaces/turns.ts"

test("the peaks are the last ones that time printed, in bytes, and a report without both is no measurement", () => {
  const report = [
    "        1.20 real         0.90 user         0.20 sys",
    "           134217728  maximum resident set size",
    "                   0  average shared memory size",
    "                9000  page reclaims",
    "            98566144  peak memory footprint"
  ].join("\n")
  expect(peakOf(report)).toEqual({ rss: 134_217_728, footprint: 98_566_144 })
  // The runner's own errors come before the report, so they never stand for it.
  expect(peakOf(`                   1  peak memory footprint\n${report}\n`)).toEqual({ rss: 134_217_728, footprint: 98_566_144 })
  expect(peakOf("time: sysctl kern.clockrate: Operation not permitted\n")).toBeNull()
  expect(peakOf("           134217728  maximum resident set size\n")).toBeNull()
})

// crates/app/src/surfaces_tests.rs checks what really reaches a runner that the app starts.
test("the app and the measurement give the runner the same settings of Bun", () => {
  const source = readFileSync(new URL("../../crates/app/src/surfaces/process.rs", import.meta.url), "utf8")
  const settings = [...source.matchAll(/\("(BUN_\w+)", "(\w+)"\)/g)].map(([, name, value]) => [name, value])
  expect(settings).toEqual(Object.entries(SETTINGS))
})

// A peak below the target does not prove that the setting works, so Bun itself is asked. It reports a million
// compilations of any function when its compiler is off, and the real number otherwise.
test("the measured runner starts as the app starts it, and Bun compiles nothing in it", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "studio-runner-start-")))
  try {
    const at = (name: string): string => join(folder, name)
    writeFileSync(at("probe.js"), `import { numberOfDFGCompiles } from "bun:jsc"
const next = (n) => n + 1
for (let n = 0; n < 1_000; n++) next(n)
console.log(numberOfDFGCompiles(next))
`)
    // Stands in front of Bun. It notes how it was started, asks Bun in the same environment and becomes the runner.
    writeFileSync(at("bun"), `#!/bin/sh
printf '%s\\n' "$@" > "${at("words")}"
env > "${at("env")}"
"${process.execPath}" --no-install --no-env-file "${at("probe.js")}" < /dev/null > "${at("compiles")}"
exec "${process.execPath}" "$@"
`)
    chmodSync(at("bun"), 0o700)
    const { flows, surprises } = await measure({ bun: at("bun"), cases: [control], rounds: 1 })
    expect([flows, surprises]).toEqual([1, []])

    const words = readFileSync(at("words"), "utf8").trimEnd().split("\n")
    expect(words.slice(0, -1)).toEqual(["--no-install", "--no-env-file", join(import.meta.dir, "../src/main.ts"), "surfaces", "--home"])
    // The four names that the app passes on, and those that a shell or macOS adds to the stand-in.
    const usual = new Set(["PATH", "HOME", "TMPDIR", "LANG", "PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"])
    const lines = readFileSync(at("env"), "utf8").trimEnd().split("\n")
    expect(lines.filter((line) => !usual.has(line.split("=")[0] ?? ""))).toEqual(["BUN_JSC_useJIT=false"])
    expect(readFileSync(at("compiles"), "utf8")).toBe("1000000\n")

    // Without the setting, as in every other process of Studio, the same Bun compiles.
    const env = { PATH: "/usr/bin:/bin", HOME: folder, TMPDIR: folder }
    const plain = spawnSync(process.execPath, ["--no-install", "--no-env-file", at("probe.js")], { cwd: folder, encoding: "utf8", env })
    expect([plain.status, plain.stderr]).toEqual([0, ""])
    expect(Number(plain.stdout)).toBeLessThan(1_000)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}, 60_000)

// Every flow ends with the sentence of its limit on any system. Only macOS tells the peaks, so only there do
// they count. acceptance/surfaces-memory.ts runs more rounds and compares them with a small flow.
test("hostile flows repeat in one runner, each stops at its own limit, and the peak stays below the target", async () => {
  const cases = hostile()
  const { flows, peak, surprises } = await measure({ cases, rounds: 5 })
  expect(surprises).toEqual([])
  expect(flows).toBe(cases.length * 5)
  if (process.platform !== "darwin") return
  if (peak === null) throw new Error("/usr/bin/time -l printed no peak, so nothing was measured.")
  expect(Math.max(peak.rss, peak.footprint) / 1024 / 1024).toBeLessThan(LIMIT_MIB)
}, 180_000)

// Real runner processes, the real lock of their store and the limits that the app has. It takes about 40 seconds,
// because it waits for all of them. Each runner is killed after its own limit, which is below the one here.
test("flows that wait for a person or for the engine stay below the target, and a second runner ends every one of them once", async () => {
  const { commands, flows, runners, stalledMs, surprises, waitedMs } = await measureDelayed({ rounds: 1 })
  expect(surprises).toEqual([])
  expect({ flows, commands, codes: runners.map(({ code }) => code) }).toEqual({ flows: 32, commands: 10, codes: [1, 0] })
  expect(waitedMs).toBeGreaterThanOrEqual(DELAY_MS)
  // The runner gave the engine all of its time, and then it ended by itself.
  expect(stalledMs).toBeGreaterThanOrEqual(HOLD_MS + STOP_MS)
  expect(stalledMs).toBeLessThan(STALL_MS)
  if (process.platform !== "darwin") return
  for (const { peak } of runners) {
    if (peak === null) throw new Error("/usr/bin/time -l printed no peak, so nothing was measured.")
    expect(Math.max(peak.rss, peak.footprint) / 1024 / 1024).toBeLessThan(LIMIT_MIB)
  }
}, 300_000)
