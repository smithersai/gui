/** Puts the fake agents first on PATH, in a folder of their own. */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export type Fakes = { home: string; down(vendor: string, fault: string): void; up(vendor: string): void; starts(): { vendor: string; argv: string[]; cwd: string; pid: number }[]; remove(): void }
export function installFakes(vendors = ["claude", "codex", "agy", "opencode", "cursor-agent"]): Fakes {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fake-agents-"))), bin = join(home, "bin")
  mkdirSync(bin)
  for (const v of ["claude", "codex", "agy", "opencode", "cursor-agent"]) {
    const file = join(bin, v)
    writeFileSync(file, vendors.includes(v) ? `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "agent.ts")}" ${v} "$@"\n` : "#!/bin/sh\nexit 1\n"); chmodSync(file, 0o755)
  }
  const before = process.env.PATH
  process.env.PATH = `${bin}:${before}`; process.env.FAKE_AGENTS = home
  return {
    home,
    down: (v, fault) => writeFileSync(join(home, `${v}.fault`), fault), up: (v) => rmSync(join(home, `${v}.fault`), { force: true }),
    starts: () => { try { return readFileSync(join(home, "starts.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) } catch { return [] } },
    remove: () => { process.env.PATH = before; delete process.env.FAKE_AGENTS; rmSync(home, { recursive: true, force: true }) }
  }
}
