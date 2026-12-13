/**
 * 路由器：把一个已预留的任务送进合适的会话。纯函数，只做决定；投递由调用方经 SessionHost 执行。
 *
 * 规则（tests/domains/plan/router.test.mjs 的表格用例是规则的可执行版本，以用例为准）：
 *
 * A. Feature 已绑定主题（topicId 非空，且主题存在、未归档）——Feature 亲和，不另找主题：
 *    1. 主题正在运行回合 → wait(`busy`)；
 *    2. 有待评审 → wait(`pending_review`)；
 *    3. 在途改动路径与任务 inScope 相交 → wait(`path_conflict`)；
 *    4. 主题没有会话（sessionId=null）→ rotate(`no_session`，fromSessionId=null)；
 *    5. 上下文 ≥ rotation.softTokens，或已知窗口且 上下文 + 任务估算 + 安全余量 > 窗口 → rotate(`context_full`)；
 *    6. 否则 reuse(`feature_affinity`)。
 *    上下文用量为 null、或 runtime 里没有该主题时，按「空闲、放得下」处理；只读任务（inScope 为空）不查路径冲突。
 * B. 未绑定（或绑定的主题已归档、不存在）——按画像匹配：
 *    1. 候选分数来自现有结构化匹配（ROUTE_THRESHOLD=4、ROUTE_MARGIN=1）。只看存在且未归档的主题，
 *       按分数降序、topicId 升序；榜首 ≥ 4 且领先第二名 ≥ 1（没有第二名视为领先）才算命中。
 *    2. 未命中 → create(`no_match` 或 `ambiguous`，分不到 4 分为 no_match)。
 *    3. 命中但忙（running 或 pendingReview）→ create(`candidate_busy`)；
 *       路径冲突 → create(`candidate_conflict`)；上下文放不下（同 A4）→ create(`candidate_full`)；
 *       没有会话 → create(`candidate_busy`)。未绑定时不等待。
 *    4. 否则 reuse(`profile_match`)。
 * C. create 的画像：title = Feature 标题截到 24 个码点；scope = Feature 标题；ownedPaths = Feature.ownedScope。
 */
import type {
  Feature,
  RepoPath,
  RunParams,
  SessionId,
  Task,
  TopicId,
  TopicProfile,
  TopicRuntime,
} from '../../protocol/index.js'
import { scopesOverlap } from './paths.js'

/** 与 dsh-cowork src/domains/routing/routing.ts 一致。 */
const ROUTE_THRESHOLD = 4
const ROUTE_MARGIN = 1
const TOPIC_TITLE_MAX_CODEPOINTS = 24

export interface RouteCandidateScore {
  readonly topicId: TopicId
  readonly score: number
}

export interface RouterInput {
  readonly task: Task
  readonly feature: Feature
  readonly topics: readonly TopicProfile[]
  readonly runtime: readonly TopicRuntime[]
  /** 现有结构化匹配器对本任务给出的分数；顺序不保证。 */
  readonly candidates: readonly RouteCandidateScore[]
  readonly params: {
    readonly rotation: RunParams['rotation']
    /** 估算之外的安全余量（token）。 */
    readonly safetyMarginTokens: number
  }
}

export type RouteReason =
  | 'feature_affinity'
  | 'profile_match'
  | 'no_match'
  | 'ambiguous'
  | 'candidate_busy'
  | 'candidate_conflict'
  | 'candidate_full'
  | 'context_full'
  | 'no_session'

export type RouteDecision =
  | { readonly kind: 'reuse'; readonly topicId: TopicId; readonly sessionId: SessionId; readonly reason: 'feature_affinity' | 'profile_match' }
  | {
      readonly kind: 'create'
      readonly profile: { readonly title: string; readonly scope: string; readonly ownedPaths: readonly RepoPath[] }
      readonly reason: 'no_match' | 'ambiguous' | 'candidate_busy' | 'candidate_conflict' | 'candidate_full'
    }
  | { readonly kind: 'rotate'; readonly topicId: TopicId; readonly fromSessionId: SessionId | null; readonly reason: 'context_full' | 'no_session' }
  | { readonly kind: 'wait'; readonly topicId: TopicId; readonly reason: 'busy' | 'pending_review' | 'path_conflict' }

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function createProfile(feature: Feature): { title: string; scope: string; ownedPaths: readonly RepoPath[] } {
  return {
    title: Array.from(feature.title).slice(0, TOPIC_TITLE_MAX_CODEPOINTS).join(''),
    scope: feature.title,
    ownedPaths: [...feature.ownedScope],
  }
}

/** 任务的写集合与该主题的在途改动是否相交；只读任务免检。 */
function hasPathConflict(task: Task, topicRuntime: TopicRuntime | undefined): boolean {
  if (topicRuntime === undefined) return false
  if (task.contract.inScope.length === 0) return false
  return scopesOverlap(task.contract.inScope, topicRuntime.inFlightPaths)
}

/** 上下文是否放不下这个任务：低于轮换线、且估算 + 余量不超窗口。用量未知按放得下处理。 */
function isContextFull(
  task: Task,
  topicRuntime: TopicRuntime | undefined,
  rotation: RunParams['rotation'],
  safetyMarginTokens: number,
): boolean {
  const contextTokens = topicRuntime?.contextTokens
  if (contextTokens === null || contextTokens === undefined) return false
  if (contextTokens >= rotation.softTokens) return true
  const contextWindow = topicRuntime?.contextWindow
  if (contextWindow === null || contextWindow === undefined) return false
  return contextTokens + task.contract.estimate.tokens + safetyMarginTokens > contextWindow
}

/** 按分数降序、topicId 升序挑出命中主题；分数不到阈值或领先不足返回 null。 */
function matchTopic(
  candidates: readonly RouteCandidateScore[],
  knownTopics: ReadonlyMap<TopicId, TopicProfile>,
): { readonly topic: TopicProfile } | { readonly reason: 'no_match' | 'ambiguous' } {
  const ranked = candidates
    .filter((candidate) => knownTopics.has(candidate.topicId))
    .sort((left, right) => right.score - left.score || compareText(left.topicId, right.topicId))
  const top = ranked[0]
  if (top === undefined || top.score < ROUTE_THRESHOLD) return { reason: 'no_match' }
  const second = ranked[1]
  if (second !== undefined && top.score - second.score < ROUTE_MARGIN) return { reason: 'ambiguous' }
  return { topic: knownTopics.get(top.topicId)! }
}

function routeBoundTopic(
  input: RouterInput,
  topic: TopicProfile,
  runtimeById: ReadonlyMap<TopicId, TopicRuntime>,
): RouteDecision {
  const { task } = input
  const topicRuntime = runtimeById.get(topic.topicId)
  if (topicRuntime?.running === true) {
    return { kind: 'wait', topicId: topic.topicId, reason: 'busy' }
  }
  if (topicRuntime?.pendingReview === true) {
    return { kind: 'wait', topicId: topic.topicId, reason: 'pending_review' }
  }
  if (hasPathConflict(task, topicRuntime)) {
    return { kind: 'wait', topicId: topic.topicId, reason: 'path_conflict' }
  }
  if (topic.sessionId === null) {
    return { kind: 'rotate', topicId: topic.topicId, fromSessionId: null, reason: 'no_session' }
  }
  if (isContextFull(task, topicRuntime, input.params.rotation, input.params.safetyMarginTokens)) {
    return {
      kind: 'rotate',
      topicId: topic.topicId,
      fromSessionId: topic.sessionId,
      reason: 'context_full',
    }
  }
  return {
    kind: 'reuse',
    topicId: topic.topicId,
    sessionId: topic.sessionId,
    reason: 'feature_affinity',
  }
}

function routeUnbound(
  input: RouterInput,
  knownTopics: ReadonlyMap<TopicId, TopicProfile>,
  runtimeById: ReadonlyMap<TopicId, TopicRuntime>,
): RouteDecision {
  const { task, feature } = input
  const matched = matchTopic(input.candidates, knownTopics)
  if (!('topic' in matched)) {
    return { kind: 'create', profile: createProfile(feature), reason: matched.reason }
  }

  const topic = matched.topic
  const topicRuntime = runtimeById.get(topic.topicId)
  if (topicRuntime?.running === true || topicRuntime?.pendingReview === true) {
    return { kind: 'create', profile: createProfile(feature), reason: 'candidate_busy' }
  }
  if (hasPathConflict(task, topicRuntime)) {
    return { kind: 'create', profile: createProfile(feature), reason: 'candidate_conflict' }
  }
  if (isContextFull(task, topicRuntime, input.params.rotation, input.params.safetyMarginTokens)) {
    return { kind: 'create', profile: createProfile(feature), reason: 'candidate_full' }
  }
  if (topic.sessionId === null) {
    return { kind: 'create', profile: createProfile(feature), reason: 'candidate_busy' }
  }
  return { kind: 'reuse', topicId: topic.topicId, sessionId: topic.sessionId, reason: 'profile_match' }
}

export function routeTask(input: RouterInput): RouteDecision {
  const { feature } = input
  const topicById = new Map(input.topics.map((topic) => [topic.topicId, topic]))
  const runtimeById = new Map(input.runtime.map((topicRuntime) => [topicRuntime.topicId, topicRuntime]))

  const boundTopic = feature.topicId === null ? undefined : topicById.get(feature.topicId)
  if (boundTopic !== undefined && !boundTopic.archived) {
    return routeBoundTopic(input, boundTopic, runtimeById)
  }

  const knownTopics = new Map(
    input.topics.filter((topic) => !topic.archived).map((topic) => [topic.topicId, topic]),
  )
  return routeUnbound(input, knownTopics, runtimeById)
}
