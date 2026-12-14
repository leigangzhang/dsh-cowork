/**
 * Markdown 编辑增强的纯文本工具（P8，模块 markdown-tools）。规则正文见 src/domains/document/markdown-tools.ts 文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { imageMarkdown, markdownOutline, markdownTable, toggleTaskItem } = await import('../../../src/domains/document/index.ts')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('markdown-tools')

const DOC = [
  '# 导出功能', // 1
  '', // 2
  '## 背景 ##', // 3
  '```md', // 4
  '# 不是标题', // 5
  '````', // 6  收尾（至少 3 个 `）
  '   ### 缩进三格', // 7
  '    #### 缩进四格不算', // 8
  '#没有空格不算', // 9
  '## 背景', // 10
  '##', // 11 空标题跳过
  '## Q&A: 怎么办？', // 12
  '~~~', // 13
  '## 围栏里', // 14
  '```', // 15 不同字符，不收尾
  '~~~~', // 16 收尾
  '###### 第六级 #', // 17
  '####### 七个不算', // 18
  '## !!!\r', // 19
].join('\n')

test('markdownOutline：块外 ATX 标题；去结尾 #；同名 slug 加序号；空 slug 用 section', opts, () => {
  assert.deepEqual(markdownOutline(DOC), [
    { level: 1, text: '导出功能', line: 1, slug: '导出功能' },
    { level: 2, text: '背景', line: 3, slug: '背景' },
    { level: 3, text: '缩进三格', line: 7, slug: '缩进三格' },
    { level: 2, text: '背景', line: 10, slug: '背景-1' },
    { level: 2, text: 'Q&A: 怎么办？', line: 12, slug: 'qa-怎么办' },
    { level: 6, text: '第六级', line: 17, slug: '第六级' },
    { level: 2, text: '!!!', line: 19, slug: 'section' },
  ])
  assert.deepEqual(markdownOutline('```\n# a'), [])
  assert.deepEqual(markdownOutline(''), [])
})

test('toggleTaskItem：只切块外任务项的方括号；其他行与 \\r 原样', opts, () => {
  const text = ['- [ ] 写契约', '  * [x] 拆工单\r', '1. [X] 审查', '```', '- [ ] 代码里', '```', '- 普通项', '-[ ] 少空格'].join('\n')
  assert.equal(toggleTaskItem(text, 1), text.replace('- [ ] 写契约', '- [x] 写契约'))
  assert.equal(toggleTaskItem(text, 2), text.replace('  * [x] 拆工单', '  * [ ] 拆工单'))
  assert.equal(toggleTaskItem(text, 3), text.replace('1. [X] 审查', '1. [ ] 审查'))
  assert.equal(toggleTaskItem(text, 5), null)
  assert.equal(toggleTaskItem(text, 7), null)
  assert.equal(toggleTaskItem(text, 8), null)
  assert.equal(toggleTaskItem(text, 0), null)
  assert.equal(toggleTaskItem(text, 99), null)
})

test('markdownTable：补齐列、转义竖线与反斜杠、换行变 <br>、对齐', opts, () => {
  assert.equal(
    markdownTable([['任务', '状态', '耗时'], ['T1 | 导出', '完成\n已合并'], ['C:\\tmp', ' 进行中 ', '45 分']], ['left', 'center', 'right']),
    [
      '| 任务 | 状态 | 耗时 |',
      '| :-- | :-: | --: |',
      '| T1 \\| 导出 | 完成<br>已合并 |  |',
      '| C:\\\\tmp | 进行中 | 45 分 |',
    ].join('\n'),
 )
  assert.equal(markdownTable([['a', 'b']]), '| a | b |\n| --- | --- |')
  assert.equal(markdownTable([]), '|  |\n| --- |')
})

test('imageMarkdown：转义 alt；地址含空格或括号时用尖括号', opts, () => {
  assert.equal(imageMarkdown(' 流程图 ', 'exports/flow-r2.svg'), '![流程图](exports/flow-r2.svg)')
  assert.equal(imageMarkdown('a [b]\nc\\d', 'x.png'), '![a \\[b\\] c\\\\d](x.png)')
  assert.equal(imageMarkdown('图', 'out/my chart (1).png'), '![图](<out/my chart (1).png>)')
  assert.equal(imageMarkdown('图', 'a<b>(c).png'), '![图](<a%3Cb%3E(c).png>)')
})
