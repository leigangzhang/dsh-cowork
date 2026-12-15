/**
 * Topics page (migrated from the lab `topic-list.tsx` live view): the left
 * topic column grouped in runtime order and the right inbox column. Rows use
 * the runtime topics; clicking a row opens its session or jumps to the plan
 * task; the funnel filters only the inbox; the row menu offers both actions.
 */
import { useState, type ReactElement } from 'react'
import type {
  InboxItem,
  IsoTime,
  NotificationEntry,
  PanelSnapshot,
  RuntimeView,
  Task,
  TaskId,
  TopicGroup,
  TopicId,
  TopicView,
} from '../../protocol/index.ts'
import { EmptyState } from '../ui/empty-state.tsx'
import { Maybe } from './plan-ui.tsx'
import { TopicInbox } from './topic-inbox.tsx'
import { buildPlanProjection } from './plan-data.ts'
import {
  activeTopicCount,
  findTopic,
  nextSelectedTopicId,
  quietLinesForTopic,
  scopedInboxForTopic,
  scopedNotificationsForTopic,
  selectedTaskIdsOf,
  selectedTopicTitle,
  sessionTopicOf,
  topicGroups,
  topicPanelUtcOffset,
  topicRowModel,
  type TopicRowModel,
} from './topic-model.ts'
import { ensureTopicListStyles } from './topic-styles.ts'

ensureTopicListStyles()

export interface LiveTopicListProps {
  readonly snapshot: PanelSnapshot
  readonly runtime: RuntimeView
  readonly notifications: readonly NotificationEntry[]
  readonly now: IsoTime
  readonly emptyText: string
  readonly onSelectTask?: (taskId: string) => void
  readonly onOpenSession?: (sessionId: string, title: string) => void
  readonly onResolveInbox?: ((itemId: string, actionId: string, note: string) => Promise<unknown>) | null
  readonly focusInbox?: { readonly itemId: string; readonly nonce: number } | null
}

interface TopicRowActions {
  readonly openTopic: (topic: TopicView) => void
  readonly toggleFilter: (topic: TopicView) => void
  readonly toggleMenu: (topic: TopicView) => void
  readonly selectTask: (taskId: string) => void
}

interface TopicGroupData {
  readonly group: TopicGroup
  readonly label: string
  readonly rows: readonly TopicView[]
}

interface RowContext {
  readonly tasks: ReadonlyMap<string, Task>
  readonly inbox: readonly InboxItem[]
  readonly now: IsoTime
  readonly selectedTopicId: TopicId | null
  readonly menuTopicId: TopicId | null
}

interface TopicOpenHandlers {
  readonly onSelectTask?: (taskId: string) => void
  readonly onOpenSession?: (sessionId: string, title: string) => void
}

/** Open a topic session or, without a session, focus the topic's plan task. */
function openTopicTarget(topic: TopicView, handlers: TopicOpenHandlers): void {
  if (topic.sessionId !== null) {
    openTopicSession(topic.sessionId, topic.title, handlers)
    return
  }
  openTopicTask(topic.currentTaskId, handlers)
}

function openTopicSession(sessionId: string, title: string, handlers: TopicOpenHandlers): void {
  if (handlers.onOpenSession !== undefined) handlers.onOpenSession(sessionId, title)
}

function openTopicTask(taskId: TaskId | null, handlers: TopicOpenHandlers): void {
  if (taskId !== null && handlers.onSelectTask !== undefined) handlers.onSelectTask(taskId)
}

/** Topics page body: left group list plus right inbox. */
export function LiveTopicList(props: LiveTopicListProps): ReactElement {
  const [doneOpen, setDoneOpen] = useState(false)
  const [selectedTopicId, setSelectedTopicId] = useState<TopicId | null>(null)
  const [menuTopicId, setMenuTopicId] = useState<TopicId | null>(null)
  const topics = props.runtime.topics
  const projection = buildPlanProjection(props.snapshot)
  const utcOffset = topicPanelUtcOffset(props.snapshot)
  const selectedTopic = findTopic(topics, selectedTopicId)
  const selectedTaskIds = selectedTaskIdsOf(selectedTopic, projection)
  const scopedInbox = scopedInboxForTopic(props.snapshot.inbox, selectedTopic, selectedTaskIds)
  const scopedNotifications = scopedNotificationsForTopic(props.notifications, selectedTopic, selectedTaskIds)
  const quietLines = quietLinesForTopic(selectedTopic, selectedTaskIds, projection.assignments.values(), utcOffset)
  const groups = topicGroups(topics)
  const filterTitle = selectedTopicTitle(selectedTopic)

  const openTopic = (topic: TopicView): void => {
    setMenuTopicId(null)
    openTopicTarget(topic, props)
  }
  const toggleFilter = (topic: TopicView): void => {
    setMenuTopicId(null)
    setSelectedTopicId((previous) => nextSelectedTopicId(previous, topic.topicId))
  }
  const toggleMenu = (topic: TopicView): void => {
    setMenuTopicId((previous) => (previous === topic.topicId ? null : topic.topicId))
  }
  const selectTask = (taskId: string): void => {
    setMenuTopicId(null)
    props.onSelectTask?.(taskId)
  }
  const actions: TopicRowActions = { openTopic, toggleFilter, toggleMenu, selectTask }
  const context: RowContext = {
    tasks: projection.tasks,
    inbox: props.snapshot.inbox,
    now: props.now,
    selectedTopicId,
    menuTopicId,
  }

  if (topics.length === 0) {
    return (
      <EmptyState className="cwl-empty" role="status" testId="panel-empty">
        {props.emptyText}
      </EmptyState>
    )
  }

  return (
    <div className="cwl-topics-split">
      <section className="cwl-topics-pane" aria-label="主题" data-testid="topic-list">
        <h1 className="cwl-topics-live-h">
          主题 <span className="cwl-topics-live-count">{activeTopicCount(topics)}</span>
        </h1>
        {groups.map((group) => (
          <TopicGroupSection
            key={group.group}
            group={group}
            context={context}
            doneOpen={doneOpen}
            onToggleDone={() => setDoneOpen((open) => !open)}
            actions={actions}
          />
        ))}
        <div className="cwl-topics-legend">
          <span>● 分组色点</span>
          <span>▬ 上下文用量</span>
          <span>漏斗：只筛收件箱，不打开会话</span>
          <span>点行：打开主题会话</span>
        </div>
      </section>
      <TopicInbox
        items={scopedInbox}
        notifications={scopedNotifications}
        filterTitle={filterTitle}
        onClearFilter={() => setSelectedTopicId(null)}
        now={props.now}
        utcOffsetMinutes={utcOffset}
        focus={props.focusInbox ?? null}
        sessionOf={(item) => sessionTopicOf(item, topics, projection)}
        onOpenSession={props.onOpenSession}
        onResolve={props.onResolveInbox ?? null}
        quietLines={quietLines}
      />
    </div>
  )
}

function TopicGroupSection({ group, context, doneOpen, onToggleDone, actions }: {
  readonly group: TopicGroupData
  readonly context: RowContext
  readonly doneOpen: boolean
  readonly onToggleDone: () => void
  readonly actions: TopicRowActions
}): ReactElement {
  const resolved = group.group === 'resolved'
  const expanded = !resolved || doneOpen
  return (
    <div className="cwl-topic-grp-wrap" data-testid={`topic-group-${group.group}`}>
      <TopicGroupHead label={group.label} resolved={resolved} expanded={expanded} onToggleDone={onToggleDone} />
      <Maybe when={expanded}>
        <ul className="cwl-topic-tr-list">
          {group.rows.map((topic) => (
            <TopicRow
              key={topic.topicId}
              model={topicRowModel(topic, {
                tasks: context.tasks,
                inbox: context.inbox,
                now: context.now,
                selected: context.selectedTopicId === topic.topicId,
                menuOpen: context.menuTopicId === topic.topicId,
              })}
              actions={actions}
            />
          ))}
        </ul>
      </Maybe>
    </div>
  )
}

function TopicGroupHead({ label, resolved, expanded, onToggleDone }: {
  readonly label: string
  readonly resolved: boolean
  readonly expanded: boolean
  readonly onToggleDone: () => void
}): ReactElement {
  if (resolved) {
    return (
      <button
        type="button"
        className="cwl-topic-grp-toggle"
        data-testid="topic-group-done-toggle"
        aria-expanded={expanded}
        onClick={onToggleDone}
      >
        <span>{label} {expanded ? '▾' : '›'}</span>
        <span />
      </button>
    )
  }
  return (
    <div className="cwl-topic-grp">
      <span>{label}</span>
    </div>
  )
}

function TopicRow({ model, actions }: {
  readonly model: TopicRowModel
  readonly actions: TopicRowActions
}): ReactElement {
  return (
    <li
      className="cwl-topic-tr"
      data-group={model.topic.group}
      data-selected={model.selectedAttr}
      data-testid={`topic-row-${model.topic.topicId}`}
      onClick={() => actions.openTopic(model.topic)}
    >
      <span className="cwl-topic-tr-dot" data-group={model.topic.group} aria-hidden="true" />
      <TopicRowMain model={model} />
      <Maybe when={model.hasPct}>
        <span className="cwl-topic-meter" aria-label={model.meterAria}>
          <span
            className="cwl-topic-meter-fill"
            data-active={model.meterActiveAttr}
            style={{ width: model.meterWidth }}
          />
        </span>
      </Maybe>
      <span className="cwl-topic-time">{model.elapsed}</span>
      <Maybe when={model.hasSession}>
        <TopicRowActions model={model} actions={actions} />
      </Maybe>
      <Maybe when={model.noSession}>
        <span className="cwl-topic-actions-spacer" aria-hidden="true" />
      </Maybe>
    </li>
  )
}

function TopicRowMain({ model }: { readonly model: TopicRowModel }): ReactElement {
  return (
    <div className="cwl-topic-tr-main">
      <div className="cwl-topic-tr-top">
        <span className="cwl-topic-tr-title" title={model.topic.title}>{model.topic.title}</span>
        <Maybe when={model.hasTask}>
          <span className="cwl-topic-chip" data-tone="neutral" data-testid={model.taskTestId}>{model.currentTaskId}</span>
        </Maybe>
        <Maybe when={model.hasResume}>
          <span className="cwl-topic-chip" data-tone="neutral">{model.resumeText}</span>
        </Maybe>
        <Maybe when={model.hasBadge}>
          <span className="cwl-topic-chip" data-tone={model.badgeTone} data-testid={model.stateTestId}>{model.badgeLabel}</span>
        </Maybe>
      </div>
      <Maybe when={model.hasSubtitle}>
        <div className="cwl-topic-tr-sub" title={model.subtitle}>{model.subtitle}</div>
      </Maybe>
    </div>
  )
}

function TopicRowActions({ model, actions }: {
  readonly model: TopicRowModel
  readonly actions: TopicRowActions
}): ReactElement {
  return (
    <>
      <button
        type="button"
        className="cwl-topic-ib"
        aria-label={model.filterAria}
        aria-pressed={model.selected}
        data-testid={`topic-filter-${model.topic.topicId}`}
        onClick={(event) => {
          event.stopPropagation()
          actions.toggleFilter(model.topic)
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M4 5h16l-6 8v5l-4 2v-7z" />
        </svg>
      </button>
      <span className="cwl-topic-menu-wrap">
        <button
          type="button"
          className="cwl-topic-ib"
          aria-label="更多操作"
          aria-expanded={model.menuOpen}
          data-testid={`topic-more-${model.topic.topicId}`}
          onClick={(event) => {
            event.stopPropagation()
            actions.toggleMenu(model.topic)
          }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
            <circle cx="12" cy="5" r="1.6" />
            <circle cx="12" cy="12" r="1.6" />
            <circle cx="12" cy="19" r="1.6" />
          </svg>
        </button>
        <TopicRowMenu model={model} actions={actions} />
      </span>
    </>
  )
}

function TopicRowMenu({ model, actions }: {
  readonly model: TopicRowModel
  readonly actions: TopicRowActions
}): ReactElement {
  return (
    <Maybe when={model.menuOpen}>
      <div className="cwl-topic-menu-pop" role="menu">
        <Maybe when={model.hasMenuTask}>
          <button
            type="button"
            role="menuitem"
            className="cwl-topic-menu-item"
            onClick={(event) => {
              event.stopPropagation()
              actions.selectTask(model.currentTaskId ?? '')
            }}
          >
            {model.menuTaskLabel}
          </button>
        </Maybe>
        <button
          type="button"
          role="menuitem"
          className="cwl-topic-menu-item"
          onClick={(event) => {
            event.stopPropagation()
            actions.toggleFilter(model.topic)
          }}
        >
          {model.filterLabel}
        </button>
      </div>
    </Maybe>
  )
}
