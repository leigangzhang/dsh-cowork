/**
 * canvas-scene 变异补齐（T-0071）：JSON 值域、场景解析的坏输入、三方合并的结构比较、删除第一个元素。
 * 规则见 src/domains/document/canvas-scene.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { applyElementChanges, mergeCanvasScenes, parseCanvasScene, serializeCanvasScene } = await import('../../../src/domains/document/index.ts')

const scene = (...elements) => ({ elements, appState: {}, files: {} })

test('parseCanvasScene：appState 里的 null 是合法 JSON 值', () => {
  const text = JSON.stringify({
    type: 'excalidraw',
    elements: [{ id: 'r1', version: 1 }],
    appState: { selected: null },
  })
  assert.notEqual(parseCanvasScene(text), null)
})

test('parseCanvasScene：elements 里的 null 不是对象 → null（不抛错）', () => {
  assert.equal(parseCanvasScene('{"type":"excalidraw","elements":[null]}'), null)
})

test('parseCanvasScene：顶层是 null → null（不抛错）', () => {
  assert.equal(parseCanvasScene('null'), null)
})

test('applyElementChanges：删除数组里的第一个元素（index 0）', () => {
  const before = scene({ id: 'a', version: 1 }, { id: 'b', version: 1 })
  const applied = applyElementChanges(before, [{ elementId: 'a', baseVersion: 1, element: null }])
  assert.equal(applied.ok, true)
  assert.deepEqual(applied.ok ? applied.scene.elements.map((element) => element.id) : [], ['b'])
})

test('mergeCanvasScenes：同一字段一边是数组、一边是内容相同的字符串 → 冲突', () => {
  const base = scene({ id: 'e', version: 1, tags: 'ab' })
  const ours = scene({ id: 'e', version: 2, tags: ['a', 'b'] })
  const theirs = scene({ id: 'e', version: 2, tags: 'ab' })
  assert.deepEqual(mergeCanvasScenes(base, ours, theirs).conflicts, ['e'])
})

test('mergeCanvasScenes：同一字段一边是对象、一边是内容相同键的数组 → 冲突', () => {
  const base = scene({ id: 'e', version: 1, tags: ['x', 'y'] })
  const ours = scene({ id: 'e', version: 2, tags: { 0: 'x', 1: 'y' } })
  const theirs = scene({ id: 'e', version: 2, tags: ['x', 'y'] })
  assert.deepEqual(mergeCanvasScenes(base, ours, theirs).conflicts, ['e'])
})

test('mergeCanvasScenes：对象多一个键 → 冲突', () => {
  const base = scene({ id: 'e', version: 1, x: 0 })
  const ours = scene({ id: 'e', version: 2, x: 0 })
  const theirs = scene({ id: 'e', version: 2, x: 0, extra: 1 })
  assert.deepEqual(mergeCanvasScenes(base, ours, theirs).conflicts, ['e'])
})

test('mergeCanvasScenes：两边改成同一结构、键顺序不同 → 不冲突', () => {
  const base = scene({ id: 'e', version: 1, x: 0, y: 0 })
  const ours = scene({ id: 'e', version: 2, x: 1, y: 2 })
  const theirs = scene({ id: 'e', version: 2, y: 2, x: 1 })
  assert.deepEqual(mergeCanvasScenes(base, ours, theirs).conflicts, [])
})

test('serializeCanvasScene 与 parseCanvasScene 往返', () => {
  const original = scene({ id: 'e', version: 2, text: '标题' })
  assert.deepEqual(parseCanvasScene(serializeCanvasScene(original)), original)
})
