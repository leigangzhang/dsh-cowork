/**
 * 计划收尾：runRound 在全部任务结束后把计划置为 done。规则见 src/domains/plan/orchestrator.ts 文件头第 4 条。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createOrchestrator, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { contract } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('plan-completion')
const AT = '2026-12-05T06:00:00.000Z'

async function setup(tasks) {
  const ports = createMemoryPorts(AT)
  let p = 0
  let a = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `plan-${++p}` })
  const topics = new FakeTopicDirectory()
  const orch = createOrchestrator({
    projectId: 'proj', ports, store, topics, masterSessionId: 'S-master',
    params: { maxActiveTopics: 3, blackoutWindows: [], utcOffsetMinutes: 480, deadlines: DEFAULT_RUN_PARAMS.deadlines, rotation: DEFAULT_RUN_PARAMS.rotation, safetyMarginTokens: 20_000 },
    newAssignmentId: () => `A${++a}`, newMsgId: () => 'M', newInboxItemId: () => 'I',
  })
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'], reviewPolicy: 'none' })
  const draft            = {
    goal: 'g',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: ['src/'] }],
    tasks: Array.from({ length: tasks }, (_, i) => ({ taskId: `T${i + 1}`, featureId: 'F1', title: `T${i + 1}`, dependsOn: i === 0 ? [] : [`T${i}`], contract: c })),
  }
  await store.importPlan({ draft, sourceRef: 'x' })
  await store.setPlanStatus('plan-1', 'approved', 'approved')
  await store.setPlanStatus('plan-1', 'active', 'started')
  return { ports, store, orch }
}

const DONE = { summary: 's', head: 'h', changedPaths: [], commands: [], openQuestions: [], outputs: [] }

test('计划收尾：最后一个任务 done 后下一轮把计划置为 done', opts, async () => {
  const { ports, store, orch } = await setup(2)
  for (const taskId of ['T1', 'T2']) {
    const [d] = (await orch.runRound()).dispatched
    assert.equal(d?.taskId, taskId)
    await orch.taskReport({ topicId: d.topicId, sessionId: d.sessionId }, { kind: 'done', taskId, planRev: 1, body: 'ok', handoff: DONE })
    assert.equal((await store.snapshot()).plans.get('plan-1')?.status, 'active')
  }
  const head = await ports.events.head()
  await orch.runRound()
  const tail = await ports.events.read(head)
  assert.deepEqual(
    tail.map((e) => (e.type === 'plan.status_changed' ? [e.payload.from, e.payload.to, e.payload.reason] : e.type)),
    [['active', 'done', 'all_tasks_done']],
 )
  await orch.runRound()
  assert.equal(await ports.events.head(), head + 1)
})

test('计划收尾：还有未完成的任务时不动', opts, async () => {
  const { store, orch } = await setup(2)
  const [d] = (await orch.runRound()).dispatched
  await orch.taskReport({ topicId: d .topicId, sessionId: d .sessionId }, { kind: 'done', taskId: 'T1', planRev: 1, body: 'ok', handoff: DONE })
  await orch.runRound()
  assert.equal((await store.snapshot()).plans.get('plan-1')?.status, 'active')
})

test('计划收尾：全部 cancelled 时不改，留给 master', opts, async () => {
  const { ports, store, orch } = await setup(1)
  await ports.events.append([
    { projectId: 'proj', at: AT, actor: 'master', type: 'task.status_changed', payload: { taskId: 'T1', from: 'pending', to: 'cancelled', cause: 'cancelled', note: null } },
  ])
  await orch.runRound()
  assert.equal((await store.snapshot()).plans.get('plan-1')?.status, 'active')
})
