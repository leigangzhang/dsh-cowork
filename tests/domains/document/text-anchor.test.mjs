/**
 * 文字锚点与建议（P4，模块 text-anchor）。规则正文见 src/domains/document/text-anchor.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { anchorFromRange, applySuggestion, relocateAnchor, suggestionSegments } = await import('../../../src/domains/document/index.ts')

const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('text-anchor')

// ---------------------------------------------------------------------------
// anchorFromRange
// ---------------------------------------------------------------------------

test('锚点：原文、前后文与行号', opts, () => {
  assert.deepEqual(anchorFromRange('abc\ndef\nghi', 5, 9, 7), {
    quote: 'ef\ng',
    prefix: 'abc\nd',
    suffix: 'hi',
    startLine: 2,
    endLine: 3,
    revision: 7,
  })
})

test('锚点：原文以换行结尾时 endLine 是换行所在行', opts, () => {
  const a = anchorFromRange('ab\ncd', 0, 3, 1)
  assert.equal(a.quote, 'ab\n')
  assert.equal(a.startLine, 1)
  assert.equal(a.endLine, 1)
  assert.equal(a.prefix, '')
  assert.equal(a.suffix, 'cd')
})

test('锚点：上下文各截到 32 个码元', opts, () => {
  const text = `${'x'.repeat(40)}Q${'y'.repeat(40)}`
  const a = anchorFromRange(text, 40, 41, 1)
  assert.equal(a.prefix, 'x'.repeat(32))
  assert.equal(a.suffix, 'y'.repeat(32))
})

test('锚点：空区间或越界抛 RangeError', opts, () => {
  for (const [start, end] of [[2, 2], [-1, 1], [0, 6], [3, 1]]        ) {
    assert.throws(() => anchorFromRange('hello', start, end, 1), RangeError, `${start}..${end}`)
  }
})

// ---------------------------------------------------------------------------
// relocateAnchor
// ---------------------------------------------------------------------------

const D1 = 'alpha beta gamma\nbeta delta\n'
/** D1 第二行的 beta（下标 17）。 */
const SECOND_BETA = ()             => anchorFromRange(D1, 17, 21, 1)

test('重定位：文档没变 → exact', opts, () => {
  const r = relocateAnchor(D1, 1, SECOND_BETA())
  assert.equal(r.status, 'exact')
  assert.equal(r.start, 17)
  assert.equal(r.end, 21)
  assert.deepEqual(r.anchor, SECOND_BETA())
})

test('重定位：上方插入一行 → moved，行号、下标、版本、前文都更新', opts, () => {
  const text = `intro\n${D1}`
  const r = relocateAnchor(text, 2, SECOND_BETA())
  assert.equal(r.status, 'moved')
  assert.equal(r.start, 23)
  assert.equal(r.end, 27)
  assert.deepEqual(r.anchor, anchorFromRange(text, 23, 27, 2))
  assert.equal(r.anchor.startLine, 3)
})

test('重定位：原文没了 → stale，锚点原样保留', opts, () => {
  const r = relocateAnchor('alpha gamma\ndelta\n', 2, SECOND_BETA())
  assert.deepEqual(r, { status: 'stale', anchor: SECOND_BETA(), start: null, end: null })
})

test('重定位：多个候选时按上下文挑', opts, () => {
  const firstBeta = anchorFromRange(D1, 6, 10, 1)
  const text = `beta alpha beta gamma\nbeta delta\n`
  const r = relocateAnchor(text, 2, firstBeta)
  // 候选 0、11、22；11 的前文「alpha 」和后文「 gamma\nbeta delta\n」都对上。
  assert.equal(r.start, 11)
  assert.equal(r.status, 'moved')
})

const BARE = (startLine       )             => ({ quote: 'Q', prefix: '', suffix: '', startLine, endLine: startLine, revision: 1 })

test('重定位：上下文同分时取离原行号最近的', opts, () => {
  const r = relocateAnchor('a\nQ\nb\nQ\n', 1, BARE(4))
  assert.equal(r.start, 6)
  assert.equal(r.anchor.startLine, 4)
})

test('重定位：离原行号一样近时取靠前的', opts, () => {
  const r = relocateAnchor('a\nQ\nb\nQ\n', 1, BARE(3))
  assert.equal(r.start, 2)
})

test('重定位：候选可以重叠', opts, () => {
  const anchor             = { quote: 'aa', prefix: 'a', suffix: '', startLine: 1, endLine: 1, revision: 1 }
  const r = relocateAnchor('aaa', 1, anchor)
  // 候选 0（前文分 0）与 1（前文分 1）。
  assert.equal(r.start, 1)
})

// ---------------------------------------------------------------------------
// applySuggestion
// ---------------------------------------------------------------------------

test('应用建议：替换锚点原文', opts, () => {
  const r = applySuggestion(D1, 1, { anchor: anchorFromRange(D1, 11, 16, 1), replacement: 'GAMMA' })
  assert.deepEqual(r, { ok: true, text: 'alpha beta GAMMA\nbeta delta\n', start: 11, end: 16 })
})

test('应用建议：删除时 end = start', opts, () => {
  const r = applySuggestion(D1, 1, { anchor: anchorFromRange(D1, 11, 17, 1), replacement: '' })
  assert.deepEqual(r, { ok: true, text: 'alpha beta beta delta\n', start: 11, end: 11 })
})

test('应用建议：文档改过也按重定位后的位置改', opts, () => {
  const text = `intro\n${D1}`
  const r = applySuggestion(text, 2, { anchor: SECOND_BETA(), replacement: 'BETA' })
  assert.deepEqual(r, { ok: true, text: 'intro\nalpha beta gamma\nBETA delta\n', start: 23, end: 27 })
})

test('应用建议：原文找不到 → stale', opts, () => {
  assert.deepEqual(applySuggestion('nothing', 2, { anchor: SECOND_BETA(), replacement: 'x' }), { ok: false, reason: 'stale' })
})

// ---------------------------------------------------------------------------
// suggestionSegments
// ---------------------------------------------------------------------------

const T = 'one two three four'

function suggestion(id       , anchor           , replacement       , createdAt       , status                       = 'open')             {
  return {
    suggestionId: id,
    documentId: 'W1',
    threadId: null,
    anchor,
    replacement,
    author: 'topic',
    rationale: '',
    status,
    createdAt,
    resolvedAt: null,
  }
}
const t = (n       )         => `2026-12-05T06:0${n}:00.000Z`

test('建议叠加：替换、删除、重叠冲突、失效、已处理的忽略', opts, () => {
  const layout = suggestionSegments(T, 1, [
    suggestion('s3', anchorFromRange(T, 4, 13, 1), 'x', t(3)),
    suggestion('s2', anchorFromRange(T, 8, 13, 1), '', t(2)),
    suggestion('s4', { quote: 'zzz', prefix: '', suffix: '', startLine: 1, endLine: 1, revision: 1 }, 'y', t(4)),
    suggestion('s1', anchorFromRange(T, 4, 7, 1), '2', t(1)),
    suggestion('s5', anchorFromRange(T, 14, 18, 1), 'FOUR', t(5), 'accepted'),
  ])
  assert.deepEqual(layout.segments, [
    { kind: 'text', text: 'one ' },
    { kind: 'delete', text: 'two', suggestionId: 's1' },
    { kind: 'insert', text: '2', suggestionId: 's1' },
    { kind: 'text', text: ' ' },
    { kind: 'delete', text: 'three', suggestionId: 's2' },
    { kind: 'text', text: ' four' },
  ])
  // s3 与 s1 同起点但更晚，和 s1 重叠。
  assert.deepEqual(layout.conflicts, ['s3'])
  assert.deepEqual(layout.stale, ['s4'])
})

test('建议叠加：首尾相接不算重叠', opts, () => {
  const layout = suggestionSegments('ab', 1, [
    suggestion('b', anchorFromRange('ab', 1, 2, 1), 'B', t(2)),
    suggestion('a', anchorFromRange('ab', 0, 1, 1), 'A', t(1)),
  ])
  assert.deepEqual(layout.segments, [
    { kind: 'delete', text: 'a', suggestionId: 'a' },
    { kind: 'insert', text: 'A', suggestionId: 'a' },
    { kind: 'delete', text: 'b', suggestionId: 'b' },
    { kind: 'insert', text: 'B', suggestionId: 'b' },
  ])
  assert.deepEqual(layout.conflicts, [])
})

test('建议叠加：没有建议时只有原文；空文档为空', opts, () => {
  assert.deepEqual(suggestionSegments(T, 1, []), { segments: [{ kind: 'text', text: T }], conflicts: [], stale: [] })
  assert.deepEqual(suggestionSegments('', 1, []), { segments: [], conflicts: [], stale: [] })
})
