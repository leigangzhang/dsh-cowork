/**
 * 工作项编辑态尺寸测量：锚点纵坐标、卡片高度与两次测量的比较。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  measureCardHeights,
  measureDesiredTops,
  sameHeights,
  sameTops,
} = await import('../../../src/client/document/editable-measure.ts')

const RANGES = [
  { block: { lineStart: 1, lineEnd: 1 }, start: 0, end: 10 },
  { block: { lineStart: 3, lineEnd: 3 }, start: 20, end: 30 },
]

function element(top, marks = {}) {
  return {
    getBoundingClientRect: () => ({ top }),
    querySelector: (selector) => marks[selector] ?? null,
  }
}

test('锚点纵坐标：优先高亮元素，否则块顶部，取整且不小于 0', () => {
  const thread = { id: 'TH1', kind: 'thread', thread: {}, start: 2, end: 4 }
  const suggestion = { id: 'SG1', kind: 'suggestion', suggestion: {}, start: 22, end: 24 }
  const blockEls = new Map([
    [1, element(90, { '.cwl-edit-anno-mark': element(150) })],
    [3, element(210.4, { '.cwl-edit-sugg-del': element(230.6) })],
  ])
  const tops = measureDesiredTops([thread, suggestion], RANGES, blockEls, 100)
  assert.deepEqual([...tops], [['TH1', 50], ['SG1', 131]])
})

test('锚点纵坐标：没有高亮退回块顶部；块缺失或偏移不在任何块则跳过', () => {
  const thread = { id: 'TH1', kind: 'thread', thread: {}, start: 2, end: 4 }
  const missingMark = measureDesiredTops([thread], RANGES, new Map([[1, element(99.6)]]), 100)
  assert.deepEqual([...missingMark], [['TH1', 0]])
  assert.equal(measureDesiredTops([thread], RANGES, new Map(), 100).size, 0)
  const outside = { ...thread, id: 'TH2', start: 15, end: 16 }
  assert.equal(measureDesiredTops([outside], RANGES, new Map([[1, element(10)]]), 0).size, 0)
})

test('卡片高度：按注册表读出 offsetHeight', () => {
  const heights = measureCardHeights([
    ['TH1', { offsetHeight: 120 }],
    ['SG1', { offsetHeight: 80 }],
  ])
  assert.deepEqual([...heights], [['TH1', 120], ['SG1', 80]])
  assert.equal(measureCardHeights([]).size, 0)
})

test('sameTops：数量、缺失、1px 内抖动视为未变', () => {
  const base = new Map([['a', 10], ['b', 20]])
  assert.equal(sameTops(base, new Map([['a', 10.4], ['b', 19.6]])), true)
  assert.equal(sameTops(base, new Map([['a', 11.2], ['b', 20]])), false)
  assert.equal(sameTops(base, new Map([['a', 10]])), false)
  assert.equal(sameTops(base, new Map([['a', 10], ['b', 20], ['c', 30]])), false)
  assert.equal(sameTops(base, new Map([['a', 10], ['c', 20]])), false)
})

test('sameHeights：数量与每个值都要相同', () => {
  const base = new Map([['a', 10], ['b', 20]])
  assert.equal(sameHeights(base, new Map([['a', 10], ['b', 20]])), true)
  assert.equal(sameHeights(base, new Map([['a', 10], ['b', 21]])), false)
  assert.equal(sameHeights(base, new Map([['a', 10]])), false)
  assert.equal(sameHeights(base, new Map([['a', 10], ['b', 20], ['c', 30]])), false)
  assert.equal(sameHeights(base, new Map([['a', 10], ['c', 20]])), false)
})
