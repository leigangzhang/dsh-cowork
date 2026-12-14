/**
 * 工作项投影与命令（P4）。规则以 tests/domains/document/document.test.mjs（模块 document）为准。
 *
 * 一、projectDocuments(base, events)：纯函数，不修改 base。严格模式同 plan-projection：对不上就抛 ProjectionError（带 seq）。
 *  - 每条事件 seq 必须大于当前 seq；非工作项事件只推进 seq。
 *  - document.created：插入（id 已存在抛错）。
 *  - document.revised：工作项必须存在，载荷 revision 必须等于当前 revision + 1；text、revision 取载荷，updatedAt = at；
 *    P7（1.4.0）载荷带 path 时 path 也取载荷（决策记录落地 / 驳回时移动目录）。
 *    然后按插入顺序重定位该工作项的全部批注：r = relocateAnchor(新 text, 新 revision, thread.anchor)，
 *    thread.anchor = r.anchor，anchorStatus = r.status（已解决的也重定位）。
 *    再重定位该工作项 status 为 open 的建议：stale → status = 'stale'、resolvedAt = at（锚点不变）；否则 anchor = r.anchor。
 *  - annotation.added：工作项必须存在，threadId 不能已存在；插入。
 *  - annotation.replied：批注必须存在；comments 末尾追加。
 *  - annotation.resolved：批注必须存在；resolved 取载荷。
 *  - annotation.asked：批注必须存在；askedAt = at，askedSessionId 取载荷。
 *  - suggestion.proposed：工作项必须存在，suggestionId 不能已存在；插入。
 *  - suggestion.resolved：建议必须存在且 status 为 open；status 取载荷，resolvedAt = at。
 *
 * 二、documentView(projection, documentId) → DocumentView | null：threads 按 anchor.startLine 升序、同行按 createdAt、
 *    再按插入顺序；suggestions 按 createdAt、再按插入顺序（全部状态）。工作项不存在为 null。
 *
 * 三、createDocumentCommands(deps)：每个命令先读整个事件日志折叠成投影，校验，再一次 append（at = clock.now()，
 *    projectId = deps.projectId），写入后逐条 publisher.publish(projectId, { type: 'event', event })。
 *    被拒抛 DocumentError(code)，不写事件。校验按下面列出的顺序，第一个不过的就抛。
 *  - addAnnotation({ documentId, anchor, body, author })：unknown_item；body 去首尾空白后为空 → empty_body；
 *    anchor.revision ≠ 工作项 revision → stale_revision；relocateAnchor(text, revision, anchor) 为 stale → anchor_not_found。
 *    事件 annotation.added（actor = author），thread = { threadId: newThreadId(), documentId, anchor: 重定位后的锚点,
 *    anchorStatus: 'exact', comments: [{ commentId: newCommentId(), author, body: 去首尾空白, createdAt: now }],
 *    resolved: false, askedAt: null, askedSessionId: null, createdAt: now }。返回 { threadId }。
 *  - 附件（1.12.0）：addAnnotation、addElementAnnotation、reply 可带 attachments；超过个数或大小、名字为空、地址不是
 *    data: / http(s): / 站内路径 → bad_attachment。有附件时正文可以为空。attachmentId = `<commentId>-<序号从 1>`。
 *  - reply({ threadId, body, author })：unknown_thread；empty_body。事件 annotation.replied（actor = author）。返回 { commentId }。
 *  - resolveThread({ threadId, resolved })：unknown_thread。事件 annotation.resolved（actor 'user'）。
 *  - askTopic({ threadId })：unknown_thread；sessionId = await deps.resolveSession(工作项)，null → no_session。
 *    先 sessions.prompt({ sessionId, mode: 'queue', text })，text =
 *    `【批注】<title> 第 <anchor.startLine> 行「<quote 换行换成空格后取前 40 个码点>」：<最后一条评论 body>\n请用 cowork_document 的 suggest 提交建议：只提建议，不要直接改文件。`
 *    prompt 抛错原样抛出、不写事件；成功后事件 annotation.asked（actor 'user'）。返回 { sessionId }。
 *  - propose({ documentId, anchor, replacement, author, threadId, rationale })：unknown_item；threadId 非 null 且不存在 →
 *    unknown_thread；stale_revision；anchor_not_found；replacement 等于重定位后的 quote → no_change。
 *    事件 suggestion.proposed（actor = author），suggestion = { suggestionId: newSuggestionId(), documentId, threadId,
 *    anchor: 重定位后的锚点, replacement, author, rationale, status: 'open', createdAt: now, resolvedAt: null }。返回 { suggestionId }。
 *  - resolveSuggestion({ suggestionId, accept })：unknown_suggestion；status ≠ open → not_open。
 *    拒绝：事件 suggestion.resolved { status: 'rejected' }，返回 { revision: 当前 revision }。
 *    接受：a = applySuggestion(text, revision, suggestion)，不 ok → anchor_not_found；事件依次 suggestion.resolved
 *    { status: 'accepted' }、document.revised { revision + 1, text: a.text, source: 'suggestion' }（同一次 append，
 *    先 resolved 再 revised，这样被接受的建议不会在重定位里被标 stale）。返回 { revision: revision + 1 }。actor 都是 'user'。
 *  - revise({ documentId, baseRevision, text, source })：unknown_item；baseRevision ≠ revision → stale_revision；
 *    text 与当前相同 → no_change。事件 document.revised（actor：source 为 topic 时 'topic'，否则 'user'）。返回 { revision }。
 *
 * 四、P6：图表（diagram）与画布（canvas）。规则以 tests/domains/document/document-canvas.test.mjs（模块 document-canvas）为准；
 *    上面一到三条对 markdown 不变，对 diagram 也不变（diagram 的文字就是 Mermaid 源码），除非下面另说。
 *  投影：
 *  - DocumentProjection 多一个 elementSuggestions（按元素建议，key = suggestionId）。
 *  - suggestion.elements_proposed：工作项必须存在，suggestionId 在 suggestions 和 elementSuggestions 里都不能已存在；插入。
 *  - suggestion.resolved：先在 suggestions 里找，没有再到 elementSuggestions 里找；都没有抛错；规则同上（必须 open）。
 *  - document.revised 的重定位按工作项种类：
 *    · markdown / diagram：anchor 非 null 的批注照旧重定位；重定位不是 stale 且 element 非 null 时，
 *      element = { ...element, revision: 新 revision }；stale 时 element 不变。anchor 为 null 的批注不动。
 *      文字建议照旧。
 *    · canvas：scene = parseCanvasScene(新 text)。每条批注（element 非 null）：scene 非 null 且有这个元素 →
 *      anchorStatus 'exact'，element = { elementId, label: canvasElementLabel(元素), revision: 新 revision }；
 *      否则 anchorStatus 'stale'，element 不变。status 为 open 的按元素建议：scene 为 null 或
 *      checkElementChanges(scene, changes) 不 ok → status 'stale'、resolvedAt = at；否则不变。
 *  - documentView：threads 排序键 anchor 为 null 时按 0；elementSuggestions 按 createdAt、再按插入顺序（全部状态）。
 *  命令（新增错误码 wrong_kind、invalid_scene、invalid_element、duplicate_element、stale_element）：
 *  - addAnnotation、propose：在 unknown_item（propose 还有 unknown_thread）之后，工作项是 canvas → wrong_kind。
 *    addAnnotation 写的批注 element 为 null。
 *  - revise：在 unknown_item 之后，canvas → wrong_kind（画布走 reviseCanvas）。
 *  - addElementAnnotation({ documentId, element, body, author })：unknown_item；markdown → wrong_kind；empty_body；
 *    element.revision ≠ revision → stale_revision。然后：
 *    · diagram：map = diagramSourceMap(text)；r = elementDefinitionRange(text, map, elementId)，null → anchor_not_found；
 *      anchor = anchorFromRange(text, r.start, r.end, revision)；element = { elementId, label: 该元素的 label, revision }。
 *    · canvas：scene = parseCanvasScene(text)，null → invalid_scene；没有这个元素 → anchor_not_found；
 *      anchor = null；element = { elementId, label: canvasElementLabel(元素), revision }。
 *    事件 annotation.added（actor = author），批注其余字段同 addAnnotation（anchorStatus 'exact'）。返回 { threadId }。
 *    入参 element.label 不用，以源码 / 场景为准。
 *  - askTopic：批注 anchor 为 null（画布）时 text =
 *    `【批注】<title> 元素 <elementId>「<label 换行换成空格后取前 40 个码点>」：<最后一条评论 body>
请用 cowork_document 的 suggest_elements 按元素提交建议：只提建议，不要直接改文件。`
 *    其余照旧（图表上点出的批注有文字锚点，用原来的格式）。
 *  - proposeElements({ documentId, changes, author, threadId, rationale })：unknown_item；threadId 非 null 且不存在 → unknown_thread；
 *    不是 canvas → wrong_kind；changes 为空 → no_change；scene 为 null → invalid_scene；
 *    checkElementChanges 不 ok → 它的 error。事件 suggestion.elements_proposed（actor = author），suggestion =
 *    { suggestionId: newSuggestionId(), documentId, threadId, changes, author, rationale, status: 'open', createdAt: now, resolvedAt: null }。
 *    返回 { suggestionId }。
 *  - resolveSuggestion：suggestionId 在 suggestions 里 → 照旧；在 elementSuggestions 里 → status ≠ open → not_open；
 *    拒绝同上；接受：scene 为 null → invalid_scene；a = applyElementChanges(scene, changes)，不 ok → a.error；
 *    同一次 append 先 suggestion.resolved { accepted } 再 document.revised { revision + 1, text: serializeCanvasScene(a.scene),
 *    source: 'suggestion' }。都不在 → unknown_suggestion。
 *  - reviseCanvas({ documentId, baseRevision, text }) → { revision, mergedFrom, conflicts }（画布保存，source 'user'，actor 'user'）：
 *    unknown_item；不是 canvas → wrong_kind；baseRevision < 1 或 > 当前 revision → stale_revision；
 *    ours = parseCanvasScene(text)，null → invalid_scene。
 *    · baseRevision = 当前：next = serializeCanvasScene(ours)；next 等于当前 text → no_change；
 *      事件 document.revised { revision + 1, text: next }；返回 { revision: revision + 1, mergedFrom: null, conflicts: [] }。
 *    · baseRevision < 当前：基准文本 = 事件日志里这个工作项在 baseRevision 时的 text（document.created 的 item.text，
 *      或 revision 等于它的 document.revised 的 text）；base、theirs（当前 text）解析为 null → invalid_scene；
 *      m = mergeCanvasScenes(base, ours, theirs)；next = serializeCanvasScene(m.scene)；next 等于当前 text → no_change；
 *      事件 document.revised { revision + 1, text: next }；返回 { revision: revision + 1, mergedFrom: baseRevision, conflicts: m.conflicts }。
 *
 * 五、P6 补充：确认。规则以 tests/domains/document/document-confirm.test.mjs（模块 document-confirm）为准。
 *  - 投影多一个 confirmations（documentId → 最近一次确认的 revision）。document.confirmed：工作项必须存在，
 *    载荷 revision 必须等于工作项当前 revision（否则抛 ProjectionError）；记下。
 *  - documentView 的 confirmedRevision = confirmations 里的值，没有为 null。
 *  - confirm({ documentId, revision })：unknown_item；revision ≠ 当前 → stale_revision；已在这个版本确认过 → no_change。
 *    事件 document.confirmed（actor 'user'）。返回 void。
 *
 * 六、P7：转为画布（协议 1.1.0）。规则以 tests/domains/document/document-convert.test.mjs（模块 document-convert）为准。
 *  Mermaid → Excalidraw 的换算在面板里做（库要量文字、要 DOM），核心只收结果、建新工作项。
 *  - convertToCanvas({ documentId, baseRevision, text })：按顺序 unknown_item；源工作项 kind 不是 diagram → wrong_kind；
 *    baseRevision ≠ 当前 revision → stale_revision；parseCanvasScene(text) 为 null → invalid_scene。
 *  - 新工作项：documentId = `<源 id>-canvas`，已被占用时依次试 `<源 id>-canvas-2`、`-3`…；
 *    path = 源 path 去掉最后一个 '.' 之后的扩展名（最后一个 '/' 之后没有 '.' 就不去）再加 '.excalidraw'，
 *    已被其他工作项占用时在扩展名前加 `-2`、`-3`…（与 id 的序号各自独立）；
 *    title = `<源 title>（画布）`；planId、taskId 取源工作项；kind 'canvas'；text = serializeCanvasScene(解析结果)；
 *    revision 1；createdAt = updatedAt = now。事件 document.created（actor 'user'）。返回 { documentId }。
 */
import {
  COMMENT_ATTACHMENT_MAX_BYTES,
  COMMENT_ATTACHMENT_MAX_COUNT,
} from '../../protocol/index.js'
import type {
  AnnotationComment,
  IsoTime,
  CommentAttachmentInput,
  AnnotationThread,
  DomainEvent,
  ElementAnchor,
  ElementChange,
  ElementSuggestion,
  NewDomainEvent,
  ProjectId,
  RevisionSource,
  SessionId,
  Suggestion,
  TextAnchor,
  Document,
  DocumentAuthor,
  DocumentId,
  DocumentView,
} from '../../protocol/index.js'
import type { Ports } from '../plan/ports.js'
import {
  applyElementChanges,
  canvasElementLabel,
  checkElementChanges,
  mergeCanvasScenes,
  parseCanvasScene,
  serializeCanvasScene,
} from './canvas-scene.js'
import { diagramSourceMap, elementDefinitionRange } from './diagram-map.js'
import { anchorFromRange, applySuggestion, relocateAnchor } from './text-anchor.js'

import { EMPTY_DOCUMENTS, projectDocuments, type DocumentProjection } from './document-projection.js'

export { EMPTY_DOCUMENTS, projectDocuments, type DocumentProjection }


function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function documentView(projection: DocumentProjection, documentId: DocumentId): DocumentView | null {
  const item = projection.items.get(documentId)
  if (item === undefined) return null

  const threads = [...projection.threads.values()]
    .filter((thread) => thread.documentId === documentId)
    .sort((left, right) => (
      (left.anchor?.startLine ?? 0) - (right.anchor?.startLine ?? 0) || compareText(left.createdAt, right.createdAt)
    ))
  const suggestions = [...projection.suggestions.values()]
    .filter((suggestion) => suggestion.documentId === documentId)
    .sort((left, right) => compareText(left.createdAt, right.createdAt))

  const elementSuggestions = [...projection.elementSuggestions.values()]
    .filter((suggestion) => suggestion.documentId === documentId)
    .sort((left, right) => compareText(left.createdAt, right.createdAt))

  return { item, threads, suggestions, elementSuggestions, confirmedRevision: projection.confirmations.get(documentId) ?? null }
}

const DOCUMENT_ERROR_CODES = [
  'unknown_item',
  'unknown_thread',
  'unknown_suggestion',
  'empty_body',
  'stale_revision',
  'anchor_not_found',
  'no_change',
  'not_open',
  'no_session',
  // P6
  'wrong_kind',
  'invalid_scene',
  'invalid_element',
  'duplicate_element',
  'stale_element',
  'bad_attachment',
] as const
export type DocumentErrorCode = (typeof DOCUMENT_ERROR_CODES)[number]

export class DocumentError extends Error {
  readonly code: DocumentErrorCode
  constructor(code: DocumentErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'DocumentError'
    this.code = code
  }
}

export interface DocumentCommandDeps {
  readonly projectId: ProjectId
  readonly ports: Pick<Ports, 'clock' | 'events' | 'sessions' | 'publisher'>
  readonly newThreadId: () => string
  readonly newCommentId: () => string
  readonly newSuggestionId: () => string
  /** 产出这个工作项的主题会话（宿主按 taskId 找当前 assignment）；找不到为 null。 */
  readonly resolveSession: (item: Document) => Promise<SessionId | null>
}

export interface DocumentCommands {
  addAnnotation(input: {
    readonly documentId: DocumentId
    readonly anchor: TextAnchor
    readonly body: string
    readonly author: DocumentAuthor
    readonly attachments?: readonly CommentAttachmentInput[]
  }): Promise<{ readonly threadId: string }>
  reply(input: {
    readonly threadId: string
    readonly body: string
    readonly author: DocumentAuthor
    readonly attachments?: readonly CommentAttachmentInput[]
  }): Promise<{ readonly commentId: string }>
  resolveThread(input: { readonly threadId: string; readonly resolved: boolean }): Promise<void>
  askTopic(input: { readonly threadId: string }): Promise<{ readonly sessionId: SessionId }>
  propose(input: {
    readonly documentId: DocumentId
    readonly anchor: TextAnchor
    readonly replacement: string
    readonly author: DocumentAuthor
    readonly threadId: string | null
    readonly rationale: string
  }): Promise<{ readonly suggestionId: string }>
  resolveSuggestion(input: { readonly suggestionId: string; readonly accept: boolean }): Promise<{ readonly revision: number }>
  revise(input: {
    readonly documentId: DocumentId
    readonly baseRevision: number
    readonly text: string
    readonly source: RevisionSource
  }): Promise<{ readonly revision: number }>
  /** P6：在图表或画布上点元素批注。 */
  addElementAnnotation(input: {
    readonly documentId: DocumentId
    readonly element: ElementAnchor
    readonly body: string
    readonly author: DocumentAuthor
    readonly attachments?: readonly CommentAttachmentInput[]
  }): Promise<{ readonly threadId: string }>
  /** P6：画布按元素提建议。 */
  proposeElements(input: {
    readonly documentId: DocumentId
    readonly changes: readonly ElementChange[]
    readonly author: DocumentAuthor
    readonly threadId: string | null
    readonly rationale: string
  }): Promise<{ readonly suggestionId: string }>
  /** P6 补充：确认当前版本。 */
  confirm(input: { readonly documentId: DocumentId; readonly revision: number }): Promise<void>
  /** P7：图表转为画布，建一个新的 canvas 工作项（文件头第六条）。 */
  convertToCanvas(input: {
    readonly documentId: DocumentId
    readonly baseRevision: number
    readonly text: string
  }): Promise<{ readonly documentId: DocumentId }>
  /** P6：画布保存，落后时按元素三方合并。 */
  reviseCanvas(input: {
    readonly documentId: DocumentId
    readonly baseRevision: number
    readonly text: string
  }): Promise<{ readonly revision: number; readonly mergedFrom: number | null; readonly conflicts: readonly string[] }>
}

const ASK_TOPIC_SUFFIX = '\n请用 cowork_document 的 suggest 提交建议：只提建议，不要直接改文件。'
const ASK_TOPIC_ELEMENTS_SUFFIX = '\n请用 cowork_document 的 suggest_elements 按元素提交建议：只提建议，不要直接改文件。'
const ASK_TOPIC_QUOTE_CHARS = 40

/** 从事件日志找某个工作项在指定 revision 时的文本；找不到为 null。 */
function textAtRevision(
  events: readonly DomainEvent[],
  documentId: DocumentId,
  revision: number,
): string | null {
  let text: string | null = null
  for (const event of events) {
    if (
      event.type === 'document.created'
      && event.payload.item.documentId === documentId
      && event.payload.item.revision === revision
    ) {
      text = event.payload.item.text
    } else if (
      event.type === 'document.revised'
      && event.payload.documentId === documentId
      && event.payload.revision === revision
    ) {
      text = event.payload.text
    }
  }
  return text
}

export function createDocumentCommands(deps: DocumentCommandDeps): DocumentCommands {
  const { projectId, ports } = deps

  const snapshot = async (): Promise<DocumentProjection> => projectDocuments(
    EMPTY_DOCUMENTS,
    await ports.events.read(),
  )

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  const itemOrThrow = (projection: DocumentProjection, documentId: DocumentId): Document => {
    const item = projection.items.get(documentId)
    if (item === undefined) throw new DocumentError('unknown_item', `工作项不存在：${documentId}`)
    return item
  }

  const threadOrThrow = (projection: DocumentProjection, threadId: string): AnnotationThread => {
    const thread = projection.threads.get(threadId)
    if (thread === undefined) throw new DocumentError('unknown_thread', `批注不存在：${threadId}`)
    return thread
  }

  type CommentInput = {
    readonly body: string
    readonly author: DocumentAuthor
    readonly attachments?: readonly CommentAttachmentInput[]
  }

  /** 正文与附件一起校验；放在版本、锚点检查之前，保持文件头写的顺序。 */
  const checkComment = (input: CommentInput, emptyMessage: string): void => {
    const attachments = input.attachments ?? []
    if (input.body.trim() === '' && attachments.length === 0) throw new DocumentError('empty_body', emptyMessage)
    const bad = attachments.length > COMMENT_ATTACHMENT_MAX_COUNT || attachments.some((file) =>
      file.name.trim() === ''
      || !(file.size >= 0 && file.size <= COMMENT_ATTACHMENT_MAX_BYTES)
      || !/^(data:|https?:\/\/|\/(?!\/))/.test(file.url))
    if (bad) throw new DocumentError('bad_attachment', '附件超限或地址不被接受')
  }

  const newComment = (input: CommentInput, createdAt: IsoTime): AnnotationComment => {
    const commentId = deps.newCommentId()
    const attachments = input.attachments ?? []
    return {
      commentId,
      author: input.author,
      body: input.body.trim(),
      createdAt,
      ...(attachments.length === 0
        ? {}
        : { attachments: attachments.map((file, index) => ({ ...file, attachmentId: `${commentId}-${index + 1}` })) }),
    }
  }

  return {
    async addAnnotation(input) {
      const projection = await snapshot()
      const item = itemOrThrow(projection, input.documentId)
      if (item.kind === 'canvas') {
        throw new DocumentError('wrong_kind', '画布工作项不能加文字批注')
      }
      checkComment(input, '批注正文不能为空')
      if (input.anchor.revision !== item.revision) {
        throw new DocumentError(
          'stale_revision',
          `锚点版本是 ${input.anchor.revision}，工作项是 ${item.revision}`,
        )
      }
      const relocated = relocateAnchor(item.text, item.revision, input.anchor)
      if (relocated.status === 'stale') {
        throw new DocumentError('anchor_not_found', '锚点原文不在当前文档里')
      }

      const now = ports.clock.now()
      const comment = newComment(input, now)
      const threadId = deps.newThreadId()
      const thread: AnnotationThread = {
        threadId,
        documentId: item.documentId,
        anchor: relocated.anchor,
        element: null,
        anchorStatus: 'exact',
        comments: [comment],
        resolved: false,
        askedAt: null,
        askedSessionId: null,
        createdAt: now,
      }
      await append([{ at: now, projectId, type: 'annotation.added', actor: input.author, payload: { thread } }])
      return { threadId }
    },

    async reply(input) {
      const projection = await snapshot()
      const thread = threadOrThrow(projection, input.threadId)

      checkComment(input, '回复正文不能为空')
      const now = ports.clock.now()
      const comment = newComment(input, now)
      await append([{
        at: now,
        projectId,
        type: 'annotation.replied',
        actor: input.author,
        payload: { threadId: thread.threadId, comment },
      }])
      return { commentId: comment.commentId }
    },

    async resolveThread(input) {
      const projection = await snapshot()
      const thread = threadOrThrow(projection, input.threadId)
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'annotation.resolved',
        actor: 'user',
        payload: { threadId: thread.threadId, resolved: input.resolved },
      }])
    },

    async askTopic(input) {
      const projection = await snapshot()
      const thread = threadOrThrow(projection, input.threadId)
      const item = itemOrThrow(projection, thread.documentId)
      const sessionId = await deps.resolveSession(item)
      if (sessionId === null) throw new DocumentError('no_session', `工作项没有可投递的主题会话：${item.documentId}`)

      const last = thread.comments.at(-1)
      const names = (last?.attachments ?? []).map((file) => file.name).join('、')
      const lastBody = `${last?.body ?? ''}${names === '' ? '' : `（附件：${names}）`}`
      let text: string
      if (thread.anchor === null) {
        const element = thread.element
        const elementId = element?.elementId ?? ''
        const label = Array.from((element?.label ?? '').replace(/\r\n|\r|\n/g, ' '))
          .slice(0, ASK_TOPIC_QUOTE_CHARS)
          .join('')
        text = `【批注】${item.title} 元素 ${elementId}「${label}」：${lastBody}${ASK_TOPIC_ELEMENTS_SUFFIX}`
      } else {
        const quote = Array.from(thread.anchor.quote.replace(/\r\n|\r|\n/g, ' '))
          .slice(0, ASK_TOPIC_QUOTE_CHARS)
          .join('')
        text = `【批注】${item.title} 第 ${thread.anchor.startLine} 行「${quote}」：${lastBody}${ASK_TOPIC_SUFFIX}`
      }

      // prompt 抛错原样抛出：投递没发生就不记 asked。
      await ports.sessions.prompt({ sessionId, mode: 'queue', text })
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'annotation.asked',
        actor: 'user',
        payload: { threadId: thread.threadId, sessionId },
      }])
      return { sessionId }
    },

    async propose(input) {
      const projection = await snapshot()
      const item = itemOrThrow(projection, input.documentId)
      if (input.threadId !== null) threadOrThrow(projection, input.threadId)
      if (item.kind === 'canvas') {
        throw new DocumentError('wrong_kind', '画布工作项不能提文字建议')
      }
      if (input.anchor.revision !== item.revision) {
        throw new DocumentError(
          'stale_revision',
          `锚点版本是 ${input.anchor.revision}，工作项是 ${item.revision}`,
        )
      }
      const relocated = relocateAnchor(item.text, item.revision, input.anchor)
      if (relocated.status === 'stale') {
        throw new DocumentError('anchor_not_found', '锚点原文不在当前文档里')
      }
      if (input.replacement === relocated.anchor.quote) {
        throw new DocumentError('no_change', '替换文本与原文相同')
      }

      const now = ports.clock.now()
      const suggestionId = deps.newSuggestionId()
      const suggestion: Suggestion = {
        suggestionId,
        documentId: item.documentId,
        threadId: input.threadId,
        anchor: relocated.anchor,
        replacement: input.replacement,
        author: input.author,
        rationale: input.rationale,
        status: 'open',
        createdAt: now,
        resolvedAt: null,
      }
      await append([{
        at: now,
        projectId,
        type: 'suggestion.proposed',
        actor: input.author,
        payload: { suggestion },
      }])
      return { suggestionId }
    },

    async resolveSuggestion(input) {
      const projection = await snapshot()
      const suggestion = projection.suggestions.get(input.suggestionId)
      if (suggestion !== undefined) {
        if (suggestion.status !== 'open') {
          throw new DocumentError('not_open', `建议状态是 ${suggestion.status}，不是 open`)
        }
        const item = itemOrThrow(projection, suggestion.documentId)
        const now = ports.clock.now()

        if (!input.accept) {
          await append([{
            at: now,
            projectId,
            type: 'suggestion.resolved',
            actor: 'user',
            payload: { suggestionId: suggestion.suggestionId, status: 'rejected' },
          }])
          return { revision: item.revision }
        }

        const applied = applySuggestion(item.text, item.revision, {
          anchor: suggestion.anchor,
          replacement: suggestion.replacement,
        })
        if (!applied.ok) throw new DocumentError('anchor_not_found', '建议的原文不在当前文档里')

        const revision = item.revision + 1
        // 同一次 append 先 resolved 再 revised：被接受的建议不会在重定位里被标 stale。
        await append([
          {
            at: now,
            projectId,
            type: 'suggestion.resolved',
            actor: 'user',
            payload: { suggestionId: suggestion.suggestionId, status: 'accepted' },
          },
          {
            at: now,
            projectId,
            type: 'document.revised',
            actor: 'user',
            payload: { documentId: item.documentId, revision, text: applied.text, source: 'suggestion' },
          },
        ])
        return { revision }
      }

      const elementSuggestion = projection.elementSuggestions.get(input.suggestionId)
      if (elementSuggestion === undefined) {
        throw new DocumentError('unknown_suggestion', `建议不存在：${input.suggestionId}`)
      }
      if (elementSuggestion.status !== 'open') {
        throw new DocumentError('not_open', `建议状态是 ${elementSuggestion.status}，不是 open`)
      }
      const item = itemOrThrow(projection, elementSuggestion.documentId)
      const now = ports.clock.now()

      if (!input.accept) {
        await append([{
          at: now,
          projectId,
          type: 'suggestion.resolved',
          actor: 'user',
          payload: { suggestionId: elementSuggestion.suggestionId, status: 'rejected' },
        }])
        return { revision: item.revision }
      }

      const scene = parseCanvasScene(item.text)
      if (scene === null) throw new DocumentError('invalid_scene', '画布场景不能解析')
      const applied = applyElementChanges(scene, elementSuggestion.changes)
      if (!applied.ok) throw new DocumentError(applied.error, `元素修改被拒：${applied.elementId}`)

      const revision = item.revision + 1
      await append([
        {
          at: now,
          projectId,
          type: 'suggestion.resolved',
          actor: 'user',
          payload: { suggestionId: elementSuggestion.suggestionId, status: 'accepted' },
        },
        {
          at: now,
          projectId,
          type: 'document.revised',
          actor: 'user',
          payload: {
            documentId: item.documentId,
            revision,
            text: serializeCanvasScene(applied.scene),
            source: 'suggestion',
          },
        },
      ])
      return { revision }
    },

    async revise(input) {
      const projection = await snapshot()
      const item = itemOrThrow(projection, input.documentId)
      if (item.kind === 'canvas') {
        throw new DocumentError('wrong_kind', '画布工作项走 reviseCanvas')
      }
      if (input.baseRevision !== item.revision) {
        throw new DocumentError(
          'stale_revision',
          `工作项版本是 ${item.revision}，不是 ${input.baseRevision}`,
        )
      }
      if (input.text === item.text) throw new DocumentError('no_change', '内容没有变化')

      const revision = item.revision + 1
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'document.revised',
        actor: input.source === 'topic' ? 'topic' : 'user',
        payload: { documentId: item.documentId, revision, text: input.text, source: input.source },
      }])
      return { revision }
    },

    async addElementAnnotation(input) {
      const projection = await snapshot()
      const item = itemOrThrow(projection, input.documentId)
      if (item.kind === 'markdown') {
        throw new DocumentError('wrong_kind', 'markdown 工作项不能加元素批注')
      }
      checkComment(input, '批注正文不能为空')
      if (input.element.revision !== item.revision) {
        throw new DocumentError(
          'stale_revision',
          `元素锚点版本是 ${input.element.revision}，工作项是 ${item.revision}`,
        )
      }

      let anchor: TextAnchor | null = null
      let element: ElementAnchor
      if (item.kind === 'diagram') {
        const map = diagramSourceMap(item.text)
        const range = elementDefinitionRange(item.text, map, input.element.elementId)
        const diagramElement = map.elements.find((candidate) => candidate.elementId === input.element.elementId)
        if (range === null || diagramElement === undefined) {
          throw new DocumentError('anchor_not_found', `图表里没有元素：${input.element.elementId}`)
        }
        anchor = anchorFromRange(item.text, range.start, range.end, item.revision)
        element = {
          elementId: diagramElement.elementId,
          label: diagramElement.label,
          revision: item.revision,
        }
      } else {
        const scene = parseCanvasScene(item.text)
        if (scene === null) throw new DocumentError('invalid_scene', '画布场景不能解析')
        const sceneElement = scene.elements.find((candidate) => candidate.id === input.element.elementId)
        if (sceneElement === undefined) {
          throw new DocumentError('anchor_not_found', `画布上没有元素：${input.element.elementId}`)
        }
        element = {
          elementId: sceneElement.id,
          label: canvasElementLabel(sceneElement),
          revision: item.revision,
        }
      }

      const now = ports.clock.now()
      const comment = newComment(input, now)
      const threadId = deps.newThreadId()
      const thread: AnnotationThread = {
        threadId,
        documentId: item.documentId,
        anchor,
        element,
        anchorStatus: 'exact',
        comments: [comment],
        resolved: false,
        askedAt: null,
        askedSessionId: null,
        createdAt: now,
      }
      await append([{ at: now, projectId, type: 'annotation.added', actor: input.author, payload: { thread } }])
      return { threadId }
    },

    async proposeElements(input) {
      const projection = await snapshot()
      const item = itemOrThrow(projection, input.documentId)
      if (input.threadId !== null) threadOrThrow(projection, input.threadId)
      if (item.kind !== 'canvas') {
        throw new DocumentError('wrong_kind', '按元素建议只能用在画布上')
      }
      if (input.changes.length === 0) throw new DocumentError('no_change', '没有元素修改')
      const scene = parseCanvasScene(item.text)
      if (scene === null) throw new DocumentError('invalid_scene', '画布场景不能解析')
      const check = checkElementChanges(scene, input.changes)
      if (!check.ok) throw new DocumentError(check.error, `元素修改被拒：${check.elementId}`)

      const now = ports.clock.now()
      const suggestionId = deps.newSuggestionId()
      const suggestion: ElementSuggestion = {
        suggestionId,
        documentId: item.documentId,
        threadId: input.threadId,
        changes: input.changes,
        author: input.author,
        rationale: input.rationale,
        status: 'open',
        createdAt: now,
        resolvedAt: null,
      }
      await append([{
        at: now,
        projectId,
        type: 'suggestion.elements_proposed',
        actor: input.author,
        payload: { suggestion },
      }])
      return { suggestionId }
    },

    async confirm(input) {
      const projection = await snapshot()
      const item = itemOrThrow(projection, input.documentId)
      if (input.revision !== item.revision) {
        throw new DocumentError(
          'stale_revision',
          `确认版本是 ${input.revision}，工作项是 ${item.revision}`,
        )
      }
      if (projection.confirmations.get(item.documentId) === item.revision) {
        throw new DocumentError('no_change', `版本 ${item.revision} 已经确认过`)
      }
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'document.confirmed',
        actor: 'user',
        payload: { documentId: item.documentId, revision: item.revision },
      }])
    },

    async convertToCanvas(input) {
      const projection = await snapshot()
      const source = itemOrThrow(projection, input.documentId)
      if (source.kind !== 'diagram') {
        throw new DocumentError('wrong_kind', '只有图表工作项能转为画布')
      }
      if (input.baseRevision !== source.revision) {
        throw new DocumentError('stale_revision', `转换版本是 ${input.baseRevision}，工作项是 ${source.revision}`)
      }
      const scene = parseCanvasScene(input.text)
      if (scene === null) throw new DocumentError('invalid_scene', '画布内容无法解析')

      const items = [...projection.items.values()]
      const ids = new Set(items.map((item) => item.documentId))
      const paths = new Set(items.map((item) => item.path))
      let documentId = `${source.documentId}-canvas`
      for (let n = 2; ids.has(documentId); n += 1) documentId = `${source.documentId}-canvas-${n}`
      const slash = source.path.lastIndexOf('/')
      const dot = source.path.lastIndexOf('.')
      const stem = dot > slash ? source.path.slice(0, dot) : source.path
      let path = `${stem}.excalidraw`
      for (let n = 2; paths.has(path); n += 1) path = `${stem}-${n}.excalidraw`

      const now = ports.clock.now()
      const item: Document = {
        documentId,
        planId: source.planId,
        taskId: source.taskId,
        title: `${source.title}（画布）`,
        path,
        kind: 'canvas',
        text: serializeCanvasScene(scene),
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      await append([{ at: now, projectId, type: 'document.created', actor: 'user', payload: { item } }])
      return { documentId }
    },

    async reviseCanvas(input) {
      const events = await ports.events.read()
      const projection = projectDocuments(EMPTY_DOCUMENTS, events)
      const item = itemOrThrow(projection, input.documentId)
      if (item.kind !== 'canvas') {
        throw new DocumentError('wrong_kind', '只有画布工作项走 reviseCanvas')
      }
      if (input.baseRevision < 1 || input.baseRevision > item.revision) {
        throw new DocumentError(
          'stale_revision',
          `基准版本是 ${input.baseRevision}，工作项是 ${item.revision}`,
        )
      }
      const ours = parseCanvasScene(input.text)
      if (ours === null) throw new DocumentError('invalid_scene', '画布场景不能解析')

      const now = ports.clock.now()
      const revision = item.revision + 1

      if (input.baseRevision === item.revision) {
        const next = serializeCanvasScene(ours)
        if (next === item.text) throw new DocumentError('no_change', '内容没有变化')
        await append([{
          at: now,
          projectId,
          type: 'document.revised',
          actor: 'user',
          payload: { documentId: item.documentId, revision, text: next, source: 'user' },
        }])
        return { revision, mergedFrom: null, conflicts: [] }
      }

      const baseText = textAtRevision(events, item.documentId, input.baseRevision)
      const base = baseText === null ? null : parseCanvasScene(baseText)
      const theirs = parseCanvasScene(item.text)
      if (base === null || theirs === null) {
        throw new DocumentError('invalid_scene', '基准或当前画布场景不能解析')
      }
      const merged = mergeCanvasScenes(base, ours, theirs)
      const next = serializeCanvasScene(merged.scene)
      if (next === item.text) throw new DocumentError('no_change', '内容没有变化')
      await append([{
        at: now,
        projectId,
        type: 'document.revised',
        actor: 'user',
        payload: { documentId: item.documentId, revision, text: next, source: 'user' },
      }])
      return { revision, mergedFrom: input.baseRevision, conflicts: merged.conflicts }
    },
  }
}
