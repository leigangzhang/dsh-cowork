/**
 * E2E scenario `plan-roundtrip`: the real host drives the plan layer from an
 * imported plan to a merged task on `main`.
 *
 * The scenario enables `Config.superAgent`, inserts the test-only probe plugin
 * and restarts the shared host, initializes a real project through the master
 * session, then calls the runtime service over the probe: import and approve a
 * plan, dispatch it (creating the topic clone and native session), commit in
 * the clone, report the done handoff, record a passing review and merge. The
 * assertions read the real git repository and the plan's event projection.
 */
import { join } from 'node:path'
import { commitFile, readGitHead } from '../support/fixture.mjs'
import { configureCloneIdentity, enablePlanRuntime, probe, runtimePlanDraft } from '../support/plan-probe.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const planRoundtripId = 'plan-roundtrip'

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runPlanRoundtrip(ctx) {
  await enablePlanRuntime(ctx)
  ctx.model.setHandler(({ role, prompt, toolResults }) => {
    if (role === 'topic') return text('Topic acknowledged.')
    if (toolResults.length > 0) return text('Step complete.')
    if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
    return text('No scripted step matched this prompt.')
  })

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  await ctx.promptForTool(master.sessionId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')

  const imported = await probe(ctx, 'import-plan', { draft: runtimePlanDraft() })
  ctx.check('the plan was imported', imported.planId !== null, JSON.stringify(imported.issues))
  await probe(ctx, 'approve-plan', { planId: imported.planId })
  const active = await probe(ctx, 'view')
  ctx.check('the plan is active before dispatch', active.plans[0]?.status === 'active', JSON.stringify(active.plans.map((plan) => plan.status)))

  const round = await probe(ctx, 'run-round')
  const dispatched = round.dispatched?.[0]
  ctx.check(
    'the round dispatched one task to a new topic',
    round.dispatched?.length === 1 && dispatched?.route === 'create' && dispatched?.taskId === 'T1',
    JSON.stringify(round),
  )
  const topicId = dispatched.topicId
  const sessionId = dispatched.sessionId
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === sessionId && call.role === 'topic'))
  await ctx.client.waitIdle(sessionId, {})

  const clone = join(ctx.fixture.path, '.dsh-cowork', 'topics', topicId)
  configureCloneIdentity(clone)
  const head = await commitFile(
    clone,
    'plan-e2e.txt',
    'plan runtime roundtrip',
    'feat: add the plan runtime roundtrip file',
  )
  ctx.check(
    'the topic commit landed on the topic branch',
    readGitHead(clone, `refs/heads/cowork/topic-${topicId}`) === head,
    readGitHead(clone, 'HEAD'),
  )
  const mainBefore = readGitHead(ctx.fixture.path, 'main')
  ctx.check('main is still at the fixture base before the merge', mainBefore !== head, mainBefore)

  const reported = await probe(ctx, 'report', {
    caller: { topicId, sessionId },
    report: {
      kind: 'done',
      taskId: 'T1',
      planRev: 1,
      body: 'done',
      handoff: {
        summary: 'plan runtime roundtrip',
        head,
        changedPaths: ['plan-e2e.txt'],
        commands: [{ command: 'npm run check', exitCode: 0 }],
        openQuestions: [],
        outputs: [],
      },
    },
  })
  ctx.check('the done handoff moved the task to review', reported.ok === true && reported.taskStatus === 'in_review', JSON.stringify(reported))

  await probe(ctx, 'review', { taskId: 'T1', verdict: 'pass', note: 'looks good' })
  const reviewed = await probe(ctx, 'view')
  ctx.check(
    'the passing review leaves the task merge-ready',
    reviewed.tasks.find((task) => task.taskId === 'T1')?.status === 'merge_ready',
    JSON.stringify(reviewed.tasks.map((task) => task.status)),
  )

  const merged = await probe(ctx, 'merge', { taskId: 'T1' })
  ctx.check('the merge succeeded', merged.status === 'merged' && typeof merged.commit === 'string', JSON.stringify(merged))
  ctx.check('main advanced to the merge commit', readGitHead(ctx.fixture.path, 'main') === merged.commit, readGitHead(ctx.fixture.path, 'main'))
  const finalView = await probe(ctx, 'view')
  ctx.check(
    'the merged task is done and its assignment released',
    finalView.tasks.find((task) => task.taskId === 'T1')?.status === 'done'
      && finalView.assignments.every((assignment) => assignment.state === 'released'),
    JSON.stringify(finalView.tasks.map((task) => task.status)),
  )
  ctx.check(
    'the topic clone branch still points at the reviewed head',
    readGitHead(clone, `refs/heads/cowork/topic-${topicId}`) === head,
    readGitHead(clone, `refs/heads/cowork/topic-${topicId}`),
  )
}
