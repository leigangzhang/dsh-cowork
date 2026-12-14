/**
 * 活动流（P6 补充，模块 activity）。规则正文见 src/domains/document/activity.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { activityEntries, EMPTY_DOCUMENTS } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { assignment, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('activity')
const T0 = Date.parse('2026-12-05T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const ev = (seq, type, payload, actor = 'plugin') =>
  ({ seq, at: at(seq), projectId: 'proj', type, actor, payload })

const ITEM = {
  documentId: 'W1',
  planId: 'P1',
  taskId: 'T2',
  title: '导出说明',
  path: 'docs/export.md',
  kind: 'markdown',
  text: '# 导出\n',
  revision: 1,
  createdAt: at(0),
  updatedAt: at(0),
}

const PROPOSAL = {
  proposalId: 'PR1',
  planId: 'P1',
  patch: { planId: 'P1', baseRev: 2, reason: 'T3 并入 T2', ops: [] },
  features: [],
  tasks: [],
  cancelledTaskIds: ['T3'],
  approvalReasons: [],
  issues: [],
  inboxItemId: 'IN1',
  status: 'applied',
  createdAt: at(0),
  resolvedAt: at(0),
}

function ctx() {
  const tasks = [task('T2', 'A', { title: '导出 API' }), task('T3', 'A', { title: '分页' })]
  return {
    plans: {
      ...EMPTY_PROJECTION,
      tasks: new Map(tasks.map((t) => [t.taskId, t])),
      assignments: new Map([
        ['AS1', assignment('AS1', 'T2')],
        ['AS2', assignment('AS2', 'T3')],
      ]),
      proposals: new Map([['PR1', PROPOSAL]]),
    },
    documents: { ...EMPTY_DOCUMENTS, items: new Map([['W1', ITEM]]) },
  }
}

const entry = (e) => ({
  planId: null,
  taskId: null,
  target: null,
  ...e,
})

test('activityEntries：计划、规则、主题、合并、资料，按 seq 降序', opts, () => {
  const events = [
    ev(1, 'plan.created', { plan: plan({ goal: '导出功能' }), features: [], tasks: [task('T2', 'A'), task('T3', 'A')] }, 'master'),
    ev(2, 'plan.status_changed', { planId: 'P1', rev: 1, from: 'draft', to: 'active', reason: '你批准' }, 'user'),
    ev(3, 'assignment.dispatched', { assignmentId: 'AS1', topicId: 'tp', sessionId: 's1', route: 'create', sessionTokens: null }),
    ev(4, 'assignment.dispatched', { assignmentId: 'AS2', topicId: 'tp', sessionId: 's2', route: 'reuse', sessionTokens: null }),
    ev(5, 'plan.patch_proposed', { proposal: { ...PROPOSAL, status: 'open', resolvedAt: null } }, 'planner'),
    ev(6, 'plan.patched', { planId: 'P1', fromRev: 2, toRev: 3, patch: PROPOSAL.patch, features: [], tasks: [] }, 'user'),
    ev(7, 'plan.patch_resolved', { proposalId: 'PR1', status: 'applied', toRev: 3 }, 'user'),
    ev(8, 'plan.policy_changed', {
      planId: 'P1', rev: 4, policiesRev: 2, added: { policyId: 'pol', text: '子代理一律用 flash', enforcedBy: null, createdAt: at(8) }, removedPolicyId: null,
    }, 'master'),
    ev(9, 'document.created', { item: ITEM }, 'topic'),
    ev(10, 'suggestion.proposed', { suggestion: { documentId: 'W1', rationale: '补一句 BOM 说明' } }, 'topic'),
    ev(11, 'task.status_changed', { taskId: 'T3', from: 'in_review', to: 'blocked', cause: 'blocker', note: '缺接口文档' }, 'topic'),
    ev(12, 'task.status_changed', { taskId: 'T2', from: 'merge_ready', to: 'done', cause: 'merged', note: null }, 'topic'),
    ev(13, 'task.status_changed', { taskId: 'T3', from: 'reported', to: 'done', cause: 'accepted', note: null }, 'plugin'),
    ev(14, 'task.status_changed', { taskId: 'T3', from: 'ready', to: 'reserved', cause: 'scheduled', note: null }, 'plugin'),
    ev(15, 'document.confirmed', { documentId: 'W1', revision: 1 }, 'user'),
    ev(16, 'studio.asset_added', {
      asset: { assetId: 'A1', role: 'input', source: 'upload', title: '竞品导出流程.png', location: 'uploads/a.png', sessionId: null, taskId: null, createdAt: at(16) },
    }, 'user'),
    ev(17, 'timer.cleared', { timerId: 'x' }),
  ]
  assert.deepEqual(activityEntries(events, ctx()), [
    entry({ seq: 16, at: at(16), category: 'asset', label: '资料 · 输入', text: '竞品导出流程.png', detail: '你 · 未绑定', target: { kind: 'asset', assetId: 'A1' } }),
    entry({ seq: 15, at: at(15), category: 'asset', label: '资料 · 确认', text: '导出说明 已确认，r1', detail: '你', planId: 'P1', taskId: 'T2', target: { kind: 'document', documentId: 'W1' } }),
    entry({ seq: 13, at: at(13), category: 'topic', label: '主题', text: 'T3 分页 完成', detail: '调度器', planId: 'P1', taskId: 'T3' }),
    entry({ seq: 12, at: at(12), category: 'merge', label: '合并', text: 'T2 导出 API 已合并', detail: '主题', planId: 'P1', taskId: 'T2' }),
    entry({ seq: 11, at: at(11), category: 'topic', label: '主题', text: 'T3 分页 受阻', detail: '主题 · 缺接口文档', planId: 'P1', taskId: 'T3' }),
    entry({ seq: 10, at: at(10), category: 'asset', label: '资料 · 建议', text: '导出说明 有新建议', detail: '主题 · 补一句 BOM 说明', planId: 'P1', taskId: 'T2', target: { kind: 'document', documentId: 'W1' } }),
    entry({ seq: 9, at: at(9), category: 'asset', label: '资料 · 工作项', text: '导出说明', detail: '主题 · 新工作项', planId: 'P1', taskId: 'T2', target: { kind: 'document', documentId: 'W1' } }),
    entry({ seq: 8, at: at(8), category: 'rule', label: '规则', text: '新规则 r2：子代理一律用 flash', detail: '主会话', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
    entry({ seq: 7, at: at(7), category: 'plan', label: '计划 · 裁决', text: '补丁已应用，计划到 r3', detail: '你', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
    entry({ seq: 6, at: at(6), category: 'plan', label: '计划 · 补丁', text: 'r2 → r3：T3 并入 T2', detail: '你', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
    entry({ seq: 5, at: at(5), category: 'plan', label: '计划 · 重规划', text: '补丁 r3 已生成，等你审核', detail: '规划器 · 收件箱', planId: 'P1', target: { kind: 'inbox', itemId: 'IN1' } }),
    entry({ seq: 3, at: at(3), category: 'topic', label: '主题', text: 'T2 导出 API 新开主题会话', detail: '调度器', planId: 'P1', taskId: 'T2' }),
    entry({ seq: 2, at: at(2), category: 'plan', label: '计划', text: '计划草稿 → 进行中', detail: '你 · 你批准', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
    entry({ seq: 1, at: at(1), category: 'plan', label: '计划', text: '新计划：导出功能', detail: '主会话 · 2 个任务', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
  ])
})

test('activityEntries：补丁被拒、失效、移除规则、轮换、元素建议；查不到的对象', opts, () => {
  const events = [
    ev(1, 'plan.patch_resolved', { proposalId: 'PR1', status: 'rejected', toRev: null }, 'user'),
    ev(2, 'plan.patch_resolved', { proposalId: 'PR1', status: 'stale', toRev: null }, 'plugin'),
    ev(3, 'plan.patch_resolved', { proposalId: 'nope', status: 'stale', toRev: null }, 'plugin'),
    ev(4, 'plan.policy_changed', { planId: 'P1', rev: 5, policiesRev: 3, added: null, removedPolicyId: 'pol' }, 'user'),
    ev(5, 'assignment.dispatched', { assignmentId: 'AS1', topicId: 'tp', sessionId: 's3', route: 'rotate', sessionTokens: null }),
    ev(6, 'assignment.dispatched', { assignmentId: 'AS-missing', topicId: 'tp', sessionId: 's4', route: 'create', sessionTokens: null }),
    ev(7, 'suggestion.elements_proposed', { suggestion: { documentId: 'W-missing', rationale: '' } }, 'topic'),
    ev(8, 'studio.asset_added', {
      asset: { assetId: 'A2', role: 'output', source: 'file', title: '导出示例页', location: 'out/x.html', sessionId: 's1', taskId: 'T2', createdAt: at(8) },
    }, 'topic'),
  ]
  assert.deepEqual(activityEntries(events, ctx()), [
    entry({ seq: 8, at: at(8), category: 'asset', label: '资料 · 输出', text: '导出示例页', detail: '主题 · 已关联会话', taskId: 'T2', target: { kind: 'asset', assetId: 'A2' } }),
    entry({ seq: 7, at: at(7), category: 'asset', label: '资料 · 建议', text: 'W-missing 有新建议', detail: '主题', target: { kind: 'document', documentId: 'W-missing' } }),
    entry({ seq: 5, at: at(5), category: 'topic', label: '主题', text: 'T2 导出 API 轮换到新会话', detail: '调度器', planId: 'P1', taskId: 'T2' }),
    entry({ seq: 4, at: at(4), category: 'rule', label: '规则', text: '移除规则，r3', detail: '你', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
    entry({ seq: 2, at: at(2), category: 'plan', label: '计划 · 裁决', text: '补丁已失效', detail: '调度器', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
    entry({ seq: 1, at: at(1), category: 'plan', label: '计划 · 裁决', text: '补丁已拒绝', detail: '你', planId: 'P1', target: { kind: 'plan', planId: 'P1' } }),
  ])
})

test('activityEntries：标题截到 40 个码点、换行换成空格；任务不在 ctx 里只写 taskId', opts, () => {
  const long = `第一行\n${'长'.repeat(50)}`
  const events = [
    ev(1, 'plan.created', { plan: plan({ goal: long }), features: [], tasks: [] }, 'master'),
    ev(2, 'task.status_changed', { taskId: 'T7', from: 'running', to: 'blocked', cause: 'blocker', note: null }, 'topic'),
  ]
  const got = activityEntries(events, ctx())
  assert.equal(got[1] .text, `新计划：第一行 ${'长'.repeat(36)}`)
  assert.equal(got[1] .detail, '主会话 · 0 个任务')
  assert.deepEqual(got[0], entry({ seq: 2, at: at(2), category: 'topic', label: '主题', text: 'T7 受阻', detail: '主题', taskId: 'T7' }))
})

test('activityEntries：plan.proposed（P7）记成「计划 · 规划」，没有入口', opts, () => {
  const entries = activityEntries(
    [ev(1, 'plan.proposed', { planId: 'P9', goal: '导出\n功能', autonomy: 'manual', approval: 'auto' }, 'master')],
    { plans: EMPTY_PROJECTION, documents: EMPTY_DOCUMENTS },
 )
  assert.deepEqual(entries, [{
    seq: 1,
    at: at(1),
    category: 'plan',
    label: '计划 · 规划',
    text: '规划中：导出 功能',
    detail: '主会话 · 批准：按风险与预算自动',
    planId: 'P9',
    taskId: null,
    target: null,
  }])
})

test('activityEntries：合并流程写的 note「合并 <commit>」（P7）带出提交号', opts, () => {
  const entries = activityEntries(
    [
      ev(1, 'task.status_changed', { taskId: 'T2', from: 'merge_ready', to: 'done', cause: 'merged', note: '合并 merge-3' }, 'plugin'),
      ev(2, 'task.status_changed', { taskId: 'T3', from: 'merge_ready', to: 'done', cause: 'merged', note: '人工合并' }, 'plugin'),
    ],
    { plans: EMPTY_PROJECTION, documents: EMPTY_DOCUMENTS },
 )
  assert.deepEqual(entries.map((entry) => entry.text), ['T3 已合并', 'T2 合入 main · merge-3'])
})
