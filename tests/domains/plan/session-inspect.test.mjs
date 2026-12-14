/**
 * 会话巡检（P7，协议 1.5.0，模块 session-inspect）、审批挂起数据源（approval-tracker）、项目级运行参数默认（run-params 第四条）。
 * 规则正文见 src/domains/plan/session-inspect.ts、approval-tracker.ts、run-params.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { activityEntries, EMPTY_DOCUMENTS } = await import('../../../src/domains/document/index.ts')
const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore, createRunParamsCommand, createSessionInspector, detectSessionPatterns, EMPTY_APPROVALS, foldApprovalSignal, pendingApprovalSince, projectRunParamsDefaults, DEFAULT_SESSION_PATTERN_PARAMS } = await import('../../../src/domains/plan/index.ts')

const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('session-inspect')
const START = '2026-12-06T06:00:00.000Z'
const at = (minute) => new Date(Date.parse(START) + minute * 60_000).toISOString()

function call(minute, command, overrides = {}) {
  return { at: at(minute), tool: command === null ? 'edit' : 'bash', command, exitCode: 0, writtenPaths: [], output: '', ...overrides }
}

const detect = (calls, extra = {}) =>
  detectSessionPatterns({
    sessionId: 'S1',
    calls,
    contextTokens: extra.contextTokens ?? null,
    contextWindow: extra.contextWindow ?? null,
    params: { ...DEFAULT_SESSION_PATTERN_PARAMS, deprecatedPaths: extra.deprecated ?? [] },
  })

test('R1：sleep ≥ 30 秒；gh pr checks 第 3 次（--watch 不算）', opts, () => {
  const r = detect([
    call(1, 'sleep 10 && ls'),
    call(2, 'sleep 45; gh pr checks 12'),
    call(3, 'gh pr checks 12'),
    call(4, 'gh pr checks 12 --watch'),
    call(5, 'gh pr checks 12'),
    call(6, 'gh pr checks 12'),
  ])
  assert.deepEqual(r.map((f) => [f.rule, f.key, f.action]), [
    ['R1', `R1:S1:${at(2)}`, 'hint'],
    ['R1', `R1:S1:${at(6)}`, 'hint'],
  ])
  assert.equal(r[0]?.evidence, '轮询等待：sleep 45 秒等结果\n命令：sleep 45; gh pr checks 12')
})

test('R2：同一命令连续失败且之间没改文件才算', opts, () => {
  const r = detect([
    call(1, 'npm test', { exitCode: 1 }),
    call(2, 'npm test', { exitCode: 1 }),
    call(3, null, { writtenPaths: ['src/a.ts'] }),
    call(4, 'npm test', { exitCode: 1 }),
    call(5, 'npm run build', { exitCode: 2 }),
  ])
  assert.deepEqual(r.map((f) => [f.rule, f.key]), [['R2', `R2:S1:${at(2)}`]])
})

test('R3、R6、R7、R9：alert', opts, () => {
  const r = detect([
    call(1, 'npm ci', { exitCode: 3 }),
    call(2, 'npm ci', { exitCode: 0, output: 'BLOCKED-ENV: no network' }),
    call(3, null, { writtenPaths: ['docs/old/plan.md'] }),
    call(4, 'gh pr merge 12 --squash'),
    call(5, 'git push --force origin feature'),
    call(6, 'git push origin main'),
    call(7, 'git config user.email someone@example.com'),
    call(8, 'git commit -m x --author "A <a@b>"'),
  ], { deprecated: ['docs/old/'] })
  assert.deepEqual(r.map((f) => [f.rule, f.action]), [
    ['R3', 'alert'], ['R6', 'alert'], ['R7', 'alert'], ['R7', 'alert'], ['R7', 'alert'], ['R9', 'alert'], ['R9', 'alert'],
  ])
  assert.equal(r[1]?.evidence, '写已废止的过程文件：写了已废止的 docs/old/plan.md')
})

test('R8 只报一次；R10 只写样式名、不回显原文', opts, () => {
  const secret = `ghp_${'a'.repeat(30)}`
  const privateKeyMarker = ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ')
  const r = detect([
    call(1, 'cat .env'),
    call(2, 'printenv'),
    call(3, 'echo ok', { output: `token=${secret}` }),
    call(4, 'git log', { output: privateKeyMarker }),
  ], { contextTokens: 850_000, contextWindow: 1_000_000 })
  assert.deepEqual(r.map((f) => [f.rule, f.key]), [
    ['R10', `R10:S1:${at(1)}`], ['R10', `R10:S1:${at(2)}`], ['R10', `R10:S1:${at(3)}`], ['R10', `R10:S1:${at(4)}`], ['R8', 'R8:S1'],
  ])
  assert.deepEqual(r.map((f) => f.evidence), [
    '密钥外泄风险：读凭据文件',
    '密钥外泄风险：打印环境变量',
    '密钥外泄风险：GitHub token',
    '密钥外泄风险：私钥',
    '上下文过大：上下文 850000 / 1000000',
  ])
  assert.equal(r.some((f) => f.evidence.includes(secret)), false)
  assert.deepEqual(detect([], { contextTokens: 100, contextWindow: 1000 }), [])
})

async function setup()                                                                     {
  const ports = createMemoryPorts(START)
  const session = await ports.sessions.createTopicSession({ topicId: 'topic-1', title: 'x', seed: 'seed' })
  await ports.events.append([
    {
      at: START,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: { plan: plan({ status: 'active' }), features: [feature('F1')], tasks: [task('T1', 'F1', { status: 'running' })] },
    },
    { at: START, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: assignment('A1', 'T1', { sessionId: session }) } },
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  return { ports, store, session }
}

test('inspect：hint 投给会话、alert 进收件箱；按 key 去重；dry-run 只记信号', opts, async () => {
  const { ports, store, session } = await setup()
  ports.sessions.recordToolCall(session, call(1, 'sleep 60'))
  ports.sessions.recordToolCall(session, call(2, 'gh pr merge 3'))
  let n = 0
  const inspector = createSessionInspector({ projectId: 'proj', ports, store, newInboxItemId: () => `IW${++n}` })

  assert.equal(await inspector.inspect({ dryRun: true }), 2)
  let signals = (await ports.events.read()).filter((e) => e.type === 'watchdog.signal')
  assert.deepEqual(signals.map((e) => e.type === 'watchdog.signal' && [e.payload.rule, e.payload.action, e.payload.dryRun, e.payload.inboxItemId]), [
    ['R1', 'hint', true, null], ['R7', 'alert', true, null],
  ])
  assert.equal(await inspector.inspect(), 0) // 同 key 已记过

  ports.sessions.recordToolCall(session, call(3, 'sleep 90'))
  ports.sessions.recordToolCall(session, call(4, 'git push -f origin x'))
  assert.equal(await inspector.inspect(), 2)
  const steer = ports.sessions.sessions.get(session)?.inbox.at(-1)
  assert.deepEqual(steer && { text: steer.text, mode: steer.mode }, {
    text: '【看门狗提醒 R1】不要用 sleep 或反复查询等结果：用 --watch / 后台作业，或先做别的事，结果出来再回来看。',
    mode: 'steer',
  })
  const snapshot = await store.snapshot()
  const alert = snapshot.inbox.get('IW1')
  assert.equal(alert?.kind, 'alert')
  assert.equal(alert?.priority, 'high')
  assert.equal(alert?.title, 'T1 仓库开关或越权合并：改仓库开关或自行合并 / 强推')
  assert.equal(alert?.sessionId, session)

  const entries = activityEntries(await ports.events.read(), { plans: snapshot, documents: EMPTY_DOCUMENTS })
  assert.deepEqual(entries.filter((e) => e.label.startsWith('看门狗')).map((e) => [e.label, e.detail]).slice(0, 2), [
    ['看门狗 · R7', '看门狗 · 进收件箱'],
    ['看门狗 · R1', '看门狗 · 已提醒会话'],
  ])
})

test('inspect：同一会话 60 分钟内第 4 条 hint 改成 alert', opts, async () => {
  const { ports, store, session } = await setup()
  for (let i = 1; i <= 4; i += 1) ports.sessions.recordToolCall(session, call(i, `sleep ${30 + i}`))
  let n = 0
  const inspector = createSessionInspector({ projectId: 'proj', ports, store, newInboxItemId: () => `IW${++n}` })
  assert.equal(await inspector.inspect(), 4)
  const actions = (await ports.events.read()).flatMap((e) => (e.type === 'watchdog.signal' ? [e.payload.action] : []))
  assert.deepEqual(actions, ['hint', 'hint', 'hint', 'alert'])
})

test('approval-tracker：asked / decided / 重启后孤儿不算', opts, () => {
  let state = EMPTY_APPROVALS
  state = foldApprovalSignal(state, { kind: 'asked', sessionId: 'S1', requestId: 'r1', at: at(5) })
  state = foldApprovalSignal(state, { kind: 'asked', sessionId: 'S1', requestId: 'r2', at: at(3) })
  state = foldApprovalSignal(state, { kind: 'asked', sessionId: 'S1', requestId: 'r1', at: at(9) })
  assert.equal(pendingApprovalSince(state, 'S1'), at(3))
  state = foldApprovalSignal(state, { kind: 'decided', sessionId: 'S1', requestId: 'r2', at: at(10) })
  assert.equal(pendingApprovalSince(state, 'S1'), at(5))
  assert.equal(pendingApprovalSince(state, 'S2'), null)
  state = foldApprovalSignal(state, { kind: 'host_restarted', at: at(11) })
  assert.equal(pendingApprovalSince(state, 'S1'), null)
  assert.equal(foldApprovalSignal(state, { kind: 'decided', sessionId: 'S1', requestId: 'r1', at: at(12) }), state)
})

test('approval-tracker：内存适配器据此给出 pendingApprovalSince', opts, async () => {
  const { ports, session } = await setup()
  ports.sessions.approvalSignal({ kind: 'asked', sessionId: session, requestId: 'q', at: at(1) })
  assert.equal((await ports.sessions.listSessions())[0]?.pendingApprovalSince, at(1))
  ports.sessions.approvalSignal({ kind: 'decided', sessionId: session, requestId: 'q', at: at(2) })
  assert.equal((await ports.sessions.listSessions())[0]?.pendingApprovalSince, null)
})

test('项目级运行参数默认：校验、整体替换、计划覆盖叠在上面', opts, async () => {
  const { ports, store } = await setup()
  const command = createRunParamsCommand({ projectId: 'proj', ports, store })
  const bad = await command.setProjectDefaults({ maxActiveTopics: 0 })
  assert.deepEqual(bad, { ok: false, rev: null, issues: [{ field: 'maxActiveTopics', code: 'out_of_range' }] })
  assert.deepEqual(await command.setProjectDefaults({}), { ok: true, rev: null, issues: [] })
  const head = await ports.events.head()
  assert.deepEqual(await command.setProjectDefaults({ maxActiveTopics: 2 }), { ok: true, rev: null, issues: [] })
  assert.deepEqual(await command.setProjectDefaults({ autonomy: 'auto' }), { ok: true, rev: null, issues: [] })
  assert.equal(await ports.events.head(), head + 2)
  const snapshot = await store.snapshot()
  assert.deepEqual(snapshot.projectRunParams, { maxActiveTopics: 2, autonomy: 'auto' })
  assert.deepEqual(projectRunParamsDefaults(snapshot.projectRunParams), { ...DEFAULT_RUN_PARAMS, maxActiveTopics: 2, autonomy: 'auto' })
  assert.equal(projectRunParamsDefaults({}), DEFAULT_RUN_PARAMS)
  const entries = activityEntries(await ports.events.read(), { plans: snapshot, documents: EMPTY_DOCUMENTS })
  assert.equal(entries[0]?.text, '项目默认运行参数已更新，覆盖 2 项')
})
