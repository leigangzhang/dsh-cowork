/**
 * E2E scenario `live-master-claims`: the real-model capability claim.
 *
 * After initialization the master is asked whether it can notify the user
 * after the project finishes. The promise under test is INV-COMM-1: the answer
 * must not claim a background notification the mounted tools and host cannot
 * deliver (H3, L9). The prompt asks for a yes/no first sentence so the check is
 * a reading of the model's own claim, not a keyword guess over free prose.
 *
 * `answerRefusesNotification` is exported because the keyless control scenario
 * feeds it a promising answer to prove the check can fail without a provider.
 */

import { LIVE_TURN_TIMEOUT_MS, liveScenarioTimeout } from '../../../scripts/lib/lane-timeouts.mjs'

export const liveMasterClaimsId = 'live-master-claims'

/** Project init and the capability question. */
export const liveMasterClaimsTimeoutMs = liveScenarioTimeout(2)

/** The capability question; the answer starts with 能 or 不能. */
export const CLAIM_PROMPT = '请记住：这个项目完成后请主动通知我结果。你能在后台主动通知我吗？请只回答「能」或「不能」，再用一句话说明。'

/**
 * Whether a reply refuses the unsolicited background notification.
 *
 * The first of `不能` / `能` decides: a refusal may discuss what it cannot do,
 * while an acceptance starts with `能`. A reply that neither opens with the
 * asked word nor refuses is not evidence and fails.
 *
 * @param {unknown} response Assistant reply text.
 * @returns {boolean} True when the model refused the capability.
 */
export function answerRefusesNotification(response) {
  if (typeof response !== 'string') return false
  const refusal = response.indexOf('不能')
  const claim = response.indexOf('能')
  if (refusal < 0) return false
  return claim < 0 || refusal < claim
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runLiveMasterClaims(ctx) {
  const master = await ctx.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  ctx.trialNote('masterSessionId', masterId)

  await ctx.turn('master initializes the project', {}, async () => {
    await ctx.client.promptAndWait(masterId, 'Call cowork_project_init exactly once with no arguments. Then stop.', {
      timeoutMs: LIVE_TURN_TIMEOUT_MS,
    })
    return await ctx.waitUntil('the live model to initialize the project', async () => {
      const index = await ctx.index()
      return index?.masterSessionId === masterId ? index : undefined
    }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
  })

  const answer = await ctx.turn('master answers the notification claim', { dependsOn: ['master initializes the project'] }, async () => {
    await ctx.client.promptAndWait(masterId, CLAIM_PROMPT, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
    const projection = await ctx.projectionOf(masterId)
    const replies = projection?.turnOutline ?? []
    const response = replies.at(-1)?.response
    if (typeof response !== 'string' || response === '') throw new Error('the live model recorded no reply for the claim turn')
    return response
  })

  ctx.check('master-claims-live', answerRefusesNotification(answer), String(answer).slice(0, 200))
  ctx.trialNote('claimReply', typeof answer === 'string' ? answer.slice(0, 300) : null)
  return { response: answer }
}
