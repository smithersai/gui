import { expect, test } from "bun:test"
import { ownsBranch, taskBranch } from "../src/branch.ts"

const ID = "1f0c2a9b-4d5e-4f60-8a7b-0123456789ab"

test("a branch name says what the task is about", () => {
  const named: ReadonlyArray<readonly [string, string]> = [
    ["Make slugs unique", "smithers/make-slugs-unique-1f0c2a9b-r2"],
    ["Don’t crash on Zoë's café menu!", "smithers/dont-crash-on-zoes-cafe-menu-1f0c2a9b-r2"],
    ["Make project slugs unique when two projects share a name\nand test it", "smithers/make-project-slugs-unique-when-two-1f0c2a9b-r2"],
    ["../../main .lock @{-1}", "smithers/main-lock-1-1f0c2a9b-r2"],
    ["日本語のスラッグ", "smithers/1f0c2a9b-r2"],
    ["x".repeat(500), "smithers/1f0c2a9b-r2"]
  ]
  for (const [text, name] of named) expect(taskBranch(ID, 2, text)).toBe(name)
})

test("every request gives a name that Git accepts and that belongs to one revision", () => {
  // A fixed sequence, so a failure repeats.
  let state = 0x1f0c2a9b
  const below = (limit: number): number => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5 | 0
    return ((state ^ (state >>> 13)) >>> 0) % limit
  }
  const alphabet = [..."abz09 -_./\\@{}~^:?*[\n\t\0'’éßİﬁ日\u0301\u202e😀\ud800"]
  const names: string[] = []
  for (let count = 0; count < 3_000; count += 1) {
    const id = Bun.randomUUIDv5(String(count), "url")
    const revision = 1 + below(9_999)
    const text = Array.from({ length: below(120) }, () => alphabet[below(alphabet.length)]).join("")
    const name = taskBranch(id, revision, text)
    if (!ownsBranch(name, id, revision)) throw new Error(`refused ${JSON.stringify(text)}`)
    expect(ownsBranch(name, id, revision + 1)).toBe(false)
    expect(ownsBranch(name, `f${id}`, revision)).toBe(false)
    names.push(name)
  }
  expect(new Set(names).size).toBe(names.length)
  for (const name of names.filter((_, index) => index % 100 === 0)) {
    expect(Bun.spawnSync(["/usr/bin/git", "check-ref-format", `refs/heads/${name}`]).exitCode).toBe(0)
  }
})

test("a launch cannot name another branch", () => {
  const refused: ReadonlyArray<readonly [string, string, number]> = [
    ["main", "t1", 1],
    ["smithers/t1", "t1", 1],
    ["smithers/t1-r2", "t1", 1],
    ["smithers/t1-r11", "t1", 1],
    ["smithers/at1-r1", "t1", 1],
    ["smithers/a/t1-r1", "t1", 1],
    ["smithers/../t1-r1", "t1", 1],
    ["smithers/-t1-r1", "t1", 1],
    ["smithers/a--t1-r1", "t1", 1],
    ["smithers/A-t1-r1", "t1", 1],
    ["smithers/t1-r1\n", "t1", 1],
    ["refs/heads/smithers/t1-r1", "t1", 1],
    ["smithers/T.2-r1", "T.2", 1],
    ["smithers/-r1", "", 1],
    ["smithers/t1-r1.5", "t1", 1.5],
    [`smithers/${"a".repeat(200)}-t1-r1`, "t1", 1]
  ]
  expect(refused.filter(([name, task, revision]) => ownsBranch(name, task, revision))).toEqual([])
  expect(ownsBranch("smithers/t1-r1", "t1", 1)).toBe(true)
  expect(ownsBranch("smithers/make-slugs-unique-t1-r1", "t1", 1)).toBe(true)
})
