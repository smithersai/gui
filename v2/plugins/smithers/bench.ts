#!/usr/bin/env bun
/**
 * bench.ts FOLDER [INSTALL COMMAND]
 *
 * Measures a warm worktree of a repository against what people do without it. Each way runs three times
 * in turn, so a busy computer slows all of them, and the middle one counts. It cleans up after itself.
 */
import { rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { drop, make } from "./worktrees.ts"

const root = process.argv[2]!, install = process.argv[3] ?? "npm ci --prefer-offline --no-audit --no-fund --ignore-scripts --loglevel=error"
const sh = (command: string, cwd = root) => { const p = Bun.spawnSync(["sh", "-ec", command], { cwd, stdout: "pipe", stderr: "pipe" }); if (p.exitCode !== 0) throw new Error(p.stderr.toString()); return p.stdout.toString().trim() }
const free = () => { sh("sync"); return Number(sh(`df -k '${root}' | tail -1`).split(/\s+/)[3]) / 1024 }
const at = (n: string) => join(dirname(root), `bench-${basename(root)}-${n}`)
const ways: Record<string, { go: () => unknown; undo: () => unknown }> = {
  "worktree_make": { go: () => make({ folder: root, to: at("warm") }), undo: () => drop({ folder: root, worktree: at("warm"), force: true }) },
  "git worktree add, no dependencies": { go: () => sh(`git worktree add -q --detach '${at("bare")}'`), undo: () => sh(`git worktree remove --force '${at("bare")}'`) },
  "git worktree add, then install": { go: () => { sh(`git worktree add -q --detach '${at("cold")}'`); sh(install, at("cold")) }, undo: () => sh(`git worktree remove --force '${at("cold")}'`) },
  "cp -R of the folder": { go: () => sh(`cp -R '${root}' '${at("copy")}'`), undo: () => rmSync(at("copy"), { recursive: true }) },
  "cp -cR, one clone for each file": { go: () => sh(`cp -cR '${root}' '${at("each")}'`), undo: () => rmSync(at("each"), { recursive: true }) }
}
// The first round fills the caches of the disk, so it is not measured.
await ways.worktree_make!.go(); await ways.worktree_make!.undo()
const took: Record<string, { ms: number; mb: number }[]> = {}
for (let round = 0; round < 3; round++) for (const [name, way] of Object.entries(ways)) {
  const before = free(), start = performance.now()
  await way.go()
  const ms = performance.now() - start, mb = before - free()
  ;(took[name] ??= []).push({ ms, mb }); await way.undo(); await Bun.sleep(200)
}
const middle = (n: number[]) => n.sort((a, b) => a - b)[1]!
console.log(`${sh("git ls-files | wc -l").trim()} files in Git, ${sh("find node_modules -type f | wc -l").trim()} in node_modules (${sh("du -sm node_modules").split("\t")[0]} MB)\n\n| Way | Time | Disk |\n| --- | --- | --- |`)
for (const [name, runs] of Object.entries(took)) console.log(`| ${name} | ${Math.round(middle(runs.map((r) => r.ms)))} ms | ${Math.max(0, middle(runs.map((r) => r.mb))).toFixed(1)} MB |`)
