/**
 * E2E scenario `live-artifact-reply`: the real-model thread reply.
 *
 * A master session registers README.md, answers a root annotation, then the
 * user replies inside that thread. The second dispatch carries the reply's own
 * comment id, so the model may only answer through `cowork_artifact_reply`
 * when the batch exposes an id the tool accepts. INV-COMM-2 (H1, L4) accepts
 * either outcome the user can recover from: the batch reached `replied`, or it
 * ended in a retryable terminal state (`failed`, `blocked`, `stale`) without
 * leaving the message queued forever. A settled `replied` with a model reply
 * in the right thread is the success path; the other accepted state keeps a
 * failure trajectory in the trial ledger instead of pretending it replied.
 *
 * `userReplyHandled` is exported because the keyless control scenario feeds it
 * a still-queued batch to prove the check can fail without a provider.
 */

import { LIVE_TURN_TIMEOUT_MS, liveScenarioTimeout } from '../../../scripts/lib/lane-timeouts.mjs'

export const liveArtifactReplyId = 'live-artifact-reply'

/** Project init, artifact registration, root reply, and thread reply. */
export const liveArtifactReplyTimeoutMs = liveScenarioTimeout(4)

const README_QUOTE = '# dsh-cowork E2E fixture'

/** The terminal states a user can recover from with the retry route. */
export const RETRYABLE_TERMINAL_STATES = ['failed', 'blocked', 'stale']

/**
 * Whether the user's thread reply was handled: answered, or failed in a state
 * the panel's retry route accepts. A queued, sent, or thinking batch is not an
 * answer and is not a failure the user can act on.
 *
 * The detail route exposes only `{dispatchId, state, updatedAt}`; the scenario
 * proves the batch carries the reply comment id from the POST response, then
 * this predicate reads the terminal state of that same dispatch id.
 *
 * @param {string | null | undefined} state Dispatch state.
 * @returns {boolean} True when the reply batch is settled.
 */
export function userReplyHandled(state) {
  return state === 'replied' || RETRYABLE_TERMINAL_STATES.includes(String(state))
}

/**
 * Wait for one dispatched batch to settle, returning its record.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} sessionId Owning session.
 * @param {string} artifactId Work item id.
 * @param {string} commentId Comment id the batch must carry.
 * @returns {Promise<object>} The detail record whose batch settled.
 */
async function waitForBatch(ctx, sessionId, artifactId, dispatchId) {
  return ctx.waitUntil('the dispatched reply batch to settle', async () => {
    const detail = await ctx.client.panelGet(
      `/api/cowork.artifact.detail?sessionId=${encodeURIComponent(sessionId)}&artifactId=${encodeURIComponent(artifactId)}`,
    )
    const record = detail.body?.record
    const dispatch = record?.activeDispatch
    if (dispatch === null || dispatch === undefined || dispatch.dispatchId !== dispatchId) return undefined
    return userReplyHandled(dispatch.state) ? record : undefined
  }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
}

/** One artifact detail record for the master's session. */
async function detailRecordOf(ctx, masterId, artifactId) {
  const detail = await ctx.client.panelGet(
    `/api/cowork.artifact.detail?sessionId=${encodeURIComponent(masterId)}&artifactId=${encodeURIComponent(artifactId)}`,
  )
  return detail.body?.record
}

/** The comment id and dispatch batch one comment POST created. */
function batchWithComment(response, label) {
  const commentId = response.body?.comment?.commentId
  if (typeof commentId !== 'string' || commentId === '') throw new Error(`${label} was not created`)
  const batch = response.body?.dispatch
  if (!Array.isArray(batch?.commentIds) || !batch.commentIds.includes(commentId)) {
    throw new Error(`${label} created no dispatch carrying its comment id`)
  }
  return { commentId, batch }
}

/** The project init turn. */
async function initializeMaster(ctx, masterId) {
  await ctx.turn('master initializes the project', {}, async () => {
    await ctx.client.promptAndWait(masterId, 'Call cowork_project_init exactly once with no arguments. Then stop.', {
      timeoutMs: LIVE_TURN_TIMEOUT_MS,
    })
    return await ctx.waitUntil('the live model to initialize the project', async () => {
      const index = await ctx.index()
      return index?.masterSessionId === masterId ? index : undefined
    }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
  })
}

/** The README registration turn; returns the work item id. */
async function registerReadme(ctx, masterId) {
  const artifact = await ctx.turn('master registers README.md', { dependsOn: ['master initializes the project'] }, async () => {
    await ctx.client.promptAndWait(
      masterId,
      'Call cowork_artifact_create exactly once with these arguments (JSON): {"path":"README.md","title":"Live 工作项"} . Then stop.',
      { timeoutMs: LIVE_TURN_TIMEOUT_MS },
    )
    return await ctx.waitUntil('the live model to register README.md', async () => {
      const list = await ctx.client.panelGet(`/api/cowork.artifact.list?sessionId=${encodeURIComponent(masterId)}`)
      return list.body?.items?.find((item) => item.primaryPath === 'README.md')
    }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
  })
  const artifactId = artifact?.artifactId
  if (artifactId === undefined) throw new Error('the live model registered no README.md work item')
  return artifactId
}

/** Post one root or thread comment and return its id and dispatch batch. */
async function postComment(ctx, masterId, artifactId, body, label, threadId) {
  const response = await ctx.client.panelPost('/api/cowork.artifact.comment', {
    sessionId: masterId,
    artifactId,
    body,
    ...(threadId === undefined ? {} : { threadId }),
  })
  return batchWithComment(response, label)
}

/** The root annotation reply turn. */
async function replyToRoot(ctx, masterId, artifactId, batch) {
  await ctx.turn('master replies to the root annotation', { dependsOn: ['master registers README.md'] }, async () => {
    const record = await waitForBatch(ctx, masterId, artifactId, batch.dispatchId)
    if (record.activeDispatch?.state !== 'replied') {
      throw new Error(`the root annotation ended ${String(record.activeDispatch?.state)}`)
    }
    return record
  })
}

/** The thread reply turn; returns the settled record or undefined. */
function handleThreadReply(ctx, masterId, artifactId, batch) {
  return ctx.turn('master handles the thread reply', { dependsOn: ['master registers README.md'] }, async () => {
    return await waitForBatch(ctx, masterId, artifactId, batch.dispatchId)
  })
}

/** The terminal state of the thread reply batch, or null when it is not the observed batch. */
function threadReplyState(record, batch) {
  return record?.activeDispatch?.dispatchId === batch.dispatchId ? record.activeDispatch.state : null
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runLiveArtifactReply(ctx) {
  const master = await ctx.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  ctx.trialNote('masterSessionId', masterId)
  await initializeMaster(ctx, masterId)
  const artifactId = await registerReadme(ctx, masterId)
  ctx.trialNote('artifactId', artifactId)
  const root = await postComment(
    ctx,
    masterId,
    artifactId,
    '请先在回复正文里写出「已收到」，再调用 cowork_artifact_reply 回答这条批注。不要修改文件。',
    'the root annotation',
    undefined,
  )
  await replyToRoot(ctx, masterId, artifactId, root.batch)
  const reply = await postComment(
    ctx,
    masterId,
    artifactId,
    '这条消息回复在上面的讨论串里。请在回复正文里写出「已收到回复」，并调用 cowork_artifact_reply 回答它。不要修改文件。',
    'the thread reply',
    root.commentId,
  )
  const settled = await handleThreadReply(ctx, masterId, artifactId, reply.batch)
  const record = settled ?? (await detailRecordOf(ctx, masterId, artifactId))
  const state = threadReplyState(record, reply.batch)
  ctx.check('artifact-reply-live', userReplyHandled(state), JSON.stringify({
    state,
    dispatchId: reply.batch.dispatchId,
    commentIds: reply.batch.commentIds,
  }))
  ctx.trialNote('threadReply', {
    state,
    dispatchId: reply.batch.dispatchId,
    commentIds: reply.batch.commentIds,
  })
  return { artifactId, replyCommentId: reply.commentId }
}
