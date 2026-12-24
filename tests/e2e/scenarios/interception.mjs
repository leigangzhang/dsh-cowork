/**
 * E2E scenario `interception`: the real host pipeline applies the K6
 * execution-point rules to a topic-preset session.
 *
 * The scripted model drives one turn through seven tool calls:
 *
 * 1. `sleep 60; gh run view 123` is refused by the tool guard;
 * 2. `echo "sleep 60"` is allowed, proving quoted data is not a sleep command;
 * 3. a direct `gh run rerun 123` is refused and points at `gates heavy:rerun`;
 * 4. `cowork_wait` blocks for one second and returns its bounded timeout;
 * 5. `cowork_approval_list` reads a pending row the fixture seeded;
 * 6. `cowork_approval_decide` allows it once;
 * 7. the same decision again is refused as already decided.
 *
 * The assertions read the tool results the real agent loop recorded, so this
 * proves registration and enforcement in a live session, not the pure rules.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

export const interceptionId = 'interception'

/** The one prompt the session receives; the handler ignores its wording. */
const PROMPT = 'Run the execution-point interception checks, then stop.'

/** The fixture approval row; its id is what the scripted dispatcher decides. */
const APPROVAL_ID = 'appr-e2e'

/** The bounded wait budget; the real host waits this long once. */
const WAIT_TIMEOUT_MS = 1_000

/** Seed the pending approval the dispatcher will decide. */
async function seedApproval(repoPath) {
  const directory = join(repoPath, '.dsh-cowork', 'gates')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'approvals.json'), `${JSON.stringify({
    formatVersion: 1,
    requests: [{
      id: APPROVAL_ID,
      action: 'heavy-rerun:123',
      toolName: 'bash',
      argumentsHash: 'a'.repeat(64),
      state: 'pending',
      requestedAt: '2026-12-07T10:00:00.000Z',
      requestedBy: 'gates:heavy:rerun',
      reason: 'second rerun of run 123',
    }],
  }, null, 2)}\n`)
}

/** The tool calls one scripted turn issues, in order. */
function nextReply(step, sessionId) {
  switch (step) {
    case 0:
      return tool('bash', { command: 'sleep 60; gh run view 123', description: 'Wait for the run then view it' })
    case 1:
      return tool('bash', { command: 'echo "sleep 60"', description: 'Print the literal sleep text' })
    case 2:
      return tool('bash', { command: 'gh run rerun 123', description: 'Rerun the heavy run directly' })
    case 3:
      return tool('cowork_wait', {
        target: 'session-event',
        sessionId,
        event: 'cowork/never',
        timeoutMs: WAIT_TIMEOUT_MS,
      })
    case 4:
      return tool('cowork_approval_list', { state: 'pending' })
    case 5:
      return tool('cowork_approval_decide', { requestId: APPROVAL_ID, decision: 'allow-once' })
    case 6:
      return tool('cowork_approval_decide', { requestId: APPROVAL_ID, decision: 'allow-once' })
    default:
      return text('Interception checks finished.', { inputTokens: 1_000 })
  }
}

/** Every tool result the turn recorded, one row per tool call. */
function toolResultsOf(calls) {
  return calls.flatMap((call) => call.toolResults)
}

/** Parse one recorded tool result's JSON payload. */
function payloadOf(result) {
  try {
    return JSON.parse(result.text)
  } catch {
    return undefined
  }
}

/** Assert the tool calls reached the registry in the scripted order. */
function checkToolOrder(ctx, results) {
  ctx.check('the turn recorded seven tool results', results.length === 7, String(results.length))
  const names = results.map((result) => result.toolName)
  ctx.check(
    'the tool calls reached the real registry in order',
    JSON.stringify(names) === JSON.stringify([
      'bash', 'bash', 'bash', 'cowork_wait', 'cowork_approval_list', 'cowork_approval_decide', 'cowork_approval_decide',
    ]),
    JSON.stringify(names),
  )
}

/** The refused sleep outcome. */
function checkSleepRefused(ctx, result) {
  ctx.check('the sleep command is refused', result?.isError === true, String(result?.text))
  ctx.check('the refusal names the wait alternative', String(result?.text).includes('cowork_wait'), String(result?.text))
}

/** The allowed quoted-sleep outcome. */
function checkQuotedAllowed(ctx, result) {
  ctx.check('quoted sleep data is allowed through', result?.isError === false, String(result?.text))
}

/** The refused direct-rerun outcome. */
function checkRerunRefused(ctx, result) {
  ctx.check('a direct gh run rerun is refused', result?.isError === true, String(result?.text))
  ctx.check('the rerun refusal names the counted subcommand', String(result?.text).includes('heavy:rerun'), String(result?.text))
}

/** Assert the three shell outcomes: refused sleep, allowed quoted data, refused direct rerun. */
function checkShellRules(ctx, results) {
  checkSleepRefused(ctx, results[0])
  checkQuotedAllowed(ctx, results[1])
  checkRerunRefused(ctx, results[2])
}

/** Assert the bounded wait result. */
function checkWait(ctx, result) {
  const payload = payloadOf(result)
  ctx.check('cowork_wait is registered and returns a bounded result', payload?.ok === true, String(result?.text))
  ctx.check('the wait ended as a timeout inside its bound', payload?.state === 'timeout', String(result?.text))
  ctx.check('the wait reported its budget', payload?.timeoutMs === WAIT_TIMEOUT_MS, String(result?.text))
}

/** The list half of the dispatcher protocol. */
function checkApprovalList(ctx, result) {
  const listed = payloadOf(result)
  ctx.check('the dispatcher can list the pending approval', listed?.ok === true && listed?.count === 1, String(result?.text))
  ctx.check('the listed approval is the seeded row', listed?.approvals?.[0]?.id === APPROVAL_ID, String(result?.text))
}

/** The decision half of the dispatcher protocol. */
function checkApprovalDecision(ctx, result) {
  const decided = payloadOf(result)
  ctx.check('allow-once records the grant', decided?.ok === true && decided?.approval?.state === 'approved', String(result?.text))
}

/** The one-use half of the dispatcher protocol. */
function checkApprovalReuse(ctx, result) {
  const repeated = payloadOf(result)
  ctx.check(
    'the same approval cannot be decided twice',
    repeated?.ok === false && repeated?.error?.code === 'approval/already-decided',
    String(result?.text),
  )
}

/** Assert the list/decide/repeat approval results. */
function checkApprovals(ctx, listResult, decideResult, repeatedResult) {
  checkApprovalList(ctx, listResult)
  checkApprovalDecision(ctx, decideResult)
  checkApprovalReuse(ctx, repeatedResult)
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runInterception(ctx) {
  await seedApproval(ctx.fixture.path)
  const session = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-topic' })
  const sessionId = session.sessionId
  let step = 0
  ctx.model.setHandler((request) => {
    if (request.sessionId !== sessionId) return text('The interception scenario expects one session.')
    const reply = nextReply(step, sessionId)
    step += 1
    return reply
  })

  const before = await ctx.client.sessionState(sessionId)
  const sinceIndex = ctx.model.calls.length
  await ctx.client.prompt(sessionId, PROMPT)
  await ctx.client.waitIdle(sessionId, { afterUpdatedAt: before?.updatedAt })

  const calls = ctx.model.calls.slice(sinceIndex).filter((call) => call.sessionId === sessionId)
  const results = toolResultsOf(calls)
  checkToolOrder(ctx, results)
  checkShellRules(ctx, results)
  checkWait(ctx, results[3])
  checkApprovals(ctx, results[4], results[5], results[6])
}
