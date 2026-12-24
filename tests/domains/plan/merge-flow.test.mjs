/**
 * 合并流程（P7，模块 merge-flow）：合并许可接进 merge_ready → done。规则正文见 src/domains/plan/merge-flow.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts, MemoryMergeHost } = await import('../../fixtures/plan-memory.mjs')
const { createMergeFlow, createPlanStore, IllegalTransitionError } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('merge-flow')
const START = '2026-12-06T06:00:00.000Z'

const F1 = feature('F1', { ownedScope: ['src/a/'] })
const F2 = feature('F2', { ownedScope: ['src/b/'] })

async function setup(status = 'merge_ready', risk = 'low')

   {
  const ports = createMemoryPorts(START)
  const t1 = task('T1', 'F1', { status, contract: { risk } })
  await ports.events.append([
    { at: START, projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: plan({ status: 'active' }), features: [F1, F2], tasks: [t1] } },
    { at: START, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: assignment('A1', 'T1') } },
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  const host = new MemoryMergeHost()
  let inbox = 0
  const flow = createMergeFlow({ projectId: 'proj', ports, store, mergeHost: host, newInboxItemId: () => `IB${++inbox}` })
  return { ports, store, host, flow, t1 }
}

function request(t1     , extra                        = {})               {
  return {
    task: t1,
    feature: F1,
    head: 'h1',
    changedPaths: ['src/a/x.ts'],
    gates: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
    requiredGates: ['npm run check:repo-rules'],
    review: { head: 'h1', verdict: 'pass' },
    otherFeatures: [F1, F2],
    inFlight: [],
    ...extra,
  }
}

async function written(ports            , head       ) {
  return (await ports.events.read(head)).map((event) => [event.type, event.payload])
}

test('合并：任务不是 merge_ready 抛 IllegalTransitionError，不写事件', opts, async () => {
  const { ports, flow, t1 } = await setup('in_review')
  const head = await ports.events.head()
  await assert.rejects(() => flow.merge(request(t1)), IllegalTransitionError)
  await assert.rejects(() => flow.merge(request({ ...t1, taskId: 'T9' })), IllegalTransitionError)
  assert.equal(await ports.events.head(), head)
})

test('合并：许可通过 → 拿锁合并 → done（merged）并释放指派；锁放回', opts, async () => {
  const { ports, store, host, flow, t1 } = await setup()
  const head = await ports.events.head()
  assert.deepEqual(await flow.merge(request(t1)), { status: 'merged', commit: 'merge-1' })
  assert.deepEqual(await written(ports, head), [
    ['task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'done', cause: 'merged', note: '合并 merge-1' }],
    ['assignment.released', { assignmentId: 'A1', reason: 'done' }],
  ])
  assert.equal(host.holder, null)
  assert.equal((await store.snapshot()).tasks.get('T1')?.status, 'done')
})

test('合并：锁被占用 → locked，不写事件；冲突 → blocked 并放锁', opts, async () => {
  const { ports, host, flow, t1 } = await setup()
  await host.acquire('T7')
  const head = await ports.events.head()
  assert.deepEqual(await flow.merge(request(t1)), { status: 'locked' })
  assert.equal(await ports.events.head(), head)
  await host.release('T7')

  host.conflicts.set('h1', ['src/a/x.ts'])
  assert.deepEqual(await flow.merge(request(t1)), { status: 'conflict', conflicts: ['src/a/x.ts'] })
  assert.deepEqual(await written(ports, head), [
    ['task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'blocked', cause: 'blocker', note: '合并冲突：src/a/x.ts' }],
  ])
  assert.equal(host.holder, null)
})

test('合并：仓库状态不满足前提 → refused，不写事件，任务留在 merge_ready 并放锁', opts, async () => {
  const { ports, store, host, flow, t1 } = await setup()
  host.refusals.set('h1', '工作区不干净')
  const head = await ports.events.head()
  assert.deepEqual(await flow.merge(request(t1)), { status: 'refused', reason: '工作区不干净' })
  assert.equal(await ports.events.head(), head)
  assert.equal(host.holder, null)
  assert.equal((await store.snapshot()).tasks.get('T1')?.status, 'merge_ready')
})

test('合并：门禁失败 → fix，blocked 带原因', opts, async () => {
  const { ports, flow, t1 } = await setup()
  const head = await ports.events.head()
  const outcome = await flow.merge(request(t1, { gates: [{ command: 'npm run check:repo-rules', exitCode: 1 }] }))
  assert.deepEqual(outcome, { status: 'fix', reasons: ['gates_failed'] })
  assert.deepEqual(await written(ports, head), [
    ['task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'blocked', cause: 'blocker', note: '合并前要处理：gates_failed' }],
  ])
})

test('合并：跨主题 → 上报 master（conflict 条目）；高风险 → 上报用户（merge-high-risk）；任务留在 merge_ready', opts, async () => {
  const cross = await setup()
  const head = await cross.ports.events.head()
  const outcome = await cross.flow.merge(request(cross.t1, { changedPaths: ['src/b/y.ts'] }))
  assert.deepEqual(outcome, { status: 'escalated', target: 'master', reasons: ['out_of_scope', 'cross_topic'], inboxItemId: 'IB1' })
  const [added] = await written(cross.ports, head)
  assert.equal(added?.[0], 'inbox.item_added')
  assert.deepEqual(added?.[1], {
    item: {
      itemId: 'IB1',
      kind: 'conflict',
      priority: 'high',
      title: '合并待定：T1 Task T1',
      body: '原因：out_of_scope、cross_topic\n交叉：src/b/y.ts；建议 排序',
      planId: 'P1',
      taskId: 'T1',
      msgId: null,
      actions: [{ actionId: 'open', label: '查看', primary: true }],
      createdAt: START,
      resolvedAt: null,
    },
  })
  assert.equal((await cross.store.snapshot()).tasks.get('T1')?.status, 'merge_ready')

  const risky = await setup('merge_ready', 'high')
  const r = await risky.flow.merge(request(risky.t1))
  assert.equal(r.status, 'escalated')
  assert.equal(r.status === 'escalated' ? r.target : null, 'user')
  const item = (await risky.ports.events.read()).at(-1)
  assert.equal(item?.type === 'inbox.item_added' ? item.payload.item.kind : null, 'merge-high-risk')
})
