import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { hasGlob, pathOverlaps, pathWithin, scopesOverlap } = await import('../../../src/domains/plan/index.ts')

const OVERLAP = [
  ['src/a.ts', 'src/a.ts', true],
  ['./src/a.ts', 'src/a.ts', true],
  ['src/', 'src/a.ts', true],
  ['src/a.ts', 'src/', true],
  ['src/core/', 'src/', true],
  ['src/core', 'src/core/', true],
  ['src/core', 'src/core/x.ts', false],
  ['src/a.ts', 'src/b.ts', false],
  ['src/ab/', 'src/a/', false],
  ['web/', 'src/', false],
]

for (const [a, b, expected] of OVERLAP) {
  test(`pathOverlaps(${a}, ${b}) = ${expected}`, () => {
    assert.equal(pathOverlaps(a, b), expected)
    assert.equal(pathOverlaps(b, a), expected)
  })
}

test('scopesOverlap：任一为空（只读）时不相交', () => {
  assert.equal(scopesOverlap([], ['src/']), false)
  assert.equal(scopesOverlap(['src/a.ts', 'web/'], ['web/x.tsx']), true)
})

test('hasGlob', () => {
  assert.equal(hasGlob('src/**/*.ts'), true)
  assert.equal(hasGlob('src/a.ts'), false)
})

const WITHIN                                                  = [
  ['src/a.ts', ['src/a.ts'], true],
  ['./src/a.ts', ['src/a.ts'], true],
  ['src/core/x.ts', ['src/'], true],
  ['src/core/x.ts', ['src/core'], false],
  ['src/b.ts', ['src/a.ts', 'web/'], false],
  ['web/x.tsx', ['src/a.ts', 'web/'], true],
  ['src/a.ts', [], false],
]

for (const [path, scope, expected] of WITHIN) {
  test(`pathWithin(${path}, [${scope.join(', ')}]) = ${expected}`, () => {
    assert.equal(pathWithin(path, scope), expected)
  })
}
