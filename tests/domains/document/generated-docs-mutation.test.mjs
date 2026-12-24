/**
 * generated-docs 变异补充：摘要落点、排序、交接文案与行差异的边界。
 * 规则见 src/domains/document/generated-docs.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { generatedDocList, generatedDocView, lineDiff } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { feature, message, plan, task } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'
const T0 = Date.parse(NOW)
const at = (min) => new Date(T0 + min * 60_000).toISOString()

function event(seq, min, type, payload) {
  return { seq, at: at(min), projectId: 'proj', type, actor: 'plugin', payload }
}

function projection(overrides = {}) {
  return { ...EMPTY_PROJECTION, ...overrides }
}

const HANDOFF = {
  summary: '完成',
  head: 'abc123',
  changedPaths: ['src/a.ts'],
  commands: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
  openQuestions: [],
  outputs: [],
}

test('generatedDocList：计划里没有该任务的事件时，契约 at 用计划的 createdAt', () => {
  const input = {
    projection: projection({ plans: new Map([['P1', plan({ createdAt: at(7) })]]), tasks: new Map([['T1', task('T1', 'F1')]]) }),
    events: [],
  }
  const summary = generatedDocList(input).find((entry) => entry.docId === 'contract:T1')
  assert.equal(summary?.at, at(7))
})

test('generatedDocList：交接文档的标题和 planId 处理空任务与未知任务', () => {
  const events = [
    event(1, 0, 'message.posted', { message: message('M1', { taskId: null }), handoff: HANDOFF }),
    event(2, 1, 'message.posted', { message: message('M2', { taskId: 'T9' }), handoff: HANDOFF }),
  ]
  const summaries = generatedDocList({ projection: projection(), events })
  const m1 = summaries.find((entry) => entry.docId === 'handoff:M1')
  const m2 = summaries.find((entry) => entry.docId === 'handoff:M2')
  assert.equal(m1?.title, '交接')
  assert.equal(m1?.planId, null)
  assert.equal(m2?.title, '交接 · T9')
  assert.equal(m2?.planId, null)
})

test('generatedDocList：同一时刻的文档按 docId 升序，与 Map 插入顺序无关', () => {
  const plans = new Map([
    ['P3', plan({ planId: 'P3', updatedAt: at(0) })],
    ['P1', plan({ planId: 'P1', updatedAt: at(0) })],
    ['P2', plan({ planId: 'P2', updatedAt: at(0) })],
  ])
  const order = generatedDocList({ projection: projection({ plans }), events: [] })
    .map((entry) => entry.docId)
  assert.deepEqual(order, ['plan:P1', 'plan:P2', 'plan:P3'])
})

test('generatedDocList：契约 at 取 seq 最大的含该任务事件，不按数组顺序', () => {
  const events = [
    event(2, 3, 'plan.patched', {
      planId: 'P1', fromRev: 1, toRev: 2, patch: { planId: 'P1', baseRev: 1, reason: '', ops: [] },
      features: [], tasks: [task('T1', 'F1', { title: '新标题' })],
    }),
    event(1, 5, 'plan.created', { plan: plan(), features: [feature('F1')], tasks: [task('T1', 'F1')] }),
  ]
  const summary = generatedDocList({
    projection: projection({ plans: new Map([['P1', plan()]]), tasks: new Map([['T1', task('T1', 'F1')]]) }),
    events,
  }).find((entry) => entry.docId === 'contract:T1')
  assert.equal(summary?.at, at(3))
})

test('generatedDocView：契约差异跨过中间不含该任务的事件找上一版', () => {
  const v1 = task('T1', 'F1', { contract: { acceptance: ['旧验收'] } })
  const v2 = task('T1', 'F1', { contract: { acceptance: ['新验收'] } })
  const events = [
    event(1, 0, 'plan.created', { plan: plan(), features: [feature('F1')], tasks: [v1] }),
    event(2, 1, 'message.posted', { message: message('M1') }),
    event(3, 2, 'plan.patched', {
      planId: 'P1', fromRev: 1, toRev: 2, patch: { planId: 'P1', baseRev: 1, reason: '', ops: [] },
      features: [], tasks: [v2],
    }),
  ]
  const doc = generatedDocView('contract:T1', {
    projection: projection({ plans: new Map([['P1', plan()]]), tasks: new Map([['T1', v2]]) }),
    events,
  })
  assert.notEqual(doc?.diff, null)
  assert.ok(doc?.diff?.some((line) => line.op === 'add' && line.text === '- 新验收'))
})

test('generatedDocView：交接全文处理空任务、无 head 与空列表', () => {
  const empty = { summary: '完成', head: null, changedPaths: [], commands: [], openQuestions: [], outputs: [] }
  const events = [
    event(1, 0, 'message.posted', { message: message('M1', { taskId: null }), handoff: empty }),
  ]
  const doc = generatedDocView('handoff:M1', { projection: projection(), events })
  assert.equal(doc?.text, [
    '# 交接', '', '完成', '', 'HEAD：（无）', '', '## 改动', '（无）', '', '## 命令', '（无）', '', '## 未决问题', '（无）',
  ].join('\n'))
})

test('generatedDocView：未决问题非空时不再补一条「（无）」', () => {
  const handoff = {
    summary: '完成', head: 'abc', changedPaths: ['a'], commands: [], openQuestions: ['要不要重试'], outputs: [],
  }
  const events = [
    event(1, 0, 'message.posted', { message: message('M1'), handoff }),
  ]
  const doc = generatedDocView('handoff:M1', { projection: projection(), events })
  assert.equal(doc?.text.endsWith('## 未决问题\n- 要不要重试'), true)
})

test('lineDiff：循环下界包含首行与首列', () => {
  assert.deepEqual(lineDiff('A\nB', 'X\nA'), [
    { op: 'add', text: 'X' },
    { op: 'same', text: 'A' },
    { op: 'remove', text: 'B' },
  ])
  assert.deepEqual(lineDiff('A\nX\nB', 'X\nB\nA'), [
    { op: 'remove', text: 'A' },
    { op: 'same', text: 'X' },
    { op: 'same', text: 'B' },
    { op: 'add', text: 'A' },
  ])
})

test('lineDiff：相同行才记入公共子序列，且匹配长度为 +1', () => {
  assert.deepEqual(lineDiff('A\nB', 'X\nA'), [
    { op: 'add', text: 'X' },
    { op: 'same', text: 'A' },
    { op: 'remove', text: 'B' },
  ])
  assert.deepEqual(lineDiff('A\nB', 'B\nC'), [
    { op: 'remove', text: 'A' },
    { op: 'same', text: 'B' },
    { op: 'add', text: 'C' },
  ])
})

test('lineDiff：长度相同时先删后加', () => {
  assert.deepEqual(lineDiff('A', 'B'), [
    { op: 'remove', text: 'A' },
    { op: 'add', text: 'B' },
  ])
})

test('generatedDocView：计划全文只列本计划的 Feature', () => {
  const input = {
    projection: projection({
      plans: new Map([['P1', plan()]]),
      features: new Map([
        ['F1', feature('F1')],
        ['F2', feature('F2', { planId: 'P2', title: '别的计划' })],
      ]),
    }),
    events: [],
  }
  const doc = generatedDocView('plan:P1', input)
  assert.equal(doc?.text.includes('别的计划'), false)
  assert.equal(doc?.text.includes('## Feature F1'), true)
})
