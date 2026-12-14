/**
 * 图表与画布导出进工作室、素材库（P8，模块 studio-export）。规则正文见 src/domains/document/studio-export.ts 文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { assetLibrary, createExportCommand, EMPTY_DOCUMENTS, ExportError, exportLocation, studioEntries } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('studio-export')
const T0 = Date.parse('2026-12-11T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const item = (documentId, kind, path, overrides = {}) => ({
  documentId, planId: 'P1', taskId: 'T3', title: `标题 ${documentId}`, path, kind, text: 'x', revision: 1, createdAt: at(0), updatedAt: at(0), ...overrides,
})
const asset = (assetId       , location       , overrides                       = {})              => ({
  assetId, role: 'input', source: 'upload', title: `资料 ${assetId}`, location, sessionId: null, taskId: null, createdAt: at(0), ...overrides,
})

test('exportLocation：文件名去扩展名加版本号；没有扩展名整段；去完为空用 documentId', opts, () => {
  assert.equal(exportLocation(item('W1', 'diagram', 'docs/flow/export.mmd', { revision: 3 }), 'svg'), 'exports/export-r3.svg')
  assert.equal(exportLocation(item('W2', 'canvas', 'board', { revision: 1 }), 'png'), 'exports/board-r1.png')
  assert.equal(exportLocation(item('W3', 'canvas', 'a.b/scene.v2.excalidraw', { revision: 2 }), 'png'), 'exports/scene.v2-r2.png')
  assert.equal(exportLocation(item('W4', 'canvas', 'dir/.excalidraw', { revision: 5 }), 'svg'), 'exports/W4-r5.svg')
})

async function rejects(run                       , code                )                {
  await assert.rejects(run, (e        ) => e instanceof ExportError && e.code === code, code)
}

test('exportDocument：登记一条 export 资料；拒绝条件按顺序；同一版同一格式只导一次', opts, async () => {
  const ports = createMemoryPorts(at(10))
  await ports.events.append([
    { at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('D1', 'diagram', 'docs/flow.mmd') } },
    { at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('C1', 'canvas', 'design/board.excalidraw', { taskId: null, title: '白板' }) } },
    { at: at(0), projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('M1', 'markdown', 'docs/a.md') } },
    { at: at(1), projectId: 'proj', type: 'document.revised', actor: 'topic', payload: { documentId: 'D1', revision: 2, text: 'y', source: 'topic' } },
    { at: at(1), projectId: 'proj', type: 'studio.asset_added', actor: 'user', payload: { asset: asset('U1', 'exports/board-r1.svg') } },
  ])
  let n = 0
  const cmd = createExportCommand({ projectId: 'proj', ports, newAssetId: () => `E${++n}` })
  const head = await ports.events.head()

  await rejects(() => cmd.exportDocument({ documentId: 'nope', format: 'svg' }), 'unknown_item')
  await rejects(() => cmd.exportDocument({ documentId: 'M1', format: 'svg' }), 'not_exportable')
  await rejects(() => cmd.exportDocument({ documentId: 'D1', format: 'png' }), 'unsupported_format')
  await rejects(() => cmd.exportDocument({ documentId: 'C1', format: 'pdf'          }), 'unsupported_format')
  await rejects(() => cmd.exportDocument({ documentId: 'C1', format: 'svg' }), 'duplicate')
  assert.equal(await ports.events.head(), head)

  assert.deepEqual(await cmd.exportDocument({ documentId: 'D1', format: 'svg' }), { assetId: 'E1' })
  assert.deepEqual(await cmd.exportDocument({ documentId: 'C1', format: 'png', role: 'input' }), { assetId: 'E2' })
  await rejects(() => cmd.exportDocument({ documentId: 'D1', format: 'svg' }), 'duplicate')

  const added = (await ports.events.read()).filter((e) => e.seq > head)
  assert.deepEqual(added.map((e) => [e.type, e.actor, e.at, e.payload]), [
    ['studio.asset_added', 'user', at(10), { asset: {
      assetId: 'E1', role: 'output', source: 'export', title: '标题 D1 · r2', location: 'exports/flow-r2.svg',
      sessionId: null, taskId: 'T3', createdAt: at(10), exportOf: { documentId: 'D1', revision: 2, format: 'svg' },
    } }],
    ['studio.asset_added', 'user', at(10), { asset: {
      assetId: 'E2', role: 'input', source: 'export', title: '白板 · r1', location: 'exports/board-r1.png',
      sessionId: null, taskId: null, createdAt: at(10), exportOf: { documentId: 'C1', revision: 1, format: 'png' },
    } }],
  ])
  assert.equal(ports.publisher.published.filter((p) => p.event.type === 'event').length, 2)
})

test('assetLibrary：只挑图片（忽略查询串、扩展名不分大小写），带插入正文用的 Markdown，按时间降序', opts, () => {
  const exported = asset('E1', 'exports/flow-r2.svg', { source: 'export', title: '流程 · r2', createdAt: at(5), exportOf: { documentId: 'D1', revision: 2, format: 'svg' } })
  const items = assetLibrary([
    asset('A1', 'uploads/截图.PNG', { createdAt: at(1) }),
    asset('A2', 'uploads/说明.pdf', { createdAt: at(9) }),
    asset('L1', 'https://example.com/pic.webp?w=200', { source: 'link', title: '参考 [图]', createdAt: at(5) }),
    asset('L2', 'https://example.com/page', { source: 'link', createdAt: at(9) }),
    asset('F1', 'out/my chart.jpeg', { source: 'file', role: 'output', createdAt: at(3) }),
    exported,
  ])
  assert.deepEqual(items, [
    { assetId: 'E1', title: '流程 · r2', location: 'exports/flow-r2.svg', source: 'export', exportOf: { documentId: 'D1', revision: 2, format: 'svg' }, markdown: '![流程 · r2](exports/flow-r2.svg)', createdAt: at(5) },
    { assetId: 'L1', title: '参考 [图]', location: 'https://example.com/pic.webp?w=200', source: 'link', exportOf: null, markdown: '![参考 \\[图\\]](https://example.com/pic.webp?w=200)', createdAt: at(5) },
    { assetId: 'F1', title: '资料 F1', location: 'out/my chart.jpeg', source: 'file', exportOf: null, markdown: '![资料 F1](<out/my chart.jpeg>)', createdAt: at(3) },
    { assetId: 'A1', title: '资料 A1', location: 'uploads/截图.PNG', source: 'upload', exportOf: null, markdown: '![资料 A1](uploads/截图.PNG)', createdAt: at(1) },
  ])
})

test('studioEntries：导出的资料 subtype 为「导出」', () => {
  const entries = studioEntries({
    plans: EMPTY_PROJECTION,
    documents: EMPTY_DOCUMENTS,
    assets: { seq: 1, assets: new Map([['E1', asset('E1', 'exports/flow-r2.svg', { source: 'export', role: 'output' })]]) },
  })
  assert.equal(entries[0]?.subtype, '导出')
})
