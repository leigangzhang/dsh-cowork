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
import { text, tool } from '../support/scripted-model.mjs'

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

/** @param {ReturnType<import('../support/context.mjs').createScenarioContext>} ctx */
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
  ctx.check('the turn recorded seven tool results', results.length === 7, String(results.length))

  const byName = results.map((result) => result.toolName)
  ctx.check(
    'the tool calls reached the real registry in order',
    JSON.stringify(byName) === JSON.stringify([
      'bash', 'bash', 'bash', 'cowork_wait', 'cowork_approval_list', 'cowork_approval_decide', 'cowork_approval_decide',
    ]),
    JSON.stringify(byName),
  )

  const sleepResult = results[0]
  ctx.check('the sleep command is refused', sleepResult?.isError === true, String(sleepResult?.isError))
  ctx.check('the refusal names the wait alternative', String(sleepResult?.text).includes('cowork_wait'), String(sleepResult?.text))

  const quoted = results[1]
  ctx.check('quoted sleep data is allowed through', quoted?.isError === false, String(quoted?.text))

  const rerun = results[2]
  ctx.check('a direct gh run rerun is refused', rerun?.isError === true, String(rerun?.isError))
  ctx.check('the rerun refusal names the counted subcommand', String(rerun?.text).includes('heavy:rerun'), String(rerun?.text))

  const waitPayload = payloadOf(results[3] ?? {})
  ctx.check('cowork_wait is registered and returns a bounded result', waitPayload?.ok === true, String(results[3]?.text))
  ctx.check('the wait ended as a timeout inside its bound', waitPayload?.state === 'timeout', String(results[3]?.text))
  ctx.check('the wait reported its budget', waitPayload?.timeoutMs === WAIT_TIMEOUT_MS, String(results[3]?.text))

  const listed = payloadOf(results[4] ?? {})
  ctx.check('the dispatcher can list the pending approval', listed?.ok === true && listed?.count === 1, String(results[4]?.text))
  ctx.check('the listed approval is the seeded row', listed?.approvals?.[0]?.id === APPROVAL_ID, String(results[4]?.text))

  const decided = payloadOf(results[5] ?? {})
  ctx.check('allow-once records the grant', decided?.ok === true && decided?.approval?.state === 'approved', String(results[5]?.text))

  const repeated = payloadOf(results[6] ?? {})
  ctx.check(
    'the same approval cannot be decided twice',
    repeated?.ok === false && repeated?.error?.code === 'approval/already-decided',
    String(results[6]?.text),
  )
}
