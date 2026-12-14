/**
 * Wire contract for the V0.7 plan/document panel routes (PLAN-V0.7 L10).
 *
 * The route table itself is the frozen `PanelRoutes` interface in
 * `src/protocol/panel.ts`; this leaf owns the HTTP prefix those routes are
 * mounted under, the stable error codes the routes emit, and their HTTP
 * statuses. It imports nothing runtime-side so the browser bundle can map the
 * same codes to Chinese text without pulling host modules into `src/client/`.
 */

/** Plugin webserver prefix for the plan/document routes (`PanelRoutes` paths are relative to it). */
export const PLAN_PANEL_PREFIX = '/api/cowork'

/**
 * The latency budget for establishing a panel stream, serving a snapshot and
 * resuming from a seq (R11): 2 seconds. The route layer measures its own
 * handshake against this number in tests; the browser degrades to polling when
 * the stream fails.
 */
export const PLAN_PANEL_REQUEST_BUDGET_MS = 2000

/** Stable error codes the V0.7 panel routes answer with. */
export const PLAN_PANEL_ERROR_CODES = [
  'request/session-required',
  'request/invalid-query',
  'request/invalid-body',
  'request/body-too-large',
  'request/content-type',
  'request/origin',
  'request/unauthenticated',
  'request/forbidden',
  'request/method-not-allowed',
  'request/not-found',
  'session/unknown',
  'session/cwd-unavailable',
  'session/list-timeout',
  'project/not-member',
  'project/not-initialized',
  'unknown_plan',
  'illegal_status',
  'unknown_item',
  'already_resolved',
  'unknown_action',
  'note_required',
  'illegal_state',
  'approval_gone',
  'unknown_thread',
  'unknown_suggestion',
  'empty_body',
  'stale_revision',
  'anchor_not_found',
  'no_change',
  'not_open',
  'no_session',
  'wrong_kind',
  'invalid_scene',
  'invalid_element',
  'duplicate_element',
  'stale_element',
  'bad_attachment',
  'empty_field',
  'invalid_link',
  'duplicate',
  'unknown_asset',
  'not_exportable',
  'unsupported_format',
  'unknown',
  'already_revoked',
  'not_revocable',
  'empty_text',
  'doc_not_found',
  'attachment/invalid',
  'attachment/too-large',
  'attachment/too-many',
  'attachment/not-found',
  'internal',
] as const

export type PlanPanelErrorCode = (typeof PLAN_PANEL_ERROR_CODES)[number]

/** HTTP status per stable error code; typed as a complete record. */
export const PLAN_PANEL_ERROR_STATUS: Readonly<Record<PlanPanelErrorCode, number>> = {
  'request/session-required': 400,
  'request/invalid-query': 400,
  'request/invalid-body': 400,
  'request/body-too-large': 413,
  'request/content-type': 415,
  'request/origin': 403,
  'request/unauthenticated': 401,
  'request/forbidden': 403,
  'request/method-not-allowed': 405,
  'request/not-found': 404,
  'session/unknown': 403,
  'session/cwd-unavailable': 403,
  'session/list-timeout': 504,
  'project/not-member': 403,
  'project/not-initialized': 404,
  unknown_plan: 404,
  illegal_status: 409,
  unknown_item: 404,
  already_resolved: 409,
  unknown_action: 400,
  note_required: 400,
  illegal_state: 409,
  approval_gone: 409,
  unknown_thread: 404,
  unknown_suggestion: 404,
  empty_body: 400,
  stale_revision: 409,
  anchor_not_found: 400,
  no_change: 409,
  not_open: 409,
  no_session: 409,
  wrong_kind: 400,
  invalid_scene: 400,
  invalid_element: 400,
  duplicate_element: 400,
  stale_element: 409,
  bad_attachment: 400,
  empty_field: 400,
  invalid_link: 400,
  duplicate: 409,
  unknown_asset: 404,
  not_exportable: 400,
  unsupported_format: 400,
  unknown: 404,
  already_revoked: 409,
  not_revocable: 409,
  empty_text: 400,
  doc_not_found: 404,
  'attachment/invalid': 400,
  'attachment/too-large': 413,
  'attachment/too-many': 400,
  'attachment/not-found': 404,
  internal: 500,
}

/** Whether a string is one of the stable V0.7 panel error codes. */
export function isPlanPanelErrorCode(value: unknown): value is PlanPanelErrorCode {
  return typeof value === 'string' && (PLAN_PANEL_ERROR_CODES as readonly string[]).includes(value)
}

/** HTTP status of one stable V0.7 panel error code; unknown codes are a server error. */
export function planPanelErrorStatus(code: PlanPanelErrorCode): number {
  return PLAN_PANEL_ERROR_STATUS[code]
}
