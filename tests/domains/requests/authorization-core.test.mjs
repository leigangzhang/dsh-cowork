import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

/**
 * The shared authorization decision core against injected ports: the pre-check
 * and the lock-scoped re-read, the cross-file transaction failure order, card
 * classification, and the post-commit activity/notice/prompt failures. The
 * route-level transaction against a real store lives in
 * `authorization-transaction.test.mjs`; this file pins the branches that only a
 * collaborator failure or a torn index can reach.
 */

const {
  resolveAuthorizationDecision,
  settleAuthorizationRequestRecord,
} = await import('../../../src/domains/requests/authorization-decision.ts')
const { buildRequestRecord, applyResolution } = await import('../../../src/domains/requests/request-schema.ts')

const NOW = new Date('2026-11-13T10:00:00.000Z')
const NOW_ISO = NOW.toISOString()
const MASTER = 'session-master'
const TOPIC = 'session-topic'
const REQUEST_ID = 'req-1'

/** One topic blocked on the suite's pending authorization. */
function pendingTopic(overrides = {}) {
  return {
    topicId: TOPIC,
    title: 'Authorization core',
    status: 'idle',
    awaitingReview: false,
    blocked: true,
    blockedReason: 'authorization',
    blockedFromStatus: 'idle',
    blockedAt: NOW_ISO,
    scope: 'inbox',
    ownedPaths: [],
    aliases: [],
    digest: 'working',
    cwd: '/repo',
    legacyCheckoutPath: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    lastActiveAt: NOW_ISO,
    lastDeliveryConfirmedAt: null,
    resolvedAt: null,
    resolvedBy: null,
    authorization: { requestId: REQUEST_ID, summary: 'may I push?', requestedAt: NOW_ISO },
    ...overrides,
  }
}

/** One index document holding the pending topic. */
function projectDocument(topic = pendingTopic(), overrides = {}) {
  return {
    version: 2,
    projectId: 'p',
    masterSessionId: MASTER,
    createdAt: NOW_ISO,
    topics: [topic],
    workItems: [],
    ...overrides,
  }
}

/** One pending authorization card. */
function pendingCard() {
  return buildRequestRecord({
    requestId: REQUEST_ID,
    projectId: 'p',
    topicId: TOPIC,
    kind: 'authorization',
    title: 'Authorization core',
    payload: { summary: 'may I push?' },
    now: NOW,
  })
}

/** A card store whose read and write share one record. */
function fakeCard(record = pendingCard(), options = {}) {
  let current = record
  return {
    get current() {
      return current
    },
    async read() {
      return current
    },
    async updateUnlocked(_requestId, mutator) {
      if (options.writtenStatus !== undefined) {
        return { ...current, status: options.writtenStatus }
      }
      const next = mutator(current)
      if (next !== null) current = next
      return next
    },
  }
}

/**
 * Fake project store. Every method mirrors the real store's documented
 * behavior; `mutateSees`, `mutateResult`, `readFailures` and
 * `mutateThrowsAfterApply` are the collaborator failures under test.
 */
function fakeStore(initial = projectDocument(), options = {}) {
  let current = initial
  const activity = [...(options.activity ?? [])]
  const calls = { mutations: 0, reads: 0, appends: [] }
  const logs = []
  let readIndexCalls = 0
  const store = {
    async readIndexDocument() {
      readIndexCalls += 1
      calls.reads = readIndexCalls
      const failure = options.readFailures?.[readIndexCalls - 1]
      if (failure) throw new Error(failure)
      return current
    },
    async readActivity() {
      return { events: [...activity] }
    },
    async appendActivity(event) {
      calls.appends.push(event.type)
      const failure = options.appendFailures?.shift()
      if (failure) throw new Error(failure)
      activity.push(event)
    },
    async withWriteLock(operation) {
      return operation()
    },
    async mutateIndexDocumentUnlocked(mutator) {
      calls.mutations += 1
      if (options.mutateThrowsBeforeApply === true) {
        throw new Error(options.mutateError ?? 'store/invalid: lock failed before the mutation')
      }
      const base = options.mutateSees === undefined ? current : options.mutateSees(current)
      const next = mutator(base)
      if (options.mutateThrowsAfterApply === true && calls.mutations === 1) {
        throw new Error(options.mutateError ?? 'store/invalid: write failed after rename')
      }
      if (options.mutateResult !== undefined) {
        current = options.mutateResult
        return current
      }
      if (next === null) return base
      current = next
      return next
    },
  }
  return {
    store,
    calls,
    activity,
    logs,
    get document() {
      return current
    },
  }
}

/** The activity row `recordedDecision` reads for an idempotent replay. */
function decisionEvent(decision = 'allow') {
  return {
    eventId: 'event-auth-decided',
    time: NOW_ISO,
    type: 'authorization-resolved',
    topicId: TOPIC,
    summary: 'authorization allowed',
    details: { topicId: TOPIC, requestId: REQUEST_ID, noticeId: null, decision },
  }
}

/** The base input every direct core call starts from. */
function coreInput(store, overrides = {}) {
  return {
    store,
    repoPath: '/repo',
    topicId: TOPIC,
    requestId: REQUEST_ID,
    decision: 'allow',
    sessionId: MASTER,
    now: NOW,
    log: () => {},
    ...overrides,
  }
}

test('the core refuses an unknown topic before taking the write lock', async () => {
  const empty = fakeStore({ ...projectDocument(), topics: [] })

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(empty.store)),
    (error) => error.code === 'topic/not-found',
  )
  assert.equal(empty.calls.reads, 1)
  assert.equal(empty.calls.mutations, 0)
})

test('the lock re-read re-checks permission and the pending request id', async () => {
  const permission = fakeStore(projectDocument(), {
    mutateSees: (document) => ({ ...document, masterSessionId: 'session-other' }),
  })
  await assert.rejects(
    resolveAuthorizationDecision(coreInput(permission.store)),
    (error) => error.code === 'authorization/not-allowed',
  )
  assert.equal(permission.calls.mutations, 1)
  assert.deepEqual(permission.calls.appends, [])

  const mismatch = fakeStore(projectDocument(), {
    mutateSees: (document) => ({
      ...document,
      topics: document.topics.map((topic) => ({
        ...topic,
        authorization: { ...topic.authorization, requestId: 'req-other' },
      })),
    }),
  })
  await assert.rejects(
    resolveAuthorizationDecision(coreInput(mismatch.store)),
    (error) => error.code === 'authorization/mismatch',
  )
})

test('a write that may have landed is checked and restored before the original error escapes', async () => {
  const seeded = fakeStore(projectDocument(), {
    readFailures: [null, 'index unreadable during recovery'],
    mutateThrowsAfterApply: true,
  })
  await assert.rejects(
    resolveAuthorizationDecision(coreInput(seeded.store, { requestCard: fakeCard() })),
    /write failed after rename/,
  )
  assert.equal(seeded.calls.mutations, 2, 'the transaction restores the document it snapshotted')
  assert.notEqual(seeded.document.topics[0].authorization, null, 'the restore keeps the pending block')
})

test('an index that lost the topic while replaying an absent pending reports internal', async () => {
  const { store } = fakeStore(projectDocument(), {
    activity: [decisionEvent('allow')],
    mutateSees: (document) => ({ ...document, topics: [] }),
  })
  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store)),
    (error) => error.code === 'internal',
  )
})

test('a committed decision whose index lost the topic reports internal, not a half outcome', async () => {
  const { store } = fakeStore(projectDocument(), {
    mutateResult: { ...projectDocument(), topics: [] },
  })
  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard() })),
    (error) => error.code === 'internal',
  )
})

test('a card written with another terminal status is classified as a conflict', async () => {
  const card = fakeCard(pendingCard(), { writtenStatus: 'denied' })
  const { store } = fakeStore()
  const outcome = await resolveAuthorizationDecision(coreInput(store, { requestCard: card }))

  assert.equal(outcome.changed, true)
  assert.equal(outcome.cardSettled, 'conflict')
  assert.equal(outcome.cardRecord.status, 'denied')
})

test('a recovery that loses the card before the lock does not write a second decision', async () => {
  const requested = {
    eventId: 'event-auth-requested',
    time: NOW_ISO,
    type: 'authorization-requested',
    topicId: TOPIC,
    summary: 'requested authorization',
    details: { topicId: TOPIC, requestId: REQUEST_ID, notice: {} },
  }
  const baseCard = pendingCard()
  let reads = 0
  const racingCard = {
    async read() {
      reads += 1
      return reads === 1 ? baseCard : { ...baseCard, status: 'allowed' }
    },
    async updateUnlocked() {
      throw new Error('the recovery must not settle a card that already lost the race')
    },
  }
  const { store, calls } = fakeStore(projectDocument(pendingTopic({
    authorization: null,
    blockedReason: 'handoff',
    blockedFromStatus: 'active',
  })), { activity: [requested] })

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { requestCard: racingCard })),
    (error) => error.code === 'authorization/not-found',
  )
  assert.equal(calls.mutations, 0, 'the index is not written after the card is gone')
  assert.equal(reads, 2, 'the recovery re-checks the card under the lock')
})

test('recovery without the authorization-requested activity stays not-found', async () => {
  const { store, calls } = fakeStore(projectDocument(pendingTopic({
    authorization: null,
    blockedReason: 'handoff',
    blockedFromStatus: 'active',
  })), { activity: [] })

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard() })),
    (error) => error.code === 'authorization/not-found',
  )
  assert.equal(calls.mutations, 0, 'a pending card without durable ask evidence is not decidable')
})

test('a deferred prompt is returned instead of fired, and a non-deferred one reports its failure', async () => {
  const deferred = await resolveAuthorizationDecision(coreInput(fakeStore().store, {
    requestCard: fakeCard(),
    deferPrompt: true,
    promptSession: async () => ({ accepted: true }),
  }))
  assert.equal(deferred.prompted, false)
  assert.match(deferred.promptText, /授权请求已允许/)

  const refused = await resolveAuthorizationDecision(coreInput(fakeStore().store, {
    requestCard: fakeCard(),
    promptSession: async () => ({ accepted: false }),
  }))
  assert.equal(refused.prompted, false)
  assert.equal(refused.promptError, 'the host refused the queue prompt')

  const logs = []
  const thrown = await resolveAuthorizationDecision(coreInput(fakeStore().store, {
    requestCard: fakeCard(),
    promptSession: async () => {
      throw new Error('queue closed')
    },
    log: (message) => logs.push(message),
  }))
  assert.equal(thrown.prompted, false)
  assert.match(thrown.promptError, /queue closed/)
  assert.ok(logs.some((line) => line.includes('was not prompted')), logs.join('\n'))
})

test('post-commit activity and notice failures are logged, never rolled back', async () => {
  const activity = [{
    eventId: 'event-auth-1',
    time: NOW_ISO,
    type: 'authorization-requested',
    topicId: TOPIC,
    summary: 'requested authorization',
    details: { topicId: TOPIC, requestId: REQUEST_ID, notice: {} },
  }]
  const logs = []
  const { store, calls } = fakeStore(projectDocument(), {
    activity,
    appendFailures: ['activity sink full', 'settled activity sink full'],
  })
  // `capabilities()` runs outside the notice helper's own try/catch, so this is
  // the one port failure that reaches the core's catch.
  const noticePort = {
    capabilities: () => {
      throw new Error('notice channel broken')
    },
    append: async () => 'delivered',
    update: async () => 'delivered',
  }

  const outcome = await resolveAuthorizationDecision(coreInput(store, {
    requestCard: fakeCard(),
    noticePort,
    log: (message) => logs.push(message),
  }))

  assert.equal(outcome.changed, true)
  assert.equal(outcome.noticeId, 'event-auth-1')
  assert.deepEqual(calls.appends, ['authorization-resolved', 'request-resolved'])
  assert.ok(logs.some((line) => line.startsWith('panel authorization: activity not recorded')), logs.join('\n'))
  assert.equal(logs.some((line) => line.includes('notice null was not updated')), false, logs.join('\n'))
  assert.ok(logs.some((line) => line.includes('notice event-auth-1 was not updated')), logs.join('\n'))
  assert.ok(logs.some((line) => line.includes('settled, activity not recorded')), logs.join('\n'))
})

test('settling a card on its own logs a failed request-resolved activity', async () => {
  const logs = []
  const { store } = fakeStore(projectDocument(), { appendFailures: ['activity sink full'] })

  const outcome = await settleAuthorizationRequestRecord({
    store,
    repoPath: '/repo',
    topicId: TOPIC,
    requestId: REQUEST_ID,
    decision: 'allow',
    now: NOW,
    promptedAt: NOW_ISO,
    promptError: null,
    requestCard: fakeCard(),
    log: (message) => logs.push(message),
  })

  assert.equal(outcome, 'settled')
  assert.ok(logs.some((line) => line.includes('settled, activity not recorded')), logs.join('\n'))
})

test('a replay reads only the resolved event of this topic and request', async () => {
  const resolved = (overrides = {}) => ({
    eventId: 'event-auth-decided',
    time: NOW_ISO,
    type: 'authorization-resolved',
    topicId: TOPIC,
    summary: 'authorization resolved',
    details: { topicId: TOPIC, requestId: REQUEST_ID, noticeId: 'notice-mine', decision: 'allow' },
    ...overrides,
  })
  const activity = [
    resolved({
      eventId: 'event-wrong-type',
      type: 'authorization-requested',
      details: { topicId: TOPIC, requestId: REQUEST_ID, noticeId: 'notice-wrong-type', decision: 'allow' },
    }),
    resolved({
      eventId: 'event-other-topic',
      topicId: 'topic-other',
      details: { topicId: 'topic-other', requestId: REQUEST_ID, noticeId: 'notice-other-topic', decision: 'deny' },
    }),
    resolved({
      eventId: 'event-other-request',
      details: { topicId: TOPIC, requestId: 'req-other', noticeId: 'notice-other-request', decision: 'deny' },
    }),
    resolved({
      eventId: 'event-bad-decision',
      details: { topicId: TOPIC, requestId: REQUEST_ID, noticeId: 'notice-bad-decision', decision: 'maybe' },
    }),
    resolved({ eventId: 'event-mine' }),
  ]
  const { store, calls } = fakeStore(projectDocument(pendingTopic({ authorization: null })), { activity })

  const outcome = await resolveAuthorizationDecision(coreInput(store))

  assert.equal(outcome.changed, false)
  assert.equal(outcome.decision, 'allow')
  assert.equal(outcome.noticeId, 'notice-mine')
  assert.equal(calls.mutations, 0)
})

test('a replay keeps only a string notice id', async () => {
  const { store } = fakeStore(projectDocument(pendingTopic({ authorization: null })), {
    activity: [{
      eventId: 'event-auth-decided',
      time: NOW_ISO,
      type: 'authorization-resolved',
      topicId: TOPIC,
      summary: 'authorization resolved',
      details: { topicId: TOPIC, requestId: REQUEST_ID, noticeId: 123, decision: 'allow' },
    }],
  })

  const outcome = await resolveAuthorizationDecision(coreInput(store))

  assert.equal(outcome.changed, false)
  assert.equal(outcome.noticeId, null)
})

test('a recovery refuses a card that is not this topic\'s pending authorization', async () => {
  const requested = {
    eventId: 'event-requested',
    time: NOW_ISO,
    type: 'authorization-requested',
    topicId: TOPIC,
    summary: 'asked',
    details: { topicId: TOPIC, requestId: REQUEST_ID, notice: {} },
  }
  const card = pendingCard()
  const notThisAuthorization = [
    { ...card, kind: 'user-review' },
    { ...card, topicId: 'topic-other' },
    { ...card, status: 'allowed' },
  ]
  for (const record of notThisAuthorization) {
    const { store, calls } = fakeStore(projectDocument(pendingTopic({
      authorization: null,
      blockedReason: 'handoff',
      blockedFromStatus: 'active',
    })), { activity: [requested] })

    await assert.rejects(
      resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard(record) })),
      (error) => error.code === 'authorization/not-found',
    )
    assert.equal(calls.mutations, 0, `the refusal for kind ${record.kind} and topic ${record.topicId} writes nothing`)
  }
})

test('a decision updates this request\'s own authorization notice', async () => {
  const requested = (eventId, requestId) => ({
    eventId,
    time: NOW_ISO,
    type: 'authorization-requested',
    topicId: TOPIC,
    summary: 'asked',
    details: { topicId: TOPIC, requestId, notice: {} },
  })
  const { store } = fakeStore(projectDocument(), {
    activity: [requested('event-other', 'req-other'), requested('event-mine', REQUEST_ID)],
  })

  const outcome = await resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard() }))

  assert.equal(outcome.changed, true)
  assert.equal(outcome.noticeId, 'event-mine')
})

test('a pending authorization for another request is refused before the write lock', async () => {
  const topic = pendingTopic({
    authorization: { requestId: 'req-other', summary: 'another ask', requestedAt: NOW_ISO },
  })
  const { store, calls } = fakeStore(projectDocument(topic))

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store)),
    (error) => error.code === 'authorization/mismatch',
  )
  assert.equal(calls.mutations, 0)
})

test('a session that is neither master nor topic is refused before the write lock', async () => {
  const { store, calls } = fakeStore()

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { sessionId: 'session-intruder' })),
    (error) => error.code === 'authorization/not-allowed',
  )
  assert.equal(calls.mutations, 0)
})

test('a write failure before the snapshot never restores the index', async () => {
  const { store, calls } = fakeStore(projectDocument(), {
    mutateThrowsBeforeApply: true,
    mutateError: 'store/invalid: lock failed before the mutation',
  })

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard() })),
    /lock failed before the mutation/,
  )
  assert.equal(calls.mutations, 1, 'a failure before the snapshot has nothing to restore')
})

test('a failed write that did not land is not restored', async () => {
  const { store, calls } = fakeStore(projectDocument(), {
    mutateThrowsAfterApply: true,
    mutateError: 'store/invalid: directory fsync failed',
  })

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard() })),
    /directory fsync failed/,
  )
  assert.equal(calls.mutations, 1, 'the index still shows the pending authorization, so nothing is restored')
})

test('deciding one topic leaves the other topics untouched', async () => {
  const other = {
    ...pendingTopic(),
    topicId: 'session-other',
    authorization: { requestId: 'req-9', summary: 'other ask', requestedAt: NOW_ISO },
  }
  const { store } = fakeStore(projectDocument(pendingTopic(), { topics: [pendingTopic(), other] }))

  const outcome = await resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard() }))

  assert.equal(outcome.changed, true)
  assert.equal(outcome.document.topics.length, 2)
  const untouched = outcome.document.topics.find((topic) => topic.topicId === 'session-other')
  assert.equal(untouched.authorization.requestId, 'req-9')
})

test('a decision whose card stays pending reports it as absent with the card record', async () => {
  const card = fakeCard()
  const fake = fakeStore()
  const outcome = await resolveAuthorizationDecision(coreInput(fake.store, {
    requestCard: card,
    settleCard: () => null,
  }))

  assert.equal(outcome.cardSettled, 'absent')
  assert.equal(outcome.cardRecord, card.current)
  assert.deepEqual(fake.calls.appends, ['authorization-resolved'], 'an unchanged card writes no resolution row')
})

test('a card that changed status between read and write is not settled', async () => {
  const base = pendingCard()
  const racingCard = {
    async read() {
      return base
    },
    async updateUnlocked(_requestId, mutator) {
      return mutator({ ...base, status: 'allowed' })
    },
  }
  const outcome = await resolveAuthorizationDecision(coreInput(fakeStore().store, { requestCard: racingCard }))

  assert.equal(outcome.cardSettled, 'absent')
  assert.equal(outcome.cardRecord, null)
})

test('settleAuthorizationRequestRecord settles inside the card write lock', async () => {
  const base = pendingCard()
  const steps = []
  const card = {
    async read() {
      return base
    },
    async withWriteLock(operation) {
      steps.push('lock')
      return operation()
    },
    async updateUnlocked(_requestId, mutator) {
      steps.push('update')
      return mutator(base)
    },
  }

  const outcome = await settleAuthorizationRequestRecord({
    store: fakeStore().store,
    repoPath: '/repo',
    topicId: TOPIC,
    requestId: REQUEST_ID,
    decision: 'allow',
    now: NOW,
    promptedAt: NOW_ISO,
    promptError: null,
    requestCard: card,
    log: () => {},
  })

  assert.equal(outcome, 'settled')
  assert.deepEqual(steps, ['lock', 'update'])
})

test('a denied decision records an empty notice id and a deny action', async () => {
  const fake = fakeStore()

  const outcome = await resolveAuthorizationDecision(coreInput(fake.store, {
    requestCard: fakeCard(),
    decision: 'deny',
  }))

  assert.equal(outcome.noticeId, null)
  const decided = fake.activity.find((event) => event.type === 'authorization-resolved')
  assert.equal(decided.details.noticeId, '')
  const settled = fake.activity.find((event) => event.type === 'request-resolved')
  assert.equal(settled.details.action, 'deny')
})

test('a decision without a card appends only the authorization event', async () => {
  const fake = fakeStore()

  const outcome = await resolveAuthorizationDecision(coreInput(fake.store, { requestCard: fakeCard(null) }))

  assert.equal(outcome.cardSettled, 'absent')
  assert.deepEqual(fake.calls.appends, ['authorization-resolved'])
  assert.deepEqual(fake.logs, [])
})

test('a decision waiting on a resolved topic settles nothing', async () => {
  const base = pendingCard()
  const updates = []
  const card = {
    async read() {
      return base
    },
    async updateUnlocked() {
      updates.push('write')
      return null
    },
  }
  const { store } = fakeStore(projectDocument(), {
    mutateSees: (document) => ({
      ...document,
      topics: document.topics.map((topic) => ({ ...topic, status: 'resolved' })),
    }),
  })

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { requestCard: card })),
    (error) => error.code === 'authorization/not-found',
  )
  assert.deepEqual(updates, [])
})

test('a decision without a prompt session reports no prompt at all', async () => {
  const outcome = await resolveAuthorizationDecision(coreInput(fakeStore().store, { requestCard: fakeCard() }))

  assert.equal(outcome.prompted, false)
  assert.equal(outcome.promptText, null)
  assert.equal(outcome.promptError, null)
})

test('the topic session deciding its own authorization is not prompted', async () => {
  const prompts = []
  const outcome = await resolveAuthorizationDecision(coreInput(fakeStore().store, {
    requestCard: fakeCard(),
    sessionId: TOPIC,
    promptSession: async (...args) => {
      prompts.push(args)
      return { accepted: true }
    },
  }))

  assert.deepEqual(prompts, [])
  assert.equal(outcome.prompted, false)
})

test('an accepted prompt clears the error and is not returned as deferred text', async () => {
  const outcome = await resolveAuthorizationDecision(coreInput(fakeStore().store, {
    requestCard: fakeCard(),
    promptSession: async () => ({ accepted: true }),
  }))

  assert.equal(outcome.prompted, true)
  assert.equal(outcome.promptError, null)
  assert.equal(outcome.promptText, null)
})

test('a decision with a requested event updates its notice and kicks the notices', async () => {
  const requested = {
    eventId: 'event-mine',
    time: NOW_ISO,
    type: 'authorization-requested',
    topicId: TOPIC,
    summary: 'asked',
    details: { topicId: TOPIC, requestId: REQUEST_ID, notice: {} },
  }
  const updates = []
  const noticePort = {
    capabilities: () => ({ supported: true, actions: true, updates: true }),
    append: async () => 'delivered',
    update: async (sessionId, noticeId, patch) => {
      updates.push({ sessionId, noticeId, patch })
      return 'delivered'
    },
  }
  const kicks = []
  const logs = []
  const { store } = fakeStore(projectDocument(), { activity: [requested] })

  const outcome = await resolveAuthorizationDecision(coreInput(store, {
    requestCard: fakeCard(),
    noticePort,
    kickNotices: (repoPath) => kicks.push(repoPath),
    log: (message) => logs.push(message),
  }))

  assert.equal(outcome.noticeId, 'event-mine')
  assert.ok(updates.length >= 1)
  assert.deepEqual([...new Set(updates.map((update) => update.noticeId))], ['event-mine'])
  assert.deepEqual(kicks, ['/repo'])
  assert.equal(logs.some((line) => line.includes('was not updated')), false, logs.join('\n'))
})

test('a decision without a requested event never touches the notice channel', async () => {
  const updates = []
  const noticePort = {
    capabilities: () => ({ supported: true, actions: true, updates: true }),
    append: async () => 'delivered',
    update: async (...args) => {
      updates.push(args)
      return 'delivered'
    },
  }
  const logs = []
  const outcome = await resolveAuthorizationDecision(coreInput(fakeStore().store, {
    requestCard: fakeCard(),
    noticePort,
    log: (message) => logs.push(message),
  }))

  assert.equal(outcome.noticeId, null)
  assert.deepEqual(updates, [])
  assert.equal(logs.some((line) => line.includes('notice')), false, logs.join('\n'))
})

test('a recovery whose card is already gone reports not-found instead of a null-card crash', async () => {
  const requested = {
    eventId: 'event-requested',
    time: NOW_ISO,
    type: 'authorization-requested',
    topicId: TOPIC,
    summary: 'asked',
    details: { topicId: TOPIC, requestId: REQUEST_ID, notice: {} },
  }
  const { store, calls } = fakeStore(projectDocument(pendingTopic({
    authorization: null,
    blockedReason: 'handoff',
    blockedFromStatus: 'active',
  })), { activity: [requested] })

  await assert.rejects(
    resolveAuthorizationDecision(coreInput(store, { requestCard: fakeCard(null) })),
    (error) => error instanceof Error
      && error.code === 'authorization/not-found'
      && /no pending authorization req-1 on session-topic/.test(error.message),
  )
  assert.equal(calls.mutations, 0, 'a missing card never releases the topic')
})

test('a deny settled through the record API appends the deny action', async () => {
  const fake = fakeStore(projectDocument())

  const outcome = await settleAuthorizationRequestRecord({
    store: fake.store,
    repoPath: '/repo',
    topicId: TOPIC,
    requestId: REQUEST_ID,
    decision: 'deny',
    now: NOW,
    promptedAt: null,
    promptError: null,
    requestCard: fakeCard(),
    log: () => {},
  })

  assert.equal(outcome, 'settled')
  const settled = fake.activity.find((event) => event.type === 'request-resolved')
  assert.equal(settled.details.action, 'deny')
})
