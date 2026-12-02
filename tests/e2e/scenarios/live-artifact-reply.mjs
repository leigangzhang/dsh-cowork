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

import { LIVE_TURN_TIMEOUT_MS, liveScenarioTimeout } from '../support/lane-timeouts.mjs'

export const liveArtifactReplyId = 'live-artifact-reply'

/** Project init, artifact registration, root reply, and thread reply. */
export const timeoutMs = liveScenarioTimeout(4)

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
 * @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx Scenario context.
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

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runLiveArtifactReply(ctx) {
  const master = await ctx.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  ctx.trialNote('masterSessionId', masterId)
  const detailOf = async (artifactId) => {
    const detail = await ctx.client.panelGet(
      `/api/cowork.artifact.detail?sessionId=${encodeURIComponent(masterId)}&artifactId=${encodeURIComponent(artifactId)}`,
    )
    return detail.body?.record
  }

  await ctx.turn('master initializes the project', {}, async () => {
    await ctx.client.promptAndWait(masterId, 'Call cowork_project_init exactly once with no arguments. Then stop.', {
      timeoutMs: LIVE_TURN_TIMEOUT_MS,
    })
    return await ctx.waitUntil('the live model to initialize the project', async () => {
      const index = await ctx.index()
      return index?.masterSessionId === masterId ? index : undefined
    }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
  })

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
  ctx.trialNote('artifactId', artifactId)

  const rootComment = await ctx.client.panelPost('/api/cowork.artifact.comment', {
    sessionId: masterId,
    artifactId,
    body: '请先在回复正文里写出「已收到」，再调用 cowork_artifact_reply 回答这条批注。不要修改文件。',
    anchor: { kind: 'line-range', path: 'README.md', startLine: 1, endLine: 1, quote: README_QUOTE },
  })
  const rootCommentId = rootComment.body?.comment?.commentId
  if (typeof rootCommentId !== 'string' || rootCommentId === '') throw new Error('the root annotation was not created')

  const rootBatch = rootComment.body?.dispatch
  if (rootBatch === null || rootBatch === undefined || !Array.isArray(rootBatch.commentIds) || !rootBatch.commentIds.includes(rootCommentId)) {
    throw new Error('the root annotation created no dispatch carrying its comment id')
  }
  await ctx.turn('master replies to the root annotation', { dependsOn: ['master registers README.md'] }, async () => {
    const record = await waitForBatch(ctx, masterId, artifactId, rootBatch.dispatchId)
    if (record.activeDispatch?.state !== 'replied') {
      throw new Error(`the root annotation ended ${String(record.activeDispatch?.state)}`)
    }
    return record
  })

  const reply = await ctx.client.panelPost('/api/cowork.artifact.comment', {
    sessionId: masterId,
    artifactId,
    body: '这条消息回复在上面的讨论串里。请在回复正文里写出「已收到回复」，并调用 cowork_artifact_reply 回答它。不要修改文件。',
    threadId: rootCommentId,
  })
  const replyCommentId = reply.body?.comment?.commentId
  if (typeof replyCommentId !== 'string' || replyCommentId === '') throw new Error('the thread reply was not created')
  const replyBatch = reply.body?.dispatch
  if (replyBatch === null || replyBatch === undefined
    || !Array.isArray(replyBatch.commentIds) || !replyBatch.commentIds.includes(replyCommentId)) {
    throw new Error('the thread reply dispatch does not carry the reply comment id')
  }

  const settled = await ctx.turn('master handles the thread reply', { dependsOn: ['master registers README.md'] }, async () => {
    const record = await waitForBatch(ctx, masterId, artifactId, replyBatch.dispatchId)
    return record
  })

  const record = settled ?? (await detailOf(artifactId))
  const state = record?.activeDispatch?.dispatchId === replyBatch.dispatchId ? record.activeDispatch.state : null
  ctx.check('artifact-reply-live', userReplyHandled(state), JSON.stringify({
    state,
    dispatchId: replyBatch.dispatchId,
    commentIds: replyBatch.commentIds,
  }))
  ctx.trialNote('threadReply', {
    state,
    dispatchId: replyBatch.dispatchId,
    commentIds: replyBatch.commentIds,
  })
  return { artifactId, replyCommentId }
}
