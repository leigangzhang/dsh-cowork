import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

// The schema module imports its siblings with the build's `.js` specifiers, so
// it is loaded after the shared hook.
const {
  QUESTION_MAX_OPTIONS,
  QUESTION_MAX_QUESTIONS,
  QUESTION_PROMPT_MAX_CHARS,
  QUESTION_TEXT_MAX_CHARS,
  REQUEST_PAYLOAD_MAX_BYTES,
  REVIEW_MAX_CHANGED_PATHS,
  REVIEW_MAX_VERIFICATION,
  REVIEW_PURPOSE_MAX_CHARS,
  REVIEW_TEXT_MAX_CHARS,
} = await import('../../../src/panel/inbox-contract.ts')
/** The schema's id cap; pinned in the sibling contract test through `isRequestId`. */
const ID_CAP = 64

const {
  RESOLUTION_PROMPT_MAX_CHARS,
  RequestSchemaError,
  answerProblems,
  applyResolution,
  buildRequestRecord,
  isRepoRelativePosixPath,
  isRequestId,
  normalizeQuestion,
  normalizeVerification,
  payloadProblems,
  requestMessage,
  requestRecordProblems,
  resolutionMessage,
  resolutionPrompt,
} = await import('../../../src/domains/requests/request-schema.ts')

const NOW = new Date('2026-11-10T09:00:00.000Z')

/** One valid user-review payload. */
const reviewPayload = (overrides = {}) => ({
  purpose: 'please review the inbox backend',
  changedPaths: ['src/domains/requests/request-schema.ts'],
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'ok' }],
  ...overrides,
})

/** One valid question payload. */
const questionPayload = (overrides = {}) => ({
  questions: [
    {
      id: 'q1',
      prompt: 'Ship it?',
      mode: 'single',
      options: [{ id: 'o1', label: 'yes', recommended: true }, { id: 'o2', label: 'no' }],
      allowText: true,
    },
  ],
  ...overrides,
})

/** One valid pending record. */
const record = (overrides = {}) => buildRequestRecord({
  requestId: 'req-1',
  projectId: 'example.com/acme/repo',
  topicId: 'topic-1',
  kind: 'user-review',
  title: 'Inbox backend',
  payload: reviewPayload(),
  now: NOW,
  ...overrides,
})

test('isRequestId accepts the largest id and refuses one character more', () => {
  assert.equal(isRequestId('a'), true)
  assert.equal(isRequestId('a'.repeat(ID_CAP)), true)
  assert.equal(isRequestId('a'.repeat(ID_CAP + 1)), false)
  assert.equal(isRequestId(''), false)
  assert.equal(isRequestId('a.b'), false)
  assert.equal(isRequestId('a/b'), false)
  assert.equal(isRequestId(1), false)
})

test('isRepoRelativePosixPath refuses text outside the bound and each escape shape', () => {
  assert.equal(isRepoRelativePosixPath('a/b.md', 10), true)
  assert.equal(isRepoRelativePosixPath('a'.repeat(10), 10), true)
  assert.equal(isRepoRelativePosixPath('a'.repeat(11), 10), false)
  assert.equal(isRepoRelativePosixPath('', 10), false)
  assert.equal(isRepoRelativePosixPath(null, 10), false)
  assert.equal(isRepoRelativePosixPath('/a/b.md', 100), false)
  assert.equal(isRepoRelativePosixPath('a\\b.md', 100), false)
  assert.equal(isRepoRelativePosixPath('C:a.md', 100), false)
  assert.equal(isRepoRelativePosixPath('a//b.md', 100), false)
  assert.equal(isRepoRelativePosixPath('a/./b.md', 100), false)
  assert.equal(isRepoRelativePosixPath('a/../b.md', 100), false)
})

test('the review payload accepts each documented bound and refuses one step past it', () => {
  assert.deepEqual(payloadProblems('user-review', { purpose: 'p'.repeat(REVIEW_PURPOSE_MAX_CHARS) }), [])
  assert.match(
    payloadProblems('user-review', { purpose: 'p'.repeat(REVIEW_PURPOSE_MAX_CHARS + 1) })[0],
    /purpose must be a non-empty string/,
  )
  assert.deepEqual(
    payloadProblems('user-review', {
      purpose: 'x',
      changedPaths: Array.from({ length: REVIEW_MAX_CHANGED_PATHS }, () => 'a'),
    }),
    [],
  )
  assert.deepEqual(
    payloadProblems('user-review', { purpose: 'x', changedPaths: ['a'.repeat(REVIEW_TEXT_MAX_CHARS)] }),
    [],
  )
  assert.match(
    payloadProblems('user-review', { purpose: 'x', changedPaths: ['a'.repeat(REVIEW_TEXT_MAX_CHARS + 1)] })[0],
    /changedPaths\[0\]/,
  )
  assert.deepEqual(
    payloadProblems('user-review', {
      purpose: 'x',
      verification: Array.from({ length: REVIEW_MAX_VERIFICATION }, () => ({
        command: 'c'.repeat(REVIEW_TEXT_MAX_CHARS),
        exitCode: 0,
        evidence: 'e'.repeat(REVIEW_TEXT_MAX_CHARS),
      })),
    }),
    [],
  )
  // One invalid optional field must not be swallowed: each names itself.
  assert.match(
    payloadProblems('user-review', { purpose: 'x', reviewRequestId: '' })[0],
    /reviewRequestId/,
  )
  assert.match(
    payloadProblems('user-review', { purpose: 'x', verification: ['not an object'] })[0],
    /verification\[0\] must be an object/,
  )
})

test('the question payload accepts its bounds and refuses non-objects and empty ids', () => {
  const one = (spec) => payloadProblems('question', { questions: [spec] })
  assert.deepEqual(one({
    id: 'q1',
    prompt: 'p'.repeat(QUESTION_PROMPT_MAX_CHARS),
    mode: 'single',
    options: Array.from({ length: QUESTION_MAX_OPTIONS }, (_, index) => ({
      id: `o${index}`,
      label: 'l',
      description: 'd',
    })),
  }), [])
  assert.match(one({ id: '', prompt: 'p', mode: 'single' })[0], /questions\[0\]\.id/)
  assert.match(
    payloadProblems('question', { questions: ['not an object'] })[0],
    /questions\[0\] must be an object/,
  )
  assert.match(
    payloadProblems('question', { questions: 'q1' })[0],
    /payload\.questions must be an array/,
  )
  assert.match(
    one({ id: 'q1', prompt: 'p', mode: 'single', options: [{ id: 'o1', label: 'l', description: '' }] })[0],
    /description must be a non-empty string/,
  )
  assert.match(
    one({ id: 'q1', prompt: 'p', mode: 'single', options: ['not an object'] })[0],
    /options\[0\] must be an object/,
  )
})

test('answers accept a free-text reply and report the unanswerable one', () => {
  const payload = questionPayload()
  assert.deepEqual(answerProblems(payload, [{ questionId: 'q1', selected: ['o1'] }]), [])
  assert.deepEqual(answerProblems(payload, [{ questionId: 'q1', text: 'yes please' }]), [])
  assert.deepEqual(
    answerProblems(payload, [{ questionId: 'q1', text: 't'.repeat(QUESTION_TEXT_MAX_CHARS) }]),
    [],
  )
  assert.match(
    answerProblems(payload, [{ questionId: 'q1', text: 't'.repeat(QUESTION_TEXT_MAX_CHARS + 1) }])[0],
    /at most 500 characters/,
  )
  assert.deepEqual(
    answerProblems(payload, [{ questionId: 'q1' }]),
    ['question q1 has no answer'],
  )
})

test('the record refuses an invalid project, summary, timestamp and resolver', () => {
  assert.match(requestRecordProblems({ ...record(), projectId: '' })[0], /request\.projectId/)
  assert.match(requestRecordProblems({ ...record(), topicId: '' })[0], /request\.topicId/)
  assert.match(requestRecordProblems({ ...record(), summary: '' })[0], /request\.summary/)
  assert.match(requestRecordProblems({ ...record(), requestMessage: '' })[0], /request\.requestMessage/)
  assert.match(requestRecordProblems({ ...record(), updatedAt: 'not a date' })[0], /request\.updatedAt/)
  assert.ok(
    requestRecordProblems({ ...record(), resolvedAt: 'not a date' })
      .some((problem) => problem.includes('request.resolvedAt must be an ISO')),
  )
  assert.ok(
    requestRecordProblems({ ...record(), resolvedBy: 'robot' })
      .some((problem) => problem.includes("request.resolvedBy must be 'user', 'master' or null")),
  )
  assert.match(
    requestRecordProblems({ ...record(), resolvedAt: NOW.toISOString() }).join('; '),
    /resolvedAt must be null while the request is pending/,
  )
  assert.match(
    requestRecordProblems({ ...record(), resolvedBy: 'user' }).join('; '),
    /resolvedBy must be null while the request is pending/,
  )
})

test('an unknown kind or status adds only its own problem', () => {
  const unknownKind = requestRecordProblems({ ...record(), kind: 'other' })
  assert.deepEqual(unknownKind, ['request.kind must be one of user-review|authorization|question|plan'])
  const unknownStatus = requestRecordProblems({ ...record(), status: 'done', resolutionMessage: 'early' })
  assert.deepEqual(unknownStatus, ['request.status must be a known request status'])
})

test('a resolved record needs both timestamps and the resolver', () => {
  const resolved = applyResolution(record(), { status: 'passed', resolvedBy: 'user', now: NOW })
  assert.ok(
    requestRecordProblems({ ...resolved, resolvedBy: null })
      .some((problem) => problem.includes('request.resolvedBy is required once resolved')),
  )
  assert.ok(
    requestRecordProblems({ ...resolved, resolvedAt: null })
      .some((problem) => problem.includes('request.resolvedAt is required once resolved')),
  )
})

test('applyResolution refuses a status the kind does not offer', () => {
  assert.throws(
    () => applyResolution(record(), { status: 'allowed', resolvedBy: 'user', now: NOW }),
    (error) => error instanceof RequestSchemaError
      && error.problems.some((problem) => problem.includes('is not a terminal state of kind user-review')),
  )
})

test('the left message states a single question without a count', () => {
  assert.match(
    requestMessage('question', 'T', questionPayload()),
    /请你回答：Ship it\?$/,
  )
  assert.equal(requestMessage('question', 'T', { questions: [] }), '主题「T」请你回答：')
})

test('resolutionMessage and resolutionPrompt fall back to the status headline', () => {
  assert.equal(resolutionMessage('passed'), '已通过评审。')
  const pending = applyResolution(record(), { status: 'passed', resolvedBy: 'user', now: NOW })
  const withoutBlock = { ...pending, resolution: undefined, resolutionMessage: null }
  assert.equal(resolutionPrompt(withoutBlock), '已通过评审。')
  assert.deepEqual(requestRecordProblems(pending), [])
})

test('normalizeQuestion and normalizeVerification coerce non-object rows', () => {
  assert.deepEqual(normalizeQuestion(null, 0), { id: 'q1', prompt: '', mode: 'single' })
  assert.deepEqual(normalizeQuestion({ prompt: '  ship?  ', options: [null] }, 1), {
    id: 'q2',
    prompt: 'ship?',
    mode: 'single',
    options: [{ id: 'o1', label: '' }],
  })
  assert.deepEqual(normalizeVerification(null), { command: '', exitCode: Number.NaN, evidence: '' })
  assert.deepEqual(normalizeVerification({ command: ' c ', exitCode: 1.5, evidence: ' e ' }), {
    command: 'c',
    exitCode: Number.NaN,
    evidence: 'e',
  })
  assert.deepEqual(normalizeVerification({ command: 'c', exitCode: 2, evidence: 'e' }), {
    command: 'c',
    exitCode: 2,
    evidence: 'e',
  })
})

test('the resolution prompt is bounded at its documented cap with one ellipsis', () => {
  const questions = Array.from({ length: QUESTION_MAX_QUESTIONS }, (_, index) => ({
    id: `q${index + 1}`,
    prompt: 'p'.repeat(QUESTION_PROMPT_MAX_CHARS),
    mode: 'single',
    options: [{ id: 'o1', label: 'yes' }],
    allowText: true,
  }))
  const questionRecord = buildRequestRecord({
    requestId: 'req-q',
    projectId: 'example.com/acme/repo',
    topicId: 'topic-1',
    kind: 'question',
    title: 'Inbox backend',
    payload: { questions },
    now: NOW,
  })
  // Fill whole answers until the last question can carry the exact remainder,
  // keeping every answer inside its own documented cap.
  const promptWith = (filledAnswers, lastAnswerLength) => resolutionPrompt(applyResolution(questionRecord, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: questions.map((question, index) => ({
      questionId: question.id,
      selected: ['o1'],
      ...(index < filledAnswers
        ? { text: 'x'.repeat(QUESTION_TEXT_MAX_CHARS) }
        : index === questions.length - 1 && lastAnswerLength > 0
          ? { text: 'x'.repeat(lastAnswerLength) }
          : {}),
    })),
  }))
  let filled = 0
  let room = RESOLUTION_PROMPT_MAX_CHARS - Array.from(promptWith(0, 0)).length - 1
  while ((room > QUESTION_TEXT_MAX_CHARS || room < 1) && filled < questions.length - 1) {
    filled += 1
    room = RESOLUTION_PROMPT_MAX_CHARS - Array.from(promptWith(filled, 0)).length - 1
  }
  assert.ok(room >= 1 && room <= QUESTION_TEXT_MAX_CHARS, `the exact remainder ${room} fits one answer`)
  const exact = promptWith(filled, room)
  assert.equal(Array.from(exact).length, RESOLUTION_PROMPT_MAX_CHARS)
  assert.equal(exact.endsWith('…'), false)
  const past = promptWith(filled, room + 1)
  assert.equal(Array.from(past).length, RESOLUTION_PROMPT_MAX_CHARS)
  assert.equal(past.endsWith('…'), true)
})

test('the question payload accepts the cap of questions and refuses one more', () => {
  const row = (id) => ({ id, prompt: 'p', mode: 'single', options: [{ id: 'o1', label: 'l' }] })
  const exact = Array.from({ length: QUESTION_MAX_QUESTIONS }, (_, index) => row(`q${index}`))
  assert.deepEqual(payloadProblems('question', { questions: exact }), [])
  const expected = [`payload.questions must hold between 1 and ${QUESTION_MAX_QUESTIONS} entries`]
  assert.deepEqual(payloadProblems('question', {
    questions: [...exact, row('q-extra')],
  }), expected)
  assert.deepEqual(payloadProblems('question', { questions: [] }), expected)
})

test('duplicate question ids are reported once and id-less rows do not collide', () => {
  const row = (overrides = {}) => ({
    id: 'q1', prompt: 'p', mode: 'single', options: [{ id: 'o1', label: 'l' }], ...overrides,
  })
  const duplicates = payloadProblems('question', { questions: [row(), row()] })
  assert.deepEqual(duplicates.filter((problem) => problem.includes('duplicated')), [
    'payload.questions[1].id is duplicated: q1',
  ])
  const idless = payloadProblems('question', { questions: [{ prompt: 'a' }, { prompt: 'b' }] })
  assert.equal(idless.some((problem) => problem.includes('duplicated')), false, JSON.stringify(idless))
})

test('the payload byte cap is exact for a review payload', () => {
  const payloadAt = (shortLength, longExtra) => ({
    purpose: 'p',
    changedPaths: [
      ...Array.from({ length: REVIEW_MAX_CHANGED_PATHS - 1 }, () => 'a'.repeat(shortLength)),
      'a'.repeat(shortLength + longExtra),
    ],
  })
  const base = Buffer.byteLength(JSON.stringify(payloadAt(1, 0)), 'utf8')
  const shortLength = 1 + Math.floor((REQUEST_PAYLOAD_MAX_BYTES - base) / REVIEW_MAX_CHANGED_PATHS)
  const extra = REQUEST_PAYLOAD_MAX_BYTES - base - (shortLength - 1) * REVIEW_MAX_CHANGED_PATHS
  assert.deepEqual(payloadProblems('user-review', payloadAt(shortLength, extra)), [])
  const past = payloadAt(shortLength, extra + 1)
  assert.match(
    payloadProblems('user-review', past)[0],
    new RegExp(`payload is \\d+ bytes; the limit is ${REQUEST_PAYLOAD_MAX_BYTES}`),
  )
})

test('an answer naming an unknown option is reported as unknown, not as missing', () => {
  assert.deepEqual(
    answerProblems(questionPayload(), [{ questionId: 'q1', selected: ['o9'] }]),
    ['answer.selected for q1 names an unknown option: o9'],
  )
})

test('an answer on a question without options is unknown, not a crash', () => {
  const payload = { questions: [{ id: 'q1', prompt: 'p', mode: 'single' }] }
  assert.deepEqual(
    answerProblems(payload, [{ questionId: 'q1', selected: ['o1'] }]),
    ['answer.selected for q1 names an unknown option: o1'],
  )
})

test('a free-text answer is refused once when the question does not allow it', () => {
  const payload = questionPayload({
    questions: [{ id: 'q1', prompt: 'Ship it?', mode: 'single', options: [{ id: 'o1', label: 'yes' }] }],
  })
  assert.deepEqual(
    answerProblems(payload, [{ questionId: 'q1', text: 'hello' }]),
    ['question q1 does not accept a free-text answer'],
  )
})
