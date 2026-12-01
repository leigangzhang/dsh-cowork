/**
 * E2E scenario `default-baseline`: the keyless smoke in the real default
 * environment.
 *
 * The repository keeps the shape a real first use has: one branch, `main`,
 * checked out. The scenario proves the project boots, one route creates and
 * briefs a topic, and a work item clones from the current `main` without moving
 * it. Merging is deliberately absent: the current implementation protects
 * `main` as a merge target (L2), so the baseline records only the part of the
 * loop that works there.
 */

import { realpath } from 'node:fs/promises'
import {
  E2E_ENVIRONMENTS,
  readGitBranch,
  readGitBranches,
  readGitHead,
  readGitStatus,
  readText,
  useDefaultEnvironment,
} from '../support/fixture.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const defaultBaselineId = 'default-baseline'

const ROUTE_INTENT = 'Prove the default environment baseline'
const ROUTE_BRIEF = 'Default environment baseline brief.'

/** Assert the routed topic and the fresh work item in the project index. */
async function assertIndexState(ctx, topicId, workItemId) {
  const index = await ctx.index()
  const item = index?.workItems.find((entry) => entry.workItemId === workItemId)
  const topic = index?.topics.find((entry) => entry.topicId === topicId)
  ctx.check('the work item is active in the index', item?.status === 'active', String(item?.status))
  const live = topic?.status === 'active' || topic?.status === 'idle'
  ctx.check('the routed topic is live in the index', live, String(topic?.status))
}

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runDefaultBaseline(ctx) {
  await useDefaultEnvironment(ctx.fixture)
  ctx.check('the fixture declares the default environment', ctx.fixture.environment === E2E_ENVIRONMENTS.default, String(ctx.fixture.environment))
  ctx.check('the fixture is checked out on main', readGitBranch(ctx.fixture.path) === 'main', readGitBranch(ctx.fixture.path))
  ctx.check('main is the only branch', JSON.stringify(readGitBranches(ctx.fixture.path)) === '["main"]', JSON.stringify(readGitBranches(ctx.fixture.path)))

  ctx.model.setHandler(({ role, prompt, toolResults }) => {
    if (role === 'topic') {
      if (toolResults.length > 0) return text('Step complete.')
      if (prompt.includes('cowork_work_item_create')) return tool('cowork_work_item_create', {})
      return text('Topic brief acknowledged.')
    }
    if (toolResults.length > 0) return text('Step complete.')
    if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
    if (prompt.includes('cowork_route')) {
      return tool('cowork_route', { intent: ROUTE_INTENT, brief: ROUTE_BRIEF })
    }
    if (prompt.includes('cowork_project_status')) return tool('cowork_project_status', {})
    return text('No scripted step matched this prompt.')
  })

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.promptForTool(masterId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  const initialized = await ctx.waitUntil('the project index names the master', async () => {
    const index = await ctx.index()
    return index?.masterSessionId === masterId ? index : undefined
  })
  ctx.check('the index starts with no topics', initialized.topics.length === 0, String(initialized.topics.length))

  const routed = await ctx.promptForTool(
    masterId,
    `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify({ intent: ROUTE_INTENT, brief: ROUTE_BRIEF })}`,
    'cowork_route',
  )
  const topicId = routed.payload?.topicId
  ctx.check('route created a topic in the default environment', routed.payload?.action === 'create' && typeof topicId === 'string' && topicId !== '', JSON.stringify(routed.payload?.action))
  ctx.check('the route prompted the new topic', routed.payload?.prompted === true, String(routed.payload?.prompted))
  await ctx.waitUntil('the routed topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === topicId && call.role === 'topic' && call.prompt.includes(ROUTE_BRIEF)))
  await ctx.client.waitIdle(topicId, {})

  const created = await ctx.promptForTool(
    topicId,
    'Call cowork_work_item_create exactly once with no arguments.',
    'cowork_work_item_create',
  )
  const workItemId = created.payload?.workItemId
  const clonePath = created.payload?.path
  // The tools resolve the repository through realpath; mkdtemp may hand back a
  // /var path that is the same directory through a different prefix.
  const clonePrefix = `${await realpath(ctx.fixture.path)}/.dsh-cowork/workitems/`
  ctx.check('work_item_create returned an id', typeof workItemId === 'string' && workItemId !== '', String(workItemId))
  ctx.check('the clone lives under the project work items', typeof clonePath === 'string' && clonePath.startsWith(clonePrefix), String(clonePath))
  ctx.check('the clone starts at the default environment HEAD', created.payload?.baseCommit === ctx.fixture.head, `${String(created.payload?.baseCommit)} vs ${ctx.fixture.head}`)
  ctx.check('the clone branch is the work-item branch', created.payload?.branch === `cowork/${workItemId}`, String(created.payload?.branch))
  ctx.check('the clone carries the fixture README', (await readText(`${clonePath}/README.md`))?.trim() === '# dsh-cowork E2E fixture', 'missing or changed')

  ctx.check('main did not move after the work-item clone', readGitHead(ctx.fixture.path, 'refs/heads/main') === ctx.fixture.mainRef, 'main moved')
  ctx.check('the project repository is clean', readGitStatus(ctx.fixture.path) === '', readGitStatus(ctx.fixture.path))

  const status = await ctx.promptForTool(masterId, 'Call cowork_project_status exactly once with no arguments.', 'cowork_project_status')
  ctx.check(
    'project_status lists the routed topic',
    status.payload?.topics?.some((topic) => topic.topicId === topicId),
    JSON.stringify(status.payload?.topics?.map((topic) => topic.topicId)),
  )
  await assertIndexState(ctx, topicId, workItemId)
}
