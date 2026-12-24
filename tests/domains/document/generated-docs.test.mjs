/**
 * 只读文档（P8，模块 generated-docs）：计划全文、补丁差异、任务契约、交接。规则正文见 src/domains/document/generated-docs.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { contractMarkdown, generatedDocList, generatedDocView, lineDiff } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { feature, message, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('generated-docs')
const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()
let seq = 0
const ev = (min, type, payload, actor = 'plugin') =>
  ({ seq: ++seq, at: at(min), projectId: 'proj', type, actor, payload })

const PLAN = plan({ planId: 'P1', rev: 2, goal: '导出功能', createdAt: at(0), updatedAt: at(5) })
const FA = feature('FA', { title: '后端 export API' })
const FB = feature('FB', { title: '文档' })
const T1 = task('T1', 'FA', { title: 'schema 扩展', status: 'done' })
const contractOf = (acceptance) => ({ acceptance, inScope: ['src/export/'], estimate: { size: 'M', tokens: 50_000, minutes: 45 } })
const T2_V1 = task('T2', 'FA', { title: 'export API', status: 'running', dependsOn: ['T1'], contract: contractOf(['导出 CSV']) })
const T2 = task('T2', 'FA', { title: 'export API', status: 'running', dependsOn: ['T1'], contract: contractOf(['导出 CSV', '导出 JSON']) })
const PROPOSAL = {
  proposalId: 'PR1',
  planId: 'P1',
  patch: { planId: 'P1', baseRev: 2, reason: 'T4 停滞 3 轮', ops: [] },
  features: [],
  tasks: [task('T4a', 'FA', { title: 'export 按钮' })],
  cancelledTaskIds: ['T4', 'T2'],
  approvalReasons: [],
  issues: [],
  inboxItemId: 'IN1',
  status: 'open',
  createdAt: at(6),
  resolvedAt: null,
}
const HANDOFF = {
  summary: '完成',
  head: 'abc123',
  changedPaths: ['src/a.ts'],
  commands: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
  openQuestions: [],
  outputs: [{ kind: 'path', ref: 'docs/export.md', fromTaskId: 'T1' }],
}

const projection = {
  ...EMPTY_PROJECTION,
  plans: new Map([['P1', PLAN]]),
  features: new Map([['FA', FA], ['FB', FB]]),
  tasks: new Map([['T1', T1], ['T2', T2]]),
  proposals: new Map([['PR1', PROPOSAL]]),
}
seq = 0
const EVENTS = [
  ev(0, 'plan.created', { plan: PLAN, features: [FA, FB], tasks: [T1, T2_V1] }),
  ev(3, 'plan.patched', { planId: 'P1', fromRev: 1, toRev: 2, patch: { planId: 'P1', baseRev: 1, reason: '', ops: [] }, features: [], tasks: [T2] }),
  ev(4, 'message.posted', { message: message('M1', { kind: 'done', taskId: 'T1' }), handoff: HANDOFF }),
  ev(4, 'message.posted', { message: message('M2', { taskId: 'T2' }) }),
]
const input = { projection, events: EVENTS }

const T2_TEXT = '# 契约 · T2 export API\n\n## 目标\n完成任务\n\n## 验收\n- 导出 CSV\n- 导出 JSON\n\n## 写集合\n- src/export/\n\n估计：M · 50000 token · 45 分 · 风险 low · 评审 independent'

test('generatedDocList：四种文档，按时间降序', opts, () => {
  assert.deepEqual(generatedDocList(input), [
    { docId: 'patch:PR1', kind: 'patch', title: '补丁 v3：T4 停滞 3 轮', planId: 'P1', taskId: null, at: at(6) },
    { docId: 'plan:P1', kind: 'plan', title: '计划 v2 · 导出功能', planId: 'P1', taskId: null, at: at(5) },
    { docId: 'handoff:M1', kind: 'handoff', title: '交接 · T1', planId: 'P1', taskId: 'T1', at: at(4) },
    { docId: 'contract:T2', kind: 'contract', title: '契约 · T2 export API', planId: 'P1', taskId: 'T2', at: at(3) },
    { docId: 'contract:T1', kind: 'contract', title: '契约 · T1 schema 扩展', planId: 'P1', taskId: 'T1', at: at(0) },
  ])
})

test('generatedDocView：计划全文', opts, () => {
  const doc = generatedDocView('plan:P1', input)
  assert.equal(doc?.text, '# 计划 v2 · 导出功能\n\n状态：active · 批准：manual\n\n## 后端 export API\n- T1 schema 扩展（done）\n- T2 export API（running），依赖 T1\n\n## 文档\n（没有任务）')
  assert.equal(doc?.diff, null)
  assert.deepEqual(doc?.refs, [])
})

test('generatedDocView：补丁差异先删后加', opts, () => {
  const doc = generatedDocView('patch:PR1', input)
  assert.equal(doc?.text, '# 补丁 v3\n\nT4 停滞 3 轮\n\n状态：open')
  assert.deepEqual(doc?.diff, [
    { op: 'remove', text: 'T4' },
    { op: 'remove', text: 'T2 export API' },
    { op: 'add', text: 'T4a export 按钮' },
  ])
})

test('contractMarkdown 与契约文档的差异（有上一版才有 diff）', opts, () => {
  assert.equal(contractMarkdown(T2), T2_TEXT)
  const doc = generatedDocView('contract:T2', input)
  assert.equal(doc?.text, T2_TEXT)
  const lines = T2_TEXT.split('\n')
  assert.deepEqual(doc?.diff, lines.map((text) => ({ op: text === '- 导出 JSON' ? 'add' : 'same', text })))
  assert.equal(generatedDocView('contract:T1', input)?.diff, null)
  assert.equal(
    contractMarkdown(task('T9', 'FA', { title: '只读调研', contract: { outOfScope: ['src/'], outputs: ['调研报告'] } })),
    '# 契约 · T9 只读调研\n\n## 目标\n完成任务\n\n## 验收\n（未列出）\n\n## 写集合\n（只读）\n\n## 不改\n- src/\n\n## 产物\n- 调研报告\n\n估计：M · 50000 token · 风险 low · 评审 independent',
 )
})

test('generatedDocView：交接；未知 id 为 null', opts, () => {
  const doc = generatedDocView('handoff:M1', input)
  assert.equal(doc?.text, '# 交接 · T1\n\n完成\n\nHEAD：abc123\n\n## 改动\n- src/a.ts\n\n## 命令\n- npm run check:repo-rules → 0\n\n## 未决问题\n（无）')
  assert.deepEqual(doc?.refs, HANDOFF.outputs)
  assert.equal(generatedDocView('handoff:M2', input), null)
  assert.equal(generatedDocView('nope', input), null)
})

test('lineDiff：改一行 = 先删后加', opts, () => {
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nx\nc'), [
    { op: 'same', text: 'a' },
    { op: 'remove', text: 'b' },
    { op: 'add', text: 'x' },
    { op: 'same', text: 'c' },
  ])
})
