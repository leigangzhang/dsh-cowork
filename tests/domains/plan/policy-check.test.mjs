/**
 * 规则检查（P8，模块 policy-check）。规则正文见 src/domains/plan/policy-check.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore, createPolicyChecker, policyViolations } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('policy-check')
const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const call = (min, command, writtenPaths = [], exitCode = 0) =>
  ({ at: at(min), tool: command === null ? 'write' : 'bash', command, exitCode, writtenPaths, output: '' })

const PA = { policyId: 'pa', text: 'schema 归后端主题', enforcedBy: null, createdAt: at(0), check: { kind: 'forbid_path', paths: ['src/store/'] } }
const PB = { policyId: 'pb', text: '不许强推', enforcedBy: null, createdAt: at(0), check: { kind: 'forbid_command', pattern: 'git push --force' } }
const PC = { policyId: 'pc', text: '合并前跑 npm run check:repo-rules', enforcedBy: null, createdAt: at(0), check: { kind: 'require_before', trigger: 'gh pr merge', required: 'npm run check:repo-rules' } }
const PD = { policyId: 'pd', text: '只靠提示词', enforcedBy: null, createdAt: at(0) }

const PLANS = [
  plan({ planId: 'P1', status: 'active', policies: [PA, PB, PC, PD] }),
  plan({ planId: 'P2', status: 'done', policies: [{ ...PB, policyId: 'px' }] }),
]
const TASKS = [task('T1', 'F1'), task('T2', 'F1'), task('T9', 'F9', { planId: 'P2' })]
const ASSIGNMENTS = [
  assignment('A1', 'T1', { sessionId: 'S1', dispatchedAt: at(10) }),
  assignment('A2', 'T2', { sessionId: 'S2', state: 'released', releasedAt: at(20) }),
  assignment('A9', 'T9', { sessionId: 'S9' }),
]
const S1_CALLS = [
  call(5, null, ['src/store/early.ts']),
  call(11, 'npm run check:repo-rules', [], 1),
  call(12, 'gh pr merge 3'),
  call(13, null, ['src/a.ts', 'src/store/schema.ts']),
  call(14, 'npm run check:repo-rules'),
  call(15, 'gh pr merge 4'),
  call(16, 'git push --force origin x'),
]
const TOOL_CALLS = new Map ([
  ['S1', S1_CALLS],
  ['S2', [call(30, 'git push --force')]],
  ['S9', [call(30, 'git push --force')]],
])

const v = (policyId, min, evidence) => ({
  policyId, planId: 'P1', taskId: 'T1', assignmentId: 'A1', sessionId: 'S1', at: at(min), evidence, key: `policy:${policyId}:S1:${at(min)}`,
})

test('policyViolations：三种检查；派发前的调用、已释放的、已结束计划的都不算', opts, () => {
  assert.deepEqual(policyViolations({ plans: PLANS, tasks: TASKS, assignments: ASSIGNMENTS, toolCalls: TOOL_CALLS }), [
    v('pa', 13, '写了 src/store/schema.ts'),
    v('pb', 16, '命令含「git push --force」'),
    v('pc', 12, '「gh pr merge」之前没有成功的「npm run check:repo-rules」'),
  ])
})

test('createPolicyChecker：写 policy_violation 信号并提醒会话；同一条不重复记', opts, async () => {
  const ports = createMemoryPorts(at(20))
  const s1 = await ports.sessions.createTopicSession({ topicId: 'X', title: 'x', seed: '' })
  await ports.events.append([
    { at: at(0), projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: PLANS[0], features: [feature('F1', { planId: 'P1' })], tasks: [TASKS[0] ] } },
    { at: at(0), projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: { ...ASSIGNMENTS[0], sessionId: s1 } } },
  ])
  for (const c of S1_CALLS) ports.sessions.recordToolCall(s1, c)
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  const checker = createPolicyChecker({ projectId: 'proj', ports, store })

  assert.equal(await checker.check(), 3)
  assert.equal(await checker.check(), 0)
  const signals = (await ports.events.read()).filter((e) => e.type === 'watchdog.signal')
  assert.equal(signals.length, 3)
  assert.deepEqual(signals[0]?.payload, {
    kind: 'policy_violation', taskId: 'T1', assignmentId: 'A1', evidence: '写了 src/store/schema.ts',
    key: `policy:pa:${s1}:${at(13)}`, action: 'hint', sessionId: s1, dryRun: false, inboxItemId: null, policyId: 'pa',
  })
  assert.equal(signals[0]?.actor, 'watchdog')
  assert.deepEqual(
    ports.sessions.sessions.get(s1)?.inbox.filter((m) => m.mode === 'steer').map((m) => [m.mode, m.text]),
    [
      ['steer', '【规则提醒】schema 归后端主题：写了 src/store/schema.ts'],
      ['steer', '【规则提醒】不许强推：命令含「git push --force」'],
      ['steer', '【规则提醒】合并前跑 npm run check:repo-rules：「gh pr merge」之前没有成功的「npm run check:repo-rules」'],
    ],
 )
})
