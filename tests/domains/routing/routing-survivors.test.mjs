/**
 * Routing boundaries the older suites reach only on the happy path: the token
 * order at a script switch, an overlapping new-topic phrase, scope-only
 * overlap, an id that exactly fills its slot, a bad-JSON detail, a non-string
 * candidate id, and the timer/listener cleanup of one model call.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'
import { makeTopicFixture } from '../../support/inbox-fixtures.mjs'
import {
  buildRoutingUserPrompt,
  recommendWithModel,
} from '../../../src/domains/routing/router-model.ts'
import { decideRoute, tokenize } from '../../../src/domains/routing/routing.ts'

const NOW_MS = Date.parse('2026-11-08T00:00:00.000Z')
const CONTEXT = { nowMs: NOW_MS, focusTopicId: null }

const config = (overrides = {}) => ({
  enabled: true,
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  effort: '',
  timeoutMs: 20,
  maxTokens: 256,
  ...overrides,
})

const candidates = () => [
  { topicId: 'topic-a', title: 'Store v2', scope: 'src/store.ts', digest: 'v2 index writes' },
]

/** Wait past a short model timeout so a leaked timer or listener can fire. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 80))

test('tokenize keeps the script groups in reading order', () => {
  assert.deepEqual(tokenize('ab中文cd'), ['ab', '中文', 'cd'])
})

test('the longer new-topic phrase is removed before its prefix', () => {
  assert.equal(decideRoute('新开一个', [], CONTEXT).action, 'profile_required')
})

test('a scope token that the intent lacks adds no score or reason', () => {
  const topic = makeTopicFixture({
    topicId: 'topic-a',
    title: 'Store v2',
    scope: 'billing invoices',
    digest: 'billing audit',
    ownedPaths: [],
    aliases: [],
  })()

  const decision = decideRoute('update billing', [topic], CONTEXT)

  assert.deepEqual(decision.candidates[0].reasons.filter((reason) => reason.startsWith('scope:')), ['scope:billing'])
  assert.deepEqual(decision.candidates[0].reasons.filter((reason) => reason.startsWith('digest:')), ['digest:billing'])
})

test('a topic id that exactly fills its slot is not truncated', () => {
  const topicId = 'a'.repeat(80)
  const prompt = buildRoutingUserPrompt('route it', [{ topicId, title: '', scope: '', digest: '' }])

  assert.equal(prompt.includes(`${topicId}…`), false)
  assert.equal(prompt.includes(topicId), true)
})

test('a bad-JSON reply reports the parser detail, not an Error prefix', async () => {
  const outcome = await recommendWithModel({
    intent: 'route it',
    candidates: candidates(),
    config: config(),
    port: { async run() { return '{nope' } },
  })

  assert.equal(outcome.action, 'fallback')
  assert.equal(outcome.modelError.startsWith('bad-json: '), true)
  assert.equal(outcome.modelError.includes('Error:'), false)
})

test('a candidate without a string topic id has no reuse target', async () => {
  const outcome = await recommendWithModel({
    intent: 'route it',
    candidates: [{ topicId: 42, title: '', scope: '', digest: '' }],
    config: config({ enabled: false }),
    port: { async run() { return 'not json' } },
  })

  assert.equal(outcome.action, 'fallback')
  assert.equal(outcome.topicId, null)
})

test('a completed model call leaves no timer or abort listener behind', async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    const outcome = await recommendWithModel({
      intent: 'route it',
      candidates: candidates(),
      config: config(),
      port: { async run() { return '{"topicId":"topic-a","confidence":0.9}' } },
    })
    assert.equal(outcome.action, 'reuse')
    await settle()
    assert.deepEqual(rejections, [])
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

test('a synchronously failing model call leaves no abort listener behind', async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    const outcome = await recommendWithModel({
      intent: 'route it',
      candidates: candidates(),
      config: config(),
      port: { run() { throw new Error('port exploded') } },
    })
    assert.equal(outcome.action, 'fallback')
    assert.equal(outcome.modelError.includes('port exploded'), true)
    await settle()
    assert.deepEqual(rejections, [])
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

test('a port rejection that lands after the timeout is still handled', async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    const outcome = await recommendWithModel({
      intent: 'route it',
      candidates: candidates(),
      config: config(),
      port: {
        run: () => new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('late port failure')), 120)
        }),
      },
    })
    assert.equal(outcome.action, 'fallback')
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.deepEqual(rejections, [])
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})
