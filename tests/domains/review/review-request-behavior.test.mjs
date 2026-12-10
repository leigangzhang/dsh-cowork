import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  EMPTY_TREE_BASE,
  REVIEW_BRIEF_MAX_CHARS,
  REVIEW_CHANGED_PATHS_MAX,
  REVIEW_EXTRA_MAX_BYTES,
  REVIEW_EXTRA_MAX_DEPTH,
  REVIEW_EXTRA_MAX_KEYS,
  REVIEW_EXTRA_KEY_MAX_CHARS,
  REVIEW_MESSAGE_MAX_CHARS,
  REVIEW_NOTES_MAX_CHARS,
  REVIEW_PURPOSE_MAX_CHARS,
  REVIEW_VERIFICATION_MAX_ROWS,
  buildRejectMessage,
  buildReviewBrief,
  buildRevisionMessage,
  buildReviewRequestRecord,
  checkLegacyThreadMerge,
  isEmptyTreeBase,
  isValidReviewRequestId,
  mergeGate,
  reviewRequestFilePath,
  validateReviewRequestInput,
} = await import('../../../src/domains/review/review-request.ts')
const { ERROR_CODES, M10_ERROR_CODES } = await import('../../../src/platform/tool-model.ts')

/**
 * Behavior of the review-request model outside the happy paths: the brief and
 * topic messages stay inside their budgets, the untrusted-input bounds are
 * inclusive at their cap, and each merge refusal is reachable. The record
 * schema's own refusals live in `review-request-records.test.mjs`.
 */

/** Brief caps the source documents; the replica tests pin their values. */
const BRIEF_FINDINGS_SHOWN = 10
const BRIEF_PATHS_SHOWN = 60
const BRIEF_ROWS_SHOWN = 10
const FINDINGS_MAX_ROWS = 200

const REPO = '/repo/project'
const WORK_ITEM_PATH = '/repo/project/.dsh-cowork/workitems/wi-1'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const REQUESTED_AT = new Date('2026-11-08T00:00:00.000Z')
const REVIEWED_AT = '2026-11-08T01:00:00.000Z'

const requestInput = (overrides = {}) => ({
  purpose: 'review the work item change',
  baseCommit: BASE,
  headCommit: HEAD,
  path: WORK_ITEM_PATH,
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  notes: 'ready for the independent review',
  extra: { requestTag: 'wi-1' },
  previousRequestId: null,
  ...overrides,
})

const requestScope = (overrides = {}) => ({
  topicId: 'session-topic',
  workItemId: 'wi-1',
  repoPath: REPO,
  workItemPath: WORK_ITEM_PATH,
  branch: 'cowork/wi-1',
  changedPaths: ['src/domains/review/review-request.ts'],
  ...overrides,
})

const validate = (input = requestInput(), scope = requestScope()) => validateReviewRequestInput(input, scope)

const draft = (scope = requestScope()) => {
  const result = validate(requestInput(), scope)
  assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.errors))
  return result.value
}

const pending = (scope = requestScope(), stamp = {}) => buildReviewRequestRecord(draft(scope), {
  requestId: 'req-1',
  reviewerSessionId: 'session-reviewer',
  requestedAt: REQUESTED_AT,
  ...stamp,
})

const answered = (overrides = {}, scope = requestScope()) => ({
  ...pending(scope),
  status: 'pass',
  reviewedAt: REVIEWED_AT,
  summary: 'the change holds up',
  findings: [],
  reviewVerification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  ...overrides,
})

const onlyErrors = (input, scope) => {
  const result = validate(input, scope)
  assert.equal(result.ok, false, 'the input was expected to be refused')
  return result.errors.map((error) => error.field)
}

test('the empty-tree base accepts exactly the documented prefix and nothing shorter', () => {
  assert.equal(isEmptyTreeBase(EMPTY_TREE_BASE), true)
  assert.equal(isEmptyTreeBase(EMPTY_TREE_BASE.toUpperCase()), true)
  assert.equal(isEmptyTreeBase('4b825dc'), true)
  assert.equal(isEmptyTreeBase('4b825d'), false)
  assert.equal(isEmptyTreeBase(`${EMPTY_TREE_BASE}0`), false)
})

test('the request path may be the repository root itself', () => {
  const result = validate(requestInput({ path: REPO }))
  assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.errors))
})

test('purpose and notes are accepted at their cap and refused one character past it', () => {
  assert.equal(validate(requestInput({ purpose: 'p'.repeat(REVIEW_PURPOSE_MAX_CHARS) })).ok, true)
  assert.deepEqual(onlyErrors(requestInput({ purpose: 'p'.repeat(REVIEW_PURPOSE_MAX_CHARS + 1) })), ['purpose'])
  assert.equal(validate(requestInput({ notes: 'n'.repeat(REVIEW_NOTES_MAX_CHARS) })).ok, true)
  assert.deepEqual(onlyErrors(requestInput({ notes: 'n'.repeat(REVIEW_NOTES_MAX_CHARS + 1) })), ['notes'])
  const absent = requestInput()
  delete absent.notes
  assert.equal(validate(absent).ok, true, 'an absent notes field is not an error')
})

test('the extra object is bounded at exactly its documented limits', () => {
  const exactKeys = Object.fromEntries(Array.from({ length: REVIEW_EXTRA_MAX_KEYS }, (_, index) => [`k${index}`, index]))
  assert.equal(validate(requestInput({ extra: exactKeys })).ok, true)
  assert.deepEqual(onlyErrors(requestInput({ extra: { ...exactKeys, extra: 1 } })), ['extra'])

  const exactKey = 'k'.repeat(REVIEW_EXTRA_KEY_MAX_CHARS)
  assert.equal(validate(requestInput({ extra: { [exactKey]: 1 } })).ok, true)
  assert.deepEqual(onlyErrors(requestInput({ extra: { [`${exactKey}k`]: 1 } })), [`extra.${exactKey}k`])
  assert.deepEqual(onlyErrors(requestInput({ extra: { '': 1 } })), ['extra.'])

  let nested = 'leaf'
  for (let index = 0; index < REVIEW_EXTRA_MAX_DEPTH; index += 1) nested = { next: nested }
  assert.equal(validate(requestInput({ extra: { nested } })).ok, true)
  let tooDeep = 'leaf'
  for (let index = 0; index < REVIEW_EXTRA_MAX_DEPTH + 1; index += 1) tooDeep = { next: tooDeep }
  assert.deepEqual(onlyErrors(requestInput({ extra: { tooDeep } })), ['extra.tooDeep'])

  // Arrays are containers too: the same depth bound applies through them.
  let arrayNested = 'leaf'
  for (let index = 0; index < REVIEW_EXTRA_MAX_DEPTH; index += 1) arrayNested = [arrayNested]
  assert.equal(validate(requestInput({ extra: { arrayNested } })).ok, true)
  let arrayTooDeep = 'leaf'
  for (let index = 0; index < REVIEW_EXTRA_MAX_DEPTH + 1; index += 1) arrayTooDeep = [arrayTooDeep]
  assert.deepEqual(onlyErrors(requestInput({ extra: { arrayTooDeep } })), ['extra.arrayTooDeep'])
})

test('an array item is reported with its index path and an unnumber is refused', () => {
  const result = validate(requestInput({ extra: { list: [1, () => 1] } }))
  assert.equal(result.ok, false)
  assert.deepEqual(result.errors.map((error) => error.field), ['extra.list'])
  assert.ok(result.errors.some((error) => error.message.includes('list[1]')), JSON.stringify(result.errors))
  assert.equal(validate(requestInput({ extra: { list: [1, 'two', null, true] } })).ok, true)
})

test('a value JSON cannot serialize names itself instead of only the bound', () => {
  const result = validate(requestInput({ extra: { big: 1n } }))
  assert.equal(result.ok, false)
  assert.ok(
    result.errors.some((error) => error.message === 'extra.big must be a JSON value (not undefined, a function, a symbol, or a bigint)'),
    JSON.stringify(result.errors),
  )
  assert.ok(result.errors.some((error) => error.message.includes('must be serializable JSON')))

  const undefinedValue = validate(requestInput({ extra: { missing: undefined } }))
  assert.equal(undefinedValue.ok, false)
  assert.deepEqual(undefinedValue.errors.map((error) => error.message), [
    'extra.missing must be a JSON value (not undefined, a function, a symbol, or a bigint)',
  ])
})

test('an extra value is accepted exactly at the byte bound and refused one byte over', () => {
  // JSON.stringify of a string adds the two quotes; size the payload to land on
  // REVIEW_EXTRA_MAX_BYTES and one past it.
  const atCap = 'x'.repeat(REVIEW_EXTRA_MAX_BYTES - 2)
  assert.equal(validate(requestInput({ extra: { blob: atCap } })).ok, true)
  assert.deepEqual(onlyErrors(requestInput({ extra: { blob: `${atCap}x` } })), ['extra.blob'])
})

test('the verification list is accepted at exactly its row cap', () => {
  const rows = Array.from({ length: REVIEW_VERIFICATION_MAX_ROWS }, () => ({
    command: 'c'.repeat(2000),
    exitCode: 0,
    evidence: 'e'.repeat(2000),
  }))
  assert.equal(validate(requestInput({ verification: rows })).ok, true)
  assert.deepEqual(onlyErrors(requestInput({ verification: [...rows, rows[0]] })), ['verification'])
})

test('changedPaths is accepted at exactly its cap', () => {
  const paths = Array.from({ length: REVIEW_CHANGED_PATHS_MAX }, (_, index) => `src/f-${index}.ts`)
  assert.equal(validate(requestInput(), requestScope({ changedPaths: paths })).ok, true)
})

test('the refusal chooses the path precedence, then base equality, then the generic code', () => {
  const outside = validate(requestInput({ path: '/etc/passwd' }))
  assert.equal(outside.ok, false)
  assert.equal(outside.code, M10_ERROR_CODES.reviewPathOutside)
  assert.equal(outside.message, 'the review path is outside the repository and its work-item checkouts')

  const same = validate(requestInput({ headCommit: BASE }))
  assert.equal(same.ok, false)
  assert.equal(same.code, M10_ERROR_CODES.reviewBaseEqualsHead)
  assert.equal(same.message, 'baseCommit and headCommit must differ')

  const both = validate(requestInput({ headCommit: BASE, path: '/etc/passwd' }))
  assert.equal(both.ok, false)
  assert.equal(both.code, M10_ERROR_CODES.reviewPathOutside)

  const generic = validate(requestInput({ purpose: '' }))
  assert.equal(generic.ok, false)
  assert.equal(generic.code, M10_ERROR_CODES.reviewRequestInvalid)
  assert.equal(generic.message, 'the review request is invalid')
})

test('an unset work-item scope is a shared-tree request, not an absolute-path crash', () => {
  const scope = requestScope()
  delete scope.workItemPath
  const result = validate(requestInput({ path: REPO }), scope)
  assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.errors))
})

test('the review file path needs a non-empty reviews directory', () => {
  assert.equal(reviewRequestFilePath('', 'session-topic', 'req-1'), null)
  assert.equal(reviewRequestFilePath('/reviews', 'session-topic', 'req-1'), '/reviews/session-topic-req-1.json')
})

test('the merge gate refuses a shared-tree pass before any work-item checks', () => {
  const shared = answered({}, requestScope({ workItemId: null }))
  const result = mergeGate({
    request: shared,
    headCommit: HEAD,
    baseIsAncestor: true,
    workItemStatus: null,
    workTreeClean: true,
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.error.code, M10_ERROR_CODES.workItemNotFound)
  assert.match(result.failure.error.message, /shared work tree/)
})

test('the legacy thread gate names the missing review status', () => {
  assert.deepEqual(checkLegacyThreadMerge({ threadId: 'session-a', reviewStatus: 'pass' }), { ok: true })
  const never = checkLegacyThreadMerge({ threadId: 'session-a', reviewStatus: null })
  assert.equal(never.ok, false)
  assert.equal(never.failure.error.code, ERROR_CODES.reviewNotPassed)
  assert.match(never.failure.error.message, /never requested/)
  const stale = checkLegacyThreadMerge({ threadId: 'session-a', reviewStatus: 'needs_revision' })
  assert.match(stale.failure.error.message, /needs_revision/)
})

test('the brief lists every section and refuses to drop the closing instructions', () => {
  const brief = buildReviewBrief({ request: pending() })
  assert.ok(brief.length <= REVIEW_BRIEF_MAX_CHARS)
  assert.match(brief, /You are the independent reviewer of cowork review request req-1 of topic session-topic/)
  assert.match(brief, /Review range: base a+ \.\. head b+;/)
  assert.match(brief, /Changed paths reported by git/)
  assert.match(brief, /Verification the requester ran/)
  assert.match(brief, /Read-only rules: do not modify implementation files/)
  assert.match(brief, /call cowork_review_verdict exactly once with requestId req-1/)
})

test('the brief names the shared work tree and the changed-path remainder', () => {
  const shared = answered({}, requestScope({ workItemId: null }))
  const paths = Array.from({ length: BRIEF_PATHS_SHOWN + 1 }, (_, index) => `src/f-${index}.ts`)
  const brief = buildReviewBrief({ request: { ...shared, changedPaths: paths } })
  assert.match(brief, /\(shared work tree\)/)
  assert.match(brief, /and 1 more changed path\(s\)/)
  assert.ok(brief.length <= REVIEW_BRIEF_MAX_CHARS)
})

test('the brief lists a previous round and each finding shape', () => {
  const previous = answered({
    requestId: 'req-0',
    status: 'needs_revision',
    summary: null,
    findings: [
      { id: 'F1', severity: 'high', problem: 'p', requiredFix: 'f', file: 'src/a.ts', line: 7 },
      { id: 'F2', severity: 'low', problem: 'p', requiredFix: 'f', file: 'src/b.ts' },
      { id: 'F3', severity: 'low', problem: 'p', requiredFix: 'f' },
    ],
  })
  const brief = buildReviewBrief({ request: pending(), previous })
  assert.match(brief, /Previous review request req-0 returned needs_revision: no summary recorded\./)
  assert.match(brief, /- F1 \[high\] p \| required fix: f at src\/a\.ts:7/)
  assert.match(brief, /- F2 \[low\] p \| required fix: f at src\/b\.ts/)
  assert.match(brief, /- F3 \[low\] p \| required fix: f\n/)
})

test('the brief stops listing previous findings past its shown cap', () => {
  const findings = Array.from({ length: BRIEF_FINDINGS_SHOWN + 1 }, (_, index) => ({
    id: `F${index}`,
    severity: 'low',
    problem: 'p',
    requiredFix: 'f',
  }))
  const previous = answered({ requestId: 'req-0', status: 'needs_revision', findings })
  const brief = buildReviewBrief({ request: pending(), previous })
  assert.match(brief, new RegExp(`- F${BRIEF_FINDINGS_SHOWN - 1} `))
  assert.doesNotMatch(brief, new RegExp(`- F${BRIEF_FINDINGS_SHOWN} `))
})

test('the brief lists at most the shown verification rows', () => {
  const rows = Array.from({ length: BRIEF_ROWS_SHOWN + 1 }, (_, index) => ({
    command: `cmd-${index}`,
    exitCode: index,
    evidence: 'e',
  }))
  const brief = buildReviewBrief({ request: { ...pending(), verification: rows } })
  assert.match(brief, new RegExp(`cmd-${BRIEF_ROWS_SHOWN - 1}`))
  assert.doesNotMatch(brief, new RegExp(`cmd-${BRIEF_ROWS_SHOWN}`))
})

test('the revision and reject messages stay inside the topic message cap', () => {
  const findings = Array.from({ length: FINDINGS_MAX_ROWS }, (_, index) => ({
    id: `F${index}`,
    severity: 'low',
    problem: 'p'.repeat(2000),
    requiredFix: 'f'.repeat(2000),
  }))
  const record = answered({ status: 'needs_revision', findings })
  const revision = buildRevisionMessage(record)
  assert.ok(revision.length <= REVIEW_MESSAGE_MAX_CHARS)
  assert.match(revision, /returned needs_revision/)
  assert.match(revision, /Summary: the change holds up/)
  assert.match(revision, /Findings:/)
  assert.match(revision, /call cowork_review_request again with previousRequestId req-1/)

  const reject = buildRejectMessage(record)
  assert.ok(reject.length <= REVIEW_MESSAGE_MAX_CHARS)
  assert.match(reject, /returned reject/)
})

test('a message without findings says so instead of printing an empty section', () => {
  const record = answered({ status: 'needs_revision', summary: null })
  const message = buildRevisionMessage(record)
  assert.match(message, /Summary: no summary recorded/)
  assert.match(message, /Findings: none recorded\./)
})

test('a record id must be usable in a file name', () => {
  assert.equal(isValidReviewRequestId('req-1'), true)
  assert.equal(isValidReviewRequestId('req 1'), false)
})
