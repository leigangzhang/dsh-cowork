/**
 * Behavior tests for the pure context-cap rules.
 *
 * The subject is the contract the model and the tool guard read: the level one
 * usage sample falls into, the one-line runtime context (always the session id,
 * stage, sample, and both limits), the protected-action classifier, and the
 * denial text. No host is involved, so the exact boundaries are cheap to pin.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BASH_TOOL_NAME,
  REVIEW_DISPATCH_TOOL_NAME,
  contextCapDenial,
  contextLevel,
  extractStageId,
  formatTokens,
  isDispatcherExecutionTitle,
  protectedActionOf,
  runtimeContextLine,
  selectContextLimits,
} from '../../../src/domains/context/context-cap.ts'

const LIMITS = Object.freeze({ handoffTokens: 300_000, stopTokens: 400_000 })
const DISPATCHER_EXECUTION_LIMITS = Object.freeze({ handoffTokens: 450_000, stopTokens: 500_000 })

/** The line for one sample, with a fixed session and stage unless overridden. */
function line(usedTokens, overrides = {}) {
  return runtimeContextLine({
    sessionId: 'session-abc',
    stageId: 'K5',
    usedTokens,
    limits: LIMITS,
    ...overrides,
  })
}

test('formatTokens groups thousands without the process locale', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(300_000), '300,000')
  assert.equal(formatTokens(412_345), '412,345')
  assert.equal(formatTokens(1_234_567_890), '1,234,567,890')
})

test('a sample below 300,000 is normal and the line says so', () => {
  assert.equal(contextLevel(299_999, LIMITS), 'normal')
  assert.equal(contextLevel(0, LIMITS), 'normal')
  assert.equal(contextLevel(undefined, LIMITS), 'normal')
  const text = line(299_999)
  assert.match(text, /^【cowork:runtime-context】/u)
  assert.match(text, /会话 session-abc/u)
  assert.match(text, /阶段 K5/u)
  assert.match(text, /已用上下文 299,999 tokens/u)
  assert.match(text, /交接线 300,000/u)
  assert.match(text, /停止线 400,000/u)
  assert.match(text, /未到交接线/u)
  assert.doesNotMatch(text, /先写交接/u)
})

test('the handoff line at exactly 300,000 warns and still reports the limits', () => {
  assert.equal(contextLevel(300_000, LIMITS), 'handoff')
  assert.equal(contextLevel(399_999, LIMITS), 'handoff')
  const text = line(300_000)
  assert.match(text, /已用上下文 300,000 tokens/u)
  assert.match(text, /已过交接线/u)
  assert.match(text, /先写交接/u)
  assert.match(text, /换新会话/u)
  assert.match(text, /git push、gh pr create 与派评审会被拒绝/u)
  assert.doesNotMatch(text, /已过停止线/u)
  const nearStop = line(399_999)
  assert.match(nearStop, /已过交接线/u)
  assert.doesNotMatch(nearStop, /已过停止线/u)
})

test('the stop line at exactly 400,000 reports that the three actions are refused', () => {
  assert.equal(contextLevel(400_000, LIMITS), 'stop')
  assert.equal(contextLevel(900_000, LIMITS), 'stop')
  const text = line(400_000)
  assert.match(text, /已用上下文 400,000 tokens/u)
  assert.match(text, /已过停止线/u)
  assert.match(text, /git push、gh pr create 与派评审会被拒绝/u)
})

test('an unknown sample is named as unknown instead of guessed', () => {
  const text = line(undefined)
  assert.match(text, /已用上下文 未知（宿主未上报）/u)
  assert.match(text, /未到交接线/u)
})

test('a missing stage is named as unset instead of invented', () => {
  const text = line(10, { stageId: undefined })
  assert.match(text, /阶段 未设置（会话标题里没有阶段 id）/u)
})

test('session ids are flattened and bounded, so one field cannot forge the next', () => {
  const text = line(10, { sessionId: 'bad\nid\u0000 session-x' })
  assert.equal(text.split('\n').length, 1)
  assert.doesNotMatch(text, /\u0000/u)
  assert.match(text, /会话 bad id session-x/u)
  const long = line(10, { sessionId: 'session-' + 'a'.repeat(200) })
  assert.match(long, new RegExp(`会话 session-${'a'.repeat(100)}`, 'u'))
  assert.doesNotMatch(long, new RegExp('a'.repeat(130), 'u'))
})

test('a long session id is cut at exactly the 120-character bound', () => {
  const text = line(10, { sessionId: 'session-' + 'a'.repeat(200) })
  // 120 characters total, so the id keeps 112 `a`s and no more.
  assert.match(text, new RegExp(`会话 session-${'a'.repeat(112)}`, 'u'))
  assert.doesNotMatch(text, new RegExp('a'.repeat(113), 'u'))
})

test('extractStageId reads the stage-shaped token and rejects version shapes', () => {
  assert.equal(extractStageId('K5 运行时上下文与上限 hook'), 'K5')
  assert.equal(extractStageId('实现 S2 heavy 修复'), 'S2')
  assert.equal(extractStageId('C6 验收'), 'C6')
  assert.equal(extractStageId('V0.5 K5'), 'K5')
  assert.equal(extractStageId('V0.5 only'), undefined)
  assert.equal(extractStageId('runtime context'), undefined)
  assert.equal(extractStageId(''), undefined)
  assert.equal(extractStageId(undefined), undefined)
})

test('the 【执行】 title marker selects the larger pair and nothing else does', () => {
  assert.equal(isDispatcherExecutionTitle('【执行】C2 fallow 进门禁图 (V0.5)'), true)
  assert.equal(isDispatcherExecutionTitle('C2 fallow 进门禁图 (V0.5)'), false)
  assert.equal(isDispatcherExecutionTitle(''), false)
  assert.equal(isDispatcherExecutionTitle(undefined), false)
  assert.equal(selectContextLimits(true, LIMITS, DISPATCHER_EXECUTION_LIMITS), DISPATCHER_EXECUTION_LIMITS)
  assert.equal(selectContextLimits(false, LIMITS, DISPATCHER_EXECUTION_LIMITS), LIMITS)
  const limits = selectContextLimits(true, LIMITS, DISPATCHER_EXECUTION_LIMITS)
  assert.equal(contextLevel(449_999, limits), 'normal')
  assert.equal(contextLevel(450_000, limits), 'handoff')
  assert.equal(contextLevel(499_999, limits), 'handoff')
  assert.equal(contextLevel(500_000, limits), 'stop')
  // The marker and the stage id live in the same title and are read separately.
  const title = '【执行】C2 fallow 进门禁图 (V0.5)'
  assert.equal(extractStageId(title), 'C2')
  const text = line(460_000, { stageId: extractStageId(title), limits })
  assert.match(text, /阶段 C2/u)
  assert.match(text, /交接线 450,000 · 停止线 500,000/u)
  assert.match(text, /已过交接线/u)
})

test('a git push in any shell segment is the push action', () => {
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git push origin main' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git -C /repo push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git -C "/repo with space" push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git --git-dir=/repo/.git push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git --git-dir /repo/.git push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git --work-tree /repo push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git -c user.name=e2e push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'cd repo && git push -u origin x' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'gh pr checks 1 && git push' }), 'push')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'git status # note\ngit push' }), 'push')
})

test('a gh pr create is the pull-request action, with or without flags', () => {
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'gh pr create' }), 'pull-request')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'gh pr create --fill --base main' }), 'pull-request')
  assert.equal(protectedActionOf(BASH_TOOL_NAME, { command: 'cd repo; gh pr create --title x' }), 'pull-request')
})

test('a review dispatch is the review action', () => {
  assert.equal(protectedActionOf(REVIEW_DISPATCH_TOOL_NAME, {}), 'review')
  assert.equal(protectedActionOf(REVIEW_DISPATCH_TOOL_NAME, undefined), 'review')
})

test('other tools, other commands, and quoted data are not protected', () => {
  assert.equal(protectedActionOf('cowork_topic_report', { command: 'git push' }), null)
  assert.equal(protectedActionOf('bash', { command: 'git status' }), null)
  assert.equal(protectedActionOf('bash', { command: 'git commit -m "push the fix"' }), null)
  assert.equal(protectedActionOf('bash', { command: "git commit -m 'gh pr create'" }), null)
  assert.equal(protectedActionOf('bash', { command: 'gh pr view 12' }), null)
  // A branch named `push` is a checkout, not the protected subcommand.
  assert.equal(protectedActionOf('bash', { command: 'git checkout push' }), null)
  assert.equal(protectedActionOf('bash', { command: 'git -C /repo merge push' }), null)
  // Shell comments are data, and a comment can hide the rest of its line.
  assert.equal(protectedActionOf('bash', { command: 'git commit -m "x" # push later' }), null)
  assert.equal(protectedActionOf('bash', { command: 'git status # note; git push' }), null)
  assert.equal(protectedActionOf('bash', {}), null)
  assert.equal(protectedActionOf('bash', { command: 42 }), null)
  assert.equal(protectedActionOf('bash', null), null)
})

test('the denial names the sample, the limit, the action, and the handoff alternative', () => {
  const reason = contextCapDenial('push', { usedTokens: 412_345, limits: LIMITS })
  assert.match(reason, /^【cowork:context-cap】/u)
  assert.match(reason, /已到停止线 400,000/u)
  assert.match(reason, /当前 412,345 tokens/u)
  assert.match(reason, /git push 被拒绝/u)
  assert.match(reason, /先写交接/u)
  assert.match(reason, /换新会话后重试/u)
  assert.match(reason, /本会话不会放行/u)
  assert.match(contextCapDenial('pull-request', { usedTokens: 400_000, limits: LIMITS }), /gh pr create 被拒绝/u)
  assert.match(contextCapDenial('review', { usedTokens: 400_000, limits: LIMITS }), /派评审（cowork_review_request） 被拒绝/u)
})

test('the limit values come from the injected configuration, not from a module default', () => {
  const custom = { handoffTokens: 10, stopTokens: 20 }
  assert.equal(contextLevel(9, custom), 'normal')
  assert.equal(contextLevel(10, custom), 'handoff')
  assert.equal(contextLevel(20, custom), 'stop')
  assert.match(line(10, { limits: custom }), /交接线 10 · 停止线 20/u)
})
