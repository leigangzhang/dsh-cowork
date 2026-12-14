/**
 * Document, annotation, suggestion, studio and attachment routes (L10).
 *
 * Every route resolves the caller through the host-authenticated project
 * membership check, verifies the document exists in this project's event log
 * before touching anything, and runs the L5 domain command (or reads the pure
 * projection) — no rule is reimplemented here. Attachment bytes go through the
 * L6 `PlanAttachmentStore`: uploads are bounded at 2 MB and staged under a
 * per-upload id, comment creation copies them to their `<commentId>-<n>` ids
 * and the read route serves only ids referenced by this document (or an
 * unreferenced pending upload). All document-produced paths are derived from
 * safe segments and the store root, never from the browser.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  COMMENT_ATTACHMENT_MAX_BYTES,
  COMMENT_ATTACHMENT_MAX_COUNT,
  EXPORT_FORMATS,
  STUDIO_ASSET_ROLES,
  STUDIO_ASSET_SOURCES,
  type CommentAttachmentInput,
  type DocumentId,
  type ElementAnchor,
  type ExportFormat,
  type StudioAssetRole,
  type StudioAssetSource,
  type TextAnchor,
} from '../protocol/index.js'
import {
  EMPTY_DOCUMENTS,
  EMPTY_STUDIO_ASSETS,
  assetLibrary,
  documentView,
  projectDecisions,
  projectDocuments,
  projectReviews,
  projectStudioAssets,
  studioEntries,
  type DocumentCommands,
} from '../domains/document/index.js'
import { isUtf8, sniffImageMediaType } from '../domains/artifact/attachments.js'
import { isSafePathSegment } from '../store/plan-paths.js'
import { PLAN_PANEL_PREFIX } from './plan-contract.js'
import {
  PlanApiError,
  isRecord,
  matchRoutePattern,
  readPlanJsonBody,
  requireBodySession,
  requireBodyString,
  requireQuery,
  sendJson,
} from './plan-route-kit.js'
import type { PlanPanelApiContext, PlanRouteSpec } from './plan-api-context.js'
import type { RouteParams } from './plan-route-kit.js'

/** JSON body bound for the base64 upload route (2 MB payload plus encoding and fields). */
const MAX_ATTACHMENT_UPLOAD_BODY_BYTES = 3 * 1024 * 1024

/** Attachment ids staged before a comment exists start with this prefix. */
const PENDING_PREFIX = 'upload-'

/** Read the document projection of this project from the event log. */
async function readDocuments(context: PlanPanelApiContext) {
  return projectDocuments(EMPTY_DOCUMENTS, await context.runtime.ports.events.read())
}

/** Refuse an operation whose document is not in this project's event log. */
async function assertDocumentExists(context: PlanPanelApiContext, documentId: DocumentId): Promise<void> {
  const documents = await readDocuments(context)
  if (!documents.items.has(documentId)) {
    throw new PlanApiError('unknown_item', `文档不存在：${documentId}`)
  }
}

/** Require a file-name-safe path segment for attachment storage. */
function requireSafeSegment(value: string, label: string): string {
  if (!isSafePathSegment(value)) {
    throw new PlanApiError('attachment/invalid', `${label} 不是合法的路径段`)
  }
  return value
}

/** The site URL the panel uses to preview or download one stored attachment. */
function attachmentUrl(documentId: DocumentId, attachmentId: string, sessionId: string): string {
  return `${PLAN_PANEL_PREFIX}/documents/${encodeURIComponent(documentId)}/attachments/${encodeURIComponent(attachmentId)}?sessionId=${encodeURIComponent(sessionId)}`
}

/**
 * Recognize a URL produced by this route's attachment read endpoint. A URL
 * for another document is refused; unrelated URLs (data:, http(s):, other
 * site paths) pass through to the domain's own URL rule.
 */
function ownAttachmentId(url: string, documentId: DocumentId): string | null {
  if (!url.startsWith(`${PLAN_PANEL_PREFIX}/documents/`)) return null
  // The prefix check guarantees a relative URL; new URL only strips the query
  // and normalizes `..` segments so a deeper path cannot match the route.
  const pathname = new URL(url, 'http://localhost').pathname
  if (!pathname.startsWith(`${PLAN_PANEL_PREFIX}/`)) return null
  const params = matchRoutePattern('/documents/:documentId/attachments/:attachmentId', pathname.slice(PLAN_PANEL_PREFIX.length))
  if (params === null) return null
  if (params.documentId !== documentId) {
    throw new PlanApiError('bad_attachment', '附件地址不属于本文档')
  }
  return params.attachmentId ?? null
}

/** Validate the client-supplied attachment references without re-running the domain URL rule. */
function parseAttachmentInputs(raw: unknown): CommentAttachmentInput[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new PlanApiError('bad_attachment', 'attachments 必须是数组')
  if (raw.length > COMMENT_ATTACHMENT_MAX_COUNT) {
    throw new PlanApiError('bad_attachment', `每条评论最多 ${COMMENT_ATTACHMENT_MAX_COUNT} 个附件`)
  }
  const inputs: CommentAttachmentInput[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) throw new PlanApiError('bad_attachment', '附件字段不完整')
    const { name, mediaType, size, url } = entry
    if (
      typeof name !== 'string' || name.trim() === ''
      || typeof mediaType !== 'string' || mediaType.trim() === ''
      || typeof size !== 'number' || !Number.isFinite(size) || size < 0
      || typeof url !== 'string' || url.trim() === ''
    ) {
      throw new PlanApiError('bad_attachment', '附件字段不完整')
    }
    inputs.push({ name, mediaType, size, url })
  }
  return inputs
}

/** Decode one base64 upload payload; invalid base64 is an invalid body. */
function decodeBase64(value: unknown): Buffer {
  if (typeof value !== 'string' || value === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new PlanApiError('request/invalid-body', 'dataBase64 必须是合法的 base64 字符串')
  }
  return Buffer.from(value, 'base64')
}

/** Save copies of staged uploads under their final comment ids before the domain appends the comment. */
interface PreparedAttachments {
  readonly inputs: CommentAttachmentInput[]
  readonly savedIds: string[]
  readonly pendingIds: string[]
}

async function prepareAttachments(
  context: PlanPanelApiContext,
  documentId: DocumentId,
  sessionId: string,
  commentId: string,
  inputs: readonly CommentAttachmentInput[],
): Promise<PreparedAttachments> {
  const rewritten: CommentAttachmentInput[] = []
  const savedIds: string[] = []
  const pendingIds: string[] = []
  try {
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index]!
      const pendingId = ownAttachmentId(input.url, documentId)
      if (pendingId === null) {
        rewritten.push(input)
        continue
      }
      requireSafeSegment(documentId, 'documentId')
      requireSafeSegment(pendingId, 'attachmentId')
      const bytes = await context.attachments.read(documentId, pendingId)
      if (bytes === null) {
        throw new PlanApiError('bad_attachment', `附件尚未上传或已过期：${pendingId}`)
      }
      if (bytes.byteLength > COMMENT_ATTACHMENT_MAX_BYTES) {
        throw new PlanApiError('attachment/too-large', `附件超过 ${COMMENT_ATTACHMENT_MAX_BYTES} 字节`)
      }
      const attachmentId = `${commentId}-${index + 1}`
      await context.attachments.save({ documentId, commentId, attachmentId, bytes })
      savedIds.push(attachmentId)
      pendingIds.push(pendingId)
      rewritten.push({
        name: input.name,
        mediaType: input.mediaType,
        size: bytes.byteLength,
        url: attachmentUrl(documentId, attachmentId, sessionId),
      })
    }
  } catch (error) {
    for (const savedId of savedIds) {
      try {
        await context.attachments.remove(documentId, savedId)
      } catch {
        // Best-effort rollback of a file the domain never referenced.
      }
    }
    throw error
  }
  return { inputs: rewritten, savedIds, pendingIds }
}

/** Remove staged uploads after the comment that copied them committed. */
async function dropPendingAttachments(
  context: PlanPanelApiContext,
  documentId: DocumentId,
  pendingIds: readonly string[],
): Promise<void> {
  for (const pendingId of pendingIds) {
    try {
      await context.attachments.remove(documentId, pendingId)
    } catch (error) {
      context.log(`plan panel: could not remove staged attachment ${pendingId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** Allocate the comment id up front so attachment bytes can be stored under its ids. */
function predictedCommentId(context: PlanPanelApiContext): { readonly commentId: string; readonly next: () => string } {
  const commentId = `comment-${context.newId()}`
  let used = false
  return {
    commentId,
    next: () => {
      const id = used ? `comment-${context.newId()}` : commentId
      used = true
      return id
    },
  }
}

/** Run one comment-producing command with staged attachment cleanup on both paths. */
async function runCommentCommand(
  context: PlanPanelApiContext,
  documentId: DocumentId,
  prepared: PreparedComment,
  run: (commands: DocumentCommands) => Promise<unknown>,
): Promise<unknown> {
  try {
    const result = await run(context.createDocuments(prepared.commentIds.next))
    await dropPendingAttachments(context, documentId, prepared.pendingIds)
    return result
  } catch (error) {
    for (const savedId of prepared.savedIds) {
      try {
        await context.attachments.remove(documentId, savedId)
      } catch {
        // Best-effort rollback; the event log never referenced these files.
      }
    }
    throw error
  }
}

/** Prepared attachments plus the id generator for the command call. */
interface PreparedComment extends PreparedAttachments {
  readonly commentIds: { readonly next: () => string }
}

/** Prepare staged attachments for one comment id. */
async function prepareCommentAttachments(
  context: PlanPanelApiContext,
  documentId: DocumentId,
  sessionId: string,
  inputs: readonly CommentAttachmentInput[],
): Promise<PreparedComment> {
  const ids = predictedCommentId(context)
  const prepared = await prepareAttachments(context, documentId, sessionId, ids.commentId, inputs)
  return { ...prepared, commentIds: { next: ids.next } }
}

/** Validate a text anchor field of a comment request. */
function parseAnchor(value: unknown): TextAnchor {
  if (!isRecord(value)) throw new PlanApiError('request/invalid-body', '缺少字段 anchor')
  const { quote, prefix, suffix, startLine, endLine, revision } = value
  if (
    typeof quote !== 'string'
    || typeof prefix !== 'string'
    || typeof suffix !== 'string'
    || typeof startLine !== 'number' || !Number.isSafeInteger(startLine)
    || typeof endLine !== 'number' || !Number.isSafeInteger(endLine)
    || typeof revision !== 'number' || !Number.isSafeInteger(revision)
  ) {
    throw new PlanApiError('request/invalid-body', 'anchor 字段不完整')
  }
  return { quote, prefix, suffix, startLine, endLine, revision }
}

/** Validate an element anchor field of an element-annotation request. */
function parseElementAnchor(value: unknown): ElementAnchor {
  if (!isRecord(value)) throw new PlanApiError('request/invalid-body', '缺少字段 element')
  const { elementId, label, revision } = value
  if (
    typeof elementId !== 'string' || elementId.trim() === ''
    || typeof label !== 'string'
    || typeof revision !== 'number' || !Number.isSafeInteger(revision)
  ) {
    throw new PlanApiError('request/invalid-body', 'element 字段不完整')
  }
  return { elementId, label, revision }
}

/** Require one integer body field. */
function requireBodyInteger(body: Record<string, unknown>, name: string): number {
  const value = body[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new PlanApiError('request/invalid-body', `字段 ${name} 必须是整数`)
  }
  return value
}

/** Require one boolean body field. */
function requireBodyBoolean(body: Record<string, unknown>, name: string): boolean {
  const value = body[name]
  if (typeof value !== 'boolean') {
    throw new PlanApiError('request/invalid-body', `字段 ${name} 必须是布尔值`)
  }
  return value
}

// ---------------------------------------------------------------------------
// Documents and annotations
// ---------------------------------------------------------------------------

async function handleDocument(
  _request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const sessionId = requireQuery(url, 'sessionId', 'request/session-required')
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  const view = documentView(await readDocuments(context), documentId)
  if (view === null) throw new PlanApiError('unknown_item', `文档不存在：${documentId}`)
  sendJson(response, 200, view)
}

async function handleAddAnnotation(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  const anchor = parseAnchor(payload.anchor)
  if (typeof payload.body !== 'string') throw new PlanApiError('request/invalid-body', '缺少字段 body')
  const inputs = parseAttachmentInputs(payload.attachments)
  const prepared = await prepareCommentAttachments(context, documentId, sessionId, inputs)
  const result = await runCommentCommand(context, documentId, prepared, (documents) =>
    documents.addAnnotation({ documentId, anchor, body: payload.body as string, author: 'user', attachments: prepared.inputs }))
  sendJson(response, 200, result)
}

async function handleAddElementAnnotation(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  const element = parseElementAnchor(payload.element)
  if (typeof payload.body !== 'string') throw new PlanApiError('request/invalid-body', '缺少字段 body')
  const inputs = parseAttachmentInputs(payload.attachments)
  const prepared = await prepareCommentAttachments(context, documentId, sessionId, inputs)
  const result = await runCommentCommand(context, documentId, prepared, (documents) =>
    documents.addElementAnnotation({ documentId, element, body: payload.body as string, author: 'user', attachments: prepared.inputs }))
  sendJson(response, 200, result)
}

async function handleReply(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const threadId = params.threadId ?? ''
  const documents = await readDocuments(context)
  const thread = documents.threads.get(threadId)
  if (thread === undefined) throw new PlanApiError('unknown_thread', `批注不存在：${threadId}`)
  const documentId = thread.documentId
  await assertDocumentExists(context, documentId)
  if (typeof payload.body !== 'string') throw new PlanApiError('request/invalid-body', '缺少字段 body')
  const inputs = parseAttachmentInputs(payload.attachments)
  const prepared = await prepareCommentAttachments(context, documentId, sessionId, inputs)
  const result = await runCommentCommand(context, documentId, prepared, (commands) =>
    commands.reply({ threadId, body: payload.body as string, author: 'user', attachments: prepared.inputs }))
  sendJson(response, 200, result)
}

async function handleResolveThread(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const threadId = params.threadId ?? ''
  const resolved = requireBodyBoolean(payload, 'resolved')
  await context.createDocuments().resolveThread({ threadId, resolved })
  sendJson(response, 200, { ok: true })
}

async function handleAskTopic(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const threadId = params.threadId ?? ''
  const result = await context.createDocuments().askTopic({ threadId })
  sendJson(response, 200, result)
}

async function handleResolveSuggestion(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const suggestionId = params.suggestionId ?? ''
  const accept = requireBodyBoolean(payload, 'accept')
  const result = await context.createDocuments().resolveSuggestion({ suggestionId, accept })
  sendJson(response, 200, result)
}

async function handleRevise(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  const baseRevision = requireBodyInteger(payload, 'baseRevision')
  if (typeof payload.text !== 'string') throw new PlanApiError('request/invalid-body', '缺少字段 text')
  const result = await context.createDocuments().revise({
    documentId, baseRevision, text: payload.text, source: 'user',
  })
  sendJson(response, 200, result)
}

async function handleConfirm(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  const revision = requireBodyInteger(payload, 'revision')
  await context.createDocuments().confirm({ documentId, revision })
  sendJson(response, 200, { ok: true })
}

async function handleConvertToCanvas(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  const baseRevision = requireBodyInteger(payload, 'baseRevision')
  if (typeof payload.text !== 'string') throw new PlanApiError('request/invalid-body', '缺少字段 text')
  const result = await context.createDocuments().convertToCanvas({ documentId, baseRevision, text: payload.text })
  sendJson(response, 200, result)
}

async function handleReviseCanvas(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  const baseRevision = requireBodyInteger(payload, 'baseRevision')
  if (typeof payload.text !== 'string') throw new PlanApiError('request/invalid-body', '缺少字段 text')
  const result = await context.createDocuments().reviseCanvas({ documentId, baseRevision, text: payload.text })
  sendJson(response, 200, result)
}

// ---------------------------------------------------------------------------
// Studio, export and library
// ---------------------------------------------------------------------------

async function handleStudio(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: RouteParams,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const sessionId = requireQuery(url, 'sessionId', 'request/session-required')
  await context.auth.assertMember(sessionId)
  const [events, plans] = await Promise.all([
    context.runtime.ports.events.read(),
    context.runtime.store.snapshot(),
  ])
  const documents = projectDocuments(EMPTY_DOCUMENTS, events)
  const assets = projectStudioAssets(EMPTY_STUDIO_ASSETS, events)
  const entries = studioEntries({
    plans,
    documents,
    assets,
    decisions: projectDecisions(events),
    reviews: projectReviews(events),
  })
  sendJson(response, 200, { entries })
}

async function handleLibrary(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: RouteParams,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const sessionId = requireQuery(url, 'sessionId', 'request/session-required')
  await context.auth.assertMember(sessionId)
  const assets = projectStudioAssets(EMPTY_STUDIO_ASSETS, await context.runtime.ports.events.read())
  sendJson(response, 200, { items: assetLibrary(assets.assets.values()) })
}

/** Require one asset role. */
function requireAssetRole(value: unknown): StudioAssetRole {
  if (typeof value !== 'string' || !(STUDIO_ASSET_ROLES as readonly string[]).includes(value)) {
    throw new PlanApiError('request/invalid-body', 'role 不合法')
  }
  return value as StudioAssetRole
}

/** Require one asset source. */
function requireAssetSource(value: unknown): StudioAssetSource {
  if (typeof value !== 'string' || !(STUDIO_ASSET_SOURCES as readonly string[]).includes(value)) {
    throw new PlanApiError('request/invalid-body', 'source 不合法')
  }
  return value as StudioAssetSource
}

/** Require a nullable string field. */
function nullableString(value: unknown, name: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlanApiError('request/invalid-body', `字段 ${name} 必须是字符串或 null`)
  }
  return value
}

async function handleAddAsset(
  request: IncomingMessage,
  response: ServerResponse,
  _params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  if (!isRecord(payload.asset)) throw new PlanApiError('request/invalid-body', '缺少字段 asset')
  const asset = payload.asset
  const role = requireAssetRole(asset.role)
  const source = requireAssetSource(asset.source)
  if (typeof asset.title !== 'string' || typeof asset.location !== 'string') {
    throw new PlanApiError('request/invalid-body', 'asset 缺少 title 或 location')
  }
  const result = await context.studio.addAsset({
    role,
    source,
    title: asset.title,
    location: asset.location,
    sessionId: nullableString(asset.sessionId, 'asset.sessionId'),
    taskId: nullableString(asset.taskId, 'asset.taskId'),
  })
  sendJson(response, 200, result)
}

async function handleUpdateAsset(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  if (!isRecord(payload.changes)) throw new PlanApiError('request/invalid-body', '缺少字段 changes')
  const changes = payload.changes
  const role = requireAssetRole(changes.role)
  if (typeof changes.title !== 'string' || typeof changes.location !== 'string') {
    throw new PlanApiError('request/invalid-body', 'changes 缺少 title 或 location')
  }
  await context.studio.updateAsset({
    assetId: params.assetId ?? '',
    role,
    title: changes.title,
    location: changes.location,
  })
  sendJson(response, 200, { ok: true })
}

async function handleRemoveAsset(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  await context.studio.removeAsset({ assetId: params.assetId ?? '' })
  sendJson(response, 200, { ok: true })
}

async function handleExport(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  if (typeof payload.format !== 'string' || !(EXPORT_FORMATS as readonly string[]).includes(payload.format)) {
    throw new PlanApiError('unsupported_format', `不支持的导出格式：${String(payload.format)}`)
  }
  let role: StudioAssetRole | undefined
  if (payload.role !== undefined) role = requireAssetRole(payload.role)
  const result = await context.exporter.exportDocument({
    documentId,
    format: payload.format as ExportFormat,
    ...(role === undefined ? {} : { role }),
  })
  sendJson(response, 200, result)
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

async function handleUploadAttachment(
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await readPlanJsonBody(request, MAX_ATTACHMENT_UPLOAD_BODY_BYTES)
  const sessionId = requireBodySession(payload)
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  await assertDocumentExists(context, documentId)
  requireSafeSegment(documentId, 'documentId')
  const name = requireBodyString(payload, 'name')
  const mediaType = requireBodyString(payload, 'mediaType')
  const bytes = decodeBase64(payload.dataBase64)
  if (bytes.byteLength > COMMENT_ATTACHMENT_MAX_BYTES) {
    throw new PlanApiError('attachment/too-large', `附件超过 ${COMMENT_ATTACHMENT_MAX_BYTES} 字节`)
  }
  const token = `${PENDING_PREFIX}${context.newId()}`
  const attachmentId = `${token}-1`
  await context.attachments.save({ documentId, commentId: token, attachmentId, bytes })
  sendJson(response, 200, {
    ok: true,
    attachment: {
      name,
      mediaType,
      size: bytes.byteLength,
      url: attachmentUrl(documentId, attachmentId, sessionId),
    },
  })
}

/** Sniff a safe media type from stored bytes; text is served as plain text. */
function servedMediaType(bytes: Uint8Array): { readonly mediaType: string; readonly inline: boolean } {
  const image = sniffImageMediaType(bytes)
  if (image !== null) return { mediaType: image, inline: true }
  if (isUtf8(bytes)) return { mediaType: 'text/plain; charset=utf-8', inline: false }
  return { mediaType: 'application/octet-stream', inline: false }
}

/** Whether this attachment belongs to a comment of this document or is a pending upload. */
function isLiveAttachment(
  documents: ReturnType<typeof projectDocuments>,
  documentId: DocumentId,
  attachmentId: string,
): boolean {
  if (attachmentId.startsWith(PENDING_PREFIX)) return true
  for (const thread of documents.threads.values()) {
    if (thread.documentId !== documentId) continue
    for (const comment of thread.comments) {
      if (comment.attachments?.some((attachment) => attachment.attachmentId === attachmentId) === true) return true
    }
  }
  return false
}

async function handleReadAttachment(
  _request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const sessionId = requireQuery(url, 'sessionId', 'request/session-required')
  await context.auth.assertMember(sessionId)
  const documentId = params.documentId ?? ''
  const attachmentId = params.attachmentId ?? ''
  if (!isSafePathSegment(documentId) || !isSafePathSegment(attachmentId)) {
    throw new PlanApiError('attachment/not-found', '附件不存在')
  }
  const documents = await readDocuments(context)
  if (!documents.items.has(documentId)) throw new PlanApiError('unknown_item', `文档不存在：${documentId}`)
  if (!isLiveAttachment(documents, documentId, attachmentId)) {
    throw new PlanApiError('attachment/not-found', '附件不存在')
  }
  const bytes = await context.attachments.read(documentId, attachmentId)
  if (bytes === null) throw new PlanApiError('attachment/not-found', '附件不存在')
  const { mediaType, inline } = servedMediaType(bytes)
  const filename = attachmentId.replace(/[^\w.-]/g, '_').slice(0, 120) || 'attachment'
  response.writeHead(200, {
    'content-type': mediaType,
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${filename}"`,
    'content-security-policy': "sandbox; default-src 'none'",
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': bytes.byteLength,
  })
  response.end(bytes)
}

/** The document/studio/attachment routes, in registration order. */
export function documentRoutes(): PlanRouteSpec[] {
  return [
    { method: 'GET', pattern: '/documents/:documentId', handler: handleDocument },
    { method: 'POST', pattern: '/documents/:documentId/annotations', handler: handleAddAnnotation },
    { method: 'POST', pattern: '/documents/:documentId/element-annotations', handler: handleAddElementAnnotation },
    { method: 'POST', pattern: '/documents/:documentId/revise', handler: handleRevise },
    { method: 'POST', pattern: '/documents/:documentId/revise-canvas', handler: handleReviseCanvas },
    { method: 'POST', pattern: '/documents/:documentId/confirm', handler: handleConfirm },
    { method: 'POST', pattern: '/documents/:documentId/convert-to-canvas', handler: handleConvertToCanvas },
    { method: 'POST', pattern: '/documents/:documentId/export', handler: handleExport },
    { method: 'POST', pattern: '/documents/:documentId/attachments', handler: handleUploadAttachment },
    { method: 'GET', pattern: '/documents/:documentId/attachments/:attachmentId', handler: handleReadAttachment },
    { method: 'POST', pattern: '/annotations/:threadId/replies', handler: handleReply },
    { method: 'POST', pattern: '/annotations/:threadId/resolve', handler: handleResolveThread },
    { method: 'POST', pattern: '/annotations/:threadId/ask', handler: handleAskTopic },
    { method: 'POST', pattern: '/suggestions/:suggestionId/resolve', handler: handleResolveSuggestion },
    { method: 'GET', pattern: '/studio', handler: handleStudio },
    { method: 'POST', pattern: '/studio/assets', handler: handleAddAsset },
    { method: 'POST', pattern: '/studio/assets/:assetId/update', handler: handleUpdateAsset },
    { method: 'POST', pattern: '/studio/assets/:assetId/remove', handler: handleRemoveAsset },
    { method: 'GET', pattern: '/studio/library', handler: handleLibrary },
  ]
}
