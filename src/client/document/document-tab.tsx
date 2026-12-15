/**
 * 工作项标签（右侧栏「工作项」内）的文档查看器外壳：标签头（返回/面包屑/模式分段/
 * 「批注 N」/「确认」）、正文（阅读/编辑/源码 + 批注列）、错误条与状态行。
 *
 * 本阶段只有 markdown 支持阅读/编辑/源码；diagram / canvas 渲染最小占位，
 * 完整查看器属于后续阶段。正文容器带 `data-testid="document-body"`。
 */
import { useCallback, useEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import { WIDE_MIN_PX } from './editable-document.tsx'
import { documentErrorText } from './document-actions.ts'
import { DocumentBody, DocumentError } from './document-tab-body.tsx'
import { DocumentFooter } from './document-tab-footer.tsx'
import { DocumentHeader } from './document-tab-header.tsx'
import { UnsupportedDocument } from './document-tab-unsupported.tsx'
import {
  confirmBlocked,
  documentDataMode,
  documentKindSupported,
  documentTabCounts,
  documentTabSettings,
  documentViewFlags,
  threadsState,
  type DocumentMode,
  type DocumentTabProps,
  type DocumentTabSettings,
  type DocumentTabState,
} from './document-tab-model.ts'

export type { DocumentTabProps } from './document-tab-model.ts'

interface TabRuntime {
  readonly state: DocumentTabState
  readonly sectionRef: RefObject<HTMLElement>
  readonly width: number
}

function useSectionWidth(): { readonly sectionRef: RefObject<HTMLElement>; readonly width: number } {
  const sectionRef = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(0)
  const measure = useCallback((): void => {
    const element = sectionRef.current
    if (element !== null) setWidth(element.clientWidth)
  }, [])
  useEffect(() => {
    measure()
    const element = sectionRef.current
    if (element === null) return undefined
    const observer = new ResizeObserver(() => measure())
    observer.observe(element)
    return () => observer.disconnect()
  }, [measure])
  return { sectionRef, width }
}

function useDocumentTab(settings: DocumentTabSettings): TabRuntime {
  const [mode, setMode] = useState<DocumentMode>(settings.initialMode)
  const [showThreads, setShowThreads] = useState(true)
  const [confirming, setConfirming] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [outlineSlot, setOutlineSlot] = useState<HTMLSpanElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { sectionRef, width } = useSectionWidth()
  const counts = documentTabCounts(settings.view)
  const actions = settings.actions
  const onConfirm = (): void => {
    if (actions === null) return
    if (confirmBlocked(actions, counts, confirming)) return
    setConfirming(true)
    setError(null)
    actions.confirm(settings.view.item.revision).then(
      () => setConfirming(false),
      (reason: unknown) => {
        setConfirming(false)
        setError(documentErrorText(reason))
      },
    )
  }
  const state: DocumentTabState = {
    mode,
    onMode: setMode,
    showThreads,
    onToggleThreads: () => setShowThreads((value) => !value),
    onShowThreads: () => setShowThreads(true),
    drawerOpen,
    onToggleDrawer: () => setDrawerOpen((value) => !value),
    outlineSlot,
    setOutlineSlot,
    confirming,
    error,
    onConfirm,
  }
  return { state, sectionRef, width }
}

function MarkdownDocument({ settings, runtime }: {
  readonly settings: DocumentTabSettings
  readonly runtime: TabRuntime
}): ReactElement {
  const { state, width } = runtime
  const kind = settings.view.item.kind
  const flags = documentViewFlags(kind, state.mode, width, WIDE_MIN_PX)
  const counts = documentTabCounts(settings.view)
  return (
    <section
      ref={runtime.sectionRef}
      className="cwl-document"
      data-testid="document-tab"
      data-mode={documentDataMode(kind, state.mode)}
      data-threads={threadsState(state.showThreads)}
      data-suggestions={counts.pendingSuggestions}
    >
      <DocumentHeader settings={settings} state={state} counts={counts} flags={flags} />
      <DocumentError error={state.error} />
      <DocumentBody settings={settings} state={state} flags={flags} />
      <DocumentFooter settings={settings} state={state} counts={counts} flags={flags} />
    </section>
  )
}

export function DocumentTab(props: DocumentTabProps): ReactElement {
  const settings = documentTabSettings(props)
  const runtime = useDocumentTab(settings)
  if (!documentKindSupported(settings.view.item.kind)) return <UnsupportedDocument settings={settings} />
  return <MarkdownDocument settings={settings} runtime={runtime} />
}
