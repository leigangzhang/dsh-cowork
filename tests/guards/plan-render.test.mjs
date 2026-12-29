import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { renderPlanHtml } from '../../tools/plan/render.mjs'
import { snapshotChecksum, snapshotToPlanDraft, validateSnapshot } from '../../tools/plan/snapshot.mjs'

const { dagLayout } = await import('../../src/domains/plan/plan-observe.ts')
const fixture = JSON.parse(readFileSync(new URL('../fixtures/plan/PT.lock.json', import.meta.url), 'utf8'))
const missing = { state: 'missing', tasks: new Map() }

function snapshot(rows) {
  const tasks = rows.map(([key, dependsOn = [], title = key]) => ({
    ...fixture.tasks[1], key, dependsOn, title, scope: [], finish: null,
  }))
  const result = { ...fixture, tasks }
  result.checksum = snapshotChecksum(result)
  assert.deepEqual(validateSnapshot(result), { ok: true, issues: [] })
  return result
}

function attributes(html, tag, name) {
  const pattern = new RegExp('<' + tag + ' data-' + name + '="[^"]*"[^>]*>', 'g')
  return Array.from(html.matchAll(pattern), ([element]) =>
    Object.fromEntries(Array.from(element.matchAll(/([\w-]+)="([^"]*)"/g), ([, key, value]) => [key, value])))
}

function nodesOf(html) {
  return attributes(html, 'g', 'task').map((node) => ({
    taskId: node['data-task'], featureId: node['data-feature'],
    layer: Number(node['data-layer']), order: Number(node['data-order']),
  }))
}

function edgesOf(html) {
  return attributes(html, 'path', 'from').map((edge) => ({
    from: edge['data-from'], to: edge['data-to'], via: edge['data-via'],
  }))
}

test('同层按快照顺序，根节点右移只改变显示列，跨层边保留方向', () => {
  const input = snapshot([
    ['T1'], ['T3', ['T1']], ['T2', ['T1']], ['T5'], ['T4', ['T3', 'T2', 'T5', 'T1']], ['T6'],
  ])
  const html = renderPlanHtml(input, missing)
  const draft = snapshotToPlanDraft(input)
  const layout = dagLayout(draft)
  assert.deepEqual(nodesOf(html), layout.nodes)
  assert.deepEqual(edgesOf(html), layout.edges)
  assert.deepEqual(layout.nodes.map(({ layer, order }) => [layer, order]), [
    [0, 0], [1, 0], [1, 1], [0, 1], [2, 0], [0, 2],
  ])
  assert.deepEqual(edgesOf(html).map(({ from, to }) => [from, to]), [
    ['T1', 'T3'], ['T1', 'T2'], ['T3', 'T4'], ['T2', 'T4'], ['T5', 'T4'], ['T1', 'T4'],
  ])
  const lanes = attributes(html, 'g', 'lane')
  assert.deepEqual(lanes.map((lane) => lane['data-lane']), draft.features.map((f) => f.featureId))
  const nodes = attributes(html, 'g', 'task')
  assert.deepEqual(nodes.map((n) => Number(n['data-column'])), [0, 1, 1, 1, 2, 0])
  const boxes = attributes(html, 'rect', 'box')
  assert.deepEqual(boxes.map((b) => b.x), [boxes[0].x, boxes[1].x, boxes[1].x, boxes[1].x, boxes[4].x, boxes[0].x])
  assert.ok(Number(boxes[0].x) < Number(boxes[1].x) && Number(boxes[1].x) < Number(boxes[4].x))
  for (const [i, box] of boxes.entries()) {
    assert.equal(box['data-box'], nodes[i]['data-task'])
    if (i > 0) assert.ok(Number(box.y) > Number(boxes[i - 1].y) + Number(boxes[i - 1].height))
  }
  assertEdgeGeometry(html, boxes)
})

function assertEdgeGeometry(html, boxes) {
  for (const edge of attributes(html, 'path', 'from')) {
    const source = boxes.find((b) => b['data-box'] === edge['data-from'])
    const target = boxes.find((b) => b['data-box'] === edge['data-to'])
    const points = edge.d.match(/\d+/g).map(Number)
    assert.equal(points[0], Number(source.x) + Number(source.width))
    assert.equal(points.at(-1), Number(target.x))
    const [, startY, exit, bridge, entry, endY] = points
    assert.ok(startY > Number(source.y) && startY < Number(source.y) + Number(source.height))
    assert.ok(endY > Number(target.y) && endY < Number(target.y) + Number(target.height))
    assert.ok(exit < entry)
    for (const box of boxes) assertClearRoute(box, exit, entry, bridge)
    assert.equal(edge['marker-end'], 'url(#arrow)')
  }
}

function assertClearRoute(box, exit, entry, bridge) {
  const left = Number(box.x)
  const right = left + Number(box.width)
  const top = Number(box.y)
  const bottom = top + Number(box.height)
  assert.ok(exit < left || exit > right)
  assert.ok(entry < left || entry > right)
  assert.ok(bridge < top || bridge > bottom)
}

test('第 3 层后继不触发右移，重复依赖各有独立连线', () => {
  const input = snapshot([['A'], ['B', ['A', 'A']], ['C', ['B']], ['D'], ['E', ['C', 'D']]])
  const html = renderPlanHtml(input, missing)
  assert.deepEqual(edgesOf(html), dagLayout(snapshotToPlanDraft(input)).edges)
  const paths = attributes(html, 'path', 'from').filter((p) => p['data-from'] === 'A' && p['data-to'] === 'B')
  assert.equal(paths.length, 2)
  const [source, target] = attributes(html, 'rect', 'box')
  const points = paths.map((p) => p.d.match(/\d+/g).map(Number))
  for (const [start, startY, exit, bridge, entry, endY, end] of points) {
    assert.equal(start, Number(source.x) + Number(source.width))
    assert.equal(end, Number(target.x))
    assert.ok(startY > Number(source.y) && startY < Number(source.y) + Number(source.height))
    assert.ok(endY > Number(target.y) && endY < Number(target.y) + Number(target.height))
    assert.ok(start < exit && exit < entry && entry < end)
    assert.ok(bridge > Number(source.y) + Number(source.height) && bridge < Number(target.y))
  }
  for (const index of [1, 2, 3, 4, 5]) assert.notEqual(points[0][index], points[1][index])
  assert.equal(attributes(html, 'g', 'task')[3]['data-column'], '0')
})

test('空图和单任务输出有效尺寸，缺库与缺记录分别显示', () => {
  const empty = renderPlanHtml(snapshot([]), missing)
  assert.match(empty, /暂无任务/)
  assert.match(empty, /viewBox="0 0 [1-9]\d* [1-9]\d*"/)
  assert.deepEqual(nodesOf(empty), [])
  assert.deepEqual(edgesOf(empty), [])
  const single = snapshot([['A']])
  assert.match(renderPlanHtml(single, missing), /没有运行数据库/)
  assert.match(renderPlanHtml(single, { state: 'present', tasks: new Map() }), /未记录/)
  assert.match(renderPlanHtml(single, { state: 'unreadable', tasks: new Map() }), /运行数据库不可读/)
})

test('状态按任务匹配，快照完成标记独立，额外记录和运行细节不出现在页面', () => {
  const runtime = { state: 'present', tasks: new Map([
    ['PT2', { status: 'in_review', head: 'private-head' }], ['OTHER', { status: 'done' }],
  ]) }
  const html = renderPlanHtml(fixture, runtime)
  assert.match(html, /评审中/)
  assert.match(html, /Inflight/)
  assert.match(html, /快照已完成/)
  assert.match(html, /未记录/)
  assert.doesNotMatch(html, /OTHER|private-head|0123456789abcdef/)
  const withoutState = renderPlanHtml(fixture, missing)
  assert.deepEqual(nodesOf(html), nodesOf(withoutState))
  assert.deepEqual(edgesOf(html), edgesOf(withoutState))
  assert.deepEqual(attributes(html, 'rect', 'box'), attributes(withoutState, 'rect', 'box'))
  assert.deepEqual(attributes(html, 'path', 'from'), attributes(withoutState, 'path', 'from'))
  assert.equal(html, renderPlanHtml(fixture, runtime))
})

test('长标题逐字保留，组合字符不拆开，文本与属性中的标记均被转义', () => {
  const title = '排查依赖关系'.repeat(12) + 'e\u0301'.repeat(30)
  const input = snapshot([['A" onload="x', [], title], ['B', ['A" onload="x'], '</text><script>bad</script>&']])
  const html = renderPlanHtml(input, missing)
  assert.match(html, /data-task="A&quot; onload=&quot;x"/)
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;&amp;/)
  assert.doesNotMatch(html, /<script|<img|<foreignObject| onload="|>́/)
  const label = html.match(/<text class="label"[^>]*>(.*?)<\/text>/)[1]
  assert.equal(label.replace(/<\/?tspan[^>]*>/g, ''), title)
  const [long, short] = attributes(html, 'rect', 'box')
  assert.ok(Number(long.height) > Number(short.height))
  assert.throws(() => renderPlanHtml(snapshot([['A', [], '坏\u0000标题']]), missing), /控制字符/)
})

test('任务标识、泳道、依赖端点和完整标题保留 CR、LF 与 CRLF 的区别', () => {
  const keys = ['A\rB', 'A\nB', 'A\r\nB']
  const input = snapshot([...keys.map((key) => [key]), ['C', keys]])
  const html = renderPlanHtml(input, missing)
  const encoded = ['A&#13;B', 'A\nB', 'A&#13;\nB']
  assert.doesNotMatch(html, /\r/)
  assert.deepEqual(nodesOf(html).slice(0, 3).map((node) => node.taskId), encoded)
  assert.deepEqual(attributes(html, 'g', 'lane').slice(0, 3).map((lane) => lane['data-lane']),
    encoded.map((key) => 'feature:' + key))
  assert.deepEqual(edgesOf(html).map((edge) => edge.from), encoded)
  for (const title of encoded) assert.ok(html.includes('<title>' + title + '</title>'))
  const visible = Array.from(html.matchAll(/<text class="key"[^>]*>(.*?)<\/text>/g),
    ([, text]) => text.replace(/<\/?tspan[^>]*>/g, ''))
  assert.deepEqual(visible.slice(0, 3), ['A\\rB', 'A\\nB', 'A\\r\\nB'])
  assert.match(renderPlanHtml(snapshot([['A\\rB']]), missing), />A\\\\rB<\/tspan>/)
})

test('可见任务键在行尾保留完整的转义对', () => {
  const prefix = 'A'.repeat(18)
  for (const [input, escaped] of [['\r', '\\r'], ['\n', '\\n'], ['\t', '\\t'], ['\\', '\\\\']]) {
    const html = renderPlanHtml(snapshot([[prefix + input + 'B']]), missing)
    const key = html.match(/<text class="key"[^>]*>(.*?)<\/text>/)[1]
    const lines = Array.from(key.matchAll(/<tspan[^>]*>(.*?)<\/tspan>/g), ([, text]) => text)
    assert.deepEqual(lines, [prefix, escaped + 'B'])
  }
})

test('连续换行保留空行，后续文字按绝对基线定位', () => {
  const mixed = 'B\t中e\u0301👨‍👩‍👧‍👦'
  const html = renderPlanHtml(snapshot([['A', [], 'A\n\n' + mixed]]), missing)
  const label = html.match(/<text class="label"[^>]*>(.*?)<\/text>/)[1]
  const lines = Array.from(label.matchAll(/<tspan[^>]*>(.*?)<\/tspan>/g), ([, text]) => text)
  assert.deepEqual(lines, ['A', '', mixed])
  const [first, empty, last] = Array.from(label.matchAll(/<tspan[^>]*\by="(\d+)"/g), ([, y]) => Number(y))
  assert.equal(empty - first, 22)
  assert.equal(last - first, 44)
})

test('拒绝孤立代理项和 C1 控制字符，合法代理对仍可显示', () => {
  for (const invalid of ['\ud800', '\udfff', '\u0080', '\u009f']) {
    assert.throws(() => renderPlanHtml(snapshot([['A', [], '标题' + invalid]]), missing), /控制字符或无效 Unicode/)
    assert.throws(() => renderPlanHtml(snapshot([['A' + invalid, [], '标题']]), missing), /控制字符或无效 Unicode/)
  }
  assert.match(renderPlanHtml(snapshot([['A😀']]), missing), /data-task="A😀"/)
})

test('宽拉丁字母和多码点字素的可见标题保持完整并分行', () => {
  const family = '👨‍👩‍👧‍👦'
  const title = 'W'.repeat(45) + family.repeat(15)
  const html = renderPlanHtml(snapshot([['W'.repeat(37), [], title]]), missing)
  const label = html.match(/<text class="label"[^>]*>(.*?)<\/text>/)[1]
  const lines = Array.from(label.matchAll(/<tspan[^>]*>(.*?)<\/tspan>/g), (match) => match[1])
  assert.equal(lines.join(''), title)
  for (const line of lines) {
    assert.ok(line.replaceAll(family, '').length <= 13)
    assert.doesNotMatch(line.replaceAll(family, ''), /\u200d/)
  }
  // A fallback font can draw a joined emoji as several separate glyphs.
  for (const span of label.matchAll(/<tspan[^>]*>[^<]*👨[^<]*<\/tspan>/g)) {
    assert.match(span[0], /lengthAdjust="spacingAndGlyphs"/)
    const width = Number(span[0].match(/textLength="(\d+)"/)[1])
    assert.ok(width > 0 && width <= 236 - 2 * 16)
  }
})
