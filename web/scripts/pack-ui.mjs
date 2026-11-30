import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { gzipSync } from 'fflate'

/** Emit npm-compatible tarballs for the original private package names. */
export async function packUi({ web, ui, scratch }) {
  const { build } = createRequire(join(ui, 'package.json'))('esbuild')
  const out = join(web, 'library-assets')
  await mkdir(out, { recursive: true })
  const packages = await Promise.all(['', 'ui-css', 'ui-styleguide', 'repo-view', 'terminal-frame'].map(async folder => {
    const source = join(ui, folder)
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
    const file = `${manifest.name.slice(1).replace('/', '-')}-${manifest.version}.tgz`
    return { source, manifest, file }
  }))
  const siblings = new Map(packages.map(({ manifest }) => [manifest.name, manifest.version]))
  const checksums = []
  const local = {}
  for (const { source, manifest, file } of packages) {
    const dir = join(scratch, 'pack', manifest.name.split('/')[1])
    await mkdir(dir, { recursive: true })
    for (const path of new Set(['README.md', ...manifest.files])) {
      await cp(join(source, path), join(dir, path), { recursive: true })
    }
    await cp(join(web, 'LICENSE'), join(dir, 'LICENSE'))
    // Node does not strip TypeScript in node_modules. Keep typed source for
    // browsers (including Vite's worker detection) and emit Node ESM at every
    // runtime export. Entry names and source comments are relative to the package.
    const entryPoints = {}
    for (const [subpath, conditions] of Object.entries(manifest.exports)) {
      if (subpath === './package.json') continue
      const sourceEntry = conditions.import ?? conditions.default
      const entry = sourceEntry.replace(/^\.\/src\//, '').replace(/\.tsx?$/, '')
      entryPoints[entry] = sourceEntry
      const esm = `./dist/${entry}.js`
      manifest.exports[subpath] = { types: conditions.types, browser: sourceEntry, import: esm, default: esm }
    }
    await build({
      absWorkingDir: source, entryPoints, outdir: join(dir, 'dist'), format: 'esm', platform: 'neutral',
      bundle: true, packages: 'external', splitting: true, jsx: 'automatic', target: 'es2022', logLevel: 'warning',
    })
    manifest.files = [...manifest.files, 'dist/']
    // The archive contains the exported typed source. Its tests and development
    // commands live in GUI. All remaining dependencies must resolve outside GUI.
    delete manifest.devDependencies
    delete manifest.scripts
    for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
      if (!specifier.startsWith('workspace:')) continue
      if (siblings.has(name)) {
        // The consumer supplies sibling release archives directly. A nested
        // archive URL would violate pnpm's default exotic-subdependency policy.
        manifest.peerDependencies ??= {}
        manifest.peerDependencies[name] = siblings.get(name)
        delete manifest.dependencies[name]
      } else {
        manifest.dependencies[name] = JSON.parse(await readFile(join(source, 'node_modules', name, 'package.json'), 'utf8')).version
      }
    }
    await writeFile(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
    for (const target of [join(out, file), join(scratch, file)]) {
      execFileSync('pnpm', ['pack', '--out', target], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] })
      // pnpm emits the same tar on macOS and Linux, while native gzip varies
      // by host. Pin both the compressor and its timestamp for release locks.
      const archive = gunzipSync(await readFile(target))
      await writeFile(target, gzipSync(archive, { level: 6, mtime: 0 }))
    }
    local[manifest.name] = 'file:' + join(out, file)
    const bytes = await readFile(join(out, file))
    if (!bytes.equals(await readFile(join(scratch, file)))) throw new Error(`Unreproducible package: ${file}`)
    checksums.push(`${createHash('sha256').update(bytes).digest('hex')}  ${file}`)
  }
  // Resolve a clean consumer with all release archives supplied directly.
  const consumer = join(scratch, 'library-consumer')
  await mkdir(consumer)
  const { devDependencies } = JSON.parse(await readFile(join(ui, 'package.json'), 'utf8'))
  await writeFile(join(consumer, 'package.json'), JSON.stringify({
    private: true, type: 'module', packageManager: 'pnpm@11.25.0',
    dependencies: { ...local, react: devDependencies.react, 'react-dom': devDependencies['react-dom'] },
  }))
  await writeFile(join(consumer, 'pnpm-workspace.yaml'), `packages: [.]\nallowBuilds: {esbuild: false}\n`)
  await cp(join(web, 'scripts/library-consumer-smoke.mjs'), join(consumer, 'smoke.mjs'))
  execFileSync('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts'], { cwd: consumer, stdio: 'inherit' })
  execFileSync('node', ['smoke.mjs'], { cwd: consumer, stdio: 'inherit' })
  execFileSync('bun', ['run', 'smoke.mjs'], { cwd: consumer, stdio: 'inherit' })
  await writeFile(join(out, 'smthrs-ui-libraries.sha256'), checksums.sort().join('\n') + '\n')
}
