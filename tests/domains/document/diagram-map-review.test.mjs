/**
 * diagram-map 等价复核（T-0074）：未闭合的多字符定界符不能让游标绕回语句开头。
 * 规则见 src/domains/document/diagram-map.ts 文件头：解析不完的语句整条跳过。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { diagramSourceMap } = await import('../../../src/domains/document/index.ts')

test('diagramSourceMap：链尾节点的多字符定界符未闭合时跳过整条语句', () => {
  const map = diagramSourceMap('flowchart TD\nA --> B((')
  assert.deepEqual(map.elements, [])
})
