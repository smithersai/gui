/**
 * Checks release.sh and the workflow that calls it. macOS only.
 *
 *   bun test --no-install ./mac/release.test.ts
 *
 * Apple's signing tools are stand-ins, so no key, account or network is used. OpenSSL, `ditto`, `plutil`,
 * `file` and the shell are real. What Apple answers to a real app shows only in a run of the workflow.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

setDefaultTimeout(60_000)

const SCRIPT = join(import.meta.dir, "release.sh")
const INSTALLED = join(import.meta.dir, "../../.github/workflows/studio-notarize.yml")
const WORKFLOW = existsSync(INSTALLED) ? INSTALLED : join(import.meta.dir, "studio-notarize.yml")
const NAME = "Smithers Studio.app"
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const TEAM = "TEAM123456"
const IDENTITY = "A".repeat(40)
const SUBMISSION = "2efe2717-52ef-43a5-96dc-0797e4ca1041"
/** Every made-up secret holds this word, so one search finds any of them. */
const SECRET = "sentinel"
const LIBRARY = "Contents/Frameworks/libstudio-sqlite3.dylib"
const PROGRAMS = ["Contents/Helpers/StudioDictation", "Contents/Helpers/bun", "Contents/MacOS/smithers-studio"]

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * Each stand-in first writes down its call and whether a secret was in its environment. The bash 3.2 of macOS
 * goes on after a false `[[ ]]`, also with `set -e`, so a stand-in that must fail there says `|| exit 1`.
 */
const TOOLS = {
  security: `case "$1" in
  create-keychain) for path; do :; done; echo keychain > "$path" ;;
  delete-keychain) rm "$2" ;;
  import) [[ -s "$2" ]] || exit 1; stat -f "identity %Lp" "$2" >> "$CALLS"
    # A failing import shows the password on both outputs, and release.sh must hide them.
    [[ "$IMPORT" == 0 ]] || { echo "$*"; echo "$*" >&2; }
    exit "$IMPORT" ;;
  list-keychains) [[ " $* " == *" -s "* ]] || echo '    "/Users/ada/Library/Keychains/login.keychain-db"' ;;
  find-identity) printf '%s\\n' "$FOUND" ;;
esac`,
  // The signature of the app is also the one of its main program.
  codesign: `for path; do :; done
part="$(basename "$path")"
[[ "$part" != smithers-studio ]] || part="${NAME}"
kept="$STATE/$part.entitlements"
case "$1 $2" in
  "--force --sign")
    rm -f "$kept"
    while [[ $# -gt 1 ]]; do [[ "$1" != --entitlements ]] || cp "$2" "$kept"; shift; done ;;
  "-d --entitlements") [[ ! -f "$kept" ]] || cat "$kept" ;;
  "-d --verbose=4") printf 'CodeDirectory v=20500 flags=%s hashes=1\\n%s\\n' "$FLAGS" "$STAMP" >&2 ;;
esac`,
  xcrun: `case "$1 $2" in
  "notarytool submit") stat -f "key %Lp" "$5" >> "$CALLS"; printf '%s' "$ANSWER"; exit "$SUBMIT" ;;
  "notarytool log") for path; do :; done
    echo '{"issues":[{"path":"app.zip/bun","message":"The signature is invalid."}],"private":"${SECRET}"}' > "$path" ;;
  "stapler staple") for path; do :; done; echo ticket > "$path/Contents/CodeResources" ;;
  "stapler validate") for path; do :; done; [[ -f "$path/Contents/CodeResources" ]] ;;
  "otool -arch") printf '      cmd LC_BUILD_VERSION\\n    minos %s\\n' "$MINOS" ;;
esac`,
  spctl: `printf '%s: %s\\norigin=Developer ID Application: ${SECRET}\\n' "app" "$VERDICT" >&2`,
  // No test may act as root, neither on a person's Mac nor under the build account.
  sudo: "",
  sw_vers: `echo "$MACOS"`,
  bun: `[[ "$LOADED" != no ]] || exit 1; echo "$LOADED"`,
  sleep: ""
} as const

interface Result {
  readonly code: number | null
  readonly out: string
  readonly err: string
}

function setup(library = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio release-")))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const [tools, state, calls, work] = [join(root, "tools"), join(root, "state"), join(root, "calls"), join(root, "studio-release")]
  for (const folder of [tools, state]) mkdirSync(folder)
  writeFileSync(calls, "")
  for (const [name, body] of Object.entries(TOOLS)) {
    const log = `echo "${name} $*" >> "$CALLS"\nif env | grep -q ${SECRET}; then echo "${name} saw a secret" >> "$CALLS"; fi`
    writeFileSync(join(tools, name), `#!/bin/bash\nset -eu\n${log}\n${body}\n`)
    chmodSync(join(tools, name), 0o755)
  }
  const app = join(work, "app", NAME)
  for (const program of library ? [LIBRARY, ...PROGRAMS] : PROGRAMS) {
    mkdirSync(dirname(join(app, program)), { recursive: true })
    writeFileSync(join(app, program), readFileSync("/usr/bin/true"), { mode: 0o755 })
  }
  copyFileSync(join(import.meta.dir, "Info.plist"), join(app, "Contents/Info.plist"))
  const usual = {
    PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root, TMPDIR: process.env.TMPDIR ?? "/tmp", RUNNER_TEMP: root,
    GITHUB_STEP_SUMMARY: join(root, "summary"), CALLS: calls, STATE: state, IMPORT: "0", SUBMIT: "0", MINOS: "26.0", MACOS: "27.0",
    LOADED: "3.52.0", FOUND: `  1) ${IDENTITY} "Developer ID Application: Ada (${TEAM})"\n     1 valid identities found`,
    FLAGS: "0x10000(runtime)", STAMP: "Timestamp=1 Jan 2027 at 00:00:00", EXPECTED_COMMIT: COMMIT,
    ANSWER: JSON.stringify({ id: SUBMISSION, status: "Accepted", message: "Processing complete" }),
    VERDICT: "accepted\nsource=Notarized Developer ID"
  }
  const release = (words: readonly string[], extra: Record<string, string> = {}, script = SCRIPT): Result => {
    const { status, stderr, stdout } = spawnSync("/bin/bash", [script, ...words], { cwd: "/", encoding: "utf8", env: { ...usual, ...extra } })
    return { code: status, out: stdout, err: stderr }
  }
  const called = (): string[] => readFileSync(calls, "utf8").trimEnd().split("\n")
  return { app, called, release, root, work }
}

interface Xcode {
  /** Whether the build account has the Metal compiler from the start. */
  readonly ready?: boolean
  readonly download?: "works" | "fails" | "changes nothing"
  /** The build of the Xcode that the build account gets. The runner's account has 27A100. */
  readonly build?: string
}

/**
 * A copy of release.sh whose build folder is a temporary one. Its `sudo` runs the build account's commands as
 * the person who tests, deletes in the temporary folder and skips the rest. The real `env -i` and PATH lead the
 * build account to stand-ins for Xcode in the folder's `tools`.
 */
function withBuilder({ build = "27A100", download = "works", ready = false }: Xcode = {}) {
  const { called, release, root } = setup()
  const [area, rust, metal, script] = [join(root, "area"), join(root, "rust"), join(root, "metal"), join(root, "studio/mac/release.sh")]
  for (const folder of ["check", "home", "out", "src", "tmp", "tools"]) mkdirSync(join(area, folder), { recursive: true })
  for (const folder of [dirname(script), join(rust, "bin")]) mkdirSync(folder, { recursive: true })
  const text = readFileSync(SCRIPT, "utf8").replace("\narea=/Users/Shared/studio-build\n", `\narea="${area}"\n`)
  // Without this, a renamed folder would send the test to the real one.
  expect(text).toContain(`\narea="${area}"\n`)
  writeFileSync(script, text)
  if (ready) writeFileSync(metal, "")

  const program = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 })
  const version = (name: string): string => `printf 'Xcode 27.0\\nBuild version %s\\n' ${name}`
  for (const name of ["cargo", "rustc"]) program(join(rust, "bin", name), "")
  program(join(root, "tools/dscl"), "")
  program(join(root, "tools/git"), `[[ "$3" != archive ]] || exec tar -c -f - -C "$2" mac\necho "$2"`)
  program(join(root, "tools/sudo"), `echo "sudo $*" >> "$CALLS"\n[[ "$2" != -u ]] || exec "\${@:4}"\n[[ "$2" != rm ]] || exec "\${@:2}"`)
  program(join(root, "tools/xcodebuild"), version("27A100"))

  // The build account gets a clean environment, so these know the paths by themselves.
  const inner = (name: string, shown: string, body: string): void => {
    const log = `echo "${name} ${shown}" >> "${root}/calls"\nif env | grep -q ${SECRET}; then echo "${name} saw a secret" >> "${root}/calls"; fi`
    program(join(area, "tools", name), `${log}\n${body}`)
  }
  const added = { works: `touch "${metal}"`, fails: "exit 65", "changes nothing": ":" }[download]
  inner("sudo", "$*", "exit 1")
  inner("xcodebuild", "$*", `case "$1" in\n  -version) ${version(build)} ;;\n  -downloadComponent) ${added} ;;\nesac`)
  inner("xcrun", "$3", `[[ -e "${metal}" ]] || { echo "error: cannot execute tool '$3' due to missing Metal Toolchain" >&2; exit 1; }
[[ -s "$TMPDIR/probe.metal" ]] || exit 1
for path; do :; done
echo made > "$path"`)

  return {
    account: () => release(["account", "/usr/bin/true", rust], { OTHER: SECRET }, script), area, called,
    clean: () => release(["clean"], {}, script), root
  }
}

const openssl = (...args: string[]): string => {
  const { status, stderr, stdout } = spawnSync("/usr/bin/openssl", args, { encoding: "utf8" })
  if (status !== 0) throw new Error(stderr)
  return stdout
}
/** What the recipient does once, as RELEASE.md says. */
function certificate(root: string, key: readonly string[] = ["-newkey", "rsa:3072"], days = "3") {
  const [secret, der, pem] = [join(root, "key.pem"), join(root, "cert.der"), join(root, "cert.pem")]
  openssl("req", "-x509", ...key, "-sha256", "-nodes", "-days", days, "-subj", "/CN=studio-return", "-keyout", secret, "-outform", "DER", "-out", der)
  openssl("x509", "-inform", "DER", "-in", der, "-out", pem)
  return { secret, pem, text: readFileSync(der).toString("base64") }
}
const signing = {
  APPLE_TEAM_ID: TEAM, MACOS_DEVELOPER_ID_P12_BASE64: Buffer.from(`${SECRET} p12`).toString("base64"),
  MACOS_DEVELOPER_ID_P12_PASSWORD: `${SECRET} password`
}
function apple(root: string, form: "pem" | "base64" = "pem") {
  const [raw, file] = [join(root, "ec.pem"), join(root, "AuthKey.p8")]
  openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", raw)
  openssl("pkcs8", "-topk8", "-nocrypt", "-in", raw, "-out", file)
  const key = readFileSync(file)
  return {
    APP_STORE_CONNECT_API_KEY_P8: key.toString(form === "pem" ? "utf8" : "base64"),
    APP_STORE_CONNECT_KEY_ID: "KEY1234567", APP_STORE_CONNECT_ISSUER_ID: `${SECRET}-issuer`
  }
}

test.each([false, true])("a signed and accepted app reaches the recipient, and only encrypted (own SQLite: %s)", (library) => {
  const { app, called, release, root, work } = setup(library)
  const { pem, secret, text } = certificate(root)
  const said: Result[] = []
  const step = (word: string, extra: Record<string, string> = {}): void => {
    const result = release([word], extra)
    expect([word, result.code, result.err]).toEqual([word, 0, ""])
    said.push(result)
  }
  step("recipient", { RECIPIENT_CERT: text })
  step("sign", signing)
  expect(existsSync(join(work, "keys"))).toBe(false)
  step("notarize", apple(root))
  expect(existsSync(join(work, "keys"))).toBe(false)
  step("pack", { APPLE_TEAM_ID: TEAM })
  step("encrypt")

  // Inside out, each with the options that Apple asks for and the same names as in bundle.sh.
  const calls = called()
  const start = `codesign --force --sign ${IDENTITY} --keychain ${work}/keys/release.keychain-db --options runtime --timestamp`
  const dictation = `--entitlements ${import.meta.dir}/dictation.entitlements`
  expect(calls.filter((line) => line.startsWith("codesign --force"))).toEqual([
    ...(library ? [`${start} --identifier sh.smithers.studio.sqlite ${app}/${LIBRARY}`] : []),
    `${start} --entitlements ${import.meta.dir}/bun.entitlements ${app}/Contents/Helpers/bun`,
    `${start} ${dictation} --identifier sh.smithers.studio.dictation ${app}/Contents/Helpers/StudioDictation`,
    `${start} ${dictation} ${app}`
  ])
  expect(calls).toContain("identity 600")
  expect(calls).toContain("key 600")
  expect(calls.filter((line) => line.endsWith("saw a secret"))).toEqual([])
  expect(calls.some((line) => line.includes(`-R =anchor apple generic`) && line.includes(`certificate leaf[subject.OU] = "${TEAM}"`))).toBe(true)

  const summary = readFileSync(join(root, "summary"), "utf8")
  for (const shown of [summary, ...said.map(({ out }) => out)]) expect(shown).not.toContain(SECRET)
  expect(summary).toContain(`Apple accepted submission ${SUBMISSION}`)
  expect(summary).toContain("The app needs macOS 27.0 or later")

  // One file leaves the machine. With the private key it is the ZIP whose digest the run printed.
  const sealed = join(work, "return", `Smithers-Studio-${COMMIT}.zip.cms`)
  expect(readdirSync(join(work, "return"))).toEqual([basename(sealed)])
  expect(readFileSync(sealed).includes("Info.plist")).toBe(false)
  const opened = join(root, "opened.zip")
  openssl("cms", "-decrypt", "-binary", "-inform", "DER", "-in", sealed, "-inkey", secret, "-recip", pem, "-out", opened)
  const digest = new Bun.CryptoHasher("sha256").update(readFileSync(opened)).digest("hex")
  expect(summary).toContain(`SHA-256 of the ZIP after decryption: ${digest}\n`)
  expect(spawnSync("/usr/bin/ditto", ["-x", "-k", opened, join(root, "opened")]).status).toBe(0)
  expect(readdirSync(join(root, "opened"))).toEqual([NAME])
  const contents = join(root, "opened", NAME, "Contents")
  // The ticket came along, and every account of the recipient's Mac can read it.
  expect(readFileSync(join(contents, "CodeResources"), "utf8")).toBe("ticket\n")
  expect(statSync(join(contents, "CodeResources")).mode & 0o777).toBe(0o644)

  expect(release(["clean"])).toMatchObject({ code: 0 })
  expect(existsSync(work)).toBe(false)
})

test("recipient refuses everything that is not a strong public certificate", () => {
  const { release, root } = setup()
  const ask = (text: string) => release(["recipient"], { RECIPIENT_CERT: text })
  const { secret } = certificate(root)
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["", "recipient_cert must be one DER certificate in base64.\n"],
    ["$(id)", "recipient_cert must be one DER certificate in base64.\n"],
    ["A".repeat(12_004), "recipient_cert must be one DER certificate in base64.\n"],
    [readFileSync(secret).toString("base64"), "recipient_cert is not a DER certificate.\n"],
    [certificate(root, ["-newkey", "rsa:2048"]).text, "The RSA key of recipient_cert needs 3072 bits or more.\n"],
    [certificate(root, ["-newkey", "rsa:3072"], "1").text, "recipient_cert ends within two days.\n"]
  ]
  for (const [text, err] of cases) expect(ask(text)).toEqual({ code: 1, out: "", err })

  const curve = join(root, "curve.pem")
  openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", curve)
  // Without -new, LibreSSL waits for a finished request when the key already exists.
  expect(ask(certificate(root, ["-new", "-key", curve]).text)).toEqual({ code: 1, out: "", err: "recipient_cert must hold an RSA key.\n" })
})

test("sign stops without a trace of the key when something is wrong", () => {
  const cases: ReadonlyArray<readonly [Record<string, string>, string]> = [
    [{ APPLE_TEAM_ID: "" }, "APPLE_TEAM_ID is missing"],
    [{ MACOS_DEVELOPER_ID_P12_PASSWORD: "" }, "certificate or its password is missing"],
    [{ MACOS_DEVELOPER_ID_P12_BASE64: `${SECRET}!` }, "cannot be decoded from base64 or gives an empty file"],
    [{ MACOS_DEVELOPER_ID_P12_BASE64: " \n" }, "cannot be decoded from base64 or gives an empty file"],
    [{ IMPORT: "1" }, "certificate cannot be imported"],
    [{ FOUND: "     0 valid identities found" }, "exactly one valid Developer ID"],
    [{ FOUND: `  1) ${IDENTITY} "Developer ID Application: Eve (OTHER12345)"` }, "exactly one valid Developer ID"],
    [{ FOUND: `  1) ${IDENTITY} "Apple Development: Ada (${TEAM})"` }, "exactly one valid Developer ID"],
    [{ FLAGS: "0x0(none)" }, "bun has no hardened runtime"],
    [{ STAMP: "Signed Time=1 Jan 2027" }, "bun has no secure timestamp"]
  ]
  for (const [extra, reason] of cases) {
    const { called, release, root, work } = setup()
    const { code, err, out } = release(["sign"], { ...signing, ...extra })
    expect([reason, code, err.includes(reason), `${out}${err}`.includes(SECRET)]).toEqual([reason, 1, true, false])
    expect(existsSync(join(work, "keys"))).toBe(false)
    expect(called().filter((line) => line.endsWith("saw a secret"))).toEqual([])
    // Nothing reaches the public result page, a keychain that was made is deleted, and only the last two cases sign.
    expect(existsSync(join(root, "summary"))).toBe(false)
    const count = (call: string): number => called().filter((line) => line.startsWith(call)).length
    expect([reason, count("security delete-keychain")]).toEqual([reason, count("security create-keychain")])
    expect([reason, count("codesign --force") > 0]).toEqual([reason, reason.startsWith("bun has")])
  }
})

test("sign gives the identity to no program that is not on its list", () => {
  const { app, called, release } = setup()
  writeFileSync(join(app, "Contents/Info.helper"), readFileSync("/usr/bin/true"))
  expect(release(["sign"], signing)).toEqual({ code: 1, out: "", err: "The app does not hold exactly the programs that are signed here.\n" })
  rmSync(join(app, "Contents/Info.helper"))
  rmSync(join(app, "Contents/Helpers/bun"))
  expect(release(["sign"], signing).code).toBe(1)
  // It stopped before the key was even opened.
  expect(called()).toEqual([""])
})

test("notarize attaches nothing unless Apple accepted, and shows only what is safe", () => {
  const cases: ReadonlyArray<readonly [Record<string, string>, string]> = [
    [{ ANSWER: JSON.stringify({ id: SUBMISSION, status: "Invalid" }) }, "Answer: Invalid, code 0"],
    [{ ANSWER: JSON.stringify({ id: SUBMISSION, status: "In Progress" }), SUBMIT: "124" }, "Answer: In Progress, code 124"],
    [{ ANSWER: JSON.stringify({ id: SUBMISSION, status: "Accepted" }), SUBMIT: "1" }, "Answer: Accepted, code 1"],
    [{ ANSWER: JSON.stringify({ id: "../key", status: "Accepted" }) }, "submission unknown"],
    [{ ANSWER: `not JSON ${SECRET}` }, "Answer: no status"],
    [{ APP_STORE_CONNECT_API_KEY_P8: "bm90IGEga2V5" }, "is not a private key"],
    [{ APP_STORE_CONNECT_KEY_ID: "" }, "its ID or its issuer is missing"]
  ]
  for (const [extra, reason] of cases) {
    const { app, called, release, root, work } = setup()
    const { code, err, out } = release(["notarize"], { ...apple(root), ...extra })
    expect([reason, code, err.includes(reason), `${out}${err}`.includes(SECRET)]).toEqual([reason, 1, true, false])
    expect(err.includes("The signature is invalid.")).toBe(reason.includes("Invalid"))
    expect([existsSync(join(work, "keys")), existsSync(join(app, "Contents/CodeResources"))]).toEqual([false, false])
    expect(called().some((line) => line.startsWith("xcrun stapler"))).toBe(false)
  }
  // The key may also be stored as base64.
  const { release, root } = setup()
  expect(release(["notarize"], apple(root, "base64"))).toMatchObject({ code: 0, err: "" })
})

test("pack refuses an app that Gatekeeper does not know as notarized", () => {
  const verdicts = [
    "rejected\nsource=Unnotarized Developer ID", "accepted\nsource=Developer ID",
    "accepted\nsource=Notarized Developer ID\noverride=security disabled"
  ]
  for (const VERDICT of [undefined, ...verdicts]) {
    const { release, root, work } = setup()
    expect(release(["sign"], signing).code).toBe(0)
    // Without a verdict, the app was never stapled.
    if (VERDICT !== undefined) expect(release(["notarize"], apple(root)).code).toBe(0)
    const { code, err } = release(["pack"], { APPLE_TEAM_ID: TEAM, ...(VERDICT === undefined ? {} : { VERDICT }) })
    expect([VERDICT, code, err]).toEqual([VERDICT, 1, VERDICT === undefined ? "The app carries no valid ticket.\n" : "Gatekeeper does not accept the app as notarized.\n"])
    expect(existsSync(join(work, "return"))).toBe(false)
  }
})

test("the build account must compile a Metal shader, and gets the toolchain without root if it cannot", () => {
  const add = "xcodebuild -downloadComponent MetalToolchain"
  const missing = "error: cannot execute tool 'metal' due to missing Metal Toolchain\n"
  const refused = `${missing}${missing}The build account cannot compile Metal shaders. Adding Xcode's Metal Toolchain ended with code`
  const cases: ReadonlyArray<readonly [Xcode, number, readonly string[], string]> = [
    [{ ready: true }, 0, ["xcrun metal", "xcrun metallib"], ""],
    [{ download: "works" }, 0, ["xcrun metal", add, "xcrun metal", "xcrun metallib"], missing],
    [{ download: "fails" }, 1, ["xcrun metal", add, "xcrun metal"], `${refused} 65.\n`],
    [{ download: "changes nothing" }, 1, ["xcrun metal", add, "xcrun metal"], `${refused} 0.\n`],
    [{ build: "26F100", ready: true }, 1, [],
      "The build account does not use the Xcode of this machine's checks. Select that one with xcode-select.\n"]
  ]
  for (const [xcode, code, calls, err] of cases) {
    const { account, area, called, root } = withBuilder(xcode)
    const result = account()
    // A line about a secret would show up here too.
    const used = called().filter((line) => line.startsWith("xc"))
    expect([xcode, result.code, used, result.err]).toEqual([xcode, code, ["xcodebuild -version", ...calls], err])
    const summary = existsSync(join(root, "summary")) ? readFileSync(join(root, "summary"), "utf8") : ""
    expect([xcode, summary.includes("compiles Metal shaders")]).toEqual([xcode, code === 0])
    if (code === 0) expect(readdirSync(join(area, "tmp"))).toEqual([])
    // Root starts no part of Xcode. Only the build account does, with a clean environment.
    const asRoot = called().filter((line) => line.startsWith("sudo -n ") && !line.startsWith("sudo -n -u _studiobuild /usr/bin/env -i "))
    expect(asRoot.filter((line) => /xcrun|xcodebuild|probe/.test(line))).toEqual([])
  }
})

test("clean deletes the builds and ends well when a mounted part of Xcode stays", () => {
  const { area, clean } = withBuilder()
  writeFileSync(join(area, "check/app.zip"), "app")
  // Like a mounted toolchain, this folder refuses to lose its file.
  const mounted = join(area, "home/mounted")
  mkdirSync(mounted)
  writeFileSync(join(mounted, "metal"), "")
  chmodSync(mounted, 0o500)
  cleanups.push(() => chmodSync(mounted, 0o700))
  const { code, err } = clean()
  expect([code, readdirSync(area)]).toEqual([0, ["home"]])
  expect(err).toEndWith(`A part of ${area} stays until this machine is thrown away.\n`)
})

test("sqlite picks macOS 26 only with a library that runs there", () => {
  const { release, root } = setup()
  const library = join(root, "libsqlite3.dylib")
  const none = join(root, "none.dylib")
  writeFileSync(library, "")
  const pick = (choice: string, path: string, extra: Record<string, string> = {}) => release(["sqlite", choice, path], extra)
  for (const MINOS of ["11.0", "15.0", "26.0"]) {
    const { code, out } = pick("auto", library, { MINOS })
    expect([MINOS, code, out]).toEqual([MINOS, 0, `${library}\n`])
  }
  expect(pick("26", library, { MACOS: "26.2" })).toMatchObject({ code: 0, out: `${library}\n` })
  expect(pick("27", library)).toEqual({ code: 0, out: "", err: "" })

  const unfit: ReadonlyArray<readonly [string, string, Record<string, string>, string]> = [
    ["no library", none, {}, "is not on this machine."],
    ["built for 26.1", library, { MINOS: "26.1" }, "needs macOS 26.1."],
    ["built for 27.0", library, { MINOS: "27.0" }, "needs macOS 27.0."],
    ["names no macOS", library, { MINOS: "" }, "needs macOS of an unknown version."],
    ["does not load", library, { LOADED: "no" }, "does not load or is older than "],
    ["gives no version", library, { LOADED: "unknown" }, "does not load or is older than "]
  ]
  for (const [label, path, extra, reason] of unfit) {
    const why = `Homebrew's SQLite ${reason}`
    const fallback = pick("auto", path, extra)
    expect([label, fallback.code, fallback.out, fallback.err.startsWith(why), fallback.err.endsWith("The app will need macOS 27.\n")])
      .toEqual([label, 0, "", true, true])
    const strict = pick("26", path, extra)
    expect([label, strict.code, strict.out, strict.err.startsWith(why)]).toEqual([label, 1, "", true])
    // An app that this machine cannot start is never built here.
    const older = pick("auto", path, { ...extra, MACOS: "26.2" })
    expect([label, older.code, older.out, older.err.endsWith("cannot be checked on macOS 26.2.\n")]).toEqual([label, 1, "", true])
  }
})

test("a wrong command does nothing", () => {
  const { called, release } = setup()
  for (const words of [[], ["fly"], ["sign", "now"], ["build"], ["build", "25"], ["account", "/bin/bun"], ["inside-build", "$(id)"]]) {
    expect(release(words)).toMatchObject({ code: 2, out: "" })
  }
  expect(release(["sign"], { RUNNER_TEMP: "" })).toMatchObject({ code: 2, out: "" })
  expect(called()).toEqual([""])
})

test("clean removes a keychain that an ended step left behind, and never follows a link", () => {
  const { called, release, root, work } = setup()
  const mine = join(root, "mine")
  mkdirSync(mine)
  writeFileSync(join(mine, "file"), "mine")
  mkdirSync(join(work, "keys"))
  writeFileSync(join(work, "keys/release.keychain-db"), "keychain")
  symlinkSync(mine, join(work, "link"))
  expect(release(["clean"])).toMatchObject({ code: 0 })
  expect([existsSync(work), readFileSync(join(mine, "file"), "utf8")]).toEqual([false, "mine"])
  expect(called()).toContain(`security delete-keychain ${join(work, "keys/release.keychain-db")}`)
})

interface Step {
  readonly name: string
  readonly uses?: string
  readonly run?: string
  readonly if?: string
  readonly env?: Record<string, string>
  readonly with?: Record<string, unknown>
}

test("the workflow starts by hand on main, pins its actions and gives each key to one step", () => {
  const text = readFileSync(WORKFLOW, "utf8")
  const flow = Bun.YAML.parse(text) as Record<string, any>
  expect(Object.keys(flow.on)).toEqual(["workflow_dispatch"])
  expect(Object.keys(flow.on.workflow_dispatch.inputs)).toEqual(["expected_commit", "recipient_cert", "macos"])
  expect(flow.permissions).toEqual({ contents: "read" })
  expect(Object.keys(flow.jobs)).toEqual(["notarize"])
  const job = flow.jobs.notarize
  expect(job.permissions).toBeUndefined()
  expect(job.if).toBe("github.ref == 'refs/heads/main' && github.sha == inputs.expected_commit")
  expect(job["runs-on"]).toBe("xcode-27")
  expect(job.environment).toBe("macos-release")
  expect(JSON.stringify(job.env)).not.toContain("secrets.")

  const steps = job.steps as Step[]
  expect(steps.flatMap(({ uses }) => uses ?? [])).toEqual([
    "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
    "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02"
  ])
  // An expression inside a script would let an input become code.
  for (const { run } of steps) expect(run ?? "").not.toContain("${{")

  const keys = Object.fromEntries(steps.flatMap(({ env, name }) => {
    const found = Object.entries(env ?? {}).filter(([, value]) => value.includes("secrets."))
    return found.length === 0 ? [] : [[name, found.map(([key]) => key)]]
  }))
  expect(keys).toEqual({
    "Check that the keys are configured": ["CONFIGURED"],
    Sign: ["APPLE_TEAM_ID", "MACOS_DEVELOPER_ID_P12_BASE64", "MACOS_DEVELOPER_ID_P12_PASSWORD"],
    "Notarize and staple": ["APP_STORE_CONNECT_API_KEY_P8", "APP_STORE_CONNECT_ISSUER_ID", "APP_STORE_CONNECT_KEY_ID"],
    "Pack and verify": ["APPLE_TEAM_ID"]
  })
  // The first one learns only whether each secret is there.
  const asked = (steps[0]?.env?.CONFIGURED ?? "").replace(/^\$\{\{ | \}\}$/g, "").split(" && ")
  expect(asked).toHaveLength(6)
  for (const part of asked) expect(part).toMatch(/^secrets\.[A-Z0-9_]+ != ''$/)
  // A step with a key runs one command of release.sh and nothing else.
  for (const name of Object.keys(keys).slice(1)) {
    expect(steps.find((step) => step.name === name)?.run).toMatch(/^PATH="\$SYSTEM_PATH" \/bin\/bash studio\/mac\/release\.sh [a-z]+$/)
  }

  const names = steps.map(({ name }) => name)
  const order = ["Build without keys", "Sign", "Notarize and staple", "Pack and verify", "Start the packaged host", "Encrypt for the recipient", "Return the encrypted ZIP", "Remove keys and builds"]
  expect(names.slice(-order.length)).toEqual(order)
  expect(steps.at(-1)?.if).toBe("always()")
  expect(steps.find(({ uses }) => uses?.startsWith("actions/checkout"))?.with).toEqual({ ref: "${{ github.sha }}", "persist-credentials": false })
  expect(steps.find(({ uses }) => uses?.startsWith("actions/upload-artifact"))?.with).toMatchObject({
    path: "${{ runner.temp }}/studio-release/return/Smithers-Studio-${{ github.sha }}.zip.cms", "if-no-files-found": "error", "retention-days": 1
  })
})
