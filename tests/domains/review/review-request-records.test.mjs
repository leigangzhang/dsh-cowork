import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  REVIEW_CHANGED_PATHS_MAX,
  REVIEW_SUMMARY_MAX_CHARS,
  REVIEW_VERIFICATION_MAX_ROWS,
  buildReviewRequestRecord,
  reviewRequestRecordProblems,
  validateReviewRequestInput,
} = await import('../../../src/domains/review/review-request.ts')

/**
 * The stored review-request document must refuse every damaged field by name
 * instead of repairing it. The sibling `review-request-model.test.mjs` covers
 * the happy round trip and a refusal per shape; this file pins the exact
 * problem list so a dropped validator cannot hide behind another field's error.
 */

const REPO = '/repo/project'
const WORK_ITEM_PATH = '/repo/project/.dsh-cowork/workitems/wi-1'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const REQUESTED_AT = new Date('2026-11-08T00:00:00.000Z')
const REVIEWED_AT = '2026-11-08T01:00:00.000Z'

/** The trusted scope the tool derives from the index and git, never the model. */
const requestScope = (overrides = {}) => ({
  topicId: 'session-topic',
  workItemId: 'wi-1',
  repoPath: REPO,
  workItemPath: WORK_ITEM_PATH,
  branch: 'cowork/wi-1',
  changedPaths: ['src/domains/review/review-request.ts'],
  ...overrides,
})

/** The validated draft every record fixture starts from. */
function draft() {
  const result = validateReviewRequestInput({
    purpose: 'review the work item change',
    baseCommit: BASE,
    headCommit: HEAD,
    path: WORK_ITEM_PATH,
    verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
    notes: 'ready for the independent review',
    extra: { requestTag: 'wi-1' },
    previousRequestId: null,
  }, requestScope())
  assert.equal(result.ok, true, 'the default request fixture must validate')
  return result.value
}

/** A pending record as the review-request tool writes it. */
const pending = (overrides = {}) => buildReviewRequestRecord(draft(), {
  requestId: 'req-1',
  reviewerSessionId: 'session-reviewer',
  requestedAt: REQUESTED_AT,
  ...overrides,
})

/** An answered (pass) record. */
const answered = (overrides = {}) => ({
  ...pending(),
  status: 'pass',
  reviewedAt: REVIEWED_AT,
  summary: 'the change holds up',
  findings: [],
  reviewVerification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  ...overrides,
})

/** The one problem a broken answered record must name. */
const onlyProblem = (record) => {
  const problems = reviewRequestRecordProblems(record)
  assert.equal(problems.length, 1, `expected one problem, got ${JSON.stringify(problems)}`)
  return problems[0]
}

test('a record that is not an object is refused as a whole', () => {
  assert.deepEqual(reviewRequestRecordProblems(null), ['review must be a JSON object'])
  assert.deepEqual(reviewRequestRecordProblems([]), ['review must be a JSON object'])
})

test('each envelope field is refused by name', () => {
  assert.equal(onlyProblem(answered({ version: 2 })), 'review.version must be 1')
  assert.equal(onlyProblem(answered({ requestId: 'req/1' })), 'review.requestId must be a file-name-safe request id')
  assert.equal(onlyProblem(answered({ topicId: '../topic' })), 'review.topicId must be a file-name-safe topic id')
  assert.equal(onlyProblem(answered({ workItemId: 'bad/id' })), 'review.workItemId must be a work-item id or null')
  assert.match(onlyProblem(answered({ purpose: '' })), /^review\.purpose must be a non-empty string/)
  assert.match(onlyProblem(answered({ notes: 7 })), /^review\.notes must be a string/)
  assert.equal(onlyProblem(answered({ extra: 'tag' })), 'review.extra must be a JSON object')
  assert.equal(onlyProblem(answered({ baseCommit: 'short' })), 'review.baseCommit must be a commit id')
  assert.equal(onlyProblem(answered({ headCommit: 'z'.repeat(40) })), 'review.headCommit must be a commit id')
  assert.equal(onlyProblem(answered({ path: 'src/actual-review.ts' })), 'review.path must be an absolute bounded path without control characters')
  assert.match(onlyProblem(answered({ branch: '' })), /^review\.branch must be a non-empty string/)
  assert.equal(onlyProblem(answered({ changedPaths: 'src/a.ts' })), 'review.changedPaths must be an array of paths')
  assert.equal(onlyProblem(answered({ previousRequestId: 'bad/id' })), 'review.previousRequestId must be a file-name-safe request id or null')
  assert.equal(onlyProblem(answered({ reviewerSessionId: '' })), 'review.reviewerSessionId must be a non-empty session id')
  assert.equal(onlyProblem(answered({ requestedAt: 'yesterday' })), 'review.requestedAt must be an ISO 8601 timestamp')
})

test('the changed-path list refuses too many rows and a non-string row', () => {
  const tooMany = Array.from({ length: REVIEW_CHANGED_PATHS_MAX + 1 }, (_, index) => `src/f-${index}.ts`)
  assert.equal(
    onlyProblem(answered({ changedPaths: tooMany })),
    `changedPaths: changedPaths must be an array of at most ${REVIEW_CHANGED_PATHS_MAX} paths`,
  )
  assert.equal(
    onlyProblem(answered({ changedPaths: [42] })),
    'changedPaths: every changed path must be a non-empty bounded string',
  )
})

test('the status gate stops before the answer fields it cannot judge', () => {
  assert.equal(onlyProblem(answered({ status: 'approved' })), 'review.status must be one of pending|pass|needs_revision|reject')
})

test('a pending record may not carry the answer fields', () => {
  assert.equal(onlyProblem({ ...pending(), reviewedAt: REVIEWED_AT }), 'review.reviewedAt must be null while the request is pending')
  assert.equal(onlyProblem({ ...pending(), summary: 'too early' }), 'review.summary must be null while the request is pending')
})

test('an answered record must carry its reviewedAt and a bounded summary', () => {
  assert.equal(onlyProblem(answered({ reviewedAt: null })), 'review.reviewedAt must be an ISO 8601 timestamp once the request is answered')
  assert.equal(
    onlyProblem(answered({ summary: '' })),
    `review.summary must be a non-empty string of at most ${REVIEW_SUMMARY_MAX_CHARS} characters once the request is answered`,
  )
})

test('a findings row names each broken field in contract order', () => {
  assert.deepEqual(reviewRequestRecordProblems(answered({
    status: 'needs_revision',
    findings: [{ id: '', severity: 'urgent', problem: '', requiredFix: '', file: '', line: 0 }],
  })), [
    'review.findings[0].id: id must be a non-empty string within the bound',
    'review.findings[0].problem: problem must be a non-empty string within the bound',
    'review.findings[0].requiredFix: requiredFix must be a non-empty string within the bound',
    'review.findings[0].severity: severity must be one of blocker|high|medium|low',
    'review.findings[0].file: file must be a non-empty bounded string when present',
    'review.findings[0].line: line must be a positive integer when present',
    'review.findings must not be empty for needs_revision',
  ])
  // One fully formed row pins the order of the remaining errors.
  const problems = reviewRequestRecordProblems(answered({
    status: 'needs_revision',
    findings: [{ id: 'F1', severity: 'urgent', problem: '', requiredFix: '', file: '', line: 0 }],
  }))
  assert.deepEqual(problems, [
    'review.findings[0].problem: problem must be a non-empty string within the bound',
    'review.findings[0].requiredFix: requiredFix must be a non-empty string within the bound',
    'review.findings[0].severity: severity must be one of blocker|high|medium|low',
    'review.findings[0].file: file must be a non-empty bounded string when present',
    'review.findings[0].line: line must be a positive integer when present',
    'review.findings must not be empty for needs_revision',
  ])
  assert.deepEqual(
    reviewRequestRecordProblems(answered({ status: 'needs_revision', findings: ['not-a-finding'] })),
    [
      'review.findings[0]: review.findings[0] must be an object',
      'review.findings must not be empty for needs_revision',
    ],
  )
  assert.equal(
    onlyProblem(answered({ status: 'needs_revision', findings: [] })),
    'review.findings must not be empty for needs_revision',
  )
  assert.equal(
    onlyProblem(answered({ findings: 'none' })),
    'review.findings: review.findings must be an array',
  )
})

test('a verification list must be present, non-empty, and each row names its broken field', () => {
  const withoutVerification = { ...pending() }
  delete withoutVerification.verification
  assert.equal(onlyProblem(withoutVerification), 'review.verification: review.verification must be an array')
  assert.equal(onlyProblem({ ...pending(), verification: [] }), 'review.verification: review.verification must not be empty')
  assert.deepEqual(
    reviewRequestRecordProblems({ ...pending(), verification: [{ command: 'c', exitCode: 1.5, evidence: 7 }] }),
    [
      'review.verification[0].exitCode: exitCode must be an integer',
      'review.verification[0].evidence: evidence must be a string within the bound',
    ],
  )
  assert.equal(
    onlyProblem(answered({ reviewVerification: 'none' })),
    'review.reviewVerification: review.reviewVerification must be an array',
  )
  assert.deepEqual(
    reviewRequestRecordProblems(answered({ reviewVerification: [{ command: '', exitCode: 1.5, evidence: 7 }] })),
    [
      'review.reviewVerification[0].command: command must be a non-empty string within the bound',
      'review.reviewVerification[0].exitCode: exitCode must be an integer',
      'review.reviewVerification[0].evidence: evidence must be a string within the bound',
    ],
  )
  const tooMany = Array.from({ length: REVIEW_VERIFICATION_MAX_ROWS + 1 }, () => ({ command: 'c', exitCode: 0, evidence: 'e' }))
  assert.equal(
    onlyProblem({ ...pending(), verification: tooMany }),
    `review.verification: review.verification must carry at most ${REVIEW_VERIFICATION_MAX_ROWS} rows`,
  )
})
