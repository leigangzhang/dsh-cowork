/** 图表源码映射覆盖补齐（T-0068）：先当节点出现、后声明为 subgraph 的 id 只留一个 cluster。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { diagramSourceMap, elementsAtLine } = await import('../../../src/domains/document/index.ts')

test('diagramSourceMap：节点先出现再声明为 subgraph → 同一个 id 变成 cluster，行号合并', () => {
  const source = [
    'flowchart TD',
    '  A --> B',
    '  subgraph A [组 A]',
    '    C',
    '  end',
  ].join('\n')
  const map = diagramSourceMap(source)
  assert.equal(map.type, 'flowchart')
  assert.deepEqual(map.elements, [
    { elementId: 'A', kind: 'cluster', label: '组 A', defineLine: 3, lines: [2, 3, 5] },
    { elementId: 'B', kind: 'node', label: 'B', defineLine: 2, lines: [2] },
    { elementId: 'L_A_B', kind: 'edge', label: '', defineLine: 2, lines: [2] },
    { elementId: 'C', kind: 'node', label: 'C', defineLine: 4, lines: [4] },
  ])
  assert.deepEqual(elementsAtLine(map, 3), ['A'])
  assert.deepEqual(elementsAtLine(map, 5), ['A'])
})
