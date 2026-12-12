import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  REVIEW_BRIEF_MAX_CHARS,
  REVIEW_MESSAGE_MAX_CHARS,
  buildRejectMessage,
  buildReviewBrief,
  buildRevisionMessage,
  buildReviewRequestRecord,
  reviewRequestRecordProblems,
  validateReviewRequestInput,
  validateReviewVerdictInput,
} = await import('../../../src/domains/review/review-request.ts')

/** The documented brief/message bounds; pinned by the replica below. */
const BRIEF_LINE_MAX = 500
const BRIEF_PATHS_SHOWN = 60
const BRIEF_ROWS_SHOWN = 10
const BRIEF_FINDINGS_SHOWN = 10
const FINDINGS_MAX_ROWS = 200

const VERDICTS = 'pass|needs_revision|reject'
const SEVERITIES = 'blocker|high|medium|low'

/**
 * The brief and the topic messages are formatting contracts: the reviewer and
 * the topic see exactly these bytes under the documented budgets. Each case
 * pins the full string against the rule the source documents, so a changed
 * budget, separator, or truncation marker turns the test red.
 */

const REPO = '/repo/project'
const WORK_ITEM_PATH = '/repo/project/.dsh-cowork/workitems/wi-1'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const REQUESTED_AT = new Date('2026-11-08T00:00:00.000Z')
const REVIEWED_AT = '2026-11-08T01:00:00.000Z'

const requestScope = (overrides = {}) => ({
  topicId: 'session-topic',
  workItemId: 'wi-1',
  repoPath: REPO,
  workItemPath: WORK_ITEM_PATH,
  branch: 'cowork/wi-1',
  changedPaths: ['src/domains/review/review-request.ts'],
  ...overrides,
})

const requestInput = (overrides = {}) => ({
  purpose: 'review the work item change',
  baseCommit: BASE,
  headCommit: HEAD,
  path: WORK_ITEM_PATH,
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  notes: '',
  extra: {},
  previousRequestId: null,
  ...overrides,
})

const draft = (scope = requestScope()) => {
  const result = validateReviewRequestInput(requestInput(), scope)
  assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.errors))
  return result.value
}

const pending = (scope = requestScope()) => buildReviewRequestRecord(draft(scope), {
  requestId: 'req-1',
  reviewerSessionId: 'session-reviewer',
  requestedAt: REQUESTED_AT,
})

const answered = (overrides = {}, scope = requestScope()) => ({
  ...pending(scope),
  status: 'pass',
  reviewedAt: REVIEWED_AT,
  summary: 'the change holds up',
  findings: [],
  reviewVerification: [],
  ...overrides,
})

const cut = (text, limit) => {
  if (limit <= 0) return ''
  const points = Array.from(text)
  return points.length <= limit ? text : points.slice(0, limit).join('')
}

/** The closing instructions the brief always keeps, whatever the body costs. */
const briefTail = (request) => [
  'Read-only rules: do not modify implementation files, do not stage or commit, do not create or prompt other sessions, and do not merge.',
  `When the review is finished, call cowork_review_verdict exactly once with requestId ${request.requestId}, verdict (${VERDICTS}), a summary, findings, and verification (the commands you actually ran). needs_revision and reject require at least one finding naming id, severity (${SEVERITIES}), problem, and requiredFix.`,
].join('\n')

/**
 * The budget writer: a line longer than the line bound is cut, and a line that
 * does not fit the remaining body budget is dropped without ending the section.
 */
const briefWriter = (budget) => {
  const lines = []
  let used = 0
  const push = (line) => {
    const text = cut(line, BRIEF_LINE_MAX)
    if (used + text.length + (lines.length === 0 ? 0 : 1) > budget) return false
    used += text.length + (lines.length === 0 ? 0 : 1)
    lines.push(text)
    return true
  }
  return { lines, push }
}

const pushBriefScope = (push, request) => {
  push(
    `You are the independent reviewer of cowork review request ${request.requestId} of topic ${request.topicId}`
      + `${request.workItemId === null ? ' (shared work tree)' : ` (work item ${request.workItemId})`}.`,
  )
  push(`Purpose: ${request.purpose}`)
  push(
    `Review range: base ${request.baseCommit} .. head ${request.headCommit}; ${request.changedPaths.length} changed file(s).`,
  )
  push(`Review path: ${request.path}${request.branch === null ? '' : ` (branch ${request.branch})`}.`)
}

const pushBriefChangedPaths = (push, request) => {
  if (request.changedPaths.length === 0) {
    push('Changed paths reported by git: none recorded.')
    return
  }
  push('Changed paths reported by git (the review scope):')
  for (const path of request.changedPaths.slice(0, BRIEF_PATHS_SHOWN)) {
    if (!push(`- ${path}`)) break
  }
  if (request.changedPaths.length > BRIEF_PATHS_SHOWN) {
    push(
      `- ... and ${request.changedPaths.length - BRIEF_PATHS_SHOWN} more changed path(s); see git diff ${request.baseCommit}..${request.headCommit}.`,
    )
  }
}

const pushBriefVerification = (push, request) => {
  push('Verification the requester ran (re-run these yourself; do not trust them):')
  for (const row of request.verification.slice(0, BRIEF_ROWS_SHOWN)) {
    if (!push(`- ${row.command} (exit ${row.exitCode}): ${row.evidence}`)) break
  }
}

const pushBriefPrevious = (push, previous) => {
  if (previous === null) return
  push(
    `Previous review request ${previous.requestId} returned ${previous.status}: ${previous.summary ?? 'no summary recorded'}.`,
  )
  for (const finding of previous.findings.slice(0, BRIEF_FINDINGS_SHOWN)) {
    if (!push(findingLine(finding))) break
  }
}

/** The documented brief rule, re-stated so a changed implementation is red. */
const expectedBrief = (request, previous) => {
  const tail = briefTail(request)
  const { lines, push } = briefWriter(REVIEW_BRIEF_MAX_CHARS - tail.length - 1)
  pushBriefScope(push, request)
  pushBriefChangedPaths(push, request)
  pushBriefVerification(push, request)
  pushBriefPrevious(push, previous)
  return `${lines.join('\n')}\n${tail}`
}

const findingLine = (finding) => {
  const where = finding.file !== undefined && finding.line !== undefined
    ? ` at ${finding.file}:${finding.line}`
    : finding.file !== undefined
      ? ` at ${finding.file}`
      : ''
  return `- ${finding.id} [${finding.severity}] ${finding.problem} | required fix: ${finding.requiredFix}${where}`
}

/** The documented topic-message rule, re-stated for the same reason. */
const expectedTopicMessage = (record, opener, next) => {
  const head = [opener, `Summary: ${record.summary ?? 'no summary recorded'}`].join('\n')
  const reserve = Math.min(next.length + 32, REVIEW_MESSAGE_MAX_CHARS - head.length - 2)
  const lines = []
  let used = 0
  const budget = Math.max(REVIEW_MESSAGE_MAX_CHARS - head.length - reserve - 2, 0)
  for (const finding of record.findings) {
    const line = cut(findingLine(finding), BRIEF_LINE_MAX)
    if (used + line.length + 1 > budget) {
      lines.push(cut('- ... more findings in the review request file', Math.max(budget - used, 0)))
      break
    }
    lines.push(line)
    used += line.length + 1
  }
  const body = lines.length === 0 ? [head, 'Findings: none recorded.'] : [head, 'Findings:', ...lines]
  return cut([...body, next].join('\n'), REVIEW_MESSAGE_MAX_CHARS)
}

test('a brief keeps the last line that fits its body budget exactly', () => {
  // The body budget counts one newline between lines. A row whose length is
  // exactly `budget - used - 1` still fits; one character more does not. The
  // long final changed path is sized so the row starts exactly at that
  // boundary, which is where the first-line separator accounting must not drift.
  const prefix = '- node --test (exit 0): '
  const rowLength = 400
  const evidence = 'e'.repeat(rowLength - prefix.length)
  const longPath = (length) => `src/${'d'.repeat(length)}.ts`
  for (let count = 1; count <= 60; count += 1) {
    const shortPaths = Array.from({ length: count - 1 }, () => longPath(230))
    const draft = (paths) => ({
      ...answered({}, requestScope({ branch: null, changedPaths: paths })),
      verification: [{ command: 'node --test', exitCode: 0, evidence }],
    })
    const probe = draft([...shortPaths, longPath(230)])
    const tail = briefTail(probe)
    const budget = REVIEW_BRIEF_MAX_CHARS - tail.length - 1
    const { lines, push } = briefWriter(budget)
    pushBriefScope(push, probe)
    pushBriefChangedPaths(push, probe)
    push('Verification the requester ran (re-run these yourself; do not trust them):')
    const usedBase = lines.join('\n').length
    const pathLength = 230 + ((budget - 1 - rowLength) - usedBase)
    if (pathLength < 1 || pathLength > 480) continue

    const request = draft([...shortPaths, longPath(pathLength)])
    const brief = buildReviewBrief({ request })

    assert.equal(brief, expectedBrief(request, null), `path count ${count}`)
    assert.ok(brief.includes(`${prefix}${evidence}`), `path count ${count} keeps the exactly fitting row`)
  }
})

test('the maximal brief matches the documented budget rule exactly', () => {
  const paths = Array.from({ length: BRIEF_PATHS_SHOWN + 5 }, (_, index) => `src/very/deep/path/f-${index}.ts`)
  const rows = Array.from({ length: BRIEF_ROWS_SHOWN + 3 }, (_, index) => ({
    command: `node --test tests/very/deep/f-${index}.test.mjs`,
    exitCode: index,
    evidence: `evidence ${index} `.repeat(20),
  }))
  const findings = Array.from({ length: BRIEF_FINDINGS_SHOWN + 2 }, (_, index) => ({
    id: `F${index}`,
    severity: 'medium',
    problem: `problem ${index} `.repeat(30),
    requiredFix: `fix ${index} `.repeat(30),
  }))
  const request = { ...answered({}, requestScope({ workItemId: null, changedPaths: paths })), verification: rows }
  const previous = answered({ requestId: 'req-0', status: 'needs_revision', summary: null, findings })
  assert.equal(buildReviewBrief({ request, previous }), expectedBrief(request, previous))
})

test('the brief covers the empty scope and a null branch', () => {
  const request = { ...answered({}, requestScope({ changedPaths: [], branch: null })) }
  assert.equal(buildReviewBrief({ request }), expectedBrief(request, null))
})

test('a revision message with long findings matches the documented budget rule', () => {
  const findings = Array.from({ length: 12 }, (_, index) => ({
    id: `F${index}`,
    severity: 'low',
    problem: `problem ${index} `.repeat(80),
    requiredFix: `fix ${index} `.repeat(80),
    file: `src/f-${index}.ts`,
    line: index + 1,
  }))
  const record = answered({ status: 'needs_revision', findings, summary: null })
  const opener = `The independent review of topic ${record.topicId} returned needs_revision (review request ${record.requestId}).`
  const next = `Fix every finding in your own work area, re-run the verification you report, then call cowork_review_request again with previousRequestId ${record.requestId}.`
  assert.equal(buildRevisionMessage(record), expectedTopicMessage(record, opener, next))
})

test('a reject message with no findings matches the documented budget rule', () => {
  const record = answered({ status: 'reject', findings: [], summary: 'stop' })
  const opener = `The independent review of topic ${record.topicId} returned reject (review request ${record.requestId}); the topic is blocked.`
  const next = 'Do not start another review of this range: the master decides whether to replan the work. Fixing the findings still requires a new request.'
  assert.equal(buildRejectMessage(record), expectedTopicMessage(record, opener, next))
})

test('a finding with a line but no file is shown without a location', () => {
  const previous = answered({
    requestId: 'req-0',
    status: 'needs_revision',
    findings: [{ id: 'F1', severity: 'low', problem: 'p', requiredFix: 'f', line: 7 }],
  })
  const brief = buildReviewBrief({ request: pending(), previous })
  assert.match(brief, /- F1 \[low\] p \| required fix: f\n/)
})

test('the verdict input bounds findings at exactly its cap', () => {
  const finding = (index) => ({ id: `F${index}`, severity: 'low', problem: 'p', requiredFix: 'f' })
  const exact = validateReviewVerdictInput({
    requestId: 'req-1',
    verdict: 'needs_revision',
    summary: 's',
    findings: Array.from({ length: 200 }, (_, index) => finding(index)),
    verification: [],
  })
  assert.equal(exact.ok, true, JSON.stringify(exact.ok ? {} : exact.errors))
  const over = validateReviewVerdictInput({
    requestId: 'req-1',
    verdict: 'needs_revision',
    summary: 's',
    findings: Array.from({ length: 201 }, (_, index) => finding(index)),
    verification: [],
  })
  assert.equal(over.ok, false)
})

test('a finding without file or line keeps its stored shape', () => {
  const result = validateReviewVerdictInput({
    requestId: 'req-1',
    verdict: 'needs_revision',
    summary: 's',
    findings: [{ id: 'F1', severity: 'low', problem: 'p', requiredFix: 'f' }],
    verification: [],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.findings, [{ id: 'F1', severity: 'low', problem: 'p', requiredFix: 'f' }])
})

test('a stored record pins the notes bound and a non-string reviewedAt', () => {
  assert.deepEqual(reviewRequestRecordProblems(answered({ notes: 'n'.repeat(2000) })), [])
  assert.ok(reviewRequestRecordProblems(answered({ notes: 'n'.repeat(2001) })).length > 0)
  const wrongTimestamp = reviewRequestRecordProblems(answered({ reviewedAt: new Date() }))
  assert.ok(wrongTimestamp.some((problem) => problem.includes('review.reviewedAt')), JSON.stringify(wrongTimestamp))
})

test('the brief budget boundary is exact at every changed-path width', () => {
  for (let width = 1; width <= 260; width += 1) {
    const paths = Array.from({ length: BRIEF_PATHS_SHOWN }, () => 'p'.repeat(width))
    const request = { ...pending(requestScope({ changedPaths: paths })) }
    assert.equal(
      buildReviewBrief({ request }),
      expectedBrief(request, null),
      `changed-path width ${width}`,
    )
  }
})

test('the brief budget boundary is exact at every verification width', () => {
  for (let width = 1; width <= 300; width += 1) {
    const rows = Array.from({ length: BRIEF_ROWS_SHOWN + 2 }, (_, index) => ({
      command: `cmd-${index}`,
      exitCode: 0,
      evidence: 'e'.repeat(width),
    }))
    const request = { ...pending(), verification: rows }
    assert.equal(
      buildReviewBrief({ request }),
      expectedBrief(request, null),
      `evidence width ${width}`,
    )
  }
})

test('the brief budget boundary is exact at every previous-finding width', () => {
  for (let width = 1; width <= 300; width += 1) {
    const findings = Array.from({ length: BRIEF_FINDINGS_SHOWN + 2 }, (_, index) => ({
      id: `F${index}`,
      severity: 'low',
      problem: 'p'.repeat(width),
      requiredFix: 'f',
    }))
    const previous = answered({ requestId: 'req-0', status: 'needs_revision', findings })
    const request = { ...pending() }
    assert.equal(
      buildReviewBrief({ request, previous }),
      expectedBrief(request, previous),
      `finding width ${width}`,
    )
  }
})

test('the revision message budget boundary is exact at every finding width', () => {
  for (let width = 1; width <= 400; width += 1) {
    const findings = Array.from({ length: 12 }, (_, index) => ({
      id: `F${index}`,
      severity: 'low',
      problem: 'p'.repeat(width),
      requiredFix: 'f',
    }))
    const record = answered({ status: 'needs_revision', findings })
    const opener = `The independent review of topic ${record.topicId} returned needs_revision (review request ${record.requestId}).`
    const next = `Fix every finding in your own work area, re-run the verification you report, then call cowork_review_request again with previousRequestId ${record.requestId}.`
    assert.equal(buildRevisionMessage(record), expectedTopicMessage(record, opener, next), `finding width ${width}`)
  }
})

test('the first-line separator decision is exact when the last line lands on the budget', () => {
  for (let base = 40; base <= 140; base += 1) {
    for (let last = 1; last <= 80; last += 1) {
      const paths = Array.from({ length: BRIEF_PATHS_SHOWN - 1 }, () => 'p'.repeat(base))
      paths.push('q'.repeat(last))
      const request = { ...pending(requestScope({ changedPaths: paths })) }
      assert.equal(
        buildReviewBrief({ request }),
        expectedBrief(request, null),
        `base ${base} last ${last}`,
      )
    }
  }
})

test('the finding separator decision is exact when the last finding lands on the budget', () => {
  for (let base = 1; base <= 24; base += 1) {
    for (let last = 1; last <= 120; last += 1) {
      const findings = Array.from({ length: 11 }, (_, index) => ({
        id: `F${index}`,
        severity: 'low',
        problem: 'p'.repeat(base),
        requiredFix: 'f',
      }))
      findings.push({ id: 'F-last', severity: 'low', problem: 'q'.repeat(last), requiredFix: 'f' })
      const record = answered({ status: 'needs_revision', findings })
      const opener = `The independent review of topic ${record.topicId} returned needs_revision (review request ${record.requestId}).`
      const next = `Fix every finding in your own work area, re-run the verification you report, then call cowork_review_request again with previousRequestId ${record.requestId}.`
      assert.equal(buildRevisionMessage(record), expectedTopicMessage(record, opener, next), `base ${base} last ${last}`)
    }
  }
})

/** The exact brief tail, so the budget can be computed without a probe. */
const TAIL = [
  'Read-only rules: do not modify implementation files, do not stage or commit, do not create or prompt other sessions, and do not merge.',
  `When the review is finished, call cowork_review_verdict exactly once with requestId req-1, verdict (${VERDICTS}), a summary, findings, and verification (the commands you actually ran). needs_revision and reject require at least one finding naming id, severity (${SEVERITIES}), problem, and requiredFix.`,
].join('\n')
const BRIEF_BUDGET = REVIEW_BRIEF_MAX_CHARS - TAIL.length - 1

test('the first-line separator is exact when the last path sits on the budget', () => {
  const request = { ...pending(), changedPaths: [] }
  const basePaths = Array.from({ length: BRIEF_PATHS_SHOWN - 1 }, (_, index) => `src/${'p'.repeat(101)}-${index}.ts`)
  request.changedPaths = basePaths
  const opener = `You are the independent reviewer of cowork review request ${request.requestId} of topic ${request.topicId} (work item ${request.workItemId}).`
  const headerLines = [
    opener,
    `Purpose: ${request.purpose}`,
    `Review range: base ${request.baseCommit} .. head ${request.headCommit}; ${']'.length} changed file(s).`,
  ]
  // Compute the used length of the five header lines plus the listed base paths,
  // then size the last path so the original fits exactly at the budget edge.
  const pathLines = basePaths.map((path) => `- ${path}`)
  const section = 'Changed paths reported by git (the review scope):'
  const lines = [
    opener,
    `Purpose: ${request.purpose}`,
    `Review range: base ${request.baseCommit} .. head ${request.headCommit}; ${basePaths.length + 1} changed file(s).`,
    `Review path: ${request.path}${request.branch === null ? '' : ` (branch ${request.branch})`}.`,
    section,
    ...pathLines,
  ]
  const used = lines.reduce((total, line) => total + line.length, 0) + (lines.length - 1)
  const lastLength = BRIEF_BUDGET - used - 3
  assert.ok(lastLength > 1 && lastLength <= 900, `last length ${lastLength}`)
  const lastPath = 'q'.repeat(lastLength)
  request.changedPaths = [...basePaths, lastPath]
  const brief = buildReviewBrief({ request })
  assert.ok(brief.includes(`- ${lastPath}`), 'the boundary path must be listed')
  assert.equal(brief, expectedBrief(request, null))
})

test('the finding separator is exact when the last finding is one past the budget', () => {
  const record = answered({ status: 'needs_revision', findings: [] })
  const opener = `The independent review of topic ${record.topicId} returned needs_revision (review request ${record.requestId}).`
  const next = `Fix every finding in your own work area, re-run the verification you report, then call cowork_review_request again with previousRequestId ${record.requestId}.`
  const head = [opener, `Summary: ${record.summary ?? 'no summary recorded'}`].join('\n')
  const reserve = Math.min(next.length + 32, REVIEW_MESSAGE_MAX_CHARS - head.length - 2)
  const lineBudget = Math.max(REVIEW_MESSAGE_MAX_CHARS - head.length - reserve - 2, 0)
  const findingLineOf = (finding) => `- ${finding.id} [${finding.severity}] ${finding.problem} | required fix: ${finding.requiredFix}`
  const baseFindings = Array.from({ length: 11 }, (_, index) => ({
    id: `F${index}`,
    severity: 'low',
    problem: 'p'.repeat(300),
    requiredFix: 'f',
  }))
  const used = baseFindings.reduce((total, finding) => total + findingLineOf(finding).length + 1, 0)
  const lastLength = lineBudget - used
  assert.ok(lastLength > 1 && lastLength <= 400, `last length ${lastLength}`)
  const lastFinding = { id: 'F-last', severity: 'low', problem: 'q'.repeat(lastLength - findingLineOf({ id: 'F-last', severity: 'low', problem: '', requiredFix: 'f' }).length), requiredFix: 'f' }
  record.findings = [...baseFindings, lastFinding]
  assert.equal(buildRevisionMessage(record), expectedTopicMessage(record, opener, next))
})
