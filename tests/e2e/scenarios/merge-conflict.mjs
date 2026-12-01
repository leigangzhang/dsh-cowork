/**
 * E2E scenario `merge-conflict`: a reviewed work item whose branch conflicts
 * with the integration branch.
 *
 * The harness commits the same line on both sides: once in the work-item clone
 * before the review, once on the fixture's integration branch. The reviewer
 * passes the clone, the topic hands off, and the master's merge must report
 * `checkout/merge-conflict`, keep the clone, leave the integration branch and
 * `main` unchanged, and leave the repository clean rather than mid-merge. The
 * post-conflict topic and work-item states are asserted as they are today.
 */

import {
  E2E_ENVIRONMENTS,
  commitFile,
  gitRefExists,
  readGitHead,
  readGitStatus,
  readText,
} from '../support/fixture.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const mergeConflictId = 'merge-conflict'

const FILE_NAME = 'README.md'
const INTEGRATION_README = '# dsh-cowork E2E fixture (integration branch edit)'
const WORK_ITEM_README = '# dsh-cowork E2E fixture (work item edit)'
const REVIEW_SUMMARY = 'The work-item commit changes the fixture README as requested.'
const REVIEW_PURPOSE = 'Confirm the work-item commit changes the fixture README'
const REVIEW_VERIFICATION = [{
  command: `grep -q "${WORK_ITEM_README}" ${FILE_NAME}`,
  exitCode: 0,
  evidence: `${FILE_NAME} carries the work-item edit in the reviewed clone`,
}]
const ROUTE_ARGS = {
  intent: 'Prove the merge conflict keeps the clone and the branch',
  brief: 'Review the conflicting work item and merge it.',
  forceCreate: true,
}

/** Mutable state the scripted replies and the assertions share. */
function emptyState() {
  return { workItem: null, reviewedHead: null, reviewerRequestId: null }
}

/** The reviewer turn: read the clone, then answer the named request. */
function reviewerReply(state, prompt, toolResults) {
  if (state.reviewerRequestId === null) {
    const match = /requestId ([A-Za-z0-9._-]+)/.exec(prompt)
    if (match !== null) state.reviewerRequestId = match[1]
  }
  if (toolResults.some((row) => row.toolName === 'cowork_review_verdict')) return text('Review complete.')
  if (toolResults.some((row) => row.toolName === 'grep')) {
    if (state.reviewerRequestId === null) return text('No review request id was delivered.')
    return tool('cowork_review_verdict', {
      requestId: state.reviewerRequestId,
      verdict: 'pass',
      summary: REVIEW_SUMMARY,
      findings: [],
      verification: REVIEW_VERIFICATION,
    })
  }
  if (state.workItem !== null) return tool('grep', { pattern: 'work item edit', path: state.workItem.path })
  return text('Reviewer waiting for the brief.')
}

/** The topic turn: create the work item, request the review, then hand off. */
function topicReply(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_work_item_create')) return tool('cowork_work_item_create', {})
  if (prompt.includes('cowork_review_request')) {
    return tool('cowork_review_request', {
      purpose: REVIEW_PURPOSE,
      baseCommit: state.workItem.baseCommit,
      headCommit: state.reviewedHead,
      path: state.workItem.path,
      workItemId: state.workItem.workItemId,
      changedPaths: [FILE_NAME],
      verification: REVIEW_VERIFICATION,
    })
  }
  if (prompt.includes('cowork_handoff')) {
    return tool('cowork_handoff', {
      status: 'done',
      summary: 'The reviewed work item is ready to merge.',
      verification: REVIEW_VERIFICATION,
      changedPaths: [FILE_NAME],
    })
  }
  return text('Topic brief acknowledged.')
}

/** The master turn: initialize, route, merge, and read status. */
function masterReply(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
  if (prompt.includes('cowork_route')) return tool('cowork_route', ROUTE_ARGS)
  if (prompt.includes('cowork_checkout_merge')) {
    return tool('cowork_checkout_merge', { workItemId: state.workItem.workItemId })
  }
  if (prompt.includes('cowork_project_status')) return tool('cowork_project_status', {})
  return text('No scripted step matched this prompt.')
}

/** The merge tool result's conflict details, or an empty object. */
function conflictOf(payload) {
  return payload?.error ?? {}
}

/** Assert the fixture environment before the project is initialized. */
function assertFixtureEnvironment(ctx) {
  ctx.check(
    'the fixture declares the work-branch environment',
    ctx.fixture.environment === E2E_ENVIRONMENTS.work,
    String(ctx.fixture.environment),
  )
}

/** Create the master session, initialize the project, and route one topic. */
async function bootProject(ctx) {
  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify(ROUTE_ARGS)}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created the conflict topic', typeof topicId === 'string' && topicId !== '', String(topicId))
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic'))
  await ctx.client.waitIdle(topicId, {})
  return { masterId, topicId }
}

/** Create the work item, then put the conflicting edits on both sides. */
async function prepareConflict(ctx, state, topicId) {
  const created = await ctx.promptForTool(topicId, 'Call cowork_work_item_create exactly once with no arguments.', 'cowork_work_item_create')
  state.workItem = {
    workItemId: created.payload?.workItemId,
    path: created.payload?.path,
    baseCommit: created.payload?.baseCommit,
  }
  ctx.check('work_item_create returned a clone path', typeof state.workItem.path === 'string' && state.workItem.path !== '', String(state.workItem.path))
  ctx.check('the clone starts at the fixture HEAD', state.workItem.baseCommit === ctx.fixture.head, `${String(state.workItem.baseCommit)} vs ${ctx.fixture.head}`)

  const integrationHead = await commitFile(ctx.fixture.path, FILE_NAME, INTEGRATION_README, 'test: edit the integration branch side')
  state.reviewedHead = await commitFile(state.workItem.path, FILE_NAME, WORK_ITEM_README, 'test: edit the work item side')
  ctx.check('the integration branch moved past the clone base', integrationHead !== state.workItem.baseCommit, `${state.workItem.baseCommit} -> ${integrationHead}`)
  ctx.check('the clone moved past its base', state.reviewedHead !== state.workItem.baseCommit, `${state.workItem.baseCommit} -> ${state.reviewedHead}`)
}

/** Request the review, wait for the reviewer turn, and settle the verdict. */
async function reviewWorkItem(ctx, state, topicId, masterId) {
  const requested = await ctx.promptForTool(
    topicId,
    `Call cowork_review_request exactly once with these arguments (JSON): ${JSON.stringify({
      purpose: REVIEW_PURPOSE,
      baseCommit: state.workItem.baseCommit,
      headCommit: state.reviewedHead,
      path: state.workItem.path,
      workItemId: state.workItem.workItemId,
      changedPaths: [FILE_NAME],
      verification: REVIEW_VERIFICATION,
    })}`,
    'cowork_review_request',
  )
  const reviewRequestId = requested.payload?.requestId
  const reviewerId = requested.payload?.reviewerSessionId
  ctx.check('review_request returned a pending request', requested.payload?.status === 'pending', String(requested.payload?.status))
  ctx.check('review_request created a reviewer session', typeof reviewerId === 'string' && reviewerId !== topicId && reviewerId !== masterId, String(reviewerId))
  const reviewerState = await ctx.waitUntil('the reviewer preset', () => ctx.client.sessionState(reviewerId))
  ctx.check('the reviewer mounted cowork-reviewer', reviewerState.projections?.values?.agentPreset === 'cowork-reviewer', String(reviewerState.projections?.values?.agentPreset))

  await ctx.waitUntil('the reviewer read-only grep', () =>
    ctx.model.calls.find((call) => call.role === 'reviewer' && call.toolResults.some((row) => row.toolName === 'grep' && row.isError === false)))
  const passed = await ctx.waitUntil('the pass verdict in the request and index', async () => {
    const [reviews, index] = await Promise.all([ctx.reviews(), ctx.index()])
    const review = reviews.find((entry) => entry.value.requestId === reviewRequestId)
    const topic = index?.topics.find((entry) => entry.topicId === topicId)
    const item = index?.workItems.find((entry) => entry.workItemId === state.workItem.workItemId)
    return review?.value.status === 'pass' && topic?.reviewStatus === 'pass' && item?.status === 'reviewing'
      ? { review, topic, item }
      : undefined
  })
  ctx.check('the pass verdict records the review summary', passed.review.value.summary === REVIEW_SUMMARY, String(passed.review.value.summary))
  ctx.check('the work item is reviewing after the pass', passed.item.status === 'reviewing', String(passed.item.status))
  await ctx.waitUntil('the merge-needed delivery to the master', async () => {
    const rows = await ctx.inbox()
    return Array.isArray(rows)
      ? rows.find((entry) => entry.topicId === topicId && entry.kind === 'merge-needed' && entry.deliveredAt !== null)
      : undefined
  })
  await ctx.waitUntil('the merge-needed model turn', () =>
    ctx.model.calls.find((call) => call.sessionId === masterId && call.prompt.includes('[merge-needed]')))
}

/** Confirm the topic handoff so the merge is the only remaining step. */
async function handoffTopic(ctx, topicId) {
  await ctx.promptForTool(
    topicId,
    `Call cowork_handoff exactly once with these arguments (JSON): ${JSON.stringify({
      status: 'done',
      summary: 'The reviewed work item is ready to merge.',
      verification: REVIEW_VERIFICATION,
      changedPaths: [FILE_NAME],
    })}`,
    'cowork_handoff',
  )
  const handoff = (await ctx.index())?.topics.find((entry) => entry.topicId === topicId)
  ctx.check('the handoff confirms the delivery', handoff?.lastDeliveryConfirmedAt !== null, String(handoff?.lastDeliveryConfirmedAt))
}

/** Ask the master to merge and return the error envelope it reported. */
async function mergeAndReadError(ctx, masterId, state) {
  const integrationBeforeMerge = readGitHead(ctx.fixture.path, 'refs/heads/e2e-work')
  ctx.check('the integration branch is clean before the merge', readGitStatus(ctx.fixture.path) === '', readGitStatus(ctx.fixture.path))
  const merged = await ctx.promptForTool(
    masterId,
    `Call cowork_checkout_merge exactly once with these arguments (JSON): ${JSON.stringify({ workItemId: state.workItem.workItemId })}`,
    'cowork_checkout_merge',
    { acceptError: true, expectOk: false },
  )
  return { integrationBeforeMerge, merged }
}

/** Assert the conflict envelope. */
function assertConflictEnvelope(ctx, merged) {
  const conflict = conflictOf(merged.payload)
  ctx.check('merge reported checkout/merge-conflict', conflict.code === 'checkout/merge-conflict', JSON.stringify(merged.payload).slice(0, 400))
  const conflictFiles = conflict.details?.conflictFiles
  ctx.check('the conflict names the changed file', Array.isArray(conflictFiles) && conflictFiles.includes(FILE_NAME), JSON.stringify(conflictFiles))
  ctx.check('the conflict names the unconsumed file total', conflict.details?.conflictFilesTotal === 1, String(conflict.details?.conflictFilesTotal))
  ctx.check('the work item stays reviewing after the conflict', conflict.details?.status === 'reviewing', String(conflict.details?.status))
}

/** Assert the repository after the aborted merge. */
async function assertRepositoryAfterConflict(ctx, state, integrationBeforeMerge) {
  ctx.check('the conflicted clone is kept', (await readText(`${state.workItem.path}/${FILE_NAME}`))?.trim() === WORK_ITEM_README, 'clone changed or removed')
  ctx.check('the integration branch did not move', readGitHead(ctx.fixture.path, 'refs/heads/e2e-work') === integrationBeforeMerge, 'branch moved')
  ctx.check('main did not move', readGitHead(ctx.fixture.path, 'refs/heads/main') === ctx.fixture.mainRef, 'main moved')
  ctx.check('the project repository is clean after the aborted merge', readGitStatus(ctx.fixture.path) === '', readGitStatus(ctx.fixture.path))
  ctx.check('no merge is left in progress', gitRefExists(ctx.fixture.path, 'MERGE_HEAD') === false, 'MERGE_HEAD exists')
}

/** Assert the work item still awaits the resolution after the conflict. */
function assertWorkItemAfterConflict(ctx, index, state) {
  const item = index?.workItems.find((entry) => entry.workItemId === state.workItem.workItemId)
  ctx.check('the work item is still reviewing in the index', item?.status === 'reviewing', String(item?.status))
}

/** Assert the topic kept the passed review and stayed live after the conflict. */
function assertTopicAfterConflict(ctx, index, topicId) {
  const topic = index?.topics.find((entry) => entry.topicId === topicId)
  ctx.check('the topic keeps the passed review', topic?.reviewStatus === 'pass', String(topic?.reviewStatus))
  ctx.check('the topic is not awaiting another review', topic?.awaitingReview === false, String(topic?.awaitingReview))
  const live = topic?.status === 'active' || topic?.status === 'idle'
  ctx.check('the topic is still live after the conflict', live, String(topic?.status))
}

/** Assert the failed merge recorded no success activity. */
async function assertNoMergedActivity(ctx, state) {
  const events = await ctx.activity()
  const merged = events.filter((event) => event.type === 'work-item-merged' && event.details?.workItemId === state.workItem.workItemId)
  ctx.check('the conflict wrote no work-item-merged activity', merged.length === 0, String(merged.length))
}

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runMergeConflict(ctx) {
  assertFixtureEnvironment(ctx)
  const state = emptyState()
  ctx.model.setHandler(({ role, prompt, toolResults }) => {
    if (role === 'reviewer') return reviewerReply(state, prompt, toolResults)
    if (role === 'topic') return topicReply(state, prompt, toolResults)
    return masterReply(state, prompt, toolResults)
  })

  const { masterId, topicId } = await bootProject(ctx)
  await prepareConflict(ctx, state, topicId)
  await reviewWorkItem(ctx, state, topicId, masterId)
  await handoffTopic(ctx, topicId)
  const { integrationBeforeMerge, merged } = await mergeAndReadError(ctx, masterId, state)
  assertConflictEnvelope(ctx, merged)
  await assertRepositoryAfterConflict(ctx, state, integrationBeforeMerge)
  const index = await ctx.index()
  assertWorkItemAfterConflict(ctx, index, state)
  assertTopicAfterConflict(ctx, index, topicId)
  await assertNoMergedActivity(ctx, state)
}
