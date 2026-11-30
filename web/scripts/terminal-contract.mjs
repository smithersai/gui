import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sdkRevision } from '../workbench/dev/sdk.ts'

// Terminal clients and host code import these service contracts from the same
// paths. Standalone GUI builds materialize the pinned host sources there.
const contracts = {
  'apps/mvp/src/features/waitlist/contract.ts': '686d01586877c581aa92301d32a43e3ee99966579035dab26cc58b3697879591',
  'apps/sh/src/client/HubClient.ts': '35cfd54c6293b995437a4dfd53c7d81be9fe506599bc36be6bce243500a722dc',
  'apps/sh/src/protocol/Errors.ts': 'c746f41ff324f8ddb4115da46b07a64e6c894fe71db220a1e7336087224a2cb2',
  'apps/sh/src/protocol/RepositorySource.ts': 'ea86386c32fe142e4a95f3b1252b7d02bd483272006752512b5c59f23a0ec18e',
  'apps/sh/src/protocol/Schemas.ts': '566fd84ea9cd70f513456d102049544be178bc6aa858dfc70023da7667994017',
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
