/**
 * 右侧栏「工作项」标签的列表：阶段筛选、标题搜索、按阶段分组与已完成折叠。
 *
 * 数据来自面板层传入的 `DocumentListHandle`（`useDocumentList(sessionId)`：studio 的 document 目标 → 各文档视图），
 * 阶段由 `document-model.ts#summarizeDocuments` 算，任务标题与状态取自计划页
 * 快照的 `tasks`。点击一行只把 documentId 交给调用方，查看器由同一个标签
 * 的 `DocumentPanel` 打开；本组件不持有标签，因此不再标记 `data-open`。
 */
import { useMemo, useState, type ReactElement } from 'react'
import type { DocumentKind, DocumentView, IsoTime, Task } from '../../protocol/index.ts'
import type { PanelErrorInfo } from '../contracts.ts'
import { Button } from '../ui/button.tsx'
import { EmptyState } from '../ui/empty-state.tsx'
import { Input } from '../ui/field.tsx'
import { documentErrorText } from './document-actions.ts'
import type { DocumentListHandle } from './document-hooks.tsx'
import {
  countStages,
  documentSubtitle,
  filterByTitle,
  KIND_BADGE,
  relativeTime,
  STAGE_FILTERS,
  STAGE_GROUPS,
  summarizeDocuments,
  type DocumentSummary,
  type StageFilter,
} from './document-model.ts'

const EMPTY_TEXT = '还没有工作项。主题产出文档、图表或画布后，会出现在这里。'

export interface DocumentListProps {
  readonly list: DocumentListHandle
  readonly tasks: readonly Task[]
  readonly onOpen: (documentId: string) => void
}

function KindBadge({ kind }: { readonly kind: DocumentKind }): ReactElement {
  return (
    <span className="cwl-wil-kind" data-kind={kind} aria-hidden="true">
      {KIND_BADGE[kind]}
    </span>
  )
}

interface StageChipsProps {
  readonly filter: StageFilter
  readonly counts: ReadonlyMap<string, number>
  readonly onFilter: (filter: StageFilter) => void
}

function StageChips(props: StageChipsProps): ReactElement {
  return (
    <div className="cwl-wil-chips" role="group" aria-label="阶段">
      {STAGE_FILTERS.map((entry) => (
        <Button
          key={entry.id}
          variant="ghost"
          className="cwl-studio-chip"
          testId={`document-filter-${entry.id}`}
          ariaPressed={props.filter === entry.id}
          onClick={() => props.onFilter(entry.id)}
        >
          {entry.label}
          <span className="cwl-studio-chip-count">{props.counts.get(entry.id) ?? 0}</span>
        </Button>
      ))}
    </div>
  )
}

function SearchButton({ open, onToggle }: {
  readonly open: boolean
  readonly onToggle: () => void
}): ReactElement {
  return (
    <Button
      variant="ghost"
      className="cwl-btn cwl-wil-search-btn"
      testId="document-search-toggle"
      ariaLabel="搜索工作项"
      ariaPressed={open}
      onClick={onToggle}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    </Button>
  )
}

interface SearchBarProps {
  readonly open: boolean
  readonly query: string
  readonly onQuery: (value: string) => void
}

function SearchBar(props: SearchBarProps): ReactElement | null {
  if (!props.open) return null
  return (
    <Input
      className="cwl-input cwl-wil-search"
      testId="document-search"
      label="按标题过滤"
      placeholder="按标题过滤"
      type="search"
      value={props.query}
      onValue={props.onQuery}
    />
  )
}

interface DocumentRowProps {
  readonly entry: DocumentSummary
  readonly now: IsoTime
  readonly onOpen: (documentId: string) => void
}

function DocumentRow(props: DocumentRowProps): ReactElement {
  const { item } = props.entry.view
  return (
    <li>
      <button
        type="button"
        className="cwl-wil-row"
        data-testid={`document-row-${item.documentId}`}
        data-stage={props.entry.stage}
        onClick={() => props.onOpen(item.documentId)}
      >
        <KindBadge kind={item.kind} />
        <span className="cwl-wil-text">
          <span className="cwl-wil-title">{item.title}</span>
          <span className="cwl-wil-sub" data-testid={`document-row-sub-${item.documentId}`}>
            {documentSubtitle(props.entry)}
          </span>
        </span>
        <span className="cwl-wil-time">{relativeTime(item.updatedAt, props.now)}</span>
      </button>
    </li>
  )
}

interface GroupRowsProps {
  readonly group: (typeof STAGE_GROUPS)[number]
  readonly entries: readonly DocumentSummary[]
  readonly now: IsoTime
  readonly onOpen: (documentId: string) => void
}

function GroupRows(props: GroupRowsProps): ReactElement | null {
  const rows = props.entries.filter((entry) => entry.stage === props.group.id)
  if (rows.length === 0) return null
  return (
    <section className="cwl-wil-group" data-testid={`document-group-${props.group.id}`}>
      <h3 className="cwl-wil-group-head">
        <span>{props.group.label}</span>
        <span className="cwl-wil-group-count">{rows.length}</span>
      </h3>
      <ul className="cwl-wil-rows">
        {rows.map((entry) => (
          <DocumentRow key={entry.view.item.documentId} entry={entry} now={props.now} onOpen={props.onOpen} />
        ))}
      </ul>
    </section>
  )
}

interface DocumentGroupsProps {
  readonly filter: StageFilter
  readonly entries: readonly DocumentSummary[]
  readonly now: IsoTime
  readonly onOpen: (documentId: string) => void
}

function DocumentGroups(props: DocumentGroupsProps): ReactElement {
  return (
    <>
      {STAGE_GROUPS
        .filter((group) => props.filter === 'all' || props.filter === group.id)
        .map((group) => (
          <GroupRows
            key={group.id}
            group={group}
            entries={props.entries}
            now={props.now}
            onOpen={props.onOpen}
          />
        ))}
    </>
  )
}

function doneSummary(done: readonly DocumentSummary[]): string {
  const titles = done.slice(0, 2).map((entry) => entry.view.item.title).join('、')
  const suffix = done.length > 2 ? ' 等' : ''
  return `已完成 ${done.length} 个工作项 · ${titles}${suffix}`
}

function DoneRows({ done, open, now, onOpen }: {
  readonly done: readonly DocumentSummary[]
  readonly open: boolean
  readonly now: IsoTime
  readonly onOpen: (documentId: string) => void
}): ReactElement | null {
  if (!open) return null
  return (
    <ul className="cwl-wil-rows">
      {done.map((entry) => (
        <DocumentRow key={entry.view.item.documentId} entry={entry} now={now} onOpen={onOpen} />
      ))}
    </ul>
  )
}

interface DoneGroupProps {
  readonly filter: StageFilter
  readonly entries: readonly DocumentSummary[]
  readonly open: boolean
  readonly now: IsoTime
  readonly onOpen: (documentId: string) => void
  readonly onToggle: () => void
}

function DoneGroup(props: DoneGroupProps): ReactElement | null {
  if (props.filter !== 'all') return null
  const done = props.entries.filter((entry) => entry.stage === 'done')
  if (done.length === 0) return null
  return (
    <section className="cwl-wil-group" data-testid="document-group-done">
      <button
        type="button"
        className="cwl-wil-done"
        data-testid="document-done-toggle"
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        <span className="cwl-wil-done-check" aria-hidden="true">✓</span>
        <span className="cwl-wil-done-text">{doneSummary(done)}</span>
        <span className="cwl-wil-done-chevron" aria-hidden="true">{props.open ? '⌄' : '›'}</span>
      </button>
      <DoneRows done={done} open={props.open} now={props.now} onOpen={props.onOpen} />
    </section>
  )
}

function NoMatches({ matched }: { readonly matched: readonly DocumentSummary[] }): ReactElement | null {
  if (matched.length > 0) return null
  return <p className="cwl-wil-none" data-testid="document-none">没有匹配的工作项。</p>
}

function DocumentListLoading(): ReactElement {
  return (
    <p className="cwl-document-loading" data-testid="document-list-loading" role="status">
      正在加载工作项…
    </p>
  )
}

function DocumentListError({ error, onRetry }: {
  readonly error: PanelErrorInfo
  readonly onRetry: () => void
}): ReactElement {
  return (
    <div className="cwl-document-loading" role="alert" data-testid="document-list-error">
      {documentErrorText(error)}
      <Button testId="document-list-retry" onClick={onRetry}>重试</Button>
    </div>
  )
}

function DocumentListEmpty(): ReactElement {
  return (
    <EmptyState className="cwl-empty" role="status" testId="panel-empty">
      {EMPTY_TEXT}
    </EmptyState>
  )
}

function useSummaries(
  views: readonly DocumentView[] | null,
  tasks: readonly Task[],
): readonly DocumentSummary[] {
  const tasksMap = useMemo(
    () => new Map(tasks.map((task) => [task.taskId, task] as const)),
    [tasks],
  )
  return useMemo(
    () => (views === null ? [] : summarizeDocuments(views, tasksMap)),
    [views, tasksMap],
  )
}

function DocumentListBody({ summaries, onOpen }: {
  readonly summaries: readonly DocumentSummary[]
  readonly onOpen: (documentId: string) => void
}): ReactElement {
  const [filter, setFilter] = useState<StageFilter>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [doneOpen, setDoneOpen] = useState(false)
  const now = new Date().toISOString()
  const matched = filterByTitle(summaries, query)
  const counts = countStages(summaries)
  return (
    <div className="cwl-wil" data-testid="document-list" data-loaded="true">
      <div className="cwl-wil-bar">
        <StageChips filter={filter} counts={counts} onFilter={setFilter} />
        <SearchButton
          open={searchOpen}
          onToggle={() => {
            setSearchOpen((value) => !value)
            setQuery('')
          }}
        />
      </div>
      <SearchBar open={searchOpen} query={query} onQuery={setQuery} />
      <div className="cwl-wil-groups">
        <DocumentGroups filter={filter} entries={matched} now={now} onOpen={onOpen} />
        <DoneGroup
          filter={filter}
          entries={matched}
          open={doneOpen}
          now={now}
          onOpen={onOpen}
          onToggle={() => setDoneOpen((value) => !value)}
        />
        <NoMatches matched={matched} />
      </div>
      <footer className="cwl-wil-foot">
        <span className="cwl-wil-live" aria-hidden="true" />
        实时更新中 · 主题产出的文档、图表、画布自动成为工作项
      </footer>
    </div>
  )
}

export function DocumentList({ list, tasks, onOpen }: DocumentListProps): ReactElement {
  const { views, error, reload } = list
  const summaries = useSummaries(views, tasks)
  if (error !== null) return <DocumentListError error={error} onRetry={reload} />
  if (views === null) return <DocumentListLoading />
  if (views.length === 0) return <DocumentListEmpty />
  return <DocumentListBody summaries={summaries} onOpen={onOpen} />
}
