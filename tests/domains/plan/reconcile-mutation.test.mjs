/**
 * reconcile 变异补充：超时告警的动作、以及不可转 suspect 的任务不被强转。
 * 规则见 src/domains/plan/reconcile.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createReconciler, EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')
const { assignment, plan, task } = await import('../../fixtures/plan-builders.mjs')

const START = '2026-12-05T06:00:00.000Z'

function snapshotStore(overrides) {
  return {
    snapshot: async () => ({ ...EMPTY_PROJECTION, ...overrides }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

function reconciler(overrides) {
  const ports = createMemoryPorts(START)
  return {
    ports,
    rec: createReconciler({ projectId: 'proj', ports, store: snapshotStore(overrides), newInboxItemId: () => 'I1' }),
  }
}

test('对账：超时告警收件箱给打开会话与取消任务两个动作', async () => {
  const ports = createMemoryPorts(START)
  const sessionId = await ports.sessions.createTopicSession({ topicId: 'tp', title: '主题', seed: '' })
  const rec = createReconciler({
    projectId: 'proj',
    ports,
    store: snapshotStore({
      plans: new Map([['P1', plan({ status: 'active' })]]),
      tasks: new Map([['T1', task('T1', 'F1', { status: 'running', scope: ['src/'] })]]),
      assignments: new Map([['A1', assignment('A1', 'T1', {
        state: 'running', sessionId, startedAt: START,
        deadlines: { dispatchToStartMinutes: 5, heartbeatMinutes: 15, startToDoneMinutes: 1, reportGraceMinutes: 10 },
      })]]),
    }),
    newInboxItemId: () => 'I1',
  })
  ports.clock.set('2026-12-05T06:10:00.000Z')
  await rec.reconcile({ dryRun: false })
  const item = (await ports.events.read()).find((event) => event.type === 'inbox.item_added')
  assert.ok(item?.type === 'inbox.item_added')
  assert.equal(item.payload.item.title.startsWith('T1 超时：'), true)
  assert.deepEqual(item.payload.item.actions.map((action) => action.actionId), ['open_session', 'cancel'])
})

test('对账：任务状态不能到 suspect 时回收只释放租约，不写非法转换', async () => {
  const { ports, rec } = reconciler({
    plans: new Map([['P1', plan({ status: 'active' })]]),
    tasks: new Map([['T1', task('T1', 'F1', { status: 'merge_ready', scope: ['src/'] })]]),
    assignments: new Map([['A1', assignment('A1', 'T1', { state: 'running', sessionId: 'S1' })]]),
  })
  await rec.reconcile({ dryRun: false })
  const types = (await ports.events.read()).map((event) => event.type)
  assert.deepEqual(types, ['watchdog.signal', 'assignment.released', 'inbox.item_added'])
})
