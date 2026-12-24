/**
 * 合并许可（P5）：表格驱动。规则正文见 src/domains/plan/merge-permit.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { mergePermit } = await import('../../../src/domains/plan/index.ts')
const { contract, feature, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const CHECK = 'npm run check:repo-rules'

function request(overrides = {}) {
  return {
    task: task('T1', 'A', { status: 'merge_ready', contract: contract({ inScope: ['src/a/'] }) }),
    feature: feature('A', { ownedScope: ['src/a/'] }),
    head: 'h1',
    changedPaths: ['src/a/x.ts'],
    gates: [{ command: CHECK, exitCode: 0 }],
    requiredGates: [CHECK],
    review: { head: 'h1', verdict: 'pass' },
    otherFeatures: [
      { featureId: 'A', ownedScope: ['src/a/'] },
      { featureId: 'B', ownedScope: ['src/b/'] },
      { featureId: 'C', ownedScope: ['docs/'] },
    ],
    inFlight: [
      { taskId: 'T2', featureId: 'A', lockedPaths: ['src/a/'] },
      { taskId: 'T9', featureId: 'B', lockedPaths: ['src/b/y.ts'] },
      { taskId: 'T8', featureId: 'D', lockedPaths: ['web/'] },
    ],
    ...overrides,
  }
}

const MERGE = { kind: 'merge', reasons: [], crossTopic: null }

const CASES = [
  { name: '范围内、门禁全绿、head 评审 pass、低敏感：自行合并', request: request(), expect: MERGE },
  {
    name: '本 Feature 自己的在途锁不算跨主题',
    request: request({ changedPaths: ['src/a/x.ts', 'src/a/y.ts'] }),
    expect: MERGE,
  },
  {
    name: '没有改动路径：照常合并',
    request: request({ changedPaths: [] }),
    expect: MERGE,
  },
  {
    name: '没有 HEAD：退回主题',
    request: request({ head: null }),
    expect: { kind: 'fix', reasons: ['no_head', 'review_missing'], crossTopic: null },
  },
  {
    name: '门禁没跑：gates_missing',
    request: request({ gates: [] }),
    expect: { kind: 'fix', reasons: ['gates_missing'], crossTopic: null },
  },
  {
    name: '门禁失败（不在必需列表里的也算）：gates_failed',
    request: request({ gates: [{ command: CHECK, exitCode: 0 }, { command: 'npm run e2e', exitCode: 1 }] }),
    expect: { kind: 'fix', reasons: ['gates_failed'], crossTopic: null },
  },
  {
    name: '必需门禁失败：gates_failed（不算 missing）',
    request: request({ gates: [{ command: CHECK, exitCode: 2 }] }),
    expect: { kind: 'fix', reasons: ['gates_failed'], crossTopic: null },
  },
  {
    name: '评审针对旧 HEAD：review_missing',
    request: request({ review: { head: 'h0', verdict: 'pass' } }),
    expect: { kind: 'fix', reasons: ['review_missing'], crossTopic: null },
  },
  {
    name: '评审不是 pass：review_not_pass',
    request: request({ review: { head: 'h1', verdict: 'needs_revision' } }),
    expect: { kind: 'fix', reasons: ['review_not_pass'], crossTopic: null },
  },
  {
    name: 'reviewPolicy = none：不看评审',
    request: request({
      task: task('T1', 'A', { contract: contract({ reviewPolicy: 'none' }) }),
      review: null,
    }),
    expect: MERGE,
  },
  {
    name: '越界到没人拥有的路径：上报 master，没有跨主题',
    request: request({ changedPaths: ['src/a/x.ts', 'scripts/build.mjs'] }),
    expect: { kind: 'escalate', target: 'master', reasons: ['out_of_scope'], crossTopic: null },
  },
  {
    name: '越界到其他 Feature 的范围、对方没有在途任务：建议排序',
    request: request({ changedPaths: ['docs/guide.md', 'src/a/x.ts'] }),
    expect: {
      kind: 'escalate',
      target: 'master',
      reasons: ['out_of_scope', 'cross_topic'],
      crossTopic: { paths: ['docs/guide.md'], featureIds: ['C'], taskIds: [], suggestion: 'sequence' },
    },
  },
  {
    name: '越界到对方在途任务的锁：建议集成任务',
    request: request({ changedPaths: ['src/b/y.ts', 'web/app.tsx', 'docs/x.md'] }),
    expect: {
      kind: 'escalate',
      target: 'master',
      reasons: ['out_of_scope', 'cross_topic'],
      crossTopic: { paths: ['src/b/y.ts', 'web/app.tsx', 'docs/x.md'], featureIds: ['B', 'C', 'D'], taskIds: ['T9', 'T8'], suggestion: 'integration' },
    },
  },
  {
    name: '高敏感：上报用户',
    request: request({ task: task('T1', 'A', { contract: contract({ risk: 'high' }), gate: 'passed' }) }),
    expect: { kind: 'escalate', target: 'user', reasons: ['high_risk'], crossTopic: null },
  },
  {
    name: '高敏感又有门禁问题：仍上报用户，原因全带上',
    request: request({ task: task('T1', 'A', { contract: contract({ risk: 'high' }) }), gates: [] }),
    expect: { kind: 'escalate', target: 'user', reasons: ['gates_missing', 'high_risk'], crossTopic: null },
  },
  {
    name: '越界优先于高敏感：上报 master',
    request: request({ task: task('T1', 'A', { contract: contract({ risk: 'high' }) }), changedPaths: ['package.json'] }),
    expect: { kind: 'escalate', target: 'master', reasons: ['out_of_scope', 'high_risk'], crossTopic: null },
  },
]

for (const c of CASES) {
  test(`合并许可：${c.name}`, ruleOptions('merge-permit'), () => {
    assert.deepEqual(mergePermit(c.request), c.expect)
  })
}
