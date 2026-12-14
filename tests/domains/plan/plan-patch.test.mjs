/**
 * 补丁计算（P5）：表格驱动。规则正文见 src/domains/plan/plan-patch.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 *
 * 基础计划 P1（rev 3，active，autonomy auto，policiesRev 2）：
 *   Feature A：T1 done → T2 ready（依赖 T1）→ T3 pending（依赖 T2）
 *   Feature B：T4 running（assignment X4 running）→ T5 pending（依赖 T4）
 *   T7 已取消（Feature A，无依赖）
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { planPatch } = await import('../../../src/domains/plan/index.ts')

const { assignment, contract, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

function basePlan(overrides = {}) {
  return plan({ rev: 3, status: 'active', autonomy: 'auto', policiesRev: 2, ...overrides })
}

function pending(taskId, featureId, dependsOn = []) {
  return task(taskId, featureId, { status: 'pending', readySince: null, dependsOn })
}

const FEATURES = [feature('A'), feature('B')]

function baseTasks(overrides = {}) {
  const tasks = [
    task('T1', 'A', { status: 'done' }),
    task('T2', 'A', { dependsOn: ['T1'] }),
    pending('T3', 'A', ['T2']),
    task('T4', 'B', { status: 'running', attempts: 1 }),
    pending('T5', 'B', ['T4']),
    task('T7', 'A', { status: 'cancelled', readySince: null }),
  ]
  return tasks.map((t) => ({ ...t, ...(overrides[t.taskId] ?? {}) }))
}

function input(overrides = {}) {
  return {
    plan: basePlan(),
    features: FEATURES,
    tasks: baseTasks(),
    assignments: [
      assignment('X1', 'T1', { state: 'released', releasedAt: '2026-12-05T05:50:00.000Z' }),
      assignment('X4', 'T4'),
    ],
    takenIds: new Set(['X9', 'FX']),
    replans: 0,
    ...overrides,
  }
}

function td(taskId, featureId, dependsOn = [], risk = 'low') {
  const { policiesRev: _ignored, ...c } = contract({ risk })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn, contract: c }
}

/** 新任务在补丁后的样子（第三节）。 */
function created(draft          , toRev = 4, policiesRev = 2)       {
  return {
    ...draft,
    planId: 'P1',
    contract: { ...draft.contract, policiesRev },
    status: 'pending',
    gate: draft.contract.risk === 'high' ? 'pending' : 'none',
    attempts: 0,
    planRev: toRev,
    readySince: null,
    documentId: null,
  }
}

/** 原有任务内容变化后的样子：状态保持，planRev = toRev。 */
function changed(original     , fields              , toRev = 4)       {
  return { ...original, ...fields, planRev: toRev }
}

function byId(taskId       , tasks                  = baseTasks())       {
  const found = tasks.find((t) => t.taskId === taskId)
  if (found === undefined) throw new Error(taskId)
  return found
}

function tr(taskId       , from           , to           ) {
  return { taskId, from, to, cause: 'patch_applied'          }
}

                           

function ok(fields                     )              {
  return {
    toRev: 4,
    features: [],
    tasks: [],
    transitions: [],
    releases: [],
    cancelledTaskIds: [],
    approvalReasons: [],
    needsApproval: false,
    ...fields,
  }
}

const T6 = td('T6', 'B', ['T5'])
const T2a = td('T2a', 'A', ['T1'])
const T2b = td('T2b', 'A', ['T2a'])
const M = td('M', 'A', ['T1'])

const CASES                  = [
  // 一、整份拒绝
  {
    name: 'baseRev 不是当前版本：stale_rev，整份拒绝',
    baseRev: 2,
    ops: [{ op: 'add', tasks: [T6] }],
    issues: [['error', 'stale_rev', []]],
    result: null,
  },
  {
    name: '计划已完成：plan_closed，整份拒绝',
    input: input({ plan: basePlan({ status: 'done' }) }),
    ops: [{ op: 'add', tasks: [T6] }],
    issues: [['error', 'plan_closed', []]],
    result: null,
  },
  {
    name: '版本过期优先于计划已结束',
    baseRev: 1,
    input: input({ plan: basePlan({ status: 'cancelled' }) }),
    ops: [],
    issues: [['error', 'stale_rev', []]],
    result: null,
  },

  // 二、add
  {
    name: 'add 新任务：pending、policiesRev 取计划的、planRev = toRev，无转换',
    ops: [{ op: 'add', tasks: [T6] }],
    issues: [],
    result: ok({ tasks: [created(T6)] }),
  },
  {
    name: 'add 新 Feature 与其任务',
    ops: [
      {
        op: 'add',
        features: [{ featureId: 'C', title: 'Feature C', dependsOn: ['A'], ownedScope: [] }],
        tasks: [td('T8', 'C')],
      },
    ],
    issues: [],
    result: ok({
      features: [{ featureId: 'C', planId: 'P1', title: 'Feature C', dependsOn: ['A'], topicId: null, ownedScope: [], status: 'pending' }],
      tasks: [created(td('T8', 'C'))],
    }),
  },
  {
    name: 'add 的 id 与本计划（含已取消）或其他计划重复：duplicate_id',
    ops: [{ op: 'add', features: [{ featureId: 'FX', title: 'x', dependsOn: [], ownedScope: [] }], tasks: [td('T2', 'A'), td('T7', 'A'), td('X9', 'A'), td('T6', 'B')] }],
    issues: [
      ['error', 'duplicate_id', []],
      ['error', 'duplicate_id', ['T2']],
      ['error', 'duplicate_id', ['T7']],
      ['error', 'duplicate_id', ['X9']],
    ],
    result: null,
  },
  {
    name: 'add 同一补丁里重复的新 id',
    ops: [{ op: 'add', tasks: [T6] }, { op: 'add', tasks: [T6] }],
    issues: [['error', 'duplicate_id', ['T6']]],
    result: null,
  },
  {
    name: 'add 高风险任务：gate pending，high_risk_gate 提醒保留',
    ops: [{ op: 'add', tasks: [td('T6', 'B', [], 'high')] }],
    issues: [['warning', 'high_risk_gate', ['T6']]],
    result: ok({ tasks: [created(td('T6', 'B', [], 'high'))] }),
  },
  {
    name: '提醒只保留涉及新增或变化任务的（原有高风险任务的不再报）',
    input: input({ tasks: baseTasks({ T2: { contract: contract({ risk: 'high' }), gate: 'passed' } }) }),
    ops: [{ op: 'add', tasks: [T6] }],
    issues: [],
    result: ok({ tasks: [created(T6)] }),
  },

  // 二、cancel
  {
    name: 'cancel 未开工任务',
    ops: [{ op: 'cancel', taskIds: ['T3'], reason: '不需要了' }],
    issues: [],
    result: ok({ transitions: [tr('T3', 'pending', 'cancelled')], cancelledTaskIds: ['T3'] }),
  },
  {
    name: 'cancel 在跑任务而依赖它的任务没处理：cancelled_dependency',
    ops: [{ op: 'cancel', taskIds: ['T4'], reason: '' }],
    issues: [['error', 'cancelled_dependency', ['T5']]],
    result: null,
  },
  {
    name: 'cancel 在跑任务连同下游：释放 assignment',
    ops: [{ op: 'cancel', taskIds: ['T4', 'T5'], reason: '' }],
    issues: [],
    result: ok({
      transitions: [tr('T4', 'running', 'cancelled'), tr('T5', 'pending', 'cancelled')],
      releases: [{ assignmentId: 'X4', reason: 'cancelled' }],
      cancelledTaskIds: ['T4', 'T5'],
    }),
  },
  {
    name: 'cancel 已完成或不存在的任务：task_locked、unknown_task',
    ops: [{ op: 'cancel', taskIds: ['T9', 'T1'], reason: '' }],
    issues: [
      ['error', 'unknown_task', ['T9']],
      ['error', 'task_locked', ['T1']],
    ],
    result: null,
  },

  // 二、split
  {
    name: 'split：原任务取消，下游的依赖改成全部拆出的任务',
    ops: [{ op: 'split', taskId: 'T2', into: [T2a, T2b] }],
    issues: [],
    result: ok({
      tasks: [changed(byId('T3'), { dependsOn: ['T2a', 'T2b'] }), created(T2a), created(T2b)],
      transitions: [tr('T2', 'ready', 'cancelled')],
      cancelledTaskIds: ['T2'],
    }),
  },
  {
    name: 'split 在跑任务：task_locked',
    ops: [{ op: 'split', taskId: 'T4', into: [td('T4a', 'B')] }],
    issues: [['error', 'task_locked', ['T4']]],
    result: null,
  },
  {
    name: 'split 的 into 有重复 id：整个操作跳过',
    ops: [{ op: 'split', taskId: 'T3', into: [td('T3a', 'A', ['T2']), td('T1', 'A')] }],
    issues: [['error', 'duplicate_id', ['T1']]],
    result: null,
  },

  // 二、merge
  {
    name: 'merge：原任务取消，下游依赖替换并去重',
    input: input({ tasks: baseTasks({ T5: { dependsOn: ['T2', 'T4', 'T3'] } }) }),
    ops: [{ op: 'merge', taskIds: ['T2', 'T3'], into: M }],
    issues: [],
    result: ok({
      tasks: [changed(byId('T5', baseTasks({ T5: { dependsOn: ['T2', 'T4', 'T3'] } })), { dependsOn: ['M', 'T4'] }), created(M)],
      transitions: [tr('T2', 'ready', 'cancelled'), tr('T3', 'pending', 'cancelled')],
      cancelledTaskIds: ['T2', 'T3'],
    }),
  },
  {
    name: 'merge 含在跑任务：task_locked，整个操作跳过',
    ops: [{ op: 'merge', taskIds: ['T3', 'T4'], into: td('M', 'A') }],
    issues: [['error', 'task_locked', ['T4']]],
    result: null,
  },

  // 二、reorder / reassign / updateContract
  {
    name: 'reorder 让 ready 任务多了未完成的前驱：回到 pending',
    ops: [{ op: 'reorder', taskId: 'T2', dependsOn: ['T1', 'T4'] }],
    issues: [],
    result: ok({
      tasks: [changed(byId('T2'), { dependsOn: ['T1', 'T4'] })],
      transitions: [tr('T2', 'ready', 'pending')],
    }),
  },
  {
    name: 'reorder 成环：cycle',
    ops: [{ op: 'reorder', taskId: 'T2', dependsOn: ['T3'] }],
    issues: [['error', 'cycle', ['T2', 'T3']]],
    result: null,
  },
  {
    name: 'reorder 到不存在的任务：unknown_dependency',
    ops: [{ op: 'reorder', taskId: 'T3', dependsOn: ['T2', 'T99'] }],
    issues: [['error', 'unknown_dependency', ['T3']]],
    result: null,
  },
  {
    name: 'reorder 到补丁前就取消的任务：cancelled_dependency',
    ops: [{ op: 'reorder', taskId: 'T3', dependsOn: ['T7'] }],
    issues: [['error', 'cancelled_dependency', ['T3']]],
    result: null,
  },
  {
    name: 'reassign 到不存在的 Feature：unknown_feature',
    ops: [{ op: 'reassign', taskId: 'T3', featureId: 'Z' }],
    issues: [['error', 'unknown_feature', ['T3']]],
    result: null,
  },
  {
    name: 'reassign 到另一个 Feature',
    ops: [{ op: 'reassign', taskId: 'T3', featureId: 'B' }],
    issues: [],
    result: ok({ tasks: [changed(byId('T3'), { featureId: 'B' })] }),
  },
  {
    name: 'updateContract 改成高风险：gate pending；auto-low 需要批准',
    input: input({ plan: basePlan({ autonomy: 'auto-low' }) }),
    ops: [{ op: 'updateContract', taskId: 'T3', contract: { risk: 'high', objective: '改目标' } }],
    issues: [['warning', 'high_risk_gate', ['T3']]],
    result: ok({
      tasks: [changed(byId('T3'), { gate: 'pending', contract: { ...byId('T3').contract, risk: 'high', objective: '改目标' } })],
      approvalReasons: ['high_risk'],
      needsApproval: true,
    }),
  },
  {
    name: 'updateContract 改回低风险：pending 的门撤掉，passed 的不动',
    input: input({
      tasks: baseTasks({
        T2: { contract: contract({ risk: 'high' }), gate: 'passed' },
        T3: { contract: contract({ risk: 'high' }), gate: 'pending' },
      }),
    }),
    ops: [
      { op: 'updateContract', taskId: 'T2', contract: { risk: 'low' } },
      { op: 'updateContract', taskId: 'T3', contract: { risk: 'low' } },
    ],
    issues: [],
    result: ok({
      tasks: [
        { ...task('T2', 'A', { dependsOn: ['T1'], gate: 'passed' }), planRev: 4 },
        { ...pending('T3', 'A', ['T2']), planRev: 4 },
      ],
    }),
  },
  {
    name: 'updateContract 在跑任务：task_locked',
    ops: [{ op: 'updateContract', taskId: 'T4', contract: { objective: 'x' } }],
    issues: [['error', 'task_locked', ['T4']]],
    result: null,
  },
  {
    name: '同一补丁里先取消再改：后一个操作 task_locked',
    ops: [
      { op: 'cancel', taskIds: ['T3'], reason: '' },
      { op: 'reorder', taskId: 'T3', dependsOn: [] },
    ],
    issues: [['error', 'task_locked', ['T3']]],
    result: null,
  },
  {
    name: '多个错误按类别排序：unknown_task → task_locked → cycle',
    ops: [
      { op: 'reorder', taskId: 'T2', dependsOn: ['T3'] },
      { op: 'cancel', taskIds: ['T1'], reason: '' },
      { op: 'reassign', taskId: 'T0', featureId: 'A' },
    ],
    issues: [
      ['error', 'unknown_task', ['T0']],
      ['error', 'task_locked', ['T1']],
      ['error', 'cycle', ['T2', 'T3']],
    ],
    result: null,
  },

  // 五、replanning 任务回到 pending
  {
    name: '补丁应用后 replanning 任务回到 pending',
    input: input({ tasks: baseTasks({ T3: { status: 'replanning' } }) }),
    ops: [{ op: 'add', tasks: [T6] }],
    issues: [],
    result: ok({ tasks: [created(T6)], transitions: [tr('T3', 'replanning', 'pending')] }),
  },

  // 五、批准
  {
    name: 'manual 且补丁数到了预算：manual + replan_budget',
    input: input({ plan: basePlan({ autonomy: 'manual' }), replans: 5 }),
    ops: [{ op: 'add', tasks: [T6] }],
    issues: [],
    result: ok({ tasks: [created(T6)], approvalReasons: ['manual', 'replan_budget'], needsApproval: true }),
  },
  {
    name: 'auto 只看预算：取消在跑任务、高风险都不需要批准',
    ops: [
      { op: 'cancel', taskIds: ['T4', 'T5'], reason: '' },
      { op: 'add', tasks: [td('T6', 'A', [], 'high')] },
    ],
    issues: [['warning', 'high_risk_gate', ['T6']]],
    result: ok({
      tasks: [created(td('T6', 'A', [], 'high'))],
      transitions: [tr('T4', 'running', 'cancelled'), tr('T5', 'pending', 'cancelled')],
      releases: [{ assignmentId: 'X4', reason: 'cancelled' }],
      cancelledTaskIds: ['T4', 'T5'],
    }),
  },
  {
    name: 'auto-low 取消在跑任务：cancels_active',
    input: input({ plan: basePlan({ autonomy: 'auto-low' }) }),
    ops: [{ op: 'cancel', taskIds: ['T4', 'T5'], reason: '' }],
    issues: [],
    result: ok({
      transitions: [tr('T4', 'running', 'cancelled'), tr('T5', 'pending', 'cancelled')],
      releases: [{ assignmentId: 'X4', reason: 'cancelled' }],
      cancelledTaskIds: ['T4', 'T5'],
      approvalReasons: ['cancels_active'],
      needsApproval: true,
    }),
  },
  {
    name: 'auto-low 只取消未开工任务、低风险：不需要批准',
    input: input({ plan: basePlan({ autonomy: 'auto-low' }) }),
    ops: [{ op: 'cancel', taskIds: ['T3'], reason: '' }],
    issues: [],
    result: ok({ transitions: [tr('T3', 'pending', 'cancelled')], cancelledTaskIds: ['T3'] }),
  },
  {
    name: '草稿计划：manual 也不需要批准',
    input: input({ plan: basePlan({ status: 'draft', autonomy: 'manual'             }), replans: 9 }),
    ops: [{ op: 'add', tasks: [T6] }],
    issues: [],
    result: ok({ tasks: [created(T6)] }),
  },
]

for (const c of CASES) {
  test(`补丁计算：${c.name}`, ruleOptions('plan-patch'), () => {
    const i = c.input ?? input()
    const outcome = planPatch(i, { planId: 'P1', baseRev: c.baseRev ?? i.plan.rev, reason: '测试', ops: c.ops }, { pathExists: () => true })
    if (c.issues !== undefined) {
      assert.deepEqual(
        outcome.issues.map((issue) => [issue.severity, issue.code, [...issue.taskIds]]),
        c.issues.map(([severity, code, taskIds]) => [severity, code, [...taskIds]]),
     )
    }
    for (const issue of outcome.issues) assert.ok(issue.message.length > 0, '每条问题都要有 message')
    if (c.result !== undefined) assert.deepEqual(outcome.result, c.result)
  })
}
