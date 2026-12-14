/**
 * Deterministic wire fixtures for the visual harness (test-only).
 *
 * These are the two routes the panel reads (`/api/cowork.overview` and
 * `/api/cowork.inbox`), in the exact wire shape `src/panel/api-contract.ts`
 * validates. Timestamps are pinned around the fixed clock the shell spec
 * installs (`2026-06-15T04:00:00Z`), so relative labels such as "1 小时前" and
 * "2 天前" never drift; the resolved topic is older than a week and renders the
 * absolute local timestamp under the spec's fixed `Asia/Shanghai` timezone.
 *
 * The repo path is a synthetic one: it is visible in the panel header, and the
 * two Macs that share the baseline must render the same string.
 */

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = Date.parse('2026-06-15T04:00:00.000Z')

/** One topic with every field `parseTopicRow` reads. */
function topic(overrides) {
  return {
    topicId: 'session-visual',
    title: '主题',
    status: 'active',
    blocked: false,
    blockedReason: null,
    awaitingAuthorization: false,
    awaitingReview: false,
    reviewStatus: null,
    latestReviewRequestId: null,
    digest: '',
    scope: '',
    ownedPaths: [],
    lastActiveAt: new Date(NOW - HOUR).toISOString(),
    updatedAt: new Date(NOW - HOUR).toISOString(),
    lastDeliveryConfirmedAt: null,
    resolvedAt: null,
    resolvedBy: null,
    activeWorkItems: 0,
    ...overrides,
  }
}

/** The overview response: four topics, one in each list group, empty inbox. */
export const OVERVIEW = {
  ok: true,
  project: {
    repoPath: '/workspace/dsh-cowork',
    projectId: 'v07-visual',
    masterSessionId: 'session-master',
    createdAt: '2026-05-01T00:00:00.000Z',
  },
  counts: {
    active: 2,
    idle: 1,
    resolved: 1,
    blocked: 1,
    awaitingAuthorization: 1,
    awaitingReview: 0,
    pendingReview: 0,
    workItemActive: 1,
    workItemReviewing: 0,
    workItemMerged: 0,
    workItemAbandoned: 0,
  },
  topics: [
    topic({
      topicId: 'session-visual-running',
      title: '补齐计划三视图',
      digest: '待开始：计划列表、甘特与 DAG 视图。',
      scope: 'src/client/plan/**',
      ownedPaths: ['src/client/plan'],
      activeWorkItems: 1,
      lastActiveAt: new Date(NOW - 90 * 60 * 1000).toISOString(),
      updatedAt: new Date(NOW - 90 * 60 * 1000).toISOString(),
    }),
    topic({
      topicId: 'session-visual-authorization',
      title: '允许合并工作项',
      digest: '等待你确认合并范围。',
      scope: 'src/client/**',
      ownedPaths: ['src/client'],
      blocked: true,
      blockedReason: 'authorization',
      awaitingAuthorization: true,
      lastActiveAt: new Date(NOW - HOUR).toISOString(),
      updatedAt: new Date(NOW - HOUR).toISOString(),
    }),
    topic({
      topicId: 'session-visual-idle',
      title: '文档批注回归',
      digest: '已交付：批注定位与重试。',
      status: 'idle',
      scope: 'src/client/document/**',
      ownedPaths: ['src/client/document'],
      lastActiveAt: new Date(NOW - 2 * DAY).toISOString(),
      updatedAt: new Date(NOW - 2 * DAY).toISOString(),
    }),
    topic({
      topicId: 'session-visual-archived',
      title: '解除旧版收件箱',
      digest: '已归档。',
      status: 'resolved',
      resolvedAt: new Date(NOW - 11 * DAY).toISOString(),
      resolvedBy: 'user',
      lastActiveAt: new Date(NOW - 11 * DAY).toISOString(),
      updatedAt: new Date(NOW - 11 * DAY).toISOString(),
    }),
  ],
  inbox: [],
}

/** The inbox response: no pending request, so the empty surface is captured. */
export const INBOX = {
  ok: true,
  items: [],
  counts: { pending: 0, review: 0, authorization: 0, question: 0, plan: 0 },
  truncated: false,
}
