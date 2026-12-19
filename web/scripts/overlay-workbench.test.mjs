import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { overlayWorkbench, styleguideForSdk } from './overlay-workbench.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gui-ownership-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const gui = join(root, 'gui'), app = join(root, 'app'), scratch = join(root, 'host')
  await mkdir(scratch)
  for (const root of [gui, app]) for (const dir of ['src', 'plugins']) await mkdir(join(root, dir), { recursive: true })
  await writeFile(join(app, 'src/contract.ts'), 'host')
  await writeFile(join(app, 'src/deleted-screen.ts'), 'old')
  await writeFile(join(gui, 'src/screen.ts'), 'gui')
  return { app, gui, scratch, owned: ['src', 'plugins'], hostOwned: ['src/contract.ts'] }
}

test('assembles one host contract and only current GUI sources', async t => {
  const options = await fixture(t)
  await overlayWorkbench(options)
  assert.deepEqual((await readdir(join(options.app, 'src'))).sort(), ['contract.ts', 'screen.ts'])
  assert.equal(await readFile(join(options.app, 'src/contract.ts'), 'utf8'), 'host')
  assert.equal(await readFile(join(options.app, 'src/screen.ts'), 'utf8'), 'gui')
})
test('rejects an overlapping GUI source', async t => {
  const options = await fixture(t)
  await writeFile(join(options.gui, 'src/contract.ts'), 'second owner')
  await assert.rejects(overlayWorkbench(options), /GUI contains a host-owned file: src\/contract.ts/)
})
test('refuses a missing SDK contract', async t => {
  const options = await fixture(t)
  await assert.rejects(overlayWorkbench({ ...options, hostOwned: ['src/missing.ts'] }), /Pinned SDK lacks a host-owned file/)
})

test('uses SDK tooling only in the materialized styleguide', () => {
  const gui = {
    name: '@smthrs/ui-styleguide', exports: { '.': './src/index.ts' },
    devDependencies: { '@shikijs/themes': '4.6.1', playwright: '1.66.1' },
  }
  const sdk = { name: gui.name, devDependencies: { playwright: '1.62.1', '@shikijs/themes': '4.4.3' } }
  const copy = styleguideForSdk(gui, sdk)
  assert.deepEqual(copy, { ...gui, devDependencies: sdk.devDependencies })
  assert.equal(gui.devDependencies.playwright, '1.66.1')
  assert.throws(() => styleguideForSdk(gui, { ...sdk, devDependencies: {} }), /tool list/)
  assert.throws(() => styleguideForSdk({ ...gui, name: 'different' }, sdk), /tool list/)
})
