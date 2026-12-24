/**
 * E2E scenario `host-restart`: project and panel state survive a host restart.
 *
 * A master session initializes the project and routes a topic; the topic writes
 * a digest. The harness then stops the host without deleting its temporary
 * tree, starts a new host process from the same `DSH_HOME` on a fresh loopback
 * port, and re-authenticates with a new client. The digest, the project index,
 * the panel overview, and the restored master session are read back through the
 * new process. The old client keeps the old origin and cookie and is never
 * reused.
 */

import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

export const hostRestartId = 'host-restart'

const INTENT = 'Prove the project state survives a host restart'
const DIGEST = 'The restart probe topic reported before the host stopped.'

/**
 * @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx
 */
export async function runHostRestart(ctx) {
  ctx.model.setHandler(({ role, prompt, toolResults }) => {
    if (role === 'topic') {
      if (toolResults.length > 0) return text('Step complete.')
      if (prompt.includes('cowork_topic_report')) {
        return tool('cowork_topic_report', { summary: DIGEST })
      }
      return text('Topic brief acknowledged.')
    }
    if (toolResults.length > 0) return text('Step complete.')
    if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
    if (prompt.includes('cowork_route')) {
      return tool('cowork_route', { intent: INTENT, brief: 'Write one digest, then wait for the restart.', forceCreate: true, title: 'Host restart E2E topic', scope: 'Owns the host restart E2E work' })
    }
    if (prompt.includes('cowork_project_status')) return tool('cowork_project_status', {})
    return text('No scripted step matched this prompt.')
  })

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({ intent: INTENT, brief: 'Write one digest, then wait for the restart.', forceCreate: true, title: 'Host restart E2E topic', scope: 'Owns the host restart E2E work' })}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created the restart topic', typeof topicId === 'string' && topicId !== '', String(topicId))
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic'))
  await ctx.client.waitIdle(topicId, {})

  await ctx.promptForTool(
    topicId,
    `Call cowork_topic_report exactly once with these arguments (JSON): ${JSON.stringify({ summary: DIGEST })}`,
    'cowork_topic_report',
  )
  const before = await ctx.waitUntil('the reported digest in the index', async () => {
    const index = await ctx.index()
    const topic = index?.topics.find((entry) => entry.topicId === topicId)
    return topic?.digest === DIGEST ? topic : undefined
  })
  ctx.check('the digest is stored before the restart', before.digest === DIGEST, String(before.digest))
  const overviewBefore = await ctx.panelGet(`/api/cowork.overview?sessionId=${encodeURIComponent(masterId)}`)
  ctx.check(
    'the panel overview lists the topic before the restart',
    overviewBefore.status === 200 && overviewBefore.body?.topics?.some((entry) => entry.topicId === topicId),
    String(overviewBefore.status),
  )

  const restarted = await ctx.restartHost()
  ctx.check('the restart printed a different origin', restarted.origin !== restarted.previousOrigin, `${restarted.previousOrigin} -> ${restarted.origin}`)
  const newClient = restarted.client !== restarted.previousClient
  ctx.check('the restart hands back a new client', newClient, newClient ? 'new client' : 'the old client was reused')

  const overviewAfter = await ctx.waitUntil('the restarted host to answer the panel overview', async () => {
    const overview = await ctx.panelGet(`/api/cowork.overview?sessionId=${encodeURIComponent(masterId)}`)
    return overview.status === 200 ? overview : undefined
  })
  const topicAfter = overviewAfter.body?.topics?.find((entry) => entry.topicId === topicId)
  ctx.check('the panel overview still lists the topic after the restart', topicAfter !== undefined, JSON.stringify(overviewAfter.body?.topics?.map((entry) => entry.topicId)))
  ctx.check('the panel overview keeps the digest after the restart', topicAfter?.digest === DIGEST, String(topicAfter?.digest))

  const indexAfter = await ctx.index()
  const topicKept = indexAfter?.topics.some((entry) => entry.topicId === topicId) === true
  ctx.check('the project index keeps the topic after the restart', topicKept, topicKept ? 'topic present' : 'topic missing')
  ctx.check('the project index names the same master after the restart', indexAfter?.masterSessionId === masterId, String(indexAfter?.masterSessionId))

  const sessions = await ctx.client.listSessions()
  ctx.check('the restarted host lists the master session', sessions.some((item) => item.sessionId === masterId), sessions.map((item) => item.sessionId).join(','))
  const status = await ctx.promptForTool(masterId, 'Call cowork_project_status exactly once with no arguments.', 'cowork_project_status')
  ctx.check('the restored master session still runs a turn', status.payload?.ok === true, String(status.payload?.ok))
}
