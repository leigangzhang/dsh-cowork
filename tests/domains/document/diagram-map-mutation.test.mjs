/**
 * diagram-map 变异补充：标签去引号边界、形状/连线/子图解析失败整条跳过、
 * 引号与括号里的分号、节点与连线 id 冲突、元素行号排序、时序图参与者标签、
 * 不存在的元素不生成定义范围。
 * 规则见 src/domains/document/diagram-map.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { diagramSourceMap, elementDefinitionRange } = await import('../../../src/domains/document/index.ts')

const flow = (body) => `flowchart TD\n${body}`

test('标签：一对空引号（长度 2）也去掉，得到空标签', () => {
  assert.equal(diagramSourceMap(flow('A[""]')).elements[0]?.label, '')
})

test('标签：只有一侧有引号时原样保留', () => {
  assert.equal(diagramSourceMap(flow('A["oops]')).elements[0]?.label, '"oops')
})

test('节点形状没有收尾时整条语句跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A[unclosed')).elements, [])
})

test('没有形状的节点后面不能跟 ::: 类名（整条跳过）', () => {
  assert.deepEqual(diagramSourceMap(flow('A:::foo')).elements, [])
})

test('节点组以 & 结尾没有右操作数时整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A &')).elements, [])
})

test('不是箭头也不是带文字连线的分隔符整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A - B')).elements, [])
})

test('--x 结尾的箭头不支持，整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A --x B')).elements, [])
})

test('--o 结尾的箭头不支持，整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A --o B')).elements, [])
})

test('--x 箭头后面紧跟节点（没有空格）也整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A --xB')).elements, [])
})

test('--o 箭头后面紧跟节点（没有空格）也整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A --oB')).elements, [])
})

test('--> 后面紧跟 x 开头的节点是合法连线（只有 --x / --o 不支持）', () => {
  assert.deepEqual(
    diagramSourceMap(flow('A -->xB')).elements.map((element) => element.elementId),
    ['A', 'xB', 'L_A_xB'],
 )
})

test('| 开的连线文字没有收尾时整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A -->|label B')).elements, [])
})

test('箭头后没有右节点时整条跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('A -->')).elements, [])
})

test('连线文字里的反斜杠转义引号不让分号切断语句', () => {
  const map = diagramSourceMap(flow('A -->|"q\\";;z"| B'))
  assert.deepEqual(map.elements.map((element) => [element.elementId, element.label]), [
    ['A', 'A'],
    ['B', 'B'],
    ['L_A_B', '"q\\";;z"'],
  ])
})

test('转义引号后仍按引号外的分号切分', () => {
  assert.deepEqual(
    diagramSourceMap(flow('A -->|"q\\""| B; C')).elements.map((element) => element.elementId),
    ['A', 'B', 'L_A_B', 'C'],
 )
})

test('引号的开关不影响同一行的后续语句切分（"x"）', () => {
  assert.deepEqual(
    diagramSourceMap(flow('A -->|"x"| B; C')).elements.map((element) => element.elementId),
    ['A', 'B', 'L_A_B', 'C'],
 )
})

test('引号里的分号不切语句（"x;y"）', () => {
  assert.deepEqual(
    diagramSourceMap(flow('A -->|"x;y"| B; C')).elements.map((element) => element.elementId),
    ['A', 'B', 'L_A_B', 'C'],
 )
})

test('方括号里的分号不切语句', () => {
  const map = diagramSourceMap(flow('A[x;y]'))
  assert.deepEqual(map.elements.map((element) => [element.elementId, element.label]), [['A', 'x;y']])
})

test('圆括号里的分号不切语句', () => {
  const map = diagramSourceMap(flow('A(x;y); B'))
  assert.deepEqual(map.elements.map((element) => [element.elementId, element.label]), [
    ['A', 'x;y'],
    ['B', 'B'],
  ])
})

test('花括号里的分号不切语句', () => {
  const map = diagramSourceMap(flow('A{x;y}; B'))
  assert.deepEqual(map.elements.map((element) => [element.elementId, element.label]), [
    ['A', 'x;y'],
    ['B', 'B'],
  ])
})

test('深度 0 的右括号不让深度变成负数', () => {
  assert.deepEqual(diagramSourceMap(flow('A); B')).elements.map((element) => element.elementId), ['B'])
})

test('引号里不配对的方括号不增加深度', () => {
  assert.deepEqual(
    diagramSourceMap(flow('A -->|"x[y;z"| B; C')).elements.map((element) => element.elementId),
    ['A', 'B', 'L_A_B', 'C'],
 )
})

test('subgraph 没有 id 时只压栈配对，不产生元素', () => {
  assert.deepEqual(diagramSourceMap(flow('subgraph\nend')).elements, [])
})

test('subgraph 后面不是 id / id[标签] 形式时跳过但压栈配对', () => {
  assert.deepEqual(diagramSourceMap(flow('subgraph My Title [x]\nend')).elements, [])
})

test('subgraph 标签没有收尾时跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('subgraph X[unclosed')).elements, [])
})

test('subgraph 标签后有其他字符时跳过', () => {
  assert.deepEqual(diagramSourceMap(flow('subgraph X[label] trailing\nend')).elements, [])
})

test('元素行号按升序输出（多次出现的行也要排序）', () => {
  const map = diagramSourceMap(flow('A\nB\nA'))
  assert.deepEqual(map.elements[0]?.lines, [2, 4])
})

test('节点 id 与连线 id 撞名时，后来的节点引用只更新已经存在的元素类型允许的部分', () => {
  const map = diagramSourceMap(flow('A --> B\nL_A_B[Node]'))
  assert.deepEqual(map.elements.find((element) => element.elementId === 'L_A_B')?.lines, [2])
})

test('subgraph id 与连线 id 撞名时仍保持连线类型', () => {
  const map = diagramSourceMap(flow('A --> B\nsubgraph L_A_B\nend'))
  const element = map.elements.find((item) => item.elementId === 'L_A_B')
  assert.equal(element?.kind, 'edge')
  assert.equal(element?.label, '')
})

test('先当节点出现过、再作为 subgraph 时转为 cluster，标签缺省用 id', () => {
  const element = diagramSourceMap(flow('A\nsubgraph A\nend')).elements[0]
  assert.deepEqual(element && [element.kind, element.label], ['cluster', 'A'])
})

test('单独的 skip 关键字不当作节点', () => {
  assert.deepEqual(diagramSourceMap(flow('class')).elements, [])
})

test('只有 graph 头（没有分号）时不把头部当语句解析', () => {
  const map = diagramSourceMap('graph')
  assert.equal(map.type, 'flowchart')
  assert.deepEqual(map.elements, [])
})

test('时序图：participant 没有别名时 label 用 id', () => {
  const map = diagramSourceMap('sequenceDiagram\nparticipant A\nA->>B: hi')
  assert.equal(map.elements[0]?.label, 'A')
})

test('时序图：后面只声明不带别名时不改已有标签', () => {
  const map = diagramSourceMap('sequenceDiagram\nparticipant A as Alice\nparticipant A')
  assert.equal(map.elements[0]?.label, 'Alice')
})

test('elementDefinitionRange：元素不存在时返回 null', () => {
  const source = flow('A[One]')
  const map = diagramSourceMap(source)
  assert.equal(elementDefinitionRange(source, map, 'NOPE'), null)
})

test('elementDefinitionRange：defineLine 超出原文时返回 null', () => {
  const map = {
    type: 'flowchart'        ,
    elements: [{ elementId: 'X', kind: 'node'        , label: 'X', defineLine: 99, lines: [99] }],
  }
  assert.equal(elementDefinitionRange('a\nb', map, 'X'), null)
})
