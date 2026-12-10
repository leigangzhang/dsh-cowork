import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import '../support/ts-hook.mjs'
import { withRepo } from '../support/inbox-fixtures.mjs'

const { INBOX_MAX_REQUEST_FILES } = await import('../../src/panel/inbox-contract.ts')
const { RequestStore } = await import('../../src/store/request-store.ts')
const { buildRequestRecord } = await import('../../src/domains/requests/request-schema.ts')
const {
  assignmentNotice,
  authorizationResolvedActivity,
  decisionProposedActivity,
  repeatedTopicReport,
  topicArchivedActivity,
} = await import('../../src/store/activity.ts')

/**
 * Edge behavior of the store record helpers: a report merge only inside its
 * window, optional activity details present only when supplied, the request
 * scan's tie-break and truncation, and invalid ids reading as absent.
 */

const NOW = new Date('2026-11-10T09:00:00.000Z')
const CREATED_AT = '2026-11-05T03:04:05.006Z'

const topic = (overrides = {}) => ({
  topicId: 'session-a',
  title: 'canonical work',
  status: 'active',
  awaitingReview: false,
  blocked: false,
  scope: 'src/store',
  ownedPaths: [],
  aliases: [],
  digest: 'the digest',
  cwd: '/repo',
  legacyCheckoutPath: null,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  lastActiveAt: CREATED_AT,
  lastDeliveryConfirmedAt: null,
  resolvedAt: null,
  resolvedBy: null,
  latestReviewRequestId: null,
  reviewStatus: null,
  ...overrides,
})

const report = (time, summary, kind = 'progress') => ({
  eventId: `event-${time}`,
  time,
  type: 'topic-reported',
  topicId: 'session-a',
  summary,
  details: { topicId: 'session-a', kind, summary },
})

test('a repeated report merges only inside the 30-second window', () => {
  const previous = [report('2026-11-10T08:59:30.000Z', 'same')]
  const inside = report('2026-11-10T09:00:00.000Z', 'same')
  assert.equal(repeatedTopicReport(previous, inside)?.eventId, previous[0].eventId)

  const outside = report('2026-11-10T09:00:00.001Z', 'same')
  assert.equal(repeatedTopicReport(previous, outside), null)

  const older = report('2026-11-10T08:59:29.999Z', 'same')
  assert.equal(repeatedTopicReport(previous, older), null)

  const sameInstant = report('2026-11-10T08:59:30.000Z', 'same')
  assert.equal(repeatedTopicReport(previous, sameInstant)?.eventId, previous[0].eventId)

  assert.equal(repeatedTopicReport(previous, report(inside.time, 'other')), null)
  assert.equal(repeatedTopicReport(previous, report(inside.time, 'same', 'blocked')), null)
})

test('optional activity details are present only when supplied', () => {
  const withoutPath = decisionProposedActivity(topic(), { proposalId: 'p-1', title: 'T', summary: 'S' }, NOW)
  assert.equal('proposalPath' in withoutPath.details, false)
  const withPath = decisionProposedActivity(topic(), { proposalId: 'p-1', proposalPath: 'plans/p.md', title: 'T', summary: 'S' }, NOW)
  assert.equal(withPath.details.proposalPath, 'plans/p.md')

  const nullId = topicArchivedActivity(topic(), { by: 'user', voidedAuthorizationNoticeId: null }, NOW)
  assert.equal('voidedAuthorizationNoticeId' in nullId.details, false)
  const absentId = topicArchivedActivity(topic(), { by: 'user' }, NOW)
  assert.equal('voidedAuthorizationNoticeId' in absentId.details, false)
  const withId = topicArchivedActivity(topic(), { by: 'master', voidedAuthorizationNoticeId: 'n-1' }, NOW)
  assert.equal(withId.details.voidedAuthorizationNoticeId, 'n-1')
})

test('an authorization resolution words allow and deny differently', () => {
  const allowed = authorizationResolvedActivity(topic(), { requestId: 'r1', noticeId: 'n1', decision: 'allow', summary: 'deploy' }, NOW)
  assert.match(allowed.summary, /authorization allowed: deploy/)
  assert.equal(allowed.details.decision, 'allow')
  const denied = authorizationResolvedActivity(topic(), { requestId: 'r1', noticeId: 'n1', decision: 'deny', summary: 'deploy' }, NOW)
  assert.match(denied.summary, /authorization denied: deploy/)
  assert.equal(denied.details.decision, 'deny')
})

test('an empty assignment brief falls back to the topic scope', () => {
  assert.equal(assignmentNotice(topic(), '  ').summary, 'src/store')
  assert.equal(assignmentNotice(topic(), 'do the work').summary, 'do the work')
})

/** One valid pending request for `requestId`. */
const record = (requestId, overrides = {}) => buildRequestRecord({
  requestId,
  projectId: 'example.com/acme/repo',
  topicId: 'topic-1',
  kind: 'user-review',
  title: 'Inbox backend',
  payload: { purpose: 'review the records' },
  now: NOW,
  ...overrides,
})

test('an empty requests directory scans as empty without creating it', async () => {
  await withRepo(async (repoPath) => {
    const store = new RequestStore({ repoPath })
    const scan = await store.readAll()
    assert.deepEqual(scan, { records: [], scanned: 0, skipped: 0, truncated: false })
    await assert.rejects(readdir(store.requestsDir), /ENOENT/)
  })
})

test('an invalid request id reads and updates as absent', async () => {
  await withRepo(async (repoPath) => {
    const store = new RequestStore({ repoPath })
    assert.equal(await store.read('../escape'), null)
    assert.equal(await store.update('../escape', () => null), null)
    assert.equal(await store.updateUnlocked('../escape', () => null), null)
  })
})

test('a scan past the file cap is truncated and keeps the newest by updatedAt', async () => {
  await withRepo(async (repoPath) => {
    const store = new RequestStore({ repoPath })
    await mkdir(store.requestsDir, { recursive: true })
    const total = INBOX_MAX_REQUEST_FILES + 2
    for (let index = 0; index < total; index += 1) {
      const id = `req-${String(index).padStart(4, '0')}`
      const row = record(id, { now: new Date(Date.UTC(2026, 10, 1, 0, 0, index)) })
      await writeFile(join(store.requestsDir, `${id}.json`), JSON.stringify(row))
    }
    const scan = await store.readAll()
    assert.equal(scan.truncated, true)
    assert.equal(scan.scanned, INBOX_MAX_REQUEST_FILES)
    assert.equal(scan.records.length, INBOX_MAX_REQUEST_FILES)
    assert.equal(scan.records.some((row) => row.requestId === `req-${String(total - 1).padStart(4, '0')}`), false)
  })
})

test('requests with one updatedAt order by request id', async () => {
  await withRepo(async (repoPath) => {
    const store = new RequestStore({ repoPath })
    for (const id of ['req-b', 'req-a', 'req-c']) await store.create(record(id))
    const scan = await store.readAll()
    assert.deepEqual(scan.records.map((row) => row.requestId), ['req-a', 'req-b', 'req-c'])
  })
})

test('voiding filters by topic and pending status', async () => {
  await withRepo(async (repoPath) => {
    const store = new RequestStore({ repoPath })
    await store.create(record('req-1', { topicId: 'topic-1' }))
    await store.create(record('req-2', { topicId: 'topic-2' }))
    const voided = await store.voidPendingForTopic('topic-1', NOW)
    assert.deepEqual(voided.map((row) => row.requestId), ['req-1'])
    assert.equal((await store.read('req-2')).status, 'pending')
  })
})
