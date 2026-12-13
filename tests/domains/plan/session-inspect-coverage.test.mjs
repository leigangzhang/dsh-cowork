/**
 * session-inspect 行覆盖：历史 hint 进入限流统计（达到上限改成 alert），以及 hint 投递失败
 * 仍写信号、不向上抛。
 * 规则见 src/domains/plan/session-inspect.ts 文件头第二节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')

const { createSessionInspector, EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')
const { assignment, plan, session, task } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'

function setup() {
  const ports = createMemoryPorts(NOW)
  const currentPlan = plan({ status: 'active' })
  const currentTask = task('T1', 'F', { status: 'running' })
  const currentAssignment = assignment('X1', 'T1', {
    sessionId: 'S1',
    state: 'running',
    dispatchedAt: NOW,
  })
  const store = {
    snapshot: async () => ({
      ...EMPTY_PROJECTION,
      plans: new Map([['P1', currentPlan]]),
      tasks: new Map([['T1', currentTask]]),
      assignments: new Map([['X1', currentAssignment]]),
    }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
  ports.sessions.sessions.set('S1', { ...session('S1', { running: true }), topicId: null, inbox: [] })
  ports.sessions.recordToolCall('S1', {
    at: NOW,
    tool: 'shell',
    command: 'sleep 60',
    exitCode: 0,
    writtenPaths: [],
    output: '',
  })
  let inbox = 0
  const inspector = createSessionInspector({
    projectId: 'proj',
    ports,
    store,
    newInboxItemId: () => `I-${++inbox}`,
  })
  return { ports, inspector }
}

function oldHint(index       )                 {
  return {
    at: new Date(Date.parse(NOW) - (10 + index * 10) * 60_000).toISOString(),
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'session_pattern',
      taskId: 'T1',
      assignmentId: 'X1',
      evidence: '旧提醒',
      key: `old-hint-${index}`,
      action: 'hint',
      sessionId: 'S1',
      dryRun: false,
      inboxItemId: null,
    },
  }
}

test('inspect：最近一小时已有 3 条 hint 时，同一会话的新 hint 改成 alert 并进收件箱', async () => {
  const { ports, inspector } = setup()
  await ports.events.append([oldHint(0), oldHint(1), oldHint(2)])
  let prompts = 0
  ports.sessions.prompt = async () => {
    prompts += 1
    return 'm'
  }

  assert.equal(await inspector.inspect(), 1)

  const events = await ports.events.read()
  assert.deepEqual(events.slice(3).map((event) => event.type), ['watchdog.signal', 'inbox.item_added'])
  const signal = events[3]
  assert.ok(signal?.type === 'watchdog.signal')
  assert.equal(signal.payload.action, 'alert')
  assert.equal(signal.payload.rule, 'R1')
  const inbox = events[4]
  assert.ok(inbox?.type === 'inbox.item_added')
  assert.equal(inbox.payload.item.kind, 'alert')
  assert.equal(prompts, 0)
})

test('inspect：hint 投递失败不影响信号写入', async () => {
  const { ports, inspector } = setup()
  let prompts = 0
  ports.sessions.prompt = async () => {
    prompts += 1
    throw new Error('会话已断开')
  }

  assert.equal(await inspector.inspect(), 1)

  assert.equal(prompts, 1)
  const events = await ports.events.read()
  assert.deepEqual(events.map((event) => event.type), ['watchdog.signal'])
  const signal = events[0]
  assert.ok(signal?.type === 'watchdog.signal')
  assert.equal(signal.payload.action, 'hint')
  assert.equal(signal.payload.key, `R1:S1:${NOW}`)
})
