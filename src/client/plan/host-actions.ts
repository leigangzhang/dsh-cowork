/**
 * Plan-page host actions the lab prototype imported from `host/host-sim.ts`.
 *
 * The panel has no document viewer or topic page yet (L11b/L12a), so the two
 * navigation requests are kept as an external store: the inbox entry and the
 * document link stay present and clickable, and the later stages consume the
 * pending request without a second navigation mechanism.
 */
import { useSyncExternalStore } from 'react'

/** One navigation request from the plan page; `nonce` bumps on every call. */
export interface PlanNavigationRequest {
  readonly tab: string
  readonly focusInboxItemId: string | null
  readonly nonce: number
}

/** A document the plan page asked to open; consumed once a viewer exists. */
export interface PlanDocumentRequest {
  readonly documentId: string
  readonly title: string
  readonly nonce: number
}

const INITIAL_NAVIGATION: PlanNavigationRequest = { tab: 'plan', focusInboxItemId: null, nonce: 0 }
const INITIAL_DOCUMENT: PlanDocumentRequest = { documentId: '', title: '', nonce: 0 }

let navigation = INITIAL_NAVIGATION
let documentRequest = INITIAL_DOCUMENT
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

/** Ask the panel to show one page (the lab's `openCoworkPanel`). */
export function openCoworkPanel(tab: string, focusInboxItemId: string | null = null): void {
  navigation = { tab, focusInboxItemId, nonce: navigation.nonce + 1 }
  emit()
}

/** Ask the host to open one document (the lab's `openDocument`). */
export function openDocument(documentId: string, title: string): void {
  documentRequest = { documentId, title, nonce: documentRequest.nonce + 1 }
  emit()
}

/** Subscribe to plan navigation and document requests. */
export function subscribePlanHostActions(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Current plan navigation request. */
export function getPlanNavigation(): PlanNavigationRequest {
  return navigation
}

/** Current document request. */
export function getPlanDocumentRequest(): PlanDocumentRequest {
  return documentRequest
}

/** React hook for the navigation request. */
export function usePlanNavigation(): PlanNavigationRequest {
  return useSyncExternalStore(subscribePlanHostActions, getPlanNavigation, getPlanNavigation)
}
