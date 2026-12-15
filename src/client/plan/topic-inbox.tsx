/**
 * The inbox column inside the topics page (migrated from the lab
 * `topic-inbox.tsx`): all pending cards expanded newest first, resolved items
 * and notifications mixed by time after them, per-topic filtering, notes,
 * revise mode and a retryable error receipt on failed writes.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { InboxItem, IsoTime, NotificationEntry } from '../../protocol/index.ts'
import { Button } from '../ui/button.tsx'
import { Input } from '../ui/field.tsx'
import { Maybe } from './plan-ui.tsx'
import {
  actionById,
  doneRowView,
  hasOpenSessionLink,
  inboxHeadModel,
  inboxHistory,
  notificationLine,
  noteInputModel,
  pendingActionButtons,
  pendingInbox,
  pendingThreadModel,
  resolveErrorText,
  resolveNote,
  type HistoryRow,
  type PendingActionButton,
  type PendingThreadModel,
} from './topic-model.ts'

export interface TopicSessionRef {
  readonly sessionId: string
  readonly title: string
}

export interface TopicInboxProps {
  readonly items: readonly InboxItem[]
  readonly notifications: readonly NotificationEntry[]
  readonly filterTitle: string | null
  readonly onClearFilter: () => void
  readonly now: IsoTime
  readonly utcOffsetMinutes: number
  readonly focus: { readonly itemId: string; readonly nonce: number } | null
  readonly sessionOf: (item: InboxItem) => TopicSessionRef | null
  readonly onOpenSession?: (sessionId: string, title: string) => void
  readonly onResolve: ((itemId: string, actionId: string, note: string) => Promise<unknown>) | null
  readonly quietLines: readonly string[]
}

interface InboxErrorState {
  readonly item: InboxItem
  readonly actionId: string
  readonly note: string
  readonly text: string
}

interface InboxHandlers {
  readonly onRun: (item: InboxItem, actionId: string) => void
  readonly onNote: (itemId: string, value: string) => void
  readonly onStartRevise: (itemId: string) => void
  readonly onCancelRevise: () => void
}

/** Render the inbox column. */
export function TopicInbox({
  items,
  notifications,
  filterTitle,
  onClearFilter,
  now,
  utcOffsetMinutes,
  focus,
  sessionOf,
  onOpenSession,
  onResolve,
  quietLines,
}: TopicInboxProps): ReactElement {
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({})
  const [revising, setRevising] = useState<string | null>(null)
  const [busyItemId, setBusyItemId] = useState<string | null>(null)
  const [error, setError] = useState<InboxErrorState | null>(null)
  const rootRef = useRef<HTMLElement>(null)
  const pending = pendingInbox(items)
  const history = inboxHistory(items, notifications)
  const head = inboxHeadModel(filterTitle, pending.length)

  useEffect(() => {
    if (focus === null) return
    const selector = `[data-testid="topics-inbox-card-${CSS.escape(focus.itemId)}"]`
    const card = rootRef.current?.querySelector(selector)
    if (!(card instanceof HTMLElement)) return
    card.scrollIntoView({ block: 'center' })
    card.focus()
  }, [focus])

  const run = (item: InboxItem, actionId: string, noteOverride?: string): void => {
    if (onResolve === null || busyItemId !== null) return
    const note = resolveNote(noteOverride, notes, item.itemId)
    setBusyItemId(item.itemId)
    setError(null)
    void onResolve(item.itemId, actionId, note).then(
      () => {
        setBusyItemId(null)
        setRevising(null)
      },
      (reason: unknown) => {
        setError({ item, actionId, note, text: resolveErrorText(reason) })
        setBusyItemId(null)
      },
    )
  }

  const retry = (failed: InboxErrorState): void => {
    run(failed.item, failed.actionId, failed.note)
  }

  const handlers: InboxHandlers = {
    onRun: (item, actionId) => run(item, actionId),
    onNote: (itemId, value) => setNotes((current) => ({ ...current, [itemId]: value })),
    onStartRevise: (itemId) => setRevising(itemId),
    onCancelRevise: () => setRevising(null),
  }

  return (
    <aside className="cwl-topics-inbox" aria-label="收件箱" data-testid="topics-inbox" ref={rootRef}>
      <InboxHead head={head} onClearFilter={onClearFilter} />
      <InboxError error={error} onRetry={retry} />
      <InboxFeed
        pending={pending}
        history={history}
        notes={notes}
        revising={revising}
        busy={busyItemId !== null}
        now={now}
        utcOffsetMinutes={utcOffsetMinutes}
        quietLines={quietLines}
        sessionOf={sessionOf}
        onOpenSession={onOpenSession}
        handlers={handlers}
      />
    </aside>
  )
}

function InboxHead({ head, onClearFilter }: {
  readonly head: ReturnType<typeof inboxHeadModel>
  readonly onClearFilter: () => void
}): ReactElement {
  return (
    <div className="cwl-topics-inbox-head">
      <span className="cwl-topics-inbox-h">{head.label}</span>
      <Maybe when={head.showFilter}>
        <button type="button" className="cwl-topics-filter-chip" data-testid="topics-inbox-clear-filter" aria-label="清除主题筛选" onClick={onClearFilter}>
          <span data-testid="topics-inbox-filter">{head.filterText}</span> ✕
        </button>
      </Maybe>
      <span className="cwl-topics-inbox-count">{head.countText}</span>
    </div>
  )
}

function InboxError({ error, onRetry }: {
  readonly error: InboxErrorState | null
  readonly onRetry: (failed: InboxErrorState) => void
}): ReactElement | null {
  if (error === null) return null
  return (
    <div className="cwl-inbox-error" role="alert" data-testid="topics-inbox-error">
      <span>{error.text}</span>
      <Button variant="ghost" className="cwl-topics-link" testId="topics-inbox-retry" onClick={() => onRetry(error)}>
        重试
      </Button>
    </div>
  )
}

function QuietLines({ lines }: { readonly lines: readonly string[] }): ReactElement | null {
  if (lines.length === 0) return null
  return (
    <div className="cwl-topics-quiet">
      {lines.map((line) => <span key={line}>{line}</span>)}
    </div>
  )
}

function historyKey(row: HistoryRow): string {
  return row.kind === 'note' ? `note-${row.entry.seq}` : `done-${row.item.itemId}`
}

interface InboxFeedProps {
  readonly pending: readonly InboxItem[]
  readonly history: readonly HistoryRow[]
  readonly notes: Readonly<Record<string, string>>
  readonly revising: string | null
  readonly busy: boolean
  readonly now: IsoTime
  readonly utcOffsetMinutes: number
  readonly quietLines: readonly string[]
  readonly sessionOf: (item: InboxItem) => TopicSessionRef | null
  readonly onOpenSession?: (sessionId: string, title: string) => void
  readonly handlers: InboxHandlers
}

function InboxFeed(props: InboxFeedProps): ReactElement {
  const empty = props.pending.length === 0 && props.history.length === 0
  return (
    <>
      <Maybe when={empty}>
        <p className="cwl-topics-inbox-empty">收件箱为空</p>
      </Maybe>
      {props.pending.map((item) => (
        <PendingThread
          key={item.itemId}
          item={item}
          note={props.notes[item.itemId] ?? ''}
          revisingOpen={props.revising === item.itemId}
          busy={props.busy}
          now={props.now}
          session={props.sessionOf(item)}
          handlers={props.handlers}
          onOpenSession={props.onOpenSession}
        />
      ))}
      {props.history.map((row) => (
        <HistoryRowView key={historyKey(row)} row={row} utcOffsetMinutes={props.utcOffsetMinutes} />
      ))}
      <QuietLines lines={props.quietLines} />
    </>
  )
}

function PendingThread({ item, note, revisingOpen, busy, now, session, handlers, onOpenSession }: {
  readonly item: InboxItem
  readonly note: string
  readonly revisingOpen: boolean
  readonly busy: boolean
  readonly now: IsoTime
  readonly session: TopicSessionRef | null
  readonly handlers: InboxHandlers
  readonly onOpenSession?: (sessionId: string, title: string) => void
}): ReactElement {
  const view = pendingThreadModel(item, now)
  const labels = noteInputModel(revisingOpen)
  const buttons = pendingActionButtons(item, note, busy)
  const showNote = view.hasAnswer || revisingOpen
  const openLink = hasOpenSessionLink(item, session)
  const openAction = actionById(item, 'open_session')
  const openSessionHandler = (): void => {
    if (session !== null) onOpenSession?.(session.sessionId, session.title)
    if (openAction !== undefined) handlers.onRun(item, openAction.actionId)
  }
  return (
    <div className="cwl-topics-thread">
      <div className="cwl-topics-lead">
        <span className="cwl-topics-av" data-tone={view.avatarTone} aria-hidden="true">{view.avatarGlyph}</span>
        <span>{view.lead}</span>
      </div>
      <div className="cwl-topics-card" tabIndex={-1} data-testid={`topics-inbox-card-${item.itemId}`}>
        <div className="cwl-topics-card-head">
          <span className="cwl-topics-card-title">{item.title}</span>
          <span className="cwl-topics-card-meta" data-tone={view.metaTone}>{view.metaText}</span>
        </div>
        <Maybe when={view.hasCode}>
          <code className="cwl-topics-card-code" data-testid={`topics-inbox-approval-${item.itemId}`}>{view.code}</code>
        </Maybe>
        <Maybe when={view.hasBody}>
          <div className="cwl-topics-card-body">{view.body}</div>
        </Maybe>
        <Maybe when={showNote}>
          <Input
            className="cwl-input cwl-topics-note"
            label={labels.label}
            placeholder={labels.placeholder}
            value={note}
            onValue={(value) => handlers.onNote(item.itemId, value)}
            testId={`topics-inbox-note-${item.itemId}`}
          />
        </Maybe>
        <PendingActions
          item={item}
          busy={busy}
          revisingOpen={revisingOpen}
          view={view}
          buttons={buttons}
          openLink={openLink}
          onOpenLink={openSessionHandler}
          handlers={handlers}
        />
      </div>
    </div>
  )
}

function PendingActions({ item, busy, revisingOpen, view, buttons, openLink, onOpenLink, handlers }: {
  readonly item: InboxItem
  readonly busy: boolean
  readonly revisingOpen: boolean
  readonly view: PendingThreadModel
  readonly buttons: readonly PendingActionButton[]
  readonly openLink: boolean
  readonly onOpenLink: () => void
  readonly handlers: InboxHandlers
}): ReactElement {
  return (
    <div className="cwl-topics-card-acts">
      <Maybe when={openLink}>
        <button
          type="button"
          className="cwl-topics-link"
          data-testid={`topics-inbox-open-${item.itemId}`}
          disabled={busy}
          onClick={onOpenLink}
        >
          {view.openSessionLabel}
        </button>
      </Maybe>
      <span className="cwl-topics-act-spacer" />
      <Maybe when={revisingOpen}>
        <Button variant="ghost" className="cwl-topics-act-secondary" testId={`topics-inbox-revise-cancel-${item.itemId}`} onClick={handlers.onCancelRevise}>
          取消
        </Button>
        <Button variant="primary" className="cwl-topics-act-primary" testId={`topics-inbox-action-${item.itemId}-revise`} disabled={busy} onClick={() => handlers.onRun(item, 'revise')}>
          提交
        </Button>
      </Maybe>
      <Maybe when={!revisingOpen}>
        {buttons.map((button) => (
          <Button
            key={button.actionId}
            variant={button.primary ? 'primary' : 'secondary'}
            className={button.primary ? 'cwl-topics-act-primary' : 'cwl-topics-act-secondary'}
            testId={button.testId}
            disabled={button.disabled}
            onClick={() => (button.startsRevise ? handlers.onStartRevise(item.itemId) : handlers.onRun(item, button.actionId))}
          >
            {button.label}
          </Button>
        ))}
      </Maybe>
    </div>
  )
}

function HistoryRowView({ row, utcOffsetMinutes }: {
  readonly row: HistoryRow
  readonly utcOffsetMinutes: number
}): ReactElement {
  if (row.kind === 'note') {
    return (
      <p className="cwl-topics-notice" data-testid={`topics-inbox-notification-${row.entry.seq}`}>
        {notificationLine(row.entry, utcOffsetMinutes)}
      </p>
    )
  }
  const done = doneRowView(row.item, utcOffsetMinutes)
  return (
    <div className="cwl-topics-thread" data-testid={`topics-inbox-done-${row.item.itemId}`}>
      <div className="cwl-topics-lead">
        <span className="cwl-topics-av" aria-hidden="true">题</span>
        <span>{done.lead}</span>
      </div>
      <div className="cwl-topics-reply-row">
        <span className="cwl-topics-reply-bubble" data-testid={`topics-inbox-resolution-${row.item.itemId}`}>
          {done.bubbleText}
        </span>
      </div>
    </div>
  )
}
