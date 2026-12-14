/**
 * 资料编辑（P6 补充，模块 studio-update）。规则正文见 src/domains/document/studio.ts 文件头第二、三条的 updateAsset / studio.asset_updated。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createStudioCommands, EMPTY_STUDIO_ASSETS, projectStudioAssets, StudioError } = await import('../../../src/domains/document/index.ts')
const { ProjectionError } = await import('../../../src/domains/plan/index.ts')

const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('studio-update')
const T0 = Date.parse('2026-12-05T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const asset = (assetId, overrides = {}) => ({
  assetId,
  role: 'input',
  source: 'upload',
  title: `资料 ${assetId}`,
  location: `uploads/${assetId}.png`,
  sessionId: null,
  taskId: null,
  createdAt: at(0),
  ...overrides,
})

const ev = (seq       , type                    , payload        )              =>
  ({ seq, at: at(seq), projectId: 'proj', type, actor: 'user', payload })

test('projectStudioAssets：asset_updated 整条替换；资料不存在抛 ProjectionError', opts, () => {
  const p = projectStudioAssets(EMPTY_STUDIO_ASSETS, [
    ev(1, 'studio.asset_added', { asset: asset('A1') }),
    ev(2, 'studio.asset_updated', { asset: asset('A1', { title: '新标题', role: 'output' }) }),
  ])
  assert.equal(p.seq, 2)
  assert.deepEqual(p.assets.get('A1'), asset('A1', { title: '新标题', role: 'output' }))
  assert.throws(() => projectStudioAssets(p, [ev(3, 'studio.asset_updated', { asset: asset('nope') })]), ProjectionError)
})

async function rejects(run                       , code                )                {
  await assert.rejects(run, (e        ) => e instanceof StudioError && e.code === code, code)
}

test('updateAsset：改角色、标题、地址；拒绝条件按顺序；不写多余事件', opts, async () => {
  const ports = createMemoryPorts(at(10))
  await ports.events.append([
    { at: at(0), projectId: 'proj', type: 'studio.asset_added', actor: 'user', payload: { asset: asset('A1') } },
    { at: at(0), projectId: 'proj', type: 'studio.asset_added', actor: 'user', payload: { asset: asset('L1', { source: 'link', location: 'https://example.com/a', sessionId: 's-1', taskId: 'T2' }) } },
  ])
  const cmd = createStudioCommands({ projectId: 'proj', ports, newAssetId: () => 'X' })
  const head = await ports.events.head()

  await rejects(() => cmd.updateAsset({ assetId: 'nope', role: 'input', title: 'a', location: 'b' }), 'unknown_asset')
  await rejects(() => cmd.updateAsset({ assetId: 'A1', role: 'input', title: '  ', location: 'uploads/A1.png' }), 'empty_field')
  await rejects(() => cmd.updateAsset({ assetId: 'A1', role: 'input', title: '标题', location: ' ' }), 'empty_field')
  await rejects(() => cmd.updateAsset({ assetId: 'L1', role: 'input', title: '链接', location: 'example.com' }), 'invalid_link')
  await rejects(() => cmd.updateAsset({ assetId: 'A1', role: 'input', title: '标题', location: 'https://example.com/a' }), 'duplicate')
  await rejects(() => cmd.updateAsset({ assetId: 'A1', role: 'input', title: ' 资料 A1 ', location: 'uploads/A1.png ' }), 'no_change')
  assert.equal(await ports.events.head(), head)

  await cmd.updateAsset({ assetId: 'L1', role: 'output', title: ' RFC 4180 ', location: 'https://www.rfc-editor.org/rfc/rfc4180' })
  const written = await ports.events.read(head)
  assert.deepEqual(written.map((e) => [e.type, e.actor, e.at, e.payload]), [[
    'studio.asset_updated',
    'user',
    at(10),
    { asset: asset('L1', { source: 'link', role: 'output', title: 'RFC 4180', location: 'https://www.rfc-editor.org/rfc/rfc4180', sessionId: 's-1', taskId: 'T2' }) },
  ]])
  assert.equal(ports.publisher.published.length, 1)

  // 地址不变、只改标题也可以；地址和自己原来的相同不算重复。
  await cmd.updateAsset({ assetId: 'A1', role: 'input', title: '竞品截图', location: 'uploads/A1.png' })
  const p = projectStudioAssets(EMPTY_STUDIO_ASSETS, await ports.events.read())
  assert.equal(p.assets.get('A1')?.title, '竞品截图')
})
