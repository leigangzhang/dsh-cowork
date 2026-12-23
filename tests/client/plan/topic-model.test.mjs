/**
 * Pure topic-page view models: grouping, row metadata, inbox scoping and the
 * pending/history feed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  TOPIC_GROUP_LABEL,
  actionById,
  actionLabel,
  activeTopicCount,
  contextPercent,
  doneRowView,
  findTopic,
  formatElapsed,
  hasOpenSessionLink,
  inboxBelongsToTopic,
  inboxFirstLine,
  inboxHeadModel,
  inboxHistory,
  nextSelectedTopicId,
  noteInputModel,
  notificationLine,
  pendingActionButtons,
  pendingInbox,
  pendingThreadModel,
  quietLinesForTopic,
  relativeTime,
  resolveErrorText,
  resolveNote,
  scopedInboxForTopic,
  scopedNotificationsForTopic,
  selectedTaskIdsOf,
  selectedTopicTitle,
  sessionTopicOf,
  topicBadge,
  topicGroups,
  topicPanelUtcOffset,
  topicRowModel,
  topicStateSince,
  topicSubtitle,
  topicUtcOffset,
} = await import('../../../src/client/plan/topic-model.ts')
const { PanelApiError } = await import('../../../src/client/api.ts')

const NOW = '2026-12-05T09:16:00.000Z'
const T0 = '2026-12-05T09:00:00.000Z'
const T1 = '2026-12-05T09:01:00.000Z'
const T5 = '2026-12-05T09:05:00.000Z'

function topicView(overrides = {}) {
  return {
    topicId: 'topic-1',
    title: '统一收件箱',
    sessionId: 'mem-session-1',
    sessionState: 'running',
    sessionStateSince: T0,
    group: 'running',
    currentTaskId: 'T1',
    featureIds: ['F-inbox'],
    resumeCount: 0,
    summary: '',
    contextTokens: null,
    contextWindow: null,
    pendingInbox: 0,
    archived: false,
    ...overrides,
  }
}

function task(taskId, overrides = {}) {
  return {
    taskId,
    planId: 'P1',
    featureId: 'F-inbox',
    title: `任务 ${taskId}`,
    dependsOn: [],
    status: 'running',
    gate: 'none',
    attempts: 1,
    planRev: 1,
    readySince: null,
    documentId: null,
    contract: {},
    ...overrides,
  }
}

function inboxItem(itemId, overrides = {}) {
  return {
    itemId,
    kind: 'blocker',
    priority: 'normal',
    title: `标题 ${itemId}`,
    body: '正文',
    planId: 'P1',
    taskId: null,
    msgId: null,
    actions: [],
    createdAt: T0,
    resolvedAt: null,
    ...overrides,
  }
}

function projectionOf({ tasks = [], features = [], plans = [], assignments = [], inbox = [] } = {}) {
  return {
    plans: new Map(plans.map((entry) => [entry.planId, entry])),
    features: new Map(features.map((entry) => [entry.featureId, entry])),
    tasks: new Map(tasks.map((entry) => [entry.taskId, entry])),
    assignments: new Map(assignments.map((entry) => [entry.assignmentId, entry])),
    inbox: new Map(inbox.map((entry) => [entry.itemId, entry])),
    proposals: new Map(),
    suspensions: [],
  }
}

test('labels and simple formatters', () => {
  assert.equal(TOPIC_GROUP_LABEL.blocked, '阻塞')
  assert.equal(inboxFirstLine('\n  \n第一行\n第二行'), '第一行')
  assert.equal(inboxFirstLine(''), '')
  assert.equal(relativeTime(T0, NOW), '16 分钟')
  assert.equal(relativeTime(NOW, NOW), '刚刚')
  assert.equal(relativeTime(T0, '2026-12-05T10:16:00.000Z'), '1 小时')
  assert.equal(relativeTime(T0, '2026-12-07T10:16:00.000Z'), '2 天')
  assert.equal(formatElapsed(null, NOW), '—')
  assert.equal(formatElapsed(T1, NOW), '15 分钟')
  assert.equal(formatElapsed('not-a-date', NOW), '—')
})

test('action labels use the item action first, then the table, then the raw id', () => {
  const item = inboxItem('I1', { actions: [{ actionId: 'accept', label: '仍然接受', primary: false }] })
  assert.equal(actionLabel(item, { actionId: 'accept', note: null }), '仍然接受')
  assert.equal(actionLabel(item, { actionId: 'allow_once', note: null }), '允许一次')
  assert.equal(actionLabel(item, { actionId: 'mystery', note: null }), 'mystery')
  assert.equal(resolveErrorText(new PanelApiError('approval_gone', 'x')), '审批请求已经失效')
  assert.equal(resolveErrorText(new Error('boom')), 'boom')
})

test('grouping keeps runtime order and counts active topics', () => {
  const topics = [
    topicView({ topicId: 't1', group: 'running' }),
    topicView({ topicId: 't2', group: 'blocked' }),
    topicView({ topicId: 't3', group: 'running' }),
    topicView({ topicId: 't4', group: 'resolved' }),
  ]
  const groups = topicGroups(topics)
  assert.deepEqual(groups.map((group) => group.group), ['blocked', 'running', 'resolved'])
  assert.deepEqual(groups[1].rows.map((row) => row.topicId), ['t1', 't3'])
  assert.equal(activeTopicCount(topics), 3)
})

test('topic badges cover blocked, unresponsive, approaching approval and none', () => {
  assert.deepEqual(topicBadge(topicView({ group: 'blocked' }), undefined), { label: '待审核', tone: 'danger' })
  assert.deepEqual(topicBadge(topicView({ sessionState: 'unresponsive' }), undefined), { label: '无响应', tone: 'warn' })
  assert.deepEqual(topicBadge(topicView(), task('T1', { status: 'suspect' })), { label: '无响应', tone: 'warn' })
  assert.deepEqual(topicBadge(topicView({ sessionState: 'awaiting_approval' }), undefined), { label: '审批挂起', tone: 'warn' })
  assert.equal(topicBadge(topicView(), task('T1')), null)
})

test('suspect state start prefers the earliest alert and otherwise uses the runtime timestamp', () => {
  const topic = topicView({ sessionState: 'awaiting_approval', sessionStateSince: T5 })
  const suspect = task('T1', { status: 'suspect' })
  const inbox = [
    inboxItem('A1', { kind: 'alert', taskId: 'T1', createdAt: T1 }),
    inboxItem('A2', { kind: 'alert', taskId: 'T1', createdAt: T0 }),
    inboxItem('A3', { kind: 'alert', taskId: 'T2', createdAt: '2026-12-05T08:00:00.000Z' }),
  ]
  assert.equal(topicStateSince(topic, suspect, inbox), T0)
  assert.equal(topicStateSince(topic, suspect, []), T5)
  assert.equal(topicStateSince(topic, undefined, inbox), T5)
})

test('subtitle covers suspect elapsed variants, summaries, queued waits and fallback', () => {
  const suspect = task('T1', { status: 'suspect' })
  assert.equal(
    topicSubtitle(topicView({ sessionState: 'awaiting_approval' }), suspect, T0, NOW),
    '空闲 16 分钟未上报 · 审批挂起',
  )
  assert.equal(topicSubtitle(topicView(), suspect, null, NOW), '空闲未上报')
  assert.equal(topicSubtitle(topicView({ summary: '摘要' }), undefined, null, NOW), '摘要')
  assert.equal(
    topicSubtitle(topicView({ group: 'queued', sessionId: null }), task('T1', { dependsOn: ['T0'] }), null, NOW),
    '等 T0 合并后由调度器开工，会话尚未创建',
  )
  assert.equal(
    topicSubtitle(topicView({ group: 'queued', sessionId: null }), task('T1'), null, NOW),
    '等前置任务合并后由调度器开工，会话尚未创建',
  )
  assert.equal(topicSubtitle(topicView(), task('T1', { title: '真实标题' }), null, NOW), '真实标题')
  assert.equal(topicSubtitle(topicView(), undefined, null, NOW), '')
})

test('context percentage caps at 100 and drops unusable readings', () => {
  assert.equal(contextPercent(topicView()), null)
  assert.equal(contextPercent(topicView({ contextTokens: 10, contextWindow: 0 })), null)
  assert.equal(contextPercent(topicView({ contextTokens: 64_000, contextWindow: 128_000 })), 50)
  assert.equal(contextPercent(topicView({ contextTokens: 200_000, contextWindow: 128_000 })), 100)
})

test('topicRowModel assembles every row field', () => {
  const tasks = new Map([['T1', task('T1', { status: 'suspect', title: '任务一' })]])
  const alerts = [inboxItem('IA', { kind: 'alert', taskId: 'T1', createdAt: T0 })]
  const row = topicRowModel(topicView({ sessionState: 'awaiting_approval', resumeCount: 2, contextTokens: 64_000, contextWindow: 128_000 }), {
    tasks,
    inbox: alerts,
    now: NOW,
    selected: true,
    menuOpen: true,
  })
  assert.equal(row.selected, true)
  assert.equal(row.resumeCount, 2)
  assert.equal(row.elapsed, '16 分钟')
  assert.equal(row.subtitle, '空闲 16 分钟未上报 · 审批挂起')
  assert.equal(row.pct, 50)
  assert.equal(row.meterActive, false)
  assert.equal(row.hasSession, true)
  assert.equal(row.menuOpen, true)
  assert.equal(row.hasMenuTask, true)
  assert.equal(row.menuTaskLabel, '在计划中查看 T1')
  assert.equal(row.filterLabel, '清除收件箱筛选')
  assert.equal(row.filterAria, '只看此主题的收件箱')
  assert.equal(row.currentTaskId, 'T1')
  assert.equal(row.hasTask, true)
  assert.equal(row.hasResume, true)
  assert.equal(row.resumeText, '续 2')
  assert.equal(row.hasBadge, true)
  assert.equal(row.badgeTone, 'warn')
  assert.equal(row.badgeLabel, '无响应')
  assert.equal(row.hasSubtitle, true)
  assert.equal(row.hasPct, true)
  assert.equal(row.meterAria, '上下文用量 50%')
  assert.equal(row.meterWidth, '50%')
  assert.equal(row.selectedAttr, 'true')
  assert.equal(row.meterActiveAttr, undefined)
  assert.equal(row.noSession, false)

  const idle = topicRowModel(topicView({ currentTaskId: null, sessionId: null, group: 'queued', contextTokens: 10, contextWindow: 100 }), {
    tasks: new Map(),
    inbox: [],
    now: NOW,
    selected: false,
    menuOpen: false,
  })
  assert.equal(idle.hasMenuTask, false)
  assert.equal(idle.menuTaskLabel, '')
  assert.equal(idle.hasSession, false)
  assert.equal(idle.filterLabel, '只看此主题的收件箱')
  assert.equal(idle.meterActive, false)
  assert.equal(idle.hasPct, true)
  assert.equal(idle.hasResume, false)
  assert.equal(idle.hasBadge, false)
  assert.equal(idle.noSession, true)
  assert.equal(idle.selectedAttr, undefined)

  const running = topicRowModel(topicView({ group: 'running', sessionState: 'running' }), {
    tasks: new Map(),
    inbox: [],
    now: NOW,
    selected: false,
    menuOpen: false,
  })
  assert.equal(running.meterActive, true)
  assert.equal(running.meterActiveAttr, 'true')
  assert.equal(running.badge, null)
  assert.equal(running.hasPct, false)
  assert.equal(running.meterAria, '上下文用量 0%')
})

test('selected task ids follow the feature ids plus the current task', () => {
  const projection = projectionOf({
    features: [
      { featureId: 'F-inbox', planId: 'P1' },
      { featureId: 'F-other', planId: 'P1' },
    ],
    tasks: [task('T1', { featureId: 'F-inbox' }), task('T2', { featureId: 'F-inbox' }), task('T9', { featureId: 'F-other' })],
  })
  assert.equal(selectedTaskIdsOf(null, projection).size, 0)
  const selected = topicView({ featureIds: ['F-inbox'], currentTaskId: 'T9' })
  assert.deepEqual([...selectedTaskIdsOf(selected, projection)].sort(), ['T1', 'T2', 'T9'])
})

test('inbox and notification scoping follow the selected topic', () => {
  const selected = topicView({ currentTaskId: 'T1', sessionId: 's-1' })
  const taskIds = new Set(['T1', 'T2'])
  const items = [
    inboxItem('I1', { taskId: 'T2' }),
    inboxItem('I2', { taskId: 'T1' }),
    inboxItem('I3', { sessionId: 's-1' }),
    inboxItem('I4', { taskId: 'T9', sessionId: 's-2' }),
  ]
  assert.equal(inboxBelongsToTopic(items[0], selected, taskIds), true)
  assert.equal(inboxBelongsToTopic(items[1], selected, taskIds), true)
  assert.equal(inboxBelongsToTopic(items[2], selected, taskIds), true)
  assert.equal(inboxBelongsToTopic(items[3], selected, taskIds), false)
  assert.equal(scopedInboxForTopic(items, null, taskIds).length, 4)
  assert.deepEqual(scopedInboxForTopic(items, selected, taskIds).map((item) => item.itemId), ['I1', 'I2', 'I3'])

  const notifications = [
    { seq: 1, taskId: 'T1', text: 'a' },
    { seq: 2, taskId: 'T9', text: 'b' },
    { seq: 3, taskId: null, text: 'c' },
  ]
  assert.equal(scopedNotificationsForTopic(notifications, null, taskIds).length, 3)
  assert.deepEqual(scopedNotificationsForTopic(notifications, selected, taskIds).map((entry) => entry.seq), [1])
})

test('sessionTopicOf prefers the item session, then the task feature topic', () => {
  const topics = [
    topicView({ topicId: 'topic-1', title: '主题一', sessionId: 's-1', featureIds: ['F-inbox'] }),
    topicView({ topicId: 'topic-2', title: '主题二', sessionId: null, featureIds: ['F-other'] }),
  ]
  const projection = projectionOf({
    tasks: [task('T1', { featureId: 'F-inbox' }), task('T2', { featureId: 'F-other' })],
  })
  assert.deepEqual(sessionTopicOf(inboxItem('I1', { sessionId: 's-1' }), topics, projection), { sessionId: 's-1', title: '主题一' })
  assert.deepEqual(sessionTopicOf(inboxItem('I2', { taskId: 'T1' }), topics, projection), { sessionId: 's-1', title: '主题一' })
  assert.equal(sessionTopicOf(inboxItem('I3', { taskId: 'T2' }), topics, projection), null)
  assert.equal(sessionTopicOf(inboxItem('I4'), topics, projection), null)
  assert.deepEqual(
    sessionTopicOf(inboxItem('I5', { sessionId: 's-new', title: '新标题' }), topics, projection),
    { sessionId: 's-new', title: '新标题' },
  )
})

test('topicUtcOffset reads the plan override or falls back to the default', () => {
  const snapshot = {
    plans: [{ planId: 'P1', runParams: { utcOffsetMinutes: 0 } }],
    projectRunParams: {},
  }
  assert.equal(topicUtcOffset(snapshot, 'P1'), 0)
  assert.equal(topicUtcOffset({ plans: [], projectRunParams: {} }, 'missing'), 480)
  const defaults = { plans: [{ planId: 'P1', runParams: {} }], projectRunParams: { utcOffsetMinutes: 60 } }
  assert.equal(topicUtcOffset(defaults, 'P1'), 60)
})

test('quiet lines show the latest dispatched assignment for the filtered topic', () => {
  const selected = topicView({ topicId: 'topic-1' })
  const assignments = [
    { assignmentId: 'A1', taskId: 'T1', topicId: 'topic-1', dispatchedAt: T1 },
    { assignmentId: 'A2', taskId: 'T2', topicId: null, dispatchedAt: T5 },
    { assignmentId: 'A3', taskId: 'T9', topicId: 'topic-9', dispatchedAt: null },
  ]
  assert.deepEqual(quietLinesForTopic(null, new Set(), assignments, 480), [])
  assert.deepEqual(quietLinesForTopic(selected, new Set(), assignments, 480), ['分配 · 开工 T1 · 17:01'])
  const none = [{ assignmentId: 'A4', taskId: 'T1', topicId: 'topic-1', dispatchedAt: null }]
  assert.deepEqual(quietLinesForTopic(selected, new Set(), none, 480), [])
  const byTask = [{ assignmentId: 'A5', taskId: 'T5', topicId: 'other', dispatchedAt: T5 }]
  assert.deepEqual(quietLinesForTopic(selected, new Set(['T5']), byTask, 480), ['分配 · 开工 T5 · 17:05'])
})

test('pending items are newest first and history mixes done items with notifications', () => {
  const inbox = [
    inboxItem('I1', { createdAt: T0, resolvedAt: null }),
    inboxItem('I2', { createdAt: T5, resolvedAt: null }),
    inboxItem('I3', { createdAt: T1, resolvedAt: T1, resolution: { actionId: 'answer', note: '好' } }),
    inboxItem('I4', { createdAt: T0, resolvedAt: T5, resolution: { actionId: 'open', note: null } }),
    inboxItem('I5', { createdAt: T0, resolvedAt: T5 }),
  ]
  assert.deepEqual(pendingInbox(inbox).map((item) => item.itemId), ['I2', 'I1'])
  const notifications = [
    { seq: 2, at: T5, text: '通知二', taskId: 'T1' },
    { seq: 1, at: T0, text: '通知一', taskId: null },
  ]
  const history = inboxHistory(inbox, notifications)
  assert.deepEqual(history.map((row) => (row.kind === 'done' ? row.item.itemId : `n${row.entry.seq}`)), ['n2', 'I3', 'n1'])
})

test('inbox head and pending thread model variants', () => {
  assert.deepEqual(inboxHeadModel(null, 2), {
    label: '收件箱 · 全部类型',
    showFilter: false,
    filterText: '',
    countText: '2 项 · 按时间从新到旧',
  })
  assert.equal(inboxHeadModel('主题一', 0).filterText, '只看「主题一」')

  const approval = inboxItem('I1', {
    kind: 'approval',
    title: '批准执行',
    body: '命令',
    approval: { requestId: 'R1', tool: 'shell', command: 'npm run check:repo-rules' },
    actions: [{ actionId: 'allow_once', label: '允许一次', primary: true }, { actionId: 'open_session', label: '去处理', primary: false }],
  })
  const approvalView = pendingThreadModel(approval, NOW)
  assert.equal(approvalView.lead, '命令')
  assert.equal(approvalView.isApproval, true)
  assert.equal(approvalView.isAlert, false)
  assert.equal(approvalView.code, 'npm run check:repo-rules')
  assert.equal(approvalView.body, null)
  assert.equal(approvalView.metaText, '挂起 16 分钟')
  assert.equal(approvalView.metaTone, 'warn')
  assert.equal(approvalView.avatarGlyph, '题')
  assert.equal(approvalView.avatarTone, undefined)
  assert.equal(approvalView.hasCode, true)
  assert.equal(approvalView.hasBody, false)
  assert.equal(approvalView.hasOpenSessionAction, true)
  assert.equal(approvalView.openSessionLabel, '去处理')

  const plain = inboxItem('I2', { kind: 'alert', title: '标题', body: '第一行\n第二行', actions: [{ actionId: 'answer', label: '回复', primary: true }] })
  const plainView = pendingThreadModel(plain, NOW)
  assert.equal(plainView.lead, '第一行')
  assert.equal(plainView.isAlert, true)
  assert.equal(plainView.metaTone, 'warn')
  assert.equal(plainView.avatarGlyph, '看')
  assert.equal(plainView.avatarTone, 'warn')
  assert.equal(plainView.code, null)
  assert.equal(plainView.hasCode, false)
  assert.equal(plainView.body, '第一行\n第二行')
  assert.equal(plainView.hasBody, true)
  assert.equal(plainView.hasAnswer, true)
  assert.equal(plainView.hasOpenSessionAction, false)
  assert.equal(plainView.openSessionLabel, '打开会话')

  const blank = inboxItem('I3', { body: '', approval: { requestId: 'R2', tool: 'read', command: null } })
  const blankView = pendingThreadModel(blank, NOW)
  assert.equal(blankView.lead, '标题 I3')
  assert.equal(blankView.code, null)
  assert.equal(blankView.body, null)
  assert.equal(blankView.metaText, '16 分钟')

  const missingTime = pendingThreadModel(inboxItem('I4', { createdAt: null }), NOW)
  assert.equal(missingTime.metaText, '')
  assert.equal(missingTime.metaTone, undefined)
  assert.equal(missingTime.avatarGlyph, '题')
})

test('resolveNote prefers an explicit override and trims the note box otherwise', () => {
  assert.equal(resolveNote('重试备注', { I1: '盒内' }, 'I1'), '重试备注')
  assert.equal(resolveNote(undefined, { I1: '  盒内  ' }, 'I1'), '盒内')
  assert.equal(resolveNote(undefined, {}, 'I1'), '')
})

test('pending action ordering, disabled states and helpers', () => {
  const item = inboxItem('I1', {
    actions: [
      { actionId: 'answer', label: '回复', primary: true },
      { actionId: 'cancel', label: '取消任务', primary: false },
      { actionId: 'revise', label: '退回修改', primary: false },
      { actionId: 'open_session', label: '打开会话', primary: false },
    ],
  })
  const buttons = pendingActionButtons(item, '', false)
  assert.deepEqual(buttons.map((button) => button.actionId), ['cancel', 'revise', 'answer'])
  assert.equal(buttons[0].testId, 'topics-inbox-action-I1-cancel')
  assert.equal(buttons[2].disabled, true)
  assert.equal(buttons[1].startsRevise, true)
  assert.equal(pendingActionButtons(item, '  原因', true)[2].disabled, true)
  assert.equal(pendingActionButtons(item, '原因', false)[2].disabled, false)
  assert.equal(hasOpenSessionLink(item, null), true)
  assert.equal(hasOpenSessionLink(inboxItem('I2'), { sessionId: 's' }), true)
  assert.equal(hasOpenSessionLink(inboxItem('I2'), null), false)
  assert.equal(actionById(item, 'revise')?.label, '退回修改')
  assert.equal(actionById(item, 'missing'), undefined)
})

test('note labels, resolved rows, notification lines and topic filter toggling', () => {
  assert.deepEqual(noteInputModel(true), { label: '修改要求', placeholder: '写下修改要求（可不写）', testIdPrefix: 'topics-inbox-note' })
  assert.deepEqual(noteInputModel(false), { label: '回复内容', placeholder: '写给主题的话', testIdPrefix: 'topics-inbox-note' })

  const doneWithNote = inboxItem('I1', {
    title: '标题',
    body: '\n正文第一行\n第二行',
    resolvedAt: T5,
    resolution: { actionId: 'answer', note: '按消息时间' },
    actions: [{ actionId: 'answer', label: '回复', primary: true }],
  })
  assert.deepEqual(doneRowView(doneWithNote, 480), {
    lead: '正文第一行',
    actionText: '回复',
    replyText: '按消息时间',
    clock: '17:05',
    bubbleText: '✓ 回复：按消息时间 · 17:05',
  })
  const doneNoNote = inboxItem('I2', { title: '标题二', body: '', resolvedAt: T1, resolution: { actionId: 'cancel', note: null } })
  assert.equal(doneRowView(doneNoNote, 480).lead, '标题二')
  assert.equal(doneRowView(doneNoNote, 480).replyText, '取消任务')
  assert.equal(doneRowView(doneNoNote, 480).bubbleText, '✓ 取消任务 · 17:01')
  const noResolution = inboxItem('I3', { resolvedAt: T5 })
  const fallback = doneRowView(noResolution, 480)
  assert.equal(fallback.actionText, '查看')
  assert.equal(fallback.replyText, '查看')
  assert.equal(fallback.clock, '17:05')
  assert.equal(notificationLine({ seq: 1, at: T5, text: '通知', taskId: null }, 480), '通知 · 17:05')
  assert.equal(nextSelectedTopicId('t1', 't1'), null)
  assert.equal(nextSelectedTopicId('t1', 't2'), 't2')
})

test('topic page helpers pick the default plan offset and selected topic', () => {
  const topics = [topicView({ topicId: 't1', title: '主题一' }), topicView({ topicId: 't2', title: '主题二' })]
  assert.equal(findTopic(topics, null), null)
  assert.equal(findTopic(topics, 'missing'), null)
  assert.equal(findTopic(topics, 't2')?.title, '主题二')
  assert.equal(selectedTopicTitle(null), null)
  assert.equal(selectedTopicTitle(topics[0]), '主题一')
  const snapshot = { plans: [], projectRunParams: {} }
  assert.equal(topicPanelUtcOffset(snapshot), 480)
  assert.equal(topicPanelUtcOffset({ plans: [{ planId: 'P1', createdAt: '2026-12-05T00:00:00.000Z', runParams: { utcOffsetMinutes: 60 } }], projectRunParams: {} }), 60)
})
