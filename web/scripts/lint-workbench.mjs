import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [sdk, directory] = process.argv.slice(2)
const { importRules } = await import(pathToFileURL(join(sdk, 'apps/mvp/PACKAGE.ts')))
const { run } = await import(pathToFileURL(join(sdk, 'packages/repo-targets/src/ImportRulesCheck.ts')))
const result = run({ packageDirectory: 'apps/mvp', directory, rules: importRules })
;(result.exitCode === 0 ? console.log : console.error)(result.output)
process.exitCode = result.exitCode
