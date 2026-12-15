/**
 * Document data hooks (L12a): one view and the document list.
 *
 * Both read through `document-data.ts`, subscribe to the panel event stream,
 * and keep the last good payload visible while a reload runs. A load that is
 * already in flight accepts one more trigger as a dirty flag and re-reads once
 * after it settles, so bursts of events collapse into one extra request. An
 * aborted request is not an error; `reload` is stable so a panel can call it
 * from a retry button.
 */
import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type { DocumentId, DocumentView } from '../../protocol/index.ts'
import { isAbortError, toPanelError } from '../api.ts'
import type { PanelErrorInfo } from '../contracts.ts'
import { fetchPlanStudio } from '../plan/plan-data.ts'
import { fetchDocumentView, fetchDocumentViews, subscribeDocumentEvents } from './document-data.ts'
import { documentIdsFromStudio } from './document-model.ts'

export interface DocumentViewHandle {
  readonly view: DocumentView | null
  readonly loaded: boolean
  readonly error: PanelErrorInfo | null
  readonly reload: () => void
}

export interface DocumentListHandle {
  readonly views: readonly DocumentView[] | null
  readonly error: PanelErrorInfo | null
  readonly reload: () => void
}

interface ViewState {
  readonly view: DocumentView | null
  readonly loaded: boolean
  readonly error: PanelErrorInfo | null
}

interface ListState {
  readonly views: readonly DocumentView[] | null
  readonly error: PanelErrorInfo | null
}

const EMPTY_VIEW: ViewState = { view: null, loaded: false, error: null }
const EMPTY_LIST: ListState = { views: null, error: null }

function noop(): void {}

function applyViewError(setState: Dispatch<SetStateAction<ViewState>>, reason: unknown): void {
  if (isAbortError(reason)) return
  setState((current) => ({ ...current, error: toPanelError(reason) }))
}

function applyListError(setState: Dispatch<SetStateAction<ListState>>, reason: unknown): void {
  if (isAbortError(reason)) return
  setState((current) => ({ ...current, error: toPanelError(reason) }))
}

interface Loader {
  readonly load: () => void
  readonly dispose: () => void
}

interface LoaderHandlers<T> {
  readonly request: (signal: AbortSignal) => Promise<T>
  readonly onData: (value: T) => void
  readonly onError: (reason: unknown) => void
}

/**
 * One coalescing loader: a trigger while a read is in flight sets `dirty`,
 * and the read re-runs once when it settles. `dispose` aborts the request and
 * makes late resolve/reject callbacks no-ops.
 */
function createLoader<T>(handlers: LoaderHandlers<T>): Loader {
  let disposed = false
  let loading = false
  let dirty = false
  let controller: AbortController | null = null

  const finish = (value: T): void => {
    loading = false
    if (disposed) return
    handlers.onData(value)
    if (!dirty) return
    dirty = false
    load()
  }
  const fail = (reason: unknown): void => {
    loading = false
    if (!disposed) handlers.onError(reason)
  }
  const load = (): void => {
    if (loading) {
      dirty = true
      return
    }
    loading = true
    controller = new AbortController()
    handlers.request(controller.signal).then(finish, fail)
  }
  const dispose = (): void => {
    disposed = true
    controller?.abort()
  }
  return { load, dispose }
}

/** The list read: studio entries → document ids (deduped) → views in entry order. */
function loadDocumentList(sessionId: string, signal: AbortSignal): Promise<readonly DocumentView[]> {
  return fetchPlanStudio(sessionId, signal).then((entries) => {
    const ids = documentIdsFromStudio(entries)
    if (ids.length === 0) return []
    return fetchDocumentViews(sessionId, ids, signal)
  })
}

/** Read one document; `documentId === null` yields the empty state and a no-op reload. */
export function useDocumentView(sessionId: string, documentId: DocumentId | null): DocumentViewHandle {
  const [state, setState] = useState<ViewState>(EMPTY_VIEW)
  const [reloadToken, setReloadToken] = useState(0)
  const reload = useCallback(() => setReloadToken((token) => token + 1), [])

  useEffect(() => {
    setState(EMPTY_VIEW)
  }, [sessionId, documentId])

  useEffect(() => {
    if (documentId === null) return undefined
    const loader = createLoader<DocumentView>({
      request: (signal) => fetchDocumentView(sessionId, documentId, signal),
      onData: (view) => setState({ view, loaded: true, error: null }),
      onError: (reason) => applyViewError(setState, reason),
    })
    loader.load()
    const unsubscribe = subscribeDocumentEvents(sessionId, loader.load)
    return () => {
      loader.dispose()
      unsubscribe()
    }
  }, [sessionId, documentId, reloadToken])

  if (documentId === null) return { view: null, loaded: false, error: null, reload: noop }
  return { view: state.view, loaded: state.loaded, error: state.error, reload }
}

/** Read the document list: studio entries → `fetchDocumentViews`; `views === null` while loading. */
export function useDocumentList(sessionId: string): DocumentListHandle {
  const [state, setState] = useState<ListState>(EMPTY_LIST)
  const [reloadToken, setReloadToken] = useState(0)
  const reload = useCallback(() => setReloadToken((token) => token + 1), [])

  useEffect(() => {
    setState(EMPTY_LIST)
  }, [sessionId])

  useEffect(() => {
    const loader = createLoader<readonly DocumentView[]>({
      request: (signal) => loadDocumentList(sessionId, signal),
      onData: (views) => setState({ views, error: null }),
      onError: (reason) => applyListError(setState, reason),
    })
    loader.load()
    const unsubscribe = subscribeDocumentEvents(sessionId, loader.load)
    return () => {
      loader.dispose()
      unsubscribe()
    }
  }, [sessionId, reloadToken])

  return { views: state.views, error: state.error, reload }
}
