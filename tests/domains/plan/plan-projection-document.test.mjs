/**
 * 投影补齐：`document.created` 把 documentId 记到对应任务上（只在该任务尚未挂文档时）。
 * 文档正文与批注属于 L5 的 document 域，L4 只固定投影里这一个字段的写入。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, projectEvents } = await import('../../../src/domains/plan/index.ts')
const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const AT = '2026-12-05T06:00:00.000Z'

function ev(seq, type, payload) {
  return { seq, at: AT, projectId: 'proj', type, actor: 'topic', payload }
}

function created(seq = 1) {
  return ev(seq, 'plan.created', {
    plan: plan({ status: 'approved' }),
    features: [feature('A')],
    tasks: [task('T1', 'A', { status: 'pending', readySince: null })],
  })
}

test('projectEvents：document.created 把 documentId 记到任务上', () => {
  const base = projectEvents(EMPTY_PROJECTION, [created()])
  const projected = projectEvents(base, [
    ev(2, 'document.created', { item: { documentId: 'D1', planId: 'P1', taskId: 'T1', title: '工作项' } }),
  ])
  assert.equal(projected.tasks.get('T1')?.documentId, 'D1')
})

test('projectEvents：任务已有文档或事件未挂任务时不覆盖', () => {
  const base = projectEvents(EMPTY_PROJECTION, [created()])
  const withTask = projectEvents(base, [
    ev(2, 'document.created', { item: { documentId: 'D1', planId: 'P1', taskId: 'T1', title: '工作项' } }),
  ])
  const second = projectEvents(withTask, [
    ev(3, 'document.created', { item: { documentId: 'D2', planId: 'P1', taskId: 'T1', title: '另一个工作项' } }),
  ])
  assert.equal(second.tasks.get('T1')?.documentId, 'D1')

  const unbound = projectEvents(base, [
    ev(4, 'document.created', { item: { documentId: 'D3', planId: 'P1', taskId: null, title: '计划级文档' } }),
  ])
  assert.equal(unbound.tasks.get('T1')?.documentId, null)
})
