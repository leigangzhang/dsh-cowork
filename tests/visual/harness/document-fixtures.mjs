/**
 * Deterministic document fixtures for the visual harness (test-only).
 *
 * Mirrors the lab live demo's W1–W4 work items: W1 markdown (annotated and with
 * pending suggestions), W2 diagram placeholder, W3 canvas placeholder and W4 a
 * manual markdown draft. Writes mutate the per-session copy so reloads and SSE
 * reloads (the panel `onChanged` path) show the new state. The anchor rules copy
 * `src/domains/document/text-anchor.ts`; the harness keeps its own copy because
 * the server is plain Node and cannot import TypeScript modules.
 */
import { PLAN_ID, PLAN_NOW } from './plan-fixtures.mjs'

const T0 = '2026-12-05T09:00:00.000Z'
const ANCHOR_CONTEXT_CHARS = 32
const LIST_IDS = ['W1', 'W2', 'W3', 'W4']

const ANNOTATED_SENTENCE = '让用户一眼看清哪些任务在跑、哪些在等依赖'
const INDEPENDENT_SENTENCE = '默认展示当前计划，不额外选择'
const BLOCK_QUOTE = '面板只认本地投影，不另造一份演示数据：'
const BLOCK_NEW_TEXT = '列表视图的计数全部来自同一次投影。'

const BOARD_DOC = [
  '# 列表视图设计方案',
  '',
  '列表视图把 Feature 分组，按任务号排序，让用户一眼看清哪些任务在跑、哪些在等依赖。',
  '',
  '## 目标',
  '',
  '- 默认展示当前计划，不额外选择',
  '- 完成数、活跃时间与 token 都从投影计算',
  '- 窄面板只留任务号、标题、状态与活跃耗时',
  '',
  '## 数据来源',
  '',
  '面板只认本地投影，不另造一份演示数据：',
  '',
  '```ts',
  'const projection = await store.snapshot()',
  'const view = planViewData(projection, planId, now)',
  '```',
  '',
  '## 列与口径',
  '',
  '| 列 | 来源 | 说明 |',
  '| --- | --- | --- |',
  '| 状态 | task.status | 与 Chip 色调一致 |',
  '| 会话 | assignment.sessionId | 已释放的取最近一条 |',
  '| 活跃 | observePlan | 扣除宿主睡眠 |',
  '| token | assignment.tokensAtEnd | 本任务用量 |',
  '',
  '## 交互',
  '',
  '1. 点击「列表」标签进入列表视图',
  '2. 有工作项的任务行显示「打开文档」',
  '3. 点击后在右侧栏打开独立标签',
  '',
  '## 待确认',
  '',
  '收件箱标题要不要带来源计划的名称？演示里带与不带都能过。',
  '',
  '> 先按不带名称实现，等真宿主接入后再定。',
  '',
].join('\n')

const DIAGRAM_TEXT = [
  'flowchart TD',
  '  A[用户操作] --> B[面板命令]',
  '  B --> C{校验}',
  '  C -->|通过| D[追加事件]',
  '  D --> F[投影折叠]',
].join('\n')

const CANVAS_TEXT = JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} })

const NOTES_DOC = [
  '# 收件箱验收记录',
  '',
  '- 统一收件箱的三种来源已接入',
  '- 窄栏只保留任务号、标题、状态',
  '- 待确认：列表里是否显示来源计划',
  '',
].join('\n')

const DECISION_DOCS = {
  'W-dec-1': ['统一收件箱', 'docs/decisions/unified-inbox.md', '# 统一收件箱', '', '三种来源合进同一个收件箱。', ''],
  'W-dec-2': ['回退旧收件箱', 'docs/decisions/rollback-inbox.md', '# 回退旧收件箱', '', '旧收件箱已在后续版本移除。', ''],
}

/** Clone one fixture value (plain JSON data only). */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/** Count newlines before one UTF-16 index (same rule as the domain helper). */
function newlinesBefore(text, end) {
  let count = 0
  for (let index = 0; index < end; index += 1) {
    if (text[index] === '\n') count += 1
  }
  return count
}

function anchorContext(text, start, end) {
  return {
    prefix: text.slice(Math.max(0, start - ANCHOR_CONTEXT_CHARS), start),
    suffix: text.slice(end, Math.min(text.length, end + ANCHOR_CONTEXT_CHARS)),
  }
}

/** Build a TextAnchor from a source range (1-based line numbers). */
export function anchorFromRange(text, start, end, revision) {
  const { prefix, suffix } = anchorContext(text, start, end)
  return {
    quote: text.slice(start, end),
    prefix,
    suffix,
    startLine: 1 + newlinesBefore(text, start),
    endLine: 1 + newlinesBefore(text, end - 1),
    revision,
  }
}

function commonSuffixLength(left, right) {
  const limit = Math.min(left.length, right.length)
  let length = 0
  while (length < limit && left[left.length - 1 - length] === right[right.length - 1 - length]) length += 1
  return length
}

function commonPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length)
  let length = 0
  while (length < limit && left[length] === right[length]) length += 1
  return length
}

function staleRelocation(anchor) {
  return { status: 'stale', anchor, start: null, end: null }
}

function candidateFor(text, anchor, index) {
  const quoteEnd = index + anchor.quote.length
  const before = text.slice(Math.max(0, index - anchor.prefix.length), index)
  const after = text.slice(quoteEnd, quoteEnd + anchor.suffix.length)
  return {
    index,
    startLine: 1 + newlinesBefore(text, index),
    score: commonSuffixLength(anchor.prefix, before) + commonPrefixLength(anchor.suffix, after),
  }
}

function collectCandidates(text, anchor) {
  const candidates = []
  let searchFrom = 0
  for (;;) {
    const index = text.indexOf(anchor.quote, searchFrom)
    if (index < 0) break
    candidates.push(candidateFor(text, anchor, index))
    searchFrom = index + 1
  }
  return candidates
}

function betterCandidate(candidate, best, anchorLine) {
  if (candidate.score !== best.score) return candidate.score > best.score
  return Math.abs(candidate.startLine - anchorLine) < Math.abs(best.startLine - anchorLine)
}

function pickCandidate(candidates, anchorLine) {
  let best = candidates[0]
  for (const candidate of candidates.slice(1)) {
    if (betterCandidate(candidate, best, anchorLine)) best = candidate
  }
  return best
}

function relocatedResult(text, revision, anchor, best) {
  const end = best.index + anchor.quote.length
  const relocated = anchorFromRange(text, best.index, end, revision)
  const exact = relocated.prefix === anchor.prefix
    && relocated.suffix === anchor.suffix
    && relocated.startLine === anchor.startLine
  return { status: exact ? 'exact' : 'moved', anchor: relocated, start: best.index, end }
}

/** Copy of `relocateAnchor`: candidates scored by context, then line distance, then index. */
export function relocateAnchor(text, revision, anchor) {
  if (anchor.quote === '') return staleRelocation(anchor)
  const candidates = collectCandidates(text, anchor)
  if (candidates.length === 0) return staleRelocation(anchor)
  return relocatedResult(text, revision, anchor, pickCandidate(candidates, anchor.startLine))
}

/** One write error with the panel's HTTP status and stable code. */
export class DocumentWriteError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'DocumentWriteError'
    this.status = status
    this.code = code
  }
}

function badRequest(code, message) {
  return new DocumentWriteError(400, code, message)
}

function notFound(code, message) {
  return new DocumentWriteError(404, code, message)
}

function conflict(code, message) {
  return new DocumentWriteError(409, code, message)
}

function baseDocument(documentId, taskId, title, path, kind, text, now = T0) {
  return {
    item: {
      documentId,
      planId: PLAN_ID,
      taskId,
      title,
      path,
      kind,
      text,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    },
    threads: [],
    suggestions: [],
    elementSuggestions: [],
    confirmedRevision: null,
  }
}

function anchored(view, quote, revision = 1) {
  const start = view.item.text.indexOf(quote)
  if (start < 0) throw new Error(`visual document fixture quote not found: ${quote}`)
  return anchorFromRange(view.item.text, start, start + quote.length, revision)
}

/** The W1 seed: one open thread (user + topic reply), its linked suggestion, a standalone suggestion and a block insert. */
function createBoardDocument(now) {
  const view = baseDocument('W1', 'T4', '列表视图', 'docs/p2-board.md', 'markdown', BOARD_DOC, now)
  const annotated = anchored(view, ANNOTATED_SENTENCE)
  view.threads.push({
    threadId: 'TH1',
    documentId: 'W1',
    anchor: annotated,
    element: null,
    anchorStatus: 'exact',
    comments: [
      { commentId: 'C1', author: 'user', body: '这句话有点长，拆开更好读。', createdAt: now },
      { commentId: 'C2', author: 'topic', body: '好，我提一个短一点的版本。', createdAt: now },
    ],
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt: now,
  })
  view.suggestions.push({
    suggestionId: 'SG1',
    documentId: 'W1',
    threadId: 'TH1',
    anchor: annotated,
    replacement: '让用户一眼看清任务在跑还是在等依赖',
    author: 'topic',
    rationale: '回应批注：缩短句子。',
    status: 'open',
    createdAt: now,
    resolvedAt: null,
  })
  view.suggestions.push({
    suggestionId: 'SG2',
    documentId: 'W1',
    threadId: null,
    anchor: anchored(view, INDEPENDENT_SENTENCE),
    replacement: '默认展示当前计划，不额外选择视图',
    author: 'topic',
    rationale: '把「选择视图」说清楚，避免和切换计划混淆。',
    status: 'open',
    createdAt: now,
    resolvedAt: null,
  })
  view.suggestions.push({
    suggestionId: 'SG3',
    documentId: 'W1',
    threadId: null,
    anchor: anchored(view, BLOCK_QUOTE),
    replacement: `${BLOCK_QUOTE}\n\n${BLOCK_NEW_TEXT}`,
    author: 'topic',
    rationale: '补一句计数口径，和上面的数据来源对应。',
    status: 'open',
    createdAt: now,
    resolvedAt: null,
  })
  return view
}

/** The W2 diagram seed: a placeholder document with one open suggestion so it lands in 待确认. */
function createDiagramDocument(now) {
  const view = baseDocument('W2', 'T3', '实时推送流程', 'docs/p6-runtime-flow.mmd', 'diagram', DIAGRAM_TEXT, now)
  view.suggestions.push({
    suggestionId: 'SG-D1',
    documentId: 'W2',
    threadId: null,
    anchor: anchored(view, 'D[追加事件]'),
    replacement: 'D[追加事件入队]',
    author: 'topic',
    rationale: '把事件追加的时机说清楚。',
    status: 'open',
    createdAt: now,
    resolvedAt: null,
  })
  return view
}

/** The W3 canvas seed: a placeholder document with one open element suggestion. */
function createCanvasDocument(now) {
  const view = baseDocument('W3', 'T2', '收件箱草图', 'docs/p6-inbox-sketch.excalidraw', 'canvas', CANVAS_TEXT, now)
  view.elementSuggestions.push({
    suggestionId: 'SG-C1',
    documentId: 'W3',
    threadId: null,
    changes: [{ elementId: 'box-a', baseVersion: 1, element: { id: 'box-a', version: 1, type: 'rectangle', x: 40, y: 80, width: 180, height: 80 } }],
    author: 'topic',
    rationale: '把第一个框加宽一点。',
    status: 'open',
    createdAt: now,
    resolvedAt: null,
  })
  return view
}

function decisionDocument(documentId, now) {
  const [title, path, ...lines] = DECISION_DOCS[documentId]
  return baseDocument(documentId, null, title, path, 'markdown', lines.join('\n'), now)
}

/** One isolated document state; writes mutate this copy. */
export function createDocumentState({ decisions = false, now = PLAN_NOW } = {}) {
  const views = new Map()
  const add = (view) => views.set(view.item.documentId, view)
  add(createBoardDocument(now))
  add(createDiagramDocument(now))
  add(createCanvasDocument(now))
  add(baseDocument('W4', null, '收件箱验收记录', 'docs/p6-inbox-notes.md', 'markdown', NOTES_DOC, now))
  if (decisions) {
    add(decisionDocument('W-dec-1', now))
    add(decisionDocument('W-dec-2', now))
  }
  return { views, listIds: LIST_IDS, nextThread: 2, nextComment: 3, nextAttachment: 1, now }
}

/** Studio entries whose target is a document, in list order. */
export function documentStudioEntries(state) {
  return state.listIds.map((documentId) => {
    const item = state.views.get(documentId).item
    const subtype = item.kind === 'diagram' ? '图表' : item.kind === 'canvas' ? '画布' : '文档'
    return {
      entryId: `document:${documentId}`,
      category: 'document',
      subtype,
      title: item.title,
      subtitle: '工作项',
      at: item.updatedAt,
      linked: true,
      target: { kind: 'document', documentId },
      sessionId: null,
      removable: false,
    }
  })
}

/** One DocumentView for `GET /documents/:documentId`, or null when unknown. */
export function documentView(state, documentId) {
  return state.views.get(documentId) ?? null
}

function requireView(state, documentId) {
  const view = state.views.get(documentId)
  if (view === undefined) throw notFound('doc_not_found', '工作项不存在')
  return view
}

function findThread(state, threadId) {
  for (const view of state.views.values()) {
    const thread = view.threads.find((candidate) => candidate.threadId === threadId)
    if (thread !== undefined) return thread
  }
  throw notFound('unknown_thread', '批注不存在')
}

function findSuggestion(state, suggestionId) {
  for (const view of state.views.values()) {
    const suggestion = view.suggestions.find((candidate) => candidate.suggestionId === suggestionId)
    if (suggestion !== undefined) return { view, suggestion, element: false }
    const element = view.elementSuggestions.find((candidate) => candidate.suggestionId === suggestionId)
    if (element !== undefined) return { view, suggestion: element, element: true }
  }
  throw notFound('unknown_suggestion', '建议不存在')
}

const ANCHOR_STRING_FIELDS = ['prefix', 'suffix']
const ANCHOR_NUMBER_FIELDS = ['startLine', 'endLine', 'revision']

function fieldsMatch(anchor, fields, type) {
  return fields.every((field) => typeof anchor[field] === type)
}

function hasAnchorQuote(anchor) {
  return typeof anchor.quote === 'string' && anchor.quote !== ''
}

function isObjectLike(value) {
  return typeof value === 'object' && value !== null
}

function isAnchor(anchor) {
  return isObjectLike(anchor)
    && hasAnchorQuote(anchor)
    && fieldsMatch(anchor, ANCHOR_STRING_FIELDS, 'string')
    && fieldsMatch(anchor, ANCHOR_NUMBER_FIELDS, 'number')
}

function storedAttachments(state, inputs) {
  if (!Array.isArray(inputs)) return []
  return inputs.map((input) => ({
    attachmentId: `ATT${state.nextAttachment++}`,
    name: String(input.name),
    mediaType: String(input.mediaType),
    size: Number(input.size),
    url: String(input.url),
  }))
}

function relocateThread(thread, view) {
  if (thread.anchor === null) return
  const hit = relocateAnchor(view.item.text, view.item.revision, thread.anchor)
  if (hit.status === 'stale') {
    thread.anchorStatus = 'stale'
    return
  }
  thread.anchor = hit.anchor
  thread.anchorStatus = hit.status
}

function relocateSuggestion(view, suggestion) {
  if (suggestion.status !== 'open') return
  const hit = relocateAnchor(view.item.text, view.item.revision, suggestion.anchor)
  if (hit.status === 'stale') {
    suggestion.status = 'stale'
    suggestion.resolvedAt = null
    return
  }
  suggestion.anchor = hit.anchor
}

function relocateView(view) {
  for (const thread of view.threads) relocateThread(thread, view)
  for (const suggestion of view.suggestions) relocateSuggestion(view, suggestion)
}

function requireCommentBody(body, label) {
  if (typeof body.body !== 'string') throw badRequest('request/invalid-body', `${label}内容不合法`)
}

function requireNonEmptyComment(body, attachments, label) {
  if (body.body.trim() === '' && attachments.length === 0) throw badRequest('empty_body', `${label}内容不能为空`)
}

function appendComment(state, thread, body, attachments, now) {
  const commentId = `C${state.nextComment++}`
  thread.comments.push({
    commentId,
    author: 'user',
    body: body.body,
    ...(attachments.length === 0 ? {} : { attachments }),
    createdAt: now,
  })
  return commentId
}

function appendThread(state, view, documentId, body, attachments, hit, now) {
  const threadId = `TH${state.nextThread++}`
  const thread = {
    threadId,
    documentId,
    anchor: hit.anchor,
    element: null,
    anchorStatus: hit.status,
    comments: [],
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt: now,
  }
  view.threads.push(thread)
  appendComment(state, thread, body, attachments, now)
  return { threadId }
}

/** `POST /documents/:id/annotations`. */
export function addAnnotation(state, documentId, body, now) {
  const view = requireView(state, documentId)
  if (!isAnchor(body.anchor)) throw badRequest('request/invalid-body', '批注锚点不合法')
  requireCommentBody(body, '批注')
  const attachments = storedAttachments(state, body.attachments)
  requireNonEmptyComment(body, attachments, '批注')
  const hit = relocateAnchor(view.item.text, view.item.revision, body.anchor)
  if (hit.status === 'stale') throw badRequest('anchor_not_found', '找不到批注对应的原文')
  return appendThread(state, view, documentId, body, attachments, hit, now)
}

/** `POST /annotations/:threadId/replies`. */
export function addReply(state, threadId, body, now) {
  const thread = findThread(state, threadId)
  requireCommentBody(body, '回复')
  const attachments = storedAttachments(state, body.attachments)
  requireNonEmptyComment(body, attachments, '回复')
  const commentId = appendComment(state, thread, body, attachments, now)
  return { commentId }
}

/** `POST /annotations/:threadId/resolve`. */
export function resolveThread(state, threadId, resolved) {
  const thread = findThread(state, threadId)
  thread.resolved = resolved === true
  return { ok: true }
}

/** `POST /annotations/:threadId/ask`. */
export function askThread(state, threadId, now) {
  const thread = findThread(state, threadId)
  if (thread.resolved) throw conflict('illegal_state', '批注已解决')
  thread.askedAt = now
  thread.askedSessionId = 'mem-session-1'
  return { sessionId: 'mem-session-1' }
}

/** `POST /documents/:id/revise`. */
export function reviseDocument(state, documentId, body, now) {
  const view = requireView(state, documentId)
  if (typeof body.text !== 'string') throw badRequest('request/invalid-body', '文档内容不合法')
  if (body.baseRevision !== view.item.revision) throw conflict('stale_revision', '文档已被其他改动更新')
  view.item.text = body.text
  view.item.revision += 1
  view.item.updatedAt = now
  relocateView(view)
  return { revision: view.item.revision }
}

/** `POST /documents/:id/confirm`. */
export function confirmDocument(state, documentId, body) {
  const view = requireView(state, documentId)
  if (body.revision !== view.item.revision) throw conflict('stale_revision', '文档版本已变化')
  view.confirmedRevision = view.item.revision
  return { ok: true }
}

function rejectSuggestion(view, suggestion, now) {
  suggestion.status = 'rejected'
  suggestion.resolvedAt = now
  return { revision: view.item.revision }
}

function acceptElementSuggestion(view, suggestion, now) {
  suggestion.status = 'accepted'
  suggestion.resolvedAt = now
  return { revision: view.item.revision }
}

function acceptTextSuggestion(view, suggestion, now) {
  const hit = relocateAnchor(view.item.text, view.item.revision, suggestion.anchor)
  if (hit.status === 'stale') throw conflict('stale_revision', '建议锚定的原文已改动')
  view.item.text = `${view.item.text.slice(0, hit.start)}${suggestion.replacement}${view.item.text.slice(hit.end)}`
  view.item.revision += 1
  view.item.updatedAt = now
  suggestion.status = 'accepted'
  suggestion.resolvedAt = now
  relocateView(view)
  return { revision: view.item.revision }
}

/** `POST /suggestions/:suggestionId/resolve` (text or element suggestions). */
export function resolveSuggestion(state, suggestionId, accept, now) {
  const { view, suggestion, element } = findSuggestion(state, suggestionId)
  if (suggestion.status !== 'open') throw conflict('not_open', '建议已处理')
  if (!accept) return rejectSuggestion(view, suggestion, now)
  return element ? acceptElementSuggestion(view, suggestion, now) : acceptTextSuggestion(view, suggestion, now)
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value : ''
}

function attachmentPayload(body) {
  const name = stringOrEmpty(body.name)
  const mediaType = stringOrEmpty(body.mediaType)
  const dataBase64 = stringOrEmpty(body.dataBase64)
  if (name === '' || mediaType === '' || dataBase64 === '') throw badRequest('attachment/invalid', '附件不合法')
  return { name, mediaType, dataBase64 }
}

/** `POST /documents/:id/attachments`: decode the base64 bytes and answer a data-URL attachment. */
export function uploadAttachment(state, documentId, body) {
  requireView(state, documentId)
  const { name, mediaType, dataBase64 } = attachmentPayload(body)
  const bytes = Buffer.from(dataBase64, 'base64')
  return {
    ok: true,
    attachment: {
      name,
      mediaType,
      size: bytes.length,
      url: `data:${mediaType};base64,${dataBase64}`,
    },
  }
}
