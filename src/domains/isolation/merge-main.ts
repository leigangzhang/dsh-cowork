/**
 * Merge one topic branch into `main` at an expected head (PLAN-V0.7 L7,
 * probe P6). This is the plan layer's merge domain. A topic's commits live in
 * its own clone, so when the caller names that clone (`sourcePath`) the branch
 * is fetched from it first; without a source the branch must already exist in
 * the repository. Either way the branch head must equal `expectedHead`, and
 * the merge refuses whenever the target is not the exact state the merge
 * permit was evaluated against.
 *
 * Every gate runs before any git write and returns `refused` with a human
 * reason; a conflict aborts the merge and returns the conflicted paths with
 * the repository unchanged; every other git failure throws
 * {@link MergeMainError}. The caller holds the repository merge lease.
 */
import { join } from 'node:path'
import type { GitRunner, IsolationTarget } from './checkout.js'

/** Directory (relative to the repository root) that holds topic clones. */
const TOPIC_ROOT_RELATIVE = '.dsh-cowork/topics'
/** Branch prefix for a topic's private commits. */
const TOPIC_BRANCH_PREFIX = 'cowork/topic-'

/** Branch a merge lands on; the repository must have it checked out. */
const MERGE_TARGET_BRANCH = 'main'
/** Repository files the plugin owns; they never make the work tree dirty. */
const PROJECT_STATE_PATHS = '.dsh-cowork/'
/** Branch names this module is willing to merge. */
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
/** A full commit id as `git rev-parse` prints it. */
const COMMIT_PATTERN = /^[0-9a-f]{40}$/

/** Map a topic id to its clone directory and branch. */
export function topicIsolationTarget(topicId: string): IsolationTarget {
  return { id: topicId, rootRelative: TOPIC_ROOT_RELATIVE, branchPrefix: TOPIC_BRANCH_PREFIX }
}

/** The clone path and branch of one topic. */
export function topicBranch(repoPath: string, topicId: string): { readonly path: string; readonly branch: string } {
  return {
    path: join(repoPath, TOPIC_ROOT_RELATIVE, topicId),
    branch: `${TOPIC_BRANCH_PREFIX}${topicId}`,
  }
}

/** Stable failure codes the adapter can branch on. */
export const MERGE_MAIN_ERROR = {
  gitFailed: 'merge-main/git-failed',
  abortFailed: 'merge-main/abort-failed',
  invalidInput: 'merge-main/invalid-input',
} as const

/** A failure that is not a refusal or a conflict; callers let it propagate. */
class MergeMainError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'MergeMainError'
    this.code = code
    this.details = details
  }
}

/** Input of one merge into `main`. */
export interface MergeMainInput {
  readonly repoPath: string
  readonly branch: string
  readonly expectedHead: string
  readonly runGit: GitRunner
  /** Topic clone the branch is fetched from; omitted, the branch must already exist in `repoPath`. */
  readonly sourcePath?: string
  /** Merge commit message; defaults to `cowork: merge <branch>`. */
  readonly message?: string
}

/** What one merge did. */
export type MergeMainOutcome =
  | { readonly status: 'merged'; readonly commit: string }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'conflict'; readonly conflicts: readonly string[] }

/** Trim stderr to one bounded message line. */
function describe(result: { readonly code: number; readonly stderr: string }): string {
  const text = result.stderr.trim()
  return text === '' ? `exit ${result.code}` : text.slice(0, 500)
}

/** Run one git command; the caller checks exits itself when needed. */
async function git(
  input: MergeMainInput,
  args: readonly string[],
  cwd: string = input.repoPath,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return input.runGit(args, cwd)
}

/** Whether the repository has a merge in progress. */
async function hasMergeHead(input: MergeMainInput): Promise<boolean> {
  const result = await git(input, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'])
  return result.code === 0
}

/** The conflicted paths of the merge in progress, empty when git reports none. */
async function conflictedFiles(input: MergeMainInput): Promise<string[]> {
  const unmerged = await git(input, ['diff', '--name-only', '--diff-filter=U'])
  if (unmerged.code !== 0) return []
  return unmerged.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

/** Abort the merge in progress, throwing when the repository cannot be restored. */
async function abortMerge(input: MergeMainInput, stage: string): Promise<void> {
  const aborted = await git(input, ['merge', '--abort'])
  if (aborted.code !== 0) {
    throw new MergeMainError(
      MERGE_MAIN_ERROR.abortFailed,
      `git merge --abort failed after ${stage}: ${describe(aborted)}`,
      { stage },
    )
  }
}

/** Why the repository cannot take the merge right now, or null when it is ready. */
async function checkoutRefusal(input: MergeMainInput): Promise<string | null> {
  const current = await git(input, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (current.code !== 0) {
    throw new MergeMainError(MERGE_MAIN_ERROR.gitFailed, `cannot read the current branch: ${describe(current)}`, { stage: 'branch' })
  }
  const currentBranch = current.stdout.trim()
  if (currentBranch !== MERGE_TARGET_BRANCH) {
    return `the repository is checked out on ${currentBranch === 'HEAD' ? 'a detached HEAD' : currentBranch}, not on ${MERGE_TARGET_BRANCH}`
  }
  if (await hasMergeHead(input)) {
    return 'a merge is already in progress (MERGE_HEAD exists); finish or abort it before merging'
  }
  const status = await git(input, ['status', '--porcelain', '--', '.', `:(exclude)${PROJECT_STATE_PATHS}`])
  if (status.code !== 0) {
    throw new MergeMainError(MERGE_MAIN_ERROR.gitFailed, `cannot read the work tree state: ${describe(status)}`, { stage: 'status' })
  }
  if (status.stdout.trim() !== '') {
    return 'the work tree has uncommitted changes; commit or discard them before merging'
  }
  return null
}

/** Why the topic clone cannot supply the reviewed head, or null after it is fetched. */
async function sourceRefusal(input: MergeMainInput, branch: string, expectedHead: string): Promise<string | null> {
  const source = input.sourcePath
  if (source === undefined || source === '') return null
  const sourceRef = await git(input, ['rev-parse', '--verify', `refs/heads/${branch}`], source)
  if (sourceRef.code !== 0) {
    return `the topic branch ${branch} does not exist in the topic clone ${source}`
  }
  const sourceHead = sourceRef.stdout.trim()
  if (sourceHead !== expectedHead) {
    return `the topic branch ${branch} moved: expected ${expectedHead}, found ${sourceHead}`
  }
  // Import the reviewed commits before the main repository's own ref is
  // checked; the fetch is a plain ref update, so it never touches `main`.
  const fetched = await git(input, ['fetch', source, `+refs/heads/${branch}:refs/heads/${branch}`])
  if (fetched.code !== 0) {
    throw new MergeMainError(
      MERGE_MAIN_ERROR.gitFailed,
      `cannot fetch ${branch} from ${source}: ${describe(fetched)}`,
      { stage: 'fetch', exitCode: fetched.code },
    )
  }
  return null
}

/** Why the repository branch does not point at the reviewed head, or null. */
async function branchHeadRefusal(input: MergeMainInput, branch: string, expectedHead: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`
  const branchHead = await git(input, ['rev-parse', '--verify', ref])
  if (branchHead.code !== 0) {
    return `the topic branch ${branch} does not exist in the repository`
  }
  const head = branchHead.stdout.trim()
  if (head !== expectedHead) {
    return `the topic branch ${branch} moved: expected ${expectedHead}, found ${head}`
  }
  return null
}

/** Run the merge and classify its success, conflict or non-conflict failure. */
async function mergeAndClassify(input: MergeMainInput, branch: string): Promise<MergeMainOutcome> {
  const text = input.message !== undefined && input.message.trim() !== ''
    ? input.message
    : `cowork: merge ${branch}`
  const merged = await git(input, ['merge', '--no-ff', branch, '-m', text])
  if (merged.code === 0) {
    const commit = await git(input, ['rev-parse', 'HEAD'])
    if (commit.code !== 0) {
      throw new MergeMainError(MERGE_MAIN_ERROR.gitFailed, `the merge landed but HEAD could not be read: ${describe(commit)}`, { stage: 'commit' })
    }
    return { status: 'merged', commit: commit.stdout.trim() }
  }

  const conflicts = await conflictedFiles(input)
  if (conflicts.length > 0) {
    await abortMerge(input, 'conflict')
    return { status: 'conflict', conflicts }
  }
  if (await hasMergeHead(input)) await abortMerge(input, 'merge')
  throw new MergeMainError(MERGE_MAIN_ERROR.gitFailed, `git merge --no-ff ${branch} failed: ${describe(merged)}`, { stage: 'merge', exitCode: merged.code })
}

/**
 * Merge `branch` into the checked-out `main` only when its head is still
 * `expectedHead`.
 *
 * Refusals: the repository is not on `main`, a merge is already in progress,
 * the work tree is dirty (ignoring `.dsh-cowork/`), the branch is missing, or
 * it no longer points at `expectedHead` (checked in the topic clone first when
 * `sourcePath` is given). A conflict is aborted and reported as paths, leaving
 * `main` and the branch untouched. Every other git failure throws
 * {@link MergeMainError}.
 */
export async function mergeTopicToMain(input: MergeMainInput): Promise<MergeMainOutcome> {
  const { branch, expectedHead } = input
  if (!BRANCH_PATTERN.test(branch) || !COMMIT_PATTERN.test(expectedHead)) {
    throw new MergeMainError(MERGE_MAIN_ERROR.invalidInput, 'merge needs a safe branch name and a full commit id', { branch, expectedHead })
  }
  const checkout = await checkoutRefusal(input)
  if (checkout !== null) return { status: 'refused', reason: checkout }
  const source = await sourceRefusal(input, branch, expectedHead)
  if (source !== null) return { status: 'refused', reason: source }
  const branchHead = await branchHeadRefusal(input, branch, expectedHead)
  if (branchHead !== null) return { status: 'refused', reason: branchHead }
  return mergeAndClassify(input, branch)
}
