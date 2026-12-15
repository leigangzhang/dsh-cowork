/** 批注层纯函数（src/client/document/annotation-map.ts）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  alignRendered,
  blockRange,
  layoutCards,
  lineStarts,
  renderedToSource,
  sourceToRendered,
} = await import('../../../src/client/document/annotation-map.ts')

test('行起点与块区间', () => {
  const text = '# 标题\n\n段落一\n段落二\n'
  assert.deepEqual(lineStarts(text), [0, 5, 6, 10, 14])
  assert.deepEqual(blockRange(text, 1, 1), { start: 0, end: 4 })
  assert.deepEqual(blockRange(text, 3, 4), { start: 6, end: 13 })
  assert.equal(text.slice(6, 13), '段落一\n段落二')
  // 最后一行没有换行。
  assert.deepEqual(blockRange('a\nb', 2, 2), { start: 2, end: 3 })
})

test('对齐：去掉行内记号后的渲染文字映射回源码', () => {
  const source = '把 **Feature** 分组，`npm` 与 [链接](https://x.y)。'
  const rendered = '把 Feature 分组，npm 与 链接。'
  const map = alignRendered(rendered, source)
  const at = (needle) => rendered.indexOf(needle)
  assert.equal(source[map[at('F')] ?? -1], 'F')
  assert.equal(source.slice(map[at('n')] ?? -1, (map[at('n')] ?? 0) + 3), 'npm')
  assert.equal(source[map[at('链')] ?? -1], '链')
  assert.equal(map[rendered.length - 1], source.length - 1)
})

test('对齐：软换行渲染成空格也对得上', () => {
  const map = alignRendered('甲 乙', '甲\n乙')
  assert.deepEqual(map, [0, 1, 2])
})

test('对齐：对不上的字符记 -1 且不前进', () => {
  assert.deepEqual(alignRendered('a©b', 'a&copy;b'), [0, -1, 7])
})

test('渲染区间与源码区间互转', () => {
  const source = '- **加粗**的项'
  const rendered = '加粗的项'
  const map = alignRendered(rendered, source)
  assert.deepEqual(renderedToSource(map, 0, 2), { start: 4, end: 6 })
  assert.equal(source.slice(4, 6), '加粗')
  assert.deepEqual(sourceToRendered(map, 4, 6), { from: 0, to: 2 })
  // 源码区间跨过记号：只取落在里面的渲染字符。
  assert.deepEqual(sourceToRendered(map, 2, 8), { from: 0, to: 2 })
  assert.equal(sourceToRendered(map, 0, 2), null)
  assert.equal(renderedToSource(alignRendered('x', 'y'), 0, 1), null)
})

test('卡片排布：没有当前卡时按锚点往下放', () => {
  const tops = layoutCards(
    [
      { id: 'b', desired: 40, height: 50 },
      { id: 'a', desired: 0, height: 60 },
      { id: 'c', desired: 300, height: 20 },
    ],
    null,
    8,
  )
  assert.deepEqual(Object.fromEntries(tops), { a: 0, b: 68, c: 300 })
})

test('卡片排布：当前卡对齐锚点，上面的往上收，下面的往下推', () => {
  const tops = layoutCards(
    [
      { id: 'a', desired: 100, height: 40 },
      { id: 'b', desired: 120, height: 100 },
      { id: 'c', desired: 150, height: 30 },
    ],
    'b',
    8,
  )
  assert.deepEqual(Object.fromEntries(tops), { a: 72, b: 120, c: 228 })
})

test('卡片排布：往上收越过 0 时整体下移', () => {
  const tops = layoutCards(
    [
      { id: 'a', desired: 0, height: 40 },
      { id: 'b', desired: 10, height: 40 },
    ],
    'b',
    8,
  )
  assert.deepEqual(Object.fromEntries(tops), { a: 0, b: 48 })
})
