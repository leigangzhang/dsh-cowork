import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import '../../support/ts-hook.mjs'
import { makeTopicFixture } from '../../support/inbox-fixtures.mjs'
import {
  ALIAS_MAX_ITEMS,
  ALIAS_MAX_LENGTH,
  ROUTE_MAX_CANDIDATES,
  ROUTE_MARGIN,
  ROUTE_NEW_TOPIC_SIGNALS,
  ROUTE_THRESHOLD,
  TOPIC_TITLE_MAX_CHARS,
  applyRouteCorrection,
  decideExplicitRoute,
  decideRoute,
  routeCreateTitle,
  tokenize,
} from '../../../src/domains/routing/routing.ts'

/**
 * Contract tests for the routing core (`src/domains/routing/routing.ts`).
 *
 * Every fixture is an in-memory v2 topic; nothing here touches `.dsh-cowork/`.
 * The scores and reasons are pinned exactly: the model layer and the panel
 * explain decisions from these values, so a silent weight change must turn a
 * test red.
 *
 * The open focus topic is only a bonus on an already-matched candidate; the
 * previous route target is not an input, so a stale locality hint cannot route
 * an unrelated intent.
 *
 * The final block loads `src/app/apply.ts` (Config defaults / `normalizeConfig`)
 * through the same transform hook `tests/guards/dev-gate.test.mjs` uses: the plugin
 * assembly uses TypeScript parameter properties, which strip-only mode rejects.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const NOW_MS = Date.parse('2026-11-08T00:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()

/** A routable v2 topic; by default it is stale and matches nothing. */
const topic = makeTopicFixture({
  topicId: 'topic-a',
  title: '',
  createdAt: iso(NOW_MS - 30 * DAY_MS),
  updatedAt: iso(NOW_MS - 30 * DAY_MS),
  lastActiveAt: iso(NOW_MS - 30 * DAY_MS),
})

/** A route context with no focus topic. */
const context = (overrides = {}) => ({
  nowMs: NOW_MS,
  focusTopicId: null,
  ...overrides,
})

test('the exported constants are the documented values', () => {
  assert.equal(ROUTE_MAX_CANDIDATES, 3)
  assert.equal(TOPIC_TITLE_MAX_CHARS, 24)
  assert.equal(ALIAS_MAX_ITEMS, 50)
  assert.ok(ROUTE_THRESHOLD > 0)
  assert.ok(ROUTE_MARGIN > 0)
})

test('tokenize lowercases ASCII words and splits on punctuation', () => {
  assert.deepEqual(tokenize('Hello, World 42!'), ['hello', 'world', '42'])
  assert.deepEqual(tokenize('foo_bar/baz'), ['foo', 'bar', 'baz'])
  assert.deepEqual(tokenize('   '), [])
  assert.deepEqual(tokenize(''), [])
  assert.deepEqual(tokenize('Bug bug BUG fix'), ['bug', 'fix'], 'dedupe keeps the first occurrence')
})

test('tokenize turns CJK runs into bigrams and keeps lone characters', () => {
  assert.deepEqual(tokenize('修复路由'), ['修复', '复路', '路由'])
  assert.deepEqual(tokenize('修复 路由'), ['修复', '路由'])
  assert.deepEqual(tokenize('看'), ['看'])
  assert.deepEqual(tokenize('修复 router bug'), ['修复', 'router', 'bug'])
})

// ---------------------------------------------------------------------------
// Focus bonus
// ---------------------------------------------------------------------------

test('focus adds one point to a topic that is already a structured candidate', () => {
  const topics = [topic({ topicId: 'focus', title: '修复路由' })]
  const decision = decideRoute('修复路由', topics, context({ focusTopicId: 'focus' }))
  assert.equal(decision.action, 'reuse')
  assert.equal(decision.topicId, 'focus')
  assert.equal(decision.reason, 'layer2:top-candidate(score=7,margin=7)')
  assert.deepEqual(decision.candidates[0].reasons, [
    'title-overlap:修复',
    'title-overlap:复路',
    'title-overlap:路由',
    'focus',
  ])
})

test('focus breaks a tie without replacing the structured score', () => {
  const topics = [
    topic({ topicId: 'topic-b', title: 'alpha beta' }),
    topic({ topicId: 'topic-a', title: 'alpha beta' }),
  ]
  const decision = decideRoute('alpha beta', topics, context({ focusTopicId: 'topic-b' }))
  assert.equal(decision.action, 'reuse')
  assert.equal(decision.topicId, 'topic-b')
  assert.equal(decision.reason, 'layer2:top-candidate(score=5,margin=1)')
  assert.deepEqual(decision.candidates.map((candidate) => candidate.score), [5, 4])
})

test('focus alone never creates a candidate or a reuse', () => {
  const topics = [topic({
    topicId: 'focus',
    title: '修复路由',
    updatedAt: iso(NOW_MS - 1 * DAY_MS),
  })]
  const decision = decideRoute('完全无关', topics, context({ focusTopicId: 'focus' }))
  assert.equal(decision.action, 'create')
  assert.equal(decision.reason, 'layer2:no-candidates')
  assert.deepEqual(decision.candidates, [], 'recency and focus are not match reasons')
})

test('a resolved focus topic never earns the bonus', () => {
  const topics = [topic({ topicId: 'focus', title: '修复路由', status: 'resolved' })]
  const decision = decideRoute('修复路由', topics, context({ focusTopicId: 'focus' }))
  assert.equal(decision.action, 'create')
  assert.deepEqual(decision.candidates, [])
})

test('an unknown focus id changes nothing', () => {
  const topics = [topic({ topicId: 'topic-a', title: '修复路由' })]
  const decision = decideRoute('修复路由', topics, context({ focusTopicId: 'missing' }))
  assert.equal(decision.action, 'reuse')
  assert.equal(decision.reason, 'layer2:top-candidate(score=6,margin=6)')
  assert.deepEqual(decision.candidates[0].reasons, [
    'title-overlap:修复',
    'title-overlap:复路',
    'title-overlap:路由',
  ])
})

test('a new-topic phrase creates and never earns the focus bonus', () => {
  for (const signal of ROUTE_NEW_TOPIC_SIGNALS) {
    const topics = [topic({ topicId: 'focus', title: '修复路由' })]
    const decision = decideRoute(`${signal} 修复路由`, topics, context({ focusTopicId: 'focus' }))
    assert.equal(decision.action, 'create', `"${signal}" asks for a new topic`)
    assert.equal(decision.reason, 'layer2:new-topic-signal')
    assert.equal(decision.topicId, undefined)
    assert.equal(decision.candidates[0].score, 6, 'the structured score is reported without the focus bonus')
    assert.ok(decision.candidates.every((candidate) => !candidate.reasons.includes('focus')))
  }
})

// ---------------------------------------------------------------------------
// Profile guard: a follow-up with no subject cannot form a topic
// ---------------------------------------------------------------------------

for (const intent of ['继续', '继续这个主题', '好的，继续吧', 'ok', 'Continue', 'go on', '新开一个']) {
  test(`"${intent}" with no content match asks for a profile and never reuses the focus`, () => {
    const topics = [topic({ topicId: 'focus', title: '修复路由', updatedAt: iso(NOW_MS - 1 * DAY_MS) })]
    const decision = decideRoute(intent, topics, context({ focusTopicId: 'focus' }))
    assert.equal(decision.action, 'profile_required')
    assert.equal(decision.reason, 'layer2:profile-required')
    assert.equal(decision.topicId, undefined, 'the focus topic is never the fallback target')
    assert.deepEqual(decision.candidates, [])
  })
}

test('a clear new request with no match still creates', () => {
  const topics = [topic({ topicId: 'focus', title: '修复路由', updatedAt: iso(NOW_MS - 1 * DAY_MS) })]
  const decision = decideRoute('给 tools/wordcount.py 加一个字数统计', topics, context({ focusTopicId: 'focus' }))
  assert.equal(decision.action, 'create')
  assert.equal(decision.reason, 'layer2:no-candidates')
})

test('a continuation word plus a subject is a clear request', () => {
  const decision = decideRoute('继续 写部署脚本', [], context())
  assert.equal(decision.action, 'create')
  assert.equal(decision.reason, 'layer2:no-candidates')
})

test('a bare follow-up below the threshold asks for a profile instead of creating', () => {
  const topics = [topic({ topicId: 'focus', digest: '继续' })]
  const decision = decideRoute('继续', topics, context({ focusTopicId: 'focus' }))
  assert.equal(decision.action, 'profile_required')
  assert.equal(decision.reason, 'layer2:profile-required')
  assert.equal(decision.candidates[0].score, 2, 'a weak match is reported, never routed')
})

// ---------------------------------------------------------------------------
// Layer 2: structured scoring
// ---------------------------------------------------------------------------

test('layer 2 never offers a resolved topic as a candidate', () => {
  const topics = [
    topic({ topicId: 'done', title: '修复路由', status: 'resolved' }),
    topic({ topicId: 'live', title: '无关', status: 'active' }),
  ]
  const decision = decideRoute('修复路由', topics, context())
  assert.equal(decision.action, 'create')
  assert.deepEqual(decision.candidates, [])
})

test('a named path scores and explains itself', () => {
  const topics = [topic({ ownedPaths: ['src/store.ts'] })]
  const decision = decideRoute('修改 src/store.ts 的锁', topics, context())
  assert.equal(decision.action, 'create')
  assert.equal(decision.reason, 'layer2:below-threshold(score=3)')
  assert.equal(decision.candidates.length, 1)
  assert.equal(decision.candidates[0].score, 3)
  assert.deepEqual(decision.candidates[0].reasons, ['path:src/store.ts'])
})

test('an alias match cannot fire on a word that merely contains it', () => {
  const topics = [topic({ aliases: ['store'] })]
  const decision = decideRoute('restore the backup', topics, context())
  assert.deepEqual(decision.candidates, [], 'alias matching compares tokens, not substrings')
})

test('an alias scores and explains itself', () => {
  const topics = [topic({ aliases: ['路由'] })]
  const decision = decideRoute('路由怎么配', topics, context())
  assert.equal(decision.action, 'create')
  assert.deepEqual(decision.candidates[0].reasons, ['alias:路由'])
  assert.equal(decision.candidates[0].score, 3)
})

test('title overlap scores per token and reuses a clear winner', () => {
  const topics = [topic({ title: '修复路由' })]
  const decision = decideRoute('修复路由', topics, context())
  assert.equal(decision.action, 'reuse')
  assert.equal(decision.topicId, 'topic-a')
  assert.equal(decision.reason, 'layer2:top-candidate(score=6,margin=6)')
  assert.deepEqual(decision.candidates[0].reasons, [
    'title-overlap:修复',
    'title-overlap:复路',
    'title-overlap:路由',
  ])
})

test('scope and digest tokens score with their own reasons', () => {
  const scopeDecision = decideRoute('billing 对账', [topic({ scope: 'billing' })], context())
  assert.deepEqual(scopeDecision.candidates[0].reasons, ['scope:billing'])
  assert.equal(scopeDecision.candidates[0].score, 2)

  const digestDecision = decideRoute('发票 对账', [topic({ digest: '发票 对账' })], context())
  assert.deepEqual(digestDecision.candidates[0].reasons, ['digest:发票', 'digest:对账'])
  assert.equal(digestDecision.candidates[0].score, 2)
})

test('scoring is deterministic and breaks ties by topicId', () => {
  const topics = [
    topic({ topicId: 'topic-b', title: '修复路由' }),
    topic({ topicId: 'topic-a', title: '修复路由' }),
  ]
  const first = decideRoute('修复路由', topics, context())
  const second = decideRoute('修复路由', topics, context())
  assert.deepEqual(first, second)
  assert.deepEqual(first.candidates.map((candidate) => candidate.topicId), ['topic-a', 'topic-b'])
})

test('a score below the threshold creates instead of reusing', () => {
  const decision = decideRoute('src/store.ts', [topic({ ownedPaths: ['src/store.ts'] })], context())
  assert.ok(decision.candidates[0].score < ROUTE_THRESHOLD)
  assert.equal(decision.action, 'create')
})

test('a tie above the threshold asks the model with the tied candidates', () => {
  const topics = [
    topic({ topicId: 'topic-b', title: 'alpha beta' }),
    topic({ topicId: 'topic-a', title: 'alpha beta' }),
  ]
  const decision = decideRoute('alpha beta', topics, context())
  assert.equal(decision.action, 'needs_model')
  assert.equal(decision.reason, 'layer2:ambiguous(score=4,margin=0)')
  assert.deepEqual(decision.candidates.map((candidate) => candidate.topicId), ['topic-a', 'topic-b'])
  assert.deepEqual(decision.candidates.map((candidate) => candidate.score), [4, 4])
})

test('the model layer receives at most three candidates', () => {
  const topics = ['t1', 't2', 't3', 't4', 't5'].map((topicId) =>
    topic({ topicId, title: 'alpha beta' }),
  )
  const decision = decideRoute('alpha beta', topics, context())
  assert.equal(decision.action, 'needs_model')
  assert.equal(decision.candidates.length, ROUTE_MAX_CANDIDATES)
  assert.deepEqual(decision.candidates.map((candidate) => candidate.topicId), ['t1', 't2', 't3'])
})

test('recency is the only clock term: it wins a tie inside the window', () => {
  const recent = topic({
    topicId: 'recent',
    title: 'alpha beta',
    updatedAt: iso(NOW_MS - 1 * DAY_MS),
  })
  const stale = topic({
    topicId: 'stale',
    title: 'alpha beta',
    updatedAt: iso(NOW_MS - 30 * DAY_MS),
  })
  const decision = decideRoute('alpha beta', [stale, recent], context())
  assert.equal(decision.action, 'needs_model', 'half a point is less than the margin')
  assert.deepEqual(
    decision.candidates.map((candidate) => [candidate.topicId, candidate.score, candidate.reasons]),
    [
      ['recent', 4.5, ['title-overlap:alpha', 'title-overlap:beta', 'recency']],
      ['stale', 4, ['title-overlap:alpha', 'title-overlap:beta']],
    ],
  )

  const staleOnly = decideRoute('alpha beta', [stale], context())
  assert.deepEqual(staleOnly.candidates[0].reasons, ['title-overlap:alpha', 'title-overlap:beta'])
})

test('recency alone never makes a candidate', () => {
  const topics = [topic({ topicId: 'fresh', updatedAt: iso(NOW_MS - 1 * DAY_MS) })]
  const decision = decideRoute('完全无关', topics, context())
  assert.equal(decision.action, 'create')
  assert.deepEqual(decision.candidates, [])
})

// ---------------------------------------------------------------------------
// Explicit topic id
// ---------------------------------------------------------------------------

test('an explicit topic that does not exist returns null', () => {
  assert.equal(decideExplicitRoute('missing', [topic()]), null)
})

test('an explicit resolved topic is reported as resolved_match', () => {
  const topics = [topic({ topicId: 'done', title: '修复路由', status: 'resolved' })]
  const decision = decideExplicitRoute('done', topics)
  assert.equal(decision.action, 'resolved_match')
  assert.equal(decision.topicId, undefined)
  assert.deepEqual(decision.resolvedMatch, { topicId: 'done', title: '修复路由' })
  assert.equal(decision.reason, 'explicit:resolved')
  assert.deepEqual(decision.candidates, [])
})

test('an explicit live topic is reused even when its score would be low', () => {
  const topics = [topic({ topicId: 'live', title: '完全无关', status: 'idle' })]
  const decision = decideExplicitRoute('live', topics)
  assert.equal(decision.action, 'reuse')
  assert.equal(decision.topicId, 'live')
  assert.equal(decision.reason, 'explicit:topic')
})

// ---------------------------------------------------------------------------
// Correction learning
// ---------------------------------------------------------------------------

test('a correction appends intent tokens to aliases only', () => {
  const original = topic({ aliases: ['路由'], updatedAt: iso(NOW_MS - 2 * DAY_MS) })
  const corrected = applyRouteCorrection(original, '修复路由 bug')
  assert.deepEqual(corrected.aliases, ['路由', '修复', '复路', 'bug'])
  assert.deepEqual(original.aliases, ['路由'], 'the input topic is never mutated')
  assert.deepEqual({ ...corrected, aliases: original.aliases }, original, 'every other field is untouched')
  assert.equal(corrected.updatedAt, original.updatedAt)
  assert.equal(corrected.status, original.status)
})

test('a correction skips aliases that are already known or too short', () => {
  const original = topic({ aliases: ['bug', '修复'] })
  const corrected = applyRouteCorrection(original, 'bug 修复 a 复路')
  assert.deepEqual(corrected.aliases, ['bug', '修复', '复路'])
})

test('a correction bounds one alias by its maximum length', () => {
  const longEnough = 'x'.repeat(ALIAS_MAX_LENGTH)
  const tooLong = 'y'.repeat(ALIAS_MAX_LENGTH + 1)
  const corrected = applyRouteCorrection(topic(), `${longEnough} ${tooLong}`)
  assert.deepEqual(corrected.aliases, [longEnough])
})

test('a correction adds at most eight aliases per call', () => {
  const intent = Array.from({ length: 12 }, (_, index) => `word${index}`).join(' ')
  const corrected = applyRouteCorrection(topic(), intent)
  assert.equal(corrected.aliases.length, 8)
})

test('a correction never grows the alias list past its maximum', () => {
  const full = Array.from({ length: ALIAS_MAX_ITEMS - 1 }, (_, index) => `old${index}`)
  const corrected = applyRouteCorrection(topic({ aliases: full }), 'one two three')
  assert.equal(corrected.aliases.length, ALIAS_MAX_ITEMS)
  assert.deepEqual(corrected.aliases.slice(-1), ['one'])

  const alreadyFull = topic({ aliases: Array.from({ length: ALIAS_MAX_ITEMS }, (_, index) => `old${index}`) })
  assert.equal(applyRouteCorrection(alreadyFull, 'new-token'), alreadyFull, 'no room means no change')
})

// ---------------------------------------------------------------------------
// Automatic titles
// ---------------------------------------------------------------------------

test('an automatic title folds whitespace and keeps 24 code points', () => {
  assert.equal(routeCreateTitle('  第一行\n\n第二行\t第三行  '), '第一行 第二行 第三行')
  assert.equal(routeCreateTitle('a\nb'), 'a b')
  assert.equal(routeCreateTitle('一'.repeat(30)), '一'.repeat(24))
  assert.equal(Array.from(routeCreateTitle('😀'.repeat(30))).length, 24, 'surrogate pairs are not split')
})

test('a title over the cap is cut at a word boundary, not mid-word', () => {
  assert.equal(
    routeCreateTitle('Implement a deliberately long feature title'),
    'Implement a',
    'the last complete word inside 24 code points survives',
  )
  assert.equal(routeCreateTitle('x'.repeat(30)), 'x'.repeat(24), 'a single long token still hard-cuts')
})

test('an empty intent gets a fixed title', () => {
  assert.equal(routeCreateTitle(''), '未命名主题')
  assert.equal(routeCreateTitle(' \n\t '), '未命名主题')
})

// ---------------------------------------------------------------------------
// Purity and configuration defaults
// ---------------------------------------------------------------------------

test('src/domains/routing/routing.ts reads no clock, no randomness, and no I/O', () => {
  const source = readFileSync(new URL('../../../src/domains/routing/routing.ts', import.meta.url), 'utf8')
  for (const forbidden of [/Date\.now\s*\(/, /new\s+Date\s*\(/, /Math\.random\s*\(/, /node:/, /from ['"]fs['"]/, /process\./]) {
    assert.equal(forbidden.test(source), false, `routing.ts must not contain ${forbidden}`)
  }
})

const { Config, normalizeConfig } = await import('../../../src/app/apply.ts')
const { contextLimitsFor } = await import('../../../src/domains/context/context-cap.ts')

test('the Config schema defaults match PLAN-V0.2 §5.10', () => {
  const parsed = Config({})
  assert.equal(parsed.repoPath, '')
  assert.equal(parsed.enableDevRoutes, false)
  assert.equal(parsed.idleAfterMs, 86_400_000, 'the topic page idles after one day')
  // Deprecated and ignored by the lifecycle, but still accepted by the schema so
  // an existing profile keeps loading.
  assert.equal(parsed.resolveAfterMs, 259_200_000)
  assert.deepEqual(parsed.routing, {
    enabled: true,
    provider: '',
    model: '',
    effort: '',
    timeoutMs: 2_000,
    maxTokens: 256,
  })
  assert.equal(parsed.merge.lockWaitMs, 120_000, 'a merge waits two minutes for the cross-process lock by default')
})

test('the Config schema keeps explicit values and fills nested defaults', () => {
  const parsed = Config({ idleAfterMs: 5, routing: { enabled: false } })
  assert.equal(parsed.idleAfterMs, 5)
  assert.equal(parsed.routing.enabled, false)
  assert.equal(parsed.routing.timeoutMs, 2_000, 'a partial routing object still gets its defaults')
  assert.equal(parsed.routing.maxTokens, 256)
})

test('normalizeConfig tolerates a hand-built partial config', () => {
  const normalized = normalizeConfig({})
  assert.deepEqual(normalized, {
    repoPath: '',
    promptTimeoutMs: 120_000,
    storeRelativePath: '.dsh-cowork/probe/store.json',
    worktreeRelativePath: '.dsh-cowork/worktrees/probe',
    enableDevRoutes: false,
    superAgent: false,
    idleAfterMs: 86_400_000,
    resolveAfterMs: 259_200_000,
    routing: {
      enabled: true,
      provider: '',
      model: '',
      effort: '',
      timeoutMs: 2_000,
      maxTokens: 256,
    },
    // M10.1: the isolation and reviewer settings carry their own defaults.
    isolation: { provider: 'clone' },
    reviewer: { reclaim: 'after-verdict' },
    // V0.6 T2: a merge waits two minutes for the cross-process lock.
    merge: { lockWaitMs: 120_000 },
    // V0.5 K5: the default caps are 300k/400k and the second pair is
    // 450k/500k; only the 【执行】 title marker selects the second pair, and
    // the stage id is separate.
    context: {
      handoffTokens: 300_000,
      stopTokens: 400_000,
      executionHandoffTokens: 450_000,
      executionStopTokens: 500_000,
    },
    // V0.5 K6: the execution guard is on and every wait is bounded.
    execution: {
      guard: true,
      duplicateDenials: true,
      readOnlyMembers: true,
      wait: {
        defaultTimeoutMs: 60_000,
        maxTimeoutMs: 900_000,
        intervalMs: 2_000,
        commandTimeoutMs: 30_000,
      },
    },
  })

  const partial = normalizeConfig({ repoPath: '/repo', promptTimeoutMs: 60_000, routing: null })
  assert.equal(partial.repoPath, '/repo')
  assert.equal(partial.promptTimeoutMs, 60_000)
  assert.equal(partial.routing.enabled, true)
  assert.equal(partial.routing.timeoutMs, 2_000)
})

test('normalizeConfig keeps explicit execution settings and rejects an impossible wait window', () => {
  const normalized = normalizeConfig({
    execution: {
      guard: false,
      duplicateDenials: false,
      readOnlyMembers: false,
      wait: { defaultTimeoutMs: 2_000, maxTimeoutMs: 5_000 },
    },
  })
  assert.equal(normalized.execution.guard, false)
  assert.equal(normalized.execution.duplicateDenials, false)
  assert.equal(normalized.execution.readOnlyMembers, false)
  assert.deepEqual(normalized.execution.wait, {
    defaultTimeoutMs: 2_000,
    maxTimeoutMs: 5_000,
    intervalMs: 2_000,
    commandTimeoutMs: 30_000,
  })
  assert.throws(
    () => normalizeConfig({ execution: { wait: { defaultTimeoutMs: 9_000, maxTimeoutMs: 8_000 } } }),
    /maxTimeoutMs \(8000\) must be at least execution\.wait\.defaultTimeoutMs \(9000\)/u,
  )
  assert.throws(
    () => normalizeConfig({ execution: { wait: { intervalMs: 10 } } }),
    /intervalMs \(10\) must be at least 100/u,
  )
  assert.throws(
    () => normalizeConfig({ execution: { wait: { commandTimeoutMs: 10 } } }),
    /commandTimeoutMs \(10\) must be at least 1000/u,
  )
})

test('the context config builds both cap pairs and keeps them separate', () => {
  const pairs = contextLimitsFor(normalizeConfig({}).context)
  assert.deepEqual(pairs.defaultLimits, { handoffTokens: 300_000, stopTokens: 400_000 })
  assert.deepEqual(pairs.dispatcherExecutionLimits, {
    handoffTokens: 450_000,
    stopTokens: 500_000,
  })
  const custom = contextLimitsFor({
    handoffTokens: 10,
    stopTokens: 20,
    executionHandoffTokens: 30,
    executionStopTokens: 40,
  })
  assert.deepEqual(custom.defaultLimits, { handoffTokens: 10, stopTokens: 20 })
  assert.deepEqual(custom.dispatcherExecutionLimits, { handoffTokens: 30, stopTokens: 40 })
})
