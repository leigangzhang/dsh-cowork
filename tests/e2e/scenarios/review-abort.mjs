/**
 * E2E scenario `review-abort`: a cancelled reviewer leaves the request pending.
 *
 * A topic creates an isolated work item and requests a review. The scripted
 * model holds the reviewer's turn open, the scenario cancels it through the real
 * host session API, and the topic then hands off. The request file stays
 * `pending`, the index reports `reviewStatus: pending` with
 * `awaitingReview: false`, and the reviewer session is still listed: the
 * lifecycle has no termination path (H2, KI-75). This is a reproduction of
 * current behaviour, not passing evidence.
 */

import { commitFile } from '../../../scripts/lib/fixture.mjs'
import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

export const reviewAbortId = 'review-abort'

/** Faults this scenario can inject at its boundaries. */
export const reviewAbortFaults = []

const FILE_NAME = 'e2e-review-abort.txt'
const FILE_CONTENT = 'reviewed by the keyless E2E lane before the abort'
const INTENT = 'Prove the cancelled reviewer leaves the request pending'
const BRIEF = 'Request an independent review, then hand off.'

/**
 * The reviewer verdict arguments this scenario never reaches: the turn is
 * cancelled before a verdict can be written.
 */
function reviewRequestToolCall(state) {
  return tool('cowork_review_request', {
    purpose: 'Confirm the abort reproduction keeps the request pending',
    baseCommit: state.workItem.baseCommit,
    headCommit: state.reviewedHead,
    path: state.workItem.path,
    workItemId: state.workItem.workItemId,
    changedPaths: [FILE_NAME],
    verification: [{
      command: `test -f ${FILE_NAME}`,
      exitCode: 0,
      evidence: `${FILE_NAME} exists in the reviewed clone`,
    }],
  })
}

/**
 * The topic's handoff after the abort. It is a normal topic action; the review
 * request it leaves behind is what makes the state a defect.
 */
function handoffTool() {
  return tool('cowork_handoff', {
    status: 'done',
    summary: 'The reviewed work item is ready to merge.',
    verification: [{
      command: `test -f ${FILE_NAME}`,
      exitCode: 0,
      evidence: `${FILE_NAME} exists in the reviewed clone`,
    }],
    changedPaths: [FILE_NAME],
  })
}

/**
 * The topic's scripted turn: create the work item, request the review, then
 * hand off after the abort.
 *
 * @param {object} state Shared work-item facts.
 * @param {string} prompt Latest user text.
 * @param {object[]} toolResults Tool results the agent loop returned.
 * @returns {object} Scripted reply.
 */
function topicTurn(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_work_item_create')) return tool('cowork_work_item_create', {})
  if (prompt.includes('cowork_review_request')) return reviewRequestToolCall(state)
  if (prompt.includes('cowork_handoff')) return handoffTool()
  return text('Topic brief acknowledged.')
}

/**
 * The master's scripted turn: initialize the project, then route the topic.
 *
 * @param {string} prompt Latest user text.
 * @param {object[]} toolResults Tool results the agent loop returned.
 * @returns {object} Scripted reply.
 */
function masterTurn(prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
  if (prompt.includes('cowork_route')) {
    return tool('cowork_route', { intent: INTENT, brief: BRIEF, forceCreate: true, title: 'Review abort E2E topic', scope: 'Owns the review abort E2E work' })
  }
  return text('No scripted step matched this prompt.')
}

/**
 * The scripted turn for each persona.
 *
 * @param {object} state Shared work-item facts.
 * @param {string} role Persona derived from the system prompt.
 * @param {string} prompt Latest user text.
 * @param {object[]} toolResults Tool results the agent loop returned.
 * @returns {object} Scripted reply.
 */
function scriptedTurn(state, role, prompt, toolResults) {
  if (role === 'reviewer') return text('The reviewer turn is held open by the harness.')
  return role === 'topic' ? topicTurn(state, prompt, toolResults) : masterTurn(prompt, toolResults)
}

/**
 * Wait for the reviewer's model request to be recorded but unanswered.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @returns {Promise<object>} The held call.
 */
function waitForHeldReviewerTurn(ctx) {
  return ctx.waitUntil('the held reviewer model request', () =>
    ctx.model.calls.find((call) => call.role === 'reviewer' && call.reply === null && call.toolResults.length === 0))
}

/**
 * Cancel the reviewer turn through the host remote API and let the harness
 * answer the held request so the host can finish the aborted turn.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} reviewerId Reviewer session id.
 * @param {() => void} release Hold-release function.
 * @returns {Promise<void>}
 */
async function cancelReviewer(ctx, reviewerId, release) {
  const cancelled = await ctx.client.rpc('session/cancel', { sessionId: reviewerId })
  ctx.check('the host accepted the reviewer cancellation', cancelled?.accepted === true, JSON.stringify(cancelled))
  release()
  await ctx.client.waitIdle(reviewerId, {})
}

/**
 * Read the review request the topic wrote and assert it is still pending.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} requestId Review request id.
 * @returns {Promise<object>} The stored request.
 */
async function assertRequestPending(ctx, requestId) {
  const reviews = await ctx.reviews()
  const stored = reviews.find((entry) => entry.value.requestId === requestId)?.value
  ctx.check('the review request is still pending', stored?.status === 'pending', `status=${String(stored?.status)}`)
  return stored
}

/**
 * Assert the contradictory topic state the abort leaves behind (H2).
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} topicId Topic id.
 * @returns {Promise<void>}
 */
async function assertTopicState(ctx, topicId) {
  const index = await ctx.index()
  const topic = index?.topics.find((entry) => entry.topicId === topicId)
  ctx.check(
    'the topic reviewStatus is still pending after the abort',
    topic?.reviewStatus === 'pending',
    `reviewStatus=${String(topic?.reviewStatus)}`,
  )
  ctx.check(
    'the topic awaitingReview is false while the review is still pending',
    topic?.awaitingReview === false,
    `awaitingReview false expected; reviewStatus=${String(topic?.reviewStatus)} awaitingReview=${String(topic?.awaitingReview)}`,
  )
}

/**
 * Assert the cancelled reviewer session is still listed, so it was not archived.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} reviewerId Reviewer session id.
 * @returns {Promise<void>}
 */
async function assertReviewerListed(ctx, reviewerId) {
  const sessions = await ctx.client.listSessions()
  const reviewer = sessions.find((session) => session.sessionId === reviewerId)
  ctx.check(
    'the cancelled reviewer session was not archived',
    reviewer !== undefined && reviewer.running === false,
    reviewer === undefined ? 'reviewer is not listed' : `running=${String(reviewer.running)}`,
  )
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runReviewAbort(ctx) {
  const state = { workItem: null, reviewedHead: null }
  ctx.model.setHandler(({ role, prompt, toolResults }) => scriptedTurn(state, role, prompt, toolResults))

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({ intent: INTENT, brief: BRIEF, forceCreate: true, title: 'Review abort E2E topic', scope: 'Owns the review abort E2E work' })}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created the review-abort topic', typeof topicId === 'string' && topicId !== '', String(topicId))
  await ctx.client.waitIdle(topicId, {})

  const created = await ctx.promptForTool(topicId, 'Call cowork_work_item_create exactly once with no arguments.', 'cowork_work_item_create')
  state.workItem = {
    workItemId: created.payload?.workItemId,
    path: created.payload?.path,
    baseCommit: created.payload?.baseCommit,
  }
  ctx.check('work_item_create returned a clone path', typeof state.workItem.path === 'string' && state.workItem.path !== '', String(state.workItem.path))
  state.reviewedHead = await commitFile(state.workItem.path, FILE_NAME, FILE_CONTENT, 'feat: add the review-abort file')
  await ctx.client.waitIdle(topicId, {})

  const release = ctx.model.hold((call) => call.role === 'reviewer')
  const requested = await ctx.promptForTool(
    topicId,
    `Call cowork_review_request exactly once with these arguments (JSON): ${JSON.stringify(reviewRequestToolCall(state).tool.input)}`,
    'cowork_review_request',
  )
  const requestId = requested.payload?.requestId
  const reviewerId = requested.payload?.reviewerSessionId
  ctx.check('the review request is pending', requested.payload?.status === 'pending', String(requested.payload?.status))
  ctx.check('the review request created a reviewer session', typeof reviewerId === 'string' && reviewerId !== topicId, String(reviewerId))

  await waitForHeldReviewerTurn(ctx)
  await cancelReviewer(ctx, reviewerId, release)
  await assertRequestPending(ctx, requestId)

  const handoff = await ctx.promptForTool(
    topicId,
    `Call cowork_handoff exactly once with these arguments (JSON): ${JSON.stringify(handoffTool().tool.input)}`,
    'cowork_handoff',
  )
  ctx.check('the topic handed off after the abort', handoff.payload?.ok === true, String(handoff.payload?.ok))
  await assertTopicState(ctx, topicId)
  await assertReviewerListed(ctx, reviewerId)
}
