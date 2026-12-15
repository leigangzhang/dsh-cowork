/**
 * 右侧栏「工作项」标签的面板：列表 ↔ 文档查看器。
 *
 * 列表只在 `activeId === null` 时渲染；点一行或消费 `openDocument` 请求后进入
 * 查看器，读取该文档并接上写操作（写后通过 hook 的 `reload` 重读）。列表数据
 * 提到面板层加载，查看器里正文的工作项链接因此能直接按 path 找到目标文档。
 * 返回列表只重挂 `DocumentList`，阶段变化由文档事件流触发重读。
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { DocumentView, Task } from '../../protocol/index.ts'
import type { PanelErrorInfo } from '../contracts.ts'
import { Button } from '../ui/button.tsx'
import { createDocumentActions, documentErrorText } from './document-actions.ts'
import { useDocumentList, useDocumentView } from './document-hooks.tsx'
import { DocumentList } from './document-list.tsx'
import { DocumentTab } from './document-tab.tsx'
import { documentIdForPath, openTarget, taskRefFor, type DocumentOpenRequest } from './document-panel-model.ts'

export type { DocumentOpenRequest } from './document-panel-model.ts'

export interface DocumentPanelProps {
  readonly sessionId: string
  readonly tasks: readonly Task[]
  readonly utcOffsetMinutes: number
  readonly openRequest?: DocumentOpenRequest | null
}

interface OpenState {
  readonly activeId: string | null
  readonly setActiveId: (documentId: string | null) => void
}

/** The nonce gate: a request opens once, and a mount accepts the pending one. */
function useOpenRequest(openRequest: DocumentOpenRequest | null | undefined): OpenState {
  const [activeId, setActiveId] = useState<string | null>(null)
  const handledNonce = useRef(0)
  useEffect(() => {
    const request = openTarget(openRequest, handledNonce.current)
    if (request === null) return
    if (request.nonce <= handledNonce.current) return
    handledNonce.current = request.nonce
    setActiveId(request.documentId)
  }, [openRequest])
  return { activeId, setActiveId }
}

function ViewerLoading(): ReactElement {
  return (
    <section className="cwl-document" data-testid="document-viewer-state">
      <p className="cwl-document-loading" data-testid="document-loading" role="status">
        正在加载文档…
      </p>
    </section>
  )
}

function ViewerError({ error, onRetry }: {
  readonly error: PanelErrorInfo
  readonly onRetry: () => void
}): ReactElement {
  return (
    <section className="cwl-document" data-testid="document-viewer-state">
      <div className="cwl-document-loading" role="alert" data-testid="document-viewer-error">
        {documentErrorText(error)}
        <Button testId="document-retry" onClick={onRetry}>重试</Button>
      </div>
    </section>
  )
}

function DocumentViewer(props: {
  readonly sessionId: string
  readonly documentId: string
  readonly views: readonly DocumentView[] | null
  readonly tasks: readonly Task[]
  readonly utcOffsetMinutes: number
  readonly onBack: () => void
  readonly onOpenDocument: (documentId: string) => void
}): ReactElement {
  const { view, error, reload } = useDocumentView(props.sessionId, props.documentId)
  const actions = useMemo(
    () => createDocumentActions({
      sessionId: props.sessionId,
      documentId: props.documentId,
      onChanged: reload,
    }),
    [props.sessionId, props.documentId, reload],
  )
  const onOpenPath = useMemo(
    () => (path: string): void => {
      const target = documentIdForPath(props.views, path)
      if (target !== null) props.onOpenDocument(target)
    },
    [props.views, props.onOpenDocument],
  )
  if (error !== null) return <ViewerError error={error} onRetry={reload} />
  if (view === null) return <ViewerLoading />
  return (
    <DocumentTab
      view={view}
      actions={actions}
      task={taskRefFor(view, props.tasks)}
      topicName={null}
      topicActive={false}
      topicTitle={null}
      onBack={props.onBack}
      utcOffsetMinutes={props.utcOffsetMinutes}
      onReload={reload}
      onOpenPath={onOpenPath}
    />
  )
}

export function DocumentPanel({
  sessionId,
  tasks,
  utcOffsetMinutes,
  openRequest,
}: DocumentPanelProps): ReactElement {
  const { activeId, setActiveId } = useOpenRequest(openRequest)
  const list = useDocumentList(sessionId)
  if (activeId === null) {
    return <DocumentList list={list} tasks={tasks} onOpen={setActiveId} />
  }
  return (
    <DocumentViewer
      key={activeId}
      sessionId={sessionId}
      documentId={activeId}
      views={list.views}
      tasks={tasks}
      utcOffsetMinutes={utcOffsetMinutes}
      onBack={() => {
        setActiveId(null)
        list.reload()
      }}
      onOpenDocument={setActiveId}
    />
  )
}
