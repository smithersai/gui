import assert from 'node:assert/strict'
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
console.log('Five ESM packages loaded through their public entry points; React rendered Button.')
