/**
 * scheduler 变异补充：禁开时段的分钟换算与三类边界、空区间、缺失的依赖 Feature、
 * ready 任务没有 readySince 时按 now 排序。
 * 规则见 src/domains/plan/scheduler.ts 文件头第 3、4 节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { scheduleRound } = await import('../../../src/domains/plan/index.ts')
const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

function run(now, windows) {
  return scheduleRound({
    now,
    params: { ...DEFAULT_RUN_PARAMS, utcOffsetMinutes: 0, blackoutWindows: windows },
    plans: [plan()],
    features: [feature('A'), feature('B')],
    tasks: [task('T1', 'A')],
    assignments: [],
  })
}

test('scheduleRound：禁开时段起点的分钟部分参与换算（09:30 不在 09:50–10:00 内）', () => {
  const decision = run('2026-12-05T09:30:00.000Z', [{ from: '09:50', to: '10:00' }])
  assert.deepEqual(decision.reservations.map((reservation) => reservation.taskId), ['T1'])
})

test('scheduleRound：起止相同的禁开时段是空区间', () => {
  const decision = run('2026-12-05T09:30:00.000Z', [{ from: '09:00', to: '09:00' }])
  assert.deepEqual(decision.reservations.map((reservation) => reservation.taskId), ['T1'])
})

test('scheduleRound：禁开时段左闭（起点那一分钟算禁开）', () => {
  const decision = run('2026-12-05T09:00:00.000Z', [{ from: '09:00', to: '09:30' }])
  assert.deepEqual(decision.skipped, [{ taskId: 'T1', reason: 'blackout' }])
})

test('scheduleRound：禁开时段右开（终点那一分钟不算禁开）', () => {
  const decision = run('2026-12-05T09:30:00.000Z', [{ from: '09:00', to: '09:30' }])
  assert.deepEqual(decision.reservations.map((reservation) => reservation.taskId), ['T1'])
})

test('scheduleRound：跨午夜时段左闭（23:00 算禁开）', () => {
  const decision = run('2026-12-05T23:00:00.000Z', [{ from: '23:00', to: '01:00' }])
  assert.deepEqual(decision.skipped, [{ taskId: 'T1', reason: 'blackout' }])
})

test('scheduleRound：跨午夜时段右开（01:00 不算禁开）', () => {
  const decision = run('2026-12-05T01:00:00.000Z', [{ from: '23:00', to: '01:00' }])
  assert.deepEqual(decision.reservations.map((reservation) => reservation.taskId), ['T1'])
})

test('scheduleRound：Feature 依赖指向不存在的 Feature 时依赖不满足', () => {
  const decision = scheduleRound({
    now: '2026-12-05T06:00:00.000Z',
    params: { ...DEFAULT_RUN_PARAMS, utcOffsetMinutes: 0 },
    plans: [plan()],
    features: [feature('A', { dependsOn: ['MISSING'] })],
    tasks: [task('T1', 'A')],
    assignments: [],
  })
  assert.deepEqual(decision.skipped, [{ taskId: 'T1', reason: 'deps_unmet' }])
})

test('scheduleRound：ready 任务没有 readySince 时按 now 参与排序', () => {
  const decision = scheduleRound({
    now: '2026-12-05T06:00:00.000Z',
    params: { ...DEFAULT_RUN_PARAMS, utcOffsetMinutes: 0 },
    plans: [plan()],
    features: [feature('A'), feature('B')],
    tasks: [
      task('T1', 'A', { status: 'ready', readySince: null }),
      task('T2', 'B', { status: 'ready', readySince: '2026-12-05T05:00:00.000Z' }),
    ],
    assignments: [],
  })
  assert.deepEqual(decision.reservations.map((reservation) => reservation.taskId), ['T2', 'T1'])
})
