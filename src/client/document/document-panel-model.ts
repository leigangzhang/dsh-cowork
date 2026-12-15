/**
 * 工作项面板的纯逻辑：`openDocument` 请求的 nonce 门与文档标签的任务引用。
 * 不依赖 React 或 DOM，单测在 unit lane 覆盖。
 */
import type { DocumentId, DocumentView, Task } from '../../protocol/index.ts'
import type { DocumentTaskRef } from './document-tab-model.ts'

/** `openDocument` 请求的面；只读字段，不依赖 host-actions 运行时。 */
export interface DocumentOpenRequest {
  readonly documentId: string
  readonly nonce: number
}

/**
 * The request to open on this pass: only a new nonce (`> handledNonce`) naming
 * a document opens; a missing/empty request and a replay return null.
 */
export function openTarget(
  request: DocumentOpenRequest | null | undefined,
  handledNonce: number,
): DocumentOpenRequest | null {
  if (request === undefined) return null
  if (request === null) return null
  if (request.documentId === '') return null
  if (request.nonce <= handledNonce) return null
  return request
}

/** The task the document belongs to, shaped for the tab header; null is 手动打开. */
export function taskRefFor(view: DocumentView, tasks: readonly Task[]): DocumentTaskRef | null {
  const taskId = view.item.taskId
  if (taskId === null) return null
  const task = tasks.find((entry) => entry.taskId === taskId)
  if (task === undefined) return null
  return { taskId: task.taskId, title: task.title }
}

/** The document whose item path equals `path` (an artifact link target); null when none matches. */
export function documentIdForPath(
  views: readonly DocumentView[] | null,
  path: string,
): DocumentId | null {
  if (views === null) return null
  const hit = views.find((view) => view.item.path === path)
  return hit === undefined ? null : hit.item.documentId
}
