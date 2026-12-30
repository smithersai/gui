import { expect, test } from "bun:test"
import { dirname } from "node:path"
import { type FileInfo, findGit, GIT, type GitHost, type RunOptions, SYSTEM } from "../src/git-program.ts"

const XCODE = "/Applications/Xcode.app/Contents/Developer"
const TOOLS = "/Library/Developer/CommandLineTools"
/** The answer of xcrun. It differs from the selected tools, so each result tells who gave it. */
const ASKED = "/Library/Developer/Toolchains/Asked.xctoolchain/usr/bin/git"

const SELECT = "/usr/bin/xcode-select"
const XCRUN = "/usr/bin/xcrun"

const FOLDER: FileInfo = { mode: 0o040755, uid: 0, gid: 0 }
const PROGRAM: FileInfo = { mode: 0o100755, uid: 0, gid: 0 }

interface Mac {
  /** Where the tools are installed. */
  readonly developer?: string
  /** What each program prints. An error stands for every way in which it can fail. */
  readonly selected?: string | Error
  readonly asked?: string | Error
  /** Replaces what one path is. Null removes it. */
  readonly files?: Readonly<Record<string, FileInfo | null>>
  readonly links?: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string>>
  readonly platform?: string
}

/** A pretended Mac. Nothing here reads this computer or starts a program. */
function mac(options: Mac) {
  const { asked = `${ASKED}\n`, developer = XCODE, env = {}, files = {}, links = {}, platform = "darwin" } = options
  const { selected = `${developer}\n` } = options
  const entries = new Map<string, FileInfo | null>()
  for (const program of [`${developer}/usr/bin/git`, ASKED]) {
    entries.set(program, PROGRAM)
    for (let at = program; at !== "/";) entries.set(at = dirname(at), FOLDER)
  }
  // As macOS ships it.
  entries.set("/Applications", { mode: 0o040775, uid: 0, gid: 80 })
  for (const [path, info] of Object.entries(files)) entries.set(path, info)

  const calls: Array<{ program: string; args: readonly string[]; options: RunOptions }> = []
  const host: GitHost = {
    platform, env,
    run: async (program, args, options) => {
      calls.push({ program, args, options })
      const answer = program === SELECT ? selected : program === XCRUN ? asked : new Error("unexpected program")
      if (answer instanceof Error) throw answer
      return answer
    },
    realpath: (path) => links[path] ?? path,
    lstat: (path) => {
      const info = entries.get(path) ?? null
      if (info === null) throw new Error("ENOENT")
      return info
    }
  }
  return { host, calls, started: () => calls.map(({ program }) => program) }
}

test("the selected tools answer at once and xcrun never starts", async () => {
  const places = [
    XCODE, TOOLS, "/Applications/Xcode-beta.app/Contents/Developer", "/Applications/Xcode_99.1.2.app/Contents/Developer",
    "/Applications/Xcode 99.app/Contents/Developer"
  ]
  for (const developer of places) {
    for (const selected of [`${developer}\n`, developer]) {
      // The environment of this process reaches neither the question nor the answer.
      const { calls, host } = mac({ developer, selected, env: { PATH: "/tmp/planted", GIT_EXEC_PATH: "/tmp/planted" } })
      expect(await findGit(host)).toBe(`${developer}/usr/bin/git`)
      expect(calls).toStrictEqual([{
        program: SELECT, args: ["--print-path"], options: { env: {}, timeout: 1_000, maxBuffer: 4_096, killSignal: "SIGKILL" }
      }])
    }
  }
})

test("tools named in the environment are left to xcrun, which sees that environment", async () => {
  for (const name of ["DEVELOPER_DIR", "SDKROOT", "TOOLCHAINS"]) {
    for (const value of [XCODE, ""]) {
      const { calls, host } = mac({ env: { [name]: value } })
      expect(await findGit(host)).toBe(ASKED)
      expect(calls).toStrictEqual([{ program: XCRUN, args: ["--find", "git"], options: { timeout: 10_000 } }])
    }
  }
})

test("an answer that is not exactly one usual place goes to xcrun", async () => {
  const answers = [
    "", "\n", "Developer\n", ` ${XCODE}\n`, `${XCODE}/\n`, `${XCODE}\n\n`, `${XCODE}\r\n`, `${XCODE}\0\n`, `${XCODE}\n${TOOLS}\n`,
    "/Applications/Xcode.app\n", "/Applications/Xcode.app/../Other.app/Contents/Developer\n", "/Applications/Other.app/Contents/Developer\n",
    "/Applications/Tools/Xcode.app/Contents/Developer\n", "/Users/ada/Applications/Xcode.app/Contents/Developer\n",
    "/Volumes/Disk/Applications/Xcode.app/Contents/Developer\n", "/Volumes/Disk/Library/Developer/CommandLineTools\n", "/opt/developer\n"
  ]
  for (const selected of answers) {
    const { host, started } = mac({ selected })
    // Every path looks safe here, so only the answer itself can be the reason.
    const lstat = (path: string): FileInfo => (path.endsWith("/git") ? PROGRAM : FOLDER)
    expect([selected, await findGit({ ...host, lstat })]).toEqual([selected, ASKED])
    expect(started()).toEqual([SELECT, XCRUN])
  }
})

test("selected tools that somebody else could change go to xcrun", async () => {
  const program = `${XCODE}/usr/bin/git`
  const folders = [
    "/", "/Applications", "/Applications/Xcode.app", "/Applications/Xcode.app/Contents", XCODE, `${XCODE}/usr`, `${XCODE}/usr/bin`
  ]
  const unsafe = folders.flatMap<readonly [string, FileInfo | null]>((path) => [
    [path, { ...FOLDER, uid: 501 }],
    [path, { ...FOLDER, mode: 0o040775 }],
    [path, { ...FOLDER, mode: 0o040757 }],
    [path, { ...FOLDER, mode: 0o120755 }],
    [path, PROGRAM],
    [path, null]
  ])
  unsafe.push(
    // Administrators may write in this one folder. Nobody else may, and they may not write below it.
    ["/Applications", { mode: 0o040775, uid: 0, gid: 20 }],
    ["/Applications", { mode: 0o040777, uid: 0, gid: 80 }],
    ["/Applications/Xcode.app", { mode: 0o040775, uid: 0, gid: 80 }],
    [program, { ...PROGRAM, uid: 501 }],
    [program, { ...PROGRAM, mode: 0o100775 }],
    [program, { ...PROGRAM, mode: 0o100757 }],
    [program, { ...PROGRAM, mode: 0o100644 }],
    [program, { ...PROGRAM, mode: 0o120755 }],
    [program, FOLDER],
    [program, null]
  )
  for (const [path, info] of unsafe) {
    const { host, started } = mac({ files: { [path]: info } })
    expect([path, info, await findGit(host)]).toEqual([path, info, ASKED])
    expect(started()).toEqual([SELECT, XCRUN])
  }
})

test("a failed question goes to the next program and at last to the launcher", async () => {
  const failed = new Error("missing, stopped in time, too much output or a bad exit code")
  const second = mac({ selected: failed })
  expect(await findGit(second.host)).toBe(ASKED)
  expect(second.started()).toEqual([SELECT, XCRUN])

  const last = mac({ selected: failed, asked: failed })
  expect(await findGit(last.host)).toBe(GIT)
  expect(last.started()).toEqual([SELECT, XCRUN])
})

test("xcrun may name any place, but only a real program that root alone can change", async () => {
  const selected = new Error("no tools are selected")
  const link = "/opt/tools/git"
  expect(await findGit(mac({ selected, asked: `${link}\n`, links: { [link]: ASKED } }).host)).toBe(ASKED)

  const unsafe = [
    { ...PROGRAM, uid: 501 }, { ...PROGRAM, mode: 0o100775 }, { ...PROGRAM, mode: 0o100757 }, { ...PROGRAM, mode: 0o100644 }, FOLDER, null
  ]
  for (const info of unsafe) {
    expect([info, await findGit(mac({ selected, files: { [ASKED]: info } }).host)]).toEqual([info, GIT])
  }
  // An empty path resolves to the current folder, which is "/" for a host that the system started.
  expect(await findGit(mac({ selected, asked: "\n", links: { "": "/" } }).host)).toBe(GIT)
})

test("other systems use their own Git and start no Mac tool", async () => {
  expect(GIT).toBe("/usr/bin/git")
  for (const platform of ["linux", "freebsd", "win32"]) {
    const { calls, host } = mac({ platform })
    expect(await findGit(host)).toBe(GIT)
    expect(calls).toEqual([])
  }
})

test("the limits of a question hold for a real program", async () => {
  // Bun itself is the program, so this needs nothing from the computer. The second one never ends by itself.
  const run = (script: string, timeout: number): Promise<string> =>
    SYSTEM.run(process.execPath, ["-e", script], { timeout, maxBuffer: 4_096, killSignal: "SIGKILL" })
  const outcome = (work: Promise<string>): Promise<string> => work.catch(() => "rejected")
  expect(await outcome(run("process.stdout.write('tools')", 60_000))).toBe("tools")
  expect(await outcome(run("setInterval(() => {}, 1_000)", 1))).toBe("rejected")
  expect(await outcome(run("process.stdout.write('x'.repeat(5_000))", 60_000))).toBe("rejected")
  expect(await outcome(run("process.exit(3)", 60_000))).toBe("rejected")
  expect(await outcome(SYSTEM.run("/nonexistent/xcode-select", [], { timeout: 60_000 }))).toBe("rejected")
}, 120_000)
