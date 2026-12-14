/**
 * studio-export 变异补充：ExportError 缺省消息、exportOf 去重键的三个字段、
 * 素材库扩展名与查询串边界、同一时刻按 assetId 升序。
 * 规则见 src/domains/document/studio-export.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { assetLibrary, createExportCommand, ExportError } = await import('../../../src/domains/document/index.ts')

const AT = '2026-12-11T06:00:00.000Z'

const item = (documentId, path) => ({
  documentId,
  planId: 'P1',
  taskId: 'T3',
  title: `标题 ${documentId}`,
  path,
  kind: 'diagram',
  text: 'x',
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
})

const asset = (assetId       , location       , overrides                       = {})              => ({
  assetId,
  role: 'input',
  source: 'upload',
  title: `资料 ${assetId}`,
  location,
  sessionId: null,
  taskId: null,
  createdAt: AT,
  ...overrides,
})

async function rejects(
  run                       ,
  code                ,
  message       ,
)                {
  await assert.rejects(
    run,
    (error        ) => error instanceof ExportError && error.code === code && message.test(error.message),
    code,
 )
}

async function exportSetup() {
  const ports = createMemoryPorts(AT)
  await ports.events.append([
    { at: AT, projectId: 'proj', type: 'document.created', actor: 'topic', payload: { item: item('D1', 'docs/flow.mmd') } },
  ])
  return { ports, cmd: createExportCommand({ projectId: 'proj', ports, newAssetId: () => 'E1' }) }
}

test('ExportError：不传 message 时用 code', () => {
  const error = new ExportError('duplicate')
  assert.equal(error.message, 'duplicate')
  assert.equal(error.name, 'ExportError')
})

test('exportDocument：exportOf 完全相同才算重复（不同位置的资料也拦）', async () => {
  const { ports, cmd } = await exportSetup()
  await ports.events.append([
    {
      at: AT,
      projectId: 'proj',
      type: 'studio.asset_added',
      actor: 'user',
      payload: { asset: asset('U1', 'uploads/old.svg', { exportOf: { documentId: 'D1', revision: 1, format: 'svg' } }) },
    },
  ])

  await rejects(() => cmd.exportDocument({ documentId: 'D1', format: 'svg' }), 'duplicate', /同一版同一格式/)
})

test('exportDocument：documentId 不同不算重复', async () => {
  const { ports, cmd } = await exportSetup()
  await ports.events.append([
    {
      at: AT,
      projectId: 'proj',
      type: 'studio.asset_added',
      actor: 'user',
      payload: { asset: asset('U1', 'uploads/old.svg', { exportOf: { documentId: 'D2', revision: 1, format: 'svg' } }) },
    },
  ])

  assert.deepEqual(await cmd.exportDocument({ documentId: 'D1', format: 'svg' }), { assetId: 'E1' })
})

test('exportDocument：revision 不同不算重复', async () => {
  const { ports, cmd } = await exportSetup()
  await ports.events.append([
    {
      at: AT,
      projectId: 'proj',
      type: 'studio.asset_added',
      actor: 'user',
      payload: { asset: asset('U1', 'uploads/old.svg', { exportOf: { documentId: 'D1', revision: 2, format: 'svg' } }) },
    },
  ])

  assert.deepEqual(await cmd.exportDocument({ documentId: 'D1', format: 'svg' }), { assetId: 'E1' })
})

test('exportDocument：format 不同不算重复', async () => {
  const { ports, cmd } = await exportSetup()
  await ports.events.append([
    {
      at: AT,
      projectId: 'proj',
      type: 'studio.asset_added',
      actor: 'user',
      payload: { asset: asset('U1', 'uploads/old.png', { exportOf: { documentId: 'D1', revision: 1, format: 'png' } }) },
    },
  ])

  assert.deepEqual(await cmd.exportDocument({ documentId: 'D1', format: 'svg' }), { assetId: 'E1' })
})

test('assetLibrary：查询串从第一个 ? 起去掉（? 在第 0 位也一样）', () => {
  assert.deepEqual(assetLibrary([asset('A1', '?x=.png')]), [])
})

test('assetLibrary：文件名里没有点时按图片扩展名整段不算扩展名', () => {
  assert.deepEqual(assetLibrary([asset('A1', '/png')]), [])
})

test('assetLibrary：最后一段没有点、但上一字符是点（a./png）不算图片', () => {
  assert.deepEqual(assetLibrary([asset('A1', 'a./png')]), [])
})

test('assetLibrary：点在最后一段开头（a/.png）算图片', () => {
  assert.deepEqual(
    assetLibrary([asset('A1', 'a/.png')]).map((entry) => entry.assetId),
    ['A1'],
 )
})

test('assetLibrary：同一时刻的 assetId 升序（输入已升序时保持）', () => {
  assert.deepEqual(
    assetLibrary([
      asset('A1', 'a.png', { createdAt: AT }),
      asset('A2', 'b.png', { createdAt: AT }),
    ]).map((entry) => entry.assetId),
    ['A1', 'A2'],
 )
})

test('assetLibrary：同一时刻的 assetId 升序（输入逆序时重排）', () => {
  assert.deepEqual(
    assetLibrary([
      asset('A2', 'b.png', { createdAt: AT }),
      asset('A1', 'a.png', { createdAt: AT }),
    ]).map((entry) => entry.assetId),
    ['A1', 'A2'],
 )
})
