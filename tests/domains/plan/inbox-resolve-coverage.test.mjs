/** 收件箱操作覆盖补齐（T-0068）：计划状态不能批准；审批条目缺会话或审批信息。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { InboxResolveError, createInboxResolver, createPlanStore } = await import('../../../src/domains/plan/index.ts')

const { contract } = await import('../../fixtures/plan-builders.mjs')

const AT = '2026-12-05T06:00:00.000Z'

function draft() {
  return {
    goal: '收件箱',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: [] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: contract() }],
  }
}

function item(extra = {}) {
  return {
    itemId: 'I1',
    kind: 'approval',
    priority: 'high',
    title: '审批',
    body: '允许吗',
    planId: null,
    taskId: null,
    msgId: null,
    actions: [{ actionId: 'allow_once', label: '允许一次', primary: true }],
    createdAt: AT,
    resolvedAt: null,
    ...extra,
  }
}

async function world() {
  const ports = createMemoryPorts(AT)
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'plan-1' })
  const imported = await store.importPlan({ draft: draft(), sourceRef: 'x' })
  assert.equal(imported.planId, 'plan-1')
  await store.setPlanStatus('plan-1', 'approved', 'ok')
  await store.setPlanStatus('plan-1', 'active', 'go')
  return { ports, store, inbox: createInboxResolver({ projectId: 'proj', ports, store }) }
}

async function addInboxItem(ports, entry) {
  await ports.events.append([{
    at: AT,
    projectId: 'proj',
    type: 'inbox.item_added',
    actor: 'plugin',
    payload: { item: entry },
  }])
}

async function rejects(run, code) {
  await assert.rejects(run, (error) => error instanceof InboxResolveError && error.code === code, code)
}

test('resolve：计划已是 active，再点批准 → illegal_state，条目保持打开', async () => {
  const { ports, store, inbox } = await world()
  await addInboxItem(ports, item({
    kind: 'plan-approval',
    planId: 'plan-1',
    actions: [{ actionId: 'approve', label: '批准', primary: true }],
  }))
  await rejects(() => inbox.resolve({ itemId: 'I1', actionId: 'approve' }), 'illegal_state')
  assert.equal((await store.snapshot()).inbox.get('I1')?.resolvedAt, null)
})

test('resolve：审批条目缺会话与审批信息 → illegal_state，不调用宿主决定', async () => {
  const { ports, inbox } = await world()
  await addInboxItem(ports, item())
  await rejects(() => inbox.resolve({ itemId: 'I1', actionId: 'allow_once' }), 'illegal_state')
  assert.deepEqual(ports.sessions.approvalDecisions, [])
})
