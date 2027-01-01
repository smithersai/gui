/**
 * Finds out, before any test of a sealed proposal starts, whether its tests clearly need a package. Studio installs
 * none, so such a run can never pass, and a test that fails beside the missing package would hold the branch.
 *
 * It only looks at text that `proposal-test.ts` has already read from the sealed copy. It opens no file, starts no
 * process and evaluates nothing of the project. Bun's own parser is not used, because it can run macros.
 *
 * A package stops the run only if all of this is certain.
 * - A `package.json` beside or above the importing file lists it.
 * - A test file loads it with an `import` or `export … from` at its start, or reaches a file that does through such
 *   imports alone. In TypeScript a name has to be used as a value as well, because Bun drops an import of types.
 * - Nothing in the copy or in Bun could answer to its name. That is a built-in module, a `node_modules` folder, another
 *   `package.json`, a path in a `tsconfig.json`, a mock or a plugin.
 *
 * Everything else is no answer, and the tests then run as they would without this file. That includes `require()`,
 * `import()`, an import after other code and a file that this reader does not understand.
 */
import { isBuiltin } from "node:module"
import { posix } from "node:path"

/** A project with more code and configuration than this is not judged. */
const TEXT_BYTES = 16 * 1024 * 1024

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const TYPED = /\.(?:[cm]?ts|tsx)$/
/** Only in these files is a `<` before a value never a tag. */
const UNTAGGED = /\.[cm]?ts$/
/** What Bun tries after a path. The order does not matter, because a path that fits two files is not followed. */
const ENDINGS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"] as const

const GROUPS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const
/** The name at the start of an import. Nothing that holds a colon has one, such as `node:fs`. */
const PACKAGE = /^(?:@[a-z\d~-][\w.~-]*\/)?[a-z\d~-][\w.~-]*(?=\/|$)/i
const INSTALLED = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/i
/** Bun answers to these without an installation, some of them only in tests. `isBuiltin` does not know all of them. */
const PROVIDED = new Set([
  "@jest/globals", "@vercel/fetch", "abort-controller", "bun", "detect-libc", "ffi", "isomorphic-fetch", "node-fetch",
  "undici", "utf-8-validate", "vitest", "ws"
])
/** Any JSON file with one of these may be extended by a `tsconfig.json`. */
const REMAPS = /"(?:paths|baseUrl)"/
/**
 * Code that can put something in the place of a package. It counts in every file, because the tests share one process.
 * The last two are `const { module } = mock` and the ways into Node's own loader.
 */
const REPLACES = new RegExp([
  String.raw`\.\s*(?:mock|doMock|module)\s*\(`, String.raw`\bplugin\s*\(`, String.raw`\b(?:unstable_mockModule|setMock)\b`,
  String.raw`\}\s*=\s*(?:mock|jest|vi)\b`, String.raw`\b(?:registerHooks|_resolveFilename|_load)\b`
].join("|"))

// How a file is read

interface Token {
  readonly kind: "name" | "text" | "sign" | "end"
  /** A name or a sign as it stands there. The content of a plain string, or nothing for any other text. */
  readonly text: string
  /** The index right after it. */
  readonly end: number
}

/** A byte order mark and the line that names an interpreter. Every byte of the file is one character here. */
const START = /(?:\xef\xbb\xbf)?(?:#!.*)?/y
const BLANK = /\s+|\/\/.*|\/\*[^]*?\*\//y
/** Also keywords and numbers. */
const NAME = /[\w$\x80-\uffff]+/y
const SIGN = /=>|\?\.|\.{3}|&&|\|\||\?\?|[^]/y
const FLAGS = /[a-z]*/y
/** After these words comes a value, so a slash starts a regular expression and a `<` starts a tag. */
const BEFORE_VALUE = new Set([
  "await", "case", "default", "delete", "do", "else", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield"
])

/** Where the pattern ends if it fits exactly here, or -1. */
function past(pattern: RegExp, source: string, at: number): number {
  pattern.lastIndex = at
  return pattern.test(source) ? pattern.lastIndex : -1
}

/** Where a string, a part of a template or a regular expression ends, or -1. A template part also ends at `${`. */
function endOf(source: string, from: number, mark: string): number {
  let isClass = false
  for (let at = from; at < source.length; at++) {
    const char = source[at]
    if (char === "\\") at += 1
    else if (char === mark && !isClass) return at + 1
    else if (mark === "`") {
      if (char === "$" && source[at + 1] === "{") return at + 2
    } else if (char === "\n") return -1
    else if (mark === "/") isClass = char === "[" || (isClass && char !== "]")
  }
  return -1
}

/**
 * Returns a function that gives the next token of a file, without its comments. The file ends early at anything that
 * cannot be told for certain without a whole parser, such as a tag or a slash after a bracket.
 */
function lexer(source: string, hasTags: boolean): () => Token {
  /** How many braces are open inside each open template. */
  const templates: number[] = []
  let at = past(START, source, 0)
  let last: Token = { kind: "sign", text: ";", end: at }
  const take = (kind: Token["kind"], end: number, text: string): Token => {
    at = end
    last = { kind, text, end }
    return last
  }
  const stop = (): Token => take("end", source.length, "")
  return () => {
    for (let end = past(BLANK, source, at); end !== -1; end = past(BLANK, source, at)) at = end
    if (at >= source.length) return stop()
    const name = past(NAME, source, at)
    if (name !== -1) return take("name", name, source.slice(at, name))

    const char = source[at] ?? ""
    if (char === '"' || char === "'") {
      const end = endOf(source, at + 1, char)
      if (end === -1) return stop()
      const text = source.slice(at + 1, end - 1)
      return take("text", end, text.includes("\\") ? "" : text)
    }
    const depth = templates.at(-1)
    if (char === "`" || (char === "}" && depth === 0)) {
      if (char === "}") templates.pop()
      const end = endOf(source, at + 1, "`")
      if (end === -1) return stop()
      if (source[end - 1] === "`") return take("text", end, "")
      templates.push(0)
      // A value follows, as after an equals sign.
      return take("sign", end, "=")
    }
    if (depth !== undefined && (char === "{" || char === "}")) templates[templates.length - 1] = depth + (char === "{" ? 1 : -1)

    const isValueNext = last.kind === "sign" ? ![")", "]", "}"].includes(last.text) : last.kind === "name" && BEFORE_VALUE.has(last.text)
    if (char === "<" && hasTags && isValueNext) return stop()
    if (char === "/") {
      // A comment that never ends, or a slash that can be a division as well as something else.
      if (source[at + 1] === "*" || (last.kind === "sign" && [")", "}", "<"].includes(last.text))) return stop()
      if (isValueNext) {
        const end = endOf(source, at + 1, "/")
        return end === -1 ? stop() : take("text", past(FLAGS, source, end), "")
      }
    }
    const end = past(SIGN, source, at)
    return take("sign", end, source.slice(at, end))
  }
}

// What a file certainly loads

const BRACE = /\s*\{/y
/** Whether this token still belongs to what stands between `import` or `export` and the name of a file. */
function continues({ kind, text }: Token, last: string | undefined, isExport: boolean): boolean {
  if (last === undefined && isExport) return ["{", "*", "type"].includes(text)
  if (kind === "text") return last !== undefined && last !== "from"
  if (kind === "name") return last !== "}" || text === "from"
  return kind === "sign" && ["{", "}", ",", "*"].includes(text)
}

/** The local names of such a clause without those that are marked as types. The clause ends with `from`. */
function namesOf(clause: readonly string[]): readonly string[] {
  const text = clause.slice(0, -1).join(" ")
  // `import type, { a }` and `import type from` have a default import with that name.
  if (/^type [^,]/.test(text)) return []
  return text.split(/[{},]/).map((part) => part.trim()).filter((part) => part !== "" && !part.startsWith("type "))
    .map((part) => part.slice(part.lastIndexOf(" ") + 1))
}

const DECLARES = new Set(["const", "let", "var", "function", "class", "enum", "namespace", "module", "interface", "type"])
const OPENS = new Set(["(", ",", "[", "{", "...", "private", "protected", "public", "readonly"])
const ARROW = /\s*=>/y
const BINDS = /\s*(?:[,)\]}:]|\?(?!\.)|=(?!=))/y
/** After these a name with a bracket is a call and never a method that is declared. */
const CALLS = new Set([
  "=", "(", "[", "!", "=>", "?", ":", "&&", "||", "??", "...", "@", "await", "default", "extends", "return", "throw"
])
/** `z.object(`, `styled.div` with a template, or a name with a template. No type is written like that. */
const MEMBER_CALL = /(?:\s*\??\.\s*[\w$]+){1,8}[(`]|`/y
/** An argument that cannot be a parameter, so this is a call wherever it stands. */
const ARGUMENT = /\(\s*["'`\d<(]/y

/**
 * What one place says about an imported name. A `value` is used when the code runs. A `binding` may give the name
 * another meaning, and then the import can be one of a type after all.
 */
function useOf(source: string, end: number, before: string): "value" | "binding" | null {
  const binds = past(ARROW, source, end) !== -1 || (OPENS.has(before) && past(BINDS, source, end) !== -1)
  if (binds || DECLARES.has(before)) return "binding"
  if (before === "." || before === "?.") return null
  if (before === "new" || past(MEMBER_CALL, source, end) !== -1) return "value"
  // Only a bracket right behind the name counts. One on the next line can belong to something else.
  return source[end] === "(" && (CALLS.has(before) || past(ARGUMENT, source, end) !== -1) ? "value" : null
}

/** The names of everything that Bun has to find before it can run this file. Names that may be missing here are left out. */
function importsOf(path: string, source: string): readonly string[] {
  const isTyped = TYPED.test(path)
  const next = lexer(source, !UNTAGGED.test(path))
  const sure: string[] = []
  /** Imported names that may be types only, with the place that each one comes from. */
  const open = new Map<string, string>()
  let token = next()
  for (;;) {
    // Directives such as "use strict" may come first.
    while (token.kind === "text" || token.text === ";") token = next()
    const isExport = token.kind === "name" && token.text === "export"
    if (!isExport && !(token.kind === "name" && token.text === "import")) break
    token = next()
    const clause: string[] = []
    while (continues(token, clause.at(-1), isExport)) {
      clause.push(token.kind === "text" ? "'" : token.text)
      token = next()
    }
    const isWhole = token.kind === "text" && (clause.length === 0 ? !isExport : clause.at(-1) === "from")
    if (!isWhole) {
      // A plain `export { … }` loads nothing, and more imports can follow it.
      if (isExport && clause.at(-1) === "}") continue
      break
    }
    const from = token.text
    token = next()
    // Attributes can make Bun treat the import in another way.
    const hasAttributes = token.kind === "name" && ["with", "assert"].includes(token.text) && past(BRACE, source, token.end) !== -1
    if (hasAttributes) {
      while (token.kind !== "end" && token.text !== "}") token = next()
      token = next()
    }
    if (from === "" || hasAttributes) continue
    const names = namesOf(clause)
    if (clause.length === 0 || (names.length > 0 && (isExport || !isTyped))) sure.push(from)
    else for (const name of names) open.set(name, from)
  }

  let before = ""
  while (token.kind !== "end" && open.size > 0) {
    const from = token.kind === "name" ? open.get(token.text) : undefined
    const use = from === undefined ? null : useOf(source, token.end, before)
    if (from !== undefined && use !== null) {
      open.delete(token.text)
      if (use === "value") sure.push(from)
    }
    before = token.kind === "text" ? "" : token.text
    token = next()
  }
  return sure
}

// What the whole project says

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

/** Whether a string of a `tsconfig.json` could be a path pattern that takes this import. */
function fits(pattern: string, wanted: string): boolean {
  const star = pattern.indexOf("*")
  if (star === -1) return pattern === wanted
  return star === pattern.lastIndexOf("*") && wanted.startsWith(pattern.slice(0, star)) && wanted.endsWith(pattern.slice(star + 1))
}

/** Every string of a JSON file, also one in a comment. Null when a quotation mark has no partner on its line. */
function stringsOf(text: string): readonly string[] | null {
  const strings: string[] = []
  for (let at = text.indexOf('"'); at !== -1;) {
    const end = endOf(text, at + 1, '"')
    if (end === -1) return null
    strings.push(text.slice(at + 1, end - 1))
    at = text.indexOf('"', end)
  }
  return strings
}

/** Takes every file of one sealed copy and then answers once. It keeps nothing outside itself. */
export class PackageCheck {
  /** Every file outside `node_modules`. */
  readonly #paths = new Set<string>()
  readonly #code = new Map<string, string>()
  /** The packages that the `package.json` of each folder lists. */
  readonly #listed = new Map<string, ReadonlySet<string>>()
  /** Package names that the copy itself may answer to, in lower case. */
  readonly #present = new Set<string>()
  /** Every string of the files that could be a `tsconfig.json`. Any of them may be a path pattern. */
  readonly #patterns = new Set<string>()
  /** The names of files and folders in lower case, with and without what follows a dot. */
  readonly #names = new Set<string>()
  /** Imports may also start at a folder of the project. */
  #hasBase = false
  #bytes = 0
  /** Nothing about this project is certain. */
  #isUnclear = false

  /** `path` is relative to the copy. Every character of `text` is one byte of the file. */
  add(path: string, text: string): void {
    if (this.#isUnclear) return
    const installed = INSTALLED.exec(path)?.[1]
    if (installed !== undefined) {
      this.#present.add(installed.toLowerCase())
      return
    }
    this.#paths.add(path)
    for (const part of path.toLowerCase().split("/")) {
      this.#names.add(part)
      for (let dot = part.indexOf("."); dot !== -1; dot = part.indexOf(".", dot + 1)) this.#names.add(part.slice(0, dot))
    }
    const isCode = CODE.test(path)
    const isManifest = posix.basename(path) === "package.json"
    const isConfig = /\.jsonc?$/.test(path) && REMAPS.test(text)
    if (!isCode && !isManifest && !isConfig) return
    this.#bytes += text.length
    const patterns = isConfig && this.#bytes <= TEXT_BYTES ? stringsOf(text) : []
    if (this.#bytes > TEXT_BYTES || patterns === null || (isCode && REPLACES.test(text))) {
      this.#isUnclear = true
      this.#code.clear()
      return
    }
    if (isCode) this.#code.set(path, text)
    if (isManifest) this.#list(posix.dirname(path), text)
    for (const pattern of patterns) this.#patterns.add(pattern)
    this.#hasBase ||= isConfig && text.includes('"baseUrl"')
  }

  /** Whether one of these test files cannot load without a package that the project lists and the copy lacks. */
  needsPackage(tests: readonly string[]): boolean {
    if (this.#isUnclear || this.#listed.size === 0) return false
    const reached = new Set(tests)
    // A set also visits what is added while it is read.
    for (const path of reached) {
      for (const wanted of importsOf(path, this.#code.get(path) ?? "")) {
        if (/^\.\.?(?:\/|$)/.test(wanted)) {
          const file = this.#fileOf(posix.join(posix.dirname(path), wanted))
          if (file !== null) reached.add(file)
        } else if (this.#isMissing(path, wanted)) return true
      }
    }
    return false
  }

  /** A file that is no valid JSON lists nothing. */
  #list(folder: string, text: string): void {
    let manifest: unknown
    try {
      manifest = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(manifest)) return
    if (typeof manifest.name === "string") this.#present.add(manifest.name.toLowerCase())
    this.#listed.set(folder, new Set(GROUPS.flatMap((group) => {
      const packages = manifest[group]
      return isRecord(packages) ? Object.keys(packages) : []
    })))
  }

  /** The one file of the project that this path can mean. */
  #fileOf(joined: string): string | null {
    const path = joined.replace(/\/$/, "")
    if (this.#paths.has(path)) return path
    const found = [
      ...ENDINGS.flatMap((ending) => [`${path}${ending}`, posix.join(path, `index${ending}`)]),
      // A folder can name its first file itself.
      posix.join(path, "package.json"),
      // TypeScript files are often named by what they become.
      ...(/\.m?jsx?$/.test(path) ? [path.replace(/\.(m?)jsx?$/, ".$1ts"), path.replace(/\.jsx?$/, ".tsx")] : [])
    ].filter((candidate) => this.#paths.has(candidate))
    return found.length === 1 ? found[0] ?? null : null
  }

  #isMissing(importer: string, wanted: string): boolean {
    const name = PACKAGE.exec(wanted)?.[0]
    if (name === undefined || PROVIDED.has(name) || isBuiltin(wanted) || isBuiltin(name)) return false
    return !this.#present.has(name.toLowerCase()) && this.#isListed(importer, name) && !this.#isRemapped(wanted)
  }

  #isListed(importer: string, name: string): boolean {
    for (let folder = posix.dirname(importer);; folder = posix.dirname(folder)) {
      if (this.#listed.get(folder)?.has(name) === true) return true
      if (folder === ".") return false
    }
  }

  /** Whether a `tsconfig.json` could send this import to a file of the project. */
  #isRemapped(wanted: string): boolean {
    if (this.#hasBase && this.#names.has((wanted.split("/", 1)[0] ?? "").toLowerCase())) return true
    for (const pattern of this.#patterns) if (fits(pattern, wanted)) return true
    return false
  }
}
