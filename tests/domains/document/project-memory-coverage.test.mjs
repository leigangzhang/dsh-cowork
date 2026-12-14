/**
 * project-memory 行覆盖：未知的 PolicyCheck.kind 按不可解析拒绝，不读快照、不写事件。
 * 规则见 src/domains/document/project-memory.ts 文件头第二节 addPolicy 的 check 校验。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')

const { createMemoryCommands, projectMemoryView } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')
const { plan } = await import('../../fixtures/plan-builders.mjs')

test('addPolicy：kind 不在三种之内的 check 直接拒绝，不读快照也不写事件', async () => {
  const ports = createMemoryPorts('2026-12-05T06:00:00.000Z')
  let snapshots = 0
  const store = {
    snapshot: async () => {
      snapshots += 1
      return EMPTY_PROJECTION
    },
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
  const commands = createMemoryCommands({
    projectId: 'proj',
    ports,
    store,
    newPolicyId: () => 'POL-1',
    newConventionId: () => 'CONV-1',
  })

  const result = await commands.addPolicy({
    text: '禁止读取凭据',
    check: { kind: 'mystery' },
  })

  assert.deepEqual(result, { ok: false, policyId: null, rev: null })
  assert.equal(snapshots, 0)
  assert.deepEqual(await ports.events.read(), [])
})

test('projectMemoryView：同一创建时间的规则按 policyId 升序，稳定输出', () => {
  const createdAt = '2026-12-05T06:00:00.000Z'
  const policy = (policyId) => ({ policyId, text: `规则 ${policyId}`, enforcedBy: null, createdAt })
  const projection = {
    ...EMPTY_PROJECTION,
    plans: new Map([['P1', plan({ policies: [policy('B'), policy('A')] })]]),
  }

  const view = projectMemoryView({ now: createdAt, projection, events: [] })

  assert.deepEqual(view.rules.map((rule) => rule.policy.policyId), ['A', 'B'])
})
