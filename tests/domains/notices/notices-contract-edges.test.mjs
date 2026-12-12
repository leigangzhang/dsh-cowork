import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../../support/ts-hook.mjs'
/**
 * Contract edges of the topic notice model: malformed stored documents, the
 * 1:1 target binding, wall-clock bounds, and summary ordering. The main
 * notices suite owns the happy paths and the dispatcher; this file pins the
 * behavior the mutation run does not otherwise reach.
 */
import { makeTopicFixture, withRepo } from '../../support/inbox-fixtures.mjs'

const notices = await import('../../../src/domains/notices/notices.ts')
const { ProjectStore } = await import('../../../src/store/project-store.ts')
const { buildActivityEvent, topicReportedActivity } = await import('../../../src/store/activity.ts')

const NOW = new Date('2026-11-10T10:00:00.000Z')
const NOW_ISO = NOW.toISOString()
const CREATED_AT = '2026-11-10T09:00:00.000Z'

const topic = makeTopicFixture({
  topicId: 'session-topic',
  title: 'wire the notices',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  lastActiveAt: CREATED_AT,
})

/** A recording port that can be told to fail the first N appends. */
function fakePort({ supported = true, failTimes = 0, failAlways = false } = {}) {
  const appends = []
  const updates = []
  let remaining = failTimes
  return {
    appends,
    updates,
    capabilities: () => ({ supported, actions: supported, updates: supported }),
    async append(sessionId, notice) {
      if (failAlways || remaining > 0) {
        if (remaining > 0) remaining -= 1
        throw new Error('host is down')
      }
      appends.push({ sessionId, notice })
      return 'delivered'
    },
    async update(sessionId, noticeId, patch) {
      updates.push({ sessionId, noticeId, patch })
      return 'delivered'
    },
  }
}

/** A store for one throwaway project with an initialised index. */
async function openStore(repoPath) {
  const store = new ProjectStore({ repoPath, clock: () => NOW, projectId: 'p' })
  await store.initIndex('session-master')
  return store
}

/** Build one project with a ledger row for a real event, plus extra events. */
async function seedPending(store, { extra = 0 } = {}) {
  const event = topicReportedActivity(topic(), { summary: 'progress', kind: 'progress' }, NOW)
  await store.appendActivity(event)
  await notices.recordNoticesForEvent(store, event, NOW)
  for (let index = 0; index < extra; index += 1) {
    await store.appendActivity(buildActivityEvent({
      type: 'status-changed',
      topicId: 'session-topic',
      summary: `noise ${index}`,
      details: { index },
    }, new Date(NOW.getTime() + 1000 + index)))
  }
  return event
}


/** A raw activity event with a valid notice descriptor unless overridden. */
function rawEvent(overrides = {}) {
  return {
    eventId: 'event-raw-1',
    time: NOW_ISO,
    type: 'topic-reported',
    topicId: 'session-topic',
    summary: 'raw event',
    details: {
      notice: notices.noticeDescriptor({
        kind: 'report',
        title: 'wire the notices',
        summary: 'progress',
        targets: ['master'],
      }),
    },
    ...overrides,
  }
}

test('clipNoticeText returns short text verbatim and cuts longer text', () => {
  assert.equal(notices.clipNoticeText('ab', 3), 'ab')
  assert.equal(notices.clipNoticeText('abc', 3), 'abc')
  assert.equal(notices.clipNoticeText('abcdef', 3), 'abc')
  assert.equal(notices.clipNoticeText('a😀b', 2), 'a😀')
})

test('an empty action list beats a kind default, and an absent status stays absent', () => {
  const descriptor = notices.noticeDescriptor({
    kind: 'authorization',
    title: 't',
    summary: 's',
    targets: ['master'],
    actions: [],
  })
  assert.equal('status' in descriptor, false)
  const event = rawEvent({ eventId: 'event-actions', details: { notice: descriptor } })
  assert.deepEqual(notices.noticeFor(event, 'master').actions, [])
})

test('an empty action list is omitted from the descriptor instead of stored', () => {
  const descriptor = notices.noticeDescriptor({
    kind: 'report',
    title: 't',
    summary: 's',
    targets: ['master'],
    actions: [],
  })
  assert.equal('actions' in descriptor, false)
})

test('a descriptor reader rejects malformed details instead of throwing', () => {
  assert.equal(notices.noticeDescriptorOf(rawEvent({ details: null })), null)
  assert.equal(notices.noticeDescriptorOf(rawEvent({ details: { notice: { kind: 'report', title: 7, summary: 's', targets: ['master'] } } })), null)
  assert.equal(notices.noticeDescriptorOf(rawEvent({ details: { notice: { kind: 'report', title: 't', summary: 's', targets: 'master' } } })), null)
  assert.equal(notices.noticeDescriptorOf(rawEvent({ details: { notice: { kind: 'report', title: 't', summary: 's', targets: [] } } })), null)
  assert.equal(notices.noticeDescriptorOf(rawEvent({ details: { notice: { kind: 'report', title: 't', summary: 's', targets: ['master', 'nobody'] } } })), null)
})

test('an unknown or absent status is not put on the descriptor', () => {
  const unknown = notices.noticeDescriptorOf(rawEvent({
    details: { notice: { kind: 'report', title: 't', summary: 's', targets: ['master'], status: 'maybe' } },
  }))
  assert.equal('status' in unknown, false)
  const absent = notices.noticeDescriptorOf(rawEvent())
  assert.equal('status' in absent, false)
})

test('noticeIdOf falls back to the event id when details are not an object', () => {
  const event = rawEvent({ details: null })
  assert.equal(notices.noticeIdOf(event), event.eventId)
})

test('an empty notice title is addressed as the generic subject', () => {
  const event = rawEvent({
    details: { notice: notices.noticeDescriptor({ kind: 'report', title: '', summary: 'progress', targets: ['master'] }) },
  })
  assert.match(notices.noticeFor(event, 'master').summary, /^主题 progress/u)
})

test('an archive event that names the topic target is still master-only', () => {
  const event = rawEvent({
    eventId: 'event-archive-both',
    type: 'topic-archived',
    details: {
      notice: notices.noticeDescriptor({
        kind: 'archive',
        title: 't',
        summary: 's',
        targets: ['master', 'topic'],
        status: 'void',
      }),
    },
  })
  assert.equal(notices.noticeFor(event, 'topic'), null)
  assert.equal(notices.noticesOf(event).length, 1)
})

test('the default plugin id applies, and a null topic id becomes the empty string', () => {
  const event = rawEvent({ topicId: null, eventId: 'event-null-topic' })
  const notice = notices.noticeFor(event, 'master')
  assert.equal(notice.pluginId, 'dsh-project-cowork')
  assert.equal(notice.topicId, '')
})

test('the ledger validators report non-object documents instead of throwing', () => {
  assert.deepEqual(notices.noticeLedgerProblems(null), ['notice ledger must be a JSON object'])
  assert.deepEqual(
    notices.noticeLedgerProblems({ version: 1, notices: [null] }),
    ['notices[0] must be an object'],
  )
})

test('the ledger trims only above the cap and keeps the input order below it', () => {
  const row = (index) => ({
    noticeId: `event-${index}`,
    topicId: 'session-topic',
    target: 'master',
    status: 'pending',
    attempts: 0,
    lastError: null,
    updatedAt: new Date(Date.parse(CREATED_AT) + index * 1000).toISOString(),
  })
  const two = [row(1), row(0)]
  assert.deepEqual(notices.trimNoticeLedger(two), two, 'below the cap the input order is preserved')

  const exactly = Array.from({ length: 200 }, (_, index) => row(199 - index))
  assert.deepEqual(notices.trimNoticeLedger(exactly), exactly, 'at the cap the input order is preserved')
})

test('the ledger keeps the newest 200 rows by updatedAt, not by position', () => {
  const rows = Array.from({ length: 205 }, (_, index) => ({
    noticeId: `event-${index}`,
    topicId: 'session-topic',
    target: 'master',
    status: 'pending',
    attempts: 0,
    lastError: null,
    updatedAt: new Date(Date.parse(CREATED_AT) + (index >= 100 && index <= 104 ? 0 : 100_000 + index) * 1000).toISOString(),
  }))
  const kept = notices.trimNoticeLedger(rows)
  assert.equal(kept.length, 200)
  assert.deepEqual(kept.map((entry) => entry.noticeId), rows.filter((_, index) => index < 100 || index > 104).map((entry) => entry.noticeId))
})

test('a JSON syntax error keeps the parser message without a class prefix', () => {
  const parsed = notices.parseNoticeLedgerText('{')
  assert.equal(parsed.ledger, null)
  assert.match(parsed.jsonError, /JSON/u)
  assert.doesNotMatch(parsed.jsonError, /^SyntaxError:/u)
})

test('a project-level event records no notice rows', async () => {
  let calls = 0
  const store = {
    async mutateNotices(apply) {
      calls += 1
      return apply({ version: 1, notices: [] })
    },
  }
  const event = rawEvent({ topicId: null, eventId: 'event-project' })
  assert.deepEqual(await notices.recordNoticesForEvent(store, event, NOW), [])
  assert.equal(calls, 0)
})

test('findAuthorizationNoticeId needs a reader and tolerates malformed details', async () => {
  assert.equal(await notices.findAuthorizationNoticeId({}, 'session-topic', 'request-1'), null)

  const malformed = {
    async readActivity() {
      return {
        events: [rawEvent({ eventId: 'event-auth', type: 'authorization-requested', details: null })],
        skipped: 0,
      }
    },
  }
  assert.equal(await notices.findAuthorizationNoticeId(malformed, 'session-topic', 'request-1'), null)

  const empty = {
    async readActivity() {
      return { events: [], skipped: 0 }
    },
  }
  assert.equal(await notices.findAuthorizationNoticeId(empty, 'session-topic', 'request-1'), null)
})

test('voidAuthorizationNotice returns before writing when no ledger port exists', async () => {
  const outcome = await notices.voidAuthorizationNotice({
    store: {},
    document: { masterSessionId: 'session-master', topics: [] },
    topicId: 'session-topic',
    requestId: 'request-1',
    noticeId: 'event-auth-1',
    now: NOW,
  })
  assert.deepEqual(outcome, { noticeId: null, voided: 0 })
})

test('voidAuthorizationNotice does not write when no notice id resolves', async () => {
  let mutations = 0
  const store = {
    async readNotices() {
      return { version: 1, notices: [] }
    },
    async mutateNotices(apply) {
      mutations += 1
      return apply({ version: 1, notices: [] })
    },
    async readActivity() {
      return { events: [], skipped: 0 }
    },
  }
  const outcome = await notices.voidAuthorizationNotice({
    store,
    document: { masterSessionId: 'session-master', topics: [] },
    topicId: 'session-topic',
    requestId: 'request-1',
    now: NOW,
  })
  assert.deepEqual(outcome, { noticeId: null, voided: 0 })
  assert.equal(mutations, 0)
})

test('voidAuthorizationNotice tolerates a ledger without mutate/write and a missing port', async () => {
  const ledger = {
    version: 1,
    notices: [{
      noticeId: 'event-auth-1',
      topicId: 'session-topic',
      target: 'master',
      status: 'pending',
      attempts: 0,
      lastError: null,
      updatedAt: NOW_ISO,
    }],
  }
  const store = {
    async readNotices() {
      return ledger
    },
  }
  const outcome = await notices.voidAuthorizationNotice({
    store,
    document: { masterSessionId: 'session-master', topics: [] },
    topicId: 'session-topic',
    requestId: 'request-1',
    noticeId: 'event-auth-1',
    now: NOW,
  })
  assert.deepEqual(outcome, { noticeId: 'event-auth-1', voided: 0 })
})

test('a deny decision patches the status as denied', async () => {
  const document = { masterSessionId: 'session-master', topics: [] }
  const updates = []
  const port = {
    capabilities: () => ({ supported: true, actions: true, updates: true }),
    append: async () => 'delivered',
    update: async (sessionId, noticeId, patch) => {
      updates.push(patch)
      return 'delivered'
    },
  }
  assert.equal(await notices.updateAuthorizationNotice({
    port,
    document,
    topicId: 'session-topic',
    noticeId: 'event-1',
    decision: 'deny',
    now: NOW,
  }), 'updated')
  assert.ok(updates.every((patch) => patch.status === 'denied'))
})

test('a non-Error drain rejection is logged by its text', async () => {
  class StringRejectingDispatcher extends notices.TopicNoticeDispatcher {
    async run() {
      throw 'drain crashed'
    }
  }
  const errors = []
  const dispatcher = new StringRejectingDispatcher({
    storeFor: () => ({}),
    port: fakePort(),
    clock: () => NOW,
    log: (message) => errors.push(message),
  })
  dispatcher.kick('/repo')
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(errors.some((line) => /notice drain failed: drain crashed/u.test(line)), errors.join('\n'))
  dispatcher.dispose()
})

test('a drain scheduled just before dispose never reads the store or delivers', async () => {
  await withRepo(async (repoPath) => {
    const store = await openStore(repoPath)
    await seedPending(store)
    const port = fakePort()
    const dispatcher = new notices.TopicNoticeDispatcher({ storeFor: () => store, port, clock: () => NOW })
    // The run starts after the current microtask queue, so dispose runs first.
    const pending = dispatcher.drain(repoPath)
    dispatcher.dispose()
    await pending
    assert.equal(port.appends.length, 0)
  })
})

test('voidAuthorizationNotice does not patch a host that reports no support', async () => {
  const ledger = {
    version: 1,
    notices: [{
      noticeId: 'event-auth-1',
      topicId: 'session-topic',
      target: 'master',
      status: 'pending',
      attempts: 0,
      lastError: null,
      updatedAt: NOW_ISO,
    }],
  }
  const store = {
    async readNotices() {
      return ledger
    },
    async mutateNotices(apply) {
      return apply(ledger)
    },
  }
  const updates = []
  const unsupported = {
    capabilities: () => ({ supported: false, actions: false, updates: false }),
    append: async () => 'delivered',
    update: async (sessionId, noticeId, patch) => {
      updates.push({ sessionId, noticeId, patch })
      return 'delivered'
    },
  }
  const outcome = await notices.voidAuthorizationNotice({
    store,
    document: { masterSessionId: 'session-master', topics: [] },
    topicId: 'session-topic',
    requestId: 'request-1',
    noticeId: 'event-auth-1',
    now: NOW,
    port: unsupported,
  })
  assert.deepEqual(outcome, { noticeId: 'event-auth-1', voided: 1 })
  assert.deepEqual(updates, [], 'an unsupported host is never patched')
})

test('dispose during a backoff cancels the pending retry', async () => {
  await withRepo(async (repoPath) => {
    const store = await openStore(repoPath)
    await seedPending(store)
    let attempts = 0
    const port = {
      capabilities: () => ({ supported: true, actions: true, updates: true }),
      async append() {
        attempts += 1
        throw new Error('host is down')
      },
      async update() {
        return 'delivered'
      },
    }
    const dispatcher = new notices.TopicNoticeDispatcher({ storeFor: () => store, port, clock: () => NOW })
    // The drain stays suspended on the cleared backoff timer; only the attempt
    // count is asserted, so the promise is intentionally not awaited.
    void dispatcher.drain(repoPath)
    const started = Date.now()
    while (attempts === 0 && Date.now() - started < 2_000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    dispatcher.dispose()
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    assert.equal(attempts, 1, 'the disposed dispatcher makes no second attempt')
  })
})

test('drains kicked while another is queued stay serialized', async () => {
  const starts = []
  let active = 0
  let maxActive = 0
  const gates = []
  class GateDispatcher extends notices.TopicNoticeDispatcher {
    async run() {
      active += 1
      maxActive = Math.max(maxActive, active)
      starts.push(starts.length)
      await new Promise((resolve) => gates.push(resolve))
      active -= 1
    }
  }
  const dispatcher = new GateDispatcher({
    storeFor: () => ({}),
    port: fakePort(),
    clock: () => NOW,
  })
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const waitForGates = async (count) => {
    const started = Date.now()
    while (gates.length < count && Date.now() - started < 2_000) await sleep(5)
  }
  const first = dispatcher.drain('/repo')
  await waitForGates(1)
  const second = dispatcher.drain('/repo')
  gates.shift()()
  await waitForGates(1)
  const third = dispatcher.drain('/repo')
  // A dropped chain would let the third drain start next to the second one.
  await sleep(100)
  const startedAt = Date.now()
  while (Date.now() - startedAt < 2_000) {
    while (gates.length > 0) gates.shift()()
    if (starts.length >= 3 && active === 0) break
    await sleep(10)
  }
  await Promise.all([first, second, third])
  assert.equal(starts.length, 3)
  assert.equal(maxActive, 1, 'the three drains never run at the same time')
  dispatcher.dispose()
})

test('a drain with no pending rows does not read the activity stream', async () => {
  let activityReads = 0
  let indexReads = 0
  const store = {
    async readNotices() {
      return {
        version: 1,
        notices: [{
          noticeId: 'event-delivered',
          topicId: 'session-topic',
          target: 'master',
          status: 'delivered',
          attempts: 1,
          lastError: null,
          updatedAt: NOW_ISO,
        }],
      }
    },
    async readActivity() {
      activityReads += 1
      return { events: [], skipped: 0 }
    },
    async readIndexDocument() {
      indexReads += 1
      return { masterSessionId: 'session-master', topics: [] }
    },
    async writeNotices(ledger) {
      return ledger
    },
  }
  const dispatcher = new notices.TopicNoticeDispatcher({ storeFor: () => store, port: fakePort(), clock: () => NOW })
  await dispatcher.drain('/repo')
  assert.equal(activityReads, 0)
  assert.equal(indexReads, 0)
  dispatcher.dispose()
})

test('a delivered row is never delivered again by a drain', async () => {
  await withRepo(async (repoPath) => {
    const store = await openStore(repoPath)
    const event = await seedPending(store)
    const ledger = await store.readNotices()
    await store.writeNotices({
      version: 1,
      notices: ledger.notices.map((row) => (
        row.noticeId === event.eventId ? { ...row, status: 'delivered', attempts: 1 } : row
      )),
    })
    // Keep one pending row so the drain reaches the per-record loop.
    await notices.recordNoticesForEvent(store, topicReportedActivity(topic({ title: 'second' }), { summary: 'two', kind: 'progress' }, NOW), NOW)
    const port = fakePort()
    const dispatcher = new notices.TopicNoticeDispatcher({ storeFor: () => store, port, clock: () => NOW })
    await dispatcher.drain(repoPath)
    assert.equal(port.appends.filter((entry) => entry.notice.noticeId === event.eventId).length, 0)
    dispatcher.dispose()
  })
})

test('the master notice goes to the master session and the topic notice to the topic', async () => {
  await withRepo(async (repoPath) => {
    const store = await openStore(repoPath)
    await seedPending(store)
    const port = fakePort()
    const dispatcher = new notices.TopicNoticeDispatcher({ storeFor: () => store, port, clock: () => NOW })
    await dispatcher.drain(repoPath)
    const master = port.appends.find((entry) => entry.notice.title === '主题上报')
    const topicSide = port.appends.find((entry) => entry.notice.title === '上报已同步')
    assert.equal(master.sessionId, 'session-master')
    assert.equal(topicSide.sessionId, 'session-topic')
    dispatcher.dispose()
  })
})

test('a store that rejects with a string is logged by its text', async () => {
  const errors = []
  const dispatcher = new notices.TopicNoticeDispatcher({
    storeFor: () => ({
      async readNotices() {
        throw 'ledger gone'
      },
    }),
    port: fakePort(),
    clock: () => NOW,
    log: (message) => errors.push(message),
  })
  await dispatcher.drain('/repo')
  assert.ok(errors.some((line) => /notice drain failed: ledger gone/u.test(line)), errors.join('\n'))
  dispatcher.dispose()
})

test('only archived events withdraw a notice id', () => {
  const pending = rawEvent({
    eventId: 'event-withdrawn',
    details: {
      notice: notices.noticeDescriptor({
        kind: 'authorization',
        title: 't',
        summary: 's',
        targets: ['master'],
        actions: ['allow', 'deny'],
      }),
    },
  })
  const statusNoise = rawEvent({
    eventId: 'event-status',
    type: 'status-changed',
    details: { voidedAuthorizationNoticeId: 'event-withdrawn' },
  })
  const rows = notices.noticeSummaries([pending, statusNoise], { version: 1, notices: [] })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'pending')
  assert.deepEqual(rows[0].actions, ['allow', 'deny'])
})

test('an archived event with malformed details does not throw', () => {
  const archived = rawEvent({ type: 'topic-archived', details: null })
  assert.deepEqual(notices.noticeSummaries([archived], { version: 1, notices: [] }), [])
})

test('a later event does not overwrite a newer notice state', () => {
  const newer = rawEvent({
    eventId: 'event-auth',
    type: 'authorization-resolved',
    time: '2026-11-10T09:05:00.000Z',
    details: {
      noticeId: 'event-auth',
      notice: notices.noticeDescriptor({ kind: 'authorization', title: 't', summary: 's', targets: ['master'], status: 'allowed' }),
    },
  })
  const older = rawEvent({
    eventId: 'event-auth',
    type: 'authorization-requested',
    time: '2026-11-10T09:00:00.000Z',
    details: {
      noticeId: 'event-auth',
      notice: notices.noticeDescriptor({ kind: 'authorization', title: 't', summary: 's', targets: ['master'] }),
    },
  })
  const rows = notices.noticeSummaries([newer, older], { version: 1, notices: [] })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'allowed')
})

test('a ledger row binds both the notice id and the target', () => {
  const event = rawEvent({ eventId: 'event-today' })
  const ledger = {
    version: 1,
    notices: [
      { noticeId: 'event-other', topicId: 'session-topic', target: 'master', status: 'delivered', attempts: 3, lastError: null, updatedAt: NOW_ISO },
      { noticeId: 'event-today', topicId: 'session-topic', target: 'topic', status: 'failed', attempts: 2, lastError: 'x', updatedAt: NOW_ISO },
    ],
  }
  const rows = notices.noticeSummaries([event], ledger)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].delivery, { status: 'pending', attempts: 0, lastError: null })
})

test('proposal ids and paths are kept only when non-empty strings', () => {
  const typed = rawEvent({
    eventId: 'event-proposal',
    type: 'decision-proposed',
    details: {
      proposalId: 7,
      proposalPath: ['x'],
      notice: notices.noticeDescriptor({ kind: 'proposal', title: 't', summary: 's', targets: ['master'] }),
    },
  })
  const rows = notices.noticeSummaries([typed], { version: 1, notices: [] })
  assert.equal('proposalId' in rows[0], false)
  assert.equal('proposalPath' in rows[0], false)

  const empty = rawEvent({
    eventId: 'event-proposal-empty',
    type: 'decision-proposed',
    details: {
      proposalId: '',
      proposalPath: '',
      notice: notices.noticeDescriptor({ kind: 'proposal', title: 't', summary: 's', targets: ['master'] }),
    },
  })
  const emptyRows = notices.noticeSummaries([empty], { version: 1, notices: [] })
  assert.equal('proposalId' in emptyRows[0], false)
  assert.equal('proposalPath' in emptyRows[0], false)
})

test('a non-voided authorization notice keeps its actions', () => {
  const event = rawEvent({
    eventId: 'event-auth',
    type: 'authorization-requested',
    details: {
      notice: notices.noticeDescriptor({
        kind: 'authorization',
        title: 't',
        summary: 's',
        targets: ['master'],
        actions: ['allow', 'deny'],
      }),
    },
  })
  const rows = notices.noticeSummaries([event], { version: 1, notices: [] })
  assert.deepEqual(rows[0].actions, ['allow', 'deny'])
  assert.equal(rows[0].delivery.status, 'pending')
  assert.equal(rows[0].delivery.attempts, 0)
  assert.equal(rows[0].delivery.lastError, null)
})

test('summaries sort newest first, then by notice id', () => {
  const older = rawEvent({
    eventId: 'event-a',
    time: '2026-11-10T09:00:00.000Z',
    details: { notice: notices.noticeDescriptor({ kind: 'report', title: 'older', summary: 's', targets: ['master'] }) },
  })
  const newer = rawEvent({
    eventId: 'event-z',
    time: '2026-11-10T10:00:00.000Z',
    details: { notice: notices.noticeDescriptor({ kind: 'report', title: 'newer', summary: 's', targets: ['master'] }) },
  })
  assert.deepEqual(
    notices.noticeSummaries([older, newer], { version: 1, notices: [] }).map((row) => row.noticeId),
    ['event-z', 'event-a'],
  )
})

test('equal-time summaries fall back to notice id ascending in either input order', () => {
  const a = rawEvent({
    eventId: 'event-a',
    time: NOW_ISO,
    details: { notice: notices.noticeDescriptor({ kind: 'report', title: 'a', summary: 's', targets: ['master'] }) },
  })
  const b = rawEvent({
    eventId: 'event-b',
    time: NOW_ISO,
    details: { notice: notices.noticeDescriptor({ kind: 'report', title: 'b', summary: 's', targets: ['master'] }) },
  })
  for (const input of [[a, b], [b, a]]) {
    assert.deepEqual(
      notices.noticeSummaries(input, { version: 1, notices: [] }).map((row) => row.noticeId),
      ['event-a', 'event-b'],
    )
  }
})

test('an unparseable notice time falls back to the notice id order', () => {
  const invalid = rawEvent({
    eventId: 'event-a',
    time: 'not-a-date',
    details: { notice: notices.noticeDescriptor({ kind: 'report', title: 'invalid', summary: 's', targets: ['master'] }) },
  })
  const valid = rawEvent({
    eventId: 'event-z',
    time: NOW_ISO,
    details: { notice: notices.noticeDescriptor({ kind: 'report', title: 'valid', summary: 's', targets: ['master'] }) },
  })
  assert.deepEqual(
    notices.noticeSummaries([valid, invalid], { version: 1, notices: [] }).map((row) => row.noticeId),
    ['event-a', 'event-z'],
  )
})
