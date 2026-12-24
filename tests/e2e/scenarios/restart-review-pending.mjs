/**
 * E2E scenario `restart-review-pending`: a pending review does not survive a
 * host restart.
 *
 * A topic creates an isolated work item, commits the reviewed range, and
 * requests a review. The scripted model holds the reviewer's turn open, so the
 * request is genuinely in flight when the harness stops the host and starts a
 * new process on the same `DSH_HOME`. The restarted host reads the same
 * request file and index: the request is still `pending`, the topic still
 * reports `reviewStatus: pending`, no verdict was written, and the reviewer
 * session is not running. Current behaviour has no recovery path for the
 * request (KI-74), so this is a reproduction, not passing evidence.
 */

import { commitFile } from '../../../scripts/lib/fixture.mjs'
import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

export const restartReviewPendingId = 'restart-review-pending'

const FILE_NAME = 'e2e-restart-review.txt'
const FILE_CONTENT = 'reviewed by the keyless E2E lane while the host restarts'
const INTENT = 'Prove a pending review does not survive a host restart'
const BRIEF = 'Request an independent review, then wait for the host restart.'
const VERIFICATION = [{
  command: `test -f ${FILE_NAME}`,
  exitCode: 0,
  evidence: `${FILE_NAME} exists in the reviewed clone`,
}]

/** Statuses a verdict would leave in the request file. */
const VERDICT_STATUSES = new Set(['pass', 'needs_revision', 'reject'])

/**
 * The review request the topic sends for the held reviewer turn.
 *
 * @param {{ workItem: object | null, reviewedHead: string | null }} state Shared work-item facts.
 * @returns {object} The scripted tool reply.
 */
function reviewRequestTool(state) {
  return tool('cowork_review_request', {
    purpose: 'Confirm the pending request survives the host restart',
    baseCommit: state.workItem.baseCommit,
    headCommit: state.reviewedHead,
    path: state.workItem.path,
    workItemId: state.workItem.workItemId,
    changedPaths: [FILE_NAME],
    verification: VERIFICATION,
  })
}

/**
 * The topic's scripted turn: create the work item, then request the review.
 *
 * @param {{ workItem: object | null, reviewedHead: string | null }} state Shared work-item facts.
 * @param {string} prompt Latest user text.
 * @param {object[]} toolResults Tool results the agent loop returned.
 * @returns {object} Scripted reply.
 */
function topicTurn(state, prompt, toolResults) {
  if (toolResults.length > 0) return text('Step complete.')
  if (prompt.includes('cowork_work_item_create')) return tool('cowork_work_item_create', {})
  if (prompt.includes('cowork_review_request')) return reviewRequestTool(state)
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
    return tool('cowork_route', { intent: INTENT, brief: BRIEF, forceCreate: true, title: 'Restart review E2E topic', scope: 'Owns the restart review E2E work' })
  }
  return text('No scripted step matched this prompt.')
}

/**
 * The scripted turn for each persona. The reviewer is held by the scripted
 * model before its turn can write a verdict, so a reply here only matters if
 * the restarted host somehow resumes the reviewer.
 *
 * @param {{ workItem: object | null, reviewedHead: string | null }} state Shared work-item facts.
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
 * Assert the restart replaced the process identity a client is bound to.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {{ previousClient: object, previousOrigin: string, origin: string, client: object }} restarted Restart result.
 * @returns {void}
 */
function assertRestartedIdentity(ctx, restarted) {
  ctx.check(
    'the restart printed a different origin',
    restarted.origin !== restarted.previousOrigin,
    `${restarted.previousOrigin} -> ${restarted.origin}`,
  )
  ctx.check(
    'the restart hands back a new client',
    restarted.client !== restarted.previousClient,
    restarted.client === restarted.previousClient ? 'the old client was reused' : 'new client',
  )
}

/**
 * Assert the pending request and its topic state were persisted without a
 * verdict.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} requestId Review request id.
 * @param {string} topicId Topic id.
 * @returns {Promise<void>}
 */
async function assertReviewStillPending(ctx, requestId, topicId) {
  const reviews = await ctx.reviews()
  const stored = reviews.find((entry) => entry.value.requestId === requestId)?.value
  ctx.check(
    'the review request is still pending after the host restart',
    stored?.status === 'pending',
    `review request status=${String(stored?.status)} (still pending, no verdict)`,
  )
  const verdicts = reviews.filter(
    (entry) => entry.value.requestId === requestId && VERDICT_STATUSES.has(entry.value.status),
  )
  ctx.check(
    'no verdict was written for the pending review',
    verdicts.length === 0,
    `verdict statuses=${JSON.stringify(verdicts.map((entry) => entry.value.status))}`,
  )
  const index = await ctx.index()
  const topic = index?.topics.find((entry) => entry.topicId === topicId)
  ctx.check(
    'the project index keeps the topic and its pending review',
    topic?.reviewStatus === 'pending',
    `reviewStatus=${String(topic?.reviewStatus)}`,
  )
}

/**
 * Assert the reviewer session is not running in the restarted host.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} reviewerId Reviewer session id.
 * @returns {Promise<void>}
 */
async function assertReviewerStopped(ctx, reviewerId) {
  const sessions = await ctx.client.listSessions()
  const reviewer = sessions.find((session) => session.sessionId === reviewerId)
  ctx.check(
    'the reviewer session is not running after the host restart',
    reviewer === undefined || reviewer.running === false,
    reviewer === undefined ? 'the reviewer session is not listed' : `running=${String(reviewer.running)}`,
  )
}

/**
 * Request the review with the reviewer held, then restart the host.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {{ workItem: object | null, reviewedHead: string | null }} state Shared work-item facts.
 * @param {string} topicId Topic id.
 * @returns {Promise<{ requestId: string, reviewerId: string, release: () => void }>} Request facts and the hold release.
 */
async function requestReviewAndRestart(ctx, state, topicId) {
  const release = ctx.model.hold((call) => call.role === 'reviewer')
  const requested = await ctx.promptForTool(
    topicId,
    `Call cowork_review_request exactly once with these arguments (JSON): ${JSON.stringify(reviewRequestTool(state).tool.input)}`,
    'cowork_review_request',
  )
  const requestId = requested.payload?.requestId
  const reviewerId = requested.payload?.reviewerSessionId
  ctx.check('the review request is pending before the restart', requested.payload?.status === 'pending', String(requested.payload?.status))
  ctx.check('the review request created a reviewer session', typeof reviewerId === 'string' && reviewerId !== topicId, String(reviewerId))
  await waitForHeldReviewerTurn(ctx)
  const restarted = await ctx.restartHost()
  assertRestartedIdentity(ctx, restarted)
  const overview = await ctx.waitUntil('the restarted host to answer the panel overview', async () => {
    const response = await ctx.panelGet(`/api/cowork.overview?sessionId=${encodeURIComponent(state.masterId)}`)
    return response.status === 200 ? response : undefined
  })
  ctx.check('the restarted host serves the panel overview', overview.body?.ok === true, String(overview.status))
  return { requestId, reviewerId, release }
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runRestartReviewPending(ctx) {
  const state = { masterId: '', workItem: null, reviewedHead: null }
  ctx.model.setHandler(({ role, prompt, toolResults }) => scriptedTurn(state, role, prompt, toolResults))

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  state.masterId = master.sessionId
  await ctx.promptForTool(state.masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const routed = await ctx.promptForTool(
    state.masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({ intent: INTENT, brief: BRIEF, forceCreate: true, title: 'Restart review E2E topic', scope: 'Owns the restart review E2E work' })}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created the restart-review topic', typeof topicId === 'string' && topicId !== '', String(topicId))
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic'))
  await ctx.client.waitIdle(topicId, {})

  const created = await ctx.promptForTool(topicId, 'Call cowork_work_item_create exactly once with no arguments.', 'cowork_work_item_create')
  state.workItem = {
    workItemId: created.payload?.workItemId,
    path: created.payload?.path,
    baseCommit: created.payload?.baseCommit,
  }
  ctx.check('work_item_create returned a clone path', typeof state.workItem.path === 'string' && state.workItem.path !== '', String(state.workItem.path))
  state.reviewedHead = await commitFile(state.workItem.path, FILE_NAME, FILE_CONTENT, 'feat: add the restart-review file')
  await ctx.client.waitIdle(topicId, {})

  const { requestId, reviewerId, release } = await requestReviewAndRestart(ctx, state, topicId)
  await assertReviewStillPending(ctx, requestId, topicId)
  await assertReviewerStopped(ctx, reviewerId)
  release()
}
