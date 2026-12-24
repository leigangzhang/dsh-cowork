/**
 * E2E scenario `runtime-context`: every step of a real session carries the
 * cowork runtime-context line, and the second request sees the usage the first
 * response reported.
 *
 * The plugin registers the contribution on the host's `systemPrompt.context`
 * registry; the host materializes it as a user-role snapshot before each
 * request. The scenario renames a real session so the stage id has its
 * production source (the session title), reports a provider usage on the first
 * scripted response, and asserts the line the scripted provider actually
 * received: the session id, `阶段 K5`, both configured limits, an explicitly
 * unknown first sample, and a numeric handoff warning on the second request.
 */

import { text, tool } from '../../../scripts/lib/scripted-model.mjs'

export const runtimeContextId = 'runtime-context'

/** The title the dispatcher sets through `sessionController.rename`; its token is the stage id. */
const SESSION_TITLE = 'K5 运行时上下文与上限 hook (V0.5)'

/** One reported prompt size above the 300,000 handoff line, below the 400,000 stop line. */
const FIRST_SAMPLE_TOKENS = 305_000

/** The prompt the scripted session receives; the handler ignores its wording. */
const PROMPT = 'Read the project status once, then stop.'

/**
 * The scripted reply for one request of the measured session.
 *
 * The first response reports a prompt size above the handoff line; the second
 * one ends the turn. The handler branches on recorded tool results, not the
 * prompt, because the runtime snapshot itself is the newest user text.
 *
 * @param {{ sessionId: string, toolResults: object[] }} request Recorded request.
 * @param {string} masterId Measured session id; any other session is not scripted.
 * @returns {{ text: string, usage?: object } | { tool: { name: string, input: object }, usage?: object }} The reply.
 */
function scriptedReply(request, masterId) {
  if (request.sessionId !== masterId) return text('The runtime-context scenario expects one session.')
  if (request.toolResults.length > 0) {
    return text('Runtime context observed.', { inputTokens: FIRST_SAMPLE_TOKENS + 1_000 })
  }
  return tool('cowork_project_status', {}, { inputTokens: FIRST_SAMPLE_TOKENS })
}

/** @param {ReturnType<import('../../../scripts/lib/context.mjs').createScenarioContext>} ctx */
export async function runRuntimeContext(ctx) {
  const master = await ctx.client.createSession({ cwd: ctx.fixture.path, agentPreset: 'cowork-master' })
  const masterId = master.sessionId
  await ctx.client.rename(masterId, SESSION_TITLE)
  ctx.model.setHandler((request) => scriptedReply(request, masterId))

  const before = await ctx.client.sessionState(masterId)
  await ctx.client.prompt(masterId, PROMPT)
  await ctx.client.waitIdle(masterId, { afterUpdatedAt: before?.updatedAt })

  const calls = ctx.model.calls.filter((call) => call.sessionId === masterId && call.runtimeContext !== '')
  ctx.check('the real session made two measured requests', calls.length >= 2, String(calls.length))
  const firstLine = String(calls[0]?.runtimeContext ?? '')
  const secondLine = String(calls[1]?.runtimeContext ?? '')

  ctx.check('the runtime context line names the session', firstLine.includes(`会话 ${masterId}`), firstLine)
  ctx.check('the session title supplies the stage id', firstLine.includes('阶段 K5'), firstLine)
  ctx.check(
    'the first request names both configured limits',
    firstLine.includes('交接线 300,000') && firstLine.includes('停止线 400,000'),
    firstLine,
  )
  ctx.check('the first request reports the sample as unknown', firstLine.includes('已用上下文 未知'), firstLine)
  ctx.check(
    'the second request sees the reported sample and the handoff warning',
    secondLine.includes('已用上下文 ') && !secondLine.includes('未知') && secondLine.includes('已过交接线'),
    secondLine,
  )
  ctx.check(
    'the sample changed between the two requests',
    secondLine !== firstLine && secondLine.includes(`会话 ${masterId}`),
    `${firstLine.split('。')[0]} -> ${secondLine.split('。')[0]}`,
  )
}
