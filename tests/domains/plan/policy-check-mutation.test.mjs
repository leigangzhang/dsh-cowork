/**
 * policy-check 变异补充：派发时间为 null、缺调用记录、按时间排序、在途筛选与去重键。
 * 规则见 src/domains/plan/policy-check.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPolicyChecker, EMPTY_PROJECTION, policyViolations } = await import('../../../src/domains/plan/index.ts')

const { assignment, plan, task } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()
const call = (min, command, exitCode = 0) =>
  ({ at: at(min), tool: command === null ? 'write' : 'bash', command, exitCode, writtenPaths: [], output: '' })

const POLICY = {
  policyId: 'R1', text: '合并前跑检查', enforcedBy: null, createdAt: at(0),
  check: { kind: 'require_before', trigger: 'gh pr merge', required: 'npm run check:repo-rules' },
}

test('policyViolations：assignment 未记录派发时间时不过滤任何调用', () => {
  const policy = {
    policyId: 'R2', text: '不许强推', enforcedBy: null, createdAt: at(0),
    check: { kind: 'forbid_command', pattern: 'git push --force' },
  }
  const result = policyViolations({
    plans: [plan({ status: 'active', policies: [policy] })],
    tasks: [task('T1', 'F1')],
    assignments: [assignment('A1', 'T1', { sessionId: 'S1', dispatchedAt: null })],
    toolCalls: new Map([['S1', [call(1, 'git push --force')]]]),
  })
  assert.deepEqual(result.map((violation) => violation.evidence), ['命令含「git push --force」'])
})

test('policyViolations：会话没有调用记录时按空处理', () => {
  assert.deepEqual(policyViolations({
    plans: [plan({ status: 'active', policies: [POLICY] })],
    tasks: [task('T1', 'F1')],
    assignments: [assignment('A1', 'T1', { sessionId: 'S1' })],
    toolCalls: new Map(),
  }), [])
})

test('policyViolations：require_before 按时间排序后判定，与输入顺序无关', () => {
  const result = policyViolations({
    plans: [plan({ status: 'active', policies: [POLICY] })],
    tasks: [task('T1', 'F1')],
    assignments: [assignment('A1', 'T1', { sessionId: 'S1', dispatchedAt: null })],
    toolCalls: new Map([['S1', [
      call(12, 'npm run check:repo-rules'),
      call(11, 'gh pr merge 1'),
    ]]]),
  })
  assert.deepEqual(result.map((violation) => violation.evidence), ['「gh pr merge」之前没有成功的「npm run check:repo-rules」'])
})

function snapshotStore(overrides) {
  return {
    snapshot: async () => ({ ...EMPTY_PROJECTION, ...overrides }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

test('createPolicyChecker：只给在途指派读工具调用，已释放或无会话的不读', async () => {
  const ports = createMemoryPorts(at(20))
  let read = 0
  ports.sessions.recentToolCalls = async () => {
    read += 1
    throw new Error('不该读')
  }
  const checker = createPolicyChecker({
    projectId: 'proj',
    ports,
    store: snapshotStore({
      assignments: new Map([
        ['A1', assignment('A1', 'T1', { sessionId: 'S1', state: 'released' })],
        ['A2', assignment('A2', 'T2', { sessionId: null })],
      ]),
    }),
  })
  assert.equal(await checker.check(), 0)
  assert.equal(read, 0)
})

test('createPolicyChecker：历史里别的看门狗信号即使 key 相同也不当作已记', async () => {
  const ports = createMemoryPorts(at(20))
  const key = `policy:R1:S1:${at(11)}`
  await ports.events.append([{
    at: at(1),
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'stalled', taskId: 'T1', assignmentId: null, rule: undefined, evidence: 'x', key,
      action: 'alert', sessionId: 'S1', dryRun: false, inboxItemId: null,
    },
  }         ])
  ports.sessions.recentToolCalls = async () => [call(11, 'gh pr merge 1')]
  const checker = createPolicyChecker({
    projectId: 'proj',
    ports,
    store: snapshotStore({
      plans: new Map([['P1', plan({ status: 'active', policies: [POLICY] })]]),
      tasks: new Map([['T1', task('T1', 'F1')]]),
      assignments: new Map([['A1', assignment('A1', 'T1', { sessionId: 'S1', dispatchedAt: null })]]),
    }),
  })
  assert.equal(await checker.check(), 1)
})
