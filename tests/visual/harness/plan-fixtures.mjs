/**
 * Deterministic plan-panel wire fixtures for the visual harness (test-only).
 *
 * The seed mirrors the lab demo (`live.ts`): three Features, four Tasks, one
 * blocked task with a blocker inbox item, one suspected stale task, one done
 * task with five active minutes and 18k tokens, and one waiting task. Timestamps
 * sit around 2026-12-05T09:00Z; the specs pin the page clock at 09:16Z so the
 * observe bar reads 16 minutes and the gantt "now" line is fixed.
 */
export const PLAN_ID = 'plan-visual'
const PROJECT_ID = 'proj-visual'
const T0 = '2026-12-05T09:00:00.000Z'
const T1 = '2026-12-05T09:01:00.000Z'
const T5 = '2026-12-05T09:05:00.000Z'
const T16 = '2026-12-05T09:16:00.000Z'
export const PLAN_NOW = T16

const DEADLINES = {
  dispatchToStartMinutes: 5,
  heartbeatMinutes: 15,
  startToDoneMinutes: 60,
  reportGraceMinutes: 10,
}

function contract(objective, acceptance, inScope, reviewPolicy = 'independent') {
  return {
    objective,
    acceptance,
    inScope,
    outOfScope: [],
    inputs: [],
    outputs: [],
    estimate: { size: 'S', tokens: 30_000 },
    risk: 'low',
    affinity: { featureId: null, topicId: null },
    reviewPolicy,
    policiesRev: 1,
  }
}

function task(taskId, featureId, title, dependsOn, status, taskContract, extra = {}) {
  return {
    taskId,
    planId: PLAN_ID,
    featureId,
    title,
    contract: taskContract,
    dependsOn,
    status,
    gate: 'none',
    attempts: 1,
    planRev: 1,
    readySince: status === 'ready' || status === 'pending' ? null : T0,
    documentId: null,
    ...extra,
  }
}

function assignment(assignmentId, taskId, topicId, sessionId, state, extra = {}) {
  return {
    assignmentId,
    taskId,
    topicId,
    sessionId,
    documentId: null,
    state,
    lockedPaths: [],
    reservedAt: T0,
    dispatchedAt: T0,
    startedAt: T0,
    leaseUntil: '2026-12-05T09:45:00.000Z',
    deadlines: DEADLINES,
    lastProgressAt: T0,
    stalls: 0,
    resets: 0,
    tokensAtStart: 0,
    tokensAtEnd: null,
    releasedAt: null,
    ...extra,
  }
}

const TASKS = [
  task('T1', 'F-inbox', '收件箱统一来源', [], 'blocked',
    contract('把主题上报、看门狗告警和计划批准收进同一个收件箱', ['一行一项，原位展开一项'], ['web/src/panel/inbox.tsx'])),
  task('T2', 'F-inbox', '收件箱截图基线', ['T1'], 'pending',
    contract('补齐统一收件箱的截图基线', ['亮 / 暗 × 宽 / 窄'], ['e2e/inbox-unified.spec.ts']), { attempts: 0 }),
  task('T3', 'F-live', '实时推送', [], 'suspect',
    contract('让浏览器里的核心经模拟 SSE 推送领域事件', ['收件箱由本地投影生成'], ['web/src/host/host-sim.ts'])),
  task('T4', 'F-board', '列表视图', [], 'done',
    contract('按 Feature 分组的任务列表与运行观测条', ['亮 / 暗 × 宽 / 窄'], ['web/src/panel/plan-list.tsx'], 'none'),
    { gate: 'none', documentId: 'W1' }),
]

const FEATURES = [
  { featureId: 'F-inbox', planId: PLAN_ID, title: '统一收件箱', dependsOn: [], topicId: 'topic-1', ownedScope: ['web/src/panel/inbox.tsx'], status: 'active' },
  { featureId: 'F-live', planId: PLAN_ID, title: '实时推送', dependsOn: [], topicId: 'topic-3', ownedScope: ['web/src/host/host-sim.ts'], status: 'active' },
  { featureId: 'F-board', planId: PLAN_ID, title: '计划视图', dependsOn: [], topicId: 'topic-4', ownedScope: ['web/src/panel/plan-list.tsx'], status: 'done' },
]

const PLAN = {
  planId: PLAN_ID,
  projectId: PROJECT_ID,
  rev: 2,
  goal: 'P2 演示：统一收件箱与实时推送',
  status: 'active',
  autonomy: 'manual',
  budgets: { maxReplans: 5, maxStallsPerTask: 3, maxResetsPerTask: 2, tokens: null, wallClockMinutes: null },
  policies: [{ policyId: 'policy-1', text: '改动前先读契约', enforcedBy: null, createdAt: T0 }],
  policiesRev: 1,
  source: { kind: 'import', ref: 'docs/handoff/P2.md' },
  runParams: { maxActiveTopics: 2 },
  priority: 0,
  deadline: null,
  createdAt: T0,
  updatedAt: T0,
}

const ASSIGNMENTS = [
  assignment('A1', 'T1', 'topic-1', 'mem-session-1', 'running', { lastProgressAt: T1 }),
  assignment('A3', 'T3', 'topic-3', 'mem-session-3', 'running', { lastProgressAt: T1 }),
  assignment('A4', 'T4', 'topic-4', 'mem-session-5', 'released', {
    tokensAtEnd: 18_000,
    releasedAt: T5,
    lastProgressAt: T5,
    progress: 1,
  }),
]

const INBOX = [
  {
    itemId: 'I1',
    kind: 'blocker',
    priority: 'high',
    title: 'T1 受阻：收件箱标题要不要带来源计划的名称？',
    body: '收件箱标题要不要带来源计划的名称？演示里带与不带都能过。',
    planId: PLAN_ID,
    taskId: 'T1',
    msgId: null,
    actions: [
      { actionId: 'answer', label: '回复', primary: true },
      { actionId: 'cancel', label: '取消任务', primary: false },
    ],
    createdAt: T1,
    resolvedAt: null,
  },
  {
    itemId: 'I3',
    kind: 'alert',
    priority: 'high',
    title: 'T3 疑似停滞：会话 16 分钟没有进展',
    body: '会话 16 分钟没有进展。',
    planId: PLAN_ID,
    taskId: 'T3',
    msgId: null,
    sessionId: 'mem-session-3',
    actions: [
      { actionId: 'requeue', label: '重新派发', primary: true },
      { actionId: 'cancel', label: '取消任务', primary: false },
    ],
    createdAt: T16,
    resolvedAt: null,
  },
]

const PATCH_TASKS = [
  task('T2a', 'F-inbox', '收件箱亮色基线', ['T1'], 'pending',
    contract('补齐统一收件箱的亮色截图基线', ['亮色宽 / 窄'], ['e2e/inbox-unified.spec.ts']), { attempts: 0 }),
  task('T2b', 'F-inbox', '收件箱暗色基线', ['T2a'], 'pending',
    contract('补齐统一收件箱的暗色截图基线', ['暗色宽 / 窄'], ['e2e/inbox-unified.spec.ts']), { attempts: 0 }),
  task('T5', 'F-inbox', '收件箱回归', ['T2b'], 'pending',
    contract('补一条统一收件箱的回归用例', ['拆成两步后收件箱仍可用'], ['e2e/inbox-unified.spec.ts']), { attempts: 0 }),
]

const PATCH = {
  planId: PLAN_ID,
  baseRev: 2,
  reason: '收件箱截图基线拆成两步，并补一个回归任务',
  ops: [
    {
      op: 'split',
      taskId: 'T2',
      into: [
        { taskId: 'T2a', featureId: 'F-inbox', title: '收件箱亮色基线', dependsOn: ['T1'], contract: { ...contract('补齐统一收件箱的亮色截图基线', ['亮色宽 / 窄'], ['e2e/inbox-unified.spec.ts']), policiesRev: undefined } },
        { taskId: 'T2b', featureId: 'F-inbox', title: '收件箱暗色基线', dependsOn: ['T2a'], contract: { ...contract('补齐统一收件箱的暗色截图基线', ['暗色宽 / 窄'], ['e2e/inbox-unified.spec.ts']), policiesRev: undefined } },
      ],
    },
    {
      op: 'add',
      tasks: [
        { taskId: 'T5', featureId: 'F-inbox', title: '收件箱回归', dependsOn: ['T2b'], contract: { ...contract('补一条统一收件箱的回归用例', ['拆成两步后收件箱仍可用'], ['e2e/inbox-unified.spec.ts']), policiesRev: undefined } },
      ],
    },
  ],
}

const PROPOSAL = {
  proposalId: 'proposal-visual',
  planId: PLAN_ID,
  patch: PATCH,
  features: [],
  tasks: PATCH_TASKS,
  cancelledTaskIds: ['T2'],
  approvalReasons: ['manual'],
  issues: [],
  inboxItemId: 'I-patch',
  status: 'open',
  createdAt: T16,
  resolvedAt: null,
}

const PATCH_INBOX = {
  itemId: 'I-patch',
  kind: 'replan',
  priority: 'normal',
  title: '重规划：收件箱截图基线拆成两步，并补一个回归任务',
  body: '收件箱截图基线拆成两步，并补一个回归任务',
  planId: PLAN_ID,
  taskId: null,
  msgId: null,
  actions: [
    { actionId: 'apply_patch', label: '批准补丁', primary: true },
    { actionId: 'reject_patch', label: '驳回', primary: false },
  ],
  createdAt: T16,
  resolvedAt: null,
}

const TOPICS = [
  {
    topicId: 'topic-1', title: '统一收件箱', sessionId: 'mem-session-1', sessionState: 'running',
    sessionStateSince: T0, group: 'running', currentTaskId: 'T1', featureIds: ['F-inbox'],
    resumeCount: 0, summary: '收件箱统一来源', contextTokens: 24_000, contextWindow: 128_000, pendingInbox: 1, archived: false,
  },
  {
    topicId: 'topic-3', title: '实时推送', sessionId: 'mem-session-3', sessionState: 'unresponsive',
    sessionStateSince: T0, group: 'blocked', currentTaskId: 'T3', featureIds: ['F-live'],
    resumeCount: 0, summary: '实时推送', contextTokens: 12_000, contextWindow: 128_000, pendingInbox: 1, archived: false,
  },
  {
    topicId: 'topic-4', title: '列表视图', sessionId: 'mem-session-5', sessionState: 'idle',
    sessionStateSince: T5, group: 'idle', currentTaskId: null, featureIds: ['F-board'],
    resumeCount: 1, summary: '列表视图完成', contextTokens: 18_000, contextWindow: 128_000, pendingInbox: 0, archived: false,
  },
]

/** The base snapshot for the plan specs. */
export function planSnapshot({ patch = false } = {}) {
  const proposals = patch ? [PROPOSAL] : []
  const inbox = patch ? [...INBOX, PATCH_INBOX] : INBOX
  return {
    protocolVersion: '2.0.0',
    projectId: PROJECT_ID,
    seq: 12,
    plans: [PLAN],
    features: FEATURES,
    tasks: TASKS,
    assignments: ASSIGNMENTS,
    inbox,
    runParams: { maxActiveTopics: 2, utcOffsetMinutes: 480 },
    patchProposals: proposals,
    suspensions: [],
    projectRunParams: {},
  }
}

/** Apply the visual patch to a snapshot (used by the harness POST resolve). */
export function applyPatchSnapshot(snapshot) {
  const tasks = snapshot.tasks.map((entry) => (entry.taskId === 'T2' ? { ...entry, status: 'cancelled' } : entry))
  return {
    ...snapshot,
    plans: snapshot.plans.map((plan) => ({ ...plan, rev: plan.rev + 1 })),
    tasks: [...tasks, ...PATCH_TASKS],
    patchProposals: snapshot.patchProposals.map((proposal) => ({
      ...proposal,
      status: 'applied',
      resolvedAt: T16,
    })),
    inbox: snapshot.inbox.map((item) => (item.itemId === 'I-patch' ? { ...item, resolvedAt: T16 } : item)),
  }
}

/** Reject the visual patch: proposal and inbox resolved, tasks unchanged. */
export function rejectPatchSnapshot(snapshot) {
  return {
    ...snapshot,
    patchProposals: snapshot.patchProposals.map((proposal) => ({
      ...proposal,
      status: 'rejected',
      resolvedAt: T16,
    })),
    inbox: snapshot.inbox.map((item) => (item.itemId === 'I-patch' ? { ...item, resolvedAt: T16 } : item)),
  }
}

/** The runtime response: three topics, two in flight. */
export const PLAN_RUNTIME = {
  at: PLAN_NOW,
  seq: 12,
  topics: TOPICS,
  health: {
    inFlight: 2,
    normal: 1,
    suspect: 1,
    awaitingApproval: 0,
    oldestApprovalSince: null,
  },
  maxContext: { topicId: 'topic-1', tokens: 24_000, window: 128_000 },
  rotations: 1,
}

/** The timeline response: two token buckets, one blocked span and three lanes. */
export const PLAN_TIMELINE = {
  planId: PLAN_ID,
  at: PLAN_NOW,
  deadline: null,
  spans: [
    { kind: 'blocked', taskId: 'T1', topicId: 'topic-1', from: T1, to: null },
  ],
  rotations: [],
  tokenBucketMinutes: 5,
  tokenBuckets: [
    { from: T0, tokens: 12_000 },
    { from: T5, tokens: 6_000 },
  ],
  tokenBudget: null,
  lanes: [
    {
      topicId: 'topic-1',
      segments: [
        { kind: 'running', from: T0, to: T1 },
        { kind: 'blocked', from: T1, to: null },
      ],
    },
    {
      topicId: 'topic-3',
      segments: [{ kind: 'running', from: T0, to: null }],
    },
    {
      topicId: 'topic-4',
      segments: [
        { kind: 'running', from: T0, to: T5 },
        { kind: 'idle', from: T5, to: null },
      ],
    },
  ],
  mergeQueue: [],
}
