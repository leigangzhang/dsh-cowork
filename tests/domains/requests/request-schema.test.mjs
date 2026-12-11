import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

// `src/domains/requests/request-schema.ts` imports its siblings with the build's `.js`
// specifiers, so it is loaded after the shared hook.
const {
  REQUEST_MESSAGE_MAX_CHARS,
  REQUEST_PAYLOAD_MAX_BYTES,
  REQUEST_RECORD_VERSION,
  RESOLUTION_MESSAGE_MAX_CHARS,
  REVIEW_MAX_CHANGED_PATHS,
  REVIEW_MAX_VERIFICATION,
  QUESTION_MAX_OPTIONS,
  QUESTION_MAX_QUESTIONS,
  PLAN_PATH_MAX_CHARS,
  REVIEW_PURPOSE_MAX_CHARS,
} = await import('../../../src/panel/inbox-contract.ts')

// The schema module imports its siblings with the build's `.js` specifiers, so
// it is loaded after the hook above, not by a static import.
const {
  REQUEST_DELIVERY_ERROR_MAX_CHARS,
  RequestSchemaError,
  answerProblems,
  applyResolution,
  buildRequestRecord,
  defaultSummary,
  emptyDelivery,
  isRequestId,
  isRepoRelativePosixPath,
  normalizeComment,
  normalizeQuestion,
  parseRequestRecordText,
  payloadProblems,
  requestFileName,
  requestMessage,
  requestRecordProblems,
  resolutionMessage,
  resolutionPrompt,
} = await import('../../../src/domains/requests/request-schema.ts')

const NOW = new Date('2026-11-10T09:00:00.000Z')
const NOW_ISO = NOW.toISOString()

/** One valid user-review payload. */
const reviewPayload = (overrides = {}) => ({
  purpose: 'please review the inbox backend',
  changedPaths: ['src/domains/requests/request-schema.ts'],
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'ok' }],
  ...overrides,
})

/** One valid question payload (ids already minted). */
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

/** One plan payload. */
const planPayload = (overrides = {}) => ({ planPath: 'docs/plan.md', planTitle: 'Plan', ...overrides })

/** One valid record. */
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

test('buildRequestRecord writes one pending record with the persisted left message', () => {
  const built = record()
  assert.equal(built.version, REQUEST_RECORD_VERSION)
  assert.equal(built.status, 'pending')
  assert.equal(built.resolutionMessage, null)
  assert.deepEqual(built.delivery, emptyDelivery())
  assert.equal(built.createdAt, NOW_ISO)
  assert.equal(built.updatedAt, NOW_ISO)
  assert.match(built.requestMessage, /^主题「Inbox backend」请你审核：please review/)
  assert.deepEqual(requestRecordProblems(built), [])
})

test('the four kinds each get their own left-hand sentence', () => {
  assert.match(requestMessage('authorization', 'T', { summary: 'may I?' }), /等待你的授权：may I\?/)
  assert.match(
    requestMessage('question', 'T', { questions: [{ id: 'q1', prompt: 'one?', mode: 'single' }] }),
    /请你回答：one\?/,
  )
  assert.match(
    requestMessage('question', 'T', {
      questions: [
        { id: 'q1', prompt: 'one?', mode: 'single' },
        { id: 'q2', prompt: 'two?', mode: 'multi' },
      ],
    }),
    /（共 2 个问题）/,
  )
  assert.match(requestMessage('plan', 'T', { planPath: 'docs/plan.md', planTitle: 'PLAN' }), /请你确认计划《PLAN》/)
  assert.match(requestMessage('plan', 'T', { planPath: 'docs/plan.md' }), /请你确认计划：docs\/plan\.md/)
})

test('an over-long left message and right reply stay inside their caps', () => {
  const message = requestMessage('user-review', 'topic', { purpose: 'p'.repeat(REVIEW_PURPOSE_MAX_CHARS) })
  assert.ok(Array.from(message).length <= REQUEST_MESSAGE_MAX_CHARS)
  const reply = resolutionMessage('returned', 'c'.repeat(5000))
  assert.ok(Array.from(reply).length <= RESOLUTION_MESSAGE_MAX_CHARS)
  assert.ok(reply.endsWith('…'))
  assert.match(resolutionMessage('passed'), /已通过评审/)
  assert.match(resolutionMessage('void'), /作废/)
  assert.throws(() => resolutionMessage('pending'), RequestSchemaError)
})

test('defaultSummary derives a bounded list line from every payload', () => {
  assert.equal(defaultSummary('user-review', reviewPayload()), 'please review the inbox backend')
  assert.equal(defaultSummary('authorization', { summary: 'may I?' }), 'may I?')
  assert.equal(defaultSummary('question', questionPayload()), 'Ship it?')
  assert.equal(
    defaultSummary('plan', planPayload({ planTitle: undefined })),
    'docs/plan.md',
  )
})

test('payloadProblems accepts each kind and reports the malformed ones', () => {
  assert.deepEqual(payloadProblems('user-review', reviewPayload()), [])
  assert.deepEqual(payloadProblems('authorization', { summary: 'x', command: 'git push' }), [])
  assert.deepEqual(payloadProblems('question', questionPayload()), [])
  assert.deepEqual(payloadProblems('plan', planPayload()), [])

  assert.deepEqual(payloadProblems('user-review', null), ['payload must be a JSON object'])
  assert.match(payloadProblems('user-review', { purpose: '' })[0], /purpose/)
  assert.match(
    payloadProblems('user-review', { purpose: 'x', changedPaths: Array.from({ length: REVIEW_MAX_CHANGED_PATHS + 1 }, () => 'a') })[0],
    /changedPaths/,
  )
  assert.match(
    payloadProblems('user-review', {
      purpose: 'x',
      verification: Array.from({ length: REVIEW_MAX_VERIFICATION + 1 }, () => ({ command: 'c', exitCode: 0, evidence: 'e' })),
    })[0],
    /verification/,
  )
  assert.match(payloadProblems('user-review', { purpose: 'x', verification: [{ command: 'c', exitCode: 1.5, evidence: 'e' }] })[0], /exitCode/)
  assert.match(payloadProblems('authorization', { summary: 'x', command: 'c'.repeat(301) })[0], /command/)
  assert.match(payloadProblems('question', { questions: [] })[0], /between 1 and/)
  assert.match(
    payloadProblems('question', {
      questions: Array.from({ length: QUESTION_MAX_QUESTIONS + 1 }, (_, index) => ({
        id: `q${index}`, prompt: 'p', mode: 'single',
      })),
    })[0],
    /between 1 and/,
  )
  assert.match(
    payloadProblems('question', {
      questions: [{ id: 'q1', prompt: 'p', mode: 'single', options: Array.from({ length: QUESTION_MAX_OPTIONS + 1 }, (_, index) => ({ id: `o${index}`, label: 'l' })) }],
    })[0],
    /options/,
  )
  assert.match(payloadProblems('question', { questions: [{ id: 'q1', prompt: 'p', mode: 'sometimes' }] })[0], /mode/)
  assert.match(payloadProblems('plan', { planPath: '/etc/passwd' })[0], /planPath/)
  assert.match(payloadProblems('plan', { planPath: 'docs/../etc/passwd' })[0], /planPath/)
  assert.match(payloadProblems('plan', { planPath: 'docs\\plan.md' })[0], /planPath/)
  assert.match(payloadProblems('plan', { planPath: 'docs/plan.md', planTitle: 'x'.repeat(121) })[0], /planTitle/)
  assert.match(
    payloadProblems('authorization', { summary: 's', command: 'x'.repeat(REQUEST_PAYLOAD_MAX_BYTES) })[0],
    /bytes|command/,
  )

  // Each optional review field names its own refusal instead of inheriting the
  // purpose error.
  assert.match(
    payloadProblems('user-review', { purpose: 'x', changedPaths: 'src/a.ts' })[0],
    /changedPaths must be an array/,
  )
  assert.match(
    payloadProblems('user-review', { purpose: 'x', changedPaths: [''] })[0],
    /changedPaths\[0\]/,
  )
  assert.match(
    payloadProblems('user-review', { purpose: 'x', verification: 'npm test' })[0],
    /verification must be an array/,
  )
  assert.match(
    payloadProblems('user-review', { purpose: 'x', verification: [{ command: '', exitCode: 0, evidence: 'e' }] })[0],
    /command must be a non-empty string/,
  )
  assert.match(
    payloadProblems('user-review', { purpose: 'x', verification: [{ command: 'c', exitCode: 0, evidence: '' }] })[0],
    /evidence must be a non-empty string/,
  )
  assert.match(payloadProblems('authorization', { summary: '' })[0], /payload\.summary/)

  // Question shapes refuse a bad option, prompt, options container and flag.
  const question = (spec) => payloadProblems('question', { questions: [spec] })
  assert.match(
    question({ id: 'q1', prompt: 'p', mode: 'single', options: [{ id: '', label: 'l' }] })[0],
    /options\[0\]\.id/,
  )
  assert.match(
    question({ id: 'q1', prompt: 'p', mode: 'single', options: [{ id: 'o1', label: '' }] })[0],
    /options\[0\]\.label/,
  )
  assert.match(
    question({ id: 'q1', prompt: 'p', mode: 'single', options: [{ id: 'o1', label: 'l', recommended: 'yes' }] })[0],
    /recommended must be a boolean/,
  )
  assert.match(question({ id: 'q1', prompt: '', mode: 'single' })[0], /prompt must be a non-empty string/)
  assert.match(question({ id: 'q1', prompt: 'p', mode: 'single', options: 'o1' })[0], /options must be an array/)
  assert.match(question({ id: 'q1', prompt: 'p', mode: 'single', allowText: 'yes' })[0], /allowText must be a boolean/)

  // Every field is inside its own bound and the payload as a whole is refused.
  const bigButValid = {
    purpose: 'x',
    changedPaths: Array.from({ length: REVIEW_MAX_CHANGED_PATHS }, () => 'a'.repeat(200)),
  }
  assert.match(payloadProblems('user-review', bigButValid)[0], new RegExp(`the limit is ${REQUEST_PAYLOAD_MAX_BYTES}`))
})

test('requestRecordProblems validates the kind/status/payload combination and the pair', () => {
  assert.deepEqual(requestRecordProblems(record()), [])
  assert.match(requestRecordProblems({ ...record(), version: 2 })[0], /version/)
  assert.match(requestRecordProblems({ ...record(), requestId: '../escape' })[0], /requestId/)
  assert.match(requestRecordProblems({ ...record(), kind: 'other' })[0], /kind/)
  assert.match(requestRecordProblems({ ...record(), status: 'done' })[0], /status/)
  assert.match(
    requestRecordProblems({ ...record(), status: 'allowed' })[0],
    /not a terminal state of kind user-review/,
  )
  assert.match(
    requestRecordProblems({ ...record(), status: 'passed' })[0],
    /resolutionMessage|resolvedAt|resolvedBy/,
  )
  const resolved = applyResolution(record(), { status: 'passed', resolvedBy: 'user', now: NOW })
  assert.deepEqual(requestRecordProblems(resolved), [])
  assert.match(
    requestRecordProblems({ ...record(), resolutionMessage: 'too early' })[0],
    /must be null while the request is pending/,
  )
  assert.match(requestRecordProblems({ ...record(), createdAt: 'later' })[0], /createdAt/)
  assert.match(requestRecordProblems({ ...record(), delivery: { promptedAt: 'later', lastError: null } })[0], /promptedAt/)
  assert.match(
    requestRecordProblems({
      ...record(),
      delivery: { promptedAt: null, lastError: 'e'.repeat(REQUEST_DELIVERY_ERROR_MAX_CHARS + 1) },
    })[0],
    /lastError/,
  )
  assert.match(requestRecordProblems({ ...record(), title: 't'.repeat(121) })[0], /title/)
  assert.match(requestRecordProblems(null)[0], /JSON object/)
})

test('applyResolution writes the reply, the resolver and the timestamps', () => {
  const resolved = applyResolution(record(), {
    status: 'returned',
    comment: 'the dispatch table is not covered',
    resolvedBy: 'user',
    now: NOW,
  })
  assert.equal(resolved.status, 'returned')
  assert.equal(resolved.resolvedAt, NOW_ISO)
  assert.equal(resolved.resolvedBy, 'user')
  assert.match(resolved.resolutionMessage, /已退回评审/)
  assert.match(resolved.resolutionMessage, /dispatch table/)
  assert.throws(
    () => applyResolution(resolved, { status: 'passed', resolvedBy: 'user', now: NOW }),
    RequestSchemaError,
  )
})

test('a question resolution persists every answer and the full comment', () => {
  const pending = buildRequestRecord({
    requestId: 'req-q',
    projectId: 'example.com/acme/repo',
    topicId: 'topic-1',
    kind: 'question',
    title: 'Inbox backend',
    payload: questionPayload(),
    now: NOW,
  })
  const answers = [{ questionId: 'q1', selected: ['o1'] }]
  const resolved = applyResolution(pending, {
    status: 'answered',
    answers,
    comment: '  note to the topic  ',
    resolvedBy: 'user',
    now: NOW,
  })
  assert.deepEqual(resolved.resolution, { comment: 'note to the topic', answers })
  assert.deepEqual(requestRecordProblems(resolved), [])
  assert.match(resolved.resolutionMessage, /已回答全部问题/)
  assert.match(resolved.resolutionMessage, /yes/, 'the reply carries the chosen option label')
  assert.ok(Array.from(resolved.resolutionMessage).length <= RESOLUTION_MESSAGE_MAX_CHARS)
  const prompt = resolutionPrompt(resolved)
  assert.match(prompt, /Ship it\?/)
  assert.match(prompt, /答：yes/)
  assert.match(prompt, /备注：note to the topic/)
})

test('an old record without a resolution block still parses and prompts from its reply', () => {
  const resolved = applyResolution(record(), {
    status: 'returned',
    comment: 'legacy comment',
    resolvedBy: 'user',
    now: NOW,
  })
  const legacy = { ...resolved }
  delete legacy.resolution
  assert.deepEqual(requestRecordProblems(legacy), [])
  const parsed = parseRequestRecordText(JSON.stringify(legacy))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.record.resolution, undefined)
  assert.equal(resolutionPrompt(parsed.record), legacy.resolutionMessage)
})

test('a malformed resolution block is refused', () => {
  const resolved = applyResolution(record(), {
    status: 'passed',
    comment: 'ok',
    resolvedBy: 'user',
    now: NOW,
  })
  assert.match(requestRecordProblems({ ...resolved, resolution: 'nope' }).join(';'), /resolution must be an object/)
  assert.match(requestRecordProblems({ ...resolved, resolution: {} }).join(';'), /comment or answers/)
  assert.match(
    requestRecordProblems({ ...resolved, resolution: { comment: 'x'.repeat(2001) } }).join(';'),
    /at most 2000/,
  )
  assert.match(
    requestRecordProblems({ ...resolved, resolution: { answers: [{ questionId: 'q1', selected: ['o1'] }] } }).join(';'),
    /only allowed on a question request/,
  )
  const pending = record()
  assert.match(
    requestRecordProblems({ ...pending, resolution: { comment: 'too early' } }).join(';'),
    /only allowed once the request is resolved/,
  )
  const pendingQuestion = buildRequestRecord({
    requestId: 'req-q',
    projectId: 'example.com/acme/repo',
    topicId: 'topic-1',
    kind: 'question',
    title: 'Question',
    payload: questionPayload(),
    now: NOW,
  })
  const answered = applyResolution(pendingQuestion, {
    status: 'answered',
    answers: [{ questionId: 'q1', selected: ['o1'] }],
    resolvedBy: 'user',
    now: NOW,
  })
  const tampered = { ...answered, resolution: { answers: [{ questionId: 'q1', selected: ['o9'] }] } }
  assert.match(requestRecordProblems(tampered).join(';'), /unknown option/)
  const notAnArray = { ...answered, resolution: { answers: 'nope' } }
  assert.match(requestRecordProblems(notAnArray).join(';'), /answers must be an array of answers/)
})

test('answerProblems validates questions, options, single mode and free text', () => {
  const payload = questionPayload()
  assert.deepEqual(answerProblems(payload, [{ questionId: 'q1', selected: ['o1'] }]), [])
  assert.deepEqual(answerProblems(payload, [{ questionId: 'q1', text: 'yes please' }]), [])
  assert.match(answerProblems(payload, undefined)[0], /array/)
  assert.match(answerProblems(payload, [])[0], /was not answered/)
  assert.match(answerProblems(payload, [{ questionId: 'q9', selected: ['o1'] }])[0], /unknown question/)
  assert.match(answerProblems(payload, [{ questionId: 'q1', selected: ['o9'] }])[0], /unknown option/)
  assert.match(
    answerProblems(
      { questions: [{ id: 'q1', prompt: 'p', mode: 'single', options: [{ id: 'o1', label: 'a' }, { id: 'o2', label: 'b' }] }] },
      [{ questionId: 'q1', selected: ['o1', 'o2'] }],
    )[0],
    /accepts one selection/,
  )
  assert.match(
    answerProblems({ questions: [{ id: 'q1', prompt: 'p', mode: 'single' }] }, [{ questionId: 'q1', text: 'x'.repeat(501) }])[0],
    /at most 500/,
  )
  assert.match(
    answerProblems({ questions: [{ id: 'q1', prompt: 'p', mode: 'single' }] }, [{ questionId: 'q1', text: 'x' }])[0],
    /does not accept a free-text/,
  )
  assert.match(answerProblems(payload, [{ questionId: 'q1' }])[0], /has no answer/)
  // A malformed answer row is named before the missing answers it implies.
  assert.match(answerProblems(payload, [null])[0], /non-empty questionId/)
  assert.match(answerProblems(payload, [{ questionId: '  ' }])[0], /non-empty questionId/)
  assert.match(
    answerProblems(payload, [{ questionId: 'q1', selected: ['o1'] }, { questionId: 'q1', text: 'x' }])[0],
    /answered twice/,
  )
  assert.match(answerProblems(payload, [{ questionId: 'q1', selected: 'o1' }])[0], /array of option ids/)
  assert.match(answerProblems(payload, [{ questionId: 'q1', text: 42 }])[0], /must be a string/)
})

test('parseRequestRecordText round-trips and refuses damaged documents', () => {
  const parsed = parseRequestRecordText(JSON.stringify(record()))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.record.requestId, 'req-1')
  assert.equal(parseRequestRecordText('{not json').ok, false)
  assert.match(parseRequestRecordText('{not json').problems[0], /invalid JSON/)
  assert.equal(parseRequestRecordText('{not json').problems[0].includes('SyntaxError'), false)
  const invalid = parseRequestRecordText(JSON.stringify({ ...record(), status: 'passed' }))
  assert.equal(invalid.ok, false)
})

test('ids, file names, comments and repo-relative paths are guarded', () => {
  assert.equal(isRequestId('2b7f2a1e-0d3c-4d5e-8f90-abcdefabcdef'), true)
  assert.equal(isRequestId('req-1'), true)
  assert.equal(isRequestId('../escape'), false)
  assert.equal(isRequestId('req.1'), false)
  assert.equal(isRequestId(''), false)
  assert.equal(requestFileName('req-1'), 'req-1.json')
  assert.throws(() => requestFileName('../x'), RequestSchemaError)

  assert.equal(normalizeComment(undefined), null)
  assert.equal(normalizeComment('  '), null)
  assert.equal(normalizeComment('  why  '), 'why')
  assert.equal(normalizeComment(3), 'invalid')
  assert.equal(normalizeComment('x'.repeat(2000)), 'x'.repeat(2000))
  assert.equal(normalizeComment('x'.repeat(2001)), 'invalid')

  assert.equal(isRepoRelativePosixPath('docs/plan.md', PLAN_PATH_MAX_CHARS), true)
  assert.equal(isRepoRelativePosixPath('/abs/plan.md', PLAN_PATH_MAX_CHARS), false)
  assert.equal(isRepoRelativePosixPath('a/../b', PLAN_PATH_MAX_CHARS), false)
  assert.equal(isRepoRelativePosixPath('a//b', PLAN_PATH_MAX_CHARS), false)
  assert.equal(isRepoRelativePosixPath('C:/x', PLAN_PATH_MAX_CHARS), false)
  assert.equal(isRepoRelativePosixPath('', PLAN_PATH_MAX_CHARS), false)
})

test('normalizeQuestion mints the ids the resolve route validates against', () => {
  const question = normalizeQuestion({ prompt: '  pick  ', mode: 'multi', options: [{ label: ' one ', recommended: true }, { label: 'two', description: 'second' }], allowText: true }, 0)
  assert.equal(question.id, 'q1')
  assert.equal(question.prompt, 'pick')
  assert.equal(question.mode, 'multi')
  assert.deepEqual(question.options.map((option) => option.id), ['o1', 'o2'])
  assert.deepEqual(question.options[0], { id: 'o1', label: 'one', recommended: true })
  assert.deepEqual(question.options[1], { id: 'o2', label: 'two', description: 'second' })
  assert.equal(question.allowText, true)
  const fallback = normalizeQuestion({}, 2)
  assert.equal(fallback.id, 'q3')
  assert.equal(fallback.mode, 'single')
  assert.equal(fallback.options, undefined)
})

test('buildRequestRecord refuses an invalid input instead of persisting it', () => {
  assert.throws(
    () => record({ payload: { purpose: '' } }),
    (error) => error instanceof RequestSchemaError && error.problems.length > 0,
  )
  assert.throws(
    () => record({ requestId: 'bad id' }),
    RequestSchemaError,
  )
})

test('a resolved record reports an empty reply message', () => {
  const resolved = applyResolution(record(), { status: 'passed', resolvedBy: 'user', now: NOW })
  assert.deepEqual(requestRecordProblems({ ...resolved, resolutionMessage: '' }), [
    `request.resolutionMessage must be a non-empty string of at most ${RESOLUTION_MESSAGE_MAX_CHARS} characters once resolved`,
  ])
})

test('a question without entries has an empty default summary and a report', () => {
  assert.equal(defaultSummary('question', { questions: [] }), '')
})

test('the reply summary names each answered question with its text once', () => {
  const question = buildRequestRecord({
    requestId: 'req-q',
    projectId: 'example.com/acme/repo',
    topicId: 'topic-1',
    kind: 'question',
    title: 'Inbox backend',
    payload: questionPayload(),
    now: NOW,
  })
  const answered = applyResolution(question, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: [{ questionId: 'q1', selected: ['o1'], text: 'yes please' }],
  })
  assert.equal(answered.resolutionMessage, '已回答全部问题。答案：第1题：yes、yes please')

  const selectedOnly = applyResolution(question, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: [{ questionId: 'q1', selected: ['o1'] }],
  })
  assert.equal(selectedOnly.resolutionMessage, '已回答全部问题。答案：第1题：yes')
})

test('the wake-up prompt lists the stored answers and the comment only when present', () => {
  const question = buildRequestRecord({
    requestId: 'req-q',
    projectId: 'example.com/acme/repo',
    topicId: 'topic-1',
    kind: 'question',
    title: 'Inbox backend',
    payload: questionPayload(),
    now: NOW,
  })
  const answered = applyResolution(question, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: [{ questionId: 'q1', selected: ['o1'] }],
  })
  const prompt = resolutionPrompt(answered)
  assert.match(prompt, /第1题：Ship it\?/)
  assert.match(prompt, /答：yes/)
  assert.equal(prompt.includes('备注：'), false)

  const freeText = applyResolution(question, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: [{ questionId: 'q1', text: 'hello' }],
  })
  assert.match(resolutionPrompt(freeText), /答：hello/)

  const commented = applyResolution(question, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: [{ questionId: 'q1', selected: ['o1'] }],
    comment: 'ship it',
  })
  assert.match(resolutionPrompt(commented), /备注：ship it/)
})

test('a stored answers block on a review record is ignored by the prompt', () => {
  const resolved = applyResolution(record(), { status: 'passed', resolvedBy: 'user', now: NOW })
  const crafted = { ...resolved, resolution: { answers: [{ questionId: 'q1', selected: ['o1'] }] } }
  assert.equal(resolutionPrompt(crafted), '主题「Inbox backend」已通过评审。')
})

test('an empty answer list leaves no resolution block on the record', () => {
  const resolved = applyResolution(record(), {
    status: 'passed',
    resolvedBy: 'user',
    now: NOW,
    answers: [],
  })
  assert.equal(resolved.resolution, undefined)
})

test('a resolution answers block must be an array and is validated only under a valid payload', () => {
  const base = {
    ...record(),
    kind: 'question',
    status: 'answered',
    resolutionMessage: '已回答全部问题。',
    resolvedAt: NOW_ISO,
    resolvedBy: 'user',
    payload: { questions: [{ id: 'q1', prompt: 'Ship it?', mode: 'single', options: [{ id: 'o1', label: 'yes' }] }] },
  }
  assert.ok(
    requestRecordProblems({ ...base, resolution: { answers: 'nope' } })
      .some((problem) => problem.includes('request.resolution.answers must be an array of answers')),
  )
  const invalidPayload = { ...base, payload: { questions: [] } }
  const problems = requestRecordProblems({
    ...invalidPayload,
    resolution: { answers: [{ questionId: 'ghost', selected: ['o1'] }] },
  })
  assert.equal(problems.some((problem) => problem.startsWith('request.resolution answer')), false, problems.join('; '))
})

test('an unknown selected id is rendered by its own id in the prompt', () => {
  const question = buildRequestRecord({
    requestId: 'req-q',
    projectId: 'example.com/acme/repo',
    topicId: 'topic-1',
    kind: 'question',
    title: 'Inbox backend',
    payload: questionPayload(),
    now: NOW,
  })
  const answered = applyResolution(question, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: [{ questionId: 'q1', selected: ['o1'] }],
  })
  const crafted = {
    ...answered,
    resolution: { answers: [{ questionId: 'q1', selected: ['ghost'] }] },
  }
  assert.match(resolutionPrompt(crafted), /答：ghost/)
})

test('a free-text-only answer is named once in the reply, without an empty option separator', () => {
  const question = buildRequestRecord({
    requestId: 'req-q',
    projectId: 'example.com/acme/repo',
    topicId: 'topic-1',
    kind: 'question',
    title: 'Inbox backend',
    payload: questionPayload(),
    now: NOW,
  })
  const answered = applyResolution(question, {
    status: 'answered',
    resolvedBy: 'user',
    now: NOW,
    answers: [{ questionId: 'q1', text: 'hello' }],
  })

  assert.equal(answered.resolutionMessage, '已回答全部问题。答案：第1题：hello')
})

