/**
 * 看门狗规则：表格驱动。规则正文见 src/domains/plan/watchdog.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 * 默认：NOW = 06:00；assignment X1 → 任务 T1，会话 S1，05:32 开工，时限 5 / 15 / 180 / 10 分钟。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { evaluateLeases } = await import('../../../src/domains/plan/index.ts')

const { NOW, assignment, plan, session, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const at = (hhmm) => `2026-12-05T${hhmm}:00.000Z`

const RUNNING_T1 = [task('T1', 'A', { status: 'running' })]
/** 在跑、5 分钟前有进展：健康。 */
const HEALTHY_X1 = assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:55') })
const LIVE_S1 = [session('S1')]

function hit(kind                   , action               , extra                    = {})           {
  return { kind, key: `${kind}:X1`, assignmentId: 'X1', taskId: 'T1', sessionId: 'S1', action, ...extra }
}

const CASES                  = [
  // --- 候选 -----------------------------------------------------------------
  { name: '在跑、15 分钟内有进展：不产生信号', expect: [] },
  {
    name: 'reserved 和 released 的 assignment 不评估',
    assignments: [
      assignment('X1', 'T1', { state: 'reserved', sessionId: null, dispatchedAt: null, startedAt: null }),
      assignment('X2', 'T1', { state: 'released', sessionId: null }),
    ],
    sessions: [],
    expect: [],
  },
  {
    name: '任务已 done 的 assignment 跳过（投影滞后）',
    tasks: [task('T1', 'A', { status: 'done' })],
    sessions: [],
    expect: [],
  },
  {
    name: '任务找不到的 assignment 跳过',
    tasks: [],
    sessions: [],
    expect: [],
  },

  // --- 会话丢失 -------------------------------------------------------------
  {
    name: 'sessionId 为 null：lost_session → reclaim',
    assignments: [assignment('X1', 'T1', { sessionId: null })],
    sessions: [],
    expect: [hit('lost_session', 'reclaim', { sessionId: null })],
  },
  {
    name: 'session/list 里没有这个会话：reclaim',
    sessions: [session('S2')],
    expect: [hit('lost_session', 'reclaim')],
  },
  {
    name: '会话已归档：reclaim',
    sessions: [session('S1', { archived: true })],
    expect: [hit('lost_session', 'reclaim')],
  },
  {
    name: '任务 blocked 时会话丢失照样 reclaim',
    tasks: [task('T1', 'A', { status: 'blocked' })],
    sessions: [],
    expect: [hit('lost_session', 'reclaim')],
  },

  // --- 审批挂起 -------------------------------------------------------------
  {
    name: '审批挂起 3 分钟：approval_pending → alert',
    sessions: [session('S1', { running: true, pendingApprovalSince: at('05:57') })],
    expect: [hit('approval_pending', 'alert')],
  },
  {
    name: '审批挂起 2 分钟：还不告警（阈值 3 分钟）',
    sessions: [session('S1', { running: true, pendingApprovalSince: at('05:58') })],
    expect: [],
  },
  {
    name: '审批挂起 1 分钟：不告警，也不按停滞询问（审批期间不注入）',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: null })],
    sessions: [session('S1', { pendingApprovalSince: at('05:59') })],
    expect: [],
  },
  {
    name: '审批告警已在收件箱：不重复；也不补发 policies',
    plans: [plan({ policiesRev: 2 })],
    sessions: [session('S1', { pendingApprovalSince: at('04:48') })],
    handledKeys: ['approval_pending:X1'],
    expect: [],
  },

  // --- 不计时的任务状态 -----------------------------------------------------
  {
    name: '任务 blocked：时限暂停',
    tasks: [task('T1', 'A', { status: 'blocked' })],
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:00') })],
    expect: [],
  },
  {
    name: '任务 in_review：不再按停滞检查',
    tasks: [task('T1', 'A', { status: 'in_review' })],
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:00') })],
    sessions: [session('S1', { running: false, lastEventAt: at('05:00') })],
    expect: [],
  },

  // --- stale_dispatch -------------------------------------------------------
  {
    name: '投递 6 分钟没开工：stale_dispatch → status_query',
    tasks: [task('T1', 'A', { status: 'dispatched' })],
    assignments: [assignment('X1', 'T1', { state: 'dispatched', sessionId: 'S1', dispatchedAt: at('05:54'), startedAt: null })],
    sessions: [session('S1', { running: false, lastEventAt: null })],
    expect: [hit('stale_dispatch', 'status_query')],
  },
  {
    name: '投递 5 分钟整：到时限即触发',
    tasks: [task('T1', 'A', { status: 'dispatched' })],
    assignments: [assignment('X1', 'T1', { state: 'dispatched', sessionId: 'S1', dispatchedAt: at('05:55'), startedAt: null })],
    sessions: [session('S1', { running: false, lastEventAt: null })],
    expect: [hit('stale_dispatch', 'status_query')],
  },
  {
    name: '投递 4 分钟：还在时限内',
    tasks: [task('T1', 'A', { status: 'dispatched' })],
    assignments: [assignment('X1', 'T1', { state: 'dispatched', sessionId: 'S1', dispatchedAt: at('05:56'), startedAt: null })],
    sessions: [session('S1', { running: false, lastEventAt: null })],
    expect: [],
  },
  {
    name: '已投递且会话在跑（回合已开始、还没上报）：不算 stale_dispatch',
    tasks: [task('T1', 'A', { status: 'dispatched' })],
    assignments: [assignment('X1', 'T1', { state: 'dispatched', sessionId: 'S1', dispatchedAt: at('05:40'), startedAt: null })],
    sessions: [session('S1', { running: true })],
    expect: [],
  },

  // --- silent_idle ----------------------------------------------------------
  {
    name: '会话空闲 15 分钟、空闲后没有上报：silent_idle → status_query',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:40') })],
    sessions: [session('S1', { running: false, lastEventAt: at('05:45') })],
    expect: [hit('silent_idle', 'status_query')],
  },
  {
    name: '空闲前最后一次上报晚于最后事件：不算 silent_idle',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:46') })],
    sessions: [session('S1', { running: false, lastEventAt: at('05:45') })],
    expect: [],
  },
  {
    name: '空闲 9 分钟：还在上报宽限内',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: null })],
    sessions: [session('S1', { running: false, lastEventAt: at('05:51') })],
    expect: [],
  },

  // --- stalled --------------------------------------------------------------
  {
    name: '会话在跑、16 分钟没有进展：stalled → status_query',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:44') })],
    expect: [hit('stalled', 'status_query')],
  },
  {
    name: '从没上报过进展：按开工时间算停滞',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: null, startedAt: at('05:32') })],
    expect: [hit('stalled', 'status_query')],
  },
  {
    name: '14 分钟没有进展：还在心跳时限内',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:46') })],
    expect: [],
  },

  // --- 阶梯 -----------------------------------------------------------------
  {
    name: '询问 10 分钟仍无回应：mark_suspect',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:30') })],
    openQueries: [{ assignmentId: 'X1', at: at('05:50') }],
    injections: [{ sessionId: 'S1', at: at('05:50') }],
    expect: [hit('stalled', 'mark_suspect')],
  },
  {
    name: '询问 5 分钟：等回应，不重复询问',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:30') })],
    openQueries: [{ assignmentId: 'X1', at: at('05:55') }],
    injections: [{ sessionId: 'S1', at: at('05:55') }],
    expect: [],
  },
  {
    name: '任务已是 suspect：不再产生时限信号',
    tasks: [task('T1', 'A', { status: 'suspect' })],
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:00') })],
    openQueries: [{ assignmentId: 'X1', at: at('05:20') }],
    expect: [],
  },
  {
    name: '60 分钟内已注入 3 次：限频，直接 mark_suspect',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:30') })],
    injections: [
      { sessionId: 'S1', at: at('05:05') },
      { sessionId: 'S1', at: at('05:20') },
      { sessionId: 'S1', at: at('05:40') },
    ],
    expect: [hit('stalled', 'mark_suspect')],
  },
  {
    name: '60 分钟以前的注入不计入限频',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:30') })],
    injections: [
      { sessionId: 'S1', at: at('05:00') },
      { sessionId: 'S1', at: at('05:20') },
      { sessionId: 'S1', at: at('05:40') },
    ],
    expect: [hit('stalled', 'status_query')],
  },
  {
    name: '10 分钟冷却内：不询问',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:30') })],
    injections: [{ sessionId: 'S1', at: at('05:51') }],
    expect: [],
  },
  {
    name: '别的会话的注入不影响本会话',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:30') })],
    injections: [{ sessionId: 'S2', at: at('05:59') }],
    expect: [hit('stalled', 'status_query')],
  },

  // --- overrun --------------------------------------------------------------
  {
    name: '开工 181 分钟：overrun → alert',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', startedAt: at('02:59'), lastProgressAt: at('05:55') })],
    expect: [hit('overrun', 'alert')],
  },
  {
    name: 'overrun 告警已在收件箱：不重复',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', startedAt: at('02:59'), lastProgressAt: at('05:55') })],
    handledKeys: ['overrun:X1'],
    expect: [],
  },
  {
    name: '同时停滞和超时：只按停滞走阶梯',
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', startedAt: at('02:59'), lastProgressAt: at('05:30') })],
    expect: [hit('stalled', 'status_query')],
  },

  // --- policies_behind ------------------------------------------------------
  {
    name: '计划 policies 比契约新：resend_policies，key 带版本',
    plans: [plan({ policiesRev: 2 })],
    tasks: [task('T1', 'A', { status: 'running', contract: { policiesRev: 1 } })],
    expect: [hit('policies_behind', 'resend_policies', { key: 'policies_behind:X1@2' })],
  },
  {
    name: '这一版 policies 已补发过：不重复',
    plans: [plan({ policiesRev: 2 })],
    tasks: [task('T1', 'A', { status: 'running', contract: { policiesRev: 1 } })],
    handledKeys: ['policies_behind:X1@2'],
    expect: [],
  },
  {
    name: '补发 policies 也受冷却限制',
    plans: [plan({ policiesRev: 2 })],
    tasks: [task('T1', 'A', { status: 'running', contract: { policiesRev: 1 } })],
    injections: [{ sessionId: 'S1', at: at('05:55') }],
    expect: [],
  },
  {
    name: '超时和 policies 落后可以同时出现，overrun 在前',
    plans: [plan({ policiesRev: 3 })],
    tasks: [task('T1', 'A', { status: 'running', contract: { policiesRev: 1 } })],
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', startedAt: at('02:59'), lastProgressAt: at('05:55') })],
    expect: [hit('overrun', 'alert'), hit('policies_behind', 'resend_policies', { key: 'policies_behind:X1@3' })],
  },

  // --- 多个 assignment ------------------------------------------------------
  {
    name: '多个 assignment 按输入顺序输出',
    tasks: [task('T1', 'A', { status: 'running' }), task('T2', 'B', { status: 'running' })],
    assignments: [
      assignment('X2', 'T2', { sessionId: 'S2', lastProgressAt: at('05:40') }),
      assignment('X1', 'T1', { sessionId: null }),
    ],
    sessions: [session('S2')],
    expect: [
      { kind: 'stalled', key: 'stalled:X2', assignmentId: 'X2', taskId: 'T2', sessionId: 'S2', action: 'status_query' },
      { kind: 'lost_session', key: 'lost_session:X1', assignmentId: 'X1', taskId: 'T1', sessionId: null, action: 'reclaim' },
    ],
  },
]

for (const c of CASES) {
  test(`看门狗：${c.name}`, ruleOptions('watchdog'), () => {
    const input                = {
      now: NOW,
      plans: c.plans ?? [plan()],
      tasks: c.tasks ?? RUNNING_T1,
      assignments: c.assignments ?? [HEALTHY_X1],
      sessions: c.sessions ?? LIVE_S1,
      openQueries: c.openQueries ?? [],
      injections: c.injections ?? [],
      handledKeys: c.handledKeys ?? [],
      suspensions: [],
    }
    const actual = evaluateLeases(input).map(({ kind, key, assignmentId, taskId, sessionId, action }) => ({
      kind,
      key,
      assignmentId,
      taskId,
      sessionId,
      action,
    }))
    assert.deepEqual(actual, c.expect)
  })
}

test('看门狗：每条 finding 都有非空 evidence', ruleOptions('watchdog'), () => {
  const findings = evaluateLeases({
    now: NOW,
    plans: [plan()],
    tasks: RUNNING_T1,
    assignments: [assignment('X1', 'T1', { sessionId: null })],
    sessions: [],
    openQueries: [],
    injections: [],
    handledKeys: [],
    suspensions: [],
  })
  assert.equal(findings.length, 1)
  assert.ok(findings[0] .evidence.trim().length > 0)
})
