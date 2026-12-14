/**
 * Plan-layer MergeHost over the repository merge lease and `mergeTopicToMain`
 * (PLAN-V0.7 L7, probe P6, decision D7).
 *
 * The adapter fills a `MergeRequest` from the host ledger instead of trusting a
 * caller: the latest `message.posted` handoff for the task supplies head,
 * changed paths and gates; the latest `review.recorded` supplies the verdict
 * only when it was recorded after that handoff; other features and in-flight
 * locks come from the plan snapshot. `mergePermit` runs on that request, and a
 * decision other than `merge` becomes `refused` before any git write. The
 * repository preconditions (checked out on main, clean tree, no merge in
 * progress, branch still at the expected head) and the conflict abort live in
 * `mergeTopicToMain`; non-conflict git failures throw through it.
 *
 * The task's topic branch comes from the task-to-branch registry the runtime
 * fills at dispatch time. This adapter never wraps `cowork_checkout_merge`.
 */
import type {
  DomainEvent,
  Feature,
  RepoPath,
  TaskId,
} from '../protocol/index.js'
import type { EventLog, MergeHost } from '../domains/plan/ports.js'
import type { PlanStore } from '../domains/plan/plan-store.js'
import type { Projection } from '../domains/plan/plan-projection.js'
import { mergePermit, type MergeRequest } from '../domains/plan/merge-permit.js'
import { mergeTopicToMain } from '../domains/isolation/merge-main.js'
import { createMergeLease } from '../domains/isolation/merge-lock.js'
import { nodeGitRunner, type GitRunner } from '../domains/isolation/checkout.js'
import type { PlanTaskBranches } from './plan-topics.js'

/** Input of the ledger-to-request builder shared by the runtime and the adapter. */
export interface MergeLedgerInput {
  readonly taskId: TaskId
  readonly events: readonly DomainEvent[]
  readonly projection: Projection
  readonly requiredGates: readonly string[]
}

export type MergeLedgerResult =
  | { readonly ok: true; readonly request: MergeRequest }
  | { readonly ok: false; readonly refused: string }

interface HandoffRecord {
  readonly seq: number
  readonly head: string | null
  readonly changedPaths: readonly RepoPath[]
  readonly commands: readonly { readonly command: string; readonly exitCode: number }[]
}

/** The latest done handoff the task reported. */
function latestHandoff(events: readonly DomainEvent[], taskId: TaskId): HandoffRecord | null {
  let latest: HandoffRecord | null = null
  for (const event of events) {
    if (event.type !== 'message.posted') continue
    const { message, handoff } = event.payload
    if (message.taskId !== taskId || handoff === undefined) continue
    if (latest === null || event.seq > latest.seq) {
      latest = {
        seq: event.seq,
        head: handoff.head,
        changedPaths: handoff.changedPaths,
        commands: handoff.commands,
      }
    }
  }
  return latest
}

/** The latest review verdict recorded for the task. */
function latestReview(
  events: readonly DomainEvent[],
  taskId: TaskId,
): { readonly seq: number; readonly verdict: 'pass' | 'needs_revision' } | null {
  let latest: { readonly seq: number; readonly verdict: 'pass' | 'needs_revision' } | null = null
  for (const event of events) {
    if (event.type !== 'review.recorded') continue
    if (event.payload.taskId !== taskId) continue
    if (latest === null || event.seq > latest.seq) {
      latest = { seq: event.seq, verdict: event.payload.verdict }
    }
  }
  return latest
}

/** The in-flight assignments that can overlap another merge. */
function inFlightOf(projection: Projection): MergeRequest['inFlight'] {
  const entries: { readonly taskId: TaskId; readonly featureId: Feature['featureId']; readonly lockedPaths: readonly RepoPath[] }[] = []
  for (const assignment of projection.assignments.values()) {
    if (assignment.state === 'released') continue
    const task = projection.tasks.get(assignment.taskId)
    if (task === undefined) continue
    entries.push({ taskId: assignment.taskId, featureId: task.featureId, lockedPaths: assignment.lockedPaths })
  }
  return entries
}

/**
 * Build the `MergeRequest` the permit checks from the host ledger.
 *
 * A missing task or feature is a refusal rather than a throw because the
 * caller's request is still a merge attempt that must leave `main` untouched.
 * The review is attached only when it was recorded after the latest handoff
 * and the handoff named a head; otherwise the permit sees `review_missing`.
 */
export function buildMergeRequest(input: MergeLedgerInput): MergeLedgerResult {
  const task = input.projection.tasks.get(input.taskId)
  if (task === undefined) return { ok: false, refused: `no task is recorded for ${input.taskId}` }
  const feature = input.projection.features.get(task.featureId)
  if (feature === undefined) return { ok: false, refused: `no feature is recorded for task ${input.taskId}` }
  const handoff = latestHandoff(input.events, input.taskId)
  const head = handoff?.head ?? null
  const reviewEvent = latestReview(input.events, input.taskId)
  const review = handoff !== null && head !== null && head !== '' && reviewEvent !== null
    && reviewEvent.seq > handoff.seq
    ? { head, verdict: reviewEvent.verdict }
    : null
  return {
    ok: true,
    request: {
      task,
      feature,
      head,
      changedPaths: handoff?.changedPaths ?? [],
      gates: handoff?.commands ?? [],
      requiredGates: input.requiredGates,
      review,
      otherFeatures: [...input.projection.features.values()].map((entry) => ({
        featureId: entry.featureId,
        ownedScope: entry.ownedScope,
      })),
      inFlight: inFlightOf(input.projection),
    },
  }
}

/** Everything the merge adapter reads from the plan layer. */
export interface PlanMergeHostDeps {
  readonly repoPath: string
  readonly store: PlanStore
  readonly events: EventLog
  readonly branches: Pick<PlanTaskBranches, 'get'>
  /** Gate commands every handoff must have run and passed; defaults to none. */
  readonly requiredGates?: readonly string[]
  readonly runGit?: GitRunner
}

/**
 * Build the plan MergeHost over one repository's merge lease.
 *
 * `acquire`/`release` hold the real cross-process file lease, non-blocking for
 * another task and re-entrant for the same one. `merge` rebuilds the ledger
 * request on each call so a moved head, a new review or a changed snapshot is
 * checked against the state at merge time.
 */
export function createPlanMergeHost(deps: PlanMergeHostDeps): MergeHost {
  const lease = createMergeLease(deps.repoPath)
  const requiredGates = deps.requiredGates ?? []
  const runGit = deps.runGit ?? nodeGitRunner

  return {
    async acquire(taskId) {
      const held = await lease.acquire(taskId)
      return held.ok
    },

    async release(taskId) {
      await lease.release(taskId)
    },

    async merge(input) {
      const [projection, events] = await Promise.all([deps.store.snapshot(), deps.events.read()])
      const built = buildMergeRequest({
        taskId: input.taskId,
        events,
        projection,
        requiredGates,
      })
      if (!built.ok) return { ok: false, refused: built.refused }
      const request = built.request
      if (request.head === null || request.head === '') {
        return { ok: false, refused: `no handoff head is recorded for task ${input.taskId}` }
      }
      if (request.head !== input.head) {
        return { ok: false, refused: `the reported handoff head ${request.head} is not the requested head ${input.head}` }
      }
      const decision = mergePermit(request)
      if (decision.kind !== 'merge') {
        return { ok: false, refused: `merge permit refused: ${decision.reasons.join(', ')}` }
      }
      const branch = await deps.branches.get(input.taskId)
      if (branch === undefined) {
        return { ok: false, refused: `no topic branch is recorded for task ${input.taskId}` }
      }
      const outcome = await mergeTopicToMain({
        repoPath: deps.repoPath,
        branch: branch.branch,
        expectedHead: input.head,
        sourcePath: branch.path,
        runGit,
      })
      if (outcome.status === 'merged') return { ok: true, commit: outcome.commit }
      if (outcome.status === 'conflict') return { ok: false, conflicts: outcome.conflicts }
      return { ok: false, refused: outcome.reason }
    },
  }
}
