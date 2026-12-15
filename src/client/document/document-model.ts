/**
 * Pure document-list helpers (L12a): kind badges, stage summaries, relative
 * time and the stage filters. No React and no DOM, so the hooks and the
 * later list panel can share one projection.
 *
 * `documentStage` mirrors `src/domains/document/studio.ts#documentStage` rule
 * for rule; the domain module is not pure (it reads the event log), so the
 * client half cannot import it (tests/guards/architecture.test.mjs). Keep the
 * two in the same order: the first matching condition wins.
 */
import type {
  DocumentId,
  DocumentKind,
  DocumentStage,
  DocumentView,
  IsoTime,
  StudioEntry,
  Task,
  TaskStatus,
} from '../../protocol/index.ts'

/** 种类徽标：markdown MD、diagram 图、canvas 画。宿主标签的小图标也用它。 */
export const KIND_BADGE: Readonly<Record<DocumentKind, string>> = {
  markdown: 'MD',
  diagram: '图',
  canvas: '画',
}

export interface DocumentSummary {
  readonly view: DocumentView
  readonly stage: DocumentStage
  readonly task: Task | null
  readonly openThreads: number
}

/** Task statuses whose document waits for the user's confirmation. */
const CONFIRMING_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'reported',
  'in_review',
  'merge_ready',
  'done',
])

function hasOpenSuggestion(view: DocumentView): boolean {
  return view.suggestions.some((suggestion) => suggestion.status === 'open')
    || view.elementSuggestions.some((suggestion) => suggestion.status === 'open')
}

/** A thread whose latest comment came from anyone other than the user. */
function awaitsTopicReply(view: DocumentView): boolean {
  return view.threads.some((thread) => {
    if (thread.resolved) return false
    const last = thread.comments.at(-1)
    return last !== undefined && last.author !== 'user'
  })
}

/** Same rules and order as the domain `documentStage`. */
export function documentStage(view: DocumentView, taskStatus: TaskStatus | null): DocumentStage {
  const finished = view.confirmedRevision === view.item.revision || taskStatus === 'cancelled'
  if (finished) return 'done'
  if (hasOpenSuggestion(view)) return 'confirm'
  if (awaitsTopicReply(view)) return 'feedback'
  return taskStatus !== null && CONFIRMING_TASK_STATUSES.has(taskStatus) ? 'confirm' : 'active'
}

function summarizeOne(view: DocumentView, tasks: ReadonlyMap<string, Task>): DocumentSummary {
  const task = view.item.taskId === null ? null : tasks.get(view.item.taskId) ?? null
  return {
    view,
    task,
    stage: documentStage(view, task?.status ?? null),
    openThreads: view.threads.filter((thread) => !thread.resolved).length,
  }
}

/** Project every view into the list row shape. */
export function summarizeDocuments(
  views: readonly DocumentView[],
  tasks: ReadonlyMap<string, Task>,
): readonly DocumentSummary[] {
  return views.map((view) => summarizeOne(view, tasks))
}

/** 待确认 + 需反馈：宿主 Cowork 标签上的计数徽标。 */
export function attentionCount(summaries: readonly DocumentSummary[]): number {
  return summaries.filter((entry) => entry.stage === 'confirm' || entry.stage === 'feedback').length
}

/** 相对时间：不到 1 小时按分钟（至少 1），不到 1 天按小时，其余按天。 */
export function relativeTime(at: IsoTime, now: IsoTime): string {
  const minutes = Math.max(1, Math.floor((Date.parse(now) - Date.parse(at)) / 60_000))
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

/** 副标题：任务标题 · taskId · 批注 N；没有任务只有一个「手动打开」。 */
export function documentSubtitle(entry: DocumentSummary): string {
  const parts = entry.task === null ? ['手动打开'] : [entry.task.title, entry.task.taskId]
  if (entry.openThreads > 0) parts.push(`批注 ${entry.openThreads}`)
  return parts.join(' · ')
}

/** 按标题过滤；空查询原样返回。 */
export function filterByTitle(entries: readonly DocumentSummary[], query: string): readonly DocumentSummary[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return entries
  return entries.filter((entry) => entry.view.item.title.toLowerCase().includes(needle))
}

/** 全部计数加上每个阶段自己的计数。 */
export function countStages(entries: readonly DocumentSummary[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>([['all', entries.length]])
  for (const entry of entries) counts.set(entry.stage, (counts.get(entry.stage) ?? 0) + 1)
  return counts
}

/** 阶段筛选：全部 / 待确认 / 需反馈 / 进行中。已完成折叠在列表底部，不单独筛。 */
export const STAGE_GROUPS = [
  { id: 'confirm', label: '待确认' },
  { id: 'feedback', label: '需反馈' },
  { id: 'active', label: '进行中' },
] as const

export const STAGE_FILTERS = [
  { id: 'all', label: '全部' },
  ...STAGE_GROUPS,
] as const

export type StageFilter = (typeof STAGE_FILTERS)[number]['id']

/**
 * The document ids carried by the studio entries, in entry order and without
 * repeats. `GET /studio` is the only list the protocol offers for documents.
 */
export function documentIdsFromStudio(entries: readonly StudioEntry[]): readonly DocumentId[] {
  const ids: DocumentId[] = []
  for (const entry of entries) {
    if (entry.target.kind !== 'document') continue
    if (ids.includes(entry.target.documentId)) continue
    ids.push(entry.target.documentId)
  }
  return ids
}
