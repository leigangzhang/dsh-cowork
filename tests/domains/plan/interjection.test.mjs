/**
 * 用户中途插话（P7，协议 1.3.0，模块 interjection）。规则正文见 src/domains/plan/interjection.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { activityEntries, EMPTY_DOCUMENTS } = await import('../../../src/domains/document/index.ts')
const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createInterjections, createPlanStore, handleCoworkPlan, InterjectionError } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('interjection')
const START = '2026-12-06T06:00:00.000Z'
const MASTER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }

async function setup() {
  const ports = createMemoryPorts(START)
  const session = await ports.sessions.createTopicSession({ topicId: 'topic-1', title: 'x', seed: 'seed' })
  await ports.events.append([
    {
      at: START,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ status: 'active', rev: 3, policiesRev: 1 }),
        features: [feature('F1')],
        tasks: [task('T1', 'F1', { status: 'running' }), task('T2', 'F1', { status: 'ready' })],
      },
    },
    { at: START, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: assignment('A1', 'T1', { sessionId: session }) } },
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  let n = 0
  let p = 0
  const ij = createInterjections({ projectId: 'proj', ports, store, newInterjectionId: () => `IJ${++n}`, newPolicyId: () => `pol-${++p}` })
  return { ports, store, ij, session }
}

async function rejects(run                       , code                      )                {
  await assert.rejects(run, (e        ) => e instanceof InterjectionError && e.code === code, code)
}

test('interject：拒绝顺序，不写事件', opts, async () => {
  const { ports, store, ij } = await setup()
  const head = await ports.events.head()
  const run = (params                                          ) => handleCoworkPlan(store, MASTER, { action: 'interject', ...params }, { interjections: ij })
  assert.equal((await run({ planId: 'nope', kind: 'policy', text: 'x' })).summary, '计划不存在：nope')
  assert.equal((await run({ planId: 'P1', kind: 'policy', text: '  ' })).summary, '插话内容为空')
  assert.equal((await run({ planId: 'P1', kind: 'decision', text: '可以' })).summary, 'decision 要指明本计划的任务')
  const noSession = await run({ planId: 'P1', kind: 'decision', text: '可以', taskId: 'T2' })
  assert.deepEqual(noSession, { ok: false, planId: 'P1', rev: 3, status: 'active', summary: 'T2 没有在跑的主题会话', issues: [] })
  assert.equal(await ports.events.head(), head)
  assert.equal((await handleCoworkPlan(store, MASTER, { action: 'interject', planId: 'P1', kind: 'policy', text: 'x' })).summary, '还不支持 interject')
})

test('decision：原话 steer 给主题会话；撤回再发一句撤回', opts, async () => {
  const { ports, ij, session } = await setup()
  const r = await ij.interject({ planId: 'P1', kind: 'decision', text: '用方案 B', taskId: 'T1' })
  assert.equal(r.summary, '已转发给 T1 的主题会话')
  const inbox = ports.sessions.sessions.get(session)?.inbox ?? []
  assert.deepEqual(inbox.at(-1), { hostMessageId: inbox.at(-1)?.hostMessageId, text: '【用户原话】T1：用方案 B', mode: 'steer' })
  const last = (await ports.events.read()).at(-1)
  assert.deepEqual(last?.payload, {
    interjection: {
      interjectionId: 'IJ1', planId: 'P1', kind: 'decision', text: '用方案 B', taskId: 'T1',
      effect: { kind: 'forwarded', taskId: 'T1', sessionId: session }, createdAt: START,
    },
  })
  await ij.revoke('IJ1')
  assert.equal((ports.sessions.sessions.get(session)?.inbox ?? []).at(-1)?.text, '【撤回】T1：请忽略刚才转发的用户原话「用方案 B」。')
  assert.equal((await ports.events.read()).at(-1)?.type, 'interjection.revoked')
  await rejects(() => ij.revoke('IJ1'), 'already_revoked')
  await rejects(() => ij.revoke('IJ9'), 'unknown')
})

test('policy：规则 rev + 1；撤回时删掉规则', opts, async () => {
  const { ports, store, ij } = await setup()
  const r = await ij.interject({ planId: 'P1', kind: 'policy', text: '不要改 protocol' })
  assert.equal(r.summary, '已记为规则 r2，在跑会话会收到补发')
  assert.equal(r.rev, 4)
  let current = (await store.snapshot()).plans.get('P1')
  assert.deepEqual(current?.policies.map((policy) => policy.policyId), ['pol-1'])
  await ij.revoke('IJ1')
  current = (await store.snapshot()).plans.get('P1')
  assert.deepEqual(current?.policies, [])
  assert.equal(current?.rev, 5)
  assert.equal(current?.policiesRev, 3)
  assert.deepEqual((await ports.events.read()).slice(-2).map((event) => [event.type, event.actor]), [
    ['plan.policy_changed', 'user'], ['interjection.revoked', 'user'],
  ])
})

test('request：回 plannerBrief；补丁应用后不能撤回；活动流带 revoke', opts, async () => {
  const { ports, store, ij } = await setup()
  const r = await ij.interject({ planId: 'P1', kind: 'request', text: '再加一个导出 PDF', taskId: 'T1' })
  assert.equal(r.summary, '已记为新需求。派生 planner 子代理并把 plannerBrief 交给它。')
  assert.match(r.plannerBrief ?? '', /^【重规划】计划 P1 rev 3：.*\n原因：再加一个导出 PDF\n相关任务：T1\n/)

  const ctx = async () => ({ plans: await store.snapshot(), documents: EMPTY_DOCUMENTS })
  let [entry] = activityEntries(await ports.events.read(), await ctx())
  assert.equal(entry?.label, '插话 · 新需求')
  assert.equal(entry?.category, 'plan')
  assert.equal(entry?.detail, '主会话 · 已交规划器')
  assert.deepEqual(entry?.revoke, { interjectionId: 'IJ1' })

  await ports.events.append([{
    at: START, projectId: 'proj', type: 'plan.patched', actor: 'planner',
    payload: { planId: 'P1', fromRev: 3, toRev: 4, patch: { planId: 'P1', baseRev: 3, reason: 'x', ops: [] }, features: [], tasks: [] },
  }])
  await rejects(() => ij.revoke('IJ1'), 'not_revocable')
 ;[entry] = activityEntries(await ports.events.read(), await ctx()).filter((e) => e.label.startsWith('插话'))
  assert.equal(entry?.revoke, undefined)
})
