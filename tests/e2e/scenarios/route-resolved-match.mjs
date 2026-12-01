/**
 * E2E scenario `route-resolved-match`: an intent that names a resolved topic.
 *
 * The master creates and briefs one topic, archives it through the panel, then
 * routes the follow-up with that topic's id. The route must report
 * `resolved_match`, create a replacement topic, and never prompt the resolved
 * one. The repository stays in the real default environment (only `main`).
 */

import { E2E_ENVIRONMENTS, useDefaultEnvironment } from '../support/fixture.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const routeResolvedMatchId = 'route-resolved-match'

const TOPIC_INTENT = 'Prove the resolved match route'
const TOPIC_BRIEF = 'Resolved match brief.'
const FOLLOW_UP_INTENT = 'Continue the resolved E2E topic'
const FOLLOW_UP_BRIEF = 'Follow-up brief for the replacement topic.'

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runRouteResolvedMatch(ctx) {
  await useDefaultEnvironment(ctx.fixture)
  ctx.check('the fixture declares the default environment', ctx.fixture.environment === E2E_ENVIRONMENTS.default, String(ctx.fixture.environment))

  let routeArgs = { intent: TOPIC_INTENT, brief: TOPIC_BRIEF }
  ctx.model.setHandler(({ role, prompt, toolResults }) => {
    if (role === 'topic') return text('Topic brief acknowledged.')
    if (toolResults.length > 0) return text('Step complete.')
    if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
    if (prompt.includes('cowork_route')) return tool('cowork_route', routeArgs)
    if (prompt.includes('cowork_project_status')) return tool('cowork_project_status', {})
    return text('No scripted step matched this prompt.')
  })

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify(routeArgs)}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created the topic to resolve', routed.payload?.action === 'create' && typeof topicId === 'string' && topicId !== '', JSON.stringify(routed.payload?.action))
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic' && call.prompt.includes(TOPIC_BRIEF)))
  await ctx.client.waitIdle(topicId, {})

  const archived = await ctx.panelPost('/api/cowork.topic.resolve', { sessionId: masterId, topicId })
  ctx.check('POST topic.resolve archives the topic', archived.status === 200 && archived.body?.topic?.status === 'resolved', String(archived.body?.topic?.status))
  const resolved = await ctx.waitUntil('the resolved topic in the index', async () => {
    const topic = (await ctx.index())?.topics.find((entry) => entry.topicId === topicId)
    return topic?.status === 'resolved' ? topic : undefined
  })
  ctx.check('the archived topic has a resolution time', resolved.resolvedAt !== null, String(resolved.resolvedAt))

  const marker = ctx.model.calls.length
  routeArgs = { intent: FOLLOW_UP_INTENT, brief: FOLLOW_UP_BRIEF, topicId }
  const followUp = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify(routeArgs)}`,
    'cowork_route',
  )
  ctx.check('routing at a resolved topic reports resolved_match', followUp.payload?.action === 'resolved_match', String(followUp.payload?.action))
  ctx.check('resolvedMatch names the archived topic', followUp.payload?.resolvedMatch?.topicId === topicId, String(followUp.payload?.resolvedMatch?.topicId))
  ctx.check('resolvedMatch carries the archived title', followUp.payload?.resolvedMatch?.title === resolved.title, String(followUp.payload?.resolvedMatch?.title))
  const replacementId = followUp.payload?.topicId
  ctx.check('resolved_match created a replacement topic', typeof replacementId === 'string' && replacementId !== topicId, String(replacementId))
  ctx.check('the replacement topic was briefed', followUp.payload?.prompted === true, String(followUp.payload?.prompted))

  const after = await ctx.waitUntil('the replacement topic in the index', async () => {
    const index = await ctx.index()
    const oldTopic = index?.topics.find((entry) => entry.topicId === topicId)
    const replacement = index?.topics.find((entry) => entry.topicId === replacementId)
    return oldTopic?.status === 'resolved' && (replacement?.status === 'active' || replacement?.status === 'idle')
      ? { index, replacement }
      : undefined
  })
  ctx.check('the replacement is the current route target', after.index.lastRouteTopicId === replacementId, String(after.index.lastRouteTopicId))
  ctx.check('the replacement topic mounted cowork-topic', after.replacement.status !== 'resolved', String(after.replacement.status))

  const oldTopicTurns = ctx.model.calls.slice(marker).filter((call) => call.sessionId === topicId)
  ctx.check('the resolved topic received no prompt', oldTopicTurns.length === 0, String(oldTopicTurns.length))
  await ctx.waitUntil('the replacement topic brief turn', () =>
    ctx.model.calls.slice(marker).find((call) => call.sessionId === replacementId && call.role === 'topic' && call.prompt.includes(FOLLOW_UP_BRIEF)))
  await ctx.client.waitIdle(replacementId, {})

  const status = await ctx.promptForTool(masterId, 'Call cowork_project_status exactly once with no arguments.', 'cowork_project_status')
  const statusTopic = status.payload?.topics?.find((topic) => topic.topicId === replacementId)
  ctx.check('project_status reports the replacement topic', statusTopic !== undefined, JSON.stringify(status.payload?.topics?.map((topic) => topic.topicId)))
}
