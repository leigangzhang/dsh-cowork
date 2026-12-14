/**
 * 画布场景（P6）：解析、规范化输出、按元素应用修改、按元素三方合并。规则正文见 src/domains/document/canvas-scene.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { applyElementChanges, canvasElementLabel, checkElementChanges, mergeCanvasScenes, parseCanvasScene, serializeCanvasScene } = await import('../../../src/domains/document/index.ts')

const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('canvas-scene')

const rect = (id, version, x = 0) => ({ id, version, type: 'rectangle', x, y: 0 })
const text = (id, version, body) => ({ id, version, type: 'text', text: body })
const scene = (...elements) => ({ elements, appState: {}, files: {} })
const ids = (s) => s.elements.map((e) => e.id)

test('parseCanvasScene：合法场景；软删除的元素丢掉；顶层其他字段丢掉', opts, () => {
  const raw = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'https://excalidraw.com',
    elements: [rect('a', 1), { ...rect('b', 3), isDeleted: true }, text('t', 2, '你好')],
    appState: { viewBackgroundColor: '#fff' },
  })
  assert.deepEqual(parseCanvasScene(raw), {
    elements: [rect('a', 1), text('t', 2, '你好')],
    appState: { viewBackgroundColor: '#fff' },
    files: {},
  })
})

test('parseCanvasScene：不合法返回 null', opts, () => {
  const base = { type: 'excalidraw', elements: [rect('a', 1)] }
  const bad = [
    'not json',
    '[]',
    JSON.stringify({ ...base, type: 'other' }),
    JSON.stringify({ type: 'excalidraw' }),
    JSON.stringify({ ...base, elements: [rect('a', 1), rect('a', 2)] }),
    JSON.stringify({ ...base, elements: [{ id: '', version: 1 }] }),
    JSON.stringify({ ...base, elements: [{ id: 'x', version: 0 }] }),
    JSON.stringify({ ...base, elements: [{ id: 'x', version: 1.5 }] }),
    JSON.stringify({ ...base, elements: [{ id: 'x' }] }),
    JSON.stringify({ ...base, elements: [[1]] }),
    JSON.stringify({ ...base, appState: [] }),
    JSON.stringify({ ...base, files: 'x' }),
  ]
  for (const input of bad) assert.equal(parseCanvasScene(String(input)), null, String(input))
})

test('serializeCanvasScene：固定外壳、两空格缩进、末尾换行；可以再解析回来', opts, () => {
  const s = { elements: [rect('a', 1)], appState: { zoom: 1 }, files: {} }
  const out = serializeCanvasScene(s)
  assert.equal(
    out,
    `${JSON.stringify({ type: 'excalidraw', version: 2, source: 'dsh-cowork', elements: [rect('a', 1)], appState: { zoom: 1 }, files: {} }, null, 2)}\n`,
 )
  assert.deepEqual(parseCanvasScene(out), s)
})

test('canvasElementLabel：文字元素取 text，否则空串', opts, () => {
  assert.equal(canvasElementLabel(text('t', 1, '标题')), '标题')
  assert.equal(canvasElementLabel(rect('a', 1)), '')
  assert.equal(canvasElementLabel({ id: 'n', version: 1, text: 3 }), '')
})

const BASE = scene(rect('a', 2), rect('b', 5), text('t', 1, '旧'))

const CHECK_CASES                                                                                               = [
  { name: '修改：version 对得上', changes: [{ elementId: 'a', baseVersion: 2, element: rect('a', 2, 9) }], expect: { ok: true } },
  { name: '新增', changes: [{ elementId: 'n', baseVersion: null, element: rect('n', 1) }], expect: { ok: true } },
  { name: '删除', changes: [{ elementId: 'b', baseVersion: 5, element: null }], expect: { ok: true } },
  {
    name: '同一元素两次',
    changes: [
      { elementId: 'a', baseVersion: 2, element: rect('a', 2, 1) },
      { elementId: 'a', baseVersion: 2, element: null },
    ],
    expect: { ok: false, error: 'duplicate_element', elementId: 'a' },
  },
  {
    name: 'element.id 与 elementId 不一致',
    changes: [{ elementId: 'a', baseVersion: 2, element: rect('b', 2) }],
    expect: { ok: false, error: 'invalid_element', elementId: 'a' },
  },
  {
    name: '新增却没有元素',
    changes: [{ elementId: 'n', baseVersion: null, element: null }],
    expect: { ok: false, error: 'invalid_element', elementId: 'n' },
  },
  {
    name: '修改时 version 已变',
    changes: [{ elementId: 'b', baseVersion: 4, element: rect('b', 4, 1) }],
    expect: { ok: false, error: 'stale_element', elementId: 'b' },
  },
  {
    name: '修改的元素已不存在',
    changes: [{ elementId: 'z', baseVersion: 1, element: rect('z', 1) }],
    expect: { ok: false, error: 'stale_element', elementId: 'z' },
  },
  {
    name: '新增的 id 已存在',
    changes: [{ elementId: 'a', baseVersion: null, element: rect('a', 1) }],
    expect: { ok: false, error: 'stale_element', elementId: 'a' },
  },
  {
    name: '按顺序报第一条',
    changes: [
      { elementId: 'a', baseVersion: 2, element: rect('a', 2, 1) },
      { elementId: 'b', baseVersion: 1, element: null },
      { elementId: 'a', baseVersion: 2, element: null },
    ],
    expect: { ok: false, error: 'stale_element', elementId: 'b' },
  },
]

for (const c of CHECK_CASES) {
  test(`checkElementChanges：${c.name}`, opts, () => {
    assert.deepEqual(checkElementChanges(BASE, c.changes), c.expect)
  })
}

test('applyElementChanges：原位修改 version + 1、删除、追加新增 version 1；不改输入', opts, () => {
  const before = JSON.stringify(BASE)
  const r = applyElementChanges(BASE, [
    { elementId: 'n', baseVersion: null, element: { ...rect('n', 7), id: 'n' } },
    { elementId: 'b', baseVersion: 5, element: null },
    { elementId: 'a', baseVersion: 2, element: rect('a', 99, 40) },
  ])
  assert.deepEqual(r, { ok: true, scene: scene(rect('a', 3, 40), text('t', 1, '旧'), rect('n', 1)) })
  assert.equal(JSON.stringify(BASE), before)
})

test('applyElementChanges：检查不过原样返回', opts, () => {
  assert.deepEqual(applyElementChanges(BASE, [{ elementId: 'a', baseVersion: 1, element: rect('a', 1) }]), {
    ok: false,
    error: 'stale_element',
    elementId: 'a',
  })
})

test('mergeCanvasScenes：各改各的元素都保留，没有冲突', opts, () => {
  const base = scene(rect('a', 1), rect('b', 1), rect('c', 1))
  const ours = scene(rect('a', 2, 10), rect('b', 1), rect('c', 1), rect('o', 1))
  const theirs = scene(rect('a', 1), rect('b', 2, 20), rect('t', 1))
  const m = mergeCanvasScenes(base, ours, theirs)
  assert.deepEqual(m.conflicts, [])
  // theirs 删了 c（ours 没动）→ 没有；theirs 新增 t、ours 新增 o 都保留；顺序先 theirs 再 ours。
  assert.deepEqual(m.scene.elements, [rect('a', 2, 10), rect('b', 2, 20), rect('t', 1), rect('o', 1)])
})

test('mergeCanvasScenes：两边改成一样不算冲突', opts, () => {
  const base = scene(rect('a', 1))
  const same = scene(rect('a', 2, 5))
  const m = mergeCanvasScenes(base, same, scene(rect('a', 2, 5)))
  assert.deepEqual(m, { scene: same, conflicts: [] })
})

test('mergeCanvasScenes：两边都改了同一元素 → 冲突，取 ours，version = max + 1', opts, () => {
  const base = scene(rect('a', 1), rect('b', 1))
  const ours = scene(rect('a', 2, 10), rect('b', 3, 1))
  const theirs = scene(rect('a', 4, 20), rect('b', 2, 2))
  const m = mergeCanvasScenes(base, ours, theirs)
  assert.deepEqual(m.conflicts, ['a', 'b'])
  assert.deepEqual(m.scene.elements, [rect('a', 5, 10), rect('b', 4, 1)])
})

test('mergeCanvasScenes：一边删一边改 → 冲突，取 ours', opts, () => {
  const base = scene(rect('a', 1), rect('b', 1))
  const ours = scene(rect('b', 2, 9)) // 删了 a，改了 b
  const theirs = scene(rect('a', 2, 7)) // 改了 a，删了 b
  const m = mergeCanvasScenes(base, ours, theirs)
  assert.deepEqual(m.conflicts, ['a', 'b'])
  assert.deepEqual(m.scene.elements, [rect('b', 2, 9)])
})

test('mergeCanvasScenes：两边都删不算冲突；appState 取 ours，files 合并 ours 优先', opts, () => {
  const base              = { elements: [rect('a', 1)], appState: { zoom: 1 }, files: { f1: 'base' } }
  const ours              = { elements: [], appState: { zoom: 2 }, files: { f1: 'ours', f2: 'o' } }
  const theirs              = { elements: [], appState: { zoom: 3 }, files: { f1: 'theirs', f3: 't' } }
  assert.deepEqual(mergeCanvasScenes(base, ours, theirs), {
    scene: { elements: [], appState: { zoom: 2 }, files: { f1: 'ours', f3: 't', f2: 'o' } },
    conflicts: [],
  })
})

test('mergeCanvasScenes：ours 没改的元素跟随 theirs（含 theirs 的顺序）', opts, () => {
  const base = scene(rect('a', 1), rect('b', 1))
  const ours = scene(rect('a', 1), rect('b', 1))
  const theirs = scene(rect('b', 3), rect('a', 1))
  assert.deepEqual(ids(mergeCanvasScenes(base, ours, theirs).scene), ['b', 'a'])
})
