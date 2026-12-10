import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'
import { makeTopicFixture } from '../../support/inbox-fixtures.mjs'
import {
  TOPIC_TITLE_MAX_CHARS,
  applyRouteCorrection,
  decideRoute,
  routeCreateTitle,
  tokenize,
} from '../../../src/domains/routing/routing.ts'

/**
 * Boundary cases for the routing core: the code-point ranges the tokenizer
 * accepts, the score reasons a candidate may not invent, the recency window
 * edge, and the automatic title cap. The happy paths and weight table live in
 * the sibling `routing.test.mjs`.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const NOW_MS = Date.parse('2026-11-08T00:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()

const RECENCY_WINDOW_MS = 7 * DAY_MS

/** A routable v2 topic that matches nothing by default. */
const makeTopic = makeTopicFixture({
  topicId: 'topic-a',
  title: '',
  createdAt: iso(NOW_MS - 30 * DAY_MS),
  updatedAt: iso(NOW_MS - 30 * DAY_MS),
  lastActiveAt: iso(NOW_MS - 30 * DAY_MS),
})
const topic = (overrides = {}) => makeTopic(overrides)

const context = (overrides = {}) => ({ nowMs: NOW_MS, focusTopicId: null, ...overrides })

const char = (codePoint) => String.fromCodePoint(codePoint)

test('tokenize includes each ASCII range end and excludes the neighbours', () => {
  assert.deepEqual(tokenize('az09'), ['az09'])
  assert.deepEqual(tokenize('`a`'), ['a'], '0x60 is not a word character')
  assert.deepEqual(tokenize('a{'), ['a'], '0x7b is not a word character')
  assert.deepEqual(tokenize('/0:'), ['0'], '0x2f and 0x3a are not word characters')
  assert.deepEqual(tokenize('ZZ'), ['zz'], 'uppercase is lowered before the range check')
})

test('tokenize includes each CJK range end and excludes the neighbours', () => {
  for (const codePoint of [0x3400, 0x4dbf, 0x4e00, 0x9fff, 0xf900, 0xfaff]) {
    const run = char(codePoint).repeat(2)
    assert.deepEqual(tokenize(run), [run], `U+${codePoint.toString(16).toUpperCase()} is an ideograph`)
  }
  for (const codePoint of [0x33ff, 0x4dc0, 0xa000, 0xf8ff, 0xfb00]) {
    const run = char(codePoint).repeat(2)
    assert.deepEqual(tokenize(run), [], `U+${codePoint.toString(16).toUpperCase()} is a separator`)
  }
})

test('tokenize flushes a trailing ASCII or CJK run', () => {
  assert.deepEqual(tokenize('abc'), ['abc'])
  assert.deepEqual(tokenize('中文'), ['中文'])
  assert.deepEqual(tokenize('abc中文'), ['abc', '中文'])
})

test('an empty owned path never becomes a path reason', () => {
  const decision = decideRoute('deploy the router', [topic({
    title: 'deploy',
    ownedPaths: [''],
  })], context())
  assert.deepEqual(decision.candidates[0].reasons, ['title-overlap:deploy'])
})

test('an alias with no routing tokens is skipped', () => {
  const decision = decideRoute('deploy the router', [topic({
    title: 'deploy',
    aliases: ['---'],
  })], context())
  assert.deepEqual(decision.candidates[0].reasons, ['title-overlap:deploy'])
})

test('a title or scope token absent from the intent contributes nothing', () => {
  const decision = decideRoute('ship src/panel/ now', [topic({
    title: 'deploy',
    scope: 'release',
    ownedPaths: ['src/panel/'],
  })], context())
  // The path is named in the intent, so the candidate exists and carries the
  // reasons the other fields must not add.
  assert.deepEqual(decision.candidates[0].reasons, ['path:src/panel/'])
})

test('recency is earned at the window edge and not one millisecond after it', () => {
  const inside = decideRoute('deploy router', [topic({
    title: 'deploy router',
    updatedAt: iso(NOW_MS - RECENCY_WINDOW_MS),
  })], context())
  assert.equal(inside.candidates[0].score, 4.5)
  assert.deepEqual(inside.candidates[0].reasons, [
    'title-overlap:deploy',
    'title-overlap:router',
    'recency',
  ])

  const outside = decideRoute('deploy router', [topic({
    title: 'deploy router',
    updatedAt: iso(NOW_MS - RECENCY_WINDOW_MS - 1),
  })], context())
  assert.equal(outside.candidates[0].score, 4)
  assert.deepEqual(outside.candidates[0].reasons, ['title-overlap:deploy', 'title-overlap:router'])
})

test('routeCreateTitle keeps an exactly-capped title with a word boundary intact', () => {
  const exact = 'alpha beta gamma delta x'
  assert.equal(Array.from(exact).length, TOPIC_TITLE_MAX_CHARS)
  assert.equal(routeCreateTitle(exact), exact)
})

test('routeCreateTitle hard-cuts a title without a space', () => {
  const longWord = 'x'.repeat(TOPIC_TITLE_MAX_CHARS + 6)
  assert.equal(routeCreateTitle(longWord), longWord.slice(0, TOPIC_TITLE_MAX_CHARS))
})

test('a new-topic signal is removed longest-first so no subject survives it', () => {
  // '新开' is a prefix of '新开一个'; removing the short phrase first would leave
  // '一个', which tokenizes as a two-character subject and wrongly creates.
  assert.equal(decideRoute('新开一个', [], { nowMs: NOW_MS, focusTopicId: null }).action, 'profile_required')
  assert.equal(decideRoute('新开', [], { nowMs: NOW_MS, focusTopicId: null }).action, 'profile_required')
})

test('a correction with a full alias list returns the topic unchanged', () => {
  const aliases = Array.from({ length: 50 }, (_, index) => `alias-${index}`)
  const full = topic({ aliases })
  assert.equal(applyRouteCorrection(full, 'deploy the router'), full)
  assert.deepEqual(applyRouteCorrection(full, 'deploy the router').aliases, aliases)
})
