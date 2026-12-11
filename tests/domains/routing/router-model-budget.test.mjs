import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRoutingUserPrompt,
  recommendWithModel,
  ROUTING_MODEL_PROMPT_MAX_CHARS,
} from '../../../src/domains/routing/router-model.ts'

/**
 * The routing prompt is a formatting contract: the model sees exactly these
 * bytes, so the per-candidate budget and each field's truncation are pinned
 * here against the rule the source documents. The fallback columns pin the
 * reply shapes that must become `fallback` instead of throwing.
 */

const INTENT_MAX_CHARS = 700
const TOPIC_ID_MAX_CHARS = 80
const TITLE_MAX_CHARS = 120
const SCOPE_MAX_CHARS = 240
const DIGEST_MAX_CHARS = 240
const MAX_CANDIDATES = 3

const oneLine = (value) => value.replace(/\s+/g, ' ').trim()
const truncate = (value, maxChars) => {
  if (maxChars <= 0) return ''
  if (value.length <= maxChars) return value
  if (maxChars === 1) return '…'
  return `${value.slice(0, maxChars - 1)}…`
}
const formatLine = (candidate, budget) => {
  const topicId = truncate(oneLine(candidate.topicId), TOPIC_ID_MAX_CHARS)
  const prefix = `- topicId: ${topicId}`
  if (budget <= prefix.length) return truncate(prefix, budget)
  const separators = ' | title: '.length + ' | scope: '.length + ' | digest: '.length
  const room = Math.max(0, budget - prefix.length - separators)
  const title = truncate(oneLine(candidate.title), Math.min(TITLE_MAX_CHARS, Math.floor(room * 0.25)))
  const scope = truncate(oneLine(candidate.scope), Math.min(SCOPE_MAX_CHARS, Math.floor(room * 0.35)))
  const digest = truncate(
    oneLine(candidate.digest),
    Math.min(DIGEST_MAX_CHARS, Math.max(0, room - title.length - scope.length)),
  )
  return truncate(`${prefix} | title: ${title} | scope: ${scope} | digest: ${digest}`, budget)
}
const expectedPrompt = (intent, candidates) => {
  const header = `Intent: ${truncate(oneLine(intent), INTENT_MAX_CHARS)}\nCandidates (reply with one topicId or null):`
  const picked = candidates.slice(0, MAX_CANDIDATES)
  if (picked.length === 0) return truncate(`${header}\n(none)`, ROUTING_MODEL_PROMPT_MAX_CHARS)
  const budget = Math.max(
    0,
    Math.floor((ROUTING_MODEL_PROMPT_MAX_CHARS - header.length - picked.length) / picked.length),
  )
  const lines = picked.map((candidate) => formatLine(candidate, budget))
  return truncate(`${header}\n${lines.join('\n')}`, ROUTING_MODEL_PROMPT_MAX_CHARS)
}

/** A candidate with a long field in every column. */
const longCandidate = (index) => ({
  topicId: `topic-${index}`,
  title: `title ${index} `.repeat(20).trim(),
  scope: `src/module-${index}/file.ts `.repeat(20).trim(),
  digest: `digest ${index} `.repeat(20).trim(),
})

const makeConfig = (overrides = {}) => ({
  enabled: true,
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  effort: '',
  timeoutMs: 2000,
  maxTokens: 256,
  ...overrides,
})

const recordingPort = (reply) => {
  const calls = []
  return {
    calls,
    async run(request, signal) {
      calls.push({ request, signal })
      if (typeof reply === 'function') return reply(request, signal)
      return reply
    },
  }
}

const candidates = () => [longCandidate(0), longCandidate(1), longCandidate(2)]

test('one long candidate spends the whole budget exactly as documented', () => {
  assert.equal(buildRoutingUserPrompt('route me', [longCandidate(0)]), expectedPrompt('route me', [longCandidate(0)]))
})

test('three long candidates split the budget exactly as documented', () => {
  assert.equal(buildRoutingUserPrompt('route me', candidates()), expectedPrompt('route me', candidates()))
})

test('an over-long intent is cut to the documented cap before the candidates', () => {
  const intent = `  ${'long intent words '.repeat(100)}  `
  assert.equal(buildRoutingUserPrompt(intent, [longCandidate(0)]), expectedPrompt(intent, [longCandidate(0)]))
})

test('three candidates with an over-long intent keep the documented digest budget', () => {
  // With three candidates the per-line budget is small enough that the digest
  // budget comes from the remaining room, below DIGEST_MAX_CHARS.
  const intent = `  ${'long intent words '.repeat(100)}  `
  assert.equal(buildRoutingUserPrompt(intent, candidates()), expectedPrompt(intent, candidates()))
})

test('a long topic id is cut to the documented cap', () => {
  const candidate = { ...longCandidate(0), topicId: 't'.repeat(TOPIC_ID_MAX_CHARS + 40) }
  assert.equal(buildRoutingUserPrompt('route me', [candidate]), expectedPrompt('route me', [candidate]))
})

test('an over-long reply confidence must be finite and inside 0..1', async () => {
  for (const [reply, pattern] of [
    ['{"topicId":"topic-a","confidence":1e999}', /^invalid-reply:/],
    ['{"topicId":"topic-a","confidence":0}', null],
    ['{"topicId":"topic-a","confidence":1}', null],
    ['{"topicId":"topic-a","confidence":-0.001}', /^confidence-out-of-range:/],
    ['{"topicId":"topic-a","confidence":1.001}', /^confidence-out-of-range:/],
  ]) {
    const outcome = await recommendWithModel({
      intent: 'route me',
      candidates: [{ topicId: 'topic-a', title: 't', scope: 's', digest: 'd' }],
      config: makeConfig(),
      port: recordingPort(reply),
    })
    if (pattern === null) {
      assert.equal(outcome.action, 'reuse', reply)
      assert.equal(outcome.confidence, Number(reply.match(/"confidence":([0-9.]+)/)[1]))
    } else {
      assert.equal(outcome.action, 'fallback', reply)
      assert.match(outcome.modelError, pattern, reply)
    }
  }
})

test('a reply that is not a JSON object falls back as invalid-reply', async () => {
  for (const reply of ['null', '"topic-a"', '42', '[]']) {
    const outcome = await recommendWithModel({
      intent: 'route me',
      candidates: [{ topicId: 'topic-a', title: 't', scope: 's', digest: 'd' }],
      config: makeConfig(),
      port: recordingPort(reply),
    })
    assert.equal(outcome.action, 'fallback', reply)
    assert.match(outcome.modelError, /^invalid-reply:/, reply)
  }
})

test('a port that throws a non-Error still yields its text', async () => {
  const outcome = await recommendWithModel({
    intent: 'route me',
    candidates: [{ topicId: 'topic-a', title: 't', scope: 's', digest: 'd' }],
    config: makeConfig(),
    port: recordingPort(() => {
      throw 'relay refused'
    }),
  })
  assert.equal(outcome.action, 'fallback')
  assert.equal(outcome.modelError, 'port-error: relay refused')
})

test('missing candidates fall back to no target instead of crashing', async () => {
  const outcome = await recommendWithModel({
    intent: 'route me',
    config: makeConfig({ enabled: false }),
  })
  assert.equal(outcome.action, 'fallback')
  assert.equal(outcome.topicId, null)
})
