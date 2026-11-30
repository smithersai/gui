import { Smithers as S } from '@smthrs/targets'

// The private SDK and Lean/Chromium reference tools run in the web CI job.
// This opt-in target exercises the same build on a provisioned developer host.
const sources = S.Filegroup({ srcs: [S.glob('**', { exclude: ['**/dist/**', '**/node_modules/**'] })] })
const verify = S.Shell.Test({
  bin: S.Host.bin('node'),
  args: ['web/scripts/workbench.mjs', 'verify'],
  sandbox: 'none',
  exclusive: true,
  timeout: '45m',
  data: [sources]
})
export const Package = S.Package({ targets: { sources, verify } })
