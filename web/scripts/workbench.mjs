import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, watch } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildOf } from '../workbench/dev/build.ts'
import { sdkRevision as revision, sdkSha256 as digest } from '../workbench/dev/sdk.ts'
import hostOwned from '../workbench/host-owned.json' with { type: 'json' }
import { overlayWorkbench, styleguideForSdk } from './overlay-workbench.mjs'
import { packUi } from './pack-ui.mjs'

// The published SDK omits the state machine and RPC types used by this client.
// Build against their original package roots and the matching patched pnpm lock.
const web = fileURLToPath(new URL('../', import.meta.url))
const workbench = join(web, 'workbench')
const [action, ...args] = process.argv.slice(2)
const actions = ['build', 'check', 'test', 'test-components', 'test-host', 'pack-ui', 'lint', 'verify', 'dev', 'e2e']
if (!actions.includes(action)) throw new Error(`Choose ${actions.join(', ')}`)

function run(command, argv, cwd, env = process.env) {
  const result = spawnSync(command, argv, { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${argv.join(' ')} exited ${result.signal ?? result.status}`)
}

async function verify(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  if (hash.digest('hex') !== digest) throw new Error(`Unexpected Smithers SDK SHA-256 for ${path}`)
}

async function archive(input) {
  if (process.env.SMITHERS_SDK_ARCHIVE) {
    const path = resolve(process.env.SMITHERS_SDK_ARCHIVE)
    await verify(path)
    return path
  }
  const cached = join(tmpdir(), `smithers-sdk-${digest}.tar.gz`)
  try {
    await verify(cached)
    return cached
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const download = join(input, 'download.tar.gz')
  run('curl', ['--fail', '--location', '--silent', '--show-error', '--proto', '=https', '--output', download,
    `https://codeload.github.com/smithersai/smithers/tar.gz/${revision}`], input)
  await verify(download)
  await rename(download, cached)
  return cached
}

const sourceOnly = (path) => !['node_modules', 'dist', '.lake', 'test-results', 'playwright-report'].includes(basename(path)) && !path.endsWith('.tsbuildinfo')
// Vite watches the materialized app. Mirror editor writes and removals into its
// dependency workspace so hot reload uses the normal GUI checkout as its input.
async function develop(sdk, app, ui, owned, env) {
  let pending = Promise.resolve()
  let failure
  const child = spawn('pnpm', ['--filter', '@smthrs/workbench-browser', 'run', 'dev', ...args], { cwd: sdk, env, stdio: 'inherit' })
  const forward = signal => child.kill(signal)
  const onInterrupt = () => forward('SIGINT')
  const onTerminate = () => forward('SIGTERM')
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onTerminate)
  const watchers = [[workbench, app], [join(web, 'packages/smithers/ui'), ui]].map(([source, target]) =>
    watch(source, { recursive: true }, (_event, name) => {
      if (!name || name.split(sep).some(part => !sourceOnly(part))) return
      if (source === workbench && !owned.some(path => path === name || name.startsWith(path + sep))) return
      if (source === workbench && hostOwned.includes(name.split(sep).join('/'))) {
        failure = new Error(`GUI contains a host-owned file: ${name}`)
        child.kill()
        return
      }
      if (basename(name) === 'SourceTargets.ts') return
      pending = pending.then(async () => {
        const destination = join(target, name)
        try { await cp(join(source, name), destination, { recursive: true, filter: sourceOnly }) }
        catch (error) {
          if (error.code !== 'ENOENT') throw error
          await rm(destination, { force: true, recursive: true })
        }
      }).catch(error => { failure = error; child.kill() })
    }))
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    await pending
    if (failure) throw failure
    if (result.code && result.signal === null) throw new Error(`Vite exited ${result.code}`)
  } finally {
    for (const watcher of watchers) watcher.close()
    process.off('SIGINT', onInterrupt)
    process.off('SIGTERM', onTerminate)
  }
}

const scratch = await mkdtemp(join(tmpdir(), 'smithers-gui-build-'))
try {
  const sdk = join(scratch, 'sdk')
  await mkdir(sdk)
  const app = join(sdk, 'apps/mvp')
  const ui = join(sdk, 'packages/smithers/ui')
  const sourceUI = join(web, 'packages/smithers/ui')
  const sdkArchive = await archive(scratch)
  run('tar', ['-xzf', sdkArchive, '-C', sdk, '--strip-components', '1'], scratch)

  // Keep host-only fixtures for the browser/Worker integration tests. Every GUI-owned
  // directory is replaced as a whole, including files deleted since the SDK revision.
  const owned = ['src', 'dev', 'public', 'plugins', 'tests', 'e2e', 'index.html', 'vite.config.ts', 'tsconfig.json',
    'vitest.config.ts', 'vitest.fuzz.config.ts', 'playwright.config.ts', 'playwright.progress.config.ts', 'package.json', 'docs/design/timeline/timeline.html']
  await overlayWorkbench({ app, gui: workbench, scratch, owned, hostOwned, filter: sourceOnly })
  // The standalone web workspace runs the generator and browser tests. The
  // workbench consumes their output using the SDK's frozen tool versions.
  const styleguide = join(ui, 'ui-styleguide', 'package.json')
  const sdkStyle = JSON.parse(await readFile(styleguide, 'utf8'))
  for (const name of await readdir(ui)) {
    if (name !== 'views') await rm(join(ui, name), { recursive: true, force: true })
  }
  await cp(sourceUI, ui, { recursive: true, filter: sourceOnly })
  const guiStyle = JSON.parse(await readFile(styleguide, 'utf8'))
  await writeFile(styleguide, JSON.stringify(styleguideForSdk(guiStyle, sdkStyle), null, 2) + '\n')
  for (const dir of [ui, ...['repo-view', 'terminal-frame', 'ui-css', 'ui-styleguide'].map(name => join(ui, name))]) {
    await rename(join(dir, 'SourceTargets.ts'), join(dir, 'PACKAGE.ts'))
  }
  const terminal = join(sdk, 'apps/sh')
  for (const path of ['index.html', 'public', 'src/ui', 'src/client/LocalStore.ts', 'src/client/PairingCredential.ts']) {
    await rm(join(terminal, path), { recursive: true, force: true })
    await cp(join(web, 'apps/sh', path), join(terminal, path), { recursive: true, filter: sourceOnly })
  }
  const reconnectSuite = 'TerminalReconnectBrowser.test.ts'
  await cp(join(web, 'integration/terminal', reconnectSuite), join(terminal, 'test', reconnectSuite))
  const pnpm = (argv, env) => run('pnpm', argv, sdk, env)
  pnpm(['--filter', '@smthrs/workbench-browser...', '--filter', '@smthrs/repo-targets...', '--filter', '@smithers/release-workflows...', '--filter', '@smthrs/sh...', 'install', '--frozen-lockfile', '--ignore-scripts'])
  const stages = action === 'verify' ? ['check', 'test-components', 'test-host', 'build', 'pack-ui'] : [action]
  const env = {
    ...process.env,
    SMITHERS_BUILD: buildOf({ SMITHERS_BUILD: process.env.SMITHERS_BUILD || process.env.GITHUB_SHA }, web),
  }
  for (const stage of stages) {
    if (stage === 'test-components' || stage === 'check') {
      for (const name of ['@smthrs/ui', '@smthrs/repo-view', '@smthrs/terminal-frame']) {
        pnpm(['--filter', name, 'run', stage === 'check' ? 'check' : 'test'], { ...env, TZ: 'UTC' })
        if (stage === 'test-components') pnpm(['--filter', name, 'exec', 'bun', 'test', 'browser'], env)
      }
    }
    if (stage === 'check') run('node', ['--test', 'dev/host-contract.test.mjs'], app, env)
    if (stage === 'lint') {
      pnpm(['--filter', '@smthrs/workbench-browser', 'exec', 'eslint', '--config', 'eslint.config.js', 'src', 'plugins', '--max-warnings=0'], env)
      run('node', ['--import=vibelang/register', join(web, 'scripts/lint-workbench.mjs'), sdk, workbench], sdk, env)
    } else if (stage === 'pack-ui') {
      await packUi({ web, ui, scratch })
    } else if (stage === 'dev') {
      await develop(sdk, app, ui, owned, env)
    } else if (stage === 'test-host') {
      pnpm(['--filter', '@smthrs/workbench-browser', 'exec', 'vitest', 'run', '--coverage.enabled=false', 'src/features/waitlist/waitlist.test.ts'], env)
      pnpm(['--filter', '@smthrs/sh', 'exec', 'vitest', 'run', 'test/RouterAndUi.test.ts', 'test/RepositoryAdmission.test.ts', 'test/RepositorySourceHttp.test.ts', 'test/RepositorySourceBrowser.test.ts', 'test/TerminalInput.test.ts', 'test/' + reconnectSuite], env)
      run('pnpm', ['--filter', '@smthrs/sh-browser', 'run', 'e2e'], web, {
        ...env,
        SMITHERS_SDK_ARCHIVE: process.env.SMITHERS_SDK_ARCHIVE ?? sdkArchive,
        SMITHERS_SH_SERVER: join(terminal, 'src/server/LocalServer.ts'),
      })
    } else if (stage !== 'test-components') {
      const output = stage === 'build' ? ['--outDir', join(workbench, 'dist'), '--emptyOutDir'] : []
      pnpm(['--filter', '@smthrs/workbench-browser', 'run', stage, ...output, ...args], env)
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
