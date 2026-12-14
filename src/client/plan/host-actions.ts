/**
 * Plan-page host actions the lab prototype imported from `host/host-sim.ts`.
 *
 * The panel has no document viewer or topic page yet (L11b/L12a), so the two
 * navigation requests are kept as a small pending store: the inbox entry and
 * the document link stay present and clickable, and the later stages consume
 * the pending request without a second navigation mechanism.
 */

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
const navigationListeners = new Set<() => void>()

/** Subscribe a mounted panel to navigation requests; returns the unsubscribe. */
export function subscribePlanNavigation(listener: () => void): () => void {
  navigationListeners.add(listener)
  return () => { navigationListeners.delete(listener) }
}

/** Latest navigation request; a new object per call so `useSyncExternalStore` sees the change. */
export function planNavigationSnapshot(): PlanNavigationRequest {
  return navigation
}

/** Ask the panel to show one page (the lab's `openCoworkPanel`). */
export function openCoworkPanel(tab: string, focusInboxItemId: string | null = null): void {
  navigation = { tab, focusInboxItemId, nonce: navigation.nonce + 1 }
  for (const listener of navigationListeners) listener()
}

/** Ask the host to open one document (the lab's `openDocument`). */
export function openDocument(documentId: string, title: string): void {
  documentRequest = { documentId, title, nonce: documentRequest.nonce + 1 }
}
