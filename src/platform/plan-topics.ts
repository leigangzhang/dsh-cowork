/**
 * Plan-layer topic directory and task branch registry (PLAN-V0.7 L7, R9 stage 2).
 *
 * The plan core's `TopicDirectory` port names index topics, session runtime and
 * the structured matcher. In the new layer a plan topic is its own record in
 * the plan `KvStore` under `plan.topics` (the old project index is not mixed in
 * until L14 migrates it); the runtime readings come from `SessionHost` and the
 * plan snapshot. Scoring reuses the frozen structured weights (ownedPaths and
 * aliases 3, title and scope 2); `TopicProfile` carries neither a digest nor a
 * timestamp, so those two terms of the old matcher have no input here.
 *
 * The branch registry stores `taskId -> { topicId, path, branch }` under
 * `plan.taskBranches`. The runtime records a dispatch when it observes
 * `assignment.dispatched` joined with its `assignment.reserved`; the merge
 * adapter reads the mapping to find the branch to merge.
 */
import { randomUUID } from 'node:crypto'
import type {
  Feature,
  RepoPath,
  SessionId,
  Task,
  TaskId,
  TopicId,
  TopicProfile,
  TopicRuntime,
} from '../protocol/index.js'
import type { KvStore, TopicDirectory } from '../domains/plan/ports.js'
import type { PlanStore } from '../domains/plan/plan-store.js'
import type { Projection } from '../domains/plan/plan-projection.js'
import { topicBranch } from '../domains/isolation/merge-main.js'
import { tokenize } from '../domains/routing/routing.js'

/** Kv key holding the plan topic records. */
const TOPICS_KEY = 'plan.topics'
/** Kv key holding the task-to-branch mapping. */
const TASK_BRANCHES_KEY = 'plan.taskBranches'
/** Structured-match weights shared with the routing domain. */
const PATH_WEIGHT = 3
const ALIAS_WEIGHT = 3
const TITLE_WEIGHT = 2
const SCOPE_WEIGHT = 2

/** One session listing row as the directory reads it. */
export interface PlanTopicSessionSource {
  listSessions(): Promise<readonly {
    readonly sessionId: SessionId
    readonly running: boolean
    readonly contextTokens: number | null
    readonly contextWindow: number | null
  }[]>
}

export interface PlanTopicDirectoryDeps {
  readonly kv: KvStore
  readonly repoPath: string
  readonly store: PlanStore
  readonly sessions: PlanTopicSessionSource
  readonly newTopicId?: () => string
}

/** Lowercase a path the way the structured matcher does. */
function normalizePath(value: string): string {
  return value.toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '')
}

/** The intent text and token set one task/feature pair scores against. */
function intentOf(task: Task, feature: Feature): { text: string; tokens: ReadonlySet<string> } {
  const text = [
    feature.title,
    task.title,
    task.contract.objective,
    ...feature.ownedScope,
    ...task.contract.inScope,
  ].join('\n')
  return { text: normalizePath(text), tokens: new Set(tokenize(text)) }
}

/** The score of one topic against one task/feature pair, or 0 for no signal. */
function scoreTopic(profile: TopicProfile, intent: { text: string; tokens: ReadonlySet<string> }): number {
  let score = 0
  for (const path of profile.ownedPaths) {
    const normalized = normalizePath(path)
    if (normalized !== '' && intent.text.includes(normalized)) score += PATH_WEIGHT
  }
  for (const alias of profile.aliases) {
    const aliasTokens = tokenize(alias)
    if (aliasTokens.length === 0) continue
    if (aliasTokens.every((token) => intent.tokens.has(token))) score += ALIAS_WEIGHT
  }
  for (const token of tokenize(profile.title)) {
    if (intent.tokens.has(token)) score += TITLE_WEIGHT
  }
  for (const token of tokenize(profile.scope)) {
    if (intent.tokens.has(token)) score += SCOPE_WEIGHT
  }
  return score
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Read the topic map, treating an absent document as empty. */
async function readTopics(kv: KvStore): Promise<Record<string, TopicProfile>> {
  return (await kv.get<Record<string, TopicProfile>>(TOPICS_KEY)) ?? {}
}

/** Build the plan topic directory over the plan KvStore. */
export function createPlanTopicDirectory(deps: PlanTopicDirectoryDeps): TopicDirectory {
  const newTopicId = deps.newTopicId ?? (() => `topic-${randomUUID()}`)
  const list = async (): Promise<readonly TopicProfile[]> => Object.values(await readTopics(deps.kv))

  return {
    list,

    async runtime(): Promise<readonly TopicRuntime[]> {
      const snapshot: Projection = await deps.store.snapshot()
      const sessions = await deps.sessions.listSessions()
      const topics = Object.values(await readTopics(deps.kv))
      return topics.map((topic): TopicRuntime => {
        const featureIds = [...snapshot.features.values()]
          .filter((feature) => feature.topicId === topic.topicId)
          .map((feature) => feature.featureId)
        const featureSet = new Set(featureIds)
        const taskIds = new Set(
          [...snapshot.tasks.values()]
            .filter((task) => featureSet.has(task.featureId))
            .map((task) => task.taskId),
        )
        const inFlight = [...snapshot.assignments.values()]
          .filter((assignment) => taskIds.has(assignment.taskId) && assignment.state !== 'released')
        const pendingReview = [...snapshot.tasks.values()]
          .some((task) => featureSet.has(task.featureId) && task.status === 'in_review')
        const session = sessions.find((row) => row.sessionId === topic.sessionId)
        return {
          topicId: topic.topicId,
          running: session?.running ?? false,
          pendingReview,
          contextTokens: session?.contextTokens ?? null,
          contextWindow: session?.contextWindow ?? null,
          inFlightPaths: [...new Set(inFlight.flatMap((assignment) => assignment.lockedPaths))],
        }
      })
    },

    async score(task, feature) {
      const intent = intentOf(task, feature)
      const topics = await list()
      const scored: { readonly topicId: TopicId; readonly score: number }[] = []
      for (const topic of topics) {
        if (topic.archived) continue
        const score = scoreTopic(topic, intent)
        if (score > 0) scored.push({ topicId: topic.topicId, score })
      }
      scored.sort((left, right) => right.score - left.score || compareText(left.topicId, right.topicId))
      return scored
    },

    async create(profile) {
      const topicId = newTopicId()
      const topics = await readTopics(deps.kv)
      await deps.kv.set(TOPICS_KEY, {
        ...topics,
        [topicId]: {
          topicId,
          title: profile.title,
          scope: profile.scope,
          ownedPaths: [...profile.ownedPaths],
          aliases: [],
          sessionId: null,
          archived: false,
        },
      })
      return topicId
    },

    async bindSession(topicId, sessionId) {
      const topics = await readTopics(deps.kv)
      const topic = topics[topicId]
      if (topic === undefined) throw new Error(`unknown plan topic: ${topicId}`)
      await deps.kv.set(TOPICS_KEY, { ...topics, [topicId]: { ...topic, sessionId } })
    },
  }
}

/** Where one task's commits live: its topic clone and branch. */
export interface PlanTaskBranch {
  readonly topicId: TopicId
  readonly path: string
  readonly branch: string
}

/** The task-to-branch mapping the merge adapter reads. */
export interface PlanTaskBranches {
  /** Record the clone and branch for the topic a task was dispatched to. */
  record(taskId: TaskId, topicId: TopicId): Promise<void>
  /** The branch of one task, or undefined when it was never dispatched. */
  get(taskId: TaskId): Promise<PlanTaskBranch | undefined>
}

/** Build the serialized task-to-branch registry. */
export function createPlanTaskBranches(deps: { readonly kv: KvStore; readonly repoPath: string }): PlanTaskBranches {
  let queue: Promise<unknown> = Promise.resolve()

  const read = async (): Promise<Record<string, PlanTaskBranch>> =>
    (await deps.kv.get<Record<string, PlanTaskBranch>>(TASK_BRANCHES_KEY)) ?? {}

  return {
    record(taskId, topicId) {
      const run = queue.then(async () => {
        const current = await read()
        const { path, branch } = topicBranch(deps.repoPath, topicId)
        await deps.kv.set(TASK_BRANCHES_KEY, { ...current, [taskId]: { topicId, path, branch } })
      })
      queue = run.catch(() => {})
      return run
    },

    async get(taskId) {
      return (await read())[taskId]
    },
  }
}
