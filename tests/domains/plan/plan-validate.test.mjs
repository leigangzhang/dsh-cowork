/**
 * 计划草稿校验：表格驱动。规则正文见 src/domains/plan/plan-validate.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { validatePlanDraft } = await import('../../../src/domains/plan/index.ts')
const { PLAN_MAX_TASKS } = await import('../../../src/protocol/index.ts')
const { contract } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const EXISTING = new Set(['src/', 'src/a.ts', 'src/core/', 'src/core/x.ts', 'web/', 'package.json', 'docs/'])

function fd(featureId, overrides = {}) {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [], ...overrides }
}

function td(
  taskId       ,
  featureId       ,
  overrides                                                                                                                      = {},
)            {
  const { policiesRev: _ignored, ...c } = contract({
    inScope: overrides.scope ?? [],
    outOfScope: overrides.outOfScope ?? [],
    risk: overrides.risk ?? 'low',
  })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: overrides.dependsOn ?? [], contract: c }
}

const AB = [fd('A'), fd('B')]
const ABC = [fd('A'), fd('B'), fd('C')]

const CASES                  = [
  {
    name: '合法计划没有问题（新文件落在已有目录里不算缺失）',
    features: [fd('A', { ownedScope: ['src/'] }), fd('B', { ownedScope: ['web/'] })],
    tasks: [td('T1', 'A', { scope: ['src/a.ts'] }), td('T2', 'B', { dependsOn: ['T1'], scope: ['web/x.tsx'] })],
    expect: [],
  },

  // --- 结构 ------------------------------------------------------------------
  {
    name: '重复的 taskId',
    tasks: [td('T1', 'A'), td('T1', 'A')],
    expect: [['error', 'duplicate_id', ['T1']]],
  },
  {
    name: '重复的 featureId',
    features: [fd('A'), fd('A')],
    tasks: [td('T1', 'A')],
    expect: [['error', 'duplicate_id', []]],
  },
  {
    name: '任务指向不存在的 Feature',
    tasks: [td('T1', 'Z')],
    expect: [['error', 'unknown_feature', ['T1']]],
  },
  {
    name: '任务依赖不存在的任务',
    tasks: [td('T1', 'A', { dependsOn: ['T9'] })],
    expect: [['error', 'unknown_dependency', ['T1']]],
  },
  {
    name: 'Feature 依赖不存在的 Feature',
    features: [fd('A'), fd('B', { dependsOn: ['Z'] })],
    tasks: [td('T1', 'A')],
    expect: [['error', 'unknown_dependency', []]],
  },
  {
    name: '同类问题按 taskIds 首元素排序，空列表在前',
    features: [fd('A'), fd('B', { dependsOn: ['Z'] })],
    tasks: [td('T2', 'A', { dependsOn: ['T8'] }), td('T1', 'A', { dependsOn: ['T9'] })],
    expect: [
      ['error', 'unknown_dependency', []],
      ['error', 'unknown_dependency', ['T1']],
      ['error', 'unknown_dependency', ['T2']],
    ],
  },
  {
    name: '一个任务多个不存在的依赖只报一条',
    tasks: [td('T1', 'A', { dependsOn: ['T8', 'T9'] })],
    expect: [['error', 'unknown_dependency', ['T1']]],
  },

  // --- 环 --------------------------------------------------------------------
  {
    name: '两个任务互相依赖',
    tasks: [td('T1', 'A', { dependsOn: ['T2'] }), td('T2', 'B', { dependsOn: ['T1'] })],
    expect: [['error', 'cycle', ['T1', 'T2']]],
  },
  {
    name: '自依赖也是环',
    tasks: [td('T1', 'A', { dependsOn: ['T1'] })],
    expect: [['error', 'cycle', ['T1']]],
  },
  {
    name: '只列出环上的任务，不列依赖环的下游',
    features: ABC,
    tasks: [
      td('T1', 'A', { dependsOn: ['T2'] }),
      td('T2', 'B', { dependsOn: ['T1'] }),
      td('T3', 'C', { dependsOn: ['T1'] }),
    ],
    expect: [['error', 'cycle', ['T1', 'T2']]],
  },
  {
    name: 'Feature 依赖展开后成环',
    features: [fd('A', { dependsOn: ['B'] }), fd('B')],
    tasks: [td('T1', 'A'), td('T2', 'B', { dependsOn: ['T1'] })],
    expect: [['error', 'cycle', ['T1', 'T2']]],
  },
  {
    name: '两个独立的环合成一条',
    features: [fd('A'), fd('B'), fd('C'), fd('D')],
    tasks: [
      td('T1', 'A', { dependsOn: ['T2'] }),
      td('T2', 'B', { dependsOn: ['T1'] }),
      td('T3', 'C', { dependsOn: ['T4'] }),
      td('T4', 'D', { dependsOn: ['T3'] }),
    ],
    expect: [['error', 'cycle', ['T1', 'T2', 'T3', 'T4']]],
  },

  // --- 路径 ------------------------------------------------------------------
  {
    name: 'inScope 含 glob（不再查是否存在）',
    tasks: [td('T1', 'A', { scope: ['src/**/*.ts'] })],
    expect: [['error', 'glob_in_scope', ['T1']]],
  },
  {
    name: 'outOfScope 含 glob',
    tasks: [td('T1', 'A', { outOfScope: ['web/*'] })],
    expect: [['error', 'glob_in_scope', ['T1']]],
  },
  {
    name: 'Feature ownedScope 含 glob',
    features: [fd('A', { ownedScope: ['src/[ab].ts'] })],
    tasks: [td('T1', 'A')],
    expect: [['error', 'glob_in_scope', []]],
  },
  {
    name: '路径和父目录都不存在：path_missing',
    tasks: [td('T1', 'A', { scope: ['lib/x.ts'] })],
    expect: [['warning', 'path_missing', ['T1']]],
  },
  {
    name: '目录路径只看自己',
    tasks: [td('T1', 'A', { scope: ['src/new/'] })],
    expect: [['warning', 'path_missing', ['T1']]],
  },
  {
    name: '根目录下的新文件不算缺失',
    tasks: [td('T1', 'A', { scope: ['NEW.md'] })],
    expect: [],
  },
  {
    name: '一个任务多个缺失路径只报一条',
    tasks: [td('T1', 'A', { scope: ['lib/x.ts', 'lib/y.ts'] })],
    expect: [['warning', 'path_missing', ['T1']]],
  },

  // --- 任务数 ----------------------------------------------------------------
  {
    name: `任务数超过 ${PLAN_MAX_TASKS}`,
    tasks: Array.from({ length: PLAN_MAX_TASKS + 1 }, (_, i) => td(`T${String(i).padStart(2, '0')}`, 'A')),
    expect: [['error', 'too_many_tasks', []]],
  },
  {
    name: `任务数正好 ${PLAN_MAX_TASKS} 没问题`,
    tasks: Array.from({ length: PLAN_MAX_TASKS }, (_, i) => td(`T${String(i).padStart(2, '0')}`, 'A')),
    expect: [],
  },

  // --- 写集合重叠 ------------------------------------------------------------
  {
    name: '可能并行的两个任务写集合相交',
    tasks: [td('T1', 'A', { scope: ['src/a.ts'] }), td('T2', 'B', { scope: ['src/'] })],
    expect: [['warning', 'scope_overlap', ['T1', 'T2']]],
  },
  {
    name: '有直接依赖的任务不算并行',
    tasks: [td('T1', 'A', { scope: ['src/a.ts'] }), td('T2', 'B', { dependsOn: ['T1'], scope: ['src/'] })],
    expect: [],
  },
  {
    name: '间接依赖也不算并行',
    features: ABC,
    tasks: [
      td('T1', 'A', { scope: ['src/a.ts'] }),
      td('T2', 'B', { dependsOn: ['T1'] }),
      td('T3', 'C', { dependsOn: ['T2'], scope: ['src/a.ts'] }),
    ],
    expect: [],
  },
  {
    name: '经 Feature 依赖可达也不算并行',
    features: [fd('A'), fd('B', { dependsOn: ['A'] })],
    tasks: [td('T1', 'A', { scope: ['src/a.ts'] }), td('T2', 'B', { scope: ['src/a.ts'] })],
    expect: [],
  },
  {
    name: '同一 Feature 内本来串行，不算',
    tasks: [td('T1', 'A', { scope: ['src/a.ts'] }), td('T2', 'A', { scope: ['src/a.ts'] })],
    expect: [],
  },
  {
    name: '只读任务不算重叠',
    tasks: [td('T1', 'A', { scope: [] }), td('T2', 'B', { scope: ['src/'] })],
    expect: [],
  },
  {
    name: '多对重叠各报一条，按首个 taskId 排序',
    features: ABC,
    tasks: [td('T3', 'C', { scope: ['src/'] }), td('T1', 'A', { scope: ['src/a.ts'] }), td('T2', 'B', { scope: ['src/core/x.ts'] })],
    expect: [
      ['warning', 'scope_overlap', ['T1', 'T3']],
      ['warning', 'scope_overlap', ['T2', 'T3']],
    ],
  },

  // --- 高敏感与排序 ----------------------------------------------------------
  {
    name: '高敏感任务提示人工门',
    tasks: [td('T1', 'A', { risk: 'high' })],
    expect: [['warning', 'high_risk_gate', ['T1']]],
  },
  {
    name: '多类问题按固定顺序输出',
    features: AB,
    tasks: [
      td('T4', 'B', { scope: ['src/'] }),
      td('T3', 'A', { scope: ['src/a.ts'], risk: 'high' }),
      td('T1', 'Z'),
    ],
    expect: [
      ['error', 'unknown_feature', ['T1']],
      ['warning', 'scope_overlap', ['T3', 'T4']],
      ['warning', 'high_risk_gate', ['T3']],
    ],
  },
]

for (const c of CASES) {
  test(`计划校验：${c.name}`, ruleOptions('plan-validate'), () => {
    const issues = validatePlanDraft(
      { goal: '测试', features: c.features ?? AB, tasks: c.tasks },
      { pathExists: (path) => EXISTING.has(path) },
   )
    assert.deepEqual(
      issues.map((issue) => [issue.severity, issue.code, [...issue.taskIds]]),
      c.expect.map(([severity, code, taskIds]) => [severity, code, [...taskIds]]),
   )
    for (const issue of issues) assert.ok(issue.message.length > 0, '每条问题都要有 message')
  })
}
