/**
 * The one definition of the plugin's public surface used by the suite.
 *
 * The panel routes and the business tools are pinned here, once, so adding a
 * route or a tool cannot leave one test green and another stale. The lists are
 * built from the contract constants at load time (never copied literals), and
 * the loader hook is registered first so the contracts can be imported from
 * source.
 */
import './ts-hook.mjs'

const contract = await import('../../src/panel/api-contract.ts')
const inbox = await import('../../src/panel/inbox-contract.ts')
const artifact = await import('../../src/panel/artifact-contract.ts')

/** Every panel route in registration order, with its HTTP method. */
export const PANEL_ROUTES = [
  [contract.OVERVIEW_PATH, 'GET'],
  [contract.ACTIVITY_PATH, 'GET'],
  [contract.TOPIC_PATH, 'GET'],
  [contract.RESOLVE_PATH, 'POST'],
  [contract.REOPEN_PATH, 'POST'],
  [contract.ROUTE_MOVE_PATH, 'POST'],
  [contract.AUTHORIZATION_RESOLVE_PATH, 'POST'],
  [inbox.INBOX_PATH, 'GET'],
  [inbox.INBOX_RESOLVE_PATH, 'POST'],
  [inbox.INBOX_OPEN_PATH, 'POST'],
  [artifact.ARTIFACT_LIST_PATH, 'GET'],
  [artifact.ARTIFACT_DETAIL_PATH, 'GET'],
  [artifact.ARTIFACT_FILE_PATH, 'GET'],
  [artifact.ARTIFACT_COMMENTS_PATH, 'GET'],
  [artifact.ARTIFACT_COMMENT_PATH, 'POST'],
  [artifact.ARTIFACT_DISPATCH_RETRY_PATH, 'POST'],
  [artifact.ARTIFACT_COMMENT_RESOLVE_PATH, 'POST'],
  [artifact.ARTIFACT_STATUS_PATH, 'POST'],
  [artifact.ARTIFACT_EDIT_PATH, 'POST'],
  [artifact.ARTIFACT_PRESENCE_PATH, 'POST'],
  [artifact.ARTIFACT_UPLOAD_PATH, 'POST'],
  [artifact.ARTIFACT_ATTACH_PATH, 'POST'],
  [artifact.ARTIFACT_ATTACHMENT_PATH, 'GET'],
  [artifact.ARTIFACT_EVENTS_PATH, 'GET'],
  [artifact.ARTIFACT_OPEN_PATH, 'POST'],
  [artifact.ARTIFACT_REBIND_PATH, 'POST'],
]

/** The panel route paths, in registration order. */
export const PANEL_PATHS = PANEL_ROUTES.map(([path]) => path)

/** The twenty-nine legacy business tools in registration order (Config.superAgent off). */
export const LEGACY_TOOL_ORDER = [
  'cowork_project_init',
  'cowork_project_status',
  'cowork_route',
  'cowork_topic_create',
  'cowork_thread_create',
  'cowork_topic_list',
  'cowork_thread_list',
  'cowork_handoff',
  'cowork_topic_resolve',
  'cowork_topic_report',
  'cowork_decision_propose',
  'cowork_authorization_request',
  'cowork_notices',
  'cowork_user_review_request',
  'cowork_request_question',
  'cowork_request_plan',
  'cowork_work_item_create',
  'cowork_review_request',
  'cowork_review_verdict',
  'cowork_memory_write',
  'cowork_memory_search',
  'cowork_checkout_merge',
  'cowork_artifact_create',
  'cowork_artifact_comments',
  'cowork_artifact_reply',
  'cowork_artifact_attach',
  'cowork_wait',
  'cowork_approval_list',
  'cowork_approval_decide',
]

/** The five plan-layer tools appended when Config.superAgent is on, in TOOL_NAMES order. */
export const PLAN_TOOL_ORDER = [
  'cowork_plan',
  'cowork_plan_submit',
  'cowork_task_report',
  'cowork_message',
  'cowork_document',
]

/** Every business tool in registration order (the public surface, §5.7). */
export const BUSINESS_TOOL_ORDER = [...LEGACY_TOOL_ORDER, ...PLAN_TOOL_ORDER]

/** The business tools as a sorted set (order-insensitive assertions). */
export const BUSINESS_TOOLS = [...BUSINESS_TOOL_ORDER].sort()

/** Which domain module registers which tool, for the ownership tests. */
export const TOOL_DOMAINS = [
  ['src/tools/project.ts', ['cowork_project_init', 'cowork_project_status']],
  ['src/tools/topic.ts', [
    'cowork_topic_create',
    'cowork_thread_create',
    'cowork_topic_list',
    'cowork_thread_list',
    'cowork_handoff',
    'cowork_topic_resolve',
    'cowork_topic_report',
    'cowork_decision_propose',
    'cowork_authorization_request',
    'cowork_notices',
  ]],
  ['src/tools/route.ts', ['cowork_route']],
  ['src/tools/request.ts', [
    'cowork_user_review_request',
    'cowork_request_question',
    'cowork_request_plan',
  ]],
  ['src/tools/memory.ts', ['cowork_memory_write', 'cowork_memory_search']],
  ['src/tools/isolation.ts', ['cowork_work_item_create', 'cowork_checkout_merge']],
  ['src/tools/review.ts', ['cowork_review_request', 'cowork_review_verdict']],
  ['src/tools/artifact.ts', [
    'cowork_artifact_create',
    'cowork_artifact_comments',
    'cowork_artifact_reply',
    'cowork_artifact_attach',
  ]],
  ['src/tools/wait.ts', ['cowork_wait']],
  ['src/tools/approval.ts', ['cowork_approval_list', 'cowork_approval_decide']],
  ['src/tools/plan.ts', ['cowork_plan', 'cowork_plan_submit']],
  ['src/tools/task.ts', ['cowork_task_report']],
  ['src/tools/message.ts', ['cowork_message']],
  ['src/tools/document.ts', ['cowork_document']],
]
