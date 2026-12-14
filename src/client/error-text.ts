/**
 * Chinese copy for the stable error codes the V0.7 panel routes answer with.
 *
 * The route contract (`src/panel/plan-contract.ts`) is shared with the browser
 * bundle so the two sides cannot drift: the server emits one of its codes and
 * the panel maps that code to the copy below. Codes outside the contract keep
 * the server message; when the message is empty the code itself stays visible
 * instead of collapsing to a generic sentence.
 */
import { isPlanPanelErrorCode, type PlanPanelErrorCode } from '../panel/plan-contract.ts'

/** One-line Chinese explanation for every stable V0.7 panel error code. */
const PANEL_ERROR_TEXT: Readonly<Record<PlanPanelErrorCode, string>> = {
  'request/session-required': '缺少会话参数',
  'request/invalid-query': '查询参数不合法',
  'request/invalid-body': '请求内容不合法',
  'request/body-too-large': '请求内容过大',
  'request/content-type': '请求格式不支持',
  'request/origin': '请求来源不被接受',
  'request/unauthenticated': '请先登录宿主',
  'request/forbidden': '没有权限执行这个操作',
  'request/method-not-allowed': '不支持这个请求方法',
  'request/not-found': '接口不存在',
  'session/unknown': '会话不存在',
  'session/cwd-unavailable': '这个会话没有可用的工作目录',
  'session/list-timeout': '读取会话列表超时，请稍后重试',
  'project/not-member': '当前会话不属于这个项目',
  'project/not-initialized': '这个仓库还没有 Cowork 项目',
  unknown_plan: '计划不存在',
  illegal_status: '当前状态不允许这个操作',
  unknown_item: '收件箱条目不存在',
  already_resolved: '这条已经处理过了',
  unknown_action: '不支持这个操作',
  note_required: '需要填写说明',
  illegal_state: '当前状态不允许这个操作',
  approval_gone: '审批请求已经失效',
  unknown_thread: '批注不存在',
  unknown_suggestion: '建议不存在',
  empty_body: '内容不能为空',
  stale_revision: '文档已被改动，请重新选择',
  anchor_not_found: '原文已找不到',
  no_change: '没有改动',
  not_open: '这条建议已处理',
  no_session: '找不到产出这份文档的主题会话',
  wrong_kind: '这种文档不支持这个操作',
  invalid_scene: '画布内容无法解析',
  invalid_element: '元素修改不完整',
  duplicate_element: '同一个元素改了两次',
  stale_element: '元素已被改动，请重新读取',
  bad_attachment: '附件超出限制',
  empty_field: '必填内容不能为空',
  invalid_link: '链接格式不正确',
  duplicate: '内容重复',
  unknown_asset: '资料不存在',
  not_exportable: '这份文档不支持导出',
  unsupported_format: '不支持的导出格式',
  unknown: '内容不存在',
  already_revoked: '这条插话已撤回',
  not_revocable: '这条插话不能撤回',
  empty_text: '内容不能为空',
  doc_not_found: '生成的文档不存在',
  'attachment/invalid': '附件不合法',
  'attachment/too-large': '附件超过 2 MB 上限',
  'attachment/too-many': '每条批注最多 6 个附件',
  'attachment/not-found': '附件不存在',
  internal: '服务器内部错误，请稍后重试',
}

/** Codes a retry can plausibly fix; everything else needs a user decision or a fix. */
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'session/list-timeout',
  'internal',
])

/** The code carried by a thrown value, or null when it carries none. */
function errorCodeOf(reason: unknown): string | null {
  if (typeof reason !== 'object' || reason === null) return null
  const code = (reason as { readonly code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : null
}

/** The server message of a thrown value, or the string itself. */
function errorMessageOf(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  if (typeof reason === 'string') return reason
  if (typeof reason === 'object' && reason !== null) {
    const message = (reason as { readonly message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return ''
}

/** Chinese copy for one error code; an unknown code stays visible after a generic prefix. */
export function panelErrorCodeText(code: string): string {
  return isPlanPanelErrorCode(code) ? PANEL_ERROR_TEXT[code] : `操作失败（${code}）`
}

/** Whether a retry can help with one error code. */
export function panelErrorRetryable(code: string | null): boolean {
  return code !== null && RETRYABLE_CODES.has(code)
}

/**
 * Human copy for any thrown request failure.
 *
 * A contract code becomes its Chinese line. An unknown code keeps the server
 * message with the code appended, so the user still sees what failed without a
 * lookup table every future code would have to extend.
 */
export function panelErrorText(reason: unknown): string {
  const code = errorCodeOf(reason)
  const message = errorMessageOf(reason)
  if (code !== null && isPlanPanelErrorCode(code)) return PANEL_ERROR_TEXT[code]
  if (code !== null) return message === '' ? `操作失败（${code}）` : `${message}（${code}）`
  return message === '' ? '请求失败，请稍后重试。' : message
}

/** Fields of one diagram parse failure, as the viewer renders them. */
export interface DiagramFailureFields {
  readonly message: string
  readonly line: number
  readonly column: number
  readonly snippet: string
}

/**
 * Normalize a diagram render failure.
 *
 * Pele errors carry a source location and snippet; any other thrown failure
 * keeps its message and reports an unknown position instead of hiding it.
 */
export function diagramFailureFields(error: unknown): DiagramFailureFields {
  const message = error instanceof Error ? error.message : String(error)
  const location = typeof error === 'object' && error !== null
    ? error as { readonly line?: unknown; readonly column?: unknown; readonly snippet?: unknown }
    : {}
  const line = typeof location.line === 'number' ? location.line : 0
  if (line === 0) return { message, line: 0, column: 0, snippet: '' }
  return {
    message,
    line,
    column: typeof location.column === 'number' ? location.column : 0,
    snippet: typeof location.snippet === 'string' ? location.snippet : '',
  }
}
