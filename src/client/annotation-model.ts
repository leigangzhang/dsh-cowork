/**
 * Pure helpers for the annotation user-node renderer.
 *
 * This module owns the browser-side delivery marker, the parser that mirrors
 * the host-side message format, message-content extraction, stable ARIA ids, the
 * fold reducer, and the slot-registration seam. It imports types only, so
 * `node:test` can exercise every function without React or a host.
 *
 * Why the marker and parser are declared here instead of imported from
 * `src/platform/annotation-prompt.ts`: a client module may import only client
 * modules and the shared `src/panel/*-contract.ts` leaves, and
 * `tests/guards/architecture.test.mjs` enforces that boundary. The design keeps
 * one declaration per half for the same reason. `tests/client/annotation-model.test.mjs`
 * pins the literal marker and compares both parsers on the same inputs, so the
 * two declarations cannot drift without a red test.
 */
import type {
  ChatUserMessageData,
  SlotComponent,
  SlotRegisterOptions,
  SlotsService,
  UserContentAttachmentView,
} from './contracts.ts'

/**
 * First-line sentinel of one delivered annotation message.
 *
 * `U+E000`/`U+E001` are private-use characters a keyboard cannot produce, and
 * the ASCII core carries a format version. The value must stay identical to
 * `ANNOTATION_MARKER` in `src/platform/annotation-prompt.ts`.
 */
const ANNOTATION_MARKER_TEXT = '\uE000cowork-annotation/v1\uE001'

/** Row title shown before the summary; also the empty-summary fallback. */
const ANNOTATION_ROW_TITLE = '批注投递'

/** Copy-button labels; the row has no locale seat, so the plugin's copy is fixed. */
export const COPY_LABEL = '复制'
export const COPIED_LABEL = '已复制'

/** Whether one text starts with the delivery marker line. */
function isAnnotationDelivery(text: unknown): text is string {
  return typeof text === 'string' && text.startsWith(`${ANNOTATION_MARKER_TEXT}\n`)
}

/** The annotation text the browser renders: one-line summary plus expanded body. */
export interface ParsedAnnotationMessage {
  readonly summary: string
  readonly body: string
}

/**
 * Parse one delivered annotation message.
 *
 * The mirror of the host-side parser: the first line alone decides, the second
 * line is the summary, the third is the blank separator, and the fourth onward
 * is the expanded body. A missing or empty summary/body falls back to the row
 * title instead of throwing, so a damaged message still renders.
 *
 * @param text - the joined message text, or any untrusted value
 * @returns the parsed parts, or `null` when this is a normal user message
 */
function parseAnnotationMessage(text: unknown): ParsedAnnotationMessage | null {
  if (!isAnnotationDelivery(text)) return null
  const lines = text.split('\n')
  const summary = (lines[1] ?? '').trim() || ANNOTATION_ROW_TITLE
  const body = lines.slice(3).join('\n').trim() || ANNOTATION_ROW_TITLE
  return { summary, body }
}

/** The text one content value contributes: text blocks only, unknown blocks skipped. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return textOfBlock(content) ?? ''
  let text = ''
  for (const block of content) text += textOfBlock(block) ?? ''
  return text
}

/** One text block's text; a bare string counts as text, anything else is skipped. */
function textOfBlock(block: unknown): string | null {
  if (typeof block === 'string') return block
  if (block === null || typeof block !== 'object') return null
  const candidate = block as { type?: unknown; text?: unknown }
  return candidate.type === 'text' && typeof candidate.text === 'string' ? candidate.text : null
}

/** Extracted message content in the shape the host content factory accepts. */
export interface MessageContentParts {
  readonly text: string
  readonly attachments: readonly UserContentAttachmentView[]
  readonly extraBlocks: readonly unknown[]
}

/** One classified content block: text, an attachment input, or a pass-through. */
type ContentPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'attachment'; readonly attachment: UserContentAttachmentView }
  | { readonly kind: 'extra'; readonly block: unknown }

/** The attachment input one image/file block projects, or null. */
function attachmentPartOf(candidate: { type?: unknown; attachment?: unknown }): UserContentAttachmentView | null {
  if (candidate.type === 'image' && candidate.attachment !== undefined) {
    return { type: 'image', image: { attachment: candidate.attachment } }
  }
  if (candidate.type === 'file' && candidate.attachment !== undefined) {
    return { type: 'file', file: candidate.attachment }
  }
  return null
}

/** Classify one content block without trusting its shape. */
function contentPartOf(block: unknown): ContentPart {
  if (typeof block === 'string') return { kind: 'text', text: block }
  if (block === null || typeof block !== 'object') return { kind: 'extra', block }
  const candidate = block as { type?: unknown; text?: unknown; attachment?: unknown }
  if (candidate.type === 'text' && typeof candidate.text === 'string') {
    return { kind: 'text', text: candidate.text }
  }
  const attachment = attachmentPartOf(candidate)
  return attachment === null ? { kind: 'extra', block } : { kind: 'attachment', attachment }
}

/** The three content groups of a non-array value. */
function singleContentParts(content: unknown): MessageContentParts {
  const single = textOfBlock(content)
  if (single !== null) return { text: single, attachments: [], extraBlocks: [] }
  return {
    text: '',
    attachments: [],
    extraBlocks: content === null || content === undefined ? [] : [content],
  }
}

/** The text of one classified text part. */
function isTextPart(part: ContentPart): part is { readonly kind: 'text'; readonly text: string } {
  return part.kind === 'text'
}

/** One classified attachment input. */
function isAttachmentPart(part: ContentPart): part is { readonly kind: 'attachment'; readonly attachment: UserContentAttachmentView } {
  return part.kind === 'attachment'
}

/** One pass-through block, kept in its original shape. */
function isExtraPart(part: ContentPart): part is { readonly kind: 'extra'; readonly block: unknown } {
  return part.kind === 'extra'
}

/**
 * Split a durable message's content into text, attachments, and unknown blocks.
 *
 * The projection mirrors the host's own `contentParts`: text joins without a
 * separator, image/file blocks become attachment inputs, and every other block
 * is handed through untouched so the host's content factory can decide how to
 * render or ignore it. A null or non-array value never throws.
 *
 * @param content - host ContentBlock array, a plain string, or an untrusted value
 * @returns the three content groups, always present
 */
export function messageContentParts(content: unknown): MessageContentParts {
  if (typeof content === 'string') return { text: content, attachments: [], extraBlocks: [] }
  if (!Array.isArray(content)) return singleContentParts(content)
  const parts = content.map(contentPartOf)
  return {
    text: parts.filter(isTextPart).map((part) => part.text).join(''),
    attachments: parts.filter(isAttachmentPart).map((part) => part.attachment),
    extraBlocks: parts.filter(isExtraPart).map((part) => part.block),
  }
}

/** What one delivered message shows: a fixed title, the summary, and the body. */
export interface AnnotationDisplay {
  readonly title: string
  readonly summary: string
  readonly body: string
}

/**
 * Recognize one delivery and extract its display parts in a single step.
 *
 * @param content - the node's message content
 * @returns the display parts, or `null` when the message has no marker
 */
export function annotationDisplay(content: unknown): AnnotationDisplay | null {
  const parsed = parseAnnotationMessage(contentText(content))
  if (parsed === null) return null
  return { title: ANNOTATION_ROW_TITLE, summary: parsed.summary, body: parsed.body }
}

/** Stable ids one annotation row derives from its message identity. */
export interface AnnotationNodeIds {
  readonly triggerId: string
  readonly bodyId: string
}

/** One id-safe key segment for a message identity. */
function idPart(node: Pick<ChatUserMessageData, 'messageId' | 'seq'> | undefined): string {
  const raw = typeof node?.messageId === 'string' && node.messageId.trim() !== ''
    ? node.messageId
    : typeof node?.seq === 'number' && Number.isFinite(node.seq) ? `seq-${String(node.seq)}` : 'message'
  return raw.replace(/[^A-Za-z0-9_-]/g, '-')
}

/**
 * Derive the trigger and body ids of one row.
 *
 * The durable message id is unique within its session, so two messages never
 * share a disclosure pair; a projection without an id falls back to its
 * sequence and then to a fixed word.
 *
 * @param node - the message identity source
 * @returns the two ids, stable for the same message
 */
export function annotationNodeIds(node: Pick<ChatUserMessageData, 'messageId' | 'seq'> | undefined): AnnotationNodeIds {
  const key = idPart(node)
  return { triggerId: `cw-annotation-trigger-${key}`, bodyId: `cw-annotation-body-${key}` }
}

/** User intent on one annotation disclosure. */
export type AnnotationFoldAction = 'toggle' | 'escape'

/**
 * Fold state of one delivered annotation row.
 *
 * A row starts collapsed (`false`), `toggle` flips it, and `escape` always
 * returns to collapsed so the caller can restore focus to the trigger.
 *
 * @param open - current state
 * @param action - user intent
 * @returns the next state
 */
export function annotationFoldReducer(open: boolean, action: AnnotationFoldAction): boolean {
  if (action === 'escape') return false
  return !open
}

/**
 * Format one durable message timestamp as a local `HH:mm`.
 *
 * @param time - epoch ms from the source session event
 * @returns the clock text, or `null` when the timestamp is missing or invalid
 */
export function formatMessageClock(time: unknown): string | null {
  if (typeof time !== 'number' || !Number.isFinite(time)) return null
  const date = new Date(time)
  if (Number.isNaN(date.getTime())) return null
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/**
 * Keyed Chat Node registration this renderer owns.
 *
 * The `user` key replaces the host's own user-row renderer. The host occupies
 * that cell at the default priority 0, so the replacement registers at -1:
 * rank is ascending and the lowest renders, which keeps the replacement
 * independent of load order. The declared `conversation.chat.user.before`
 * child keeps the message-source decoration seat available.
 */
const ANNOTATION_NODE_OPTIONS: SlotRegisterOptions = Object.freeze({
  name: 'conversation.chat.node',
  key: 'user',
  priority: -1,
  children: Object.freeze({
    'conversation.chat.user.before': Object.freeze({ kind: 'chain' as const, scope: 'session' as const }),
  }),
})

/** Keep the native row when it owns the message-source chain. */
function registerAnnotationEntry(
  slots: SlotsService,
  component: SlotComponent,
  deps: AnnotationNodeBindingDeps,
): () => void {
  if (typeof slots.spec !== 'function') return slots.register(ANNOTATION_NODE_OPTIONS, component)
  let cancelled = false
  let dispose = noop
  // Both renderers can inject into the Chat slot during the same turn.
  queueMicrotask(() => {
    if (cancelled || slots.spec?.('conversation.chat.user.before') !== undefined) return
    try {
      dispose = slots.register(ANNOTATION_NODE_OPTIONS, component)
    } catch (error) {
      warnAnnotationRegistration(deps, error)
    }
  })
  return () => {
    cancelled = true
    dispose()
  }
}

const ANNOTATION_TEXT_NODE_ID = 'cowork-annotation'

/** Treat a complete annotation delivery as one node in DSH's sent-user-text factory. */
export const annotationTextRule = {
  id: ANNOTATION_TEXT_NODE_ID,
  order: -1,
  match(text: string, from: number) {
    if (from !== 0) return undefined
    const display = annotationDisplay(text)
    if (display === null) return undefined
    return { id: ANNOTATION_TEXT_NODE_ID, start: 0, end: text.length, data: display }
  },
}

/**
 * Failure reporting hook for the registration seam. The host logger is
 * injected rather than imported, because `src/` must not log directly.
 */
export interface AnnotationNodeBindingDeps {
  readonly warn?: (message: string) => void
}

function warnAnnotationRegistration(deps: AnnotationNodeBindingDeps, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  deps.warn?.(`[dsh-cowork] annotation node renderer registration failed; keeping the host user renderer: ${detail}`)
}

function noop(): void {
  // Intentional no-op: a host without the slot capability keeps its own renderer.
}

/**
 * Register one component under `conversation.chat.node` key `user`.
 *
 * The registration is installed through `slots.inject`, so it waits for the
 * Chat slot declaration and is owned by the caller's fiber in turn. A host
 * without the slot service (or without `inject`/`register`) degrades to a no-op
 * disposer; a registry that rejects the declaration also degrades instead of
 * failing the whole panel apply, because replacing one row is cosmetic.
 *
 * @param slots - the host slot service, or a runtime value that is not one
 * @param component - the `user` renderer
 * @param deps - failure reporting
 * @returns an idempotent disposer for the injection and its registration
 */
export function bindAnnotationNode(
  slots: SlotsService | undefined,
  component: SlotComponent,
  deps: AnnotationNodeBindingDeps = {},
): () => void {
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return noop
  try {
    const dispose = slots.inject(ANNOTATION_NODE_OPTIONS.name, () => registerAnnotationEntry(slots, component, deps))
    return typeof dispose === 'function' ? dispose : noop
  } catch (error) {
    warnAnnotationRegistration(deps, error)
    return noop
  }
}
