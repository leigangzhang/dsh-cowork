/**
 * Activity stream (migrated from the lab `activity-stream.tsx`): day-grouped
 * rows, category chips, the recent-7 window with "更早 N 条", target links for
 * the routes this panel can reach and interjection revoke with a retryable
 * error line. No live badge is shown because this stage has no SSE subscription.
 */
import { useState, type ReactElement } from 'react'
import { DEFAULT_RUN_PARAMS, type ActivityEntry, type IsoTime } from '../../protocol/index.ts'
import { Button } from '../ui/button.tsx'
import { EmptyState } from '../ui/empty-state.tsx'
import { Maybe } from './plan-ui.tsx'
import { formatClock } from './plan-view-data.ts'
import { openCoworkPanel, openDocument } from './host-actions.ts'
import { revokePlanInterjection } from './plan-data.ts'
import {
  CATEGORY_FILTERS,
  activityGroups,
  activityRowModel,
  activityTargetRequest,
  documentTargetTitle,
  filterActivity,
  revokeErrorText,
  sliceActivity,
  type CategoryFilter,
} from './activity-model.ts'
import { ensureActivityStreamStyles } from './activity-styles.ts'

ensureActivityStreamStyles()

export interface ActivityStreamProps {
  readonly entries: readonly ActivityEntry[]
  readonly emptyText: string
  readonly sessionId: string
  readonly onRefresh: () => void
}

interface RevokeError {
  readonly seq: number
  readonly text: string
}

const OFFSET = DEFAULT_RUN_PARAMS.utcOffsetMinutes

/** Render the activity stream body. */
export function ActivityStream({ entries, emptyText, sessionId, onRefresh }: ActivityStreamProps): ReactElement {
  const [filter, setFilter] = useState<CategoryFilter>('all')
  const [expanded, setExpanded] = useState(false)
  const [revokeError, setRevokeError] = useState<RevokeError | null>(null)

  if (entries.length === 0) {
    return (
      <EmptyState className="cwl-empty" role="status" testId="panel-empty">
        {emptyText}
      </EmptyState>
    )
  }

  const now: IsoTime = new Date().toISOString()
  const filtered = filterActivity(entries, filter)
  const sliced = sliceActivity(filtered, expanded)
  const groups = activityGroups(filtered, sliced.shown, now, OFFSET)
  const showNone = filtered.length === 0
  const showMore = sliced.hiddenCount > 0

  const selectFilter = (id: CategoryFilter): void => {
    setFilter(id)
    setExpanded(false)
  }
  const follow = (entry: ActivityEntry): void => {
    const request = activityTargetRequest(entry.target)
    if (request === null) return
    if (request.kind === 'tab') {
      openCoworkPanel(request.tab, request.inboxId)
      return
    }
    openDocument(request.documentId, documentTargetTitle(entry.text, request.documentId))
  }
  const revoke = (entry: ActivityEntry): void => {
    const target = entry.revoke
    if (target === undefined) return
    setRevokeError(null)
    void revokePlanInterjection(sessionId, target.interjectionId).then(
      () => { onRefresh() },
      (reason: unknown) => { setRevokeError({ seq: entry.seq, text: revokeErrorText(reason) }) },
    )
  }

  return (
    <div className="cwl-act" data-testid="activity-stream" data-loaded="true">
      <ActivityHead />
      <ActivityChips filter={filter} onSelect={selectFilter} />
      <div className="cwl-act-groups">
        {groups.map((group) => (
          <ActivityDay
            key={group.label}
            group={group}
            offset={OFFSET}
            revokeError={revokeError}
            onFollow={follow}
            onRevoke={revoke}
          />
        ))}
        <Maybe when={showNone}>
          <p className="cwl-wil-none" data-testid="activity-none">这一类还没有活动。</p>
        </Maybe>
        <Maybe when={showMore}>
          <button
            type="button"
            className="cwl-wil-done cwl-act-more"
            data-testid="activity-more"
            onClick={() => setExpanded(true)}
          >
            <span className="cwl-wil-done-text">更早 {sliced.hiddenCount} 条</span>
            <span className="cwl-wil-done-chevron" aria-hidden="true">›</span>
          </button>
        </Maybe>
      </div>
      <footer className="cwl-wil-foot">活动流只追加、只读；收件箱只取其中需要你处理的项。</footer>
    </div>
  )
}

function ActivityHead(): ReactElement {
  return (
    <div className="cwl-act-head">
      <h3 className="cwl-act-title">活动流</h3>
    </div>
  )
}

function ActivityChips({ filter, onSelect }: {
  readonly filter: CategoryFilter
  readonly onSelect: (id: CategoryFilter) => void
}): ReactElement {
  return (
    <div className="cwl-act-chips" role="group" aria-label="类别">
      {CATEGORY_FILTERS.map((entry) => (
        <Button
          key={entry.id}
          variant="ghost"
          className="cwl-studio-chip"
          testId={`activity-filter-${entry.id}`}
          ariaPressed={filter === entry.id}
          onClick={() => onSelect(entry.id)}
        >
          {entry.label}
        </Button>
      ))}
    </div>
  )
}

function ActivityDay({ group, offset, revokeError, onFollow, onRevoke }: {
  readonly group: ReturnType<typeof activityGroups>[number]
  readonly offset: number
  readonly revokeError: RevokeError | null
  readonly onFollow: (entry: ActivityEntry) => void
  readonly onRevoke: (entry: ActivityEntry) => void
}): ReactElement {
  return (
    <section className="cwl-act-group" data-testid="activity-day">
      <h4 className="cwl-act-day">
        <span>{group.label}</span>
        <span className="cwl-act-day-count">{group.count} 条</span>
      </h4>
      <ol className="cwl-act-rows">
        {group.rows.map((entry) => (
          <ActivityRow
            key={entry.seq}
            entry={entry}
            offset={offset}
            revokeError={revokeError}
            onFollow={onFollow}
            onRevoke={onRevoke}
          />
        ))}
      </ol>
    </section>
  )
}

function ActivityRow({ entry, offset, revokeError, onFollow, onRevoke }: {
  readonly entry: ActivityEntry
  readonly offset: number
  readonly revokeError: RevokeError | null
  readonly onFollow: (entry: ActivityEntry) => void
  readonly onRevoke: (entry: ActivityEntry) => void
}): ReactElement {
  const model = activityRowModel(entry, revokeError)
  return (
    <li
      className="cwl-act-row"
      data-testid={`activity-row-${entry.seq}`}
      data-category={entry.category}
    >
      <span className="cwl-act-dot" data-category={entry.category} aria-hidden="true" />
      <span className="cwl-act-time">{formatClock(entry.at, offset)}</span>
      <span className="cwl-act-body">
        <span className="cwl-act-label">{entry.label}</span>
        <span className="cwl-act-text">{entry.text}</span>
        <span className="cwl-act-detail">
          {entry.detail}
          <Maybe when={model.targetText !== null}>
            {' · '}
            <Button
              variant="ghost"
              className="cwl-btn cwl-act-link"
              testId={`activity-link-${entry.seq}`}
              onClick={() => onFollow(entry)}
            >
              {model.targetText}
            </Button>
          </Maybe>
          <Maybe when={model.showRevoke}>
            {' · '}
            <Button
              variant="ghost"
              className="cwl-btn cwl-act-link"
              testId={`activity-revoke-${entry.seq}`}
              onClick={() => onRevoke(entry)}
            >
              撤回
            </Button>
          </Maybe>
        </span>
        <Maybe when={model.errorText !== null}>
          <span className="cwl-act-error" role="alert" data-testid={`activity-revoke-error-${entry.seq}`}>
            {model.errorText}
          </span>
        </Maybe>
      </span>
    </li>
  )
}
