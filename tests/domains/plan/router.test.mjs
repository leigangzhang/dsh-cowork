/**
 * 路由器规则：表格驱动。每行一个场景；规则正文见 src/domains/plan/router.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { routeTask } = await import('../../../src/domains/plan/index.ts')

const { feature, runtime, task, topic } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

                

const BOUND = { topicId: 'tA' }
const CREATE_PROFILE = { title: 'Feature A', scope: 'Feature A', ownedPaths: ['src/'] }

const CASES = [
  // --- A. Feature 已绑定主题 -------------------------------------------------
  {
    name: '绑定主题空闲且放得下：复用',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA')],
    expect: { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' },
  },
  {
    name: '绑定主题正在运行：等待',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { running: true })],
    expect: { kind: 'wait', topicId: 'tA', reason: 'busy' },
  },
  {
    name: '绑定主题有待评审：等待',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { pendingReview: true })],
    expect: { kind: 'wait', topicId: 'tA', reason: 'pending_review' },
  },
  {
    name: '运行中优先于待评审',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { running: true, pendingReview: true })],
    expect: { kind: 'wait', topicId: 'tA', reason: 'busy' },
  },
  {
    name: '绑定主题的在途改动与任务写集合相交：等待',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { inFlightPaths: ['src/'] })],
    expect: { kind: 'wait', topicId: 'tA', reason: 'path_conflict' },
  },
  {
    name: '只读任务不受在途改动影响',
    feature: BOUND,
    scope: [],
    topics: [topic('tA')],
    runtime: [runtime('tA', { inFlightPaths: ['src/'] })],
    expect: { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' },
  },
  {
    name: '上下文达到轮换线：轮换',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { contextTokens: 350_000 })],
    expect: { kind: 'rotate', topicId: 'tA', fromSessionId: 'S-tA', reason: 'context_full' },
  },
  {
    name: '上下文 + 估算 + 余量超过窗口：轮换',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { contextTokens: 150_000, contextWindow: 200_000 })],
    expect: { kind: 'rotate', topicId: 'tA', fromSessionId: 'S-tA', reason: 'context_full' },
  },
  {
    name: '上下文 + 估算 + 余量正好等于窗口：复用',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { contextTokens: 130_000, contextWindow: 200_000 })],
    expect: { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' },
  },
  {
    name: '上下文用量未知：按放得下处理',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { contextTokens: null, contextWindow: null })],
    expect: { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' },
  },
  {
    name: '没有运行时观察值：按空闲、放得下处理',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [],
    expect: { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' },
  },
  {
    name: '忙优先于轮换：运行中的主题即使超线也先等待',
    feature: BOUND,
    topics: [topic('tA')],
    runtime: [runtime('tA', { running: true, contextTokens: 600_000 })],
    expect: { kind: 'wait', topicId: 'tA', reason: 'busy' },
  },
  {
    name: '绑定主题没有会话：轮换出新会话',
    feature: BOUND,
    topics: [topic('tA', { sessionId: null })],
    runtime: [runtime('tA')],
    expect: { kind: 'rotate', topicId: 'tA', fromSessionId: null, reason: 'no_session' },
  },
  {
    name: 'Feature 亲和优先于画像匹配',
    feature: BOUND,
    topics: [topic('tA'), topic('tB')],
    runtime: [runtime('tA'), runtime('tB')],
    candidates: [{ topicId: 'tB', score: 10 }],
    expect: { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' },
  },
  {
    name: '绑定主题已归档：按未绑定处理',
    feature: BOUND,
    topics: [topic('tA', { archived: true }), topic('tB')],
    runtime: [runtime('tB')],
    candidates: [{ topicId: 'tB', score: 6 }],
    expect: { kind: 'reuse', topicId: 'tB', sessionId: 'S-tB', reason: 'profile_match' },
  },
  {
    name: '绑定主题不存在：按未绑定处理',
    feature: BOUND,
    topics: [],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'no_match' },
  },

  // --- B. 未绑定：画像匹配 --------------------------------------------------
  {
    name: '没有候选：新建',
    topics: [topic('tB')],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'no_match' },
  },
  {
    name: '榜首 ≥ 4 且领先 ≥ 1：复用',
    topics: [topic('tB'), topic('tC')],
    runtime: [runtime('tB'), runtime('tC')],
    candidates: [{ topicId: 'tB', score: 4 }, { topicId: 'tC', score: 3 }],
    expect: { kind: 'reuse', topicId: 'tB', sessionId: 'S-tB', reason: 'profile_match' },
  },
  {
    name: '只有一个候选且 ≥ 4：复用',
    topics: [topic('tB')],
    candidates: [{ topicId: 'tB', score: 4 }],
    expect: { kind: 'reuse', topicId: 'tB', sessionId: 'S-tB', reason: 'profile_match' },
  },
  {
    name: '榜首不到 4 分：新建',
    topics: [topic('tB')],
    candidates: [{ topicId: 'tB', score: 3.5 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'no_match' },
  },
  {
    name: '领先不足 1 分：歧义，新建',
    topics: [topic('tB'), topic('tC')],
    candidates: [{ topicId: 'tB', score: 5 }, { topicId: 'tC', score: 4.5 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'ambiguous' },
  },
  {
    name: '并列榜首：歧义，新建',
    topics: [topic('tB'), topic('tC')],
    candidates: [{ topicId: 'tC', score: 5 }, { topicId: 'tB', score: 5 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'ambiguous' },
  },
  {
    name: '候选顺序不保证：按分数重排',
    topics: [topic('tB'), topic('tC')],
    candidates: [{ topicId: 'tC', score: 4 }, { topicId: 'tB', score: 6 }],
    expect: { kind: 'reuse', topicId: 'tB', sessionId: 'S-tB', reason: 'profile_match' },
  },
  {
    name: '已归档和不存在的候选不参与排名',
    topics: [topic('tB', { archived: true }), topic('tC')],
    candidates: [{ topicId: 'tB', score: 9 }, { topicId: 'tZ', score: 8 }, { topicId: 'tC', score: 4 }],
    expect: { kind: 'reuse', topicId: 'tC', sessionId: 'S-tC', reason: 'profile_match' },
  },
  {
    name: '命中的主题正在运行：不等待，新建',
    topics: [topic('tB')],
    runtime: [runtime('tB', { running: true })],
    candidates: [{ topicId: 'tB', score: 6 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'candidate_busy' },
  },
  {
    name: '命中的主题有待评审：新建',
    topics: [topic('tB')],
    runtime: [runtime('tB', { pendingReview: true })],
    candidates: [{ topicId: 'tB', score: 6 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'candidate_busy' },
  },
  {
    name: '命中的主题没有会话：新建',
    topics: [topic('tB', { sessionId: null })],
    candidates: [{ topicId: 'tB', score: 6 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'candidate_busy' },
  },
  {
    name: '命中的主题有冲突的在途改动：新建',
    topics: [topic('tB')],
    runtime: [runtime('tB', { inFlightPaths: ['src/a.ts'] })],
    candidates: [{ topicId: 'tB', score: 6 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'candidate_conflict' },
  },
  {
    name: '命中的主题上下文放不下：新建',
    topics: [topic('tB')],
    runtime: [runtime('tB', { contextTokens: 400_000 })],
    candidates: [{ topicId: 'tB', score: 6 }],
    expect: { kind: 'create', profile: CREATE_PROFILE, reason: 'candidate_full' },
  },

  // --- C. 新建画像 -----------------------------------------------------------
  {
    name: '新建标题按码点截到 24 个',
    feature: { title: `🚀${'界'.repeat(30)}`, ownedScope: ['web/'] },
    expect: {
      kind: 'create',
      profile: { title: `🚀${'界'.repeat(23)}`, scope: `🚀${'界'.repeat(30)}`, ownedPaths: ['web/'] },
      reason: 'no_match',
    },
  },
]

for (const c of CASES) {
  test(`路由器：${c.name}`, ruleOptions('router'), () => {
    const decision = routeTask({
      task: task('T1', 'A', {
        scope: c.scope ?? ['src/a.ts'],
        contract: { estimate: { size: 'M', tokens: c.estimateTokens ?? 50_000 } },
      }),
      feature: feature('A', { title: 'Feature A', ownedScope: ['src/'], ...c.feature }),
      topics: c.topics ?? [],
      runtime: c.runtime ?? [],
      candidates: c.candidates ?? [],
      params: { rotation: { softTokens: 350_000, hardTokens: 500_000 }, safetyMarginTokens: 20_000 },
    })
    assert.deepEqual(decision, c.expect)
  })
}
