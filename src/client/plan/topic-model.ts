/**
 * Pure view models for the topics page: grouping, row metadata, inbox scoping
 * and the pending/history feed. The TSX components only render these values.
 */
import {
  DEFAULT_RUN_PARAMS,
  type Assignment,
  type InboxAction,
  type InboxItem,
  type InboxResolution,
  type IsoTime,
  type NotificationEntry,
  type PanelSnapshot,
  type Task,
  type TaskId,
  type TopicGroup,
  type TopicId,
  type TopicView,
} from '../../protocol/index.ts'
import { effectiveRunParams, projectRunParamsDefaults } from '../../domains/plan/run-params.ts'
import { panelErrorText } from '../error-text.ts'
import { formatClock } from './plan-view-data.ts'
import type { PlanViewProjection } from './plan-view-data.ts'
import { selectPlan } from './plan-data.ts'

/** Group headings in the runtime's group order. */
export const TOPIC_GROUP_LABEL: Readonly<Record<TopicGroup, string>> = {
  blocked: '阻塞',
  running: '运行中',
  queued: '排队',
  idle: '空闲',
  resolved: '已解决',
}

/** Human labels for resolutions whose action is no longer on the item. */
const ACTION_LABEL: Readonly<Record<string, string>> = {
  open: '查看',
  open_session: '打开会话',
  approve: '批准',
  reject: '拒绝',
  allow_once: '允许一次',
  apply_patch: '批准补丁',
  reject_patch: '驳回补丁',
  answer: '回复',
  cancel: '取消任务',
  requeue: '重新派发',
  accept: '仍然接受',
  revise: '退回修改',
}

/** The first non-empty line of an inbox body. */
export function inboxFirstLine(body: string): string {
  return body.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? ''
}

/** Elapsed label used by topic rows and inbox cards. */
export function relativeTime(at: IsoTime, now: IsoTime): string {
  const minutes = Math.max(0, Math.floor((Date.parse(now) - Date.parse(at)) / 60_000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

/** Elapsed label, or an em dash when the timestamp is unusable. */
export function formatElapsed(since: IsoTime | null, now: IsoTime): string {
  if (since === null) return '—'
  if (!Number.isFinite(Date.parse(now) - Date.parse(since))) return '—'
  return relativeTime(since, now)
}

/** Label of one resolution action. */
export function actionLabel(item: InboxItem, resolution: InboxResolution): string {
  const action = item.actions.find((candidate) => candidate.actionId === resolution.actionId)
  return action?.label ?? ACTION_LABEL[resolution.actionId] ?? resolution.actionId
}

/** Chinese copy for a failed inbox write. */
export function resolveErrorText(error: unknown): string {
  return panelErrorText(error)
}

/** Non-empty topic groups in runtime order. */
export function topicGroups(topics: readonly TopicView[]): readonly {
  readonly group: TopicGroup
  readonly label: string
  readonly rows: readonly TopicView[]
}[]
{
  const groups: { readonly group: TopicGroup; readonly label: string; readonly rows: readonly TopicView[] }[] = []
  for (const group of Object.keys(TOPIC_GROUP_LABEL) as TopicGroup[]) {
    const rows = topics.filter((topic) => topic.group === group)
    if (rows.length > 0) groups.push({ group, label: TOPIC_GROUP_LABEL[group], rows })
  }
  return groups
}

/** Number of non-resolved topics shown in the heading. */
export function activeTopicCount(topics: readonly TopicView[]): number {
  return topics.filter((topic) => topic.group !== 'resolved').length
}

/** Badge shown on a topic row (status chip). */
export function topicBadge(
  topic: TopicView,
  currentTask: Task | undefined,
): { readonly label: string; readonly tone: 'danger' | 'warn' } | null {
  if (topic.group === 'blocked') return { label: '待审核', tone: 'danger' }
  if (topic.sessionState === 'unresponsive' || currentTask?.status === 'suspect') return { label: '无响应', tone: 'warn' }
  if (topic.sessionState === 'awaiting_approval') return { label: '审批挂起', tone: 'warn' }
  return null
}

/** Start time for the row's elapsed label; a suspect task prefers its earliest alert. */
export function topicStateSince(
  topic: TopicView,
  currentTask: Task | undefined,
  inbox: Iterable<InboxItem>,
): IsoTime | null {
  const suspect = currentTask?.status === 'suspect' && topic.sessionState === 'awaiting_approval'
  if (!suspect) return topic.sessionStateSince
  let earliest: IsoTime | null = null
  for (const item of inbox) {
    if (item.kind !== 'alert' || item.taskId !== currentTask.taskId) continue
    if (earliest === null || Date.parse(item.createdAt) < Date.parse(earliest)) earliest = item.createdAt
  }
  return earliest ?? topic.sessionStateSince
}

/** Row subtitle: suspect elapsed, summary, queued wait note or the task title. */
export function topicSubtitle(
  topic: TopicView,
  currentTask: Task | undefined,
  since: IsoTime | null,
  now: IsoTime,
): string {
  if (currentTask?.status === 'suspect') {
    const elapsed = formatElapsed(since, now)
    const base = elapsed === '—' ? '空闲未上报' : `空闲 ${elapsed}未上报`
    return topic.sessionState === 'awaiting_approval' ? `${base} · 审批挂起` : base
  }
  if (topic.summary !== '') return topic.summary
  if (topic.group === 'queued' && topic.sessionId === null) {
    if (currentTask !== undefined && currentTask.dependsOn.length > 0) {
      return `等 ${currentTask.dependsOn.join('、')} 合并后由调度器开工，会话尚未创建`
    }
    return '等前置任务合并后由调度器开工，会话尚未创建'
  }
  return currentTask?.title ?? ''
}

/** Context usage percentage, capped at 100; null when the runtime has no reading. */
export function contextPercent(topic: TopicView): number | null {
  if (topic.contextTokens === null || topic.contextWindow === null || topic.contextWindow <= 0) return null
  return Math.min(100, Math.round((topic.contextTokens / topic.contextWindow) * 100))
}

/** Everything one topic row renders. */
export interface TopicRowModel {
  readonly topic: TopicView
  readonly currentTaskId: string | null
  readonly resumeCount: number
  readonly selected: boolean
  readonly selectedAttr: 'true' | undefined
  readonly elapsed: string
  readonly badge: { readonly label: string; readonly tone: 'danger' | 'warn' } | null
  readonly badgeTone: 'danger' | 'warn' | undefined
  readonly badgeLabel: string
  readonly hasBadge: boolean
  readonly hasTask: boolean
  readonly taskTestId: string
  readonly stateTestId: string
  readonly hasResume: boolean
  readonly resumeText: string
  readonly subtitle: string
  readonly hasSubtitle: boolean
  readonly pct: number | null
  readonly hasPct: boolean
  readonly meterActive: boolean
  readonly meterActiveAttr: 'true' | undefined
  readonly meterAria: string
  readonly meterWidth: string
  readonly hasSession: boolean
  readonly noSession: boolean
  readonly menuOpen: boolean
  readonly hasMenuTask: boolean
  readonly menuTaskLabel: string
  readonly filterLabel: string
  readonly filterAria: string
}

/** Project one topic row from the runtime, task map and inbox. */
export function topicRowModel(
  topic: TopicView,
  options: {
    readonly tasks: ReadonlyMap<string, Task>
    readonly inbox: Iterable<InboxItem>
    readonly now: IsoTime
    readonly selected: boolean
    readonly menuOpen: boolean
  },
): TopicRowModel {
  const currentTask = topic.currentTaskId === null ? undefined : options.tasks.get(topic.currentTaskId)
  const since = topicStateSince(topic, currentTask, options.inbox)
  const badge = topicBadge(topic, currentTask)
  const subtitle = topicSubtitle(topic, currentTask, since, options.now)
  const pct = contextPercent(topic)
  const meterActive = topic.group === 'running' && topic.sessionState === 'running'
  const hasMenuTask = topic.currentTaskId !== null
  return {
    topic,
    currentTaskId: topic.currentTaskId,
    resumeCount: topic.resumeCount,
    selected: options.selected,
    selectedAttr: options.selected ? 'true' : undefined,
    elapsed: formatElapsed(since, options.now),
    badge,
    badgeTone: badge?.tone,
    badgeLabel: badge?.label ?? '',
    hasBadge: badge !== null,
    hasTask: topic.currentTaskId !== null,
    taskTestId: `topic-task-${topic.topicId}`,
    stateTestId: `topic-state-${topic.topicId}`,
    hasResume: topic.resumeCount > 0,
    resumeText: `续 ${topic.resumeCount}`,
    subtitle,
    hasSubtitle: subtitle !== '',
    pct,
    hasPct: pct !== null,
    meterActive,
    meterActiveAttr: meterActive ? 'true' : undefined,
    meterAria: `上下文用量 ${pct ?? 0}%`,
    meterWidth: `${pct ?? 0}%`,
    hasSession: topic.sessionId !== null,
    noSession: topic.sessionId === null,
    menuOpen: options.menuOpen,
    hasMenuTask,
    menuTaskLabel: hasMenuTask ? `在计划中查看 ${topic.currentTaskId ?? ''}` : '',
    filterLabel: options.selected ? '清除收件箱筛选' : '只看此主题的收件箱',
    filterAria: '只看此主题的收件箱',
  }
}

/** Task ids belonging to one selected topic (feature tasks plus the current task). */
export function selectedTaskIdsOf(
  selectedTopic: TopicView | null,
  projection: Pick<PlanViewProjection, 'tasks'>,
): ReadonlySet<TaskId> {
  const ids = new Set<TaskId>()
  if (selectedTopic === null) return ids
  const featureSet = new Set(selectedTopic.featureIds)
  for (const task of projection.tasks.values()) {
    if (featureSet.has(task.featureId)) ids.add(task.taskId)
  }
  if (selectedTopic.currentTaskId !== null) ids.add(selectedTopic.currentTaskId)
  return ids
}

/** Whether an inbox item belongs to a topic filter. */
export function inboxBelongsToTopic(
  item: InboxItem,
  topic: TopicView,
  taskIdsOfTopic: ReadonlySet<TaskId>,
): boolean {
  if (item.taskId !== null && taskIdsOfTopic.has(item.taskId)) return true
  if (topic.currentTaskId !== null && item.taskId === topic.currentTaskId) return true
  if (topic.sessionId !== null && item.sessionId === topic.sessionId) return true
  return false
}

/** Inbox items visible under the active topic filter. */
export function scopedInboxForTopic(
  inbox: readonly InboxItem[],
  selectedTopic: TopicView | null,
  taskIdsOfTopic: ReadonlySet<TaskId>,
): readonly InboxItem[] {
  if (selectedTopic === null) return inbox
  return inbox.filter((item) => inboxBelongsToTopic(item, selectedTopic, taskIdsOfTopic))
}

/** Notifications visible under the active topic filter. */
export function scopedNotificationsForTopic(
  notifications: readonly NotificationEntry[],
  selectedTopic: TopicView | null,
  taskIdsOfTopic: ReadonlySet<TaskId>,
): readonly NotificationEntry[] {
  if (selectedTopic === null) return notifications
  return notifications.filter((entry) => entry.taskId !== null && taskIdsOfTopic.has(entry.taskId))
}

/** The session a topic-inbox item opens; an item-owned session wins, then its feature's topic. */
export function sessionTopicOf(
  item: InboxItem,
  topics: readonly TopicView[],
  projection: Pick<PlanViewProjection, 'tasks'>,
): { readonly sessionId: string; readonly title: string } | null {
  const featureId = item.taskId === null ? undefined : projection.tasks.get(item.taskId)?.featureId
  const topic = topics.find((candidate) => item.sessionId != null && candidate.sessionId === item.sessionId)
    ?? topics.find((candidate) => featureId !== undefined && candidate.featureIds.includes(featureId))
  const sessionId = item.sessionId ?? topic?.sessionId ?? null
  return sessionId === null ? null : { sessionId, title: topic?.title ?? item.title }
}

/** Plan utc offset for clock labels; falls back to the protocol default. */
export function topicUtcOffset(snapshot: PanelSnapshot, planId: string): number {
  const plan = snapshot.plans.find((candidate) => candidate.planId === planId)
  if (plan === undefined) return DEFAULT_RUN_PARAMS.utcOffsetMinutes
  const defaults = projectRunParamsDefaults(snapshot.projectRunParams)
  return effectiveRunParams(defaults, plan).params.utcOffsetMinutes
}

/** Quiet lines shown at the bottom of a filtered inbox (dispatch line when a route exists). */
export function quietLinesForTopic(
  selectedTopic: TopicView | null,
  taskIds: ReadonlySet<TaskId>,
  assignments: Iterable<Assignment>,
  utcOffset: number,
): readonly string[] {
  if (selectedTopic === null) return []
  const candidates = [...assignments]
    .filter((assignment) => assignment.topicId === selectedTopic.topicId || taskIds.has(assignment.taskId))
    .filter((assignment) => assignment.dispatchedAt !== null)
    .sort((left, right) => Date.parse(right.dispatchedAt ?? '') - Date.parse(left.dispatchedAt ?? ''))
  const latest = candidates[0]
  if (latest === undefined || latest.dispatchedAt === null) return []
  return [`分配 · 开工 ${latest.taskId} · ${formatClock(latest.dispatchedAt, utcOffset)}`]
}

/** Pending inbox items, newest first. */
export function pendingInbox(inbox: readonly InboxItem[]): readonly InboxItem[] {
  return inbox
    .filter((item) => item.resolvedAt === null)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
}

/** A history row: one resolved inbox item or one notification. */
export type HistoryRow =
  | { readonly kind: 'done'; readonly at: IsoTime; readonly item: InboxItem }
  | { readonly kind: 'note'; readonly at: IsoTime; readonly entry: NotificationEntry }

/** Resolved inbox items and notifications mixed newest first. */
export function inboxHistory(
  inbox: readonly InboxItem[],
  notifications: readonly NotificationEntry[],
): readonly HistoryRow[] {
  const done = inbox
    .filter((item) => item.resolvedAt !== null)
    .filter((item) => item.resolution !== undefined && item.resolution.actionId !== 'open')
    .map((item): HistoryRow => ({ kind: 'done', at: item.resolvedAt ?? item.createdAt, item }))
  const notes = notifications.map((entry): HistoryRow => ({ kind: 'note', at: entry.at, entry }))
  return [...done, ...notes].sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
}

/** Header labels of the topics inbox. */
export function inboxHeadModel(filterTitle: string | null, pendingCount: number): {
  readonly label: string
  readonly showFilter: boolean
  readonly filterText: string
  readonly countText: string
} {
  return {
    label: `收件箱 · ${filterTitle ?? '全部类型'}`,
    showFilter: filterTitle !== null,
    filterText: filterTitle === null ? '' : `只看「${filterTitle}」`,
    countText: `${pendingCount} 项 · 按时间从新到旧`,
  }
}

/** View fields of one pending inbox card that do not depend on its local edit state. */
export interface PendingThreadModel {
  readonly lead: string
  readonly isAlert: boolean
  readonly isApproval: boolean
  readonly metaText: string
  readonly metaTone: 'warn' | undefined
  readonly avatarGlyph: string
  readonly avatarTone: 'warn' | undefined
  readonly code: string | null
  readonly body: string | null
  readonly hasCode: boolean
  readonly hasBody: boolean
  readonly hasAnswer: boolean
  readonly hasOpenSessionAction: boolean
  readonly openSessionLabel: string
}

/** Derive the static halves of one pending thread. */
export function pendingThreadModel(item: InboxItem, now: IsoTime): PendingThreadModel {
  const lead = inboxFirstLine(item.body) || item.title
  const elapsed = formatElapsed(item.createdAt, now)
  const isApproval = item.kind === 'approval'
  const command = item.approval?.command
  const code = command === undefined || command === null ? null : command
  const body = code === null && item.body !== '' && item.body !== lead ? item.body : null
  const openAction = item.actions.find((action) => action.actionId === 'open_session')
  const metaElapsed = elapsed === '—' ? '' : `${isApproval ? '挂起 ' : ''}${elapsed}`
  return {
    lead,
    isAlert: item.kind === 'alert',
    isApproval,
    metaText: metaElapsed,
    metaTone: isApproval || item.kind === 'alert' ? 'warn' : undefined,
    avatarGlyph: item.kind === 'alert' ? '看' : '题',
    avatarTone: item.kind === 'alert' ? 'warn' : undefined,
    code,
    body,
    hasCode: code !== null,
    hasBody: body !== null,
    hasAnswer: item.actions.some((action) => action.actionId === 'answer'),
    hasOpenSessionAction: openAction !== undefined,
    openSessionLabel: openAction?.label ?? '打开会话',
  }
}

/** One action button in the pending cards. */
export interface PendingActionButton {
  readonly actionId: string
  readonly label: string
  readonly primary: boolean
  readonly testId: string
  readonly disabled: boolean
  readonly startsRevise: boolean
}

/** Buttons of one pending card in the lab's order (secondary first, primary last). */
export function pendingActionButtons(item: InboxItem, note: string, busy: boolean): readonly PendingActionButton[] {
  const ordered = [
    ...item.actions.filter((action) => action.actionId !== 'open_session' && !action.primary),
    ...item.actions.filter((action) => action.actionId !== 'open_session' && action.primary),
  ]
  return ordered.map((action) => ({
    actionId: action.actionId,
    label: action.label,
    primary: action.primary,
    testId: `topics-inbox-action-${item.itemId}-${action.actionId}`,
    disabled: busy || (action.actionId === 'answer' && note.trim() === ''),
    startsRevise: action.actionId === 'revise',
  }))
}

/** Whether the open-session link is offered: an item session or an open_session action. */
export function hasOpenSessionLink(item: InboxItem, session: { readonly sessionId: string } | null): boolean {
  return session !== null || item.actions.some((action) => action.actionId === 'open_session')
}

/** First action with the given id; used by the pending actions' open link. */
export function actionById(item: InboxItem, actionId: string): InboxAction | undefined {
  return item.actions.find((action) => action.actionId === actionId)
}

/** Note input labels, which change while revising. */
export function noteInputModel(revisingOpen: boolean): {
  readonly label: string
  readonly placeholder: string
  readonly testIdPrefix: string
} {
  if (revisingOpen) return { label: '修改要求', placeholder: '写下修改要求（可不写）', testIdPrefix: 'topics-inbox-note' }
  return { label: '回复内容', placeholder: '写给主题的话', testIdPrefix: 'topics-inbox-note' }
}

/** Fields of one resolved history row. */
export function doneRowView(item: InboxItem, utcOffsetMinutes: number): {
  readonly lead: string
  readonly actionText: string
  readonly replyText: string
  readonly clock: string
  readonly bubbleText: string
} {
  const resolution = item.resolution ?? { actionId: 'open', note: null }
  const action = actionLabel(item, resolution)
  const reply = resolution.note !== null ? resolution.note : action
  const lead = inboxFirstLine(item.body) || item.title
  const clock = formatClock(item.resolvedAt ?? item.createdAt, utcOffsetMinutes)
  const suffix = reply === action ? '' : `：${reply}`
  return {
    lead,
    actionText: action,
    replyText: reply,
    clock,
    bubbleText: `✓ ${action}${suffix} · ${clock}`,
  }
}

/** The note sent with a resolve: a retry overrides the current per-item note box. */
export function resolveNote(
  noteOverride: string | undefined,
  notes: Readonly<Record<string, string>>,
  itemId: string,
): string {
  if (noteOverride !== undefined) return noteOverride
  return (notes[itemId] ?? '').trim()
}

/** One notification line: text plus its local clock. */
export function notificationLine(entry: NotificationEntry, utcOffsetMinutes: number): string {
  return `${entry.text} · ${formatClock(entry.at, utcOffsetMinutes)}`
}

/** Resolve a topic filter: toggling the same topic clears it. */
export function nextSelectedTopicId(current: TopicId | null, clicked: TopicId): TopicId | null {
  return current === clicked ? null : clicked
}

/** Find the selected topic by id; absent or null selections resolve to null. */
export function findTopic(topics: readonly TopicView[], topicId: TopicId | null): TopicView | null {
  if (topicId === null) return null
  return topics.find((topic) => topic.topicId === topicId) ?? null
}

/** Title of the selected topic for the inbox filter chip; null when unfiltered. */
export function selectedTopicTitle(topic: TopicView | null): string | null {
  return topic === null ? null : topic.title
}

/** Plan utc offset for the topics page, choosing the default plan first. */
export function topicPanelUtcOffset(snapshot: PanelSnapshot): number {
  const plan = selectPlan(snapshot)
  if (plan === null) return DEFAULT_RUN_PARAMS.utcOffsetMinutes
  return topicUtcOffset(snapshot, plan.planId)
}
