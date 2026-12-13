/**
 * interjection 变异补充：错误缺省消息、可撤回范围（任务结束 / 补丁时序 / 补丁属于别的计划）、
 * 跨计划 Feature/任务过滤、已结束计划、跨计划 taskId、taskId 缺省、撤回事件按 id 匹配。
 * 规则见 src/domains/plan/interjection.ts 文件头第一～三节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createInterjections, createPlanStore, InterjectionError, revocableIds } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const AT = '2026-12-06T06:00:00.000Z'

async function setup(status = 'active')

   {
  const ports = createMemoryPorts(AT)
  const session = await ports.sessions.createTopicSession({ topicId: 'topic-1', title: 'x', seed: 'seed' })
  await ports.events.append([
    {
      at: AT,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ status, rev: 3, policiesRev: 1 }),
        features: [feature('F1')],
        tasks: [task('T1', 'F1', { status: 'running' }), task('T2', 'F1', { status: 'ready' })],
      },
    },
    {
      at: AT,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ planId: 'P2', status: 'active' }),
        features: [feature('F2', { planId: 'P2' })],
        tasks: [task('T9', 'F2', { planId: 'P2', status: 'running' })],
      },
    },
    { at: AT, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: assignment('A1', 'T1', { sessionId: session }) } },
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  let n = 0
  let p = 0
  const ij = createInterjections({
    projectId: 'proj',
    ports,
    store,
    newInterjectionId: () => `IJ${++n}`,
    newPolicyId: () => `pol-${++p}`,
  })
  return { ports, store, ij, session }
}

function patched(planId       , reason = 'x')              {
  return {
    at: AT,
    projectId: 'proj',
    seq: 0,
    type: 'plan.patched',
    actor: 'planner',
    payload: {
      planId,
      fromRev: 3,
      toRev: 4,
      patch: { planId, baseRev: 3, reason, ops: [] },
      features: [],
      tasks: [],
    },
  }
}

test('InterjectionError：不传 message 时用 code', () => {
  const error = new InterjectionError('unknown')
  assert.equal(error.message, 'unknown')
})

test('revocable：转发的任务已结束（done / cancelled）不能撤回', async () => {
  const { ports, ij } = await setup()
  await ij.interject({ planId: 'P1', kind: 'decision', text: '用方案 B', taskId: 'T1' })
  const events = await ports.events.read()

  for (const ended of ['done', 'cancelled']        ) {
    const tasks = new Map              ([['T1', task('T1', 'F1', { status: ended })]])
    assert.equal(revocableIds(events, tasks).has('IJ1'), false, ended)
  }
})

test('revocable：规则插话之后应用了补丁仍可撤回', async () => {
  const { ports, ij } = await setup()
  await ij.interject({ planId: 'P1', kind: 'policy', text: '不要改 protocol' })
  await ports.events.append([patched('P1')])

  const revocable = revocableIds(await ports.events.read(), new Map())
  assert.equal(revocable.has('IJ1'), true)
})

test('revocable：补丁在插话之前不算（补丁一旦应用才不能撤回）', async () => {
  const { ports, ij } = await setup()
  await ports.events.append([patched('P1')])
  await ij.interject({ planId: 'P1', kind: 'request', text: '再加一个导出 PDF', taskId: 'T1' })

  const revocable = revocableIds(await ports.events.read(), new Map())
  assert.equal(revocable.has('IJ1'), true)
})

test('revocable：别的计划应用补丁不影响本计划的新需求', async () => {
  const { ports, ij } = await setup()
  await ij.interject({ planId: 'P1', kind: 'request', text: '再加一个导出 PDF', taskId: 'T1' })
  await ports.events.append([patched('P2')])

  const revocable = revocableIds(await ports.events.read(), new Map())
  assert.equal(revocable.has('IJ1'), true)
})

test('request：taskId 不在本计划时按未指定任务处理', async () => {
  const { ij } = await setup()
  const result = await ij.interject({ planId: 'P1', kind: 'request', text: '新需求', taskId: 'NOPE' })

  assert.equal(result.ok, true)
  assert.match(result.plannerBrief ?? '', /^相关任务：无$/m)
})

test('interject：计划已结束（done）直接拒绝', async () => {
  const { ij } = await setup('done')
  const result = await ij.interject({ planId: 'P1', kind: 'policy', text: 'x' })

  assert.deepEqual(result, {
    ok: false,
    planId: 'P1',
    rev: 3,
    status: 'done',
    summary: '计划已结束：done',
    issues: [],
  })
})

test('decision：taskId 属于别的计划时视为没有指明任务', async () => {
  const { ij } = await setup()
  const result = await ij.interject({ planId: 'P1', kind: 'decision', text: '可以', taskId: 'T9' })

  assert.equal(result.summary, 'decision 要指明本计划的任务')
})

test('policy：没有 taskId 时插话记录的 taskId 为 null', async () => {
  const { ports, ij } = await setup()
  await ij.interject({ planId: 'P1', kind: 'policy', text: 'x' })

  const classified = (await ports.events.read()).find((event) => event.type === 'interjection.classified')
  assert.equal(classified?.type === 'interjection.classified' ? classified.payload.interjection.taskId : 'missing', null)
})

test('revoke：已撤回事件按 interjectionId 匹配，不误伤别的插话', async () => {
  const { ports, ij } = await setup()
  await ij.interject({ planId: 'P1', kind: 'policy', text: 'x' })
  await ports.events.append([{
    at: AT,
    projectId: 'proj',
    type: 'interjection.revoked',
    actor: 'user',
    payload: { interjectionId: 'OTHER' },
  }])

  await ij.revoke('IJ1')
  assert.equal((await ports.events.read()).at(-1)?.type, 'interjection.revoked')
})

test('request：plannerBrief 只含本计划的 Feature 和任务', async () => {
  const { ij } = await setup()
  const result = await ij.interject({ planId: 'P1', kind: 'request', text: '新需求', taskId: 'T1' })
  const brief = result.plannerBrief ?? ''

  assert.match(brief, /- F1｜/)
  assert.doesNotMatch(brief, /F2/)
  assert.doesNotMatch(brief, /T9/)
})
