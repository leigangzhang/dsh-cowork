/**
 * 调度器规则：表格驱动。每行一个场景；规则正文见 src/domains/plan/scheduler.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { scheduleRound } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { NOW, assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

                   

const AB = [feature('A'), feature('B')]
const ABCD = [feature('A'), feature('B'), feature('C'), feature('D')]

const CASES = [
  // --- 就绪与依赖 ---------------------------------------------------------
  {
    name: '没有依赖的 ready 任务被预留',
    tasks: [task('T1', 'A')],
    expect: { reservations: ['T1'] },
  },
  {
    name: 'pending 任务依赖全部 done 后晋升，并在同一轮预留',
    tasks: [task('T0', 'A', { status: 'done' }), task('T1', 'B', { status: 'pending', readySince: null, dependsOn: ['T0'] })],
    expect: { promotions: ['T1'], reservations: ['T1'] },
  },
  {
    name: '依赖未完成的 pending 任务记 deps_unmet，不晋升',
    tasks: [task('T0', 'A', { status: 'running' }), task('T1', 'B', { status: 'pending', readySince: null, dependsOn: ['T0'] })],
    assignments: [assignment('X0', 'T0')],
    expect: { skipped: { T1: 'deps_unmet' } },
  },
  {
    name: '依赖被重新打开的 ready 任务也记 deps_unmet',
    tasks: [task('T0', 'A', { status: 'in_review' }), task('T1', 'B', { dependsOn: ['T0'] })],
    assignments: [assignment('X0', 'T0')],
    expect: { skipped: { T1: 'deps_unmet' } },
  },
  {
    name: '依赖已取消不算满足',
    tasks: [task('T0', 'A', { status: 'cancelled' }), task('T1', 'B', { status: 'pending', readySince: null, dependsOn: ['T0'] })],
    expect: { skipped: { T1: 'deps_unmet' } },
  },
  {
    name: 'Feature 依赖：上游 Feature 还有未完成任务时不就绪',
    features: [feature('A'), feature('B', { dependsOn: ['A'] })],
    tasks: [
      task('T1', 'A', { status: 'done' }),
      task('T3', 'A'),
      task('T2', 'B', { status: 'pending', readySince: null }),
    ],
    expect: { reservations: ['T3'], skipped: { T2: 'deps_unmet' } },
  },
  {
    name: 'Feature 依赖：上游未取消的任务全部 done 即满足',
    features: [feature('A'), feature('B', { dependsOn: ['A'] })],
    tasks: [
      task('T1', 'A', { status: 'done' }),
      task('T3', 'A', { status: 'cancelled' }),
      task('T2', 'B', { status: 'pending', readySince: null }),
    ],
    expect: { promotions: ['T2'], reservations: ['T2'] },
  },
  {
    name: 'Feature 依赖：上游 Feature 标为 done 即满足（即使没有任务）',
    features: [feature('A', { status: 'done' }), feature('B', { dependsOn: ['A'] })],
    tasks: [task('T2', 'B', { status: 'pending', readySince: null })],
    expect: { promotions: ['T2'], reservations: ['T2'] },
  },
  {
    name: 'Feature 依赖：上游 Feature 没有任务且未 done 时不满足',
    features: [feature('A'), feature('B', { dependsOn: ['A'] })],
    tasks: [task('T2', 'B', { status: 'pending', readySince: null })],
    expect: { skipped: { T2: 'deps_unmet' } },
  },

  // --- 计划状态 -------------------------------------------------------------
  {
    name: '计划未激活时全部记 plan_inactive，也不晋升',
    plans: [plan({ status: 'paused' })],
    tasks: [task('T1', 'A'), task('T2', 'B', { status: 'pending', readySince: null })],
    expect: { skipped: { T1: 'plan_inactive', T2: 'plan_inactive' } },
  },
  {
    name: '草稿和已批准未激活的计划同样不调度',
    plans: [plan({ planId: 'P1', status: 'draft' }), plan({ planId: 'P2', status: 'approved' })],
    features: [feature('A'), feature('B', { planId: 'P2' })],
    tasks: [task('T1', 'A'), task('T2', 'B', { planId: 'P2' })],
    expect: { skipped: { T1: 'plan_inactive', T2: 'plan_inactive' } },
  },

  // --- 人工门与时段 ---------------------------------------------------------
  {
    name: '高敏感任务未过人工门记 gate_pending；已过门的照常预留',
    features: ABCD,
    tasks: [
      task('T1', 'A', { gate: 'pending', contract: { risk: 'high' } }),
      task('T2', 'B', { gate: 'passed', contract: { risk: 'high' } }),
      task('T3', 'C', { gate: 'pending' }),
      task('T4', 'D', { gate: 'none', contract: { risk: 'high' } }),
    ],
    expect: { reservations: ['T2'], skipped: { T1: 'gate_pending', T3: 'gate_pending', T4: 'gate_pending' } },
  },
  {
    name: '禁开时段内不预留，但照常晋升',
    params: { blackoutWindows: [{ from: '13:00', to: '15:00' }] },
    tasks: [task('T1', 'A'), task('T2', 'B', { status: 'pending', readySince: null })],
    expect: { promotions: ['T2'], skipped: { T1: 'blackout', T2: 'blackout' } },
  },
  {
    name: '禁开时段左闭右开：本地 14:00 不在 12:00–14:00 内',
    params: { blackoutWindows: [{ from: '12:00', to: '14:00' }] },
    tasks: [task('T1', 'A')],
    expect: { reservations: ['T1'] },
  },
  {
    name: '跨午夜的禁开时段：本地 23:30 落在 22:00–02:00 内',
    now: '2026-12-05T15:30:00.000Z',
    params: { blackoutWindows: [{ from: '22:00', to: '02:00' }] },
    tasks: [task('T1', 'A')],
    expect: { skipped: { T1: 'blackout' } },
  },
  {
    name: '跨午夜的禁开时段：本地 14:00 不受影响',
    params: { blackoutWindows: [{ from: '22:00', to: '02:00' }] },
    tasks: [task('T1', 'A')],
    expect: { reservations: ['T1'] },
  },
  {
    name: '时段按 utcOffsetMinutes 换算：UTC 06:00 在 UTC+0 是 06:00',
    params: { utcOffsetMinutes: 0, blackoutWindows: [{ from: '05:00', to: '07:00' }] },
    tasks: [task('T1', 'A')],
    expect: { skipped: { T1: 'blackout' } },
  },
  {
    name: '检查顺序：gate_pending 先于 blackout',
    params: { blackoutWindows: [{ from: '13:00', to: '15:00' }] },
    tasks: [task('T1', 'A', { gate: 'pending' })],
    expect: { skipped: { T1: 'gate_pending' } },
  },

  // --- Feature 串行与路径锁 -------------------------------------------------
  {
    name: '同一 Feature 有在途任务时记 feature_serial',
    tasks: [task('T0', 'A', { status: 'running' }), task('T1', 'A')],
    assignments: [assignment('X0', 'T0')],
    expect: { skipped: { T1: 'feature_serial' } },
  },
  {
    name: '同一 Feature 的任务在评审或待合并时也算在途',
    tasks: [task('T0', 'A', { status: 'merge_ready' }), task('T1', 'A')],
    assignments: [assignment('X0', 'T0')],
    expect: { skipped: { T1: 'feature_serial' } },
  },
  {
    name: '同一 Feature 本轮只预留一个',
    tasks: [task('T1', 'A'), task('T2', 'A')],
    expect: { reservations: ['T1'], skipped: { T2: 'feature_serial' } },
  },
  {
    name: '检查顺序：gate_pending 先于 feature_serial',
    tasks: [task('T0', 'A', { status: 'running' }), task('T1', 'A', { gate: 'pending' })],
    assignments: [assignment('X0', 'T0')],
    expect: { skipped: { T1: 'gate_pending' } },
  },
  {
    name: '写集合落在在途 assignment 锁住的目录里记 path_locked',
    tasks: [task('T0', 'B', { status: 'running' }), task('T1', 'A', { scope: ['src/core/scheduler.ts'] })],
    assignments: [assignment('X0', 'T0', { lockedPaths: ['src/core/'] })],
    expect: { skipped: { T1: 'path_locked' } },
  },
  {
    name: '同一文件也算相交',
    tasks: [task('T0', 'B', { status: 'running' }), task('T1', 'A', { scope: ['package.json'] })],
    assignments: [assignment('X0', 'T0', { lockedPaths: ['package.json'] })],
    expect: { skipped: { T1: 'path_locked' } },
  },
  {
    name: '不相交的写集合可以并行',
    tasks: [task('T0', 'B', { status: 'running' }), task('T1', 'A', { scope: ['src/core/router.ts'] })],
    assignments: [assignment('X0', 'T0', { lockedPaths: ['src/core/scheduler.ts', 'web/'] })],
    expect: { reservations: ['T1'] },
  },
  {
    name: '只读任务（inScope 为空）不受路径锁限制',
    tasks: [task('T0', 'B', { status: 'running' }), task('T1', 'A', { scope: [] })],
    assignments: [assignment('X0', 'T0', { lockedPaths: ['src/'] })],
    expect: { reservations: ['T1'] },
  },
  {
    name: '本轮已预留的写集合也上锁',
    tasks: [task('T1', 'A', { scope: ['web/src/app.tsx'] }), task('T2', 'B', { scope: ['web/'] })],
    expect: { reservations: ['T1'], skipped: { T2: 'path_locked' } },
  },
  {
    name: '已释放的 assignment 不再上锁',
    tasks: [task('T0', 'B', { status: 'done' }), task('T1', 'A', { scope: ['src/a.ts'] })],
    assignments: [assignment('X0', 'T0', { state: 'released', lockedPaths: ['src/'] })],
    expect: { reservations: ['T1'] },
  },
  {
    name: '检查顺序：feature_serial 先于 path_locked',
    tasks: [task('T0', 'A', { status: 'running' }), task('T1', 'A', { scope: ['src/a.ts'] })],
    assignments: [assignment('X0', 'T0', { lockedPaths: ['src/'] })],
    expect: { skipped: { T1: 'feature_serial' } },
  },

  // --- 槽位与排序 -----------------------------------------------------------
  {
    name: '未释放的 assignment 占满槽位时记 no_slot',
    params: { maxActiveTopics: 2 },
    features: ABCD,
    tasks: [task('T8', 'C', { status: 'running' }), task('T9', 'D', { status: 'dispatched' }), task('T1', 'A')],
    assignments: [assignment('X8', 'T8'), assignment('X9', 'T9', { state: 'dispatched' })],
    expect: { skipped: { T1: 'no_slot' } },
  },
  {
    name: '已释放的 assignment 不占槽位',
    params: { maxActiveTopics: 1 },
    tasks: [task('T0', 'B', { status: 'done' }), task('T1', 'A')],
    assignments: [assignment('X0', 'T0', { state: 'released' })],
    expect: { reservations: ['T1'] },
  },
  {
    name: '本轮预留也占槽位',
    params: { maxActiveTopics: 2 },
    features: ABCD,
    tasks: [task('T1', 'A'), task('T2', 'B'), task('T3', 'C')],
    expect: { reservations: ['T1', 'T2'], skipped: { T3: 'no_slot' } },
  },
  {
    name: '关键路径更长的任务先拿槽位（任务依赖）',
    params: { maxActiveTopics: 1 },
    features: ABCD,
    tasks: [task('T1', 'A'), task('T2', 'B'), task('T3', 'C', { status: 'pending', readySince: null, dependsOn: ['T2'] })],
    expect: { reservations: ['T2'], skipped: { T1: 'no_slot', T3: 'deps_unmet' } },
  },
  {
    name: '关键路径更长的任务先拿槽位（Feature 依赖）',
    params: { maxActiveTopics: 1 },
    features: [feature('A'), feature('B'), feature('C', { dependsOn: ['B'] })],
    tasks: [task('T1', 'A'), task('T2', 'B'), task('T3', 'C', { status: 'pending', readySince: null })],
    expect: { reservations: ['T2'], skipped: { T1: 'no_slot', T3: 'deps_unmet' } },
  },
  {
    name: '关键路径只数未完成的下游',
    params: { maxActiveTopics: 1 },
    features: ABCD,
    tasks: [
      task('T1', 'A'),
      task('T2', 'B'),
      task('T3', 'C', { status: 'cancelled', dependsOn: ['T2'] }),
    ],
    expect: { reservations: ['T1'], skipped: { T2: 'no_slot' } },
  },
  {
    name: '关键路径相同时计划优先级高的先',
    params: { maxActiveTopics: 1 },
    plans: [plan({ planId: 'P1', priority: 0 }), plan({ planId: 'P2', priority: 5 })],
    features: [feature('A'), feature('B', { planId: 'P2' })],
    tasks: [task('T1', 'A'), task('T2', 'B', { planId: 'P2' })],
    expect: { reservations: ['T2'], skipped: { T1: 'no_slot' } },
  },
  {
    name: '再相同时等得久的先',
    params: { maxActiveTopics: 1 },
    tasks: [task('T1', 'A', { readySince: '2026-12-05T05:30:00.000Z' }), task('T2', 'B', { readySince: '2026-12-05T04:00:00.000Z' })],
    expect: { reservations: ['T2'], skipped: { T1: 'no_slot' } },
  },
  {
    name: '本轮晋升的任务按 now 计等待时长',
    params: { maxActiveTopics: 1 },
    tasks: [task('T2', 'A'), task('T1', 'B', { status: 'pending', readySince: null })],
    expect: { promotions: ['T1'], reservations: ['T2'], skipped: { T1: 'no_slot' } },
  },
  {
    name: '全部相同时按 taskId 升序',
    params: { maxActiveTopics: 1 },
    tasks: [task('T2', 'A'), task('T1', 'B')],
    expect: { reservations: ['T1'], skipped: { T2: 'no_slot' } },
  },
  {
    name: '被路径锁挡住的高优先任务不占槽位，槽位顺延给下一个',
    params: { maxActiveTopics: 2 },
    features: ABCD,
    tasks: [
      task('T0', 'D', { status: 'running' }),
      task('T1', 'A', { scope: ['src/x.ts'] }),
      task('T2', 'B', { scope: ['src/y.ts'] }),
    ],
    assignments: [assignment('X0', 'T0', { lockedPaths: ['src/x.ts'] })],
    expect: { reservations: ['T2'], skipped: { T1: 'path_locked' } },
  },

  // --- 输出形状 -------------------------------------------------------------
  {
    name: '非 pending / ready 的任务不出现在输出里',
    features: ABCD,
    tasks: [
      task('T1', 'A', { status: 'blocked' }),
      task('T2', 'B', { status: 'done' }),
      task('T3', 'C', { status: 'cancelled' }),
      task('T4', 'D', { status: 'suspect' }),
    ],
    expect: {},
  },
]

for (const c of CASES) {
  test(`调度器：${c.name}`, ruleOptions('scheduler'), () => {
    const decision = scheduleRound({
      now: c.now ?? NOW,
      params: {
        maxActiveTopics: DEFAULT_RUN_PARAMS.maxActiveTopics,
        blackoutWindows: [],
        utcOffsetMinutes: 480,
        ...c.params,
      },
      plans: c.plans ?? [plan()],
      features: c.features ?? AB,
      tasks: c.tasks,
      assignments: c.assignments ?? [],
    })
    assert.deepEqual([...decision.promotions], [...(c.expect.promotions ?? [])], 'promotions')
    assert.deepEqual(
      decision.reservations.map((r) => r.taskId),
      [...(c.expect.reservations ?? [])],
      'reservations',
   )
    const expectedSkipped = Object.entries(c.expect.skipped ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([taskId, reason]) => ({ taskId, reason }))
    assert.deepEqual(
      decision.skipped.map((s) => ({ taskId: s.taskId, reason: s.reason })),
      expectedSkipped,
      'skipped',
   )
  })
}

test('调度器：预留带上 Feature 的主题和任务写集合', ruleOptions('scheduler'), () => {
  const decision = scheduleRound({
    now: NOW,
    params: { maxActiveTopics: 3, blackoutWindows: [], utcOffsetMinutes: 480 },
    plans: [plan()],
    features: [feature('A', { topicId: 'topic-a' }), feature('B')],
    tasks: [task('T1', 'A', { scope: ['src/a.ts'] }), task('T2', 'B', { scope: [] })],
    assignments: [],
  })
  assert.deepEqual(decision.reservations, [
    { taskId: 'T1', featureId: 'A', topicId: 'topic-a', lockedPaths: ['src/a.ts'] },
    { taskId: 'T2', featureId: 'B', topicId: null, lockedPaths: [] },
  ])
})

test('调度器：纯函数，不修改输入', ruleOptions('scheduler'), () => {
  const input                 = {
    now: NOW,
    params: { maxActiveTopics: 3, blackoutWindows: [], utcOffsetMinutes: 480 },
    plans: [plan()],
    features: AB,
    tasks: [task('T0', 'A', { status: 'done' }), task('T1', 'B', { status: 'pending', readySince: null, dependsOn: ['T0'] })],
    assignments: [],
  }
  const before = JSON.stringify(input)
  scheduleRound(input)
  scheduleRound(input)
  assert.equal(JSON.stringify(input), before)
})
