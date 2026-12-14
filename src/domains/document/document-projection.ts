/**
 * 工作项投影（P4/P6）：从事件日志折叠 DocumentProjection。规则见 document.ts 文件头第一条。
 * 纯函数，不修改 base；事件 seq 必须严格递增，对不上抛 ProjectionError。
 */
import type {
  AnnotationThread,
  DomainEvent,
  ElementSuggestion,
  Suggestion,
  Document,
  DocumentId,
} from '../../protocol/index.js'
import { canvasElementLabel, checkElementChanges, parseCanvasScene } from './canvas-scene.js'
import { ProjectionError } from '../plan/errors.js'
import { relocateAnchor } from './text-anchor.js'

export interface DocumentProjection {
  readonly seq: number
  readonly items: ReadonlyMap<DocumentId, Document>
  readonly threads: ReadonlyMap<string, AnnotationThread>
  readonly suggestions: ReadonlyMap<string, Suggestion>
  /** P6：画布的按元素建议。 */
  readonly elementSuggestions: ReadonlyMap<string, ElementSuggestion>
  /** P6 补充：documentId → 最近一次确认的 revision。 */
  readonly confirmations: ReadonlyMap<DocumentId, number>
}

export const EMPTY_DOCUMENTS: DocumentProjection = Object.freeze({
  seq: 0,
  items: new Map(),
  threads: new Map(),
  suggestions: new Map(),
  elementSuggestions: new Map(),
  confirmations: new Map(),
})

function projectedItem(
  items: ReadonlyMap<DocumentId, Document>,
  seq: number,
  documentId: DocumentId,
): Document {
  const item = items.get(documentId)
  if (item === undefined) throw new ProjectionError(seq, `工作项不存在：${documentId}`)
  return item
}

function projectedThread(
  threads: ReadonlyMap<string, AnnotationThread>,
  seq: number,
  threadId: string,
): AnnotationThread {
  const thread = threads.get(threadId)
  if (thread === undefined) throw new ProjectionError(seq, `批注不存在：${threadId}`)
  return thread
}

type DocumentProjectionState = {
  readonly items: Map<DocumentId, Document>
  readonly threads: Map<string, AnnotationThread>
  readonly suggestions: Map<string, Suggestion>
  readonly elementSuggestions: Map<string, ElementSuggestion>
  readonly confirmations: Map<DocumentId, number>
}

type EventOf<T extends DomainEvent['type']> = Extract<DomainEvent, { type: T }>

export function projectDocuments(base: DocumentProjection, events: readonly DomainEvent[]): DocumentProjection {
  if (events.length === 0) return base

  const state: DocumentProjectionState = {
    items: new Map(base.items),
    threads: new Map(base.threads),
    suggestions: new Map(base.suggestions),
    // P6：suggestion.elements_proposed 的折叠与画布重定位待实现（见文件头第四条）。
    elementSuggestions: new Map(base.elementSuggestions),
    // P6 补充：document.confirmed 的折叠待实现（见文件头第五条）。
    confirmations: new Map(base.confirmations),
  }
  let seq = base.seq

  for (const event of events) {
    if (event.seq <= seq) {
      throw new ProjectionError(event.seq, `事件序号必须严格递增（当前 ${seq}）`)
    }
    seq = event.seq
    foldDocumentEvent(state, event)
  }

  return {
    seq,
    items: state.items,
    threads: state.threads,
    suggestions: state.suggestions,
    elementSuggestions: state.elementSuggestions,
    confirmations: state.confirmations,
  }
}

function foldDocumentEvent(state: DocumentProjectionState, event: DomainEvent): void {
  switch (event.type) {
    case 'document.created':
      foldDocumentCreated(state, event)
      break
    case 'document.revised':
      foldDocumentRevised(state, event)
      break
    case 'annotation.added':
      foldAnnotationAdded(state, event)
      break
    case 'annotation.replied':
      foldAnnotationReplied(state, event)
      break
    case 'annotation.resolved':
      foldAnnotationResolved(state, event)
      break
    case 'annotation.asked':
      foldAnnotationAsked(state, event)
      break
    case 'suggestion.proposed':
      foldSuggestionProposed(state, event)
      break
    case 'suggestion.elements_proposed':
      foldElementSuggestionProposed(state, event)
      break
    case 'suggestion.resolved':
      foldSuggestionResolved(state, event)
      break
    case 'document.confirmed':
      foldDocumentConfirmed(state, event)
      break
    // 工作项模块之外的事件只推进 seq。
    default:
      break
  }
}

function foldDocumentCreated(state: DocumentProjectionState, event: EventOf<'document.created'>): void {
  const item = event.payload.item
  if (state.items.has(item.documentId)) {
    throw new ProjectionError(event.seq, `工作项已存在：${item.documentId}`)
  }
  state.items.set(item.documentId, item)
}

function foldDocumentRevised(state: DocumentProjectionState, event: EventOf<'document.revised'>): void {
  const current = projectedItem(state.items, event.seq, event.payload.documentId)
  if (event.payload.revision !== current.revision + 1) {
    throw new ProjectionError(
      event.seq,
      `工作项版本必须是 ${current.revision + 1}，不是 ${event.payload.revision}`,
    )
  }
  const revised: Document = {
    ...current,
    revision: event.payload.revision,
    text: event.payload.text,
    ...(event.payload.path === undefined ? {} : { path: event.payload.path }),
    updatedAt: event.at,
  }
  state.items.set(revised.documentId, revised)

  if (revised.kind === 'canvas') {
    relocateCanvasAnnotations(state, event, revised)
  } else {
    relocateTextAnnotations(state, event, revised)
  }
}

function relocateCanvasAnnotations(
  state: DocumentProjectionState,
  event: EventOf<'document.revised'>,
  revised: Document,
): void {
  const scene = parseCanvasScene(revised.text)
  for (const thread of state.threads.values()) {
    if (thread.documentId !== revised.documentId || thread.element === null) continue
    const elementId = thread.element.elementId
    const sceneElement = scene?.elements.find((candidate) => candidate.id === elementId)
    if (scene === null || sceneElement === undefined) {
      state.threads.set(thread.threadId, { ...thread, anchorStatus: 'stale' })
      continue
    }
    state.threads.set(thread.threadId, {
      ...thread,
      anchorStatus: 'exact',
      element: { elementId, label: canvasElementLabel(sceneElement), revision: revised.revision },
    })
  }
  for (const suggestion of state.elementSuggestions.values()) {
    if (suggestion.documentId !== revised.documentId || suggestion.status !== 'open') continue
    if (scene === null || !checkElementChanges(scene, suggestion.changes).ok) {
      state.elementSuggestions.set(suggestion.suggestionId, {
        ...suggestion,
        status: 'stale',
        resolvedAt: event.at,
      })
    }
  }
}

function relocateTextAnnotations(
  state: DocumentProjectionState,
  event: EventOf<'document.revised'>,
  revised: Document,
): void {
  for (const thread of state.threads.values()) {
    if (thread.documentId !== revised.documentId || thread.anchor === null) continue
    const relocated = relocateAnchor(revised.text, revised.revision, thread.anchor)
    state.threads.set(thread.threadId, {
      ...thread,
      anchor: relocated.anchor,
      anchorStatus: relocated.status,
      // 图表元素批注跟着文字锚点走：原文还在才更新元素锚点的版本。
      element: relocated.status !== 'stale' && thread.element !== null
        ? { ...thread.element, revision: revised.revision }
        : thread.element,
    })
  }
  for (const suggestion of state.suggestions.values()) {
    if (suggestion.documentId !== revised.documentId || suggestion.status !== 'open') continue
    const relocated = relocateAnchor(revised.text, revised.revision, suggestion.anchor)
    state.suggestions.set(
      suggestion.suggestionId,
      relocated.status === 'stale'
        ? { ...suggestion, status: 'stale', resolvedAt: event.at }
        : { ...suggestion, anchor: relocated.anchor },
    )
  }
}

function foldAnnotationAdded(state: DocumentProjectionState, event: EventOf<'annotation.added'>): void {
  const thread = event.payload.thread
  projectedItem(state.items, event.seq, thread.documentId)
  if (state.threads.has(thread.threadId)) {
    throw new ProjectionError(event.seq, `批注已存在：${thread.threadId}`)
  }
  state.threads.set(thread.threadId, thread)
}

function foldAnnotationReplied(state: DocumentProjectionState, event: EventOf<'annotation.replied'>): void {
  const thread = projectedThread(state.threads, event.seq, event.payload.threadId)
  state.threads.set(thread.threadId, {
    ...thread,
    comments: [...thread.comments, event.payload.comment],
  })
}

function foldAnnotationResolved(state: DocumentProjectionState, event: EventOf<'annotation.resolved'>): void {
  const thread = projectedThread(state.threads, event.seq, event.payload.threadId)
  state.threads.set(thread.threadId, { ...thread, resolved: event.payload.resolved })
}

function foldAnnotationAsked(state: DocumentProjectionState, event: EventOf<'annotation.asked'>): void {
  const thread = projectedThread(state.threads, event.seq, event.payload.threadId)
  state.threads.set(thread.threadId, {
    ...thread,
    askedAt: event.at,
    askedSessionId: event.payload.sessionId,
  })
}

function foldSuggestionProposed(state: DocumentProjectionState, event: EventOf<'suggestion.proposed'>): void {
  const suggestion = event.payload.suggestion
  projectedItem(state.items, event.seq, suggestion.documentId)
  if (state.suggestions.has(suggestion.suggestionId)) {
    throw new ProjectionError(event.seq, `建议已存在：${suggestion.suggestionId}`)
  }
  state.suggestions.set(suggestion.suggestionId, suggestion)
}

function foldElementSuggestionProposed(
  state: DocumentProjectionState,
  event: EventOf<'suggestion.elements_proposed'>,
): void {
  const suggestion = event.payload.suggestion
  projectedItem(state.items, event.seq, suggestion.documentId)
  if (state.suggestions.has(suggestion.suggestionId) || state.elementSuggestions.has(suggestion.suggestionId)) {
    throw new ProjectionError(event.seq, `建议已存在：${suggestion.suggestionId}`)
  }
  state.elementSuggestions.set(suggestion.suggestionId, suggestion)
}

function foldSuggestionResolved(state: DocumentProjectionState, event: EventOf<'suggestion.resolved'>): void {
  const suggestionId = event.payload.suggestionId
  const suggestion = state.suggestions.get(suggestionId)
  if (suggestion !== undefined) {
    if (suggestion.status !== 'open') {
      throw new ProjectionError(event.seq, `建议状态是 ${suggestion.status}，不是 open`)
    }
    state.suggestions.set(suggestionId, {
      ...suggestion,
      status: event.payload.status,
      resolvedAt: event.at,
    })
    return
  }
  const elementSuggestion = state.elementSuggestions.get(suggestionId)
  if (elementSuggestion === undefined) {
    throw new ProjectionError(event.seq, `建议不存在：${suggestionId}`)
  }
  if (elementSuggestion.status !== 'open') {
    throw new ProjectionError(event.seq, `建议状态是 ${elementSuggestion.status}，不是 open`)
  }
  state.elementSuggestions.set(suggestionId, {
    ...elementSuggestion,
    status: event.payload.status,
    resolvedAt: event.at,
  })
}

function foldDocumentConfirmed(state: DocumentProjectionState, event: EventOf<'document.confirmed'>): void {
  const item = projectedItem(state.items, event.seq, event.payload.documentId)
  if (event.payload.revision !== item.revision) {
    throw new ProjectionError(
      event.seq,
      `确认版本必须是 ${item.revision}，不是 ${event.payload.revision}`,
    )
  }
  state.confirmations.set(item.documentId, event.payload.revision)
}
