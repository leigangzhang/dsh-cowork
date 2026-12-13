/**
 * 看门狗模式（P2 T-0024）：watchdogLedger 按 dry-run / 实跑分开计；watchdogTickMode 的启动与唤醒宽限。
 * 规则正文见 src/domains/plan/reconcile.ts 的文件头。期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createOrchestrator, createPlanStore, createReconciler, watchdogLedger, watchdogTickMode } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { assignment, contract } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('watchdog-mode')
const START = '2026-12-05T06:00:00.000Z'
const at = (min) => new Date(Date.parse(START) + min * 60_000).toISOString()

function query(seq, min, dryRun) {
  return {
    seq,
    at: at(min),
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: { kind: 'stalled', taskId: 'T1', assignmentId: 'X1', evidence: 'e', key: 'stalled:X1', action: 'status_query', sessionId: 'S1', dryRun, inboxItemId: null },
  }
}

const X1 = assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: null })

test('看门狗模式：实跑的 ledger 不计 dry-run 的信号', opts, () => {
  assert.deepEqual(watchdogLedger({ events: [query(1, 1, true)], assignments: [X1], inbox: [], dryRun: false }), {
    openQueries: [],
    injections: [],
    handledKeys: [],
  })
})

test('看门狗模式：dry-run 的 ledger 不计实跑的信号', opts, () => {
  assert.deepEqual(watchdogLedger({ events: [query(1, 1, false), query(2, 3, true)], assignments: [X1], inbox: [], dryRun: true }), {
    openQueries: [{ assignmentId: 'X1', at: at(3) }],
    injections: [{ sessionId: 'S1', at: at(3) }],
    handledKeys: [],
  })
})

const TICKS = [
  { name: '进程刚启动：宽限 tick', lastTickAt: null, now: at(0), dryRun: false, expect: { dryRun: true, resumed: true } },
  { name: '正常间隔：实跑', lastTickAt: at(0), now: at(1), dryRun: false, expect: { dryRun: false, resumed: false } },
  { name: '间隔正好 120 秒：不算唤醒', lastTickAt: at(0), now: at(2), dryRun: false, expect: { dryRun: false, resumed: false } },
  { name: '间隔超过 120 秒：唤醒宽限', lastTickAt: at(0), now: '2026-12-05T06:02:01.000Z', dryRun: false, expect: { dryRun: true, resumed: true } },
  { name: '睡了 2 小时：唤醒宽限', lastTickAt: at(0), now: at(120), dryRun: false, expect: { dryRun: true, resumed: true } },
  { name: '配置就是 dry-run：始终 dry-run', lastTickAt: at(0), now: at(1), dryRun: true, expect: { dryRun: true, resumed: false } },
]

for (const c of TICKS) {
  test(`看门狗模式：${c.name}`, opts, () => {
    assert.deepEqual(watchdogTickMode({ lastTickAt: c.lastTickAt, now: c.now, tickSeconds: 60, dryRun: c.dryRun }), c.expect)
  })
}

test('看门狗模式：tick 间隔长时宽限线是 2 × tick', opts, () => {
  assert.deepEqual(watchdogTickMode({ lastTickAt: at(0), now: at(9), tickSeconds: 300, dryRun: false }), { dryRun: false, resumed: false })
  assert.deepEqual(watchdogTickMode({ lastTickAt: at(0), now: at(11), tickSeconds: 300, dryRun: false }), { dryRun: true, resumed: true })
})

test('看门狗模式：dry-run 记过的询问不影响切到实跑后的阶梯', opts, async () => {
  const ports = createMemoryPorts(START)
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'plan-1' })
  let a = 0
  let m = 0
  let i = 0
  const orch = createOrchestrator({
    projectId: 'proj',
    ports,
    store,
    topics: new FakeTopicDirectory(),
    masterSessionId: 'S-master',
    params: {
      maxActiveTopics: 3,
      blackoutWindows: [],
      utcOffsetMinutes: 480,
      deadlines: DEFAULT_RUN_PARAMS.deadlines,
      rotation: DEFAULT_RUN_PARAMS.rotation,
      safetyMarginTokens: 20_000,
    },
    newAssignmentId: () => `A${++a}`,
    newMsgId: () => `M${++m}`,
    newInboxItemId: () => `I-orch-${++i}`,
  })
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'] })
  const draft            = {
    goal: '模式',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: c }],
  }
  const r = await store.importPlan({ draft, sourceRef: 'x' })
  assert.ok(r.planId !== null)
  await store.setPlanStatus(r.planId, 'approved', 'approved')
  await store.setPlanStatus(r.planId, 'active', 'started')
  await orch.runRound()
  let n = 0
  const rec = createReconciler({ projectId: 'proj', ports, store, newInboxItemId: () => `I${++n}` })
  const actions = async (min       , dryRun        )                    => {
    ports.clock.set(at(min))
    const report = await rec.reconcile({ dryRun })
    return report.findings.map((f) => `${f.kind}:${f.action}`)
  }
  assert.deepEqual(await actions(6, true), ['stale_dispatch:status_query'])
  assert.deepEqual(await actions(7, false), ['stale_dispatch:status_query'])
  assert.deepEqual(await actions(12, false), [])
  assert.deepEqual(await actions(17, false), ['stale_dispatch:mark_suspect'])
})
