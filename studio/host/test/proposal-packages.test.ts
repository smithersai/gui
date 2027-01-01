/**
 * When the tests of a proposal clearly need a package, and when nobody can say so without a run. Nothing here is
 * written to a disk or executed. `proposal-test.test.ts` runs the same rule through the real command.
 */
import { describe, expect, test } from "bun:test"
import { PackageCheck } from "../src/proposal-packages.ts"

type Files = Readonly<Record<string, string>>

/** The helper reads every byte as one character, so these texts arrive the same way. */
function needs(files: Files): boolean {
  const check = new PackageCheck()
  for (const [path, text] of Object.entries(files)) check.add(path, Buffer.from(text).toString("latin1"))
  return check.needsPackage(Object.keys(files).filter((path) => /\.test\.[jt]sx?$/.test(path)))
}

const manifest = (content: Readonly<Record<string, unknown>>): Files => ({ "package.json": JSON.stringify(content) })
const LISTED = manifest({
  name: "orchard", dependencies: { "left-orchard": "1.0.0", "@orchard/left": "1.0.0", events: "3.3.0", ws: "8.0.0" },
  devDependencies: { vitest: "3.0.0", "@jest/globals": "30.0.0" }
})
/** One test file in a project that lists packages. */
const one = (text: string, path = "src/a.test.ts"): Files => ({ ...LISTED, [path]: text })
const CALL = `test("left", () => expect(left("a")).toBe("a"))\n`
const PLAIN = `import { left } from "left-orchard"\n${CALL}`

function judged(expected: boolean, rows: ReadonlyArray<readonly [string, Files]>): void {
  for (const [name, files] of rows) test(name, () => expect(needs(files)).toBe(expected))
}

describe("a package is clearly needed when", () => {
  judged(true, [
    ["a test imports it for its effect", one(`import "left-orchard"\n`)],
    ["a test calls it", one(PLAIN)],
    ["a test makes one of its objects", one(`import Left from "left-orchard"\nlet a = 1\nconst left = new Left(a)\n`)],
    ["a test calls a member of it", one(`import * as left from "left-orchard"\nconst schema = left.object({ a: left.text() })\n`)],
    ["a member is called on the next line", one(`import { left } from "left-orchard"\nawait left\n  .select()\n  .from("a")\n`)],
    ["a test uses it on a template", one("import { left } from \"left-orchard\"\nconst query = left`{ a }`\n")],
    ["a test renders with it", one(`import { left } from "left-orchard"\ntest("a", () => {\n  left(<App />)\n})\n`, "src/a.test.tsx")],
    ["a test calls it inside a template", one("import { left } from \"left-orchard\"\nconst a = `${{ a: 1 }.a} and ${left(1)}`\n")],
    ["a test calls it after a regular expression", one(`import { left } from "left-orchard"\nconst a = /["'/]\\/[/"]/g.test("a")\n${CALL}`)],
    ["only a part of it is imported", one(`import "left-orchard/deep/file.js"\n`)],
    ["its name has a scope", one(`import "@orchard/left/deep"\n`)],
    ["types are imported beside a value", one(`import { type Left, left } from "left-orchard"\n${CALL}`)],
    ["a default import is called type", one(`import type, { Left } from "left-orchard"\nconst a = type(1)\n`)],
    ["comments stand in the import", one(`/* a */ import { // it's a note\n  left, /* from "other" */\n} from "left-orchard" // b\n${CALL}`)],
    ["other imports and directives come first", one(`#!/usr/bin/env bun\n"use strict"\nimport { expect, test } from "bun:test"\nimport{left}from'left-orchard';${CALL}`)],
    ["the file starts with a byte order mark", one(`\uFEFF${PLAIN}`)],
    ["the file has letters that are not ASCII", one(`// naïve ✓\n${PLAIN}`)],
    ["a test passes it on", one(`export { left } from "left-orchard"\n`)],
    ["a test passes everything on", one(`export * from "left-orchard"\n`)],
    ["a list of exports comes before the import", one(`export { a }\n${PLAIN}`)],
    ["JavaScript imports it without using it", one(`import left from "left-orchard"\n`, "src/a.test.js")]
  ])

  for (const group of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    test(`it stands in ${group}`, () => {
      expect(needs({ ...manifest({ [group]: { "left-orchard": "1.0.0" } }), "a.test.ts": PLAIN })).toBe(true)
    })
  }

  const reaching = `import { shared } from "./shared"\ntest("shared", () => expect(shared()).toBe(1))\n`
  judged(true, [
    ["a file that the test loads imports it", { ...one(reaching), "src/shared.ts": PLAIN }],
    ["that file is named by what it becomes", { ...one(reaching.replace("./shared", "./shared.js")), "src/shared.ts": PLAIN }],
    ["that file is the first one of a folder", { ...one(reaching), "src/shared/index.tsx": PLAIN }],
    ["the way there has several steps", {
      ...one(`import "../lib/a.ts"\n`, "test/a.test.ts"), "lib/a.ts": `export * from "./b"\n`, "lib/b.js": `import c from "./c.mjs"\n`,
      "lib/c.mjs": `import "./a.ts"\nimport "left-orchard"\n`
    }],
    ["the project above lists it", { ...one(PLAIN, "apps/web/a.test.ts"), "apps/web/package.json": JSON.stringify({ name: "web" }) }],
    ["a tsconfig.json has paths for other names only", {
      ...one(PLAIN), "tsconfig.json": `{ // a note\n  "compilerOptions": { "paths": { "@/*": ["./src/*"] }, "types": ["bun"] },\n  "include": ["src/**/*"] }`
    }]
  ])
})

describe("nobody can say so when", () => {
  judged(false, [
    ["no test imports a package", one(`import { expect, test } from "bun:test"\ntest("a", () => expect(1).toBe(1))\n`)],
    ["the package is not listed", one(PLAIN.replace("left-orchard", "right-orchard"))],
    ["there is no package.json", { "src/a.test.ts": PLAIN }],
    ["package.json is broken", { "package.json": `{ "dependencies": { "left-orchard": "1.0.0" }, }`, "src/a.test.ts": PLAIN }],
    ["package.json holds something else", { "package.json": `{ "dependencies": ["left-orchard"] }`, "src/a.test.ts": PLAIN }],
    ["only another part of the project lists it", {
      "packages/b/package.json": LISTED["package.json"] ?? "", "packages/a/package.json": "{}", "packages/a/a.test.ts": PLAIN
    }],
    ["the import says that it is one of types", one(`import type { left } from "left-orchard"\nimport type * as b from "left-orchard"\n${CALL}`)],
    ["every name is marked as a type", one(`import { type left, type Left as Other } from "left-orchard"\n${CALL}`)],
    ["types are passed on", one(`export type { Left } from "left-orchard"\nexport type * from "left-orchard"\nexport { type Left as B } from "left-orchard"\n`)],
    ["a name is only used as a type", one(`import { Left, left } from "left-orchard"
type Pair = [Left, left.Tree]
interface Page extends Left { Left(): void, left(a: number): Left }
const a = (one: Left, two: Map<string, Left>): typeof left => one as Left
`)],
    ["a name that is not used", one(`import { left } from "left-orchard"\ntest("a", () => {})\n`)],
    ["a name has another meaning where it is used", one(`import { left } from "left-orchard"\ntype A = left.A\nconst a = [1].map((left) => left.toFixed(2))\n`)],
    ["an arrow function without brackets does that", one(`import { left } from "left-orchard"\nconst a = [1].map(left => left.toFixed(2))\n`)],
    ["a comment holds the import", one(`// import "left-orchard"\n/*\nimport "left-orchard"\n*/\n/** import "left-orchard" */\n`)],
    ["a string holds the import", one(`"import 'left-orchard'"\nconst a = 'import "left-orchard"'\nconst b = \`\nimport "left-orchard"\n\`\n`)],
    ["only a comment or a string uses the name", one(`import { left } from "left-orchard"\n// left("a")\nconst a = 'left("a")' + "left(1)" + \`left("a")\` + /left("a")/.source\n`)],
    ["JSX text looks like a use", one(`import { left } from "left-orchard"\nconst a = <p>left("a")</p>\n`, "src/a.test.tsx")],
    ["it is loaded while a test runs", one(`test("a", async () => {\n  await import("left-orchard")\n  require("left-orchard")\n})\n`)],
    ["TypeScript requires it", one(`import left = require("left-orchard")\n${CALL}`)],
    ["the import comes after other code", one(`const a = 1\n${PLAIN}`)],
    ["the import has attributes", one(`import left from "left-orchard" with { type: "macro" }\n${CALL}`)],
    ["the name is written with an escape", one(`import "left\\u002dorchard"\n`)],
    ["the import is not finished", one(`import { left } from "left-orchard\n${CALL}`)],
    ["a comment never ends", one(`/* ${PLAIN}`)],
    ["an unused file imports it", { ...one(`import "./b.ts"\n`), "src/b.ts": "export {}\n", "src/c.ts": PLAIN }],
    ["a path fits two files", { ...one(`import "./b"\n`), "src/b.ts": PLAIN, "src/b.js": "" }],
    ["a folder names its first file", { ...one(`import "./b"\n`), "src/b/index.ts": PLAIN, "src/b/package.json": `{ "main": "c.ts" }` }],
    ["a file is only loaded for its types", { ...one(`import { Left } from "./b.ts"\nconst a: Left | null = null\n`), "src/b.ts": PLAIN }],
    ["the path leaves the project", { ...one(`import "../../b.ts"\n`), "b.ts": PLAIN }]
  ])

  // Every name here is listed, so only the rule in question keeps the run.
  judged(false, [
    ["Node has a module with that name", one(`import "events"\nimport "events/"\nimport "node:fs"\nimport "bun:sqlite"\n`)],
    ["Bun answers to the name", one(`import "ws"\nimport { vi } from "vitest"\nimport { expect, test } from "@jest/globals"\ntest("a", () => expect(vi.fn()).toBeTruthy())\n`)],
    ["the name is an alias of the project", one(`import "@/left"\nimport "#left"\nimport "~/left"\n`)],
    ["the copy brings the package", { ...one(PLAIN), "node_modules/left-orchard/index.js": "" }],
    ["the copy brings a package with a scope", { ...one(`import "@orchard/left"\n`), "lib/node_modules/@orchard/left/index.js": "" }],
    ["the package is a part of the project", { ...one(PLAIN), "packages/left/package.json": `{ "name": "left-orchard" }` }],
    ["a tsconfig.json has a path for it", { ...one(PLAIN), "tsconfig.json": `{ "compilerOptions": { "paths": { "left-orchard": ["./src/b.ts"] } } }` }],
    ["a tsconfig.json has a pattern for it", { ...one(PLAIN), "config/base.json": `{ // a note\n "compilerOptions": { "paths": { "left-*": ["./src/*"] } } }` }],
    ["a tsconfig.json with paths cannot be read", { ...one(PLAIN), "tsconfig.json": `{ /* 5" */ "compilerOptions": { "paths": {} } }` }],
    ["a tsconfig.json starts every path at a folder", {
      ...one(PLAIN), "jsconfig.json": `{ "compilerOptions": { "baseUrl": "./lib" } }`, "lib/left-orchard.ts": ""
    }],
    ["a test replaces modules", { ...one(PLAIN), "src/b.test.ts": `import { mock } from "bun:test"\nmock.module("left-orchard", () => ({}))\n` }],
    ["a test replaces modules in Jest's words", { ...one(PLAIN), "src/b.ts": `jest.mock("left-orchard", () => ({}))\n` }],
    ["a test takes the function out of its object", { ...one(PLAIN), "src/b.ts": `const { module: replace } = mock\n` }],
    ["a file adds a plugin", { ...one(PLAIN), "src/b.ts": `import { plugin } from "bun"\nplugin({ name: "left", setup() {} })\n` }],
    ["a file changes Node's loader", { ...one(PLAIN), "src/b.js": `Module._resolveFilename = () => "b"\n` }]
  ])

  test("the project has more code than is judged", () => {
    expect(needs({ ...one(PLAIN), "src/large.ts": "a".repeat(1_000_000) })).toBe(true)
    expect(needs({ ...one(PLAIN), "src/large.ts": "a".repeat(17 * 1024 * 1024) })).toBe(false)
    // Other files do not count.
    expect(needs({ ...one(PLAIN), "data/large.json": "a".repeat(17 * 1024 * 1024) })).toBe(true)
  })
})

test("text that is hard to read is judged at once", () => {
  const head = `import { left } from "left-orchard"\n`
  const many = 300_000
  const start = performance.now()
  for (const text of [
    `${head}${"left . ".repeat(many)}`, `${head}${"left\n".repeat(many)}`, `${head}${"`${".repeat(many)}`, `${head}${"{".repeat(many)}`,
    `${head}"${"\\\"".repeat(many)}`, `${head}${"a / b ".repeat(many)}`, `${head}a =${" ".repeat(many)}`, `import {${" a,".repeat(many)}`,
    `import ${"from ".repeat(many)}`, `${"/**/".repeat(many)}`, `${"\n".repeat(many)}/*${"*".repeat(many)}`, `${"import '".repeat(many)}`
  ]) expect(needs(one(text))).toBe(false)
  expect(needs({ ...one(PLAIN), "tsconfig.json": `{ "paths": "${"\\\"*".repeat(many)}` })).toBe(false)
  // Every import of a listed package is compared with the same patterns and names.
  const mapped = Array.from({ length: 2_000 }, (_, index) => `left-${index}`)
  expect(needs({
    ...manifest({ dependencies: Object.fromEntries(mapped.map((name) => [name, "1.0.0"])) }),
    "a.test.ts": mapped.map((name) => `import "${name}"\n`).join(""),
    "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "left-*": ["./src/*"] } } }`,
    ...Object.fromEntries(mapped.map((name) => [`src/${name}.ts`, ""]))
  })).toBe(false)
  expect(performance.now() - start).toBeLessThan(5_000)
})
