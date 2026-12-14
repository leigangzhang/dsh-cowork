/**
 * 计划时间线 1.8.0 增补（模块 plan-timeline）：合并队列 mergeQueue。规则见 src/domains/plan/plan-timeline.ts 文件头第二节。
 * 期望值是规则的定义，DSH 不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { planTimeline } = await import('../../../src/domains/plan/index.ts')

const { plan, task } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()
let seq = 0
const toReady = (min, taskId) =>
  ({ seq: ++seq, at: at(min), projectId: 'proj', type: 'task.status_changed', actor: 'plugin',
    payload: { taskId, from: 'in_review', to: 'merge_ready', cause: 'review_pass', note: null } })

test('mergeQueue：merge_ready 的任务按最后一次进入的先后；没有事件的排最后按 taskId；别的计划与其他状态不算', () => {
  const tasks = [
    task('T1', 'F1', { status: 'merge_ready' }),
    task('T2', 'F1', { status: 'merge_ready' }),
    task('T3', 'F1', { status: 'running' }),
    task('T4', 'F1', { status: 'merge_ready' }),
    task('T5', 'F1', { status: 'merge_ready' }),
    task('T6', 'F1', { status: 'merge_ready' }),
    task('T9', 'F9', { planId: 'P2', status: 'merge_ready' }),
  ]
  const events = [toReady(1, 'T1'), toReady(2, 'T2'), toReady(3, 'T3'), toReady(4, 'T9'), toReady(5, 'T1')]
  const t = planTimeline({ now: at(10), plan: plan(), features: [], tasks, assignments: [], events })
  assert.deepEqual(t.mergeQueue, ['T2', 'T1', 'T4', 'T5', 'T6'])
  assert.deepEqual(planTimeline({ now: at(10), plan: plan(), features: [], tasks: [], assignments: [], events: [] }).mergeQueue, [])
})
