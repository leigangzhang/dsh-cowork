/**
 * E2E scenario `plan-restart`: plan state and cold-session handling survive a
 * real host restart.
 *
 * A running assignment is dispatched and moved to `running` with a progress
 * report. The host restarts on the same `DSH_HOME`; the restarted process has
 * no observed event time for the cold topic session, so the first wake-grace
 * tick must not read the restart as a silent idle and must not alert. The plan
 * projection and its branch mapping remain intact.
 */
import { readGitHead } from '../../../scripts/lib/fixture.mjs'
import {
  enablePlanRuntime,
  planScriptedHandler,
  preparePlanDispatch,
  probe,
  waitForPlanRuntime,
} from '../support/plan-probe.mjs'
import { text } from '../../../scripts/lib/scripted-model.mjs'

export const planRestartId = 'plan-restart'

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runPlanRestart(ctx) {
  await enablePlanRuntime(ctx)
  ctx.model.setHandler(planScriptedHandler(() => text('Topic acknowledged.')))
  const prepared = await preparePlanDispatch(ctx)
  ctx.check('the plan was imported', prepared.imported.planId !== null, JSON.stringify(prepared.imported.issues))
  ctx.check('the round dispatched the task', prepared.dispatched?.taskId === 'T1', JSON.stringify(prepared.round))
  const { topicId, sessionId } = prepared

  const progress = await probe(ctx, 'report', {
    caller: { topicId, sessionId },
    report: { kind: 'progress', taskId: 'T1', planRev: 1, body: 'working on it' },
  })
  ctx.check('the progress report was recorded', progress.ok === true, JSON.stringify(progress))
  const before = await probe(ctx, 'view')
  const taskBefore = before.tasks.find((task) => task.taskId === 'T1')
  const assignmentBefore = before.assignments.find((assignment) => assignment.taskId === 'T1')
  ctx.check(
    'the task and assignment are running before the restart',
    taskBefore?.status === 'running' && assignmentBefore?.state === 'running',
    JSON.stringify({ task: taskBefore?.status, assignment: assignmentBefore?.state }),
  )
  const mainBefore = readGitHead(ctx.fixture.path, 'main')

  const restarted = await ctx.restartHost()
  ctx.check('the restart printed a different origin', restarted.origin !== restarted.previousOrigin, `${restarted.previousOrigin} -> ${restarted.origin}`)
  await waitForPlanRuntime(ctx)

  const sessions = await probe(ctx, 'list-sessions')
  const cold = sessions.find((row) => row.sessionId === sessionId)
  ctx.check('the cold topic session is listed after the restart', cold !== undefined, sessions.map((row) => row.sessionId).join(','))
  ctx.check('the cold topic session has no observed event time', cold.lastEventAt === null, String(cold.lastEventAt))
  ctx.check('the cold topic session is not running', cold.running === false, String(cold.running))
  ctx.check('the cold topic session has no pending approval', cold.pendingApprovalSince === null, String(cold.pendingApprovalSince))

  const grace = await probe(ctx, 'tick')
  ctx.check('the first tick after the restart is a wake-grace dry-run', grace.dryRun === true && grace.resumed === true, JSON.stringify({ dryRun: grace.dryRun, resumed: grace.resumed }))
  ctx.check('the wake-grace tick finds no lost session or silent idle', grace.findings.length === 0, JSON.stringify(grace.findings))
  const settled = await probe(ctx, 'tick')
  ctx.check('the next tick is a real tick', settled.dryRun === false, String(settled.dryRun))
  ctx.check('the real tick finds nothing to alert', settled.findings.length === 0, JSON.stringify(settled.findings))

  const after = await probe(ctx, 'view')
  ctx.check(
    'the plan projection kept the active plan and running task',
    after.plans.find((plan) => plan.planId === prepared.imported.planId)?.status === 'active'
      && after.tasks.find((task) => task.taskId === 'T1')?.status === 'running',
    JSON.stringify({ plans: after.plans.map((plan) => plan.status), tasks: after.tasks.map((task) => task.status) }),
  )
  ctx.check('the restart wrote no alert inbox item', after.inbox.every((item) => item.kind !== 'alert'), JSON.stringify(after.inbox.map((item) => item.kind)))
  ctx.check('main did not move across the restart', readGitHead(ctx.fixture.path, 'main') === mainBefore, readGitHead(ctx.fixture.path, 'main'))
}
