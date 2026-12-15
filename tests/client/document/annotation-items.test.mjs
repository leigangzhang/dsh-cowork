/** 批注卡片定位、待处理建议与卡片栏排布（src/client/document/annotation-items.ts）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  DRAFT_ID,
  SUMMARY_ID,
  annotationAt,
  collectOpenSuggestions,
  focusedStandaloneSuggestions,
  gutterBottom,
  heldActiveId,
  layoutAnnotationCards,
  placeAnnotations,
  railMarkerSpec,
  sameBoxes,
  sameHeights,
  shouldClearActive,
} = await import('../../../src/client/document/annotation-items.ts')

const TEXT = 'alpha beta gamma\ndelta epsilon'
const anchor = (quote, startLine = 1, endLine = 1) => ({ quote, prefix: '', suffix: '', startLine, endLine, revision: 1 })
const comment = (id) => ({ commentId: id, author: 'user', body: 'x', createdAt: '2026-01-01T00:00:00.000Z' })

const thread = (overrides = {}) => ({
  threadId: 'TH1',
  documentId: 'D1',
  anchor: anchor('beta'),
  element: null,
  anchorStatus: 'exact',
  comments: [comment('C1')],
  resolved: false,
  askedAt: null,
  askedSessionId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

const suggestion = (overrides = {}) => ({
  suggestionId: 'S1',
  documentId: 'D1',
  threadId: null,
  anchor: anchor('beta'),
  replacement: 'BETA',
  author: 'topic',
  rationale: '',
  status: 'open',
  createdAt: '2026-01-01T00:00:00.000Z',
  resolvedAt: null,
  ...overrides,
})

const threadItem = (id, itemThread, linked = [], start = 6, end = 10) => ({ id, kind: 'thread', thread: itemThread, linked, start, end })
const suggestionItem = (id, itemSuggestion, start = 6, end = 10) => ({ id, kind: 'suggestion', suggestion: itemSuggestion, start, end })
const draftItem = (start, end) => ({ id: DRAFT_ID, kind: 'draft', draft: { kind: 'comment', start, end }, start, end })

test('可定位卡片：已解决、失效、打不开的批注分别归位', () => {
  const linkedSuggestion = suggestion({ suggestionId: 'S1', threadId: 'TH-exact', anchor: anchor('beta') })
  const view = {
    threads: [
      thread({ threadId: 'TH-resolved', resolved: true }),
      thread({ threadId: 'TH-exact', anchorStatus: 'exact', anchor: anchor('beta') }),
      thread({ threadId: 'TH-stale-flag', anchorStatus: 'stale', anchor: anchor('beta') }),
      thread({ threadId: 'TH-null-anchor', anchor: null }),
      thread({ threadId: 'TH-missing', anchor: anchor('zzz') }),
    ],
    suggestions: [
      linkedSuggestion,
      suggestion({ suggestionId: 'S-standalone', anchor: anchor('delta') }),
      suggestion({ suggestionId: 'S-accepted', status: 'accepted', anchor: anchor('gamma') }),
      suggestion({ suggestionId: 'S-missing', anchor: anchor('zzz') }),
    ],
  }
  const placed = placeAnnotations(view, TEXT, 1, null)
  assert.deepEqual(placed.items.map((item) => item.id), ['TH-exact', 'S-standalone'])
  const exact = placed.items[0]
  assert.equal(exact.kind, 'thread')
  assert.deepEqual(exact.linked.map((item) => item.suggestionId), ['S1'])
  assert.deepEqual({ start: exact.start, end: exact.end }, { start: 6, end: 10 })
  assert.deepEqual(placed.stale.map((item) => item.threadId), ['TH-stale-flag', 'TH-null-anchor', 'TH-missing'])
  assert.deepEqual(placed.resolved.map((item) => item.threadId), ['TH-resolved'])
  assert.deepEqual(placed.items[1].kind, 'suggestion')

  const withDraft = placeAnnotations(view, TEXT, 1, { kind: 'comment', start: 17, end: 22 })
  assert.deepEqual(withDraft.items.map((item) => item.id), ['TH-exact', 'S-standalone', DRAFT_ID])
})

test('待处理建议：批注内的与独立的合并排序，失效与已处理的排除', () => {
  const linkedOpen = suggestion({ suggestionId: 'S1', threadId: 'TH1', anchor: anchor('beta') })
  const linkedStale = suggestion({ suggestionId: 'S2', threadId: 'TH1', anchor: anchor('zzz') })
  const linkedDone = suggestion({ suggestionId: 'S3', threadId: 'TH1', anchor: anchor('gamma'), status: 'accepted' })
  const standaloneInItem = suggestion({ suggestionId: 'S4', anchor: anchor('delta') })
  const items = [
    threadItem('TH1', thread(), [linkedOpen, linkedStale, linkedDone]),
    suggestionItem('S4', standaloneInItem, 17, 22),
    draftItem(0, 5),
  ]
  const suggestions = [
    suggestion({ suggestionId: 'S5', anchor: anchor('epsilon') }),
    standaloneInItem,
    suggestion({ suggestionId: 'S6', threadId: 'TH1', anchor: anchor('beta') }),
    suggestion({ suggestionId: 'S7', status: 'rejected', anchor: anchor('gamma') }),
    suggestion({ suggestionId: 'S8', anchor: anchor('zzz') }),
    suggestion({ suggestionId: 'S9', anchor: anchor('beta') }),
    suggestion({ suggestionId: 'S10', anchor: anchor('beta gamma') }),
  ]
  const open = collectOpenSuggestions(items, suggestions, TEXT, 1)
  assert.deepEqual(open.map((entry) => entry.suggestion.suggestionId), ['S1', 'S9', 'S10', 'S4', 'S5'])
  const byId = new Map(open.map((entry) => [entry.suggestion.suggestionId, entry]))
  assert.equal(byId.get('S1').cardId, 'TH1')
  assert.equal(byId.get('S4').cardId, 'S4')
  assert.deepEqual({ start: byId.get('S10').start, end: byId.get('S10').end }, { start: 6, end: 16 })
})

test('独立建议的当前高亮：只看没有卡片、挂在当前卡上的独立建议', () => {
  const open = [
    { suggestion: suggestion({ suggestionId: 'S1', threadId: 'TH1' }), cardId: 'TH1', start: 6, end: 10 },
    { suggestion: suggestion({ suggestionId: 'S4' }), cardId: 'S4', start: 17, end: 22 },
    { suggestion: suggestion({ suggestionId: 'S5' }), cardId: 'S5', start: 23, end: 30 },
  ]
  const itemS4 = suggestionItem('S4', suggestion({ suggestionId: 'S4' }), 17, 22)
  assert.deepEqual(focusedStandaloneSuggestions(open, [itemS4], 'S5').map((entry) => entry.suggestion.suggestionId), ['S5'])
  assert.deepEqual(focusedStandaloneSuggestions(open, [], 'S4').map((entry) => entry.suggestion.suggestionId), ['S4'])
  assert.deepEqual(focusedStandaloneSuggestions(open, [], 'TH1'), [])
  assert.deepEqual(focusedStandaloneSuggestions(open, [], null), [])
})

test('当前卡被处理掉后清空：仍被卡片或待处理建议承载时保留', () => {
  const items = [threadItem('A', thread())]
  const open = [{ suggestion: suggestion(), cardId: 'A', start: 6, end: 10 }]
  assert.equal(shouldClearActive(null, [], []), false)
  assert.equal(shouldClearActive('A', items, []), false)
  assert.equal(shouldClearActive('A', [], open), false)
  assert.equal(shouldClearActive('A', [], []), true)
  assert.equal(shouldClearActive('A', [], [{ suggestion: suggestion(), cardId: 'B', start: 6, end: 10 }]), true)
  // 刚创建、reload 尚未带回的 thread 在持有期内不被清空。
  assert.equal(shouldClearActive('A', [], [], 'A'), false)
  assert.equal(shouldClearActive('A', items, [], 'A'), false)
  assert.equal(shouldClearActive('A', [], [], 'B'), true)
})

test('新建批注的 active 持有：卡片出现或用户移走时释放', () => {
  const items = [threadItem('A', thread())]
  assert.equal(heldActiveId(null, 'A', []), null)
  assert.equal(heldActiveId('A', null, []), null)
  assert.equal(heldActiveId('A', 'B', []), null)
  assert.equal(heldActiveId('A', 'A', []), 'A')
  assert.equal(heldActiveId('A', 'A', items), null)
})

test('点击定位：取覆盖该位置的最短卡片，草稿不参与', () => {
  const items = [
    draftItem(0, 100),
    threadItem('TH1', thread(), [], 6, 10),
    suggestionItem('SG', suggestion({ suggestionId: 'SG' }), 6, 16),
  ]
  assert.equal(annotationAt(items, 7), 'TH1')
  assert.equal(annotationAt(items, 12), 'SG')
  assert.equal(annotationAt(items, 0), null)
  assert.equal(annotationAt(items, 100), null)
})

test('卡片栏排布：汇总卡跟在批注卡下方 60px，无批注卡时退回最后一条建议下方', () => {
  const th = thread()
  const sg = suggestion({ suggestionId: 'SG' })
  const items = [
    threadItem('TH1', th, [], 6, 10),
    suggestionItem('SG', sg, 17, 22),
    { ...threadItem('NOBOX', th, [], 0, 1) },
  ]
  const boxes = new Map([
    ['TH1', { top: 20, bottom: 30 }],
    ['SG', { top: 100, bottom: 110 }],
  ])
  const heights = new Map([['TH1', 50]])
  const withoutSummary = layoutAnnotationCards(items, boxes, heights, null, false, [])
  assert.equal(withoutSummary.get('TH1'), 20)
  assert.equal(withoutSummary.get('SG'), 100)
  assert.equal(withoutSummary.has('NOBOX'), false)

  const open = [{ suggestion: sg, cardId: 'TH1', start: 6, end: 10 }]
  const withSummary = layoutAnnotationCards(items, boxes, heights, 'TH1', true, open)
  assert.equal(withSummary.get(SUMMARY_ID), 172)

  const suggestionOnly = layoutAnnotationCards(
    [suggestionItem('SG', sg, 17, 22)],
    new Map([['SG', { top: 50, bottom: 60 }]]),
    new Map(),
    null,
    true,
    [{ suggestion: sg, cardId: 'SG', start: 17, end: 22 }],
  )
  assert.equal(suggestionOnly.get(SUMMARY_ID), 130)

  const bottom = layoutAnnotationCards(
    [],
    new Map(),
    new Map(),
    null,
    true,
    [{ suggestion: sg, cardId: 'MISSING', start: 0, end: 1 }],
  )
  assert.equal(bottom.get(SUMMARY_ID), 8)
})

test('盒与高度比较：亚像素抖动视为相同', () => {
  const a = new Map([['a', { top: 1, bottom: 2 }]])
  assert.equal(sameBoxes(new Map(), new Map()), true)
  assert.equal(sameBoxes(a, new Map([['a', { top: 1.2, bottom: 2.2 }]])), true)
  assert.equal(sameBoxes(a, new Map([['b', { top: 1, bottom: 2 }]])), false)
  assert.equal(sameBoxes(a, new Map([['a', { top: 2, bottom: 2 }]])), false)
  assert.equal(sameBoxes(a, new Map([['a', { top: 1, bottom: 3 }]])), false)
  assert.equal(sameBoxes(a, new Map()), false)

  const heights = new Map([['a', 10]])
  assert.equal(sameHeights(heights, new Map([['a', 10]])), true)
  assert.equal(sameHeights(heights, new Map([['a', 11]])), false)
  assert.equal(sameHeights(heights, new Map()), false)
})

test('卡片栏最小高度：缺高度按 64 算', () => {
  const heights = new Map([['TH1', 30]])
  assert.equal(gutterBottom(new Map(), heights), 0)
  assert.equal(gutterBottom(new Map([['TH1', 10], ['TH2', 50]]), heights), 114)
})

test('窄栏标记：批注显示评论数，独立建议显示「改」', () => {
  const th = thread({ comments: [comment('C1'), comment('C2')] })
  assert.deepEqual(railMarkerSpec(threadItem('TH1', th)), { count: 2, aria: '批注，2 条评论', text: 2 })
  assert.deepEqual(railMarkerSpec(suggestionItem('SG', suggestion())), { count: 1, aria: '主题建议', text: '改' })
})
