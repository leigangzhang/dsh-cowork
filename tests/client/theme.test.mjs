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

test('every dark selector is gated on the host dark-theme flag', () => {
  const dark = COWORK_THEME_CSS.slice(COWORK_THEME_CSS.indexOf('body[data-ds-dark-theme]'))
  const selectors = dark.slice(0, dark.indexOf('{')).split(',').map(selector => selector.trim())
  assert.equal(selectors.length, 4, 'the dark block must cover every surface root')
  for (const selector of selectors) {
    assert.match(
      selector,
      /^body\[data-ds-dark-theme\] \.[a-z-]+$/,
      `${selector} would take the dark fallback in light mode when the host publishes no alias`,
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

test('radii follow the host R4–R28 scale, one step per role', () => {
  const steps = {
    xs: 'radius-xs',
    sm: 'radius-sm',
    md: 'radius-md',
    lg: 'radius-lg',
    xl: 'radius-xl',
    panel: 'radius-panel',
  }
  for (const [name, token] of Object.entries(steps)) {
    assert.match(
      COWORK_THEME_CSS,
      new RegExp(`--cwk-radius-${name}: var\\(--dsw-${token},`),
      `${name} must consume the matching host step ${token}`,
    )
  }
  assert.equal(COWORK_THEME_CSS.includes('--cwk-radius-pill'), false, 'a full-round pill is not a host step')
  assert.match(COWORK_THEME_CSS, /\.cw-root, \.cwi-viewer, \.cwi-list, \.cwk-root/)
})
