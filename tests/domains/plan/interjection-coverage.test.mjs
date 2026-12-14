/** 插话撤回覆盖补齐（T-0068）：投递失败不挡撤回；规则已被别处删掉时只写撤回事件。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createInterjections, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const AT = '2026-12-06T06:00:00.000Z'

async function setup() {
  const ports = createMemoryPorts(AT)
  const session = await ports.sessions.createTopicSession({ topicId: 'topic-1', title: 'x', seed: 'seed' })
  await ports.events.append([
    {
      at: AT,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ status: 'active', rev: 3, policiesRev: 1 }),
        features: [feature('F1')],
        tasks: [task('T1', 'F1', { status: 'running' })],
      },
    },
    { at: AT, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: assignment('A1', 'T1', { sessionId: session }) } },
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  let n = 0
  let p = 0
  const ij = createInterjections({ projectId: 'proj', ports, store, newInterjectionId: () => `IJ${++n}`, newPolicyId: () => `pol-${++p}` })
  return { ports, store, ij, session }
}

test('revoke：撤回转发时投递抛错 → 吞掉错误，撤回事件照写', async () => {
  const { ports, ij, session } = await setup()
  await ij.interject({ planId: 'P1', kind: 'decision', text: '用方案 B', taskId: 'T1' })
  const before = ports.sessions.sessions.get(session)?.inbox.length
  ports.sessions.prompt = async () => {
    throw new Error('宿主拒绝')
  }
  await ij.revoke('IJ1')
  assert.equal((await ports.events.read()).at(-1)?.type, 'interjection.revoked')
  assert.equal(ports.sessions.sessions.get(session)?.inbox.length, before)
})

test('revoke：规则已被别处删掉 → 只写撤回事件，不再写 policy_changed', async () => {
  const { ports, ij } = await setup()
  await ij.interject({ planId: 'P1', kind: 'policy', text: '不要改 protocol' })
  await ports.events.append([{
    at: AT,
    projectId: 'proj',
    type: 'plan.policy_changed',
    actor: 'master',
    payload: { planId: 'P1', rev: 5, policiesRev: 3, added: null, removedPolicyId: 'pol-1' },
  }])
  const head = await ports.events.head()
  await ij.revoke('IJ1')
  assert.deepEqual((await ports.events.read(head)).map((event) => event.type), ['interjection.revoked'])
})
