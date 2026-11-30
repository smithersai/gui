import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Button } from '@smthrs/ui/button'
import { smithersUiCss } from '@smthrs/ui-css'
import { themeCss } from '@smthrs/ui-styleguide'
import { RepoView } from '@smthrs/repo-view'
import { TerminalFrame } from '@smthrs/terminal-frame'
assert.match(renderToStaticMarkup(createElement(Button, {}, 'Choose')), /<button[^>]*>Choose<\/button>/)
assert.match(smithersUiCss(), /\.sui-button/)
assert.match(themeCss(), /--/)
assert.equal(typeof RepoView, 'function')
assert.ok(TerminalFrame)
const require = createRequire(import.meta.url)
for (const [name, peers] of [
  ['@smthrs/ui', ['@smthrs/ui-css', '@smthrs/ui-styleguide', 'react', 'react-dom']],
  ['@smthrs/ui-css', ['@smthrs/ui-styleguide']],
  ['@smthrs/repo-view', ['@smthrs/ui', '@smthrs/ui-css', 'react', 'react-dom']],
  ['@smthrs/terminal-frame', ['@smthrs/ui', '@smthrs/ui-css', 'react', 'react-dom']],
]) {
  const fromPackage = createRequire(require.resolve(name))
  for (const peer of peers) assert.equal(fromPackage.resolve(peer), require.resolve(peer))
}
console.log('Five ESM packages loaded through their public entry points; React rendered Button.')
