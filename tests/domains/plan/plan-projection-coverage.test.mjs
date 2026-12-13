/**
 * plan-projection 行覆盖：plan.created 的 Feature / 任务 id 冲突，以及未知事件类型报错。
 * 规则见 src/domains/plan/plan-projection.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, ProjectionError, projectEvents } = await import('../../../src/domains/plan/index.ts')

const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'

function event(seq, type, payload) {
  return { seq, at: NOW, projectId: 'proj', type, actor: 'plugin', payload }
}

test('projectEvents：plan.created 里的 Feature id 已在投影里时抛 ProjectionError', () => {
  const base = { ...EMPTY_PROJECTION, seq: 1, features: new Map([['F1', feature('F1')]]) }

  assert.throws(
    () => projectEvents(base, [event(2, 'plan.created', {
      plan: plan(),
      features: [feature('F1')],
      tasks: [],
    })]),
    (error) => error instanceof ProjectionError
      && error.seq === 2
      && error.message.includes('Feature 已存在：F1'),
 )
})

test('projectEvents：plan.created 里的任务 id 已在投影里时抛 ProjectionError', () => {
  const base = { ...EMPTY_PROJECTION, seq: 1, tasks: new Map([['T1', task('T1', 'F1')]]) }

  assert.throws(
    () => projectEvents(base, [event(2, 'plan.created', {
      plan: plan(),
      features: [],
      tasks: [task('T1', 'F1')],
    })]),
    (error) => error instanceof ProjectionError
      && error.seq === 2
      && error.message.includes('任务已存在：T1'),
 )
})

test('projectEvents：不在任何分类里的未知事件类型直接报错，不静默推进 seq', () => {
  const unknown = event(1, 'future.event', {})

  assert.throws(
    () => projectEvents(EMPTY_PROJECTION, [unknown]),
    /未处理的事件类型：future\.event/,
 )
})
