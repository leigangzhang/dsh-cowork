/**
 * merge-flow 变异补齐（T-0071）：升级收件箱的优先级与交叉建议、合并后只释放本任务的在途 assignment、
 * 没有在途 assignment 时不写释放事件。规则见 src/domains/plan/merge-flow.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts, MemoryMergeHost } = await import('../../fixtures/plan-memory.mjs')
const { createMergeFlow, createPlanStore } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const START = '2026-12-06T06:00:00.000Z'
const F1 = feature('F1', { ownedScope: ['src/a/'] })
const F2 = feature('F2', { ownedScope: ['src/b/'] })

async function setup(options

  = {}) {
  const ports = createMemoryPorts(START)
  const t1 = task('T1', 'F1', { status: 'merge_ready', contract: { risk: options.risk ?? 'low' } })
  const tasks = [t1, ...(options.extraTasks ?? [])]
  const assignmentEvents = (options.assignments ?? []).map((entry) => ({
    at: START, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: entry },
  }))
  await ports.events.append([
    { at: START, projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: plan({ status: 'active' }), features: [F1, F2], tasks } },
    ...assignmentEvents,
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  const host = new MemoryMergeHost()
  let inbox = 0
  const flow = createMergeFlow({ projectId: 'proj', ports, store, mergeHost: host, newInboxItemId: () => `IB${++inbox}` })
  return { ports, flow, t1 }
}

function request(overrides                        = {})               {
  return {
    task: task('T1', 'F1'),
    feature: F1,
    head: 'h1',
    changedPaths: ['src/a/x.ts'],
    gates: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
    requiredGates: ['npm run check:repo-rules'],
    review: { head: 'h1', verdict: 'pass' },
    otherFeatures: [F1, F2],
    inFlight: [],
    ...overrides,
  }
}

async function written(ports            , head       )                              {
  return (await ports.events.read(head)).map((event) => [event.type, event.payload])
}

test('升级：target 为 user 时优先级是 normal', async () => {
  const world = await setup({ risk: 'high' })
  const head = await world.ports.events.head()
  const outcome = await world.flow.merge(request())
  assert.equal(outcome.status, 'escalated')
  const events = await written(world.ports, head)
  const added = events.find((event) => Array.isArray(event) && event[0] === 'inbox.item_added')
  assert.equal(added[1].item.priority, 'normal')
  assert.equal(added[1].item.kind, 'merge-high-risk')
})

test('升级：交叉建议为 integration 时正文写「集成任务」，不是「排序」', async () => {
  const world = await setup()
  const head = await world.ports.events.head()
  const outcome = await world.flow.merge(request({
    changedPaths: ['src/b/y.ts'],
    inFlight: [{ taskId: 'T2', featureId: 'F2', lockedPaths: ['src/b/y.ts'] }],
  }))
  assert.equal(outcome.status, 'escalated')
  const events = await written(world.ports, head)
  const added = events.find((event) => Array.isArray(event) && event[0] === 'inbox.item_added')
  assert.match(added[1].item.body, /建议 集成任务/)
})

test('合并：只释放本任务未释放的 assignment，不碰前面的其他任务', async () => {
  const other = task('T2', 'F1', { status: 'running' })
  const world = await setup({
    extraTasks: [other],
    assignments: [
      assignment('A2', 'T2', { state: 'running' }),
      assignment('A1', 'T1', { state: 'running' }),
    ],
  })
  const head = await world.ports.events.head()
  const outcome = await world.flow.merge(request())
  assert.equal(outcome.status, 'merged')
  const events = await written(world.ports, head)
  assert.deepEqual(events, [
    ['task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'done', cause: 'merged', note: '合并 merge-1' }],
    ['assignment.released', { assignmentId: 'A1', reason: 'done' }],
  ])
})

test('合并：本任务没有在途 assignment 时只写状态事件', async () => {
  const world = await setup({ assignments: [assignment('A1', 'T1', { state: 'released' })] })
  const head = await world.ports.events.head()
  assert.equal((await world.flow.merge(request())).status, 'merged')
  assert.deepEqual(await written(world.ports, head), [
    ['task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'done', cause: 'merged', note: '合并 merge-1' }],
  ])
})

test('合并：head 为 null 走 fix，不拿锁', async () => {
  const world = await setup()
  const head = await world.ports.events.head()
  const outcome = await world.flow.merge(request({ head: null }))
  assert.equal(outcome.status, 'fix')
  assert.equal(await world.ports.events.head(), head + 1)
})
