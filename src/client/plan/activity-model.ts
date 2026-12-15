/**
 * Pure view models for the activity stream: category filtering, day grouping,
 * the recent window and row metadata.
 */
import type { ActivityCategory, ActivityEntry, IsoTime, StudioTarget } from '../../protocol/index.ts'
import { panelErrorText } from '../error-text.ts'

/** How many rows show before "更早 N 条". */
export const ACTIVITY_RECENT = 7

/** Category chips, in the lab order. */
export const CATEGORY_FILTERS: ReadonlyArray<{ readonly id: 'all' | ActivityCategory; readonly label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'plan', label: '计划' },
  { id: 'topic', label: '主题' },
  { id: 'merge', label: '合并' },
  { id: 'asset', label: '资料' },
  { id: 'rule', label: '规则' },
]

/** One active category chip. */
export type CategoryFilter = (typeof CATEGORY_FILTERS)[number]['id']

/** Link labels for targets this panel can actually reach; asset targets have no view yet. */
export function targetLabel(target: StudioTarget | null): string | null {
  if (target === null) return null
  if (target.kind === 'asset') return null
  if (target.kind === 'inbox') return '收件箱'
  if (target.kind === 'plan') return '计划'
  return '查看'
}

/** Local calendar day index and label for one timestamp. */
function localDay(at: IsoTime, offsetMinutes: number): { readonly index: number; readonly label: string } {
  const local = new Date(Date.parse(at) + offsetMinutes * 60_000)
  return {
    index: Math.floor(local.getTime() / 86_400_000),
    label: `${local.getUTCMonth() + 1} 月 ${local.getUTCDate()} 日`,
  }
}

/** Table-friendly day heading: 今天 / 昨天 / M 月 D 日. */
export function dayLabel(at: IsoTime, now: IsoTime, offsetMinutes: number): string {
  const day = localDay(at, offsetMinutes)
  const today = localDay(now, offsetMinutes).index
  if (day.index === today) return '今天'
  if (day.index === today - 1) return '昨天'
  return day.label
}

/** One rendered day group. */
export interface ActivityGroup {
  readonly label: string
  readonly count: number
  readonly rows: readonly ActivityEntry[]
}

/** Filter rows by category chip. */
export function filterActivity(entries: readonly ActivityEntry[], filter: CategoryFilter): readonly ActivityEntry[] {
  if (filter === 'all') return entries
  return entries.filter((entry) => entry.category === filter)
}

/** Split the filtered rows into the visible slice and the hidden remainder. */
export function sliceActivity(rows: readonly ActivityEntry[], expanded: boolean): {
  readonly shown: readonly ActivityEntry[]
  readonly hiddenCount: number
} {
  if (expanded) return { shown: rows, hiddenCount: 0 }
  return { shown: rows.slice(0, ACTIVITY_RECENT), hiddenCount: Math.max(0, rows.length - ACTIVITY_RECENT) }
}

/** Group visible rows by day; the count is for the whole filtered set. */
export function activityGroups(
  filtered: readonly ActivityEntry[],
  shown: readonly ActivityEntry[],
  now: IsoTime,
  offsetMinutes: number,
): readonly ActivityGroup[] {
  const counts = new Map<string, number>()
  for (const entry of filtered) {
    const label = dayLabel(entry.at, now, offsetMinutes)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const groups: { label: string; rows: ActivityEntry[] }[] = []
  for (const entry of shown) {
    const label = dayLabel(entry.at, now, offsetMinutes)
    const last = groups[groups.length - 1]
    if (last !== undefined && last.label === label) last.rows.push(entry)
    else groups.push({ label, rows: [entry] })
  }
  return groups.map((group) => ({ label: group.label, rows: group.rows, count: counts.get(group.label) ?? group.rows.length }))
}

/** Per-row render flags derived from the target, revoke and error state. */
export function activityRowModel(entry: ActivityEntry, revokeError: { readonly seq: number; readonly text: string } | null): {
  readonly targetText: string | null
  readonly showRevoke: boolean
  readonly errorText: string | null
} {
  return {
    targetText: targetLabel(entry.target),
    showRevoke: entry.revoke !== undefined,
    errorText: revokeError !== null && revokeError.seq === entry.seq ? revokeError.text : null,
  }
}

/** Chinese copy for a failed revoke. */
export function revokeErrorText(error: unknown): string {
  return panelErrorText(error)
}

/** Today's label is derived from the browser clock with the default offset. */
export function activityClock(now: IsoTime): string {
  return now
}

/** Readable pending-seam title for a document target; falls back to the id when text is empty. */
export function documentTargetTitle(text: string, documentId: string): string {
  const trimmed = text.trim()
  return trimmed === '' ? documentId : trimmed
}

/** Navigation request for an activity target; unsupported targets and assets stay inert. */
export function activityTargetRequest(target: StudioTarget | null):
  | { readonly kind: 'tab'; readonly tab: string; readonly inboxId: string | null }
  | { readonly kind: 'document'; readonly documentId: string }
  | null {
  if (target === null) return null
  if (target.kind === 'asset') return null
  if (target.kind === 'inbox') return { kind: 'tab', tab: 'topics', inboxId: target.itemId }
  if (target.kind === 'plan') return { kind: 'tab', tab: 'plan', inboxId: null }
  return { kind: 'document', documentId: target.documentId }
}
