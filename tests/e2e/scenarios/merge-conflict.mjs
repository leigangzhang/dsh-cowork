/**
 * E2E scenario `merge-conflict`: a reviewed work item conflicts with the
 * integration branch.
 *
 * The fixture is the registered `e2e-work` variant because the merge tool
 * refuses `main` and a real conflict needs a non-protected merge target. The
 * topic creates an isolated work item, the harness commits the same README line
 * on both the clone and the fixture's checked-out branch, the reviewer passes
 * the clone, the topic hands off, and the master's merge must report
 * `checkout/merge-conflict`. The clone is kept, both `main` and the integration
 * branch keep their heads, the repository is clean rather than mid-merge, and
 * the work item stays reviewing.
 *
 * The fault skips the integration-branch edit so the same merge succeeds; the
 * refusal assertion must then fail (the negative control).
 */

import {
  commitFile,
  gitRefExists,
  readGitHead,
  readGitStatus,
  readText,
} from '../support/fixture.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const mergeConflictId = 'merge-conflict'

/** Faults this scenario can inject at the fixture-repository boundary. */
export const mergeConflictFaults = ['merge-conflict-e2e']

const FILE_NAME = 'README.md'
const INTEGRATION_README = '# dsh-cowork E2E fixture (integration branch edit)'
const WORK_ITEM_README = '# dsh-cowork E2E fixture (work item edit)'
const INTENT = 'Prove the merge conflict keeps the clone and the branch'
const BRIEF = 'Review the conflicting work item and merge it.'
const REVIEW_SUMMARY = 'The work-item commit changes the fixture README as requested.'
const REVIEW_VERIFICATION = [{
  command: `grep -q "work item edit" ${FILE_NAME}`,
  exitCode: 0,
  evidence: `${FILE_NAME} carries the work-item edit in the reviewed clone`,
}]

/** Mutable state the scripted replies and the assertions share. */
function emptyState() {
  return {
    workItem: null,
    reviewedHead: null,
    integrationHead: null,
    reviewerRequestId: null,
  }
}

/** The reviewer turn: read the clone, then answer the delivered request id. */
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
  if (prompt.includes('cowork_review_request')) return reviewRequestTool(state)
  if (prompt.includes('cowork_handoff')) return handoffTool()
  return text('Topic brief acknowledged.')
}

/** The master turn: initialize, route, and merge the reviewed work item. */
function masterReply(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
  if (prompt.includes('cowork_route')) {
    return tool('cowork_route', { intent: INTENT, brief: BRIEF, forceCreate: true, title: 'Merge conflict E2E topic', scope: 'Owns the merge conflict E2E work' })
  }
  if (prompt.includes('cowork_checkout_merge')) {
    return tool('cowork_checkout_merge', { workItemId: state.workItem.workItemId })
  }
  return text('No scripted step matched this prompt.')
}

/** The scripted reply for one persona. */
function scriptedReply(state, role, prompt, toolResults) {
  if (role === 'reviewer') return reviewerReply(state, prompt, toolResults)
  if (role === 'topic') return topicReply(state, prompt, toolResults)
  return masterReply(state, prompt, toolResults)
}

/** The topic's review request for the conflicting clone. */
function reviewRequestTool(state) {
  return tool('cowork_review_request', {
    purpose: 'Confirm the work-item commit changes the fixture README as requested',
    baseCommit: state.workItem.baseCommit,
    headCommit: state.reviewedHead,
    path: state.workItem.path,
    workItemId: state.workItem.workItemId,
    changedPaths: [FILE_NAME],
    verification: REVIEW_VERIFICATION,
  })
}

/** The topic's handoff after the reviewer passes the clone. */
function handoffTool() {
  return tool('cowork_handoff', {
    status: 'done',
    summary: 'The reviewed work item is ready to merge.',
    verification: REVIEW_VERIFICATION,
    changedPaths: [FILE_NAME],
  })
}

/** Create the master session, initialize the project, and route the topic. */
async function bootProject(ctx) {
  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({ intent: INTENT, brief: BRIEF, forceCreate: true, title: 'Merge conflict E2E topic', scope: 'Owns the merge conflict E2E work' })}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created the conflict topic', typeof topicId === 'string' && topicId !== '', String(topicId))
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic'))
  await ctx.client.waitIdle(topicId, {})
  return { masterId, topicId }
}

/**
 * Create the work item and put the conflicting edits on both sides. The fault
 * skips the integration edit, so the same merge would succeed.
 *
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {object} state Shared work-item facts.
 * @param {string} topicId Topic id.
 * @returns {Promise<void>}
 */
async function prepareConflict(ctx, state, topicId) {
  const created = await ctx.promptForTool(topicId, 'Call cowork_work_item_create exactly once with no arguments.', 'cowork_work_item_create')
  state.workItem = {
    workItemId: created.payload?.workItemId,
    path: created.payload?.path,
    baseCommit: created.payload?.baseCommit,
  }
  ctx.check('work_item_create returned a clone path', typeof state.workItem.path === 'string' && state.workItem.path !== '', String(state.workItem.path))
  ctx.check('the clone starts at the fixture HEAD', state.workItem.baseCommit === ctx.fixture.head, `${String(state.workItem.baseCommit)} vs ${ctx.fixture.head}`)

  state.reviewedHead = await commitFile(state.workItem.path, FILE_NAME, WORK_ITEM_README, 'test: edit the work item side')
  ctx.check('the clone moved past its base', state.reviewedHead !== state.workItem.baseCommit, `${state.workItem.baseCommit} -> ${state.reviewedHead}`)
  if (!ctx.fault('merge-conflict-e2e')) {
    state.integrationHead = await commitFile(ctx.fixture.path, FILE_NAME, INTEGRATION_README, 'test: edit the integration branch side')
    ctx.check(
      'the integration branch moved past the clone base',
      state.integrationHead !== state.workItem.baseCommit,
      `${state.workItem.baseCommit} -> ${state.integrationHead}`,
    )
  }
  await ctx.client.waitIdle(topicId, {})
}

/** Request the review and wait for the refreshed reviewer turn. */
async function reviewWorkItem(ctx, state, topicId, masterId) {
  const requested = await ctx.promptForTool(
    topicId,
    `Call cowork_review_request exactly once with these arguments (JSON): ${JSON.stringify(reviewRequestTool(state).tool.input)}`,
    'cowork_review_request',
  )
  const reviewRequestId = requested.payload?.requestId
  const reviewerId = requested.payload?.reviewerSessionId
  ctx.check('review_request returned a pending request', requested.payload?.status === 'pending', String(requested.payload?.status))
  ctx.check(
    'review_request created a reviewer session',
    typeof reviewerId === 'string' && reviewerId !== topicId && reviewerId !== masterId,
    String(reviewerId),
  )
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
}

/** Hand the reviewed work off so the merge is the remaining step. */
async function handoffTopic(ctx, topicId) {
  await ctx.promptForTool(
    topicId,
    `Call cowork_handoff exactly once with these arguments (JSON): ${JSON.stringify(handoffTool().tool.input)}`,
    'cowork_handoff',
  )
}

/**
 * Ask the master to merge and fail the run when the merge is not refused.
 *
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {object} state Shared work-item facts.
 * @returns {Promise<object>} The merge tool payload.
 */
async function mergeAndRefuse(ctx, masterId, state) {
  const merged = await ctx.promptForTool(
    masterId,
    `Call cowork_checkout_merge exactly once with these arguments (JSON): ${JSON.stringify({ workItemId: state.workItem.workItemId })}`,
    'cowork_checkout_merge',
    { acceptError: true, expectOk: false },
  )
  ctx.check(
    'the conflicting merge is refused',
    merged.payload?.ok === false,
    JSON.stringify(merged.payload?.error ?? merged.payload?.ok).slice(0, 400),
  )
  return merged.payload
}

/** Assert the conflict envelope: code, files, and the untouched work item. */
function assertConflictEnvelope(ctx, payload) {
  const conflict = payload.error
  ctx.check('merge reported checkout/merge-conflict', conflict?.code === 'checkout/merge-conflict', String(conflict?.code))
  const conflictFiles = conflict?.details?.conflictFiles
  ctx.check(
    'the conflict names the changed file',
    Array.isArray(conflictFiles) && conflictFiles.includes(FILE_NAME),
    JSON.stringify(conflictFiles),
  )
  ctx.check('the conflict reports the unconsumed file total', conflict?.details?.conflictFilesTotal === 1, String(conflict?.details?.conflictFilesTotal))
  ctx.check('the conflict keeps the work item reviewing', conflict?.details?.status === 'reviewing', String(conflict?.details?.status))
}

/** Assert the clone, both branch refs, and the repository are untouched. */
async function assertRepositoryAfterConflict(ctx, state) {
  const cloneEdit = await readText(`${state.workItem.path}/${FILE_NAME}`)
  ctx.check(
    'the conflicted clone keeps the work-item edit',
    cloneEdit?.trim() === WORK_ITEM_README,
    cloneEdit === undefined ? 'clone removed' : `clone README=${JSON.stringify(cloneEdit.trim())}`,
  )
  const integrationHead = readGitHead(ctx.fixture.path)
  ctx.check(
    'the integration branch did not move',
    integrationHead === state.integrationHead,
    integrationHead === state.integrationHead ? 'branch unchanged' : `${state.integrationHead} -> ${integrationHead}`,
  )
  const mainHead = readGitHead(ctx.fixture.path, 'refs/heads/main')
  ctx.check(
    'main did not move',
    mainHead === ctx.fixture.mainRef,
    mainHead === ctx.fixture.mainRef ? 'main unchanged' : `${ctx.fixture.mainRef} -> ${mainHead}`,
  )
  const status = readGitStatus(ctx.fixture.path)
  ctx.check('the project repository is clean after the aborted merge', status === '', status === '' ? 'clean' : status)
  ctx.check('no merge is left in progress', gitRefExists(ctx.fixture.path, 'MERGE_HEAD') === false, 'no MERGE_HEAD')
}

/** Assert the index and activity kept the conflict state. */
async function assertIndexAfterConflict(ctx, state) {
  const item = (await ctx.index())?.workItems.find((entry) => entry.workItemId === state.workItem.workItemId)
  ctx.check('the work item is still reviewing in the index', item?.status === 'reviewing', String(item?.status))
  const mergedEvents = (await ctx.activity())
    .filter((event) => event.type === 'work-item-merged' && event.details?.workItemId === state.workItem.workItemId)
  ctx.check('the conflict wrote no work-item-merged activity', mergedEvents.length === 0, String(mergedEvents.length))
}

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runMergeConflict(ctx) {
  const state = emptyState()
  ctx.model.setHandler(({ role, prompt, toolResults }) => scriptedReply(state, role, prompt, toolResults))

  const { masterId, topicId } = await bootProject(ctx)
  await prepareConflict(ctx, state, topicId)
  await reviewWorkItem(ctx, state, topicId, masterId)
  await handoffTopic(ctx, topicId)
  const payload = await mergeAndRefuse(ctx, masterId, state)
  assertConflictEnvelope(ctx, payload)
  await assertRepositoryAfterConflict(ctx, state)
  await assertIndexAfterConflict(ctx, state)
}
