import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { overlayWorkbench } from './overlay-workbench.mjs'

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

test('applies the copy filter to GUI sources', async t => {
  const options = await fixture(t)
  const excluded = join(options.gui, 'src/contract.ts')
  await writeFile(excluded, 'second owner')
  await overlayWorkbench({ ...options, filter: source => source !== excluded })
  assert.deepEqual((await readdir(join(options.app, 'src'))).sort(), ['contract.ts', 'screen.ts'])
  assert.equal(await readFile(join(options.app, 'src/contract.ts'), 'utf8'), 'host')
  assert.equal(await readFile(join(options.app, 'src/screen.ts'), 'utf8'), 'gui')
})
test('rejects traversal segments in host-owned paths before copying', async t => {
  for (const path of ['src/../outside.ts', 'plugins/../src/contract.ts', 'src/./contract.ts']) {
    const options = await fixture(t)
    await writeFile(join(options.scratch, 'outside.ts'), 'outside')
    await assert.rejects(overlayWorkbench({ ...options, hostOwned: [path] }), { message: `Invalid host-owned path: ${path}` })
    await assert.rejects(readFile(join(options.app, path)), { code: 'ENOENT' })
  }
})

const timeout = 30_000
const scratchDirs = async tmp => (await readdir(tmp)).filter(name => name.startsWith('smithers-gui-build-'))
const stubPrelude = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const argv = process.argv.slice(2), root = process.env.FIXTURE_ROOT
const gui = path.join(root, 'web/workbench/src'), app = path.join(process.cwd(), 'apps/mvp/src')
if (argv.includes('@smthrs/workbench-browser') && argv.includes('build')) {
  const dist = argv[argv.indexOf('--outDir') + 1]
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'assets/index-fixture.js'), 'throw new Error("must not execute")')
}
const read = file => { try { return fs.readFileSync(file, 'utf8') } catch { return undefined } }
const until = (ok, then = () => {}) => {
  const deadline = Date.now() + 5_000
  const tick = () => {
    if (ok()) return then()
    if (Date.now() > deadline) { process.exitCode = 1; return }
    setTimeout(tick, 50)
  }
  tick()
}
`

async function write(root, entries) {
  for (const [path, text] of Object.entries(entries)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  }
}

// Run the real script in a miniature checkout with a tiny SDK and stubbed tools.
async function workspace(t, pnpm) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gui-workbench-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tmp = join(root, 'tmp'), bin = join(root, 'bin'), archive = join(root, 'sdk.tar.gz')
  await mkdir(tmp)
  await mkdir(bin)
  await write(join(root, 'sdk/smithers-fixture'), {
    'apps/mvp/src/feature/contract.ts': 'host',
    'apps/mvp/plugins/old.ts': '',
    'apps/sh/test/existing.ts': '',
    'packages/smithers/ui/old.ts': '',
  })
  execFileSync('tar', ['-czf', archive, '-C', join(root, 'sdk'), 'smithers-fixture'])
  const digest = createHash('sha256').update(await readFile(archive)).digest('hex')
  const web = join(root, 'web')
  await write(web, {
    'package.json': '{"type":"module"}',
    'bench/frontend.mjs': await readFile(new URL('../bench/frontend.mjs', import.meta.url)),
    'scripts/pack-ui.mjs': "export async function packUi({ run, scratch }) { await run('pnpm', ['pack'], scratch) }\n",
    'workbench/host-owned.json': '["src/feature/contract.ts"]',
    'workbench/dev/host-contract.test.mjs': '',
    'workbench/dev/build.ts': "export const buildOf = () => 'fixture'\n",
    'workbench/dev/sdk.ts': `export const sdkRevision = 'fixture'\nexport const sdkSha256 = '${digest}'\n`,
    'workbench/src/screen.ts': 'original',
    'workbench/src/removed.ts': 'original',
    'workbench/src/feature/screen.ts': 'gui',
    'integration/terminal/TerminalReconnectBrowser.test.ts': '',
  })
  for (const path of ['public/a', 'plugins/a', 'tests/a', 'e2e/a', 'index.html', 'vite.config.ts', 'tsconfig.json',
    'vitest.config.ts', 'vitest.fuzz.config.ts', 'playwright.config.ts', 'playwright.progress.config.ts',
    'docs/design/timeline/timeline.html']) await write(join(web, 'workbench'), { [path]: '' })
  await write(join(web, 'workbench'), { 'package.json': '{"type":"module"}' })
  for (const path of ['', 'repo-view/', 'terminal-frame/', 'ui-css/', 'ui-styleguide/']) {
    await write(join(web, 'packages/smithers/ui'), { [`${path}SourceTargets.ts`]: '' })
  }
  for (const path of ['index.html', 'public/a', 'src/ui/a', 'src/client/LocalStore.ts', 'src/client/PairingCredential.ts']) {
    await write(join(web, 'apps/sh'), { [path]: '' })
  }
  for (const name of ['workbench.mjs', 'overlay-workbench.mjs']) {
    await copyFile(new URL(name, import.meta.url), join(web, 'scripts', name))
  }
  const stub = (name, body) => writeFile(join(bin, name), stubPrelude + body, { mode: 0o755 })
  await stub('pnpm', pnpm)
  await stub('curl', 'throw new Error("unexpected download")')
  return { root, tmp, bin, archive, digest, stub }
}

function launch({ root, tmp, bin }, action, archive = './sdk.tar.gz') {
  const child = spawn(process.execPath, [join(root, 'web/scripts/workbench.mjs'), action], {
    cwd: root,
    env: {
      ...process.env,
      PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter),
      TMPDIR: tmp,
      FIXTURE_ROOT: root,
      SMITHERS_SDK_ARCHIVE: archive,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal, stderr }))
  })
  return { child, closed }
}

test('test-host forwards a relative SDK archive as an absolute path', { timeout }, async t => {
  const options = await workspace(t, `
if (argv.includes('@smthrs/sh-browser')) fs.writeFileSync(path.join(root, 'forwarded'), process.env.SMITHERS_SDK_ARCHIVE)
`)
  const result = await launch(options, 'test-host').closed
  assert.equal(result.code, 0, result.stderr)
  assert.equal(await readFile(join(options.root, 'forwarded'), 'utf8'), options.archive)
})

test('dev keeps a nested SDK contract when its GUI directory is deleted', { timeout }, async t => {
  const options = await workspace(t, `
if (argv.includes('dev')) {
  fs.rmSync(path.join(gui, 'feature'), { recursive: true })
  fs.writeFileSync(path.join(gui, 'after.ts'), 'after')
  until(() => read(path.join(app, 'after.ts')) === 'after' && read(path.join(app, 'feature/screen.ts')) === undefined, () => {
    fs.mkdirSync(path.join(gui, 'feature'))
    fs.writeFileSync(path.join(gui, 'feature/restored.ts'), 'restored')
    until(() => read(path.join(app, 'feature/restored.ts')) === 'restored', () => {
      if (read(path.join(app, 'feature/contract.ts')) !== 'host') process.exitCode = 1
    })
  })
}
`)
  const result = await launch(options, 'dev').closed
  assert.equal(result.code, 0, result.stderr)
})

test('dev mirrors edits and deletions made during installation', { timeout }, async t => {
  const options = await workspace(t, `
if (argv.includes('install')) {
  fs.writeFileSync(path.join(gui, 'screen.ts'), 'edited')
  fs.rmSync(path.join(gui, 'removed.ts'))
  fs.writeFileSync(path.join(root, 'web/packages/smithers/ui/index.ts'), 'added')
} else {
  until(() => read(path.join(app, 'screen.ts')) === 'edited' && read(path.join(app, 'removed.ts')) === undefined
    && read(path.resolve('packages/smithers/ui/index.ts')) === 'added')
}
`)
  const result = await launch(options, 'dev').closed
  assert.equal(result.code, 0, result.stderr)
})

test('dev rejects an edit overlapping a nested SDK contract', { timeout }, async t => {
  const options = await workspace(t, `
if (argv.includes('dev')) {
  fs.writeFileSync(path.join(gui, 'feature/contract.ts'), 'second owner')
  setTimeout(() => {}, 5_000)
}
`)
  const result = await launch(options, 'dev').closed
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /GUI contains a host-owned file: src\/feature\/contract.ts/)
  assert.deepEqual(await scratchDirs(options.tmp), [])
})

test('a failed install stops the sequence and cleans up', { timeout }, async t => {
  const options = await workspace(t, `
if (argv.includes('install')) process.exit(7)
fs.writeFileSync(path.join(root, 'continued'), 'unexpected')
`)
  const result = await launch(options, 'verify').closed
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /exited 7/)
  await assert.rejects(readFile(join(options.root, 'continued')), { code: 'ENOENT' })
  assert.deepEqual(await scratchDirs(options.tmp), [])
})

test('verify rejects an over-budget build before packaging and removes scratch', { timeout }, async t => {
  const options = await workspace(t, `
if (argv.includes('pack')) fs.writeFileSync(path.join(root, 'packed'), 'unexpected')
`)
  const checker = join(options.root, 'web/bench/frontend.mjs')
  const source = await readFile(checker, 'utf8')
  await writeFile(checker, source.replace(/(rawBytes|gzipBytes|parseCpuMs): [\d_]+/g, '$1: 0'))
  const result = await launch(options, 'verify').closed
  assert.notEqual(result.code, 0)
  for (const key of ['rawBytes', 'gzipBytes', 'parseCpuMs']) {
    assert.match(result.stderr, new RegExp(key + ' exceeds the frontend budget'))
  }
  await assert.rejects(readFile(join(options.root, 'packed')), { code: 'ENOENT' })
  assert.deepEqual(await scratchDirs(options.tmp), [])
})

test('build rejects a service worker without application JavaScript', { timeout }, async t => {
  const options = await workspace(t, `
if (argv.includes('build')) {
  const dist = argv[argv.indexOf('--outDir') + 1]
  fs.renameSync(path.join(dist, 'assets/index-fixture.js'), path.join(dist, 'sw.js'))
}
`)
  const result = await launch(options, 'build').closed
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /Missing workbench application JavaScript/)
  assert.deepEqual(await scratchDirs(options.tmp), [])
})

for (const [action, stage, signal] of [['build', 'install', 'SIGINT'], ['dev', 'dev', 'SIGTERM'], ['verify', 'pack', 'SIGTERM']]) {
  test(`${signal} during ${stage} stops its child and removes scratch`, { timeout }, async t => {
    const options = await workspace(t, `
if (argv.includes('${stage}')) {
  fs.writeFileSync(path.join(root, 'pid'), String(process.pid))
  setTimeout(() => {}, 10_000)
}
`)
    const { child, closed } = launch(options, action)
    let pid = 0
    const deadline = Date.now() + 10_000
    while (!pid) {
      assert.ok(Date.now() < deadline, `timed out awaiting ${stage}`)
      assert.equal(child.exitCode, null, `workbench exited before ${stage} started`)
      await sleep(50)
      pid = Number(await readFile(join(options.root, 'pid'), 'utf8').catch(() => ''))
    }
    child.kill(signal)
    const result = await closed
    assert.equal(result.signal, signal, result.stderr)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.deepEqual(await scratchDirs(options.tmp), [])
  })
}

test('replaces a damaged managed cache but rejects a damaged supplied archive', { timeout }, async t => {
  const options = await workspace(t, '')
  await options.stub('curl', `fs.copyFileSync(path.join(root, 'sdk.tar.gz'), argv[argv.indexOf('--output') + 1])\n`)
  const cached = join(options.tmp, `smithers-sdk-${options.digest}.tar.gz`)
  await writeFile(cached, 'truncated')
  const rejected = await launch(options, 'build', cached).closed
  assert.notEqual(rejected.code, 0)
  assert.match(rejected.stderr, /Unexpected Smithers SDK SHA-256/)
  assert.equal(await readFile(cached, 'utf8'), 'truncated')
  const result = await launch(options, 'build', '').closed
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(await readFile(cached), await readFile(options.archive))
})
