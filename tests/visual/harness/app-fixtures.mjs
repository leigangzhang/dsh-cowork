/**
 * Deterministic app-panel fixtures for the visual harness (test-only).
 *
 * Sessions whose id starts with `session-visual-app` are served this extended
 * state: topics in every group, pending/resolved inbox cards, mixed
 * notifications, project memory with rules/decisions/conventions/summary,
 * activity rows across three days (including a revocable interjection) and a
 * plan with a subagent-model policy lock. Mutating routes update the state so
 * reloads show the write.
 */
import { PLAN_ID, PLAN_NOW, PLAN_TIMELINE, planSnapshot } from './plan-fixtures.mjs'

export const APP_SESSION_PREFIX = 'session-visual-app'

const PROJECT_ID = 'proj-visual'
const T0 = '2026-12-05T09:00:00.000Z'
const T1 = '2026-12-05T09:01:00.000Z'
const T5 = '2026-12-05T09:05:00.000Z'
const T16 = '2026-12-05T09:16:00.000Z'
const Y0 = '2026-12-04T09:00:00.000Z'
const Y1 = '2026-12-03T09:00:00.000Z'

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

const SUBAGENT_POLICY = {
  policyId: 'r2',
  text: '子代理模型用 deepseek-flash',
  enforcedBy: 'subagentModel',
  createdAt: T1,
  check: { kind: 'forbid_path', paths: ['docs/protocol.md'] },
}

const APP_INBOX = [
  {
    itemId: 'I-blocker',
    kind: 'blocker',
    priority: 'high',
    title: 'T1 受阻：收件箱标题要不要带来源计划的名称？',
    body: '收件箱标题要不要带来源计划的名称？\n第二行说明。',
    planId: PLAN_ID,
    taskId: 'T1',
    msgId: null,
    sessionId: 'mem-session-1',
    actions: [
      { actionId: 'answer', label: '回复', primary: true },
      { actionId: 'cancel', label: '取消任务', primary: false },
    ],
    createdAt: T1,
    resolvedAt: null,
  },
  {
    itemId: 'I-approval',
    kind: 'approval',
    priority: 'high',
    title: '权限审批：运行检查命令',
    body: '批准执行 npm run check:repo-rules',
    planId: PLAN_ID,
    taskId: 'T1',
    msgId: null,
    sessionId: 'mem-session-1',
    approval: { requestId: 'R-1', tool: 'shell', command: 'npm run check:repo-rules' },
    actions: [
      { actionId: 'allow_once', label: '允许一次', primary: true },
      { actionId: 'reject', label: '拒绝', primary: false },
      { actionId: 'open_session', label: '打开会话', primary: false },
    ],
    createdAt: T5,
    resolvedAt: null,
  },
  {
    itemId: 'I-question',
    kind: 'question',
    priority: 'normal',
    title: 'T3 提问：回退旧收件箱吗？',
    body: '要不要回退旧收件箱？',
    planId: PLAN_ID,
    taskId: 'T3',
    msgId: null,
    sessionId: 'mem-session-3',
    actions: [
      { actionId: 'accept', label: '仍然接受', primary: true },
      { actionId: 'revise', label: '退回修改', primary: false },
    ],
    createdAt: T0,
    resolvedAt: null,
  },
  {
    itemId: 'I-done-answer',
    kind: 'blocker',
    priority: 'normal',
    title: '已回复的阻塞',
    body: '回复第一行\n其余',
    planId: PLAN_ID,
    taskId: 'T1',
    msgId: null,
    actions: [{ actionId: 'answer', label: '回复', primary: true }],
    createdAt: T0,
    resolvedAt: T1,
    resolution: { actionId: 'answer', note: '按消息时间' },
  },
  {
    itemId: 'I-done-question',
    kind: 'question',
    priority: 'normal',
    title: '已接受的问题',
    body: '接受即可',
    planId: PLAN_ID,
    taskId: 'T3',
    msgId: null,
    actions: [{ actionId: 'accept', label: '仍然接受', primary: true }],
    createdAt: T0,
    resolvedAt: T0,
    resolution: { actionId: 'accept', note: null },
  },
]

const APP_TOPICS = [
  {
    topicId: 'topic-1', title: '统一收件箱', sessionId: 'mem-session-1', sessionState: 'running',
    sessionStateSince: T0, group: 'running', currentTaskId: 'T1', featureIds: ['F-inbox'],
    resumeCount: 0, summary: '收件箱统一来源', contextTokens: 24_000, contextWindow: 128_000, pendingInbox: 2, archived: false,
  },
  {
    topicId: 'topic-3', title: '实时推送', sessionId: 'mem-session-3', sessionState: 'unresponsive',
    sessionStateSince: T0, group: 'blocked', currentTaskId: 'T3', featureIds: ['F-live'],
    resumeCount: 0, summary: '实时推送', contextTokens: 12_000, contextWindow: 128_000, pendingInbox: 1, archived: false,
  },
  {
    topicId: 'topic-2', title: '收件箱截图基线', sessionId: null, sessionState: 'none',
    sessionStateSince: null, group: 'queued', currentTaskId: 'T2', featureIds: ['F-inbox'],
    resumeCount: 0, summary: '', contextTokens: null, contextWindow: null, pendingInbox: 0, archived: false,
  },
  {
    topicId: 'topic-4', title: '列表视图', sessionId: 'mem-session-5', sessionState: 'idle',
    sessionStateSince: T5, group: 'idle', currentTaskId: 'T4', featureIds: ['F-board'],
    resumeCount: 1, summary: '列表视图完成', contextTokens: 18_000, contextWindow: 128_000, pendingInbox: 0, archived: false,
  },
  {
    topicId: 'topic-5', title: '旧收件箱清理', sessionId: null, sessionState: 'archived',
    sessionStateSince: T5, group: 'resolved', currentTaskId: null, featureIds: ['F-done'],
    resumeCount: 0, summary: '已归档', contextTokens: null, contextWindow: null, pendingInbox: 0, archived: true,
  },
]

const APP_RUNTIME = {
  at: PLAN_NOW,
  seq: 12,
  topics: APP_TOPICS,
  health: { inFlight: 2, normal: 1, suspect: 1, awaitingApproval: 0, oldestApprovalSince: null },
  maxContext: { topicId: 'topic-1', tokens: 24_000, window: 128_000 },
  rotations: 1,
}

const APP_NOTIFICATIONS = {
  entries: [
    { seq: 21, at: T16, kind: 'merged', text: '统一收件箱 合入 main', planId: PLAN_ID, taskId: 'T1', topicId: 'topic-1', unread: true },
    { seq: 20, at: T5, kind: 'started', text: '列表视图 开工 T4', planId: PLAN_ID, taskId: 'T4', topicId: 'topic-4', unread: false },
  ],
  unread: 1,
  readUpToSeq: 20,
}

const APP_MEMORY = {
  rules: [
    {
      policy: { policyId: 'policy-1', text: '不要改 docs/protocol.md', enforcedBy: null, createdAt: T0 },
      planId: PLAN_ID, rev: 1,
      source: { kind: 'plan', sessionId: null, quote: null, interjectionId: null },
      delivered: 1, inFlight: 2, violations: 0,
    },
    {
      policy: SUBAGENT_POLICY,
      planId: PLAN_ID, rev: 2,
      source: { kind: 'user', sessionId: 'session-master', quote: '子代理别用 pro', interjectionId: 'ij-policy' },
      delivered: 1, inFlight: 2, violations: 2,
    },
  ],
  runParamRules: [
    { field: 'blackoutWindows', text: '09:00–12:00 不开新会话（UTC+8）', planId: null },
  ],
  conventions: [
    { conventionId: 'c1', text: '改动前先读契约', paths: ['docs/protocol.md'], topicId: null, createdAt: T0 },
  ],
  ownership: [],
  planSummaries: [
    {
      planId: 'plan-old', goal: '旧计划', status: 'done', finishedAt: T0,
      activeMinutes: 12, tokensUsed: 42_000, replans: 2, tasksDone: 3, tasksCancelled: 1, openInboxItemIds: ['I-old'],
    },
  ],
}

const APP_STUDIO = {
  entries: [
    {
      entryId: 'decision:D1', category: 'decision', subtype: '功能', title: '统一收件箱',
      subtitle: '已落地 · 2026-12-05', at: T5, linked: false,
      target: { kind: 'document', documentId: 'W-dec-1' }, sessionId: null, removable: false,
    },
    {
      entryId: 'decision:D2', category: 'decision', subtype: '架构', title: '回退旧收件箱',
      subtitle: '已驳回 · 2026-12-04', at: T1, linked: false,
      target: { kind: 'document', documentId: 'W-dec-2' }, sessionId: null, removable: false,
    },
  ],
}

const APP_ACTIVITY_ENTRIES = [
  {
    seq: 12, at: T16, category: 'topic', label: '插话 · 新需求', text: '给面板加个活动页', detail: '用户',
    planId: PLAN_ID, taskId: null, target: { kind: 'plan', planId: PLAN_ID },
    revoke: { interjectionId: 'ij-req' },
  },
  {
    seq: 11, at: T16, category: 'rule', label: '运行参数 · 项目默认', text: '项目默认运行参数已更新，覆盖 1 项',
    detail: '', planId: null, taskId: null, target: null,
  },
  {
    seq: 10, at: T16, category: 'asset', label: '资料 · 工作项', text: '列表视图', detail: '新工作项',
    planId: PLAN_ID, taskId: 'T4', target: { kind: 'document', documentId: 'W1' },
  },
  {
    seq: 9, at: T16, category: 'merge', label: '合并', text: '任务(T4) 合入 main · merge-1',
    detail: '', planId: PLAN_ID, taskId: 'T4', target: null,
  },
  {
    seq: 8, at: T5, category: 'plan', label: '计划 · 补丁', text: 'r1 → r2：拆分任务', detail: '',
    planId: PLAN_ID, taskId: null, target: { kind: 'plan', planId: PLAN_ID },
  },
  {
    seq: 7, at: T5, category: 'rule', label: '规则', text: '新规则 r2：子代理模型用 deepseek-flash',
    detail: '', planId: PLAN_ID, taskId: null, target: { kind: 'plan', planId: PLAN_ID },
  },
  {
    seq: 6, at: T5, category: 'plan', label: '计划 · 重规划', text: '补丁 r2 已生成，等你审核',
    detail: '', planId: PLAN_ID, taskId: null, target: { kind: 'inbox', itemId: 'I-patch' },
  },
  {
    seq: 5, at: T5, category: 'topic', label: '插话 · 规则', text: '提交信息一律用中文', detail: '已记为规则',
    planId: PLAN_ID, taskId: null, target: { kind: 'plan', planId: PLAN_ID },
    revoke: { interjectionId: 'ij-policy' },
  },
  {
    seq: 4, at: T1, category: 'plan', label: '计划', text: '新计划：P2 演示：统一收件箱与实时推送',
    detail: '4 个任务', planId: PLAN_ID, taskId: null, target: { kind: 'plan', planId: PLAN_ID },
  },
  {
    seq: 3, at: Y0, category: 'rule', label: '规则', text: '新规则 r1：不要改 docs/protocol.md',
    detail: '', planId: PLAN_ID, taskId: null, target: { kind: 'plan', planId: PLAN_ID },
  },
  {
    seq: 2, at: Y1, category: 'plan', label: '计划', text: '旧计划已归档', detail: '',
    planId: PLAN_ID, taskId: null, target: { kind: 'plan', planId: PLAN_ID },
  },
  {
    seq: 1, at: Y1, category: 'asset', label: '资料 · 输入', text: '需求文档', detail: '',
    planId: null, taskId: null, target: { kind: 'asset', assetId: 'asset-1' },
  },
]

/** One isolated app-panel fixture state; mutate routes work on this copy. */
export function createAppState() {
  const snapshot = clone(planSnapshot())
  snapshot.inbox = clone(APP_INBOX)
  snapshot.projectRunParams = {}
  snapshot.plans[0].policies = [snapshot.plans[0].policies[0], clone(SUBAGENT_POLICY)]
  snapshot.plans[0].policiesRev = 2
  snapshot.plans[0].runParams = { maxActiveTopics: 2, subagentModel: 'deepseek-flash' }
  return {
    snapshot,
    runtime: clone(APP_RUNTIME),
    notifications: clone(APP_NOTIFICATIONS),
    memory: clone(APP_MEMORY),
    studio: clone(APP_STUDIO),
    activity: clone(APP_ACTIVITY_ENTRIES),
    timeline: clone(PLAN_TIMELINE),
    now: PLAN_NOW,
    nextPolicy: 3,
    nextSeq: 13,
  }
}

function invalidNumber(value, min, max) {
  if (value === undefined) return false
  if (typeof value !== 'number') return true
  return value < min || value > max
}

/** Validate a run-params patch the way the domain would for the values the specs touch. */
export function runParamIssues(patch) {
  const issues = []
  const deadlines = patch.deadlines ?? {}
  if (invalidNumber(deadlines.heartbeatMinutes, 1, Number.MAX_SAFE_INTEGER)) {
    issues.push({ field: 'deadlines.heartbeatMinutes', code: 'out_of_range' })
  }
  if (invalidNumber(patch.maxActiveTopics, 1, 10)) {
    issues.push({ field: 'maxActiveTopics', code: 'out_of_range' })
  }
  return issues
}
