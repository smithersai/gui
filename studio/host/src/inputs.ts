/**
 * Build inputs of a check on Cloudflare. Tests often need a manifest, a lock file or a TypeScript config,
 * and none of them is source. A person can list single ones, each with the SHA-256 of its committed bytes.
 *
 *   const input: CheckInput = { path: "tsconfig.json", sha256: "9f2c…" }     // 64 digits in full
 *   areInputs([input], files, run)            // the whole list, as strict as if nobody had read it before
 *   isApproved(content, input.sha256)         // the bytes that were read, just before they are copied
 *
 * - These rules widen only what a check may send. What a model may read or change stays with changes.ts.
 * - Other bytes under an approved name are refused. The person then reads the file and approves it again.
 * - The search for secrets catches careless mistakes. It does not make a file safe to send.
 */
import { createHash } from "node:crypto"
import { basename } from "node:path"
import { isSourcePath } from "./changes.ts"

export interface CheckInput {
  readonly path: string
  /** SHA-256 of the exact committed bytes, as 64 lowercase hex digits. */
  readonly sha256: string
}

export const MAX_INPUTS = 32
/** Exact names. No other spelling, ending or config file counts. */
export const INPUT_NAMES = [
  "package.json", "tsconfig.json", "bun.lock", "package-lock.json", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum"
] as const

const NAMES: ReadonlySet<string> = new Set(INPUT_NAMES)
/** These would look like a pattern or an option. */
const NOT_EXACT = /[*?[\]{}!]|^-/
const DIGEST = /^[0-9a-f]{64}$/

/** True for one of the exact names in the root or in a folder that could also hold source. */
export function isInputPath(path: string): boolean {
  // The added ending stands in for a source type, so every rule for folders and spelling applies unchanged.
  return NAMES.has(path.slice(path.lastIndexOf("/") + 1)) && !NOT_EXACT.test(path) && isSourcePath(`${path}.ts`)
}

export function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value)
}

export function digestOf(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex")
}

/**
 * True when two paths could meet on a disk that ignores case or Unicode form. That covers a repeated name,
 * two spellings of one folder, and a file where another path needs a folder.
 */
export function collide(paths: readonly string[]): boolean {
  const spelled = new Map<string, string>()
  for (const path of paths) {
    const names = path.split("/")
    for (const index of names.keys()) {
      const isFile = index === names.length - 1
      const part = names.slice(0, index + 1).join("/") + (isFile ? "" : "/")
      const key = part.replace(/\/$/, "").normalize("NFKC").toUpperCase().toLowerCase()
      const known = spelled.get(key)
      if (known !== undefined && (isFile || known !== part)) return true
      spelled.set(key, part)
    }
  }
  return false
}

/** Programs that fetch packages or start another program by its name. */
const INDIRECT = new Set([
  "bash", "bunx", "corepack", "dash", "env", "npm", "npx", "pnpm", "pnpx", "sh", "xargs", "yarn", "yarnpkg", "zsh"
])
/** How these have to go on, because a manifest beside them could otherwise start a download or a script. */
const DIRECT: ReadonlyMap<string, RegExp> = new Map([
  // Names of package scripts and Bun's own install commands are left out. A path has a dot or a slash. The
  // options in the first group would turn automatic installs on again.
  ["bun", /^--no-install (?!(?:.* )?(?:-i|--install(?:=\S*)?)(?: |$))(?:-\S+ )*(?:test|build|(?:run )?\S*[./]\S*)(?: |$)/],
  ["cargo", /^--offline /],
  ["go", /^[a-z]+ -mod=vendor(?: |$)/],
  ["node", /^(?!(?:.* )?--run(?:[ =]|$))/]
])

/**
 * True when a command names its tool itself and tells it not to fetch packages. This prevents an accidental
 * install. It cannot see what the program does later, and it does not close the network of the box.
 */
export function isDirect([program = "", ...rest]: readonly string[]): boolean {
  const name = basename(program)
  return !INDIRECT.has(name) && (DIRECT.get(name)?.test(rest.join(" ")) ?? true)
}

/** Judges a whole list without trusting its shape. Without entries the older rules of a check apply alone. */
export function areInputs(inputs: unknown, files: readonly string[], run: readonly string[]): boolean {
  if (inputs === undefined) return true
  if (!Array.isArray(inputs) || inputs.length > MAX_INPUTS) return false
  // The copy turns a hole into undefined, which `every` would otherwise skip.
  const entries: readonly unknown[] = [...inputs]
  return entries.length === 0 ||
    (entries.every(isInput) && !collide([...files, ...entries.map(({ path }) => path)]) && isDirect(run))
}

function isInput(value: unknown): value is CheckInput {
  return typeof value === "object" && value !== null && Reflect.ownKeys(value).length === 2 &&
    "path" in value && typeof value.path === "string" && isInputPath(value.path) &&
    "sha256" in value && isDigest(value.sha256)
}

/**
 * Forms that a secret often has in a manifest or a lock file. Integrity hashes and versions must not match,
 * so a word before a value counts only with a long value that does not start like a version.
 */
const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY/,
  /\b(?:gh[opsur]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|npm_[A-Za-z0-9]{30,}|xox[a-z]-[\w-]{10,})/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}/,
  /\bsk-(?:(?:ant|proj|svcacct)-[\w-]{20,}|[A-Za-z0-9]{32,})|\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\beyJ[\w-]{8,200}\.eyJ[\w-]{8,}/,
  // Links that carry a sign-in before the host, or a permission in the query.
  /\/\/[^\s/?#"'@:]*:[^\s/?#"'@]+@|\bhttps?:\/\/[^\s/?#"'@]+@/i,
  /[?&](?:[\w-]{0,60}(?:token|signature|secret|password|api[-_]?key)|sig)=[^\s"'&]{8,}/i,
  /\bauthorization["']?\s*[:=]\s*["']?(?:basic|bearer|token)\s+\S{8,}/i,
  /(?:token|secret|(?:access|api|private|secret)[-_]?key|passw(?:or)?d|_auth)["']?\s*[:=]\s*["']?(?!v?\d+\.\d)[\w+/=.~-]{16,}/i
]

/** True for exactly the approved bytes, unless they look like they hold a secret or cannot be searched for one. */
export function isApproved(content: Uint8Array, sha256: string): boolean {
  // The digest comes first, so only bytes that a person has approved are searched.
  if (digestOf(content) !== sha256 || content.includes(0)) return false
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content)
    return !SECRETS.some((form) => form.test(text))
  } catch {
    return false
  }
}
