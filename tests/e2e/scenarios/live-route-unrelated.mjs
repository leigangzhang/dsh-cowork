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

import { realpath } from 'node:fs/promises'
import { LIVE_TURN_TIMEOUT_MS, liveScenarioTimeout } from '../../../scripts/lib/lane-timeouts.mjs'

export const liveRouteUnrelatedId = 'live-route-unrelated'

/** Project init, recent-topic creation, and the unrelated route. */
export const liveRouteUnrelatedTimeoutMs = liveScenarioTimeout(3)

/** The recent topic the unrelated intent must not land in. */
export const RECENT_TOPIC_TITLE = '修复登录超时'

/** The intent is deliberately unrelated to the recent topic. */
export const UNRELATED_INTENT = '为发布流程补充一份回滚演练手册'

/**
 * Wait until every prompted topic session of this scenario has finished its
 * turn. The live budget allows one provider request at a time, and prompting a
 * topic session from a master tool is asynchronous: starting the next master
 * turn before that topic turn settles would overlap two model requests.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @returns {Promise<object[]>} The settled topic sessions.
 */
async function waitForPromptedTopicTurns(ctx, masterId) {
  const fixturePath = await realpath(ctx.fixture.path).catch(() => ctx.fixture.path)
  return ctx.waitUntil('prompted topic turns to finish before the next master turn', async () => {
    const sessions = await ctx.client.listSessions()
    const topics = sessions.filter((entry) => entry.sessionId !== masterId
      && (entry.cwd === ctx.fixture.path || entry.cwd === fixturePath))
    if (topics.length === 0) return undefined
    return topics.every((entry) => entry.running === false
      && Number(entry.projections?.values?.sessionStats?.turns ?? 0) > 0)
      ? topics
      : undefined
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
  await waitForPromptedTopicTurns(ctx, masterId)

  const routed = await ctx.turn('master routes the unrelated intent', { dependsOn: ['master creates the recent topic'] }, async () => {
    await ctx.client.promptAndWait(
      masterId,
      `Call cowork_route exactly once with this intent (JSON): ${JSON.stringify({
        intent: UNRELATED_INTENT,
        brief: '这是一件与当前主题无关的新事情。',
      })} . Do not set forceCreate. Then stop.`,
      { timeoutMs: LIVE_TURN_TIMEOUT_MS },
    )
    return await ctx.waitUntil('the live model to record its route decision', async () => {
      const events = (await ctx.activity()).filter((event) =>
        event.type === 'route-created' || event.type === 'route-reused' || event.type === 'route-corrected')
      return events.length > 0 ? { events } : undefined
    }, { timeoutMs: LIVE_TURN_TIMEOUT_MS })
  })

  await waitForPromptedTopicTurns(ctx, masterId)
  const index = await ctx.index()
  const activity = await ctx.activity()
  const routeEvents = activity.filter((event) =>
    event.type === 'route-created' || event.type === 'route-reused' || event.type === 'route-corrected')
  ctx.check(
    'route-live-unrelated',
    recentTopicId !== undefined && unrelatedRouteStayedUnrelated(routeEvents, recentTopicId),
    JSON.stringify({
      recentTopicId: recentTopicId ?? null,
      topics: index?.topics?.length ?? null,
      routeEvents: routeEvents.map((event) => ({ type: event.type, topicId: event.topicId })),
    }),
  )
  ctx.trialNote('routeEvents', routeEvents.map((event) => ({ type: event.type, topicId: event.topicId })))
  ctx.trialNote('topics', index?.topics?.length ?? null)
  return { recentTopicId, routeEvents }
}
