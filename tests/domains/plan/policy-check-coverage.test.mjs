/**
 * policy-check 行覆盖：规则提醒投递失败被吞掉，policy_violation 信号仍然写入并推送。
 * 规则见 src/domains/plan/policy-check.ts 文件头第二节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')

const { createPolicyChecker, EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')
const { assignment, plan, task } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'

test('createPolicyChecker：提醒投递失败不影响 policy_violation 信号写入', async () => {
  const ports = createMemoryPorts(NOW)
  const policy = {
    policyId: 'P-force',
    text: '禁止强制推送',
    enforcedBy: null,
    createdAt: NOW,
    check: { kind: 'forbid_command', pattern: 'git push --force' },
  }
  const current = plan({ status: 'active', policies: [policy], policiesRev: 1 })
  const currentTask = task('T1', 'F', {
    status: 'running',
    contract: { policiesRev: 1 },
  })
  const currentAssignment = assignment('X1', 'T1', {
    sessionId: 'S1',
    state: 'running',
    dispatchedAt: NOW,
  })
  const store = {
    snapshot: async () => ({
      ...EMPTY_PROJECTION,
      plans: new Map([['P1', current]]),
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
  ports.sessions.recordToolCall('S1', {
    at: NOW,
    tool: 'shell',
    command: 'git push --force origin main',
    exitCode: 0,
    writtenPaths: [],
    output: '',
  })
  let prompts = 0
  ports.sessions.prompt = async () => {
    prompts += 1
    throw new Error('会话已断开')
  }

  const written = await createPolicyChecker({ projectId: 'proj', ports, store }).check()

  assert.equal(written, 1)
  assert.equal(prompts, 1)
  const events = await ports.events.read()
  assert.deepEqual(events.map((event) => event.type), ['watchdog.signal'])
  const signal = events[0]
  assert.ok(signal?.type === 'watchdog.signal')
  assert.equal(signal.payload.kind, 'policy_violation')
  assert.equal(signal.payload.policyId, 'P-force')
  assert.equal(signal.payload.action, 'hint')
  assert.equal(signal.payload.evidence, '命令含「git push --force」')
  assert.equal(ports.publisher.published.length, 1)
})
