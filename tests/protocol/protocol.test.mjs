/**
 * The frozen V0.7 protocol surface.
 *
 * The protocol is the wire contract shared by the host and the browser panel.
 * It migrated verbatim from the lab freeze (`freeze/v0.7` @ `ad1531a`), so this
 * test pins the two things a type checker would not catch on its own: the set
 * of runtime exports and the constant values other layers act on. A new export
 * or a changed limit is a protocol change, not a refactor.
 *
 * The module graph is loaded through `ts-hook.mjs`, which is also why the test
 * owns the line coverage of every `src/protocol/` file.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const protocol = await import('../../src/protocol/index.ts')

/** Every runtime export of the frozen package; type exports do not exist at runtime. */
const RUNTIME_EXPORTS = [
  'ACTIVITY_CATEGORIES',
  'ANCHOR_CONTEXT_CHARS',
  'ANCHOR_STATUSES',
  'APPROVAL_DECISIONS',
  'ASSIGNMENT_STATES',
  'AUTONOMY_LEVELS',
  'COMMENT_ATTACHMENT_MAX_BYTES',
  'COMMENT_ATTACHMENT_MAX_COUNT',
  'COWORK_MESSAGE_KINDS',
  'DECISION_CLASSES',
  'DECISION_STATUSES',
  'DEFAULT_BUDGETS',
  'DEFAULT_RUN_PARAMS',
  'DOCUMENT_ELEMENT_CHANGES_MAX',
  'DOCUMENT_KINDS',
  'DOCUMENT_STAGES',
  'DOCUMENT_SUGGEST_MAX',
  'DOCUMENT_TOOL_ERRORS',
  'DOWNLINK_KINDS',
  'EVENT_TYPES',
  'EXPORT_FORMATS',
  'FEATURE_STATUSES',
  'GATE_STATES',
  'GENERATED_DOC_KINDS',
  'INBOX_KINDS',
  'INTERJECTION_KINDS',
  'LANE_SEGMENT_KINDS',
  'MESSAGE_BODY_MAX_CHARS',
  'MESSAGE_KINDS',
  'MESSAGE_PRIORITIES',
  'MODEL_PROFILE_DEFAULT',
  'NOTIFICATION_KINDS',
  'PANEL_HEARTBEAT_SECONDS',
  'PANEL_STREAM_NAME',
  'PATCH_APPROVAL_REASONS',
  'PATCH_PROPOSAL_STATUSES',
  'PLAN_APPROVAL_MODES',
  'PLAN_MAX_TASKS',
  'PLAN_STATUSES',
  'PLAN_TRANSITIONS',
  'POLICY_SOURCE_KINDS',
  'PROTOCOL_VERSION',
  'REVIEW_POLICIES',
  'REVIEW_VERDICTS',
  'REVISION_SOURCES',
  'ROLES',
  'ROUTER_EFFORTS',
  'SESSION_RULES',
  'SESSION_STATES',
  'SIZE_ESTIMATE_MINUTES',
  'STUDIO_ASSET_ROLES',
  'STUDIO_ASSET_SOURCES',
  'STUDIO_CATEGORIES',
  'SUGGESTION_STATUSES',
  'TASK_ACTIVE_STATUSES',
  'TASK_EXCEPTION_STATUSES',
  'TASK_MAIN_STATUSES',
  'TASK_REPORT_KINDS',
  'TASK_RISKS',
  'TASK_SIZES',
  'TASK_STATUSES',
  'TASK_TERMINAL_STATUSES',
  'TASK_TRANSITIONS',
  'TASK_TRANSITION_CAUSES',
  'TIMELINE_SPAN_KINDS',
  'TIMER_KINDS',
  'TOOL_ACCESS',
  'TOOL_NAMES',
  'TOPIC_GROUPS',
  'UPLINK_KINDS',
  'VERBATIM_USER_MARK',
  'WATCHDOG_ACTIONS',
  'WATCHDOG_SIGNALS',
]

test('the runtime surface is the frozen protocol surface', () => {
  assert.deepEqual(Object.keys(protocol).sort(), [...RUNTIME_EXPORTS].sort())
})

test('the protocol version is frozen at 2.0.0', () => {
  assert.equal(protocol.PROTOCOL_VERSION, '2.0.0')
  assert.equal(Object.isFrozen(protocol.DEFAULT_RUN_PARAMS), true)
  assert.equal(Object.isFrozen(protocol.DEFAULT_BUDGETS), true)
})

test('the plan and task state machines cover every declared status', () => {
  assert.deepEqual(Object.keys(protocol.PLAN_TRANSITIONS).sort(), [...protocol.PLAN_STATUSES].sort())
  for (const [from, targets] of Object.entries(protocol.PLAN_TRANSITIONS)) {
    assert.ok(protocol.PLAN_STATUSES.includes(from))
    for (const target of targets) assert.ok(protocol.PLAN_STATUSES.includes(target))
  }
  assert.deepEqual(protocol.PLAN_TRANSITIONS.done, [])
  assert.deepEqual(protocol.PLAN_TRANSITIONS.cancelled, [])

  assert.deepEqual(Object.keys(protocol.TASK_TRANSITIONS).sort(), [...protocol.TASK_STATUSES].sort())
  for (const [from, targets] of Object.entries(protocol.TASK_TRANSITIONS)) {
    assert.ok(protocol.TASK_STATUSES.includes(from))
    for (const target of targets) assert.ok(protocol.TASK_STATUSES.includes(target))
  }
  assert.deepEqual(protocol.TASK_TRANSITIONS.done, [])
  assert.deepEqual(protocol.TASK_TRANSITIONS.cancelled, [])
  assert.deepEqual(
    [...protocol.TASK_MAIN_STATUSES, ...protocol.TASK_EXCEPTION_STATUSES],
    [...protocol.TASK_STATUSES],
  )
  for (const status of [...protocol.TASK_ACTIVE_STATUSES, ...protocol.TASK_TERMINAL_STATUSES]) {
    assert.ok(protocol.TASK_STATUSES.includes(status), `${status} is not a task status`)
  }
})

test('the event and tool catalogs are the declared ones', () => {
  assert.equal(new Set(protocol.EVENT_TYPES).size, protocol.EVENT_TYPES.length)
  assert.deepEqual(Object.keys(protocol.TOOL_ACCESS).sort(), [...protocol.TOOL_NAMES].sort())
  for (const [tool, access] of Object.entries(protocol.TOOL_ACCESS)) {
    assert.ok(protocol.TOOL_NAMES.includes(tool))
    assert.ok(Array.isArray(access.roles) && access.roles.length > 0)
    assert.ok(Number.isInteger(access.maxDepth) && access.maxDepth >= 0)
  }
  assert.equal(protocol.PANEL_STREAM_NAME, 'cowork.plan.events')
  assert.ok(protocol.GENERATED_DOC_KINDS.includes('handoff'))
  assert.ok(protocol.INBOX_KINDS.includes('approval'))
  assert.deepEqual(protocol.APPROVAL_DECISIONS, ['allow_once', 'reject'])
})

test('every enum and vocabulary is a non-empty unique list', () => {
  for (const name of RUNTIME_EXPORTS) {
    const value = protocol[name]
    if (!Array.isArray(value)) continue
    assert.ok(value.length > 0, `${name} is empty`)
    assert.equal(new Set(value).size, value.length, `${name} repeats a value`)
  }
})

test('limits and defaults keep their frozen values', () => {
  assert.equal(protocol.MESSAGE_BODY_MAX_CHARS, 2000)
  assert.equal(protocol.ANCHOR_CONTEXT_CHARS, 32)
  assert.equal(protocol.COMMENT_ATTACHMENT_MAX_COUNT, 6)
  assert.equal(protocol.COMMENT_ATTACHMENT_MAX_BYTES, 2 * 1024 * 1024)
  assert.equal(protocol.PANEL_HEARTBEAT_SECONDS, 15)
  assert.equal(protocol.DOCUMENT_SUGGEST_MAX, 20)
  assert.equal(protocol.DOCUMENT_ELEMENT_CHANGES_MAX, 50)
  assert.equal(protocol.PLAN_MAX_TASKS, 40)
  assert.equal(protocol.VERBATIM_USER_MARK, '【用户原话转发】')
  assert.equal(protocol.MODEL_PROFILE_DEFAULT, 'default')
  assert.deepEqual(protocol.SIZE_ESTIMATE_MINUTES, { S: 30, M: 90, L: 240 })
  assert.deepEqual(protocol.DEFAULT_BUDGETS, {
    maxReplans: 5,
    maxStallsPerTask: 3,
    maxResetsPerTask: 2,
    tokens: null,
    wallClockMinutes: null,
  })
  assert.equal(protocol.DEFAULT_RUN_PARAMS.maxActiveTopics, 3)
  assert.equal(protocol.DEFAULT_RUN_PARAMS.utcOffsetMinutes, 480)
  assert.equal(protocol.DEFAULT_RUN_PARAMS.autonomy, 'manual')
  assert.equal(protocol.DEFAULT_RUN_PARAMS.watchdogTickSeconds, 60)
  assert.deepEqual(protocol.DEFAULT_RUN_PARAMS.rotation, { softTokens: 350_000, hardTokens: 500_000 })
})
