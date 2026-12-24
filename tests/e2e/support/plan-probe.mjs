/**
 * Helpers the plan E2E scenarios share.
 *
 * `enablePlanRuntime` edits the throwaway profile patch to turn on
 * `Config.superAgent`, point the plugin's repository at this scenario's fixture
 * and insert the test-only loopback probe, then restarts the host so the new
 * composition mounts. `probe` calls that route with the current host cookie.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

const PROBE_PLUGIN = fileURLToPath(new URL('./plan-probe-plugin.mjs', import.meta.url))

export async function enablePlanRuntime(ctx) {
  const patchPath = join(ctx.host.tempRoot, 'profile-patch.yml')
  let text = readFileSync(patchPath, 'utf8')
  text = text.replace(/^    repoPath: .*$/mu, `    repoPath: ${JSON.stringify(ctx.fixture.path)}`)
  if (!/^    superAgent: /mu.test(text)) {
    text = text.replace(/^    enableDevRoutes: .*$/mu, (line) => `${line}\n    superAgent: true`)
  }
  if (!text.includes('cowork-plan-probe')) {
    text += `\n- insert:\n    - id: cowork-plan-probe\n      name: ${JSON.stringify(PROBE_PLUGIN)}\n`
  }
  writeFileSync(patchPath, text)
  await ctx.restartHost()
}

export async function probe(ctx, action, args = {}) {
  const response = await fetch(`${ctx.host.origin}/dsh-cowork/e2e-plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ctx.host.cookie },
    body: JSON.stringify({ action, args }),
  })
  const payload = await response.json().catch(() => undefined)
  if (!response.ok || payload?.ok !== true) {
    throw new Error(`plan probe ${action} failed (${String(response.status)}): ${payload?.error?.message ?? 'invalid response'}`)
  }
  return payload.result
}

/** Wait until the plugin's plan runtime service answers after a restart. */
export async function waitForPlanRuntime(ctx) {
  await ctx.waitUntil('the plan runtime service', async () => {
    try {
      return await probe(ctx, 'view')
    } catch {
      return undefined
    }
  })
}

/** The one plan draft the roundtrip and restart scenarios dispatch. */
export function runtimePlanDraft() {
  return {
    goal: 'Prove the plan runtime roundtrip',
    features: [{ featureId: 'F1', title: 'Plan runtime roundtrip', dependsOn: [], ownedScope: ['plan-e2e.txt'] }],
    tasks: [{
      taskId: 'T1',
      featureId: 'F1',
      title: 'Write the plan E2E file',
      dependsOn: [],
      contract: {
        objective: 'Add plan-e2e.txt',
        acceptance: ['the file exists'],
        inScope: ['plan-e2e.txt'],
        outOfScope: [],
        inputs: [],
        outputs: [],
        estimate: { size: 'S', tokens: 1_000 },
        risk: 'low',
        affinity: { featureId: null, topicId: null },
        reviewPolicy: 'independent',
      },
    }],
  }
}

/** The scripted master turn shared by the plan scenarios; each one supplies its topic turn. */
export function planScriptedHandler(topicReply) {
  return ({ role, prompt, toolResults }) => {
    if (role === 'topic') return topicReply({ prompt, toolResults })
    if (toolResults.length > 0) return text('Step complete.')
    if (prompt.includes('cowork_project_init')) return tool('cowork_project_init', {})
    return text('No scripted step matched this prompt.')
  }
}

/** Create the master session and initialize the project through its real tool. */
export async function initPlanMaster(ctx) {
  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  await ctx.promptForTool(master.sessionId, 'Call cowork_project_init exactly once with no arguments.', 'cowork_project_init')
  return master.sessionId
}

/** Import the shared plan draft through the runtime service. */
export function importPlanDraft(ctx) {
  return probe(ctx, 'import-plan', { draft: runtimePlanDraft() })
}

/** Approve one plan through the runtime service. */
export async function approvePlan(ctx, planId) {
  await probe(ctx, 'approve-plan', { planId })
}

/** Wait for the native topic session to finish its brief turn. */
async function waitTopicBrief(ctx, sessionId) {
  await ctx.waitUntil('the topic brief turn', () =>
    ctx.model.calls.find((call) => call.sessionId === sessionId && call.role === 'topic'))
  await ctx.client.waitIdle(sessionId, {})
}

/** Run one dispatch round, wait for the new topic brief, and return its facts. */
export async function dispatchPlanRound(ctx) {
  const round = await probe(ctx, 'run-round')
  const dispatched = round.dispatched?.[0]
  if (dispatched !== undefined) await waitTopicBrief(ctx, dispatched.sessionId)
  return { round, dispatched, topicId: dispatched?.topicId, sessionId: dispatched?.sessionId }
}

/** Initialize the master, import and approve the draft, then dispatch and await the topic. */
export async function preparePlanDispatch(ctx) {
  await initPlanMaster(ctx)
  const imported = await importPlanDraft(ctx)
  await approvePlan(ctx, imported.planId)
  const dispatchedRound = await dispatchPlanRound(ctx)
  return { imported, ...dispatchedRound }
}

/** Give one freshly cloned topic repository the fixture's commit identity. */
export function configureCloneIdentity(repositoryPath) {
  const git = (args) => {
    // execFileSync is synchronous by design here: the harness thread is already
    // between scenario steps and commits the fixture before reporting the head.
    return execFileSync('git', args, { cwd: repositoryPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  git(['config', 'user.email', 'e2e@dsh-cowork.invalid'])
  git(['config', 'user.name', 'dsh-cowork e2e'])
  return repositoryPath
}
