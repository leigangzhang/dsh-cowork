/**
 * 测试数据构造器：每个对象给出最小合法默认值，用例只写和规则有关的字段。
 */

import {
  DEFAULT_BUDGETS,

} from '../../src/protocol/index.ts'

export const NOW = '2026-12-05T06:00:00.000Z'

export function plan(overrides = {}) {
  return {
    planId: 'P1',
    projectId: 'proj',
    rev: 1,
    goal: '测试计划',
    status: 'active',
    autonomy: 'manual',
    budgets: DEFAULT_BUDGETS,
    policies: [],
    policiesRev: 0,
    source: { kind: 'import', ref: 'test' },
    runParams: {},
    priority: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

export function feature(featureId, overrides = {}) {
  return {
    featureId,
    planId: 'P1',
    title: `Feature ${featureId}`,
    dependsOn: [],
    topicId: null,
    ownedScope: [],
    status: 'active',
    ...overrides,
  }
}

export function contract(overrides                        = {})               {
  return {
    objective: '完成任务',
    acceptance: [],
    inScope: [],
    outOfScope: [],
    inputs: [],
    outputs: [],
    estimate: { size: 'M', tokens: 50_000 },
    risk: 'low',
    affinity: { featureId: null, topicId: null },
    reviewPolicy: 'independent',
    policiesRev: 0,
    ...overrides,
  }
}

                          

export function task(taskId       , featureId       , overrides                = {})       {
  const { contract: contractOverrides, scope, ...rest } = overrides
  return {
    taskId,
    planId: 'P1',
    featureId,
    title: `Task ${taskId}`,
    contract: contract({ ...(scope === undefined ? {} : { inScope: scope }), ...contractOverrides }),
    dependsOn: [],
    status: 'ready',
    gate: 'none',
    attempts: 0,
    planRev: 1,
    readySince: '2026-12-05T05:00:00.000Z',
    documentId: null,
    ...rest,
  }
}

export function assignment(assignmentId       , taskId       , overrides                      = {})             {
  return {
    assignmentId,
    taskId,
    topicId: null,
    sessionId: null,
    documentId: null,
    state: 'running',
    lockedPaths: [],
    reservedAt: '2026-12-05T05:30:00.000Z',
    dispatchedAt: '2026-12-05T05:31:00.000Z',
    startedAt: '2026-12-05T05:32:00.000Z',
    leaseUntil: '2026-12-05T07:00:00.000Z',
    deadlines: { dispatchToStartMinutes: 5, heartbeatMinutes: 15, startToDoneMinutes: 180, reportGraceMinutes: 10 },
    lastProgressAt: null,
    stalls: 0,
    resets: 0,
    tokensAtStart: null,
    tokensAtEnd: null,
    releasedAt: null,
    ...overrides,
  }
}

export function topic(topicId       , overrides                        = {})               {
  return {
    topicId,
    title: `主题 ${topicId}`,
    scope: '',
    ownedPaths: [],
    aliases: [],
    sessionId: `S-${topicId}`,
    archived: false,
    ...overrides,
  }
}

export function runtime(topicId       , overrides                        = {})               {
  return {
    topicId,
    running: false,
    pendingReview: false,
    contextTokens: 100_000,
    contextWindow: 1_000_000,
    inFlightPaths: [],
    ...overrides,
  }
}

export function session(sessionId       , overrides                           = {})                  {
  return {
    sessionId,
    running: true,
    archived: false,
    lastEventAt: '2026-12-05T05:59:00.000Z',
    contextTokens: 100_000,
    contextWindow: 1_000_000,
    totalTokens: 100_000,
    queuedMessageIds: [],
    pendingApprovalSince: null,
    ...overrides,
  }
}

export function message(msgId       , overrides                   = {})          {
  return {
    msgId,
    from: { role: 'topic', topicId: 'topic-a', sessionId: 'S1' },
    to: { role: 'master' },
    kind: 'progress',
    taskId: 'T1',
    planRev: 1,
    priority: 'normal',
    needsReply: false,
    body: '正文',
    refs: [],
    dedupeKey: null,
    createdAt: NOW,
    ...overrides,
  }
}
