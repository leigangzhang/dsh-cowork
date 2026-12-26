/**
 * 决策记录（P7，协议 1.4.0，模块 decision）。规则正文见 src/domains/document/decision.ts 文件头；
 * 活动流、工作室条目的决策行见 activity.ts / studio.ts 文件头；计划投影里的 Task.documentId 同步与
 * host.suspended 见 plan-projection.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { activityEntries, checkDecisionBody, createDecisions, decisionPath, decisionTemplate, EMPTY_STUDIO_ASSETS, EMPTY_DOCUMENTS, projectDecisions, projectDocuments, studioEntries } = await import('../../../src/domains/document/index.ts')
const { createPlanStore, EMPTY_PROJECTION, handleCoworkPlan, projectEvents } = await import('../../../src/domains/plan/index.ts')

const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('decision')
const START = '2026-12-06T06:00:00.000Z'
const MASTER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }

const PROPOSED = `# 提案：合并走模拟锁

状态：proposed
日期：2026-12-06
类别：architecture

## 问题

真实合并要宿主合并锁，lab 里没有。

## 方案

加 MergeHost 端口与内存实现。

## 不变量影响

不改产品不变量：只加端口。

## 考虑过的替代方案

**直接调 git。** 云端没有宿主仓库。

## 验收标准

- [A1] merge-flow 表格用例全绿 — \`tests/rules/merge-flow.test.ts\`

## 风险

真实锁的语义可能不同；迁回时重看。
`

const IMPLEMENTED = `# 决定：合并走模拟锁

状态：implemented
日期：2026-12-06
类别：architecture

## 问题

真实合并要宿主合并锁，lab 里没有。

## 决定

src/ports/merge-host.ts 定义 MergeHost；内存实现在 adapters/memory。

## 不变量影响

不改产品不变量：只加端口。

## 考虑过的替代方案

**直接调 git。** 云端没有宿主仓库。

## 后果

迁回时要接真实锁。

## 测试

- [A1] merge-flow 表格用例 — \`tests/rules/merge-flow.test.ts\`
`

const REJECTED = `# 驳回：合并走模拟锁

## 问题

真实合并要宿主合并锁，lab 里没有。

## 方案

加 MergeHost 端口与内存实现。

## 不变量影响

不改变产品承诺。

## 考虑过的替代方案

**直接调 git。** 云端没有宿主仓库。

## 驳回理由

用户要求先做真实锁。
`

async function setup() {
  const ports = createMemoryPorts(START)
  await ports.events.append([
    {
      at: START,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ status: 'active' }),
        features: [feature('F1')],
        tasks: [task('T1', 'F1', { status: 'running' })],
      },
    },
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  let d = 0
  let w = 0
  const decisions = createDecisions({
    projectId: 'proj',
    ports,
    store,
    newDecisionId: () => `D${++d}`,
    newDocumentId: () => `DW${++w}`,
    utcOffsetMinutes: 480,
  })
  return { ports, store, decisions }
}

test('骨架：模板本身不合格（占位算空）；填好的三种正文合格', opts, () => {
  const template = decisionTemplate('proposed', { title: 'x', class: 'process', date: '2026-12-06' })
  assert.match(template, /^# 提案：x\n\n状态：proposed\n日期：2026-12-06\n类别：process\n/)
  assert.deepEqual(checkDecisionBody('proposed', template), [
    '小节「问题」是空的',
    '小节「方案」是空的',
    '小节「不变量影响」是空的',
    '小节「考虑过的替代方案」是空的',
    '小节「验收标准」是空的',
    '小节「风险」是空的',
  ])
  assert.deepEqual(checkDecisionBody('proposed', PROPOSED), [])
  assert.deepEqual(checkDecisionBody('implemented', IMPLEMENTED), [])
  assert.deepEqual(checkDecisionBody('rejected', REJECTED), [])
  assert.match(decisionTemplate('implemented', { title: 'x', class: 'process', date: 'd' }), /## 决定[\s\S]*## 后果[\s\S]*## 测试/)
})

test('骨架：落地是骨架重写——带着提案的小节不合格', opts, () => {
  assert.deepEqual(checkDecisionBody('implemented', PROPOSED), [
    '缺少小节「决定」',
    '缺少小节「后果」',
    '缺少小节「测试」',
    'implemented 不该有小节「方案」',
    'implemented 不该有小节「验收标准」',
    'implemented 不该有小节「风险」',
  ])
  const noAlternatives = PROPOSED.replace('**直接调 git。** 云端没有宿主仓库。', '<!-- 待补 -->')
  assert.deepEqual(checkDecisionBody('proposed', noAlternatives), ['小节「考虑过的替代方案」是空的'])
})

test('propose：拒绝顺序，不写事件', opts, async () => {
  const { ports, store, decisions } = await setup()
  const head = await ports.events.head()
  const base = { title: '合并走模拟锁', class: 'architecture'        , body: PROPOSED }
  assert.equal((await decisions.propose({ ...base, title: ' ' })).summary, '标题为空')
  assert.equal((await decisions.propose({ ...base, class: 'misc'          })).summary, '未知类别：misc')
  assert.equal((await decisions.propose({ ...base, planId: 'nope' })).summary, '计划不存在：nope')
  assert.equal((await decisions.propose({ ...base, taskId: 'T9' })).summary, '任务不存在：T9')
  assert.equal((await decisions.propose({ ...base, supersedes: 'D9' })).summary, '要推翻的记录不存在：D9')
  const bad = await decisions.propose({ ...base, body: IMPLEMENTED })
  assert.equal(bad.ok, false)
  assert.match(bad.summary, /^正文不合 proposed 骨架：缺少小节「方案」；/)
  assert.equal(await ports.events.head(), head)
  assert.equal(
    (await handleCoworkPlan(store, MASTER, { action: 'decision_propose', ...base })).summary,
    '还不支持 decision_propose',
 )
})

test('propose → resolve：正文是工作项；落地后路径换目录；不能再改，只能推翻', opts, async () => {
  const { ports, store, decisions } = await setup()
  const proposed = await handleCoworkPlan(
    store,
    MASTER,
    { action: 'decision_propose', title: '合并走模拟锁', class: 'architecture', body: PROPOSED, planId: 'P1', taskId: 'T1' },
    { decisions },
 )
  assert.deepEqual(proposed, {
    ok: true,
    planId: null,
    rev: null,
    status: null,
    summary: '已记为提案：.agents/notes/proposed/architecture/2026-12-06-D1.md',
    issues: [],
    decision: { decisionId: 'D1', path: '.agents/notes/proposed/architecture/2026-12-06-D1.md' },
  })
  let events = await ports.events.read()
  assert.deepEqual(events.slice(-2).map((event) => [event.type, event.actor]), [['document.created', 'master'], ['decision.proposed', 'master']])
  const item = projectDocuments(EMPTY_DOCUMENTS, events).items.get('DW1')
  assert.equal(item.title, '决策：合并走模拟锁')
  assert.equal(item.taskId, null)
  assert.equal(item.planId, 'P1')
  assert.equal(item.text, PROPOSED)
  // 正文不挂到任务上
  assert.equal((await store.snapshot()).tasks.get('T1')?.documentId, null)

  assert.equal((await decisions.resolve({ decisionId: 'D9', status: 'implemented', body: IMPLEMENTED })).summary, '记录不存在：D9')
  assert.match((await decisions.resolve({ decisionId: 'D1', status: 'implemented', body: PROPOSED })).summary, /^正文不合 implemented 骨架：/)
  assert.equal((await decisions.propose({ title: 'y', class: 'process', body: PROPOSED, supersedes: 'D1' })).summary, '只能推翻已落地的记录：proposed')

  const landed = await decisions.resolve({ decisionId: 'D1', status: 'implemented', body: IMPLEMENTED })
  assert.deepEqual(landed, {
    ok: true,
    decisionId: 'D1',
    path: '.agents/notes/implemented/architecture/2026-12-06-D1.md',
    summary: '已落地：.agents/notes/implemented/architecture/2026-12-06-D1.md',
  })
  events = await ports.events.read()
  const last = events.slice(-2)
  assert.deepEqual(last.map((event) => event.type), ['document.revised', 'decision.resolved'])
  assert.deepEqual(last[1]?.payload, { decisionId: 'D1', status: 'implemented', revision: 2 })
  assert.equal(projectDocuments(EMPTY_DOCUMENTS, events).items.get('DW1')?.text, IMPLEMENTED)
  assert.equal(projectDocuments(EMPTY_DOCUMENTS, events).items.get('DW1')?.path, '.agents/notes/implemented/architecture/2026-12-06-D1.md')

  assert.equal(
    (await decisions.resolve({ decisionId: 'D1', status: 'rejected', body: REJECTED })).summary,
    '记录已是 implemented；落地后的决定不原地改，推翻请新写一条并用 supersedes 指向它',
 )
  const next = await decisions.propose({ title: '改用真实锁', class: 'architecture', body: PROPOSED, supersedes: 'D1' })
  assert.equal(next.decisionId, 'D2')
  const records = projectDecisions(await ports.events.read())
  assert.equal(records.get('D1')?.status, 'implemented')
  assert.equal(records.get('D2')?.supersedes, 'D1')
  assert.equal(decisionPath({ decisionId: 'D2', status: 'rejected', class: 'testing', date: '2026-12-07' }), '.agents/notes/rejected/testing/2026-12-07-D2.md')
})

test('活动流与工作室：决策记录一条代表正文，类别「决策记录」', opts, async () => {
  const { ports, store, decisions } = await setup()
  await decisions.propose({ title: '合并走模拟锁', class: 'architecture', body: PROPOSED, taskId: 'T1' })
  ports.clock.advance(60)
  await decisions.resolve({ decisionId: 'D1', status: 'rejected', body: REJECTED })
  const events = await ports.events.read()
  const plans = await store.snapshot()
  const documents = projectDocuments(EMPTY_DOCUMENTS, events)
  const entries = activityEntries(events, { plans, documents })
  assert.deepEqual(
    entries.filter((entry) => entry.category === 'rule').map((entry) => [entry.label, entry.text, entry.detail, entry.taskId]),
    [['决策 · 驳回', '合并走模拟锁', '主会话 · 架构', 'T1'], ['决策 · 提案', '合并走模拟锁', '主会话 · 架构', 'T1']],
 )
  assert.equal(entries.some((entry) => entry.label === '资料 · 工作项'), false)

  const studio = studioEntries({ plans, documents, assets: EMPTY_STUDIO_ASSETS, decisions: projectDecisions(events) })
  assert.deepEqual(studio.map((entry) => [entry.entryId, entry.category, entry.subtype, entry.subtitle, entry.linked]), [
    ['decision:D1', 'decision', '架构', '已驳回 · 2026-12-06', true],
  ])
  assert.deepEqual(studio[0]?.target, { kind: 'document', documentId: 'DW1' })
})

test('计划投影：document.created 同步 Task.documentId（第一份为准）；host.suspended 进 suspensions', opts, () => {
  const item = (documentId       , taskId              )           => ({
    documentId,
    planId: 'P1',
    taskId,
    title: documentId,
    path: `docs/${documentId}.md`,
    kind: 'markdown',
    text: 'x',
    revision: 1,
    createdAt: START,
    updatedAt: START,
  })
  const envelope = { at: START, projectId: 'proj', actor: 'topic'          }
  const events                = [
    { ...envelope, seq: 1, actor: 'plugin', type: 'plan.created', payload: { plan: plan({ rev: 2 }), features: [feature('F1')], tasks: [task('T1', 'F1'), task('T2', 'F1')] } },
    { ...envelope, seq: 2, type: 'document.created', payload: { item: item('W1', 'T1') } },
    { ...envelope, seq: 3, type: 'document.created', payload: { item: item('W2', 'T1') } },
    { ...envelope, seq: 4, type: 'document.created', payload: { item: item('W3', 'T9') } },
    { ...envelope, seq: 5, type: 'document.created', payload: { item: item('W4', null) } },
    { ...envelope, seq: 6, actor: 'plugin', type: 'host.suspended', payload: { from: '2026-12-06T07:00:00.000Z', to: '2026-12-06T08:00:00.000Z' } },
    { ...envelope, seq: 7, actor: 'plugin', type: 'host.suspended', payload: { from: '2026-12-06T09:00:00.000Z', to: '2026-12-06T09:00:00.000Z' } },
  ]
  const projection = projectEvents(EMPTY_PROJECTION, events)
  assert.equal(projection.tasks.get('T1')?.documentId, 'W1')
  assert.equal(projection.tasks.get('T1')?.planRev, task('T1', 'F1').planRev)
  assert.equal(projection.tasks.get('T2')?.documentId, null)
  assert.equal(projection.plans.get('P1')?.rev, 2)
  assert.deepEqual(projection.suspensions, [{ from: '2026-12-06T07:00:00.000Z', to: '2026-12-06T08:00:00.000Z' }])
  assert.deepEqual(EMPTY_PROJECTION.suspensions, [])
})
