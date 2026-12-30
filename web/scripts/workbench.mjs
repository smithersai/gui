import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, watch } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildOf } from '../workbench/dev/build.ts'
import { sdkRevision as revision, sdkSha256 as digest } from '../workbench/dev/sdk.ts'
import hostOwned from '../workbench/host-owned.json' with { type: 'json' }
import { overlayWorkbench } from './overlay-workbench.mjs'
import { packUi } from './pack-ui.mjs'

// The published SDK omits the state machine and RPC types used by this client.
// Build against their original package roots and the matching patched pnpm lock.
const web = fileURLToPath(new URL('../', import.meta.url))
const workbench = join(web, 'workbench')
const [action, ...args] = process.argv.slice(2)
const actions = ['build', 'check', 'test', 'test-components', 'test-host', 'pack-ui', 'lint', 'verify', 'dev', 'e2e']
if (!actions.includes(action)) throw new Error(`Choose ${actions.join(', ')}`)

let active
let interrupted
function interrupt(signal) {
  interrupted ??= signal
  active?.kill(signal)
}

async function run(command, argv, cwd, env = process.env, stdio = 'inherit') {
  if (interrupted) throw new Error(`Interrupted by ${interrupted}`)
  const child = spawn(command, argv, { cwd, env, stdio })
  active = child
  try {
    await new Promise((done, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        if (code === 0) done()
        else reject(new Error(`${command} ${argv.join(' ')} exited ${signal ?? code}`))
      })
    })
  } finally {
    active = undefined
  }
}

async function matches(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex') === digest
}

async function verify(path) {
  if (!await matches(path)) throw new Error(`Unexpected Smithers SDK SHA-256 for ${path}`)
}

async function archive(input) {
  if (process.env.SMITHERS_SDK_ARCHIVE) {
    const path = resolve(process.env.SMITHERS_SDK_ARCHIVE)
    await verify(path)
    return path
  }
  const cached = join(tmpdir(), `smithers-sdk-${digest}.tar.gz`)
  try {
    if (await matches(cached)) return cached
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const download = join(input, 'download.tar.gz')
  await run('curl', ['--fail', '--location', '--silent', '--show-error', '--proto', '=https', '--output', download,
    `https://codeload.github.com/smithersai/smithers/tar.gz/${revision}`], input)
  await verify(download)
  await rename(download, cached)
  return cached
}

const sourceOnly = (path) => !['node_modules', 'dist', '.lake', 'test-results', 'playwright-report'].includes(basename(path)) && !path.endsWith('.tsbuildinfo')
// A deleted GUI directory can still contain SDK files in the materialized tree.
async function removeMirrored(target, path, keep) {
  if (keep?.files.has(path)) return
  if (!keep?.dirs.has(path)) {
    await rm(join(target, path), { force: true, recursive: true })
    return
  }
  for (const name of await readdir(join(target, path))) {
    await removeMirrored(target, `${path}/${name}`, keep)
  }
}

// Start watching before copying, but defer filesystem changes until install is done.
function mirrorEdits(app, ui, owned) {
  const ready = Promise.withResolvers()
  let pending = ready.promise
  let failure
  function fail(error) {
    failure ??= error
    active?.kill()
  }
  const watchers = []
  function mirror(source, target, keep) {
    const filter = path => {
      const name = relative(source, path).split(sep).join('/')
      if (keep?.files.has(name)) throw new Error(`GUI contains a host-owned file: ${name}`)
      return sourceOnly(path) && basename(path) !== 'SourceTargets.ts'
    }
    const watcher = watch(source, { recursive: true }, (_event, name) => {
      if (failure || !name || name.split(sep).some(part => !sourceOnly(part))) return
      const path = name.split(sep).join('/')
      if (source === workbench && !owned.some(dir => path === dir || path.startsWith(dir + '/'))) return
      if (basename(path) === 'SourceTargets.ts') return
      pending = pending.then(async () => {
        const input = join(source, path)
        if (!existsSync(input)) return removeMirrored(target, path, keep)
        try {
          await cp(input, join(target, path), { recursive: true, filter })
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          if (!existsSync(input)) await removeMirrored(target, path, keep)
        }
      }).catch(fail)
    })
    watcher.on('error', fail)
    watchers.push(watcher)
  }
  const close = () => { for (const watcher of watchers) watcher.close() }
  try {
    const dirs = new Set()
    for (const file of hostOwned) {
      for (let at = file.indexOf('/'); at > 0; at = file.indexOf('/', at + 1)) dirs.add(file.slice(0, at))
    }
    mirror(workbench, app, { files: new Set(hostOwned), dirs })
    mirror(join(web, 'packages/smithers/ui'), ui)
  } catch (error) {
    close()
    throw error
  }
  return {
    close,
    async flush() {
      ready.resolve()
      let batch
      do {
        batch = pending
        await batch
      } while (batch !== pending)
      if (failure) throw failure
    },
  }
}

let mirror
const scratch = await mkdtemp(join(tmpdir(), 'smithers-gui-build-'))
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
try {
  const sdk = join(scratch, 'sdk')
  await mkdir(sdk)
  const app = join(sdk, 'apps/mvp')
  const ui = join(sdk, 'packages/smithers/ui')
  const sourceUI = join(web, 'packages/smithers/ui')
  const sdkArchive = await archive(scratch)
  await run('tar', ['-xzf', sdkArchive, '-C', sdk, '--strip-components', '1'], scratch)

  // Keep host-only fixtures for the browser/Worker integration tests. Every GUI-owned
  // directory is replaced as a whole, including files deleted since the SDK revision.
  const owned = ['src', 'dev', 'public', 'plugins', 'tests', 'e2e', 'index.html', 'vite.config.ts', 'tsconfig.json',
    'vitest.config.ts', 'vitest.fuzz.config.ts', 'playwright.config.ts', 'playwright.progress.config.ts', 'package.json', 'docs/design/timeline/timeline.html']
  if (action === 'dev') mirror = mirrorEdits(app, ui, owned)
  await overlayWorkbench({ app, gui: workbench, scratch, owned, hostOwned, filter: sourceOnly })
  for (const name of await readdir(ui)) {
    if (name !== 'views') await rm(join(ui, name), { recursive: true, force: true })
  }
  await cp(sourceUI, ui, { recursive: true, filter: sourceOnly })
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
  await pnpm(['--filter', '@smthrs/workbench-browser...', '--filter', '@smthrs/repo-targets...', '--filter', '@smithers/release-workflows...', '--filter', '@smthrs/sh...', 'install', '--frozen-lockfile', '--ignore-scripts'])
  const stages = action === 'verify' ? ['check', 'test-components', 'test-host', 'build', 'pack-ui'] : [action]
  const env = {
    ...process.env,
    SMITHERS_BUILD: buildOf({ SMITHERS_BUILD: process.env.SMITHERS_BUILD || process.env.GITHUB_SHA }, web),
  }
  for (const stage of stages) {
    if (stage === 'test-components' || stage === 'check') {
      for (const name of ['@smthrs/ui', '@smthrs/repo-view', '@smthrs/terminal-frame']) {
        await pnpm(['--filter', name, 'run', stage === 'check' ? 'check' : 'test'], { ...env, TZ: 'UTC' })
        if (stage === 'test-components') await pnpm(['--filter', name, 'exec', 'bun', 'test', 'browser'], env)
      }
    }
    if (stage === 'check') await run('node', ['--test', 'dev/host-contract.test.mjs'], app, env)
    if (stage === 'lint') {
      await pnpm(['--filter', '@smthrs/workbench-browser', 'exec', 'eslint', '--config', 'eslint.config.js', 'src', 'plugins', '--max-warnings=0'], env)
      await run('node', ['--import=vibelang/register', join(web, 'scripts/lint-workbench.mjs'), sdk, workbench], sdk, env)
    } else if (stage === 'pack-ui') {
      await packUi({ web, ui, scratch, run })
    } else if (stage === 'dev') {
      await mirror.flush()
      try {
        await pnpm(['--filter', '@smthrs/workbench-browser', 'run', 'dev', ...args], env)
      } finally {
        mirror.close()
        await mirror.flush()
      }
    } else if (stage === 'test-host') {
      await pnpm([
        '--filter', '@smthrs/workbench-browser', 'exec', 'vitest', 'run', '--coverage.enabled=false',
        'src/features/waitlist/waitlist.test.ts',
        'tests/FlowDraftCard.test.ts',
        'tests/FlowsPending.test.ts',
        'tests/NotificationBacklog.test.ts',
      ], env)
      await pnpm(['--filter', '@smthrs/sh', 'exec', 'vitest', 'run', 'test/RouterAndUi.test.ts', 'test/RepositoryAdmission.test.ts', 'test/RepositorySourceHttp.test.ts', 'test/RepositorySourceBrowser.test.ts', 'test/TerminalInput.test.ts', 'test/' + reconnectSuite], env)
      await run('pnpm', ['--filter', '@smthrs/sh-browser', 'run', 'e2e'], web, {
        ...env,
        SMITHERS_SDK_ARCHIVE: sdkArchive,
        SMITHERS_SH_SERVER: join(terminal, 'src/server/LocalServer.ts'),
      })
    } else if (stage !== 'test-components') {
      const output = stage === 'build' ? ['--outDir', join(workbench, 'dist'), '--emptyOutDir'] : []
      await pnpm(['--filter', '@smthrs/workbench-browser', 'run', stage, ...output, ...args], env)
      if (stage === 'build') await run(process.execPath, ['--experimental-vm-modules', 'bench/frontend.mjs'], web, env)
    }
  }
} catch (error) {
  if (!interrupted) throw error
} finally {
  mirror?.close()
  await rm(scratch, { recursive: true, force: true })
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
  if (interrupted) process.kill(process.pid, interrupted)
}
