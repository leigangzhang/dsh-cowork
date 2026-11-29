/**
 * Contract of the Cowork theme layer: every role names one host alias, the
 * design value appears only as that alias's fallback, and the dark block
 * changes the fallback rather than the alias.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COWORK_ALIASES, COWORK_DARK_OVERRIDES, COWORK_THEME_CSS } from '../../src/client/theme.ts'

const roles = Object.keys(COWORK_ALIASES)
const hex = /#[0-9a-fA-F]{3,8}\b/

/** Strip the `var(--dsw-…, <fallback>)` wrappers, leaving unbacked literals. */
function outsideFallbacks(css) {
  return css.replace(/var\(--dsw-[a-z0-9-]+,\s*[^)]*\)/g, 'var()')
}

test('every role names a host alias and carries a design fallback', () => {
  assert.ok(roles.length > 0)
  for (const role of roles) {
    const alias = COWORK_ALIASES[role]
    assert.match(alias.token, /^(alias|specific)-/, `${role} must name a host alias, got ${alias.token}`)
    assert.match(alias.fallback, hex, `${role} needs a design fallback`)
    assert.match(
      COWORK_THEME_CSS,
      new RegExp(`--cwk-${role}: var\\(--dsw-${alias.token}, ${alias.fallback.replace('#', '#')}\\);`),
      `${role} is not declared as a host alias with its fallback`,
    )
  }
})

test('the dark block overrides the fallback, not the alias', () => {
  const dark = COWORK_THEME_CSS.slice(COWORK_THEME_CSS.indexOf('body[data-ds-dark-theme]'))
  assert.ok(dark.includes('body[data-ds-dark-theme]'), 'the dark block is missing')
  for (const role of roles) {
    assert.notEqual(COWORK_DARK_OVERRIDES[role], COWORK_ALIASES[role].fallback, `${role} has no distinct dark fallback`)
    assert.match(
      dark,
      new RegExp(`--cwk-${role}: var\\(--dsw-${COWORK_ALIASES[role].token}, ${COWORK_DARK_OVERRIDES[role]}\\);`),
      `${role} keeps its light alias or fallback in the dark block`,
    )
  }
})

test('the sheet carries no colour literal outside a fallback', () => {
  const stripped = outsideFallbacks(COWORK_THEME_CSS)
  assert.equal(hex.test(stripped), false, 'a raw colour literal escaped the var() fallback position')
  for (const forbidden of ['rgba(', 'hsl(', 'white', 'black']) {
    assert.equal(stripped.includes(forbidden), false, `${forbidden} is not a token`)
  }
  assert.equal(COWORK_THEME_CSS.includes('!important'), false)
})

test('radii resolve through host radius tokens', () => {
  for (const name of ['xs', 'sm', 'md', 'pill']) {
    assert.match(COWORK_THEME_CSS, new RegExp(`--cwk-radius-${name}: var\\(--dsw-radius-`), `${name} has no radius token`)
  }
  assert.match(COWORK_THEME_CSS, /\.cw-root, \.cwi-viewer, \.cwi-list, \.cwk-root/)
})
