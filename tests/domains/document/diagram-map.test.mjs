/**
 * 图表源码映射（P6）。规则正文见 src/domains/document/diagram-map.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { diagramSourceMap, elementDefinitionRange, elementsAtLine, resolveDiagramElement } = await import('../../../src/domains/document/index.ts')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('diagram-map')

const el = (
  elementId,
  kind,
  label,
  defineLine,
  lines,
) => ({ elementId, kind, label, defineLine, lines })

test('头：flowchart / graph / sequenceDiagram；其他为 unsupported', opts, () => {
  assert.equal(diagramSourceMap('flowchart TD\n  A --> B\n').type, 'flowchart')
  assert.equal(diagramSourceMap('graph LR\nA-->B').type, 'flowchart')
  assert.equal(diagramSourceMap('\n%% 注释\n  flowchart\nA').type, 'flowchart')
  assert.equal(diagramSourceMap('sequenceDiagram\n  A->>B: hi').type, 'sequence')
  assert.deepEqual(diagramSourceMap('classDiagram\n  class A'), { type: 'unsupported', elements: [] })
  assert.deepEqual(diagramSourceMap('flowcharts\nA-->B'), { type: 'unsupported', elements: [] })
  assert.deepEqual(diagramSourceMap(''), { type: 'unsupported', elements: [] })
})

test('flowchart：节点、标签、边，按第一次遇到排序', opts, () => {
  const src = [
    'flowchart TD', //               1
    '  A[开始] --> B{判断}', //       2
    '  B -->|是| C[结束]', //         3
    '  B --> A', //                   4
  ].join('\n')
  assert.deepEqual(diagramSourceMap(src), {
    type: 'flowchart',
    elements: [
      el('A', 'node', '开始', 2, [2, 4]),
      el('B', 'node', '判断', 2, [2, 3, 4]),
      el('L_A_B', 'edge', '', 2, [2]),
      el('C', 'node', '结束', 3, [3]),
      el('L_B_C', 'edge', '是', 3, [3]),
      el('L_B_A', 'edge', '', 4, [4]),
    ],
  })
})

test('flowchart：先裸引用后带形状，defineLine 取带形状的那行', opts, () => {
  const src = 'graph LR\nA --> B\nB(("圆 形"))\n'
  const map = diagramSourceMap(src)
  assert.deepEqual(map.elements, [
    el('A', 'node', 'A', 2, [2]),
    el('B', 'node', '圆 形', 3, [2, 3]),
    el('L_A_B', 'edge', '', 2, [2]),
  ])
})

test('flowchart：各种形状定界符与 ::: 类名', opts, () => {
  const src = [
    'flowchart LR',
    'a1([体育场])',
    'a2[[子程序]]',
    'a3[(数据库)]',
    'a4{{六边形}}',
    'a5[/平行/]',
    'a6>旗子]',
    'a7(((双圈)))',
    'a8[" 引号 "]:::hot',
  ].join('\n')
  assert.deepEqual(
    diagramSourceMap(src).elements.map((e) => [e.elementId, e.label]),
    [
      ['a1', '体育场'],
      ['a2', '子程序'],
      ['a3', '数据库'],
      ['a4', '六边形'],
      ['a5', '平行'],
      ['a6', '旗子'],
      ['a7', '双圈'],
      ['a8', '引号'],
    ],
 )
})

test('flowchart：连线种类、带文字的连线、& 节点组、链', opts, () => {
  const src = [
    'flowchart LR',
    'A -.-> B', //                  2
    'B == 通过 ==> C', //           3
    'A & B --- D --> E', //         4
    'C <--> E', //                  5
    'A -- 说明 --> E', //           6
  ].join('\n')
  const map = diagramSourceMap(src)
  assert.deepEqual(map.elements, [
    el('A', 'node', 'A', 2, [2, 4, 6]),
    el('B', 'node', 'B', 2, [2, 3, 4]),
    el('L_A_B', 'edge', '', 2, [2]),
    el('C', 'node', 'C', 3, [3, 5]),
    el('L_B_C', 'edge', '通过', 3, [3]),
    el('D', 'node', 'D', 4, [4]),
    el('L_A_D', 'edge', '', 4, [4]),
    el('L_B_D', 'edge', '', 4, [4]),
    el('E', 'node', 'E', 4, [4, 5, 6]),
    el('L_D_E', 'edge', '', 4, [4]),
    el('L_C_E', 'edge', '', 5, [5]),
    el('L_A_E', 'edge', '说明', 6, [6]),
  ])
})

test('flowchart：同一对节点多条边合成一个元素，label 取第一条带文字的', opts, () => {
  const src = 'flowchart LR\nA --> B\nA -->|二| B\nA -->|三| B\n'
  const edge = diagramSourceMap(src).elements.find((e) => e.elementId === 'L_A_B')
  assert.deepEqual(edge, el('L_A_B', 'edge', '二', 2, [2, 3, 4]))
})

test('flowchart：分号切语句；头行分号后也算', opts, () => {
  const map = diagramSourceMap('graph TD;A-->B;B[乙];\nC["含;分号"]')
  assert.deepEqual(map.elements, [
    el('A', 'node', 'A', 1, [1]),
    el('B', 'node', '乙', 1, [1]),
    el('L_A_B', 'edge', '', 1, [1]),
    el('C', 'node', '含;分号', 2, [2]),
  ])
})

test('flowchart：subgraph 成为 cluster，lines 含 subgraph 行、end 行和当节点用的行', opts, () => {
  const src = [
    'flowchart TD', //           1
    '  subgraph S1 [第一组]', // 2
    '    X --> Y', //            3
    '  end', //                  4
    '  S1 --> Z', //             5
    '  subgraph S2', //          6
    '    W', //                  7
    '  end', //                  8
  ].join('\n')
  assert.deepEqual(diagramSourceMap(src).elements, [
    el('S1', 'cluster', '第一组', 2, [2, 4, 5]),
    el('X', 'node', 'X', 3, [3]),
    el('Y', 'node', 'Y', 3, [3]),
    el('L_X_Y', 'edge', '', 3, [3]),
    el('Z', 'node', 'Z', 5, [5]),
    el('L_S1_Z', 'edge', '', 5, [5]),
    el('S2', 'cluster', 'S2', 6, [6, 8]),
    el('W', 'node', 'W', 7, [7]),
  ])
})

test('flowchart：带空格标题的 subgraph 跳过但仍与 end 配对', opts, () => {
  const src = ['flowchart TD', 'subgraph 一个 标题', 'subgraph G[内层]', 'A', 'end', 'end'].join('\n')
  assert.deepEqual(diagramSourceMap(src).elements, [
    el('G', 'cluster', '内层', 3, [3, 5]),
    el('A', 'node', 'A', 4, [4]),
  ])
})

test('flowchart：注释、样式语句、解析不完的语句都跳过', opts, () => {
  const src = [
    'flowchart LR',
    '%% A --> Q',
    'classDef hot fill:#f00',
    'class A hot',
    'style A stroke:#333',
    'linkStyle 0 stroke:#f00',
    'click A callback',
    'A --x B',
    'C --> D',
  ].join('\n')
  assert.deepEqual(diagramSourceMap(src).elements, [
    el('C', 'node', 'C', 9, [9]),
    el('D', 'node', 'D', 9, [9]),
    el('L_C_D', 'edge', '', 9, [9]),
  ])
})

test('flowchart：中文 id 与下划线 id；行尾 \\r 去掉', opts, () => {
  const map = diagramSourceMap('flowchart LR\r\n开始 --> a_b\r\n')
  assert.deepEqual(map.elements, [
    el('开始', 'node', '开始', 2, [2]),
    el('a_b', 'node', 'a_b', 2, [2]),
    el('L_开始_a_b', 'edge', '', 2, [2]),
  ])
})

test('sequence：显式与隐式参与者、别名、消息把两端的行都记上', opts, () => {
  const src = [
    'sequenceDiagram', //                1
    '  participant A as 用户', //        2
    '  actor B', //                      3
    '  Note over A: 说明', //            4
    '  A->>+B: 请求', //                 5
    '  loop 每次', //                    6
    '    B-->>C: 转发', //               7
    '  end', //                          8
    '  participant C as 服务', //        9
    '  C--)A: 回调', //                  10
  ].join('\n')
  assert.deepEqual(diagramSourceMap(src), {
    type: 'sequence',
    elements: [
      el('A', 'participant', '用户', 2, [2, 5, 10]),
      el('B', 'participant', 'B', 3, [3, 5, 7]),
      el('C', 'participant', '服务', 7, [7, 9, 10]),
    ],
  })
})

test('elementsAtLine：按元素顺序列出覆盖该行的 id', opts, () => {
  const map = diagramSourceMap('flowchart TD\nA[甲] --> B\nB --> C\n')
  assert.deepEqual(elementsAtLine(map, 2), ['A', 'B', 'L_A_B'])
  assert.deepEqual(elementsAtLine(map, 3), ['B', 'C', 'L_B_C'])
  assert.deepEqual(elementsAtLine(map, 1), [])
  assert.deepEqual(elementsAtLine(map, 9), [])
})

test('resolveDiagramElement：节点 id 精确匹配；Pele 连线 id 去掉末尾序号', opts, () => {
  const map = diagramSourceMap('flowchart LR\na_b --> c\nA --> B\nA --> B\n')
  assert.equal(resolveDiagramElement(map, 'A')?.kind, 'node')
  assert.deepEqual(resolveDiagramElement(map, 'L_A_B_2'), el('L_A_B', 'edge', '', 3, [3, 4]))
  assert.deepEqual(resolveDiagramElement(map, 'L_A_B_0')?.lines, [3, 4])
  assert.equal(resolveDiagramElement(map, 'L_a_b_c_0')?.elementId, 'L_a_b_c')
  assert.equal(resolveDiagramElement(map, 'L_A_B')?.elementId, 'L_A_B')
  assert.equal(resolveDiagramElement(map, 'L_B_A_0'), null)
  assert.equal(resolveDiagramElement(map, 'i0'), null)
  assert.equal(resolveDiagramElement(map, 'Q'), null)
})

test('elementDefinitionRange：defineLine 那行去首尾空白后的范围', opts, () => {
  const src = 'flowchart TD\n  A --> B\r\n    B[乙]  \n'
  const map = diagramSourceMap(src)
  const a = elementDefinitionRange(src, map, 'A')
  assert.deepEqual(a, { start: src.indexOf('A -->'), end: src.indexOf('A -->') + 'A --> B'.length })
  const b = elementDefinitionRange(src, map, 'B')
  assert.equal(b === null ? null : src.slice(b.start, b.end), 'B[乙]')
  assert.equal(elementDefinitionRange(src, map, 'Z'), null)
})
