/**
 * E2E scenario `plan-approval-alert`: a session waiting on a real host approval
 * becomes an inbox alert after the approval grace line.
 *
 * The topic session reports progress, then asks the host bash tool for a sandbox
 * escalation wider than the standing workspace-write mode (the installed
 * default) while the probe plugin holds every approval request pending. The
 * runtime tick runs at a future `now` seam: the first tick is the wake-grace
 * dry-run, the second is a real tick four minutes past the pending approval and
 * must create the `审批挂起` alert without changing the running task's state.
 */
import { enablePlanRuntime, probe, runtimePlanDraft } from '../support/plan-probe.mjs'
import { text, tool } from '../support/scripted-model.mjs'

export const planApprovalAlertId = 'plan-approval-alert'

/** Four minutes past the host's pending-approval timestamp. */
function afterApprovalGrace(pendingSince) {
  return new Date(Date.parse(pendingSince) + 4 * 60_000).toISOString()
}

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
export async function runPlanApprovalAlert(ctx) {
  await enablePlanRuntime(ctx)
  ctx.model.setHandler(({ role, prompt, toolResults }) => {
    if (role === 'topic') {
      if (toolResults.length > 0) return text('Approval request finished.')
      if (prompt.includes('Request the sandbox escalation')) {
        return tool('bash', {
          command: 'echo plan-approval-alert',
          description: 'Request a sandbox escalation the probe holds pending',
          sandbox_permissions: 'danger-full-access',
          justification: 'The plan approval-alert scenario needs a real host approval request.',
        })
      }
      return text('Topic acknowledged.')
    }
    if (toolResults.length > 0) return text('Step complete.')
    if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
    return text('No scripted step matched this prompt.')
  })

  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  await ctx.promptForTool(master.sessionId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')

  const imported = await probe(ctx, 'import-plan', { draft: runtimePlanDraft() })
  ctx.check('the plan was imported', imported.planId !== null, JSON.stringify(imported.issues))
  await probe(ctx, 'approve-plan', { planId: imported.planId })
  const round = await probe(ctx, 'run-round')
  const dispatched = round.dispatched?.[0]
  ctx.check('the round dispatched the task', dispatched?.taskId === 'T1', JSON.stringify(round))
  const topicId = dispatched.topicId
  const sessionId = dispatched.sessionId
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === sessionId && call.role === 'topic'))
  await ctx.client.waitIdle(sessionId, {})
  const progress = await probe(ctx, 'report', {
    caller: { topicId, sessionId },
    report: { kind: 'progress', taskId: 'T1', planRev: 1, body: 'working on the task' },
  })
  ctx.check(
    'the progress report moved the task to running',
    progress.ok === true && progress.taskStatus === 'running',
    JSON.stringify(progress),
  )
  await ctx.client.prompt(sessionId, 'Request the sandbox escalation with the bash tool now.')
  const pending = await ctx.waitUntil('the topic session to wait for approval', async () => {
    const sessions = await probe(ctx, 'list-sessions')
    const row = sessions.find((session) => session.sessionId === sessionId)
    return row?.pendingApprovalSince ? row : undefined
  })
  ctx.check('the host approval is folded as pending', pending.pendingApprovalSince !== null, String(pending.pendingApprovalSince))

  const future = afterApprovalGrace(pending.pendingApprovalSince)
  const grace = await probe(ctx, 'tick', { options: { now: future } })
  ctx.check('the first tick with a pending approval is the grace dry-run', grace.dryRun === true && grace.resumed === true, JSON.stringify({ dryRun: grace.dryRun, resumed: grace.resumed }))
  const later = new Date(Date.parse(future) + 10_000).toISOString()
  const tick = await probe(ctx, 'tick', { options: { now: later } })
  ctx.check('the real tick finds the approval pending', tick.findings.some((finding) => finding.kind === 'approval_pending' && finding.action === 'alert'), JSON.stringify(tick.findings))
  const view = await probe(ctx, 'view')
  const alert = view.inbox.find((item) => item.kind === 'alert' && item.title.includes('审批挂起'))
  ctx.check('the real tick wrote the approval alert inbox item', alert !== undefined, JSON.stringify(view.inbox.map((item) => item.title)))
  ctx.check('the approval alert names the waiting session', alert.sessionId === sessionId, String(alert.sessionId))
  ctx.check(
    'the waiting task stays running',
    view.tasks.find((task) => task.taskId === 'T1')?.status === 'running',
    JSON.stringify(view.tasks.map((task) => task.status)),
  )
}
