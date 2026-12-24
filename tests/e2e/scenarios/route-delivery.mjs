/**
 * E2E scenario `route-delivery`: the routing journey on a real host.
 *
 * A master session routes related work into a topic whose profile matches,
 * routes an explicit archived target into a new topic, creates a topic with a
 * master-supplied title and profile, and creates (rather than reuses) for an
 * unrelated intent. Every check pins current passing behaviour (H8, L8, L1).
 *
 * The faults registered for this scenario only rewrite the fixture index before
 * the affected route: they never change product code and never invert an
 * assertion.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

export const routeDeliveryId = 'route-delivery'

/** Faults this scenario can inject at the fixture-repository boundary. */
export const routeDeliveryFaults = ['route-related-reuse', 'route-resolved-match-e2e']

const RELATED_TITLE = 'Billing export pipeline'
const RELATED_SCOPE = 'Owns the billing export job'
const RELATED_PATH = 'tools/billing.py'
const RELATED_INTENT = 'Extend tools/billing.py with a billing export retry'
const RELATED_BRIEF = 'Extend the billing export job with a retry.'
// The related route supplies a profile as well: the normal path reuses the
// profiled topic and ignores it, while the fault path forces a create, which
// T3 refuses without a master-supplied title and scope.
const RELATED_NEW_TITLE = 'Billing export retry'
const RELATED_NEW_SCOPE = 'Owns the billing export retry work'
const ARCHIVED_TITLE = 'Archived invoice preview'
const ARCHIVED_INTENT = 'Revive the archived invoice preview work'
const ARCHIVED_NEW_TITLE = 'Revived invoice preview'
const ARCHIVED_NEW_SCOPE = 'Owns the revived invoice preview work'
const NEW_TITLE = 'Long feature E2E'
const NEW_SCOPE = 'Owns the long feature E2E work'
const NEW_PATH = 'tools/features.py'
const NEW_BRIEF = 'Implement the long feature E2E title.'
const UNRELATED_TITLE = 'Consumer survey E2E'
const UNRELATED_SCOPE = 'Owns the consumer survey E2E work'
const UNRELATED_INTENT = 'Check consumer satisfaction survey results'

/**
 * The JSON arguments an instruction embeds after its tool name.
 *
 * @param {string} prompt The instruction the scenario prompted.
 * @returns {object | null} Parsed arguments, or null when the instruction has none.
 */
function instructionArguments(prompt) {
  const start = prompt.lastIndexOf('{"')
  if (start < 0) return null
  try {
    return JSON.parse(prompt.slice(start))
  } catch {
    return null
  }
}

/**
 * Rewrite one topic's fields in the fixture index.
 *
 * A fault may only move repository state its scenario owns: the index file is
 * the fixture's, and the host is idle between turns at every call site.
 *
 * @param {string} fixturePath Fixture repository path.
 * @param {string} topicId Topic to patch.
 * @param {object} patch Fields to replace.
 * @returns {Promise<void>}
 */
async function patchIndexTopic(fixturePath, topicId, patch) {
  const path = join(fixturePath, '.dsh-cowork', 'index.json')
  const document = JSON.parse(await readFile(path, 'utf8'))
  const topics = document.topics.map((topic) => (topic.topicId === topicId ? { ...topic, ...patch } : topic))
  await writeFile(path, `${JSON.stringify({ ...document, topics }, null, 2)}\n`)
}

/**
 * The field patch that makes a live topic look archived, and the one that makes
 * an archived topic look live again.
 *
 * @param {boolean} resolved Whether the target should appear resolved.
 * @returns {object} Index patch.
 */
function resolutionPatch(resolved) {
  return {
    status: resolved ? 'resolved' : 'active',
    resolvedAt: resolved ? new Date().toISOString() : null,
    resolvedBy: resolved ? 'master' : null,
  }
}

/**
 * Prompt the master with an explicit `cowork_route` call.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {object} args Tool arguments.
 * @returns {Promise<object>} The tool result with its parsed payload.
 */
async function routeMaster(ctx, masterId, args) {
  return ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify(args)}`,
    'cowork_route',
  )
}

/**
 * Create the profiled topic the related route must find.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @returns {Promise<{ topicId: string }>} The created topic.
 */
async function createProfiledTopic(ctx, masterId) {
  const created = await ctx.promptForTool(
    masterId,
    `Call cowork_topic_create exactly once with these arguments (JSON): ${JSON.stringify({
      title: RELATED_TITLE,
      scope: RELATED_SCOPE,
      ownedPaths: [RELATED_PATH],
    })}`,
    'cowork_topic_create',
  )
  const topicId = created.payload?.topic?.topicId
  ctx.check('topic_create returned the profiled topic', typeof topicId === 'string' && topicId !== '', String(topicId))
  return { topicId }
}

/**
 * Route one related intent and assert the structured layer reused the topic.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {string} topicId The profiled topic.
 * @returns {Promise<void>}
 */
async function assertRelatedReuse(ctx, masterId, topicId) {
  if (ctx.fault('route-related-reuse')) {
    await patchIndexTopic(ctx.fixture.path, topicId, resolutionPatch(true))
  }
  const routed = await routeMaster(ctx, masterId, {
    intent: RELATED_INTENT,
    brief: RELATED_BRIEF,
    title: RELATED_NEW_TITLE,
    scope: RELATED_NEW_SCOPE,
  })
  const payload = routed.payload ?? {}
  ctx.check(
    'route related reuse stays in the structured layer',
    payload.action === 'reuse' && String(payload.reason).includes('layer2'),
    `action=${String(payload.action)} reason=${String(payload.reason)}`,
  )
  ctx.check('route related reuse targets the profiled topic', payload.topicId === topicId, String(payload.topicId))
}

/**
 * Archive a topic through the real panel route.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {string} topicId Topic to archive.
 * @returns {Promise<void>}
 */
async function archiveTopic(ctx, masterId, topicId) {
  const response = await ctx.panelPost('/api/cowork.topic.resolve', { sessionId: masterId, topicId })
  ctx.check(
    'the panel route archived the topic in one request',
    response.status === 200 && response.body?.topic?.status === 'resolved',
    `status=${String(response.status)} topic=${String(response.body?.topic?.status)}`,
  )
}

/**
 * Route the explicit archived target and assert resolved_match creates a topic.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {string} archivedId The archived topic id.
 * @returns {Promise<void>}
 */
async function assertResolvedMatch(ctx, masterId, archivedId) {
  if (ctx.fault('route-resolved-match-e2e')) {
    await patchIndexTopic(ctx.fixture.path, archivedId, resolutionPatch(false))
  }
  const routed = await routeMaster(ctx, masterId, {
    intent: ARCHIVED_INTENT,
    topicId: archivedId,
    title: ARCHIVED_NEW_TITLE,
    scope: ARCHIVED_NEW_SCOPE,
  })
  const payload = routed.payload ?? {}
  ctx.check(
    'route resolved match creates a new topic instead of messaging the archived one',
    payload.action === 'resolved_match'
      && payload.resolvedMatch?.topicId === archivedId
      && typeof payload.topicId === 'string'
      && payload.topicId !== archivedId,
    `action=${String(payload.action)} match=${String(payload.resolvedMatch?.topicId)} topic=${String(payload.topicId)}`,
  )
}

/**
 * Route a new topic with a master-supplied profile and assert both the title
 * and the stored scope/ownedPaths survive (H8, L8).
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @returns {Promise<{ topicId: string }>} The created topic.
 */
async function assertStoredProfile(ctx, masterId) {
  const routed = await routeMaster(ctx, masterId, {
    intent: 'Implement the long feature title E2E scenario',
    brief: NEW_BRIEF,
    forceCreate: true,
    title: NEW_TITLE,
    scope: NEW_SCOPE,
    ownedPaths: [NEW_PATH],
  })
  const payload = routed.payload ?? {}
  ctx.check(
    'route stores the master-supplied title',
    payload.title === NEW_TITLE,
    `title=${JSON.stringify(String(payload.title))} expected=${JSON.stringify(NEW_TITLE)}`,
  )
  const index = await ctx.index()
  const topic = index?.topics.find((entry) => entry.topicId === payload.topicId)
  ctx.check(
    'route created topic keeps the master profile',
    topic !== undefined && topic.scope === NEW_SCOPE && topic.ownedPaths.includes(NEW_PATH),
    `profile: scope=${JSON.stringify(topic?.scope)} ownedPaths=${JSON.stringify(topic?.ownedPaths)}`,
  )
  return { topicId: String(payload.topicId) }
}

/**
 * Route an unrelated intent and assert it creates a new topic (L1): the
 * previous route target is not a locality fallback.
 *
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx Scenario context.
 * @param {string} masterId Master session id.
 * @param {string} previousTopicId The topic the previous route selected.
 * @returns {Promise<void>}
 */
async function assertUnrelatedCreatesTopic(ctx, masterId, previousTopicId) {
  const routed = await routeMaster(ctx, masterId, {
    intent: UNRELATED_INTENT,
    title: UNRELATED_TITLE,
    scope: UNRELATED_SCOPE,
  })
  const payload = routed.payload ?? {}
  ctx.check(
    'an unrelated intent creates a new topic',
    payload.action === 'create' && payload.topicId !== previousTopicId,
    `action=${String(payload.action)} topic=${String(payload.topicId)} previous=${previousTopicId}`,
  )
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runRouteDelivery(ctx) {
  ctx.model.setHandler(({ role, prompt, toolResults }) => {
    if (role === 'topic') return text('Topic brief acknowledged.')
    if (toolResults.length > 0) return text('Step complete.')
    const args = instructionArguments(prompt)
    if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
    if (prompt.includes('cowork_topic_create') && args !== null) return tool('cowork_topic_create', args)
    if (prompt.includes('cowork_route') && args !== null) return tool('cowork_route', args)
    return text('No scripted step matched this prompt.')
  })

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')

  const profiled = await createProfiledTopic(ctx, masterId)
  await assertRelatedReuse(ctx, masterId, profiled.topicId)

  const archived = await ctx.promptForTool(
    masterId,
    `Call cowork_topic_create exactly once with these arguments (JSON): ${JSON.stringify({ title: ARCHIVED_TITLE })}`,
    'cowork_topic_create',
  )
  const archivedId = archived.payload?.topic?.topicId
  ctx.check('topic_create returned the archived topic', typeof archivedId === 'string' && archivedId !== '', String(archivedId))
  await archiveTopic(ctx, masterId, archivedId)
  await assertResolvedMatch(ctx, masterId, archivedId)

  const routedProfile = await assertStoredProfile(ctx, masterId)
  await assertUnrelatedCreatesTopic(ctx, masterId, routedProfile.topicId)
}
