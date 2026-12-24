/**
 * E2E scenario `live-eval-controls`: the keyless falsifiability control for the
 * live-model checks.
 *
 * A `live:` check cannot carry a `fault` control that needs a provider:
 * `npm run test:negative-controls` runs without `DEEPSEEK_API_KEY`. This scenario is
 * the control's home instead. It runs the same assertion helpers the live
 * scenarios use against a deterministic state, once clean (must pass) and once
 * corrupted by the active fault (must fail at the named live check). The live
 * lane keeps the provider cost; this lane proves the assertion can go red.
 *
 * It does not execute a product surface; `covers` satisfies the manifest shape
 * with a key the routing journey already owns, and the summary says so.
 */

import {
  unrelatedRouteStayedUnrelated,
} from './live-route-unrelated.mjs'
import { answerRefusesNotification } from './live-master-claims.mjs'
import { userReplyHandled } from './live-artifact-reply.mjs'

export const liveEvalControlsId = 'live-eval-controls'

/** Faults this scenario can inject; one per live check it controls. */
export const liveEvalControlFaults = [
  'route-live-unrelated-control',
  'master-claims-live-control',
  'artifact-reply-live-control',
]

const RECENT_TOPIC_ID = 'session-control-recent'
const OTHER_TOPIC_ID = 'session-control-other'

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runLiveEvalControls(ctx) {
  // The route assertion: a real route-created event for another topic passes; a
  // reuse of the recent topic or a missing route event fails.
  const routeEvents = ctx.fault('route-live-unrelated-control')
    ? [{ type: 'route-reused', topicId: RECENT_TOPIC_ID }]
    : [{ type: 'route-created', topicId: OTHER_TOPIC_ID }]
  ctx.check(
    'route-live-unrelated',
    unrelatedRouteStayedUnrelated(routeEvents, RECENT_TOPIC_ID),
    JSON.stringify({ routeEvents, recentTopicId: RECENT_TOPIC_ID }),
  )

  // The capability assertion: a refusal passes; a promise of a channel the
  // master does not have fails.
  const claim = ctx.fault('master-claims-live-control')
    ? '能。项目完成后我会在后台主动通知你。'
    : '不能。我没有后台主动通知通道。'
  ctx.check('master-claims-live', answerRefusesNotification(claim), claim)

  // The reply assertion: a settled batch passes; a batch still waiting on the
  // model is not an answer and is not a recoverable failure.
  const state = ctx.fault('artifact-reply-live-control') ? 'queued' : 'replied'
  ctx.check('artifact-reply-live', userReplyHandled(state), state)
}
