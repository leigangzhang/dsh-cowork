/**
 * Contract of the shared component layer: the component list, the props
 * documentation, the token-only stylesheet, and the mount behaviour.
 *
 * React components are held to their source contract here (names, props,
 * forbidden imports, no product state); the browser lane owns their rendered
 * behaviour, because a Node test cannot render TSX.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CWK_CSS } from '../../../src/client/ui/styles.ts'
import { WORK_ITEM_CSS } from '../../../src/client/work-item/styles.ts'
import { PANEL_CSS } from '../../../src/client/styles.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const read = rel => readFileSync(resolve(root, rel), 'utf8')

const COMPONENTS = Object.freeze({
  'src/client/ui/button.tsx': ['Button'],
  'src/client/ui/icon-button.tsx': ['IconButton'],
  'src/client/ui/chip.tsx': ['Chip', 'Badge'],
  'src/client/ui/card.tsx': ['Card'],
  'src/client/ui/menu.tsx': ['Menu', 'MenuItem'],
  'src/client/ui/skeleton.tsx': ['Skeleton'],
  'src/client/ui/empty-state.tsx': ['EmptyState'],
  'src/client/ui/field.tsx': ['Field', 'Input'],
  'src/client/ui/tooltip.tsx': ['Tooltip'],
})

test('the component layer exports the documented primitives with documented props', () => {
  for (const [file, names] of Object.entries(COMPONENTS)) {
    const source = read(file)
    for (const name of names) {
      assert.match(source, new RegExp(`export (?:function|const) ${name}\\b`), `${file} does not export ${name}`)
    }
    assert.match(source, /\/\*\* Props of \{@link /, `${file} does not document its props`)
  }
})

test('components carry no product state and import no host service', () => {
  for (const file of Object.keys(COMPONENTS)) {
    const source = read(file)
    assert.equal(/useState|useEffect|useReducer/.test(source), false, `${file} holds state; state belongs to the caller`)
    assert.equal(/from '\.\.\/\.\.\/(?:panel|app|platform|store|domains|tools)\//.test(source), false, `${file} imports a host service`)
    assert.equal(/@deepseek-ai\//.test(source), false, `${file} imports a host package`)
    assert.equal(/\bctx\./.test(source), false, `${file} reaches for a host context`)
  }
})

test('the shared sheet styles with tokens only', () => {
  const colourLiteral = /(?<!var\(--dsw-[a-z0-9-]+, )#[0-9a-fA-F]{3,8}\b/
  assert.equal(colourLiteral.test(CWK_CSS), false, 'the sheet carries a colour outside a host-token fallback')
  assert.equal(/!important/.test(CWK_CSS), false)
  assert.equal(/border-radius:\s*\d+px/.test(CWK_CSS), false, 'the component rules carry a literal radius')
  assert.match(CWK_CSS, /var\(--cwk-radius-sm\)/, 'the menu surface must use the shared radius token')
  assert.ok(CWK_CSS.includes('var(--dsw-alias-label-primary'), 'the alias layer is not part of the sheet')
})

test('both surfaces inline the shared alias layer', () => {
  assert.ok(PANEL_CSS.includes('--cwk-ink: var(--dsw-alias-label-primary'), 'the panel sheet has no alias layer')
  assert.ok(WORK_ITEM_CSS.includes('--cwk-ink: var(--dsw-alias-label-primary'), 'the viewer sheet has no alias layer')
  assert.ok(WORK_ITEM_CSS.includes('cwk-menu'), 'the viewer sheet has no component rules')
  assert.ok(PANEL_CSS.includes('cwk-menu'), 'the panel sheet has no component rules')
})
