/**
 * Artifact 工作室与工作项阶段（P6 补充，模块 studio）。规则正文见 src/domains/document/studio.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { anchorFromRange, createStudioCommands, EMPTY_STUDIO_ASSETS, EMPTY_DOCUMENTS, projectStudioAssets, StudioError, projectReviews, studioEntries, documentStage } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION, ProjectionError } = await import('../../../src/domains/plan/index.ts')

const { contract, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('studio')
const T0 = Date.parse('2026-12-05T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const DOC = '# 方案\n\n苹果。\n'
const ANCHOR = anchorFromRange(DOC, DOC.indexOf('苹果'), DOC.indexOf('苹果') + 2, 1)

function item(documentId, overrides = {}) {
  return {
    documentId,
    planId: 'P1',
    taskId: 'T1',
    title: `文档 ${documentId}`,
    path: `docs/${documentId}.md`,
    kind: 'markdown',
    text: DOC,
    revision: 1,
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  }
}

function thread(threadId       , lastAuthor                 , resolved = false)                   {
  return {
    threadId,
    documentId: 'W1',
    anchor: ANCHOR,
    element: null,
    anchorStatus: 'exact',
    comments: [
      { commentId: `${threadId}-1`, author: 'user', body: '看看', createdAt: at(1) },
      ...(lastAuthor === 'topic' ? [{ commentId: `${threadId}-2`, author: 'topic'        , body: '改好了', createdAt: at(2) }] : []),
    ],
    resolved,
    askedAt: null,
    askedSessionId: null,
    createdAt: at(1),
  }
}

function suggestion(status                     )             {
  return {
    suggestionId: `S-${status}`,
    documentId: 'W1',
    threadId: null,
    anchor: ANCHOR,
    replacement: '梨',
    author: 'topic',
    rationale: '',
    status,
    createdAt: at(3),
    resolvedAt: null,
  }
}

function elementSuggestion(status                            )                    {
  return {
    suggestionId: `E-${status}`,
    documentId: 'W1',
    threadId: null,
    changes: [{ elementId: 'r1', baseVersion: 1, element: null }],
    author: 'topic',
    rationale: '',
    status,
    createdAt: at(3),
    resolvedAt: null,
  }
}

function view(overrides                        = {})               {
  return { item: item('W1'), threads: [], suggestions: [], elementSuggestions: [], confirmedRevision: null, ...overrides }
}

// ---------------------------------------------------------------------------
// 工作项阶段
// ---------------------------------------------------------------------------

const STAGE_CASES                                                                                                            = [
  { name: '确认过当前版本 → 已完成（即使还有待处理建议）', view: view({ confirmedRevision: 1, suggestions: [suggestion('open')] }), task: 'running', expect: 'done' },
  { name: '确认的是旧版本 → 不算完成', view: view({ confirmedRevision: 1, item: item('W1', { revision: 2 }) }), task: 'running', expect: 'active' },
  { name: '任务取消 → 已完成', view: view({ suggestions: [suggestion('open')] }), task: 'cancelled', expect: 'done' },
  { name: '有待处理的文字建议 → 待确认', view: view({ suggestions: [suggestion('open')] }), task: 'running', expect: 'confirm' },
  { name: '有待处理的按元素建议 → 待确认', view: view({ elementSuggestions: [elementSuggestion('open')] }), task: null, expect: 'confirm' },
  { name: '已处理的建议不算', view: view({ suggestions: [suggestion('accepted'), suggestion('stale')] }), task: 'running', expect: 'active' },
  { name: '主题回复了未解决的批注 → 需反馈', view: view({ threads: [thread('H1', 'topic')] }), task: 'done', expect: 'feedback' },
  { name: '最后一条是用户的批注 → 不算需反馈', view: view({ threads: [thread('H1', 'user')] }), task: 'running', expect: 'active' },
  { name: '已解决的批注不算', view: view({ threads: [thread('H1', 'topic', true)] }), task: 'running', expect: 'active' },
  { name: '任务在评审 → 待确认', view: view(), task: 'in_review', expect: 'confirm' },
  { name: '任务已上报 → 待确认', view: view(), task: 'reported', expect: 'confirm' },
  { name: '任务待合并 → 待确认', view: view(), task: 'merge_ready', expect: 'confirm' },
  { name: '任务完成但没确认 → 待确认', view: view(), task: 'done', expect: 'confirm' },
  { name: '任务在跑 → 进行中', view: view(), task: 'running', expect: 'active' },
  { name: '没有任务 → 进行中', view: view(), task: null, expect: 'active' },
]

for (const c of STAGE_CASES) {
  test(`documentStage：${c.name}`, opts, () => {
    assert.equal(documentStage(c.view, c.task), c.expect)
  })
}

// ---------------------------------------------------------------------------
// 资料投影与命令
// ---------------------------------------------------------------------------

function asset(assetId       , overrides                       = {})              {
  return {
    assetId,
    role: 'input',
    source: 'upload',
    title: `资料 ${assetId}`,
    location: `uploads/${assetId}.png`,
    sessionId: null,
    taskId: null,
    createdAt: at(0),
    ...overrides,
  }
}

const ev = (seq       , type                    , payload        )              =>
  ({ seq, at: at(seq), projectId: 'proj', type, actor: 'user', payload })

test('projectStudioAssets：增删；其他事件只推进 seq；对不上抛错', opts, () => {
  const p = projectStudioAssets(EMPTY_STUDIO_ASSETS, [
    ev(1, 'studio.asset_added', { asset: asset('A1') }),
    ev(2, 'studio.asset_added', { asset: asset('A2') }),
    ev(3, 'timer.cleared', { timerId: 'x' }),
    ev(4, 'studio.asset_removed', { assetId: 'A1' }),
  ])
  assert.equal(p.seq, 4)
  assert.deepEqual([...p.assets.keys()], ['A2'])
  assert.throws(() => projectStudioAssets(p, [ev(5, 'studio.asset_added', { asset: asset('A2') })]), ProjectionError)
  assert.throws(() => projectStudioAssets(p, [ev(5, 'studio.asset_removed', { assetId: 'nope' })]), ProjectionError)
  assert.throws(() => projectStudioAssets(p, [ev(4, 'timer.cleared', { timerId: 'x' })]), ProjectionError)
})

async function rejects(run                       , code                )                {
  await assert.rejects(run, (e        ) => e instanceof StudioError && e.code === code, code)
}

test('资料命令：登记、去空白、拒绝条件、删除', opts, async () => {
  const ports = createMemoryPorts(at(10))
  let n = 0
  const cmd = createStudioCommands({ projectId: 'proj', ports, newAssetId: () => `A${++n}` })
  const input = { role: 'input'        , source: 'upload'        , title: ' 竞品导出流程.png ', location: ' uploads/flow.png ', sessionId: null, taskId: null }
  assert.deepEqual(await cmd.addAsset(input), { assetId: 'A1' })
  const events = await ports.events.read()
  assert.deepEqual(events.map((e) => [e.type, e.actor, e.payload]), [[
    'studio.asset_added',
    'user',
    { asset: { assetId: 'A1', role: 'input', source: 'upload', title: '竞品导出流程.png', location: 'uploads/flow.png', sessionId: null, taskId: null, createdAt: at(10) } },
  ]])
  assert.equal(ports.publisher.published.length, 1)

  await rejects(() => cmd.addAsset({ ...input, title: '  ' }), 'empty_field')
  await rejects(() => cmd.addAsset({ ...input, location: '' }), 'empty_field')
  await rejects(() => cmd.addAsset({ ...input, source: 'link', location: 'ftp://x' }), 'invalid_link')
  await rejects(() => cmd.addAsset({ ...input, location: 'uploads/flow.png' }), 'duplicate')
  assert.deepEqual(await cmd.addAsset({ ...input, source: 'link', title: 'RFC 4180', location: 'https://www.rfc-editor.org/rfc/rfc4180' }), { assetId: 'A2' })

  await cmd.removeAsset({ assetId: 'A1' })
  await rejects(() => cmd.removeAsset({ assetId: 'A1' }), 'unknown_asset')
  const after = projectStudioAssets(EMPTY_STUDIO_ASSETS, await ports.events.read())
  assert.deepEqual([...after.assets.keys()], ['A2'])
})

// ---------------------------------------------------------------------------
// 工作室条目
// ---------------------------------------------------------------------------

function proposal(proposalId       , status                        , overrides                         = {})                {
  return {
    proposalId,
    planId: 'P1',
    patch: { planId: 'P1', baseRev: 1, reason: 'T3 并入 T2\n顺序调整', ops: [] },
    features: [],
    tasks: [task('T2', 'A')],
    cancelledTaskIds: ['T3'],
    approvalReasons: [],
    issues: [],
    inboxItemId: `inbox-${proposalId}`,
    status,
    createdAt: at(5),
    resolvedAt: status === 'open' ? null : at(6),
    ...overrides,
  }
}

function input()                                                                                      {
  const tasks = [
    task('T1', 'A', { status: 'running' }),
    task('T2', 'A', { contract: contract({ inputs: [{ kind: 'path', ref: 'uploads/rfc.png', fromTaskId: null }] }) }),
    task('T5', 'A', { contract: contract({ inputs: [{ kind: 'doc', ref: 'uploads/rfc.png', fromTaskId: null }] }) }),
    task('T9', 'A', { status: 'cancelled', contract: contract({ inputs: [{ kind: 'path', ref: 'uploads/rfc.png', fromTaskId: null }] }) }),
  ]
  const plans             = {
    ...EMPTY_PROJECTION,
    tasks: new Map(tasks.map((t) => [t.taskId, t])),
    proposals: new Map([
      ['PR1', proposal('PR1', 'open')],
      ['PR2', proposal('PR2', 'applied', { patch: { planId: 'P1', baseRev: 2, reason: '拆分', ops: [] }, cancelledTaskIds: [], tasks: [] })],
    ]),
  }
  const items = [
    item('W1', { updatedAt: at(8) }),
    item('W2', { taskId: null, planId: null, kind: 'canvas', title: '白板', updatedAt: at(2) }),
    item('W3', { kind: 'diagram', title: '流程', taskId: 'T2', updatedAt: at(2) }),
  ]
  const documents                     = {
    ...EMPTY_DOCUMENTS,
    items: new Map(items.map((i) => [i.documentId, i])),
    suggestions: new Map([['S1', { ...suggestion('open'), suggestionId: 'S1', documentId: 'W3' }]]),
  }
  const assets                        = {
    seq: 0,
    assets: new Map([
      ['A1', asset('A1', { location: 'uploads/rfc.png', title: 'RFC 截图', createdAt: at(4) })],
      ['A2', asset('A2', { location: 'uploads/other', title: '无扩展名', createdAt: at(1) })],
      ['A3', asset('A3', { role: 'output', source: 'file', location: 'out/demo/export-demo.html', title: '导出示例页', sessionId: 's-1', taskId: 'T5', createdAt: at(7) })],
      ['A4', asset('A4', { source: 'link', location: 'https://example.com/a.b/c', title: '链接', createdAt: at(3) })],
    ]),
  }
  return { plans, documents, assets }
}

test('studioEntries：工作项、报告、资料各自的字段，按时间降序', opts, () => {
  assert.deepEqual(studioEntries(input()), [
    {
      entryId: 'document:W1', category: 'document', subtype: '文档', title: '文档 W1', subtitle: 'T1 Task T1 · 进行中',
      at: at(8), linked: true, target: { kind: 'document', documentId: 'W1' }, sessionId: null, removable: false,
    },
    {
      entryId: 'output:A3', category: 'output', subtype: 'HTML', title: '导出示例页', subtitle: '已关联会话',
      at: at(7), linked: true, target: { kind: 'asset', assetId: 'A3' }, sessionId: 's-1', removable: true,
    },
    {
      entryId: 'report:PR2', category: 'report', subtype: '重规划', title: '重规划：拆分', subtitle: '已应用 · 取消 0 个任务 · 改动 0 个任务',
      at: at(6), linked: true, target: { kind: 'plan', planId: 'P1' }, sessionId: null, removable: false,
    },
    {
      entryId: 'report:PR1', category: 'report', subtype: '重规划', title: '重规划：T3 并入 T2 顺序调整', subtitle: '待审核 · 取消 1 个任务 · 改动 1 个任务',
      at: at(5), linked: true, target: { kind: 'inbox', itemId: 'inbox-PR1' }, sessionId: null, removable: false,
    },
    {
      entryId: 'input:A1', category: 'input', subtype: '上传', title: 'RFC 截图', subtitle: '未绑定 · T2、T5 的契约输入',
      at: at(4), linked: false, target: { kind: 'asset', assetId: 'A1' }, sessionId: null, removable: true,
    },
    {
      entryId: 'input:A4', category: 'input', subtype: '链接', title: '链接', subtitle: '未绑定 · 等待被任务引用',
      at: at(3), linked: false, target: { kind: 'asset', assetId: 'A4' }, sessionId: null, removable: true,
    },
    {
      entryId: 'document:W2', category: 'document', subtype: '画布', title: '白板', subtitle: '手动打开 · 进行中',
      at: at(2), linked: false, target: { kind: 'document', documentId: 'W2' }, sessionId: null, removable: false,
    },
    {
      entryId: 'document:W3', category: 'document', subtype: '图表', title: '流程', subtitle: 'T2 Task T2 · 待确认',
      at: at(2), linked: true, target: { kind: 'document', documentId: 'W3' }, sessionId: null, removable: false,
    },
    {
      entryId: 'input:A2', category: 'input', subtype: '上传', title: '无扩展名', subtitle: '未绑定 · 等待被任务引用',
      at: at(1), linked: false, target: { kind: 'asset', assetId: 'A2' }, sessionId: null, removable: true,
    },
  ])
})

test('studioEntries：file 资料没有扩展名时 subtype 为「文件」；重规划标题截到 40 个码点', opts, () => {
  const base = input()
  const long = '一'.repeat(45)
  const entries = studioEntries({
    plans: { ...base.plans, proposals: new Map([['PR1', proposal('PR1', 'stale', { patch: { planId: 'P1', baseRev: 1, reason: long, ops: [] } })]]) },
    documents: EMPTY_DOCUMENTS,
    assets: { seq: 0, assets: new Map([['A9', asset('A9', { role: 'output', source: 'file', location: 'out.d/README', sessionId: 's-2' })]]) },
  })
  assert.deepEqual(entries.map((e) => [e.entryId, e.subtype, e.title, e.subtitle]), [
    ['report:PR1', '重规划', `重规划：${'一'.repeat(40)}`, '已失效 · 取消 1 个任务 · 改动 1 个任务'],
    ['output:A9', '文件', '资料 A9', '已关联会话'],
  ])
})

test('studioEntries：每次评审出一张「评审」报告；任务不在投影里的跳过', opts, () => {
  const base = input()
  const task = [...base.plans.tasks.values()][0]
  const events = [
    ev(1, 'review.recorded', { taskId: task.taskId, verdict: 'pass', note: '', topicId: 'topic-1', topicName: '导出 API', sessionId: 's-1' }),
    ev(2, 'review.recorded', { taskId: task.taskId, verdict: 'needs_revision', note: '缺测试', topicId: null, topicName: null, sessionId: null }),
    ev(3, 'review.recorded', { taskId: 'T404', verdict: 'pass', note: '', topicId: null, topicName: null, sessionId: null }),
  ]
  const entries = studioEntries({ plans: base.plans, documents: EMPTY_DOCUMENTS, assets: { seq: 0, assets: new Map() }, reviews: projectReviews(events) })
    .filter((e) => e.subtype === '评审')
  assert.deepEqual(entries.map((e) => [e.entryId, e.category, e.title, e.subtitle, e.linked, e.sessionId, e.target, e.removable]), [
    ['report:review-2', 'report', `评审报告：${task.taskId} ${task.title}`, 'reviewer 子代理 · 退回', false, null, { kind: 'plan', planId: task.planId }, false],
    ['report:review-1', 'report', `评审报告：${task.taskId} ${task.title}`, 'reviewer 子代理 · 主题「导出 API」· pass', true, 's-1', { kind: 'plan', planId: task.planId }, false],
  ])
})
