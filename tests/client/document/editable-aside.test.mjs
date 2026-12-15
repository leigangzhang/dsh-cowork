/**
 * 工作项编辑态侧栏纯逻辑：批注/建议定位、高亮、目录当前项、激活卡片与排布。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { anchorFromRange } = await import('../../../src/domains/document/text-anchor.ts')
const { topLevelBlocks } = await import('../../../src/client/document/editable-blocks.ts')
const {
  activeHeadingLine,
  archiveVisible,
  asideCardTops,
  asideMinHeight,
  buildAsideData,
  cardDisabled,
  effectiveActiveCard,
  suggestionBody,
} = await import('../../../src/client/document/editable-aside.ts')

const TEXT = '# Title\n\nAlpha target here\n\n## Sub\n\nBeta target\n'
const BLOCKS = topLevelBlocks(TEXT)

function anchor(quote) {
  const start = TEXT.indexOf(quote)
  assert.ok(start >= 0, `fixture missing ${quote}`)
  return anchorFromRange(TEXT, start, start + quote.length, 1)
}

function thread(id, extra = {}) {
  return {
    threadId: id,
    documentId: 'D1',
    anchor: null,
    element: null,
    anchorStatus: 'exact',
    comments: [{ commentId: `${id}-C1`, threadId: id, documentId: 'D1', author: 'user', body: 'body', attachments: [], createdAt: '2026-01-01T00:00:00.000Z' }],
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

function suggestion(id, replacement, extra = {}) {
  return {
    suggestionId: id,
    documentId: 'D1',
    threadId: null,
    anchor: anchor('Beta target'),
    replacement,
    author: 'topic',
    rationale: '理由',
    status: 'open',
    createdAt: '2026-01-01T00:00:00.000Z',
    resolvedAt: null,
    ...extra,
  }
}

const STALE_ANCHOR = { quote: 'missing text', prefix: '', suffix: '', startLine: 1, endLine: 1, revision: 1 }

const VIEW = {
  item: { documentId: 'D1', text: TEXT, revision: 1, kind: 'markdown' },
  threads: [
    thread('TH_R', { resolved: true }),
    thread('TH_STALE_STATUS', { anchorStatus: 'stale' }),
    thread('TH_NO_ANCHOR', { anchor: null }),
    thread('TH_RELOCATE_STALE', { anchor: STALE_ANCHOR }),
    thread('TH_ALPHA', { anchor: anchor('Alpha') }),
    thread('TH_TARGET', { anchor: anchor('target') }),
  ],
  suggestions: [
    suggestion('SG_ACCEPTED', 'x', { status: 'accepted' }),
    suggestion('SG_STALE', 'x', { anchor: STALE_ANCHOR }),
    suggestion('SG_ONE', 'here', { anchor: anchor('here'), rationale: '换词' }),
    suggestion('SG_MULTI', 'X\nY', { anchor: anchor('Beta target'), rationale: '多行' }),
  ],
  elementSuggestions: [],
  confirmedRevision: null,
}

test('侧栏数据：未解决批注与 open 建议按锚点成卡，已解决/已脱离分桶', () => {
  const data = buildAsideData(VIEW, TEXT, 1, BLOCKS)
  assert.deepEqual(data.cards.map((card) => card.id), ['TH_ALPHA', 'TH_TARGET', 'SG_ONE', 'SG_MULTI'])
  assert.deepEqual(data.cards.map((card) => card.kind), ['thread', 'thread', 'suggestion', 'suggestion'])
  assert.deepEqual(data.resolved.map((entry) => entry.threadId), ['TH_R'])
  assert.deepEqual(data.stale.map((entry) => entry.threadId), [
    'TH_STALE_STATUS', 'TH_NO_ANCHOR', 'TH_RELOCATE_STALE',
  ])
  assert.equal(data.firstThreadLine, 3)

  const lineThree = data.blockHighlights.get(3)
  assert.equal(lineThree.length, 3)
  assert.equal(lineThree.filter((hl) => hl.className === 'cwl-edit-anno-mark').length, 2)
  const suggestionHl = lineThree.find((hl) => hl.className === 'cwl-edit-sugg-del')
  assert.equal(suggestionHl.replacement, 'here')
  assert.equal(suggestionHl.replacementClassName, 'cwl-edit-sugg-ins')
  assert.equal(data.blockHighlights.has(7), false, '多行替换不加行内高亮')
})

test('侧栏数据：锚点不在任何顶层块时只留卡片，不加高亮', () => {
  const data = buildAsideData(VIEW, TEXT, 1, [])
  assert.deepEqual(data.cards.map((card) => card.id), ['TH_ALPHA', 'TH_TARGET', 'SG_ONE', 'SG_MULTI'])
  assert.equal(data.blockHighlights.size, 0)
  assert.equal(data.firstThreadLine, null)
})

test('目录当前项：选中优先，否则最后一条不晚于首条批注的标题，再否则第一个标题', () => {
  const headings = [{ lineStart: 1 }, { lineStart: 5 }]
  assert.equal(activeHeadingLine(headings, 5, 3), 5)
  assert.equal(activeHeadingLine(headings, 99, 4), 1)
  assert.equal(activeHeadingLine(headings, 99, 10), 5)
  assert.equal(activeHeadingLine(headings, null, 0), 1)
  assert.equal(activeHeadingLine(headings, null, null), 1)
  assert.equal(activeHeadingLine([], null, 10), null)
  assert.equal(activeHeadingLine([], null, null), null)
})

test('激活卡片：保留仍存在的选择，否则第一条批注卡，再否则第一张卡', () => {
  const cards = [
    { id: 'SG1', kind: 'suggestion' },
    { id: 'TH1', kind: 'thread' },
  ]
  assert.equal(effectiveActiveCard(cards, 'SG1'), 'SG1')
  assert.equal(effectiveActiveCard(cards, 'gone'), 'TH1')
  assert.equal(effectiveActiveCard([{ id: 'SG2', kind: 'suggestion' }], null), 'SG2')
  assert.equal(effectiveActiveCard([], null), null)
})

test('卡片排布与最小高度：缺省期望值 0、缺省高度 120', () => {
  const cards = [
    { id: 'TH1', kind: 'thread', start: 0, end: 1 },
    { id: 'SG1', kind: 'suggestion', start: 0, end: 1 },
  ]
  const desired = new Map([['TH1', 40]])
  const heights = new Map([['SG1', 80]])
  const tops = asideCardTops(cards, desired, heights, null)
  assert.deepEqual([...tops], [['SG1', 0], ['TH1', 104]])
  const withActive = asideCardTops(cards, desired, heights, 'SG1')
  assert.equal(withActive.get('SG1'), 0)
  assert.equal(withActive.get('TH1'), 104)
  const minHeight = asideMinHeight(tops, heights)
  assert.equal(minHeight, 224)
  assert.equal(asideMinHeight(new Map([['X', 5]]), new Map()), 125)
})

test('卡片禁用、建议正文与归档可见性', () => {
  const actions = {}
  assert.equal(cardDisabled(null, null), true)
  assert.equal(cardDisabled(actions, null), false)
  assert.equal(cardDisabled(actions, 'busy'), true)
  assert.equal(cardDisabled(null, 'busy'), true)

  assert.equal(suggestionBody({ rationale: '为什么' }), '为什么')
  assert.equal(suggestionBody({ rationale: undefined, replacement: '新的' }), '改为「新的」')

  assert.equal(archiveVisible(true, [{}], []), true)
  assert.equal(archiveVisible(true, [], [{}]), true)
  assert.equal(archiveVisible(true, [], []), false)
  assert.equal(archiveVisible(false, [{}], [{}]), false)
})
