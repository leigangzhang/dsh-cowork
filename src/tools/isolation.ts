/**
 * The two M10 isolation tools: `cowork_work_item_create` and
 * `cowork_checkout_merge`.
 *
 * Both keep their business rules in the domain modules (`src/domains/isolation/work-item.ts`,
 * `src/domains/isolation/checkout.ts`, `src/domains/review/review-request.ts`) and this file only orchestrates:
 * role gates, the canonical index reads/writes, the review request lookup, the
 * cross-process merge lock, and the after-merge teardown. The merge target is
 * `main`, and only a passed review of the current head may move it: the plugin
 * never commits directly to `main` and refuses any other merge target (T6, R9).
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { buildActivityEvent } from '../store/activity.js'
import { DIR_MODE, readTextIfPresent } from '../store/atomic-json.js'
import { attemptDelivery } from '../domains/notices/delivery.js'
import {
  CHECKOUT_ERROR,
  DEFAULT_MERGE_LOCK_WAIT_MS,
  inspectCheckout,
  mergeCheckout,
  removeCheckout,
  workItemIsolationTarget,
} from '../domains/isolation/checkout.js'
import type { CheckoutStatus, GitRunner } from '../domains/isolation/checkout.js'
import {
  applyThreadStatus,
  describeError,
  teardownMergedCheckout,
  teardownMergedWorkItem,
} from '../domains/isolation/checkout-teardown.js'
import {
  checkLegacyThreadMerge,
  isEmptyTreeBase,
  mergeGate,
  parseReviewRequestRecord,
  reviewRequestFileName,
} from '../domains/review/review-request.js'
import type { ReviewRequestRecord } from '../domains/review/review-request.js'
import type { ThreadRecord } from '../store/project-store.js'
import type { CoworkToolDeps, ProjectRuntime } from '../platform/tool-runtime.js'
import {
  DEFAULT_ISOLATION_PROVIDER,
  callerOf,
  isFailure,
  mapError,
  nowOf,
  openProject,
  renderJson,
  runGit,
  threadView,
  toJson,
} from '../platform/tool-runtime.js'
import { ERROR_CODES, M10_ERROR_CODES, TOPIC_ERROR_CODES, checkRole, failure, success } from '../platform/tool-model.js'
import type { ToolFailure } from '../platform/tool-model.js'
import { captureWorkItemHead, createWorkItem, markWorkItem, workItemView } from '../domains/isolation/work-item.js'
import type { WorkItemView } from '../domains/isolation/work-item.js'

/** The one branch accepted work may be merged into; it must be checked out. */
const MERGE_TARGET_BRANCH = 'main'
/** Repository files the plugin owns; they never make the work tree dirty. */
const PROJECT_STATE_PATHS = '.dsh-cowork/'
/** Directory the review request files live in, relative to the repository root. */
const REVIEWS_RELATIVE_DIR = join('.dsh-cowork', 'reviews')
/** Most conflict files one merge failure lists; the count is reported beside it. */
const CONFLICT_FILES_SHOWN = 100
/** Most dirty entries one refused merge lists. */
const DIRTY_ENTRIES_SHOWN = 20

/** The git runner one tool call uses (tests inject a fake, production the node runner). */
type GitDeps = { runGit: GitRunner }

/** Resolve the git runner for one call, defaulting to the shared node runner. */
function gitDepsOf(deps: { runGit?: GitRunner }): GitDeps {
  return { runGit: deps.runGit ?? runGit }
}

/** Trim one optional string argument; an empty or absent value is null. */
function trimmedArg(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

// ---------------------------------------------------------------------------
// cross-process merge lock
// ---------------------------------------------------------------------------

/**
 * File handed to `withFileLock` for the merge lock, relative to the repository
 * root. The primitive writes its `<pid>\n` holder record to this path plus
 * `.lock` (`.dsh-cowork/merge.lock.lock`). It is separate from the store
 * writer lock: a merge holds this lock for its whole run and takes the store
 * lock inside it for each write, never the other way round.
 */
const MERGE_LOCK_RELATIVE_PATH = join('.dsh-cowork', 'merge.lock')
/** Message prefix of the lock primitive's acquisition timeout (it carries no code). */
const LOCK_TIMEOUT_PREFIX = 'atomic-write: timed out waiting for the writer lock'

/** The holder pid a lock record names, or null when the record is absent or incomplete. */
async function readMergeLockHolder(recordPath: string): Promise<number | null> {
  const record = await readTextIfPresent(recordPath)
  const match = record === undefined ? null : /^(\d+)\n$/.exec(record)
  return match === null ? null : Number(match[1])
}

/** The refusal for a merge lock that stayed held for the whole wait. */
function mergeBusyFailure(repoPath: string, recordPath: string, waitMs: number, holderPid: number | null): ToolFailure {
  const holder = holderPid === null ? 'another process' : `process pid ${holderPid}`
  return failure(
    CHECKOUT_ERROR.mergeBusy,
    `${holder} held the merge lock of ${repoPath} (${recordPath}) for the whole ${waitMs} ms wait; `
      + 'retry after that merge finishes. A lock whose holder exited is taken over automatically; '
      + 'a record naming a live process that is not merging must be removed by hand',
    { repoPath, lockPath: recordPath, holderPid, waitMs },
  )
}

/**
 * Run one whole merge (preconditions, gate, `git merge`, state writes,
 * teardown) while holding the repository's cross-process merge lock, so two
 * merges of one repository never interleave, whether they run in one process
 * or several. A contender waits up to `waitMs` with the primitive's polling
 * back-off; a holder whose pid no longer exists (`ESRCH`) is taken over, and
 * any other holder, including this process itself, is waited for. A wait that
 * expires returns `checkout/merge-busy` with the recorded holder pid; every
 * other error, including one the operation throws, propagates after the lock
 * is released. PIDs are compared on this host only, so the repository must be
 * on a local disk.
 */
async function withMergeLock<T>(repoPath: string, waitMs: number, operation: () => Promise<T>): Promise<T | ToolFailure> {
  const lockFile = join(repoPath, MERGE_LOCK_RELATIVE_PATH)
  await mkdir(dirname(lockFile), { recursive: true, mode: DIR_MODE })
  let entered = false
  try {
    return await withFileLock(lockFile, () => {
      entered = true
      return operation()
    }, { waitMs })
  } catch (error) {
    if (entered || !(error instanceof Error) || !error.message.startsWith(LOCK_TIMEOUT_PREFIX)) throw error
    const recordPath = `${lockFile}.lock`
    return mergeBusyFailure(repoPath, recordPath, waitMs, await readMergeLockHolder(recordPath))
  }
}

// ---------------------------------------------------------------------------
// merge target and review-request lookup
// ---------------------------------------------------------------------------

/** Result of reading the repository's checked-out branch. */
interface BranchProbe {
  branch: string | null
  error: string | null
}

/** The branch the repository currently has checked out, or why it could not be read. */
async function currentBranch(deps: GitDeps, repoPath: string): Promise<BranchProbe> {
  const result = await deps.runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)
  if (result.code !== 0) {
    return { branch: null, error: result.stderr.trim() === '' ? `exit ${result.code}` : result.stderr.trim() }
  }
  const branch = result.stdout.trim()
  return { branch: branch === '' || branch === 'HEAD' ? null : branch, error: null }
}

/** The refusal when the repository is not checked out on the merge target. */
function mergeTargetFailure(repoPath: string, branch: string | null): ToolFailure {
  const where = branch === null ? 'on a detached or unknown HEAD' : `checked out on ${branch}`
  return failure(
    M10_ERROR_CODES.checkoutMainRequired,
    `refusing to merge in ${repoPath}: the repository is ${where}, not on ${MERGE_TARGET_BRANCH}; `
      + `check out ${MERGE_TARGET_BRANCH} — the plugin merges accepted work into ${MERGE_TARGET_BRANCH} only`,
    { repoPath, branch, requiredBranch: MERGE_TARGET_BRANCH },
  )
}

/** Result of reading the repository's own work tree state. */
interface RepositoryProbe {
  clean: boolean
  entries: string[]
  error: string | null
}

/**
 * The repository work tree state, ignoring the plugin's own `.dsh-cowork/`
 * state. An uncommitted change anywhere else would be carried into the merge
 * commit or block it, so the merge refuses before any git write.
 *
 * @param deps The git runner for this call.
 * @param repoPath Repository root.
 * @returns The dirty entries (bounded), or why git could not report them.
 */
async function repositoryState(deps: GitDeps, repoPath: string): Promise<RepositoryProbe> {
  const args = ['status', '--porcelain', '--', '.', `:(exclude)${PROJECT_STATE_PATHS}`]
  const result = await deps.runGit(args, repoPath)
  if (result.code !== 0) {
    return {
      clean: false,
      entries: [],
      error: result.stderr.trim() === '' ? `exit ${result.code}` : result.stderr.trim(),
    }
  }
  const entries = result.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
  return { clean: entries.length === 0, entries: entries.slice(0, DIRTY_ENTRIES_SHOWN), error: null }
}

/** The refusal when the repository work tree is not clean. */
function repositoryDirtyFailure(repoPath: string, entries: readonly string[]): ToolFailure {
  return failure(
    CHECKOUT_ERROR.dirty,
    `the repository work tree of ${repoPath} has uncommitted changes; commit or discard them before merging into ${MERGE_TARGET_BRANCH}`,
    { repoPath, entries },
  )
}

/**
 * The message sent back to the topic after an aborted conflicting merge: the
 * conflict files it must resolve in its clone before requesting another review.
 */
function mergeConflictMessage(details: Record<string, unknown>): string {
  const workItemId = typeof details.workItemId === 'string' ? details.workItemId : 'the work item'
  const files = Array.isArray(details.conflictFiles) ? details.conflictFiles.map(String) : []
  const total = typeof details.conflictFilesTotal === 'number' ? details.conflictFilesTotal : files.length
  return `Merging ${workItemId} into ${MERGE_TARGET_BRANCH} conflicted in ${total} file(s): ${files.join(', ')}. `
    + `${MERGE_TARGET_BRANCH} did not change. Resolve the conflict in your clone, commit, and request another review.`
}

/**
 * Read every stored review request of this model. The legacy verdict-only files
 * (`review.ts`'s `ReviewRecord`) predate `requestId`/`status` and stay read-only,
 * so a file that does not parse as a request is skipped instead of interpreted.
 * File names are checked against each record's own identity.
 */
async function readReviewRequests(opened: { repoPath: string; store: { readText(absPath: string): Promise<string | null> } }): Promise<ReviewRequestRecord[]> {
  const directory = join(opened.repoPath, REVIEWS_RELATIVE_DIR)
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
  const requests: ReviewRequestRecord[] = []
  for (const fileName of names.filter((name) => name.endsWith('.json')).sort()) {
    const text = await opened.store.readText(join(directory, fileName))
    if (text === null) continue
    const parsed = parseReviewRequestRecord(text)
    if (!parsed.ok) continue
    if (reviewRequestFileName(parsed.record.topicId, parsed.record.requestId) !== fileName) continue
    requests.push(parsed.record)
  }
  return requests
}

// ---------------------------------------------------------------------------
// cowork_work_item_create
// ---------------------------------------------------------------------------

/**
 * The tool-registry slice of the plugin context; the rest of `ctx` stays opaque.
 */
export interface WorkItemToolsHost {
  tools: { register(definition: ToolDefinition): () => void }
}

/**
 * What `registerWorkItemTools` needs beyond the shared bag: an id source and a
 * git runner, both optional so production keeps the defaults and a test can make
 * a creation deterministic or a clone fail.
 */
export interface WorkItemToolDeps extends CoworkToolDeps {
  newWorkItemId?: () => string
  runGit?: GitRunner
}

/** What `registerCheckoutTools` needs beyond the shared bag. */
export interface CheckoutToolDeps extends CoworkToolDeps {
  runGit?: GitRunner
}

/**
 * Register `cowork_work_item_create` (topic/master): clone one isolated work
 * item, write its `active` v2 record, and record the creation activity. The tool
 * is registered but not yet assembled by `src/app/tools.ts`; M10.4b owns the 15-tool
 * order.
 */
export function registerWorkItemTools(ctx: unknown, deps: WorkItemToolDeps): Array<() => void> {
  const host = ctx as WorkItemToolsHost
  const disposers: Array<() => void> = []
  const gitDeps = gitDepsOf(deps)

  disposers.push(host.tools.register(defineTool({
    name: 'cowork_work_item_create',
    description:
      'Create one isolated work item: clone the repository HEAD into .dsh-cowork/workitems/<id> on branch cowork/<id>, write its index record, and record the creation. A topic creates work items for itself; the master must pass topicId.',
    parameters: {
      topicId: {
        type: 'string',
        description: 'Topic the work item belongs to. Optional for a topic caller (defaults to the caller), required for the master.',
      },
      baseRef: {
        type: 'string',
        description: 'Ref the clone starts from; defaults to the repository current HEAD.',
      },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: async (args, exec) => {
      const caller = callerOf(exec)
      if (isFailure(caller)) return toJson(caller)
      try {
        const opened = await openProject(caller, deps)
        if (isFailure(opened)) return toJson(opened)
        const document = await opened.store.readIndexDocument()
        const isTopic = document.topics.some((topic) => topic.topicId === caller.sessionId)
        const isMaster = caller.sessionId === document.masterSessionId
        if (!isTopic && !isMaster) {
          return toJson(failure(
            ERROR_CODES.roleForbidden,
            `cowork_work_item_create is restricted to a topic or the master; session ${caller.sessionId} is neither`,
            { role: 'topic-or-master', sessionId: caller.sessionId, masterSessionId: document.masterSessionId },
          ))
        }
        const explicitTopic = trimmedArg(args.topicId)
        let topicId: string
        if (isTopic) {
          // A topic owns its work items; it may not create one for another topic.
          topicId = explicitTopic ?? caller.sessionId
          if (topicId !== caller.sessionId) {
            return toJson(failure(
              ERROR_CODES.roleForbidden,
              `topic ${caller.sessionId} may only create work items for itself, not for ${topicId}`,
              { role: 'topic', sessionId: caller.sessionId, topicId },
            ))
          }
        } else {
          if (explicitTopic === null) {
            return toJson(failure(
              M10_ERROR_CODES.workItemCreateFailed,
              'the master must pass the topicId a work item belongs to',
              { caller: caller.sessionId },
            ))
          }
          topicId = explicitTopic
        }
        if (!document.topics.some((topic) => topic.topicId === topicId)) {
          return toJson(failure(
            TOPIC_ERROR_CODES.topicNotFound,
            `topic not found in the project index: ${topicId}`,
            { topicId },
          ))
        }

        const baseRef = trimmedArg(args.baseRef)
        const created = await createWorkItem(
          {
            runGit: gitDeps.runGit,
            store: opened.store,
            now: () => nowOf(deps),
            newWorkItemId: deps.newWorkItemId ?? (() => randomUUID()),
          },
          {
            repoPath: opened.repoPath,
            topicId,
            isolationProvider: deps.isolationProvider ?? DEFAULT_ISOLATION_PROVIDER,
            ...(baseRef === null ? {} : { baseRef }),
          },
        )
        if (!created.ok) return toJson(failure(created.code, created.message, created.details))
        return toJson(success({
          workItemId: created.workItem.workItemId,
          topicId: created.workItem.topicId,
          path: created.workItem.path,
          branch: created.workItem.branch,
          baseCommit: created.workItem.baseCommit,
          headCommit: created.workItem.headCommit,
          status: created.workItem.status,
        }))
      } catch (error) {
        return toJson(mapError(error))
      }
    },
  })))

  return disposers
}

// ---------------------------------------------------------------------------
// cowork_checkout_merge
// ---------------------------------------------------------------------------

/** One work-item merge, before serialization. */
interface WorkItemMergeInput {
  opened: ProjectRuntime
  deps: CheckoutToolDeps
  gitDeps: GitDeps
  workItemId: string
  message: string | null
}

/** Whether the reviewed base is an ancestor of the head, or why git failed. */
type AncestryProbe =
  | { ok: true }
  | { ok: false; exitCode: number; detail: string }

/**
 * Ask git whether the reviewed base is an ancestor of the head. The empty tree
 * stands in for the parent of a repository's first commit: it cannot be
 * resolved by `merge-base`, and it is an ancestor of every commit.
 */
async function reviewedBaseAncestry(
  gitDeps: GitDeps,
  baseCommit: string,
  headCommit: string,
  cwd: string,
): Promise<AncestryProbe> {
  if (isEmptyTreeBase(baseCommit)) return { ok: true }
  const result = await gitDeps.runGit(['merge-base', '--is-ancestor', baseCommit, headCommit], cwd)
  if (result.code === 0) return { ok: true }
  if (result.code === 1) return { ok: false, exitCode: 1, detail: '' }
  return { ok: false, exitCode: result.code, detail: result.stderr.trim() || `exit ${result.code}` }
}


/** Merge one work item and report either the merge or a stable refusal. */
async function mergeWorkItem(input: WorkItemMergeInput): Promise<{ ok: true } & Record<string, unknown> | ToolFailure> {
  const { opened, deps, gitDeps, workItemId, message } = input
  const now = nowOf(deps)
  const document = await opened.store.readIndexDocument()
  const workItem = document.workItems.find((entry) => entry.workItemId === workItemId) ?? null
  if (workItem === null) {
    return failure(M10_ERROR_CODES.workItemNotFound, `work item not found in the project index: ${workItemId}`, { workItemId })
  }
  if (workItem.status !== 'reviewing') {
    return failure(
      M10_ERROR_CODES.workItemNotReady,
      `work item ${workItemId} is ${workItem.status}; only a reviewing work item may be merged`,
      { workItemId, status: workItem.status },
    )
  }

  // The clone must exist and be clean before any gate decision.
  let inspected: CheckoutStatus
  try {
    inspected = await inspectCheckout(gitDeps, {
      repoPath: opened.repoPath,
      target: workItemIsolationTarget(workItemId),
    })
  } catch (error) {
    return failure(CHECKOUT_ERROR.pathGuard, describeError(error), { workItemId })
  }
  if (!inspected.exists) {
    return failure(CHECKOUT_ERROR.notFound, `no work-item clone at ${workItem.path}`, { workItemId, path: workItem.path })
  }
  if (inspected.dirty) {
    return failure(
      M10_ERROR_CODES.reviewDirtyWorktree,
      `the clone of work item ${workItemId} has uncommitted changes; commit or discard them before merging`,
      { workItemId, path: workItem.path },
    )
  }

  // Refresh the head from the clone itself, then bind the review to it.
  const captured = await captureWorkItemHead(
    { runGit: gitDeps.runGit, store: opened.store, now: () => now },
    { repoPath: opened.repoPath, workItemId },
  )
  if (!captured.ok) return failure(captured.code, captured.message, captured.details)
  // `captureWorkItemHead` only succeeds after reading a non-empty HEAD in the
  // clone, so a null here is a broken domain contract, not a reachable input;
  // the one-line guard still narrows the view's nullable field and answers
  // defensively if that contract ever breaks.
  const headCommit = captured.workItem.headCommit
  if (headCommit === null) return failure(CHECKOUT_ERROR.gitFailed, `work item ${workItemId} has no head commit`, { workItemId })

  const request = await readReviewRequests(opened)
  const passed = request.filter(
    (entry) => entry.workItemId === workItemId && entry.status === 'pass',
  )
  const sameHead = passed.find((entry) => entry.headCommit === headCommit) ?? null
  if (sameHead === null) {
    if (passed.length === 0) {
      return failure(
        ERROR_CODES.reviewNotPassed,
        `work item ${workItemId} has no passed review request; the topic must request a review before it can be merged`,
        { workItemId, headCommit },
      )
    }
    return failure(
      M10_ERROR_CODES.checkoutHeadMismatch,
      `the reviewed head of work item ${workItemId} is not the current head ${headCommit}; the work moved after the review, so request another review`,
      { workItemId, headCommit, reviewedHeads: [...new Set(passed.map((entry) => entry.headCommit))] },
    )
  }

  // The ancestry check runs in the clone: the reviewed head may not exist in the
  // repository yet (the merge fetches the branch), so only the clone knows both.
  // The empty tree stands in for the parent of a repository's first commit, so
  // it is an ancestor of every commit and cannot be resolved by merge-base.
  const ancestor = await reviewedBaseAncestry(gitDeps, sameHead.baseCommit, headCommit, workItem.path)
  if (!ancestor.ok && ancestor.exitCode !== 1) {
    return failure(
      ERROR_CODES.checkoutGitFailed,
      `git merge-base --is-ancestor failed in ${workItem.path}: ${ancestor.detail}`,
      { workItemId, exitCode: ancestor.exitCode },
    )
  }
  const gate = mergeGate({
    request: sameHead,
    headCommit,
    baseIsAncestor: ancestor.ok,
    workItemStatus: workItem.status,
    workTreeClean: !inspected.dirty,
  })
  if (!gate.ok) return gate.failure

  const merged = await mergeCheckout(gitDeps, {
    repoPath: opened.repoPath,
    target: workItemIsolationTarget(workItemId),
    ...(message === null ? {} : { message }),
  })
  if (!merged.ok) {
    if (merged.code === CHECKOUT_ERROR.mergeConflict) {
      // The clone and the conflicted files stay; the work item still needs work.
      const files = Array.isArray(merged.details?.conflictFiles)
        ? (merged.details?.conflictFiles as string[])
        : []
      return failure(merged.code, merged.message, {
        ...merged.details,
        workItemId,
        topicId: workItem.topicId,
        status: workItem.status,
        conflictFiles: files.slice(0, CONFLICT_FILES_SHOWN),
        conflictFilesTotal: files.length,
      })
    }
    return failure(merged.code, merged.message, { ...merged.details, workItemId })
  }

  // The merge landed: teardown steps are best-effort and never fail the result.
  const teardown = await teardownMergedWorkItem<WorkItemView>(
    { checkoutPath: workItem.path, workItemId },
    {
      resolveWorkspace: (path) => deps.workspaceRegistry.resolveByPath(path),
      removeCheckout: async () => {
        const removed = await removeCheckout(gitDeps, {
          repoPath: opened.repoPath,
          target: workItemIsolationTarget(workItemId),
        })
        return removed.ok
          ? { ok: true, removed: removed.removed, branchDeleted: removed.branchDeleted }
          : { ok: false, message: removed.message }
      },
      deleteWorkspace: (workspaceId) => opened.slice.deleteWorkspace(workspaceId),
      updateWorkItem: async () => {
        const updated = await opened.store.mutateIndexDocument((current) => ({
          ...current,
          workItems: current.workItems.map((entry) =>
            entry.workItemId === workItemId
              ? markWorkItem(entry, { status: 'merged', headCommit }, now)
              : entry,
          ),
        }))
        const row = updated.workItems.find((entry) => entry.workItemId === workItemId) ?? null
        return { workItem: row === null ? null : workItemView(row) }
      },
    },
  )

  let activityError: string | null = null
  try {
    await opened.store.appendActivity(buildActivityEvent({
      type: 'work-item-merged',
      topicId: workItem.topicId,
      summary: `merged work item ${workItemId}`,
      details: {
        workItemId,
        topicId: workItem.topicId,
        requestId: sameHead.requestId,
        baseCommit: sameHead.baseCommit,
        headCommit,
        commit: merged.commit,
        branch: merged.branch,
      },
    }, now))
  } catch (error) {
    activityError = describeError(error)
  }

  return success({
    workItemId,
    merged: true,
    commit: merged.commit,
    branch: merged.branch,
    baseCommit: sameHead.baseCommit,
    headCommit,
    reviewRequestId: sameHead.requestId,
    cleanup: teardown.cleanup,
    cleanupErrors: teardown.cleanupErrors,
    activityError,
    workItem: teardown.workItem,
  })
}

/** Merge one legacy thread clone; the M9 gate without the allowUnreviewed override. */
async function mergeLegacyThread(input: {
  opened: ProjectRuntime
  deps: CheckoutToolDeps
  gitDeps: GitDeps
  threadId: string
  message: string | null
}): Promise<{ ok: true } & Record<string, unknown> | ToolFailure> {
  const { opened, deps, gitDeps, threadId, message } = input
  const thread = opened.index.threads.find((entry) => entry.threadId === threadId)
  if (thread === undefined) {
    return failure(ERROR_CODES.threadNotFound, `thread not found in the project index: ${threadId}`, { threadId })
  }
  const checkoutPath = thread.checkoutPath
  if (checkoutPath === null) {
    return failure(ERROR_CODES.checkoutNotFound, `thread ${threadId} has no isolated checkout`, { threadId })
  }
  if (thread.status !== 'awaiting_review' && thread.status !== 'done') {
    return failure(
      ERROR_CODES.checkoutNotReady,
      `thread ${threadId} is ${thread.status}; merging is allowed for awaiting_review or done`,
      { threadId, status: thread.status },
    )
  }
  // The override is gone: the shared legacy gate is called without options, so
  // only a passed review merges on this path too.
  const plan = checkLegacyThreadMerge({ threadId, reviewStatus: thread.reviewStatus })
  if (!plan.ok) return plan.failure

  const merged = await mergeCheckout(gitDeps, {
    repoPath: opened.repoPath,
    threadId,
    ...(message === null ? {} : { message }),
  })
  if (!merged.ok) {
    if (merged.code === CHECKOUT_ERROR.mergeConflict) {
      // The clone stays so the thread can resolve and retry. The conflict
      // result is the real answer, so a failed index write is reported inside
      // it (`statusUpdateError`) instead of escaping to the generic catch.
      const statusUpdate = await applyThreadStatus(async () => {
        const updated = await opened.store.updateThread(threadId, { status: 'blocked' })
        return { thread: updated.threads.find((entry) => entry.threadId === threadId) ?? null }
      })
      return failure(merged.code, merged.message, {
        ...merged.details,
        threadId,
        // The legacy thread id is the v2 topic session id.
        topicId: threadId,
        status: 'blocked',
        thread: statusUpdate.thread === null ? null : threadView(statusUpdate.thread),
        ...(statusUpdate.error === null ? {} : { statusUpdateError: statusUpdate.error }),
      })
    }
    return failure(merged.code, merged.message, { ...merged.details, threadId })
  }

  const teardown = await teardownMergedCheckout<ThreadRecord>(
    { checkoutPath, threadId },
    {
      resolveWorkspace: (path) => deps.workspaceRegistry.resolveByPath(path),
      removeCheckout: () => removeCheckout(gitDeps, { repoPath: opened.repoPath, threadId }),
      deleteWorkspace: (workspaceId) => opened.slice.deleteWorkspace(workspaceId),
      archiveSession: (sessionId) => opened.slice.archiveSession(sessionId),
      updateThread: async (id) => {
        const updated = await opened.store.updateThread(id, { checkoutPath: null, status: 'done' })
        return { thread: updated.threads.find((entry) => entry.threadId === id) ?? null }
      },
    },
  )
  return success({
    threadId,
    merged: true,
    commit: merged.commit,
    branch: merged.branch,
    cleanup: teardown.cleanup,
    cleanupErrors: teardown.cleanupErrors,
    thread: teardown.thread === null ? null : threadView(teardown.thread),
  })
}

/**
 * After an aborted conflicting merge, hand the conflict files back to the
 * topic that owns the work item. Best effort: the conflict is the real answer,
 * so a refused prompt is reported beside it (`topicDelivered:false`) instead of
 * replacing it, and a topic that cannot be found is not an error.
 */
async function notifyMergeConflict(
  opened: ProjectRuntime,
  result: ({ ok: true } & Record<string, unknown>) | ToolFailure,
): Promise<({ ok: true } & Record<string, unknown>) | ToolFailure> {
  if (!isFailure(result) || result.error.code !== CHECKOUT_ERROR.mergeConflict) return result
  const details = (result.error.details ?? {}) as Record<string, unknown>
  const topicId = typeof details.topicId === 'string' ? details.topicId : null
  if (topicId === null) return result
  const wake = await attemptDelivery(async () => {
    const prompted = await opened.slice.promptSession(topicId, mergeConflictMessage(details))
    if (!prompted.accepted) throw new Error('the host did not accept the merge-conflict message')
  })
  return failure(result.error.code, result.error.message, {
    ...details,
    topicDelivered: wake.delivered,
    topicDeliveryError: wake.delivered ? null : wake.error,
  })
}

/**
 * Register `cowork_checkout_merge` (master only): the M10 work-item merge with
 * the deprecated thread clone as a compatibility alias. `workItemId` wins when
 * both are passed; `allowUnreviewed`/`overrideReason` no longer exist — a merge
 * without a passed review of the same head is refused.
 */
export function registerCheckoutTools(ctx: unknown, deps: CheckoutToolDeps): Array<() => void> {
  const host = ctx as { tools: { register(definition: ToolDefinition): () => void } }
  const disposers: Array<() => void> = []
  const gitDeps = gitDepsOf(deps)

  disposers.push(host.tools.register(defineTool({
    name: 'cowork_checkout_merge',
    description:
      'Merge one isolated work item (preferred) or a legacy thread clone into main, then tear the clone down. Master only. Requires a passed review of the same head commit, a clean main checkout, and a passed merge gate; the plugin never commits directly to main.',
    parameters: {
      workItemId: { type: 'string', description: 'Work item to merge. Preferred; when both ids are given this one wins.' },
      threadId: { type: 'string', description: 'Deprecated: the legacy thread clone to merge when no workItemId is given.' },
      message: { type: 'string', description: 'Merge commit message; defaults to "cowork: merge <id>".' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: async (args, exec) => {
      const caller = callerOf(exec)
      if (isFailure(caller)) return toJson(caller)
      try {
        const opened = await openProject(caller, deps)
        if (isFailure(opened)) return toJson(opened)
        const denied = checkRole('master', caller, opened.index)
        if (denied !== null) return toJson(denied)

        const workItemId = trimmedArg(args.workItemId)
        const threadId = trimmedArg(args.threadId)
        if (workItemId === null && threadId === null) {
          return toJson(failure(
            ERROR_CODES.checkoutNotReady,
            'cowork_checkout_merge needs a workItemId (preferred) or the deprecated threadId',
            {},
          ))
        }
        const message = trimmedArg(args.message)

        // The merge preconditions are properties of the tool, not of one path,
        // and they are checked inside the merge lock so the branch and work
        // tree cannot change between the check and the merge through another
        // merge. Accepted work moves main; any other target is refused.
        const result = await withMergeLock(opened.repoPath, deps.mergeLockWaitMs ?? DEFAULT_MERGE_LOCK_WAIT_MS, async () => {
          const probe = await currentBranch(gitDeps, opened.repoPath)
          if (probe.error !== null) {
            return failure(
              ERROR_CODES.checkoutGitFailed,
              `cannot read the current branch of ${opened.repoPath}: ${probe.error}`,
              { repoPath: opened.repoPath },
            )
          }
          if (probe.branch !== MERGE_TARGET_BRANCH) return mergeTargetFailure(opened.repoPath, probe.branch)
          const repository = await repositoryState(gitDeps, opened.repoPath)
          if (repository.error !== null) {
            return failure(
              ERROR_CODES.checkoutGitFailed,
              `cannot read the work tree state of ${opened.repoPath}: ${repository.error}`,
              { repoPath: opened.repoPath },
            )
          }
          if (!repository.clean) return repositoryDirtyFailure(opened.repoPath, repository.entries)
          return workItemId !== null
            ? mergeWorkItem({ opened, deps, gitDeps, workItemId, message })
            : mergeLegacyThread({ opened, deps, gitDeps, threadId: threadId as string, message })
        })
        return toJson(await notifyMergeConflict(opened, result))
      } catch (error) {
        return toJson(mapError(error))
      }
    },
  })))

  return disposers
}
