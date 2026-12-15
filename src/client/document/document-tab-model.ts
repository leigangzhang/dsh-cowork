/**
 * 文档查看器外壳的纯逻辑：props 默认值、模式可用性、计数、面包屑与源码行。
 * 不依赖 React 或 DOM，单测在 unit lane 覆盖。
 */
import type { DocumentKind, DocumentView } from '../../protocol/index.ts'
import type { DocumentActions } from './document-actions.ts'

export const DOCUMENT_MODES = [
  { id: 'read', label: '阅读' },
  { id: 'edit', label: '编辑' },
  { id: 'source', label: '源码' },
] as const
export type DocumentMode = (typeof DOCUMENT_MODES)[number]['id']

/** 标签头里的任务：没有任务（手动打开）为 null。 */
export interface DocumentTaskRef {
  readonly taskId: string
  readonly title: string
}

export interface DocumentTabProps {
  readonly view: DocumentView
  /** null：只读（没有接上命令）。 */
  readonly actions?: DocumentActions | null
  readonly task?: DocumentTaskRef | null
  readonly topicName?: string | null
  readonly topicActive?: boolean
  readonly topicTitle?: string | null
  readonly onBack?: (() => void) | null
  readonly utcOffsetMinutes?: number
  readonly initialMode?: DocumentMode
  /** 打开正文里指向的工作项文件（图表的链接卡）；没接上时链接走普通跳转。 */
  readonly onOpenPath?: (path: string) => void
  /** 重新读取当前工作项；编辑保存冲突时「重新载入」入口调用它。 */
  readonly onReload?: (() => void) | null
}

export interface DocumentTabSettings {
  readonly view: DocumentView
  readonly actions: DocumentActions | null
  readonly task: DocumentTaskRef | null
  readonly topicName: string | null
  readonly topicActive: boolean
  readonly topicTitle: string | null
  readonly onBack: (() => void) | null
  readonly utcOffsetMinutes: number
  readonly initialMode: DocumentMode
  readonly onOpenPath?: (path: string) => void
  readonly onReload?: (() => void) | null
}

/** props 的默认值一次算好，组件主体只读结果。 */
export function documentTabSettings(props: DocumentTabProps): DocumentTabSettings {
  return {
    view: props.view,
    actions: props.actions ?? null,
    task: props.task ?? null,
    topicName: props.topicName ?? null,
    topicActive: props.topicActive ?? false,
    topicTitle: props.topicTitle ?? null,
    onBack: props.onBack ?? null,
    utcOffsetMinutes: props.utcOffsetMinutes ?? 0,
    initialMode: props.initialMode ?? 'read',
    onOpenPath: props.onOpenPath,
    onReload: props.onReload,
  }
}

/** 标签头与正文共享的状态；随组件一起传给子块。 */
export interface DocumentTabState {
  readonly mode: DocumentMode
  readonly onMode: (mode: DocumentMode) => void
  readonly showThreads: boolean
  readonly onToggleThreads: () => void
  readonly onShowThreads: () => void
  readonly drawerOpen: boolean
  readonly onToggleDrawer: () => void
  readonly outlineSlot: HTMLSpanElement | null
  readonly setOutlineSlot: (el: HTMLSpanElement | null) => void
  readonly confirming: boolean
  readonly error: string | null
  readonly onConfirm: () => void
}

/** 本阶段只有 markdown 有阅读/编辑/源码；diagram 与 canvas 走占位。 */
export function documentKindSupported(kind: DocumentKind): boolean {
  return kind === 'markdown'
}

export function documentDataMode(kind: DocumentKind, mode: DocumentMode): string {
  return kind === 'markdown' ? mode : kind
}

export interface DocumentTabFlags {
  readonly editDoc: boolean
  readonly drawerMode: boolean
}

/** 源码与窄栏编辑旁没有批注栏，「批注」改为开关右侧的批注列。 */
export function documentViewFlags(
  kind: DocumentKind,
  mode: DocumentMode,
  width: number,
  wideMinPx: number,
): DocumentTabFlags {
  const markdown = kind === 'markdown'
  const editDoc = markdown && mode === 'edit'
  const narrowEdit = mode === 'edit' && width > 0 && width < wideMinPx
  const drawerMode = markdown && (mode === 'source' || narrowEdit)
  return { editDoc, drawerMode }
}

export function threadsState(showThreads: boolean): string {
  return showThreads ? 'shown' : 'hidden'
}

export interface DocumentTabCounts {
  readonly pendingSuggestions: number
  readonly openThreads: number
  readonly groupedSuggestions: number
  readonly confirmed: boolean
}

export function documentTabCounts(view: DocumentView): DocumentTabCounts {
  const pendingSuggestions = view.suggestions.filter((suggestion) => suggestion.status === 'open').length
    + view.elementSuggestions.filter((suggestion) => suggestion.status === 'open').length
  const openThreads = view.threads.filter((thread) => !thread.resolved).length
  // 同一批注下有多条建议并进汇总卡时，批注按钮把它们一起计数（「批注 3」= 1 条批注 + 2 处建议）。
  const groupedSuggestions = view.suggestions.filter((suggestion) => suggestion.threadId !== null && suggestion.status === 'open').length
  const confirmed = view.confirmedRevision === view.item.revision
  return { pendingSuggestions, openThreads, groupedSuggestions, confirmed }
}

export function threadCountLabel(counts: DocumentTabCounts): string {
  const extra = counts.groupedSuggestions > 1 ? counts.groupedSuggestions : 0
  return `批注 ${counts.openThreads + extra}`
}

/** 确认按钮禁用（也是确认处理器的前置判断）：没有命令、已确认或正在确认。 */
export function confirmBlocked(actions: DocumentActions | null, counts: DocumentTabCounts, confirming: boolean): boolean {
  return actions === null || counts.confirmed || confirming
}

/** 面包屑里「· 工作项」之后的一段；手动打开的文档没有任务。 */
export function crumbRest(task: DocumentTaskRef | null, title: string): string {
  return task === null ? ' · 手动打开' : ` · ${title} ${task.taskId}`
}

/** 源码视图逐行：去掉末尾换行后按行拆开。 */
export function sourceLines(text: string): readonly string[] {
  return text.replace(/\n$/, '').split('\n')
}

/** 空行在源码视图里显示一个空格，保持行高。 */
export function sourceLineText(line: string): string {
  return line === '' ? ' ' : line
}

/** 窄栏编辑或源码模式下，正文旁的批注列是否展开。 */
export function drawerShown(flags: DocumentTabFlags, drawerOpen: boolean): boolean {
  return flags.drawerMode && drawerOpen
}
