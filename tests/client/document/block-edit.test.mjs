/**
 * 块内编辑纯函数（T-0031）：取块源码、替换块、工具条格式。
 * 与 `src/client/document/block-edit.ts` 的文件头规则配套；行号 1 起、闭区间，选区是 UTF-16 偏移。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { applyFormat, blockSource, formatStateAt, replaceBlock, setHeading } = await import('../../../src/client/document/block-edit.ts')

const DOC = 'alpha\nbeta\ngamma\n'

test('块源码：按 1 起闭区间取行，末尾换行不算一行', () => {
  assert.equal(blockSource(DOC, 2, 2), 'beta')
  assert.equal(blockSource(DOC, 1, 2), 'alpha\nbeta')
  assert.equal(blockSource(DOC, 3, 3), 'gamma')
  assert.equal(blockSource('alpha\nbeta', 2, 2), 'beta')
  assert.throws(() => blockSource(DOC, 4, 4), RangeError)
  assert.throws(() => blockSource(DOC, 0, 1), RangeError)
  assert.throws(() => blockSource(DOC, 2, 1), RangeError)
  assert.throws(() => blockSource('', 1, 1), RangeError)
})

test('替换块：中间、整篇、无末尾换行、多行与空源码', () => {
  assert.equal(replaceBlock(DOC, 2, 2, 'B'), 'alpha\nB\ngamma\n')
  assert.equal(replaceBlock(DOC, 1, 3, 'x'), 'x\n')
  assert.equal(replaceBlock('alpha\nbeta', 2, 2, 'B'), 'alpha\nB')
  assert.equal(replaceBlock(DOC, 2, 2, 'B\nC'), 'alpha\nB\nC\ngamma\n')
  assert.equal(replaceBlock(DOC, 2, 2, ''), 'alpha\n\ngamma\n')
  assert.throws(() => replaceBlock(DOC, 1, 4, 'x'), RangeError)
  assert.throws(() => replaceBlock(DOC, 2, 1, 'x'), RangeError)
})

test('行内格式：加粗、斜体、行内代码的加与去', () => {
  assert.deepEqual(applyFormat('hello', { from: 0, to: 5 }, 'bold'), {
    source: '**hello**',
    selection: { from: 2, to: 7 },
  })
  assert.deepEqual(applyFormat('**hello**', { from: 2, to: 7 }, 'bold'), {
    source: 'hello',
    selection: { from: 0, to: 5 },
  })
  assert.deepEqual(applyFormat('one two', { from: 4, to: 7 }, 'italic'), {
    source: 'one *two*',
    selection: { from: 5, to: 8 },
  })
  assert.deepEqual(applyFormat('one *two*', { from: 5, to: 8 }, 'italic'), {
    source: 'one two',
    selection: { from: 4, to: 7 },
  })
  assert.deepEqual(applyFormat('const x = 1', { from: 6, to: 7 }, 'code'), {
    source: 'const `x` = 1',
    selection: { from: 7, to: 8 },
  })
  assert.deepEqual(applyFormat('const `x` = 1', { from: 7, to: 8 }, 'code'), {
    source: 'const x = 1',
    selection: { from: 6, to: 7 },
  })
})

test('行内格式：空选区插入一对标记，光标在中间', () => {
  assert.deepEqual(applyFormat('ab', { from: 1, to: 1 }, 'bold'), {
    source: 'a****b',
    selection: { from: 3, to: 3 },
  })
  assert.deepEqual(applyFormat('ab', { from: 1, to: 1 }, 'italic'), {
    source: 'a**b',
    selection: { from: 2, to: 2 },
  })
  assert.deepEqual(applyFormat('ab', { from: 0, to: 0 }, 'code'), {
    source: '``ab',
    selection: { from: 1, to: 1 },
  })
})

test('链接：插入 [选区](url) 并选中 url；空选区也成立', () => {
  assert.deepEqual(applyFormat('abc', { from: 0, to: 3 }, 'link'), {
    source: '[abc](url)',
    selection: { from: 6, to: 9 },
  })
  assert.deepEqual(applyFormat('abc', { from: 1, to: 1 }, 'link'), {
    source: 'a[](url)bc',
    selection: { from: 4, to: 7 },
  })
})

test('行级格式：标题、无序列表、有序列表、引用的加与去', () => {
  assert.equal(applyFormat('alpha\nbeta', { from: 0, to: 0 }, 'heading').source, '## alpha\nbeta')
  assert.equal(applyFormat('## alpha\nbeta', { from: 0, to: 0 }, 'heading').source, 'alpha\nbeta')
  assert.equal(applyFormat('# alpha', { from: 0, to: 7 }, 'heading').source, 'alpha')

  assert.equal(applyFormat('alpha\nbeta', { from: 0, to: 0 }, 'bullet').source, '- alpha\nbeta')
  assert.equal(applyFormat('- alpha\n- beta', { from: 0, to: 14 }, 'bullet').source, 'alpha\nbeta')
  assert.equal(applyFormat('  alpha', { from: 0, to: 7 }, 'bullet').source, '  - alpha')

  assert.equal(applyFormat('alpha\nbeta', { from: 0, to: 10 }, 'ordered').source, '1. alpha\n2. beta')
  assert.equal(applyFormat('1. alpha\n2. beta', { from: 0, to: 16 }, 'ordered').source, 'alpha\nbeta')

  assert.equal(applyFormat('alpha', { from: 0, to: 5 }, 'quote').source, '> alpha')
  assert.equal(applyFormat('> alpha', { from: 0, to: 7 }, 'quote').source, 'alpha')
})

test('行级格式：选区覆盖整行（含部分行），空行不加标记', () => {
  // 选区从第一行中间到第二行中间，仍作用于两整行。
  assert.equal(applyFormat('alpha\nbeta', { from: 2, to: 7 }, 'quote').source, '> alpha\n> beta')
  // 空行保持空行。
  assert.equal(applyFormat('a\n\nb', { from: 0, to: 4 }, 'bullet').source, '- a\n\n- b')
})

test('行级格式：切换成另一种格式时清掉旧标记', () => {
  assert.equal(applyFormat('## title', { from: 0, to: 8 }, 'bullet').source, '- title')
  assert.equal(applyFormat('- item', { from: 0, to: 6 }, 'heading').source, '## item')
  assert.equal(applyFormat('> quoted', { from: 0, to: 8 }, 'ordered').source, '1. quoted')
})

test('格式：选区越界抛 RangeError；源码里不出现 CR', () => {
  assert.throws(() => applyFormat('abc', { from: -1, to: 1 }, 'bold'), RangeError)
  assert.throws(() => applyFormat('abc', { from: 2, to: 1 }, 'bold'), RangeError)
  assert.throws(() => applyFormat('abc', { from: 0, to: 4 }, 'bold'), RangeError)
  for (const format of ['bold', 'italic', 'code', 'link', 'heading', 'bullet', 'ordered', 'quote']) {
    const result = applyFormat('alpha\nbeta', { from: 0, to: 10 }, format)
    assert.equal(result.source.includes('\r'), false, format)
  }
})

test('斜体不拆加粗的星号；删除线包裹与去掉', () => {
  assert.equal(applyFormat('**粗**', { from: 2, to: 3 }, 'italic').source, '***粗***')
  assert.equal(applyFormat('***粗***', { from: 3, to: 4 }, 'italic').source, '**粗**')
  assert.equal(applyFormat('a', { from: 0, to: 1 }, 'strike').source, '~~a~~')
  assert.equal(applyFormat('~~a~~', { from: 2, to: 3 }, 'strike').source, 'a')
})

test('任务清单与无序列表互不误判', () => {
  assert.equal(applyFormat('甲', { from: 0, to: 0 }, 'task').source, '- [ ] 甲')
  assert.equal(applyFormat('- [x] 甲', { from: 6, to: 6 }, 'task').source, '甲')
  assert.equal(applyFormat('- [ ] 甲', { from: 6, to: 6 }, 'bullet').source, '- 甲')
})

test('段落样式：设级别、改回正文', () => {
  assert.equal(setHeading('### 甲', { from: 4, to: 4 }, 1).source, '# 甲')
  assert.equal(setHeading('# 甲', { from: 2, to: 2 }, 0).source, '甲')
  assert.equal(setHeading('- 甲', { from: 2, to: 2 }, 2).source, '## 甲')
})

test('插入代码块、表格、分隔线在当前行之后', () => {
  assert.equal(applyFormat('甲', { from: 1, to: 1 }, 'divider').source, '甲\n\n---')
  assert.equal(applyFormat('', { from: 0, to: 0 }, 'codeblock').source, '```\n\n```')
  assert.match(applyFormat('甲', { from: 0, to: 0 }, 'table').source, /^甲\n\n\| 列 1 \| 列 2 \|\n\| --- \| --- \|/)
})

test('当前格式：标题级别、列表、行内', () => {
  assert.equal(formatStateAt('## 甲', { from: 3, to: 3 }).heading, 2)
  assert.deepEqual([...formatStateAt('- **粗** 字', { from: 4, to: 5 }).active].sort(), ['bold', 'bullet'])
  assert.deepEqual([...formatStateAt('- [ ] 甲', { from: 6, to: 6 }).active], ['task'])
})

test('行内格式：选区自带标记时去掉内侧一对', () => {
  assert.deepEqual(applyFormat('**hello**', { from: 0, to: 9 }, 'bold'), {
    source: 'hello',
    selection: { from: 0, to: 5 },
  })
  assert.deepEqual(applyFormat('***粗***', { from: 0, to: 7 }, 'italic'), {
    source: '**粗**',
    selection: { from: 0, to: 5 },
  })
})

test('插入图片选区模板并选中 url', () => {
  assert.deepEqual(applyFormat('abc', { from: 1, to: 2 }, 'image'), {
    source: 'a![b](url)c',
    selection: { from: 6, to: 9 },
  })
})

test('插入代码块：非空选区包进新围栏，空选区插入空围栏', () => {
  assert.deepEqual(applyFormat('abc', { from: 0, to: 3 }, 'codeblock'), {
    source: '```\nabc\n```',
    selection: { from: 4, to: 7 },
  })
})

test('插入块前的空行：已有换行与空行时不重复补', () => {
  assert.equal(applyFormat('a\n', { from: 1, to: 1 }, 'divider').source, 'a\n\n---\n')
  assert.equal(applyFormat('a\n\n', { from: 2, to: 2 }, 'divider').source, 'a\n\n---\n')
  assert.equal(applyFormat('a\n\n', { from: 3, to: 3 }, 'divider').source, 'a\n\n---')
})
