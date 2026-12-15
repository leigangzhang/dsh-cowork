/**
 * 工作项编辑态的块/文本工具：顶层块、目录标题、mermaid 节点链、作者标签与块容器取值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  authorBadge,
  authorLabel,
  beginBlockEdit,
  blockClassName,
  blockDataDisabled,
  blockForOffset,
  blockRanges,
  blockTabIndex,
  CARD_GAP,
  extractHeadings,
  hasEditingBlock,
  isEditingBlock,
  parseMermaidChain,
  topLevelBlocks,
  WIDE_MIN_PX,
} = await import('../../../src/client/document/editable-blocks.ts')

const DOC = [
  '# Title',
  '',
  'Intro *em*',
  '',
  '```js',
  'const a = 1',
  '',
  'const b = 2',
  '```',
  '',
  '## Sub',
  '',
  '- item',
  '',
  '### Third',
  '',
  '#### Too deep',
  '',
].join('\n')

test('顶层块：代码块里的空行不切块，行范围 1 起闭区间', () => {
  const blocks = topLevelBlocks(DOC)
  assert.deepEqual(blocks.map((block) => [block.lineStart, block.lineEnd]), [
    [1, 1],
    [3, 3],
    [5, 9],
    [11, 11],
    [13, 14],
    [15, 15],
    [17, 17],
  ])
  assert.deepEqual(topLevelBlocks(''), [])
})

test('目录标题：只提取 1–3 级 ATX 标题', () => {
  const blocks = topLevelBlocks(DOC)
  const headings = extractHeadings(DOC, blocks)
  assert.deepEqual(headings, [
    { lineStart: 1, level: 1, title: 'Title' },
    { lineStart: 11, level: 2, title: 'Sub' },
    { lineStart: 15, level: 3, title: 'Third' },
  ])
  assert.deepEqual(extractHeadings(DOC, []), [])
})

test('mermaid 节点链：非 mermaid 为 null，空体为空数组，节点按箭头拆分', () => {
  assert.equal(parseMermaidChain('plain text'), null)
  assert.deepEqual(parseMermaidChain('```mermaid\n\n```'), [])
  assert.deepEqual(parseMermaidChain('```mermaid\nflowchart LR\nA[开始] --> B[结束]\n```'), ['开始', '结束'])
  assert.deepEqual(parseMermaidChain('```mermaid\ngraph TD\nA --> B\n```'), ['A', 'B'])
  assert.deepEqual(parseMermaidChain('```mermaid\nA --> B --> C\n```'), ['A', 'B', 'C'])
})

test('块偏移范围与命中：按文档顺序取第一个命中的块', () => {
  const blocks = topLevelBlocks(DOC)
  const ranges = blockRanges(DOC, blocks)
  assert.equal(ranges.length, blocks.length)
  for (const range of ranges) {
    assert.ok(range.start <= range.end)
    assert.equal(blockForOffset(ranges, range.start), range.block)
  }
  assert.equal(blockForOffset(ranges, -1), null)
  assert.equal(blockForOffset(ranges, DOC.length + 1), null)
  assert.equal(blockForOffset([], 0), null)
})

test('作者标签与徽标：用户、主控、主题（有名字/无名字）', () => {
  assert.equal(authorLabel('user', null), '你')
  assert.equal(authorLabel('master', null), '主控')
  assert.equal(authorLabel('topic', '主题甲'), '主题甲')
  assert.equal(authorLabel('topic', null), '主题')
  assert.equal(authorBadge('user'), '你')
  assert.equal(authorBadge('master'), '主')
  assert.equal(authorBadge('topic'), '题')
})

test('块容器取值：mermaid 类名、可聚焦性、data-disabled 与编辑块判定', () => {
  assert.equal(blockClassName(true), 'cwl-edit-block cwl-edit-block-mermaid')
  assert.equal(blockClassName(false), 'cwl-edit-block')
  assert.equal(blockTabIndex(true), 0)
  assert.equal(blockTabIndex(false), -1)
  assert.equal(blockDataDisabled(false, true), undefined)
  assert.equal(blockDataDisabled(true, true), 'true')
  assert.equal(blockDataDisabled(false, false), 'true')
  const block = { lineStart: 1, lineEnd: 1 }
  assert.equal(isEditingBlock(null, block), false)
  assert.equal(isEditingBlock({ lineStart: 1, lineEnd: 1 }, block), true)
  assert.equal(isEditingBlock({ lineStart: 1, lineEnd: 2 }, block), false)
  assert.equal(isEditingBlock({ lineStart: 2, lineEnd: 1 }, block), false)
})

test('块编辑会话：进入编辑时捕获版本、文本与块源，视图重读后锚点按原行范围判定', () => {
  const blocks = topLevelBlocks(DOC)
  const session = beginBlockEdit(blocks[1], DOC, 7)
  assert.deepEqual(session.block, { lineStart: 3, lineEnd: 3 })
  assert.equal(session.baseRevision, 7)
  assert.equal(session.text, DOC)
  assert.equal(session.source, 'Intro *em*')

  // 前面插入一个多行块后，原第 3 行不再有同范围的块；会话快照不变。
  const shifted = DOC.replace('Intro *em*', '```\ncode\n```\n\nIntro *em*')
  assert.equal(hasEditingBlock(topLevelBlocks(shifted), session), false)
  assert.equal(hasEditingBlock(blocks, session), true)
  assert.equal(hasEditingBlock(blocks, null), false)
  assert.deepEqual(session.block, { lineStart: 3, lineEnd: 3 })
  assert.equal(session.baseRevision, 7)
  assert.equal(session.source, 'Intro *em*')
})

test('常量：宽屏阈值与卡片间距', () => {
  assert.equal(WIDE_MIN_PX, 1080)
  assert.equal(CARD_GAP, 24)
})
