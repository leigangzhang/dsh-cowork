/** 批注层 UI 规则：布局模式、目录开关、提交闸门与逐条接受（src/client/document/annotation-ui.ts）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  acceptAllInOrder,
  archiveFloatVisible,
  canSendComment,
  focusedFloatVisible,
  hasOutline,
  layoutKind,
  nextSuggestionStepEntry,
  outlineFlag,
  resolvedToggleLabel,
  tocOpenValue,
  toggleOutlineValue,
} = await import('../../../src/client/document/annotation-ui.ts')

const outlineEntry = (slug, level = 1) => ({ level, text: slug, line: 1, slug })
const openEntry = (suggestionId) => ({
  suggestion: { suggestionId },
  cardId: suggestionId,
  start: 0,
  end: 1,
})

test('布局模式：关闭批注栏 / 标记轨 / 卡片栏', () => {
  assert.equal(layoutKind(false, false), 'off')
  assert.equal(layoutKind(false, true), 'off')
  assert.equal(layoutKind(true, true), 'rail')
  assert.equal(layoutKind(true, false), 'gutter')
})

test('目录开关：未人工切换时按宽度默认，切换取反', () => {
  assert.equal(tocOpenValue(null, 1200), true)
  assert.equal(tocOpenValue(null, 1000), false)
  assert.equal(tocOpenValue(true, 1000), true)
  assert.equal(tocOpenValue(false, 1200), false)
  assert.equal(toggleOutlineValue(null, 1200), false)
  assert.equal(toggleOutlineValue(null, 1000), true)
  assert.equal(toggleOutlineValue(true, 1000), false)
})

test('目录存在判定：至少两个标题', () => {
  assert.equal(hasOutline([]), false)
  assert.equal(hasOutline([outlineEntry('a')]), false)
  assert.equal(hasOutline([outlineEntry('a'), outlineEntry('b')]), true)
  assert.equal(outlineFlag([]), undefined)
  assert.equal(outlineFlag([outlineEntry('a')]), undefined)
  assert.equal(outlineFlag([outlineEntry('a'), outlineEntry('b')]), true)
})

test('评论提交闸门：没在读附件，且有文字或附件', () => {
  assert.equal(canSendComment(true, '有字', 1), false)
  assert.equal(canSendComment(false, '   ', 0), false)
  assert.equal(canSendComment(false, '', 0), false)
  assert.equal(canSendComment(false, '', 1), true)
  assert.equal(canSendComment(false, ' 有字 ', 0), true)
})

test('浮层可见性：只窄栏且有批注栏时浮卡片；归档还要展开且非空', () => {
  assert.equal(archiveFloatVisible(true, true, true, true), true)
  assert.equal(archiveFloatVisible(false, true, true, true), false)
  assert.equal(archiveFloatVisible(true, false, true, true), false)
  assert.equal(archiveFloatVisible(true, true, false, true), false)
  assert.equal(archiveFloatVisible(true, true, true, false), false)
  assert.equal(focusedFloatVisible(true, true), true)
  assert.equal(focusedFloatVisible(false, true), false)
  assert.equal(focusedFloatVisible(true, false), false)
})

test('已解决批注开关文案', () => {
  assert.equal(resolvedToggleLabel(true), '收起')
  assert.equal(resolvedToggleLabel(false), '显示')
})

test('逐条查看：空列表返回 null，否则循环下一条', () => {
  assert.equal(nextSuggestionStepEntry(-1, []), null)
  const entries = [openEntry('A'), openEntry('B')]
  const first = nextSuggestionStepEntry(-1, entries)
  assert.equal(first.index, 0)
  assert.equal(first.entry.suggestion.suggestionId, 'A')
  assert.equal(nextSuggestionStepEntry(0, entries).index, 1)
  assert.equal(nextSuggestionStepEntry(1, entries).index, 0)
  // 稀疏数组：计数存在但该槽没有条目。
  const sparse = []
  sparse[0] = undefined
  assert.equal(nextSuggestionStepEntry(-1, sparse), null)
})

test('全部接受：按顺序逐条接受，失败只计数不抛出', async () => {
  const calls = []
  const failed = await acceptAllInOrder(['A', 'B', 'C'], async (id, accept) => {
    calls.push([id, accept])
    if (id === 'B') throw new Error('conflict')
  })
  assert.equal(failed, 1)
  assert.deepEqual(calls, [['A', true], ['B', true], ['C', true]])
  assert.equal(await acceptAllInOrder([], async () => {}), 0)
})
