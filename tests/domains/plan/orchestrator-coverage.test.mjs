/** 编排器覆盖补齐（T-0068）：评审退回时指派没有会话 → 报错且不写事件。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createOrchestrator, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { assignment, contract } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')

const AT = '2026-12-05T06:00:00.000Z'
const SERIAL = {
  goal: '评审',
  features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: [] }],
  tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: contract({ reviewPolicy: 'independent' }) }],
}

async function world() {
  const ports = createMemoryPorts(AT)
  let a = 0
  let m = 0
  let i = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'plan-1' })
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
    newInboxItemId: () => `I${++i}`,
  })
  await store.importPlan({ draft: SERIAL, sourceRef: 'x' })
  await store.setPlanStatus('plan-1', 'approved', 'ok')
  await store.setPlanStatus('plan-1', 'active', 'go')
  return { ports, store, orch }
}

test('recordReview：needs_revision 但指派没有会话 → 抛错，事件日志不变', async () => {
  const { ports, orch } = await world()
  const status = (from           , to           , cause                    )                 => ({
    at: AT,
    projectId: 'proj',
    type: 'task.status_changed',
    actor: 'plugin',
    payload: { taskId: 'T1', from, to, cause, note: null },
  })
  await ports.events.append([
    status('pending', 'ready', 'deps_met'),
    status('ready', 'reserved', 'scheduled'),
    {
      at: AT,
      projectId: 'proj',
      type: 'assignment.reserved',
      actor: 'plugin',
      payload: { assignment: assignment('A9', 'T1', { state: 'reserved', sessionId: null, topicId: 'topic-1' }) },
    },
    status('reserved', 'dispatched', 'delivered'),
    status('dispatched', 'running', 'first_turn'),
    status('running', 'reported', 'reported_done'),
    status('reported', 'in_review', 'review_requested'),
  ])

  const head = await ports.events.head()
  await assert.rejects(orch.recordReview('T1', 'needs_revision', '再改'), /指派没有会话，无法退回/)
  assert.equal(await ports.events.head(), head)
})
