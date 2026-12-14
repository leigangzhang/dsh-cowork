/**
 * markdown-tools 变异补充：行号上界必须包含最后一行。
 * 规则见 src/domains/document/markdown-tools.ts 文件头第二节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { toggleTaskItem } = await import('../../../src/domains/document/index.ts')

test('toggleTaskItem：最后一行也能切换（行号上界取 lines.length）', () => {
  assert.equal(toggleTaskItem('a\n- [ ] last', 2), 'a\n- [x] last')
})
