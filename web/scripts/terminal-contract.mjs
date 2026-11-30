import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sdkRevision } from '../workbench/dev/sdk.ts'

// Terminal clients and host code import these service contracts from the same
// paths. Standalone GUI builds materialize the pinned host sources there.
const contracts = {
  'apps/mvp/src/features/auth/contract.ts': 'e3f443dfe95fc814a33c04cf625d8e0a75cb4c888b0c5d0e187ca0ca61294234',
  'apps/mvp/src/features/waitlist/contract.ts': '686d01586877c581aa92301d32a43e3ee99966579035dab26cc58b3697879591',
  'apps/sh/src/client/HubClient.ts': '77f61ba3a8e707bc94320df9370448dc941314649d252e0bb0f4978f376f71a2',
  'apps/sh/src/protocol/Errors.ts': '1b54bdc0256eb02923a4b254b7e186f70d0f0a1f27a5148e6c2a666917a1b37a',
  'apps/sh/src/protocol/RepositorySource.ts': 'c3a9523b95c136d89279e793f69e56e597829cb9d23f560fbbacb0ad12f824d3',
  'apps/sh/src/protocol/Repository.ts': 'a2be7bfebed5a22cb24ffe8ba810fe08c5d16a97786098c110a8c0e3d4c85f2a',
  'apps/sh/e2e/repository-navigation.spec.ts': '70bff48a06ea2a335f5ca21ce10a31190cbd117af6f30f666478268dcaafa558',
  'apps/sh/e2e/sh.spec.ts': '0aaf53b137cfa380e2efcf86d529f9c561d318999df5c76111708db53489703b',
  'apps/sh/e2e/mounted-fork.ts': '28bc33a291abef668ce30ac2434f9c47b004c3c4c55dcf293e70ed63df10a6c1',
  'apps/sh/src/protocol/Schemas.ts': '7aeb48a37ec794baa731e47543c73ce942fe7776945c3ab016b6a0c7a3053178',
}
for (const [path, digest] of Object.entries(contracts)) {
  const dest = fileURLToPath(new URL(`../${path}`, import.meta.url))
  const matches = bytes => createHash('sha256').update(bytes).digest('hex') === digest
  let present
  try { present = await readFile(dest) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!present || !matches(present)) {
    const bytes = process.env.SMITHERS_SDK_ARCHIVE
      ? execFileSync('tar', ['-xOzf', process.env.SMITHERS_SDK_ARCHIVE, `smithers-${sdkRevision}/${path}`])
      : execFileSync('curl', ['--fail', '--location', '--silent', '--show-error', '--proto', '=https',
        `https://raw.githubusercontent.com/smithersai/smithers/${sdkRevision}/${path}`])
    if (!matches(bytes)) throw new Error(`Unexpected SHA-256 for ${path} at ${sdkRevision}`)
    await mkdir(dirname(dest), { recursive: true })
    const temporary = `${dest}.${randomUUID()}`
    await writeFile(temporary, bytes)
    await rename(temporary, dest)
  }
}
