/**
 * The document panel's write commands (L12a): annotations, replies, thread
 * resolve/ask, suggestion resolve, document revise/confirm, and attachment
 * upload. Every method posts to the frozen `PanelRoutes` prefix and returns
 * the response field the view needs.
 *
 * The protocol has no route that creates a suggestion, so this surface has no
 * `propose`: suggestions arrive through events and are only resolved here.
 * The upload is two-step: the file posts to the attachments route first, and
 * the returned `{ name, mediaType, size, url }` is what a comment carries.
 */
import type { CommentAttachmentInput, SessionId, TextAnchor } from '../../protocol/index.ts'
import { PLAN_PANEL_PREFIX } from '../../panel/plan-contract.ts'
import { PanelApiError, postPanelJson } from '../api.ts'
import { panelErrorText } from '../error-text.ts'

/** Upload one picked file and return the attachment reference a comment carries. */
export type UploadAttachment = (file: File) => Promise<CommentAttachmentInput>

export interface DocumentActions {
  addAnnotation(
    anchor: TextAnchor,
    body: string,
    attachments?: readonly CommentAttachmentInput[],
  ): Promise<{ threadId: string }>
  reply(threadId: string, body: string, attachments?: readonly CommentAttachmentInput[]): Promise<unknown>
  resolveThread(threadId: string, resolved: boolean): Promise<unknown>
  askTopic(threadId: string): Promise<{ sessionId: SessionId }>
  resolveSuggestion(suggestionId: string, accept: boolean): Promise<{ revision: number }>
  revise(baseRevision: number, text: string): Promise<{ revision: number }>
  confirm(revision: number): Promise<void>
  uploadAttachment: UploadAttachment
}

export interface DocumentActionsOptions {
  readonly sessionId: string
  readonly documentId: string
  /** Called after every successful write except the attachment upload. */
  readonly onChanged?: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A response body that does not carry the field the route promised. */
function invalidBody(path: string): PanelApiError {
  return new PanelApiError('internal', `文档接口返回了无法识别的内容：${path}`, path)
}

function requireString(body: unknown, field: string, path: string): string {
  if (!isRecord(body) || typeof body[field] !== 'string' || body[field] === '') throw invalidBody(path)
  return body[field]
}

function requireRevision(body: unknown, path: string): number {
  if (!isRecord(body) || typeof body.revision !== 'number' || !Number.isInteger(body.revision)) throw invalidBody(path)
  return body.revision
}

function requireOk(body: unknown, path: string): void {
  if (!isRecord(body) || body.ok !== true) throw invalidBody(path)
}

function documentPath(documentId: string): string {
  return `${PLAN_PANEL_PREFIX}/documents/${encodeURIComponent(documentId)}`
}

function threadPath(threadId: string): string {
  return `${PLAN_PANEL_PREFIX}/annotations/${encodeURIComponent(threadId)}`
}

/** The optional `attachments` field is omitted when absent, as the route expects. */
function attachmentsField(attachments: readonly CommentAttachmentInput[] | undefined): Record<string, unknown> {
  return attachments === undefined ? {} : { attachments }
}

/** Base64 of the file's bytes via binary string + btoa; Buffer is not in the browser bundle. */
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

async function uploadAttachment(
  sessionId: string,
  documentId: string,
  file: File,
): Promise<CommentAttachmentInput> {
  const path = `${documentPath(documentId)}/attachments`
  const dataBase64 = await fileToBase64(file)
  const body = await postPanelJson(path, {
    sessionId,
    name: file.name,
    mediaType: file.type || 'text/plain',
    dataBase64,
  })
  return parseUploadedAttachment(body, path)
}

function parseUploadedAttachment(body: unknown, path: string): CommentAttachmentInput {
  if (!isRecord(body) || body.ok !== true || !isRecord(body.attachment)) throw invalidBody(path)
  const { name, mediaType, size, url } = body.attachment
  if (
    typeof name !== 'string' || name === ''
    || typeof mediaType !== 'string' || mediaType === ''
    || typeof size !== 'number' || !Number.isFinite(size) || size < 0
    || typeof url !== 'string' || url === ''
  ) {
    throw invalidBody(path)
  }
  return { name, mediaType, size, url }
}

/**
 * Build the write surface for one document in one session. Each successful
 * write calls `onChanged`; the upload does not, because the comment it is
 * waiting for has not been posted yet.
 */
export function createDocumentActions(options: DocumentActionsOptions): DocumentActions {
  const { sessionId, documentId, onChanged } = options
  const documentBase = documentPath(documentId)
  const changed = (): void => {
    onChanged?.()
  }

  return {
    addAnnotation: async (anchor, body, attachments) => {
      const path = `${documentBase}/annotations`
      const response = await postPanelJson(path, {
        sessionId,
        anchor,
        body,
        ...attachmentsField(attachments),
      })
      const threadId = requireString(response, 'threadId', path)
      changed()
      return { threadId }
    },
    reply: async (threadId, body, attachments) => {
      const path = `${threadPath(threadId)}/replies`
      const response = await postPanelJson(path, {
        sessionId,
        body,
        ...attachmentsField(attachments),
      })
      requireString(response, 'commentId', path)
      changed()
      return response
    },
    resolveThread: async (threadId, resolved) => {
      const path = `${threadPath(threadId)}/resolve`
      const response = await postPanelJson(path, { sessionId, resolved })
      requireOk(response, path)
      changed()
      return response
    },
    askTopic: async (threadId) => {
      const path = `${threadPath(threadId)}/ask`
      const response = await postPanelJson(path, { sessionId })
      const asked = requireString(response, 'sessionId', path)
      changed()
      return { sessionId: asked }
    },
    resolveSuggestion: async (suggestionId, accept) => {
      const path = `${PLAN_PANEL_PREFIX}/suggestions/${encodeURIComponent(suggestionId)}/resolve`
      const response = await postPanelJson(path, { sessionId, accept })
      const revision = requireRevision(response, path)
      changed()
      return { revision }
    },
    revise: async (baseRevision, text) => {
      const path = `${documentBase}/revise`
      const response = await postPanelJson(path, { sessionId, baseRevision, text })
      const revision = requireRevision(response, path)
      changed()
      return { revision }
    },
    confirm: async (revision) => {
      const path = `${documentBase}/confirm`
      const response = await postPanelJson(path, { sessionId, revision })
      requireOk(response, path)
      changed()
    },
    uploadAttachment: (file) => uploadAttachment(sessionId, documentId, file),
  }
}

/** Chinese copy for a document write failure; the shared panel mapping owns the codes. */
export function documentErrorText(reason: unknown): string {
  return panelErrorText(reason)
}
