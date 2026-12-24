/**
 * 项目记忆 1.8.0 增补（模块 project-memory）：禁开时段显示为规则（runParamRules），新增规则可带机械检查（check）。
 * 规则正文见 src/domains/document/project-memory.ts 文件头第一节第 5 步、第二节 addPolicy。期望值是规则的定义，DSH 不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { blackoutText, createMemoryCommands, projectMemoryView } = await import('../../../src/domains/document/index.ts')
const { createPlanStore, EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { contract, plan } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

test('blackoutText：时区按偏移分钟写成 UTC±H[:MM]', () => {
  assert.equal(blackoutText('09:00', '12:00', 480), '09:00–12:00 不开新会话（UTC+8）')
  assert.equal(blackoutText('22:00', '02:00', 0), '22:00–02:00 不开新会话（UTC+0）')
  assert.equal(blackoutText('09:00', '10:00', -330), '09:00–10:00 不开新会话（UTC-5:30）')
})

test('runParamRules：先项目层、再未结束计划的覆盖；覆盖为 [] 没有行；计划层时区可单独覆盖', () => {
  const projection = {
    ...EMPTY_PROJECTION,
    projectRunParams: { blackoutWindows: [{ from: '09:00', to: '12:00' }], utcOffsetMinutes: 480 },
    plans: new Map([
      plan({ planId: 'P1', status: 'active', runParams: { blackoutWindows: [{ from: '14:00', to: '15:00' }, { from: '20:00', to: '21:00' }] } }),
      plan({ planId: 'P2', status: 'paused', runParams: { blackoutWindows: [{ from: '01:00', to: '02:00' }], utcOffsetMinutes: 0 } }),
      plan({ planId: 'P3', status: 'active', runParams: { blackoutWindows: [] } }),
      plan({ planId: 'P4', status: 'done', runParams: { blackoutWindows: [{ from: '03:00', to: '04:00' }] } }),
      plan({ planId: 'P5', status: 'active', runParams: { maxActiveTopics: 2 } }),
    ].map((p) => [p.planId, p])),
  }
  assert.deepEqual(projectMemoryView({ now: at(0), projection, events: [] }).runParamRules, [
    { field: 'blackoutWindows', text: '09:00–12:00 不开新会话（UTC+8）', planId: null },
    { field: 'blackoutWindows', text: '14:00–15:00 不开新会话（UTC+8）', planId: 'P1' },
    { field: 'blackoutWindows', text: '20:00–21:00 不开新会话（UTC+8）', planId: 'P1' },
    { field: 'blackoutWindows', text: '01:00–02:00 不开新会话（UTC+0）', planId: 'P2' },
  ])
  assert.deepEqual(projectMemoryView({ now: at(0), projection: EMPTY_PROJECTION, events: [] }).runParamRules, [])
})

test('addPolicy 带 check：合格的去空白后存进 policy，不合格整条拒绝；不带 check 不出现该字段', async () => {
  const ports = createMemoryPorts(at(0))
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P1' })
  const { policiesRev: _p, ...c } = contract()
  await store.importPlan({
    draft: { goal: 'g', features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: [] }], tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: c }] },
    sourceRef: 'x',
  })
  let n = 0
  const commands = createMemoryCommands({ projectId: 'proj', ports, store, newPolicyId: () => `POL${++n}`, newConventionId: () => 'CV' })
  ports.clock.set(at(1))
  const rejected = { ok: false, policyId: null, rev: null }
  const bad                     = [
    { kind: 'forbid_path', paths: [] },
    { kind: 'forbid_path', paths: ['src/', ' '] },
    { kind: 'forbid_command', pattern: '  ' },
    { kind: 'require_before', trigger: 'gh pr merge', required: '' },
    { kind: 'nope' },
  ]
  for (const check of bad) assert.deepEqual(await commands.addPolicy({ text: 'x', check: check                }), rejected)
  assert.equal(n, 0)

  assert.deepEqual(
    await commands.addPolicy({ text: '合并前跑 check', check: { kind: 'require_before', trigger: ' gh pr merge ', required: 'npm run check:repo-rules ' } }),
    { ok: true, policyId: 'POL1', rev: 2 },
 )
  assert.deepEqual(await commands.addPolicy({ text: '不碰 schema', check: { kind: 'forbid_path', paths: [' src/store/schema.ts'] } }), { ok: true, policyId: 'POL2', rev: 3 })
  assert.deepEqual(await commands.addPolicy({ text: '只靠提示' }), { ok: true, policyId: 'POL3', rev: 4 })
  assert.deepEqual((await store.snapshot()).plans.get('P1')?.policies, [
    { policyId: 'POL1', text: '合并前跑 check', enforcedBy: null, createdAt: at(1), check: { kind: 'require_before', trigger: 'gh pr merge', required: 'npm run check:repo-rules' } },
    { policyId: 'POL2', text: '不碰 schema', enforcedBy: null, createdAt: at(1), check: { kind: 'forbid_path', paths: ['src/store/schema.ts'] } },
    { policyId: 'POL3', text: '只靠提示', enforcedBy: null, createdAt: at(1) },
  ])
})
