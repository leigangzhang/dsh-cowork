/**
 * session-inspect 变异补充：R1 阈值、R3 第二次、R6 精确路径、R10 命令里的密钥、
 * 默认参数、R8 比例边界、事件去重只认 session_pattern、旧 hint 限流、巡检目标去重、
 * 收件箱优先级与 planId、同一次巡检内按 key 去重、dryRun 缺省为 false。
 * 规则见 src/domains/plan/session-inspect.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createSessionInspector, DEFAULT_SESSION_PATTERN_PARAMS, detectSessionPatterns, EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { assignment, plan, session, task } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'
const at = (minute) => new Date(Date.parse(NOW) + minute * 60_000).toISOString()

function call(minute, command, overrides = {}) {
  return { at: at(minute), tool: command === null ? 'edit' : 'bash', command, exitCode: 0, writtenPaths: [], output: '', ...overrides }
}

const detect = (
  calls,
  extra = {},
) =>
  detectSessionPatterns({
    sessionId: 'S1',
    calls,
    contextTokens: extra.contextTokens ?? null,
    contextWindow: extra.contextWindow ?? null,
    params: { ...DEFAULT_SESSION_PATTERN_PARAMS, deprecatedPaths: extra.deprecated ?? [] },
  })

test('R1：sleep 恰好等于阈值也报', () => {
  const findings = detect([call(1, 'sleep 30')])
  assert.deepEqual(findings.map((finding) => finding.rule), ['R1'])
})

test('R3：两次环境阻塞只报一次，且报在第二次', () => {
  const findings = detect([
    call(1, 'npm ci', { exitCode: 3 }),
    call(2, 'npm test', { exitCode: 3 }),
  ])
  assert.deepEqual(findings.map((finding) => [finding.rule, finding.key]), [['R3', `R3:S1:${at(2)}`]])
})

test('R6：deprecated 路径按相等匹配，命中的路径写进证据', () => {
  const findings = detect([call(1, null, { writtenPaths: ['docs/old.md'] })], { deprecated: ['docs/old.md'] })
  assert.equal(findings.length, 1)
  assert.match(findings[0]?.evidence ?? '', /docs\/old\.md/)
})

test('R6：路径不相等时不报', () => {
  assert.deepEqual(detect([call(1, null, { writtenPaths: ['docs/new.md'] })], { deprecated: ['docs/old.md'] }), [])
})

test('R6：deprecated 只是前缀（不相等）时不报', () => {
  assert.deepEqual(detect([call(1, null, { writtenPaths: ['docs/old.md.bak'] })], { deprecated: ['docs/old.md'] }), [])
})

test('R10：命令里出现密钥样式也要命中', () => {
  const secret = `ghp_${'a'.repeat(30)}`
  const findings = detect([call(1, `echo ${secret}`)])
  assert.deepEqual(findings.map((finding) => [finding.rule, finding.evidence]), [['R10', '密钥外泄风险：GitHub token']])
})

test('detectSessionPatterns：不传 params 时用默认参数', () => {
  const findings = detectSessionPatterns({
    sessionId: 'S1',
    calls: [call(1, 'sleep 30')],
    contextTokens: null,
    contextWindow: null,
  })
  assert.deepEqual(findings.map((finding) => finding.rule), ['R1'])
})

test('R8：达到比例边界就报', () => {
  const findings = detect([], { contextTokens: 800_000, contextWindow: 1_000_000 })
  assert.deepEqual(findings.map((finding) => finding.rule), ['R8'])
})

test('去重：非 session_pattern 的 watchdog.signal 不占用 key', async () => {
  const ports = createMemoryPorts(NOW)
  const current = plan({ status: 'active' })
  const currentTask = task('T1', 'F', { status: 'running' })
  const currentAssignment = assignment('X1', 'T1', { sessionId: 'S1', state: 'running' })
  const store = storeWith([[currentTask, currentAssignment]], [current])
  ports.sessions.sessions.set('S1', { ...session('S1'), topicId: null, inbox: [] })
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  await ports.events.append([{
    at: NOW,
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'stalled',
      taskId: 'T1',
      assignmentId: 'X1',
      evidence: 'x',
      key: `R1:S1:${at(0)}`,
      action: 'status_query',
      sessionId: 'S1',
      dryRun: false,
      inboxItemId: null,
    },
  }])
  const inspector = makeInspector(ports, store)

  assert.equal(await inspector.inspect(), 1)
})

test('限流：旧的 alert 信号不计入 hint 次数', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  await ports.events.append([oldSignal('alert', false)])
  const inspector = makeInspector(ports, store, { maxHintsPerHour: 1 })

  assert.equal(await inspector.inspect(), 1)
  const signal = (await ports.events.read()).filter((event) => event.type === 'watchdog.signal').at(-1)
  assert.equal(signal?.type === 'watchdog.signal' ? signal.payload.action : 'missing', 'hint')
})

test('限流：旧的 dry-run hint 不计入 hint 次数', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  await ports.events.append([oldSignal('hint', true)])
  const inspector = makeInspector(ports, store, { maxHintsPerHour: 1 })

  assert.equal(await inspector.inspect(), 1)
  const signal = (await ports.events.read()).filter((event) => event.type === 'watchdog.signal').at(-1)
  assert.equal(signal?.type === 'watchdog.signal' ? signal.payload.action : 'missing', 'hint')
})

test('限流：正好 60 分钟前的 hint 不再计入', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  await ports.events.append([oldSignal('hint', false, 60)])
  const inspector = makeInspector(ports, store, { maxHintsPerHour: 1 })

  assert.equal(await inspector.inspect(), 1)
  const signal = (await ports.events.read()).filter((event) => event.type === 'watchdog.signal').at(-1)
  assert.equal(signal?.type === 'watchdog.signal' ? signal.payload.action : 'missing', 'hint')
})

test('巡检目标：已释放的 assignment 不巡检', async () => {
  const { ports, store } = twoSessionSetup()
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  ports.sessions.recordToolCall('S2', call(0, 'sleep 60'))
  const inspector = makeInspector(ports, store)

  assert.equal(await inspector.inspect(), 1)
})

test('巡检目标：同一会话只问一次 recentToolCalls', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  let calls = 0
  const original = ports.sessions.recentToolCalls.bind(ports.sessions)
  ports.sessions.recentToolCalls = async (sessionId, limit) => {
    calls += 1
    return original(sessionId, limit)
  }
  const second = assignment('X2', 'T1', { sessionId: 'S1', state: 'running' })
  const snapshot = await store.snapshot()
  const duplicateStore            = {
    ...store,
    snapshot: async () => ({
      ...snapshot,
      assignments: new Map([...snapshot.assignments, ['X2', second]]),
    }),
  }
  const inspector = makeInspector(ports, duplicateStore)

  assert.equal(await inspector.inspect(), 1)
  assert.equal(calls, 1)
})

test('收件箱：普通规则的 alert 优先级为 normal', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'npm ci', { exitCode: 3 }))
  ports.sessions.recordToolCall('S1', call(1, 'npm test', { output: 'BLOCKED-ENV: no network' }))
  const inspector = makeInspector(ports, store)

  assert.equal(await inspector.inspect(), 1)
  const inbox = (await ports.events.read()).find((event) => event.type === 'inbox.item_added')
  assert.equal(inbox?.type === 'inbox.item_added' ? inbox.payload.item.priority : 'missing', 'normal')
})

test('收件箱：任务不在快照里时 planId 为 null', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'gh pr merge 3'))
  const snapshot = await store.snapshot()
  const emptyTasks            = { ...store, snapshot: async () => ({ ...snapshot, tasks: new Map() }) }
  const inspector = makeInspector(ports, emptyTasks)

  assert.equal(await inspector.inspect(), 1)
  const inbox = (await ports.events.read()).find((event) => event.type === 'inbox.item_added')
  assert.equal(inbox?.type === 'inbox.item_added' ? inbox.payload.item.planId : 'missing', null)
})

test('同一次巡检：key 相同的两条命中只写一次', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  ports.sessions.recordToolCall('S1', call(0, 'sleep 60'))
  const inspector = makeInspector(ports, store)

  assert.equal(await inspector.inspect(), 1)
})

test('inspect：不传 options 时 dryRun 为 false', async () => {
  const { ports, store } = inspectorSetup()
  ports.sessions.recordToolCall('S1', call(0, 'gh pr merge 3'))
  const inspector = makeInspector(ports, store)

  assert.equal(await inspector.inspect(), 1)
  const signal = (await ports.events.read()).find((event) => event.type === 'watchdog.signal')
  assert.equal(signal?.type === 'watchdog.signal' ? signal.payload.dryRun : 'missing', false)
})

// ---------------------------------------------------------------------------

function storeWith(
  rows                                                                               ,
  plans                                     = [],
)            {
  return {
    snapshot: async () => ({
      ...EMPTY_PROJECTION,
      plans: new Map(plans.map((item) => [item.planId, item])),
      tasks: new Map(rows.map(([item]) => [item.taskId, item])),
      assignments: new Map(rows.map(([, item]) => [item.assignmentId, item])),
    }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

function inspectorSetup()                                           {
  const ports = createMemoryPorts(NOW)
  const store = storeWith(
    [[task('T1', 'F', { status: 'running' }), assignment('X1', 'T1', { sessionId: 'S1', state: 'running' })]],
    [plan({ status: 'active' })],
 )
  ports.sessions.sessions.set('S1', { ...session('S1'), topicId: null, inbox: [] })
  return { ports, store }
}

function twoSessionSetup()                                           {
  const ports = createMemoryPorts(NOW)
  const store = storeWith([
    [task('T1', 'F', { status: 'running' }), assignment('X1', 'T1', { sessionId: 'S1', state: 'running' })],
    [task('T2', 'F', { status: 'running' }), assignment('X2', 'T2', { sessionId: 'S2', state: 'released' })],
  ], [plan({ status: 'active' })])
  ports.sessions.sessions.set('S1', { ...session('S1'), topicId: null, inbox: [] })
  ports.sessions.sessions.set('S2', { ...session('S2'), topicId: null, inbox: [] })
  return { ports, store }
}

function makeInspector(
  ports            ,
  store          ,
  params                                                 = {},
)                   {
  let inbox = 0
  return createSessionInspector({
    projectId: 'proj',
    ports,
    store,
    newInboxItemId: () => `I-${++inbox}`,
    params: { ...DEFAULT_SESSION_PATTERN_PARAMS, ...params },
  })
}

function oldSignal(
  action                 ,
  dryRun        ,
  minutesAgo = 10,
)                 {
  return {
    at: new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString(),
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'session_pattern',
      rule: 'R1',
      taskId: 'T1',
      assignmentId: 'X1',
      sessionId: 'S1',
      evidence: '旧提醒',
      key: `old-${action}-${dryRun}-${minutesAgo}`,
      action,
      dryRun,
      inboxItemId: null,
    },
  }
}
