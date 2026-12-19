import { constants } from 'node:fs'
import { copyFile, cp, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// The SDK owns the app files imported by its Worker, DB and deployment code.
// The GUI owns the rest of src/ and plugins/. Start from empty directories so
// deleting a GUI feature cannot accidentally restore its older SDK copy.
export async function overlayWorkbench({ app, gui, scratch, owned, hostOwned, filter }) {
  for (const dir of ['src', 'plugins']) await rename(join(app, dir), join(scratch, dir))
  for (const path of owned) {
    await rm(join(app, path), { recursive: true, force: true })
    await cp(join(gui, path), join(app, path), { recursive: true, filter })
  }
  for (const path of hostOwned) {
    if (!/^(src|plugins)\//.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`Invalid host-owned path: ${path}`)
    }
    const dest = join(app, path)
    await mkdir(dirname(dest), { recursive: true })
    try {
      await copyFile(join(scratch, path), dest, constants.COPYFILE_EXCL)
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`GUI contains a host-owned file: ${path}`, { cause: error })
      if (error.code === 'ENOENT') throw new Error(`Pinned SDK lacks a host-owned file: ${path}`, { cause: error })
      throw error
    }
  }
}

/** Keep GUI metadata and exports. Only the SDK copy uses its locked dev tools. */
export function styleguideForSdk(gui, sdk) {
  const tools = ['@shikijs/themes', 'playwright']
  const expected = tools.join(',')
  for (const manifest of [gui, sdk]) {
    if (manifest.name !== '@smthrs/ui-styleguide' ||
        Object.keys(manifest.devDependencies ?? {}).sort().join(',') !== expected) {
      throw new Error('Review the styleguide tool list against the pinned Smithers SDK')
    }
  }
  return { ...gui, devDependencies: { ...sdk.devDependencies } }
}
