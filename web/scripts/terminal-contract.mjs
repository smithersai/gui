import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sdkRevision } from '../workbench/dev/sdk.ts'

// The admission client shares a small API contract with the host. Preserve its
// normal import path both here and in the integrated Worker test workspace.
const path = 'apps/mvp/src/features/waitlist/contract.ts'
const dest = fileURLToPath(new URL(`../${path}`, import.meta.url))
const digest = '686d01586877c581aa92301d32a43e3ee99966579035dab26cc58b3697879591'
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
