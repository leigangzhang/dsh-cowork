/**
 * Annotation layer UI rules (L12a, split out of the lab annotation layer):
 * which parts render at the current width, the outline and archive toggles,
 * reply/draft submission gates, and the sequential "accept all" walk. Pure
 * functions so the unit lane can cover the branches.
 */
import type { OutlineEntry } from '../../protocol/index.ts'
import type { OpenSuggestion } from './annotation-items.ts'

type LayerLayout = 'off' | 'rail' | 'gutter'

/** Layout mode: no threads hides the sidebar; a narrow body uses the marker rail. */
export function layoutKind(showThreads: boolean, rail: boolean): LayerLayout {
  if (!showThreads) return 'off'
  return rail ? 'rail' : 'gutter'
}

/** The outline is open when the user toggled it, otherwise only on a wide panel (>= 1100px). */
export function tocOpenValue(outlineOpen: boolean | null, rootWidth: number): boolean {
  return outlineOpen ?? rootWidth >= 1100
}

/** Toggle the outline, starting from its width-derived default. */
export function toggleOutlineValue(outlineOpen: boolean | null, rootWidth: number): boolean {
  return !tocOpenValue(outlineOpen, rootWidth)
}

/** The document has enough headings to show an outline. */
export function hasOutline(entries: readonly OutlineEntry[]): boolean {
  return entries.length > 1
}

/** `data-outline` marker: true when the outline exists, absent otherwise. */
export function outlineFlag(entries: readonly OutlineEntry[]): true | undefined {
  return entries.length > 1 || undefined
}

/** Reply/draft submit gate: not reading an attachment, and either text or attachment present. */
export function canSendComment(reading: boolean, text: string, attachmentCount: number): boolean {
  return !reading && (text.trim() !== '' || attachmentCount > 0)
}

/** The archive float only exists in the rail layout, with threads shown, archive open and non-empty. */
export function archiveFloatVisible(showThreads: boolean, rail: boolean, archiveOpen: boolean, hasArchive: boolean): boolean {
  return showThreads && rail && archiveOpen && hasArchive
}

/** The focused card floats only in the rail layout with threads shown. */
export function focusedFloatVisible(showThreads: boolean, rail: boolean): boolean {
  return showThreads && rail
}

/** Label of the resolved-thread toggle button. */
export function resolvedToggleLabel(showResolved: boolean): string {
  return showResolved ? '收起' : '显示'
}

/** Next suggestion to step through; -1 when none exist. */
function nextSuggestionStep(current: number, count: number): number {
  return count === 0 ? -1 : (current + 1) % count
}

/** Accept pending suggestions in order; conflicts leave the count of failed accepts. */
export async function acceptAllInOrder(
  ids: readonly string[],
  resolve: (suggestionId: string, accept: boolean) => Promise<unknown>,
): Promise<number> {
  let failed = 0
  for (const id of ids) {
    try {
      await resolve(id, true)
    } catch {
      failed += 1
    }
  }
  return failed
}

/** The pending suggestion a "step" should focus: its index and entry. */
export function nextSuggestionStepEntry(
  current: number,
  openSuggestions: readonly OpenSuggestion[],
): { readonly index: number; readonly entry: OpenSuggestion } | null {
  const index = nextSuggestionStep(current, openSuggestions.length)
  if (index < 0) return null
  const entry = openSuggestions[index]
  return entry === undefined ? null : { index, entry }
}
