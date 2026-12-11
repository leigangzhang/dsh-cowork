import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ACTIVITY_MAX_BYTES,
  ACTIVITY_MAX_EVENTS,
  handoffRecordProblems,
  normalizeProjectIndexV2,
  projectIndexV1Problems,
  projectIndexV2Problems,
  reviewRecordProblems,
  trimActivityEvents,
} from '../../src/store/schema.ts'

/**
 * Boundary and malformed-record cases for the store schema. The happy paths
 * live in the sibling `store-schema.test.mjs`; this file pins the refusals the
 * store must report for a damaged document instead of healing it.
 */

/** One activity event's serialized size, newline included (the schema's unit). */
const lineBytes = (event) => Buffer.byteLength(JSON.stringify(event), 'utf8') + 1

const CREATED_AT = '2026-11-05T03:04:05.006Z'
const UPDATED_AT = '2026-11-07T09:00:00.000Z'

const threadV1 = (overrides = {}) => ({
  threadId: 'session-a',
  subject: 'wire the store',
  status: 'new',
  cwd: '/repo',
  checkoutPath: null,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  lastHandoffAt: null,
  reviewStatus: null,
  reviewRequestedAt: null,
  reviewedAt: null,
  reviewerSessionId: null,
  latestReviewPath: null,
  ...overrides,
})

const topicV2 = (overrides = {}) => ({
  topicId: 'topic-a',
  title: 'wire the store',
  status: 'active',
  awaitingReview: false,
  blocked: false,
  blockedReason: null,
  blockedFromStatus: null,
  blockedAt: null,
  authorization: null,
  scope: '',
  ownedPaths: [],
  aliases: [],
  digest: '',
  cwd: '/repo',
  legacyCheckoutPath: null,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  lastActiveAt: UPDATED_AT,
  lastDeliveryConfirmedAt: null,
  resolvedAt: null,
  resolvedBy: null,
  latestReviewRequestId: null,
  reviewStatus: null,
  reviewerSessionId: null,
  ...overrides,
})

const workItemV2 = (overrides = {}) => ({
  workItemId: 'work-1',
  topicId: 'topic-a',
  path: '/repo/.dsh-cowork/workitems/work-1',
  branch: 'cowork/work-1',
  baseCommit: 'abc123',
  headCommit: null,
  status: 'active',
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  ...overrides,
})

const indexV2 = (topics = [topicV2()], overrides = {}) => ({
  version: 2,
  projectId: 'project-1',
  masterSessionId: 'session-master',
  createdAt: CREATED_AT,
  topics,
  workItems: [],
  ...overrides,
})

const handoffRecord = (overrides = {}) => ({
  version: 1,
  threadId: 'session-a',
  masterSessionId: 'session-master',
  status: 'awaiting_review',
  subject: 'wire the store',
  summary: 'implemented the store',
  decisions: [],
  changedPaths: [],
  artifacts: [],
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  openIssues: [],
  nextStep: null,
  createdAt: CREATED_AT,
  deliveredAt: null,
  ...overrides,
})

const reviewRecord = (overrides = {}) => ({
  version: 1,
  threadId: 'session-a',
  reviewerSessionId: 'session-reviewer',
  verdict: 'needs_revision',
  summary: 'one fix before merge',
  findings: [{ id: 'F1', severity: 'high', problem: 'p', requiredFix: 'f' }],
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  createdAt: CREATED_AT,
  ...overrides,
})

test('a v1 index and its threads refuse non-object rows and broken envelope fields', () => {
  assert.deepEqual(projectIndexV1Problems([]), ['index must be a JSON object'])
  assert.deepEqual(
    projectIndexV1Problems({ version: 1, projectId: 'p', masterSessionId: 'm', createdAt: 'later', threads: ['x'] }),
    [
      'index.createdAt must be an ISO 8601 timestamp',
      'index.threads[0] must be an object',
    ],
  )
  assert.deepEqual(
    projectIndexV1Problems({ version: 1, projectId: 'p', masterSessionId: 'm', createdAt: CREATED_AT, threads: [threadV1({ cwd: '' })] }),
    ['index.threads[0].cwd must be a non-empty string'],
  )
  assert.deepEqual(
    projectIndexV1Problems({ version: 1, projectId: 'p', masterSessionId: 'm', createdAt: CREATED_AT, threads: [threadV1({ createdAt: 'later', updatedAt: 'sooner' })] }),
    [
      'index.threads[0].createdAt must be an ISO 8601 timestamp',
      'index.threads[0].updatedAt must be an ISO 8601 timestamp',
    ],
  )
})

test('normalizing a v2 topic derives the block flag and its restore status from the reason', () => {
  const handoff = normalizeProjectIndexV2(indexV2([topicV2({ blocked: true })]))
  assert.equal(handoff.topics[0].blocked, true)
  assert.equal(handoff.topics[0].blockedReason, 'handoff')
  assert.equal(handoff.topics[0].blockedFromStatus, 'active')

  const idle = normalizeProjectIndexV2(indexV2([topicV2({ status: 'idle', blockedReason: 'handoff' })]))
  assert.equal(idle.topics[0].blockedFromStatus, 'idle')

  // A declared reason wins even when the stored flag says false: the flag
  // always follows the reason a damaged document cannot contradict.
  const declared = normalizeProjectIndexV2(indexV2([topicV2({ blocked: false, blockedReason: 'handoff' })]))
  assert.equal(declared.topics[0].blocked, true)

  // A non-boolean flag is passed through so validation fails closed.
  const damaged = normalizeProjectIndexV2(indexV2([topicV2({ blocked: 'yes' })]))
  assert.equal(damaged.topics[0].blocked, 'yes')
})

test('the v2 index refuses non-object topics, authorizations and work items', () => {
  assert.deepEqual(
    projectIndexV2Problems(indexV2(['not-a-topic'])).slice(0, 1),
    ['index.topics[0] must be an object'],
  )
  assert.ok(
    projectIndexV2Problems(indexV2([topicV2({ authorization: 'pending' })])).includes(
      'index.topics[0].authorization must be an object',
    ),
  )
  assert.ok(
    projectIndexV2Problems(indexV2([topicV2()], { workItems: ['not-an-item'] })).includes(
      'index.workItems[0] must be an object',
    ),
  )
  assert.deepEqual(
    projectIndexV2Problems(indexV2([], { workItems: [workItemV2({ topicId: '', path: '', branch: '', createdAt: 'later', updatedAt: 'sooner' })] })),
    [
      'index.workItems[0].topicId must be a non-empty string',
      'index.workItems[0].path must be a non-empty string',
      'index.workItems[0].branch must be a non-empty string',
      'index.workItems[0].createdAt must be an ISO 8601 timestamp',
      'index.workItems[0].updatedAt must be an ISO 8601 timestamp',
    ],
  )
})

test('a handoff record reports every broken envelope field', () => {
  assert.deepEqual(handoffRecordProblems(handoffRecord({ version: 2 })), ['handoff.version must be 1'])
  assert.deepEqual(handoffRecordProblems(handoffRecord({ threadId: '' })), ['handoff.threadId must be a non-empty string'])
  assert.deepEqual(handoffRecordProblems(handoffRecord({ status: 'new' })), [
    'handoff.status must be one of awaiting_review|blocked|done',
  ])
  assert.deepEqual(handoffRecordProblems(handoffRecord({ subject: '', summary: '' })), [
    'handoff.subject must be a non-empty string',
    'handoff.summary must be a non-empty string',
  ])
  assert.deepEqual(handoffRecordProblems(handoffRecord({ decisions: 'none' })), [
    'handoff.decisions must be an array of strings',
  ])
  assert.deepEqual(handoffRecordProblems(handoffRecord({ createdAt: 'later' })), [
    'handoff.createdAt must be an ISO 8601 timestamp',
  ])
})

test('a handoff verification row reports each invalid field', () => {
  assert.deepEqual(
    handoffRecordProblems(handoffRecord({
      verification: [{ command: '', exitCode: 1.5, evidence: 7 }],
    })),
    [
      'handoff.verification[0].command must be a non-empty string',
      'handoff.verification[0].exitCode must be an integer',
      'handoff.verification[0].evidence must be a string',
    ],
  )
})

test('a review record reports every broken envelope field', () => {
  assert.deepEqual(reviewRecordProblems(reviewRecord({ version: 2 })), ['review.version must be 1'])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ threadId: '' })), [
    'review.threadId must be a non-empty string',
  ])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ reviewerSessionId: '' })), [
    'review.reviewerSessionId must be a non-empty string',
  ])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ verdict: 'maybe' })), [
    'review.verdict must be one of pass|needs_revision|reject',
  ])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ summary: '' })), [
    'review.summary must be a non-empty string',
  ])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ findings: null })), [
    'review.findings must be an array',
  ])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ findings: [] })), [
    'review.findings must not be empty for needs_revision',
  ])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ verification: null })), [
    'review.verification must be an array',
  ])
  assert.deepEqual(reviewRecordProblems(reviewRecord({ createdAt: 'later' })), [
    'review.createdAt must be an ISO 8601 timestamp',
  ])
})

test('a review finding and verification row report each invalid field', () => {
  assert.deepEqual(
    reviewRecordProblems(reviewRecord({
      findings: [{ id: '', severity: 'urgent', problem: 'p', requiredFix: 'f', line: 0 }],
    })),
    [
      'review.findings[0].id must be a non-empty string',
      'review.findings[0].severity must be one of blocker|high|medium|low',
      'review.findings[0].line must be a positive integer when present',
    ],
  )
  assert.deepEqual(
    reviewRecordProblems(reviewRecord({
      verification: [{ command: '', exitCode: 1.5, evidence: 7 }],
    })),
    [
      'review.verification[0].command must be a non-empty string',
      'review.verification[0].exitCode must be an integer',
      'review.verification[0].evidence must be a string',
    ],
  )
})

test('the activity trim keeps exactly the event and byte bounds', () => {
  /** One activity event with a fixed summary body. */
  const event = (index) => ({
    eventId: `event-${index}`,
    time: UPDATED_AT,
    type: 'topic-created',
    topicId: null,
    summary: 's',
    details: {},
  })
  const exactEvents = Array.from({ length: ACTIVITY_MAX_EVENTS }, (_, index) => event(index))
  assert.equal(trimActivityEvents(exactEvents).length, ACTIVITY_MAX_EVENTS)
  assert.equal(trimActivityEvents([event(0), ...exactEvents]).length, ACTIVITY_MAX_EVENTS)

  const base = event(0)
  const padding = 'x'.repeat(ACTIVITY_MAX_BYTES - (lineBytes(base) - 1))
  const exactBytes = { ...base, summary: padding }
  assert.equal(lineBytes(exactBytes), ACTIVITY_MAX_BYTES)
  assert.equal(trimActivityEvents([exactBytes]).length, 1)
  assert.deepEqual(trimActivityEvents([{ ...exactBytes, summary: `${padding}x` }]), [])
})
