import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build, loadConfigFromFile } from 'vite'
import { sdkRevision } from './sdk.ts'

// Load the actual build configuration. The host rejects an archive that advertises
// a command timeout different from the one compiled into the browser tools.
test('the release metadata agrees with the compiled command limit', async () => {
  const previous = process.env.SANDBOX_COMMAND_MAX_SECONDS
  try {
    for (const limit of ['83', '3599']) {
      process.env.SANDBOX_COMMAND_MAX_SECONDS = limit
      const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, 'vite.config.ts')
      const plugin = config.plugins.find(plugin => plugin.name === 'smithers-host-contract')
      const [bundle] = await build({
        configFile: false, plugins: [plugin], logLevel: 'warn',
        build: { lib: { entry: 'dev/sdk.ts', formats: ['es'] }, write: false },
      })
      const asset = bundle.output.find(file => file.type === 'asset' && file.fileName === 'smithers-host-contract.json')
      assert.ok(asset)
      assert.deepEqual(JSON.parse(asset.source), { schemaVersion: 1, sdkRevision, sandboxCommandMaxSeconds: Number(limit) })
      assert.equal(config.define['globalThis.__SANDBOX_COMMAND_MAX_SECONDS__'], limit)
    }
  } finally {
    if (previous === undefined) delete process.env.SANDBOX_COMMAND_MAX_SECONDS
    else process.env.SANDBOX_COMMAND_MAX_SECONDS = previous
  }
})
