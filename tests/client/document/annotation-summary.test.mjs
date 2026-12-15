/** 批注展示文案与建议预览规则（src/client/document/annotation-summary.ts）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  AUTHOR_LABEL,
  AVATAR_CHAR,
  SUGGESTION_STATUS_LABEL,
  shortQuote,
  suggestionPreview,
  summaryAuthor,
  summaryText,
} = await import('../../../src/client/document/annotation-summary.ts')

const anchor = (quote) => ({ quote, prefix: '', suffix: '', startLine: 1, endLine: 1, revision: 1 })

const suggestion = (overrides = {}) => ({
  suggestionId: 'S1',
  documentId: 'D1',
  threadId: null,
  anchor: anchor('原文'),
  replacement: '新文',
  author: 'topic',
  rationale: '',
  status: 'open',
  createdAt: '2026-01-01T00:00:00.000Z',
  resolvedAt: null,
  ...overrides,
})

test('作者名、头像字与建议状态文案齐全', () => {
  assert.deepEqual(AUTHOR_LABEL, { user: '你', topic: '主题', master: '主控' })
  assert.deepEqual(AVATAR_CHAR, { user: '你', topic: '题', master: '主' })
  assert.deepEqual(SUGGESTION_STATUS_LABEL, {
    open: '待处理',
    accepted: '已接受',
    rejected: '已拒绝',
    stale: '原文已改动',
  })
})

test('建议预览：行内替换、整块新增与空替换', () => {
  assert.equal(suggestionPreview(suggestion({ replacement: '' })), null)
  assert.deepEqual(
    suggestionPreview(suggestion({ anchor: anchor('旧文'), replacement: '新文' })),
    { kind: 'inline', text: '新文', markAnchor: true },
  )
  assert.deepEqual(
    suggestionPreview(suggestion({ anchor: anchor('旧文'), replacement: '旧文\n\n新增一段。' })),
    { kind: 'block', text: '新增一段。', markAnchor: false },
  )
  // 分隔线后面只有空白：没有可新增的内容。
  assert.equal(suggestionPreview(suggestion({ anchor: anchor('旧文'), replacement: '旧文\n\n   ' })), null)
  // 引文开头但后面没有空行：仍是行内替换。
  assert.deepEqual(
    suggestionPreview(suggestion({ anchor: anchor('旧文'), replacement: '旧文改' })),
    { kind: 'inline', text: '旧文改', markAnchor: true },
  )
})

test('引用缩写：超过 24 字截断', () => {
  assert.equal(shortQuote('短引用'), '短引用')
  assert.equal(shortQuote('一二三四五六七八九十一二三四五六七八九十一二三四'), '一二三四五六七八九十一二三四五六七八九十一二三四')
  assert.equal(shortQuote('一二三四五六七八九十一二三四五六七八九十一二三四五'), '一二三四五六七八九十一二三四五六七八九十一二三四…')
})

test('汇总卡作者：取第一条建议，没有时回退主题', () => {
  assert.equal(summaryAuthor([{ suggestion: suggestion({ author: 'master' }) }]), 'master')
  assert.equal(summaryAuthor([]), 'topic')
})

test('汇总文案：独立建议用理由；单条挂批注的建议列改动；多条挂批注用理由', () => {
  const standalone = suggestion({ suggestionId: 'A', threadId: null, rationale: '理由一。' })
  const grouped = [
    suggestion({ suggestionId: 'B', threadId: 'TH1', rationale: '同组理由。' }),
    suggestion({ suggestionId: 'C', threadId: 'TH1', rationale: '' }),
  ]
  const single = suggestion({ suggestionId: 'D', threadId: 'TH2', rationale: '单条理由' })
  const groupedNoReason = [
    suggestion({ suggestionId: 'E', threadId: 'TH3', anchor: anchor('原文'), replacement: '新文', rationale: '' }),
    suggestion({ suggestionId: 'F', threadId: 'TH3', anchor: anchor('原文'), replacement: '', rationale: '' }),
  ]

  assert.equal(summaryText([{ suggestion: standalone }]), '理由一。')
  assert.equal(summaryText([{ suggestion: standalone }, { suggestion: single }]), '理由一；「原文」改为「新文」。')
  assert.equal(summaryText(grouped.map((s) => ({ suggestion: s }))), '同组理由；「原文」改为「新文」。')
  assert.equal(summaryText(groupedNoReason.map((s) => ({ suggestion: s }))), '「原文」改为「新文」；删除「原文」。')
  assert.equal(summaryText([]), '')
})

test('汇总文案：最多三条，多余用省略号；长原文截断十六字', () => {
  const long = '一二三四五六七八九十一二三四五六七八'
  const entries = [
    suggestion({ suggestionId: 'A', rationale: '一' }),
    suggestion({ suggestionId: 'B', rationale: '二' }),
    suggestion({ suggestionId: 'C', rationale: '三' }),
    suggestion({ suggestionId: 'D', anchor: anchor(long), replacement: `新${long}`, rationale: '' }),
  ].map((s) => ({ suggestion: s }))
  assert.equal(summaryText(entries), '一；二；三。 …')

  const one = suggestion({ threadId: null, anchor: anchor(long), replacement: `新${long}`, rationale: '' })
  assert.equal(summaryText([{ suggestion: one }]), `「${long.slice(0, 16)}…」改为「${`新${long}`.slice(0, 16)}…」。`)
})
