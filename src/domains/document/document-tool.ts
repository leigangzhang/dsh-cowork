/**
 * cowork_document 的处理（P5）：主题对工作项提交建议、回复批注。规则以 tests/domains/document/document-tool.test.mjs 为准。
 * 写入全部经 document.ts 的 DocumentCommands（propose、reply），author 一律 'topic'；本模块只做门禁、权限和结果汇总。
 *
 * handleDocumentTool(caller, params, deps)：
 * 0. 门禁：caller.role 不在 TOOL_ACCESS.cowork_document.roles 或 delegationDepth 超过 maxDepth →
 *    { ok: false, results: [], summary: '无权调用 cowork_document' }，不读不写。
 * 1. 权限（mayEdit）：主题能操作工作项 W，当且仅当下列之一成立：
 *    a. W.taskId 非 null，计划投影里有这个任务，任务的 Feature 的 topicId 等于 caller.topicId（caller.topicId 非 null）；
 *    b. W 上有批注的 askedSessionId 等于 caller.sessionId（用户在这份文档上点过「让主题修改」并投给了这个会话；
 *       覆盖任务已完成后再批注、以及手动打开、没有任务的文档）。
 * 2. suggest { documentId, suggestions }（按此顺序检查，命中即返回，不写事件）：
 *    - 工作项不存在 → 每条建议一项 { index, id: null, error: 'unknown_item' }，summary `工作项不存在：<documentId>`。
 *    - 没有权限 → 每条 not_permitted，summary `无权修改工作项 <documentId>`。
 *    - suggestions 为空 → results []，summary `没有建议`。
 *    - 超过 DOCUMENT_SUGGEST_MAX 条 → 每条 too_many，summary `一次最多 ${DOCUMENT_SUGGEST_MAX} 条建议`。
 *    以上 ok 都是 false。
 *    否则按顺序逐条 commands.propose({ documentId, anchor, replacement, author: 'topic', threadId, rationale })：
 *    成功 → { index, id: suggestionId, error: null }；抛 DocumentError → { index, id: null, error: code }（code 不在
 *    DOCUMENT_TOOL_ERRORS 里的原样抛出）；其他错误原样抛出。每条单独写事件，前面成功的不回滚。
 *    ok = 全部成功。summary：全部成功 `已提交 <n> 条建议，等用户在修订视图里处理。`；
 *    否则 `已提交 <成功数> 条，<失败数> 条被拒：` 后接每条被拒的 `#<index> <error>`，用「、」连接。
 * 3. reply { threadId, body }：
 *    - 批注不存在 → results [{ index: 0, id: null, error: 'unknown_thread' }]，summary `批注不存在：<threadId>`。
 *    - 对批注所在工作项没有权限 → not_permitted，summary `无权回复批注 <threadId>`。
 *    - commands.reply({ threadId, body, author: 'topic' })：成功 → ok true，[{ index: 0, id: commentId, error: null }]，summary `已回复`；
 *      DocumentError → ok false，error = code，summary `回复被拒：<code>`。
 * 4. 所有 summary 超过 600 字符时截到 599 个字符再加「…」。
 *
 * 5. P6 suggest_elements { documentId, changes, rationale, threadId }（规则以 tests/domains/document/document-tool-elements.test.mjs 为准，
 *    模块 document-tool-elements），结果一项（index 0），按此顺序检查，命中即返回、不写事件：
 *    - 工作项不存在 → unknown_item，summary `工作项不存在：<documentId>`；
 *    - 没有权限（同第 1 条）→ not_permitted，summary `无权修改工作项 <documentId>`；
 *    - changes 超过 DOCUMENT_ELEMENT_CHANGES_MAX 处 → too_many，summary `一次最多 ${DOCUMENT_ELEMENT_CHANGES_MAX} 处元素修改`；
 *    以上 ok 都是 false。否则 commands.proposeElements({ documentId, changes, author: 'topic', threadId, rationale })：
 *    成功 → ok true，[{ index: 0, id: suggestionId, error: null }]，summary `已提交按元素建议（<changes 数> 处修改），等用户在画布上处理。`；
 *    DocumentError → ok false，error = code（不在 DOCUMENT_TOOL_ERRORS 里的原样抛出），summary `建议被拒：<code>`；其他错误原样抛出。
 *    suggest 对画布工作项：propose 抛 wrong_kind，按第 2 条照常逐条记 wrong_kind。
 *
 * 读投影：deps.documents() 给工作项投影，deps.plans() 给计划投影（找任务与 Feature）。
 */
import {
  TOOL_ACCESS,
  DOCUMENT_ELEMENT_CHANGES_MAX,
  DOCUMENT_SUGGEST_MAX,
  DOCUMENT_TOOL_ERRORS,
  type CoworkDocumentParams,
  type CoworkDocumentResult,
  type ToolCaller,
  type Document,
  type DocumentToolError,
} from '../../protocol/index.js'
import type { Projection } from '../plan/plan-projection.js'
import {
  DocumentError,
  type DocumentCommands,
  type DocumentErrorCode,
  type DocumentProjection,
} from './document.js'

export interface DocumentToolDeps {
  readonly commands: Pick<DocumentCommands, 'propose' | 'reply' | 'proposeElements'>
  readonly documents: () => Promise<DocumentProjection>
  readonly plans: () => Promise<Projection>
}

type ResultItem = CoworkDocumentResult['results'][number]
type SuggestParams = Extract<CoworkDocumentParams, { readonly action: 'suggest' }>
type ReplyParams = Extract<CoworkDocumentParams, { readonly action: 'reply' }>
type SuggestElementsParams = Extract<CoworkDocumentParams, { readonly action: 'suggest_elements' }>
/** not_permitted / too_many 由本模块产出，不会来自 DocumentError。 */
type DocumentToolErrorCode = Extract<DocumentToolError, DocumentErrorCode>

const SUMMARY_MAX_CHARS = 600
const TOOL_ERRORS: ReadonlySet<string> = new Set(DOCUMENT_TOOL_ERRORS)

function limitSummary(summary: string): string {
  return summary.length > SUMMARY_MAX_CHARS ? `${summary.slice(0, SUMMARY_MAX_CHARS - 1)}…` : summary
}

function result(ok: boolean, results: readonly ResultItem[], summary: string): CoworkDocumentResult {
  return { ok, results, summary: limitSummary(summary) }
}

function isToolErrorCode(code: DocumentErrorCode): code is DocumentToolErrorCode {
  return TOOL_ERRORS.has(code)
}

/** 主题能操作这个工作项：任务所属 Feature 绑定到本主题，或有批注被投给了本会话。 */
function mayEdit(
  caller: ToolCaller,
  item: Document,
  documents: DocumentProjection,
  plans: Projection,
): boolean {
  if (item.taskId !== null) {
    const task = plans.tasks.get(item.taskId)
    const feature = task === undefined ? undefined : plans.features.get(task.featureId)
    if (caller.topicId !== null && feature !== undefined && feature.topicId === caller.topicId) return true
  }
  for (const thread of documents.threads.values()) {
    if (thread.documentId === item.documentId && thread.askedSessionId === caller.sessionId) return true
  }
  return false
}

async function suggest(
  caller: ToolCaller,
  params: SuggestParams,
  deps: DocumentToolDeps,
): Promise<CoworkDocumentResult> {
  const documents = await deps.documents()
  const item = documents.items.get(params.documentId)
  if (item === undefined) {
    return result(
      false,
      params.suggestions.map((_, index) => ({ index, id: null, error: 'unknown_item' as const })),
      `工作项不存在：${params.documentId}`,
    )
  }

  const plans = await deps.plans()
  if (!mayEdit(caller, item, documents, plans)) {
    return result(
      false,
      params.suggestions.map((_, index) => ({ index, id: null, error: 'not_permitted' as const })),
      `无权修改工作项 ${params.documentId}`,
    )
  }
  if (params.suggestions.length === 0) return result(false, [], '没有建议')
  if (params.suggestions.length > DOCUMENT_SUGGEST_MAX) {
    return result(
      false,
      params.suggestions.map((_, index) => ({ index, id: null, error: 'too_many' as const })),
      `一次最多 ${DOCUMENT_SUGGEST_MAX} 条建议`,
    )
  }

  const results: ResultItem[] = []
  for (const [index, suggestion] of params.suggestions.entries()) {
    try {
      const { suggestionId } = await deps.commands.propose({
        documentId: params.documentId,
        anchor: suggestion.anchor,
        replacement: suggestion.replacement,
        author: 'topic',
        threadId: suggestion.threadId,
        rationale: suggestion.rationale,
      })
      results.push({ index, id: suggestionId, error: null })
    } catch (error) {
      if (!(error instanceof DocumentError) || !isToolErrorCode(error.code)) throw error
      results.push({ index, id: null, error: error.code })
    }
  }

  const rejected = results.filter((item) => item.error !== null)
  if (rejected.length === 0) {
    return result(true, results, `已提交 ${results.length} 条建议，等用户在修订视图里处理。`)
  }
  const details = rejected.map((item) => `#${item.index} ${item.error}`).join('、')
  return result(false, results, `已提交 ${results.length - rejected.length} 条，${rejected.length} 条被拒：${details}`)
}

async function reply(
  caller: ToolCaller,
  params: ReplyParams,
  deps: DocumentToolDeps,
): Promise<CoworkDocumentResult> {
  const documents = await deps.documents()
  const thread = documents.threads.get(params.threadId)
  if (thread === undefined) {
    return result(false, [{ index: 0, id: null, error: 'unknown_thread' }], `批注不存在：${params.threadId}`)
  }

  const item = documents.items.get(thread.documentId)
  const plans = await deps.plans()
  if (item === undefined || !mayEdit(caller, item, documents, plans)) {
    return result(false, [{ index: 0, id: null, error: 'not_permitted' }], `无权回复批注 ${params.threadId}`)
  }

  try {
    const { commentId } = await deps.commands.reply({ threadId: params.threadId, body: params.body, author: 'topic' })
    return result(true, [{ index: 0, id: commentId, error: null }], '已回复')
  } catch (error) {
    if (!(error instanceof DocumentError) || !isToolErrorCode(error.code)) throw error
    return result(false, [{ index: 0, id: null, error: error.code }], `回复被拒：${error.code}`)
  }
}

async function suggestElements(
  caller: ToolCaller,
  params: SuggestElementsParams,
  deps: DocumentToolDeps,
): Promise<CoworkDocumentResult> {
  const documents = await deps.documents()
  const item = documents.items.get(params.documentId)
  if (item === undefined) {
    return result(false, [{ index: 0, id: null, error: 'unknown_item' }], `工作项不存在：${params.documentId}`)
  }

  const plans = await deps.plans()
  if (!mayEdit(caller, item, documents, plans)) {
    return result(false, [{ index: 0, id: null, error: 'not_permitted' }], `无权修改工作项 ${params.documentId}`)
  }
  if (params.changes.length > DOCUMENT_ELEMENT_CHANGES_MAX) {
    return result(
      false,
      [{ index: 0, id: null, error: 'too_many' }],
      `一次最多 ${DOCUMENT_ELEMENT_CHANGES_MAX} 处元素修改`,
    )
  }

  try {
    const { suggestionId } = await deps.commands.proposeElements({
      documentId: params.documentId,
      changes: params.changes,
      author: 'topic',
      threadId: params.threadId,
      rationale: params.rationale,
    })
    return result(true, [{ index: 0, id: suggestionId, error: null }], `已提交按元素建议（${params.changes.length} 处修改），等用户在画布上处理。`)
  } catch (error) {
    if (!(error instanceof DocumentError) || !isToolErrorCode(error.code)) throw error
    return result(false, [{ index: 0, id: null, error: error.code }], `建议被拒：${error.code}`)
  }
}

export async function handleDocumentTool(
  caller: ToolCaller,
  params: CoworkDocumentParams,
  deps: DocumentToolDeps,
): Promise<CoworkDocumentResult> {
  const access = TOOL_ACCESS.cowork_document
  if (!access.roles.includes(caller.role) || caller.delegationDepth > access.maxDepth) {
    return result(false, [], '无权调用 cowork_document')
  }
  switch (params.action) {
    case 'suggest':
      return suggest(caller, params, deps)
    case 'reply':
      return reply(caller, params, deps)
    case 'suggest_elements':
      return suggestElements(caller, params, deps)
  }
}
