/**
 * cowork_task_report 的处理。规则正文见 src/domains/plan/task-report.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { TaskReportError, handleTaskReport } = await import('../../../src/domains/plan/index.ts')

const { NOW, assignment, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('task-report')

const HANDOFF = {
  summary: '完成',
  head: 'abc123',
  changedPaths: ['src/a.ts'],
  commands: [{ command: 'npm run check:repo-rules', exitCode: 0 }],
  openQuestions: [],
  outputs: [],
}

function input(
  report = {},
  taskOverrides = {},
  overrides = {},
) {
  let m = 0
  let i = 0
  return {
    projectId: 'proj',
    now: NOW,
    report: { kind: 'progress', taskId: 'T1', planRev: 1, body: '进展', ...report },
    caller: { topicId: 'X', sessionId: 'S-X' },
    task: task('T1', 'F1', { status: 'running', scope: ['src/'], ...taskOverrides }),
    assignments: [assignment('A1', 'T1', { topicId: 'X', sessionId: 'S-X', state: 'running' })],
    sessionTokens: 120_000,
    newMsgId: () => `M${++m}`,
    newInboxItemId: () => `I${++i}`,
    ...overrides,
  }
}

function brief(events                          )           {
  return events.map((e) => {
    if (e.type === 'task.status_changed') return `${e.payload.from}>${e.payload.to}:${e.payload.cause}`
    if (e.type === 'assignment.released') return `released:${e.payload.reason}`
    if (e.type === 'inbox.item_added') return `inbox:${e.payload.item.kind}`
    return e.type
  })
}

function rejects(i                , code       )       {
  assert.throws(() => handleTaskReport(i), (err        ) => err instanceof TaskReportError && err.code === code)
}

test('上报：progress 只记账，写消息与进展', opts, () => {
  const out = handleTaskReport(input())
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress'])
  assert.deepEqual(out.result, { ok: true, msgId: 'M1', disposition: 'recorded', inboxItemId: null, taskStatus: 'running' })
  assert.equal(out.wakeMaster, false)
  for (const e of out.events) {
    assert.equal(e.actor, 'topic')
    assert.equal(e.at, NOW)
    assert.equal(e.projectId, 'proj')
  }
  const posted = out.events[0]
  assert.ok(posted.type === 'message.posted')
  assert.deepEqual(posted.payload.message, {
    msgId: 'M1',
    from: { role: 'topic', topicId: 'X', sessionId: 'S-X' },
    to: { role: 'master' },
    kind: 'progress',
    taskId: 'T1',
    planRev: 1,
    priority: 'low',
    needsReply: false,
    body: '进展',
    refs: [],
    dedupeKey: 'progress:T1',
    createdAt: NOW,
  })
  const progress = out.events[1]
  assert.ok(progress.type === 'assignment.progress')
  assert.deepEqual(progress.payload, { assignmentId: 'A1', at: NOW, sessionTokens: 120_000 })
})

test('上报：dispatched 任务的首次上报 → running（first_turn）', opts, () => {
  const out = handleTaskReport(
    input({}, { status: 'dispatched' }, { assignments: [assignment('A1', 'T1', { topicId: 'X', state: 'dispatched' })] }),
 )
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress', 'dispatched>running:first_turn'])
  assert.equal(out.result.taskStatus, 'running')
})

test('上报：done 复核通过、需评审 → reported → in_review，assignment 不释放', opts, () => {
  const out = handleTaskReport(input({ kind: 'done', body: '做完了', handoff: HANDOFF }))
  assert.deepEqual(brief(out.events), [
    'message.posted',
    'assignment.progress',
    'running>reported:reported_done',
    'reported>in_review:review_requested',
  ])
  assert.deepEqual(out.result, { ok: true, msgId: 'M1', disposition: 'recorded', inboxItemId: null, taskStatus: 'in_review' })
  const posted = out.events[0]
  assert.ok(posted.type === 'message.posted')
  assert.equal(posted.payload.message.priority, 'normal')
  assert.equal(posted.payload.message.needsReply, false)
  assert.equal(posted.payload.message.dedupeKey, null)
})

test('上报：done 复核通过、reviewPolicy=none → done 并释放', opts, () => {
  const out = handleTaskReport(input({ kind: 'done', handoff: HANDOFF }, { contract: { reviewPolicy: 'none' } }))
  assert.deepEqual(brief(out.events), [
    'message.posted',
    'assignment.progress',
    'running>reported:reported_done',
    'reported>done:accepted',
    'released:done',
  ])
  const released = out.events[4]
  assert.ok(released.type === 'assignment.released')
  assert.equal(released.payload.assignmentId, 'A1')
  assert.equal(out.result.taskStatus, 'done')
})

test('上报：只读任务 done，无改动、无 HEAD 也通过', opts, () => {
  const out = handleTaskReport(
    input({ kind: 'done', handoff: { ...HANDOFF, head: null, changedPaths: [] } }, { scope: [], contract: { reviewPolicy: 'none' } }),
 )
  assert.equal(out.result.taskStatus, 'done')
})

test('上报：done 复核不过 → suspect + 收件箱 alert', opts, () => {
  const out = handleTaskReport(
    input({
      kind: 'done',
      body: '做完了\n细节',
      handoff: {
        ...HANDOFF,
        head: null,
        changedPaths: ['src/a.ts', 'web/x.tsx', 'docs/y.md'],
        commands: [
          { command: 'npm run check:repo-rules', exitCode: 0 },
          { command: 'npm run e2e', exitCode: 1 },
        ],
      },
    }),
 )
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress', 'running>suspect:reported_done', 'inbox:alert'])
  const change = out.events[2]
  assert.ok(change.type === 'task.status_changed')
  assert.equal(change.payload.note, '缺少 HEAD；越界改动：web/x.tsx；越界改动：docs/y.md；命令失败：npm run e2e（1）')
  const added = out.events[3]
  assert.ok(added.type === 'inbox.item_added')
  assert.deepEqual(added.payload.item, {
    itemId: 'I1',
    kind: 'alert',
    priority: 'high',
    title: 'T1 复核未过：做完了',
    body: '- 缺少 HEAD\n- 越界改动：web/x.tsx\n- 越界改动：docs/y.md\n- 命令失败：npm run e2e（1）\n\n做完了\n细节',
    planId: 'P1',
    taskId: 'T1',
    msgId: 'M1',
    actions: [
      { actionId: 'accept', label: '仍然接受', primary: true },
      { actionId: 'revise', label: '退回修改', primary: false },
    ],
    createdAt: NOW,
    resolvedAt: null,
  })
  assert.deepEqual(out.result, { ok: true, msgId: 'M1', disposition: 'inbox', inboxItemId: 'I1', taskStatus: 'suspect' })
  assert.equal(out.wakeMaster, false)
})

test('上报：只读任务有改动 → 越界', opts, () => {
  const out = handleTaskReport(input({ kind: 'done', handoff: { ...HANDOFF, head: null, changedPaths: ['a.md'] } }, { scope: [] }))
  const change = out.events[2]
  assert.ok(change.type === 'task.status_changed')
  assert.equal(change.payload.note, '越界改动：a.md')
})

test('上报：blocked → blocked + 收件箱 blocker，消息类型记 blocker', opts, () => {
  const body = '  需要 danger-full-access 审批才能继续跑端到端测试，请到会话里批准  \n第二行'
  const out = handleTaskReport(input({ kind: 'blocked', body }))
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress', 'running>blocked:blocker', 'inbox:blocker'])
  const posted = out.events[0]
  assert.ok(posted.type === 'message.posted')
  assert.equal(posted.payload.message.kind, 'blocker')
  assert.equal(posted.payload.message.priority, 'high')
  assert.equal(posted.payload.message.needsReply, true)
  const added = out.events[3]
  assert.ok(added.type === 'inbox.item_added')
  assert.equal(added.payload.item.title, 'T1 受阻：需要 danger-full-access 审批才能继续跑端到端测试，请到会话里')
  assert.equal(added.payload.item.body, body)
  assert.deepEqual(added.payload.item.actions, [
    { actionId: 'answer', label: '回复', primary: true },
    { actionId: 'cancel', label: '取消任务', primary: false },
  ])
  assert.deepEqual(out.result, { ok: true, msgId: 'M1', disposition: 'inbox', inboxItemId: 'I1', taskStatus: 'blocked' })
})

test('上报：已 blocked 再报 blocked 不重复转换，但仍进收件箱', opts, () => {
  const out = handleTaskReport(input({ kind: 'blocked' }, { status: 'blocked' }))
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress', 'inbox:blocker'])
})

test('上报：blocked 任务报 progress → 回到 running（answered）', opts, () => {
  const out = handleTaskReport(input({}, { status: 'blocked' }))
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress', 'blocked>running:answered'])
})

test('上报：suspect 任务报 question → running（status_answered），唤醒 master', opts, () => {
  const out = handleTaskReport(input({ kind: 'question', body: '用哪个接口？' }, { status: 'suspect' }))
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress', 'suspect>running:status_answered'])
  assert.deepEqual(out.result, { ok: true, msgId: 'M1', disposition: 'woke_master', inboxItemId: null, taskStatus: 'running' })
  assert.equal(out.wakeMaster, true)
})

test('上报：conflict → blocked，唤醒 master，不进收件箱', opts, () => {
  const out = handleTaskReport(input({ kind: 'conflict', conflictWith: { taskIds: ['T2'], paths: ['src/a.ts'] } }))
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress', 'running>blocked:blocker'])
  assert.equal(out.result.disposition, 'woke_master')
  assert.equal(out.wakeMaster, true)
})

test('上报：replan-request 不改状态，唤醒 master', opts, () => {
  const out = handleTaskReport(input({ kind: 'replan-request' }))
  assert.deepEqual(brief(out.events), ['message.posted', 'assignment.progress'])
  const posted = out.events[0]
  assert.ok(posted.type === 'message.posted')
  assert.equal(posted.payload.message.priority, 'normal')
  assert.equal(posted.payload.message.needsReply, true)
  assert.equal(out.result.disposition, 'woke_master')
})

test('上报被拒：按顺序检查，不消耗 id', opts, () => {
  let ids = 0
  const counting = { newMsgId: () => `M${++ids}`, newInboxItemId: () => `I${++ids}` }
  rejects(input({ body: 'x'.repeat(2001) }, {}, { task: null, ...counting }), 'body_too_long')
  rejects(input({}, {}, { task: null, ...counting }), 'unknown_task')
  rejects(input({}, { status: 'ready' }, counting), 'task_not_active')
  rejects(input({}, {}, { assignments: [assignment('A1', 'T1', { topicId: 'Y', state: 'running' })], ...counting }), 'not_assigned')
  rejects(input({}, {}, { assignments: [assignment('A1', 'T1', { topicId: 'X', state: 'reserved' })], ...counting }), 'not_assigned')
  rejects(input({}, {}, { assignments: [assignment('A1', 'T1', { topicId: 'X', state: 'released' })], ...counting }), 'not_assigned')
  rejects(input({ kind: 'done' }, {}, counting), 'missing_handoff')
  assert.equal(ids, 0)
})

test('上报：只看未释放的那条 assignment', opts, () => {
  const out = handleTaskReport(
    input({}, {}, {
      assignments: [
        assignment('A0', 'T1', { topicId: 'X', state: 'released' }),
        assignment('A1', 'T1', { topicId: 'X', state: 'running' }),
      ],
    }),
 )
  const progress = out.events[1]
  assert.ok(progress.type === 'assignment.progress')
  assert.equal(progress.payload.assignmentId, 'A1')
})
