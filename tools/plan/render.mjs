import { boardColumn } from './board.mjs'
import { snapshotToPlanDraft } from './snapshot.mjs'

// snapshot.mjs installs the TypeScript resolver before the domain imports its .js siblings.
const { dagLayout } = await import('../../src/domains/plan/plan-observe.ts')

const NODE_WIDTH = 248
const LABEL_WIDTH = 236
const PADDING = 16
const LINE_HEIGHT = 22
// Reserve two lines for the longest runtime label and one for snapshot completion.
const DETAIL_LINES = 3
const TRACK = 8
const SEGMENTS = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '\r': '&#13;' }
const KEY_ESCAPES = { '\\': '\\\\', '\r': '\\r', '\n': '\\n', '\r\n': '\\r\\n', '\t': '\\t' }
const STATUS_LABELS = new Map([['in_review', '评审中'], ['merge_ready', '待合并']])
const DATABASE_LABELS = new Map([
  ['present', '运行数据库已读取'],
  ['missing', '没有运行数据库'],
  ['unreadable', '运行数据库不可读'],
])

function escape(value) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u.test(value)) {
    throw new Error('图表文字包含控制字符或无效 Unicode')
  }
  // HTML normalizes literal CR before parsing attributes and text.
  return value.replace(/[&<>"'\r]/g, (character) => ENTITIES[character])
}

function advanceOf(segment) {
  if (/^[MW@]$/.test(segment)) return 16
  return /^[\x20-\x7e]$/.test(segment) ? 11 : 20
}

function wrap(text, width, escapes) {
  const lines = []
  let line = { text: '', width: 0 }
  for (const { segment } of SEGMENTS.segment(text)) {
    // Measure the entire visible escape before deciding where to break the line.
    const escaped = escapes?.[segment]
    const newline = !escaped && /[\r\n]/.test(segment)
    const advance = escaped ? escaped.length * advanceOf('\\') : advanceOf(segment)
    if (newline || line.width + advance > width) {
      lines.push(line)
      line = { text: '', width: 0 }
    }
    if (newline) continue
    line.text += escaped ?? segment
    line.width += advance
  }
  lines.push(line)
  return lines
}

function runtimeLabel(runtime, taskId) {
  const entry = runtime.tasks.get(taskId)
  if (entry === undefined) return '未记录'
  const column = boardColumn(entry.status)
  return (STATUS_LABELS.get(entry.status) ?? entry.status) + ' · ' + column
}

function columnOf(node, outgoing) {
  if (node.layer !== 0 || outgoing.length === 0) return node.layer
  // The product aligns a root with its siblings only when its earliest successor is on layer 2.
  const earliest = outgoing.reduce((min, link) => Math.min(min, link.target.node.layer), Infinity)
  return earliest === 2 ? 1 : 0
}

function makeRows(snapshot, layout, runtime) {
  const rows = new Map(layout.nodes.map((node) => [node.taskId, { node, incoming: [], outgoing: [] }]))
  for (const edge of layout.edges) {
    const source = rows.get(edge.from)
    const target = rows.get(edge.to)
    const link = { edge, source, target, out: source.outgoing.length, in: target.incoming.length }
    source.outgoing.push(link)
    target.incoming.push(link)
  }
  for (const task of snapshot.tasks) {
    const row = rows.get(task.key)
    row.column = columnOf(row.node, row.outgoing)
    row.featureTitle = task.title
    row.label = wrap(task.title, LABEL_WIDTH - 2 * PADDING)
    row.title = wrap(task.key, NODE_WIDTH - 2 * PADDING, KEY_ESCAPES)
    const state = runtimeLabel(runtime, task.key)
    const finish = task.finish === null ? '快照未完成' : '快照已完成'
    row.details = wrap(state + '\n' + finish, NODE_WIDTH - 2 * PADDING)
  }
  return rows
}

// Each column boundary has separate tracks for outgoing and incoming segments.
// Horizontal segments use the space below the source so long edges never cross a card.
function positionRows(rows, layers) {
  const exits = Array(layers).fill(0)
  const entries = Array(layers).fill(0)
  let height = PADDING
  for (const row of rows.values()) {
    const textLines = Math.max(row.label.length, row.title.length + DETAIL_LINES)
    const ports = Math.max(row.incoming.length, row.outgoing.length)
    row.height = Math.max(textLines * LINE_HEIGHT, ports * TRACK) + 2 * PADDING
    row.y = height
    height += row.height + row.outgoing.length * TRACK + 2 * PADDING
    for (const link of row.outgoing) link.exit = ++exits[row.column]
    for (const link of row.incoming) link.entry = ++entries[row.column - 1]
  }
  let width = LABEL_WIDTH
  const columns = exits.map((count, index) => {
    const start = width
    width += NODE_WIDTH + 2 * PADDING + (count + entries[index] + 1) * TRACK
    return start
  })
  for (const row of rows.values()) row.x = columns[row.column]
  return { width, height }
}

function drawEdge({ edge, source, target, out, in: index, exit, entry }) {
  const start = source.x + NODE_WIDTH
  const startY = source.y + PADDING + out * TRACK
  const endY = target.y + PADDING + index * TRACK
  const bridge = source.y + source.height + PADDING + out * TRACK
  const d = 'M' + start + ' ' + startY + ' H' + (start + PADDING + exit * TRACK)
    + ' V' + bridge + ' H' + (target.x - PADDING - entry * TRACK) + ' V' + endY + ' H' + target.x
  return '<path data-from="' + escape(edge.from) + '" data-to="' + escape(edge.to)
    + '" data-via="' + edge.via + '" d="' + d + '" marker-end="url(#arrow)">'
    + '<title>' + escape(edge.from) + ' → ' + escape(edge.to) + '</title></path>'
}

function textSpan(line, x, baseline) {
  // Fallback fonts may render a joined grapheme as several glyphs.
  const fit = /[^\x20-\x7e]/.test(line.text)
    ? ' textLength="' + line.width + '" lengthAdjust="spacingAndGlyphs"'
    : ''
  return '<tspan x="' + x + '" y="' + baseline + '"' + fit + '>'
    + escape(line.text) + '</tspan>'
}

function textLines(lines, x, y, style) {
  return '<text class="' + style + '" x="' + x + '" y="' + y + '">'
    + lines.map((line, index) => textSpan(line, x, y + index * LINE_HEIGHT)).join('') + '</text>'
}

function drawRow(row, width) {
  const { node, x, y, height, column, label, title, details } = row
  const baseline = y + PADDING + LINE_HEIGHT - 5
  const feature = escape(node.featureId)
  const task = escape(node.taskId)
  return '<g data-lane="' + feature + '"><title>' + escape(row.featureTitle) + '</title>'
    + '<rect class="lane" y="' + (y - PADDING / 2)
    + '" width="' + width + '" height="' + (height + PADDING) + '"/>'
    + textLines(label, PADDING, baseline, 'label')
    + '<g data-task="' + task + '" data-feature="' + feature + '" data-layer="' + node.layer
    + '" data-order="' + node.order + '" data-column="' + column + '">'
    + '<rect data-box="' + task + '" x="' + x + '" y="' + y + '" width="' + NODE_WIDTH
    + '" height="' + height + '" rx="8"/>'
    + textLines(title, x + PADDING, baseline, 'key')
    + textLines(details, x + PADDING, baseline + title.length * LINE_HEIGHT, 'status')
    + '</g></g>'
}

function graph(snapshot, runtime) {
  const layout = dagLayout(snapshotToPlanDraft(snapshot))
  const rows = makeRows(snapshot, layout, runtime)
  const { width, height } = positionRows(rows, layout.layers)
  const lanes = Array.from(rows.values(), (row) => drawRow(row, width)).join('\n')
  const edges = Array.from(rows.values()).flatMap((row) => row.incoming.map(drawEdge)).join('\n')
  return '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="graph-title graph-desc"'
    + ' width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">'
    + '<title id="graph-title">任务依赖图</title><desc id="graph-desc">每行对应一项任务，箭头从前置任务指向后继任务。</desc>'
    + '<defs><marker id="arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8"'
    + ' markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0 L8 4 L0 8 Z"/></marker></defs>'
    + lanes + edges + '</svg>'
}

const STYLE = [
  ':root{color-scheme:light dark;--page:#fff;--ink:#162b3c;--muted:#526678;--lane:#f3f7fa;--line:#26738a}',
  '@media(prefers-color-scheme:dark){:root{--page:#14222c;--ink:#f2f7f9;--muted:#c1d4dc;--lane:#1d303d;--line:#81c7dd}}',
  'body{margin:1rem;background:var(--page);color:var(--ink);font:1rem/1.5 system-ui,sans-serif;overflow-wrap:anywhere}',
  'h1{font-size:1.4rem;margin:0}p{color:var(--muted);margin:.5rem 0 1rem}',
  '.graph{overflow:auto}svg{display:block;font-size:14px;white-space:pre}text{fill:var(--ink)}',
  '.lane{fill:var(--lane)}[data-box]{fill:var(--page);stroke:var(--line)}',
  '.key{font-weight:650}.status{font-size:13px;fill:var(--muted)}',
  '[data-from]{fill:none;stroke:var(--line);stroke-width:1.5}marker path{fill:var(--line)}',
].join('\n')

/**
 * Render a validated snapshot and the read-only show state. The snapshot owns
 * graph membership and completion, even when runtime records disagree.
 * @returns {string} Standalone HTML with an inline SVG.
 */
export function renderPlanHtml(snapshot, runtime) {
  const label = DATABASE_LABELS.get(runtime.state)
  if (label === undefined) throw new Error('无法显示运行数据库状态')
  const heading = escape(snapshot.key + ' · ' + snapshot.title)
  const empty = snapshot.tasks.length === 0 ? '<p>暂无任务</p>' : ''
  return '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">\n'
    + '<title>' + heading + '</title><style>' + STYLE + '</style></head>\n'
    + '<body><main><h1>' + heading + '</h1><p>' + label + '</p>' + empty
    + '<div class="graph" tabindex="0" role="region" aria-label="任务依赖图">' + graph(snapshot, runtime)
    + '</div></main></body></html>\n'
}
