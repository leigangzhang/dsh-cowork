/**
 * 块内编辑器工具条元数据：三组格式、八个格式按钮与标题级别标签。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { FORMAT_GROUPS, HEADING_LABELS, headingLabel } = await import('../../../src/client/document/block-editor-options.ts')

test('工具条分组：三组、十三个 Markdown 格式且顺序固定', () => {
  assert.equal(FORMAT_GROUPS.length, 3)
  assert.deepEqual(
    FORMAT_GROUPS.map((group) => group.map((item) => item.format)),
    [
      ['bold', 'italic', 'strike', 'code', 'link'],
      ['bullet', 'ordered', 'task', 'quote'],
      ['image', 'codeblock', 'table', 'divider'],
    ],
  )
  const items = FORMAT_GROUPS.flat()
  assert.equal(items.length, 13)
  for (const item of items) {
    assert.equal(typeof item.label, 'string')
    assert.ok(item.label.length > 0)
    assert.ok(item.text !== undefined || item.iconPath !== undefined, `${item.format} 需要文字或图标`)
  }
  assert.ok(items.some((item) => item.className === 'cwl-be-tb-bold'))
})

test('标题级别标签：0–3 有中文名，越级退回编号', () => {
  assert.deepEqual([...HEADING_LABELS], ['正文', '标题 1', '标题 2', '标题 3'])
  assert.equal(headingLabel(0), '正文')
  assert.equal(headingLabel(3), '标题 3')
  assert.equal(headingLabel(4), '标题 4')
  assert.equal(headingLabel(-1), '标题 -1')
})
