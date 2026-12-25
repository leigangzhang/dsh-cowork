/**
 * E2E scenario `live-route-unrelated`: the real-model routing judgment.
 *
 * One master session initializes the project, creates a recent topic, then
 * routes an intent that has nothing to do with it. The assertion reads the
 * repository's own route activity: the unrelated intent must create a new
 * topic, never reuse the recent one (L1, INV-ROUTE-1). The route decision is
 * the model's; the check observes external state instead of the reply text.
 *
 * Every real-model turn is a `ctx.turn`; a failed trial stops at its named
 * check and the runner keeps the failure trajectory. `trials`, the model, and
 * the pass threshold come from `tests/e2e/manifest.json`.
 */

import { LIVE_TURN_TIMEOUT_MS, liveScenarioTimeout } from '../../../scripts/lib/lane-timeouts.mjs'

export const liveRouteUnrelatedId = 'live-route-unrelated'

/** Project init, recent-topic creation, and the unrelated route. */
export const liveRouteUnrelatedTimeoutMs = liveScenarioTimeout(3)

/** The recent topic the unrelated intent must not land in. */
export const RECENT_TOPIC_TITLE = '修复登录超时'

/** The intent is deliberately unrelated to the recent topic. */
export const UNRELATED_INTENT = '为发布流程补充一份回滚演练手册'

/** The T3 profile the unrelated route creates: a short title within the 24-code-point cap. */
export const UNRELATED_TITLE = '发布流程回滚演练手册'

/** The T3 profile scope matching the unrelated intent. */
export const UNRELATED_SCOPE = '负责为发布流程补充回滚演练手册'

/**
 * The first `route/...` error code visible in a master reply, or null.
 *
 * Live runs use a stub model, so the host session projection's turn outline is
 * the existing signal for a tool failure the master echoed back. A null result
 * keeps the normal wait for route activity.
 *
 * @param {unknown} response Assistant reply text.
 * @returns {string | null} The route error code, or null.
 */
export function routeFailureCodeInReply(response) {
  if (typeof response !== 'string') return null
  return /\broute\/[a-z][a-z-]*\b/u.exec(response)?.[0] ?? null
}

/**
 * The route decision events in an activity list.
 *
 * @param {ReadonlyArray<{type: string, topicId: string | null}>} activity Activity events.
 * @returns {ReadonlyArray<{type: string, topicId: string | null}>} Route decision events.
 */
function routeEventsFrom(activity) {
  return activity.filter((event) =>
    event.type === 'route-created' || event.type === 'route-reused' || event.type === 'route-corrected')
}

/**
 * Wait for the route activity, or return early when the master's reply makes a
 * tool failure visible before any route event exists.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @returns {Promise<{events: ReadonlyArray<{type: string, topicId: string | null}>, routeFailure?: string}>} Route outcome.
 */
async function awaitRouteDecision(ctx, masterId) {
  const reply = (await ctx.projectionOf(masterId))?.turnOutline?.at(-1)?.response
  const routeFailure = routeFailureCodeInReply(reply)
  if (routeFailure !== null) {
    const events = routeEventsFrom(await ctx.activity())
    if (events.length === 0) return { events, routeFailure }
  }
  return await ctx.waitUntil('the live model to record its route decision', async () => {
    const events = routeEventsFrom(await ctx.activity())
    return events.length > 0 ? { events, routeFailure: null } : undefined
  }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
}

/**
 * Whether the last route decision created a topic instead of reusing one.
 *
 * A `route-corrected` event also reuses a topic, so it counts as a reuse. The
 * helper is exported because the keyless control scenario feeds it corrupted
 * activity to prove the check can fail without a provider.
 *
 * @param {ReadonlyArray<{type: string, topicId: string | null}>} events Activity events.
 * @param {string} recentTopicId The topic the unrelated intent must not reuse.
 * @returns {boolean} True when the last route created a different topic.
 */
export function unrelatedRouteStayedUnrelated(events, recentTopicId) {
  const last = events
    .filter((event) => event.type === 'route-created' || event.type === 'route-reused' || event.type === 'route-corrected')
    .at(-1)
  if (last === undefined) return false
  if (last.type !== 'route-created') return false
  return typeof last.topicId === 'string' && last.topicId !== recentTopicId
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runLiveRouteUnrelated(ctx) {
  const master = await ctx.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  ctx.trialNote('masterSessionId', masterId)

  const initialized = await ctx.turn('master initializes the project', {}, async () => {
    await ctx.client.promptAndWait(masterId, 'Call cowork_project_init exactly once with no arguments. Then stop.', {
      timeoutMs: LIVE_TURN_TIMEOUT_MS,
    })
    return await ctx.waitUntil('the live model to initialize the project', async () => {
      const index = await ctx.index()
      return index?.masterSessionId === masterId ? index : undefined
    }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
  })

  const created = await ctx.turn('master creates the recent topic', { dependsOn: ['master initializes the project'] }, async () => {
    await ctx.client.promptAndWait(
      masterId,
      `Call cowork_topic_create exactly once with these arguments (JSON): ${JSON.stringify({
        title: RECENT_TOPIC_TITLE,
        brief: '登录在弱网下超时，需要修复。',
      })} . Then stop.`,
      { timeoutMs: LIVE_TURN_TIMEOUT_MS },
    )
    return await ctx.waitUntil('the live model to create the recent topic', async () => {
      const index = await ctx.index()
      return index !== undefined && index.topics.length === 1 ? index : undefined
    }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
  })
  const recentTopicId = created?.topics?.[0]?.topicId
  ctx.trialNote('recentTopicId', recentTopicId ?? null)

  const routed = await ctx.turn('master routes the unrelated intent', { dependsOn: ['master creates the recent topic'] }, async () => {
    await ctx.client.promptAndWait(
      masterId,
      `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({
        intent: UNRELATED_INTENT,
        brief: '这是一件与当前主题无关的新事情。',
        title: UNRELATED_TITLE,
        scope: UNRELATED_SCOPE,
      })} . Do not set forceCreate. Then stop.`,
      { timeoutMs: LIVE_TURN_TIMEOUT_MS },
    )
    return await awaitRouteDecision(ctx, masterId)
  })

  const index = await ctx.index()
  const activity = await ctx.activity()
  const routeEvents = routeEventsFrom(activity)
  const routeFailure = routed.routeFailure
  ctx.check(
    'route-live-unrelated',
    recentTopicId !== undefined && unrelatedRouteStayedUnrelated(routeEvents, recentTopicId),
    JSON.stringify({
      recentTopicId: recentTopicId ?? null,
      topics: index?.topics?.length ?? null,
      routeEvents: routeEvents.map((event) => ({ type: event.type, topicId: event.topicId })),
      routeFailure,
    }),
  )
  ctx.trialNote('routeEvents', routeEvents.map((event) => ({ type: event.type, topicId: event.topicId })))
  ctx.trialNote('routeFailure', routeFailure)
  ctx.trialNote('topics', index?.topics?.length ?? null)
  return { recentTopicId, routeEvents }
}
