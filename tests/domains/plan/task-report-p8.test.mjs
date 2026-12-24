/**
 * cowork_task_report 的 P8 补充（模块 task-report-p8）：progress 完成度进 assignment.progress，done 的 handoff 进 message.posted。
 * 规则正文见 src/domains/plan/task-report.ts 文件头第二节第 1、2 条的 P8 说明。期望值是规则的定义，DSH 补实现时不得修改。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { handleTaskReport } = await import('../../../src/domains/plan/index.ts')

const { NOW, assignment, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('task-report-p8')

const HANDOFF = {
  summary: '完成',
  head: 'abc123',
  changedPaths: ['src/a.ts'],
  commands: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
  openQuestions: ['分页大小要不要可配'],
  outputs: [{ kind: 'path', ref: 'docs/export.md', fromTaskId: 'T1' }],
}

function input(report) {
  return {
    projectId: 'proj',
    now: NOW,
    report: { kind: 'progress', taskId: 'T1', planRev: 1, body: '进展', ...report },
    caller: { topicId: 'X', sessionId: 'S-X' },
    task: task('T1', 'F1', { status: 'running', scope: ['src/'] }),
    assignments: [assignment('A1', 'T1', { topicId: 'X', sessionId: 'S-X', state: 'running' })],
    sessionTokens: 120_000,
    newMsgId: () => 'M1',
    newInboxItemId: () => 'I1',
  }
}

const find = (events, type) =>
  events.find((e) => e.type === type)

test('progress 带完成度：assignment.progress 记下，越界夹到 [0, 1]', opts, () => {
  const cases = [[0.72, 0.72], [1.4, 1], [-0.2, 0], [Number.NaN, undefined], [undefined, undefined]]
  for (const [given, expected] of cases) {
    const out = handleTaskReport(input(given === undefined ? {} : { progress: given }))
    const progress = find(out.events, 'assignment.progress')
    const want = { assignmentId: 'A1', at: NOW, sessionTokens: 120_000 }
    if (expected !== undefined) want['progress'] = expected
    assert.deepEqual(progress?.payload, want, `progress = ${String(given)}`)
  }
})

test('非 progress 的上报不带完成度', opts, () => {
  const out = handleTaskReport(input({ kind: 'question', progress: 0.5 }))
  assert.equal('progress' in (find(out.events, 'assignment.progress')?.payload ?? {}), false)
})

test('done 的 message.posted 带 handoff；其他 kind 不带', opts, () => {
  const done = handleTaskReport(input({ kind: 'done', handoff: HANDOFF }))
  assert.deepEqual(find(done.events, 'message.posted')?.payload.handoff, HANDOFF)
  const progress = handleTaskReport(input({}))
  assert.equal('handoff' in (find(progress.events, 'message.posted')?.payload ?? {}), false)
})
