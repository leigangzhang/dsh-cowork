/**
 * Document wire reads and the panel event stream (L12a).
 *
 * `GET /documents/:documentId` is the only document read route; the list view
 * first reads `GET /studio` (see `document-model.ts#documentIdsFromStudio`)
 * and then reads each document. Every response is validated as untrusted JSON
 * before it reaches a view, and the route's error codes are preserved.
 *
 * The event stream is a named SSE event (`PANEL_STREAM_NAME`) carrying one
 * `PanelStreamEvent` per frame. A document view reloads on `hello`, `resync`,
 * and any `event` whose domain type is document/annotation/suggestion.
 */
import type { DocumentId, DocumentView, PanelStreamEvent } from '../../protocol/index.ts'
import { PANEL_STREAM_NAME } from '../../protocol/index.ts'
import { PLAN_PANEL_PREFIX } from '../../panel/plan-contract.ts'
import { PanelApiError, fetchPanelJson, panelApiPath } from '../api.ts'

const DOCUMENT_EVENT_PREFIXES = ['document.', 'annotation.', 'suggestion.'] as const

/** Whether a parsed wire value is a plain JSON object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The error for a response body missing a field the route promised. */
export function invalidBody(path: string): PanelApiError {
  return new PanelApiError('internal', `文档接口返回了无法识别的内容：${path}`, path)
}

/** Minimal shape check: the view fields the panel reads must be present and typed. */
function isDocumentView(value: unknown): value is DocumentView {
  if (!isRecord(value) || !isRecord(value.item)) return false
  const { item } = value
  const fieldsValid = typeof item.documentId === 'string'
    && typeof item.title === 'string'
    && typeof item.text === 'string'
    && typeof item.revision === 'number'
  const arraysValid = Array.isArray(value.threads)
    && Array.isArray(value.suggestions)
    && Array.isArray(value.elementSuggestions)
  return fieldsValid && arraysValid
}

/** Read one document view for the session. */
export async function fetchDocumentView(
  sessionId: string,
  documentId: string,
  signal?: AbortSignal,
): Promise<DocumentView> {
  const path = `${PLAN_PANEL_PREFIX}/documents/${encodeURIComponent(documentId)}`
  const body = await fetchPanelJson(path, { sessionId }, signal)
  if (!isDocumentView(body)) throw invalidBody(path)
  return body
}

/** Read several views in parallel, keeping the caller's order. */
export function fetchDocumentViews(
  sessionId: string,
  documentIds: readonly DocumentId[],
  signal?: AbortSignal,
): Promise<readonly DocumentView[]> {
  return Promise.all(documentIds.map((documentId) => fetchDocumentView(sessionId, documentId, signal)))
}

/** Whether one parsed stream frame asks a document view to reload. */
function triggersReload(frame: PanelStreamEvent): boolean {
  if (frame.type === 'hello' || frame.type === 'resync') return true
  if (frame.type !== 'event') return false
  if (!isRecord(frame.event) || typeof frame.event.type !== 'string') return false
  const type = frame.event.type
  return DOCUMENT_EVENT_PREFIXES.some((prefix) => type.startsWith(prefix))
}

function isStreamFrame(value: unknown): value is PanelStreamEvent {
  return isRecord(value) && typeof value.type === 'string'
}

/**
 * Subscribe to the panel event stream. Returns a disposer; without an
 * `EventSource` in the runtime the subscription is a no-op. Named events are
 * read with `addEventListener`, never `onmessage`.
 */
export function subscribeDocumentEvents(sessionId: string, onChange: () => void): () => void {
  if (typeof EventSource === 'undefined') return () => {}
  const source = new EventSource(panelApiPath(`${PLAN_PANEL_PREFIX}/events`, { sessionId }))
  const listener = (event: Event): void => {
    let parsed: unknown
    try {
      parsed = JSON.parse(String((event as MessageEvent).data))
    } catch {
      return
    }
    if (!isStreamFrame(parsed)) return
    if (triggersReload(parsed)) onChange()
  }
  source.addEventListener(PANEL_STREAM_NAME, listener)
  return () => {
    source.removeEventListener(PANEL_STREAM_NAME, listener)
    source.close()
  }
}
