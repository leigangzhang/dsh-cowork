import test from 'node:test'
import assert from 'node:assert/strict'
import { makeSeedProject, makeSeedRequest, makeTopicFixture, withRepo } from '../../support/inbox-fixtures.mjs'

/**
 * Inbox resolution properties.
 *
 * Resolving a request is a one-way state change: the first call writes the
 * terminal status, the response item and the activity row; an identical replay
 * must report `changed: false` and append nothing. The request store is the
 * real one under a temporary project, so the duplicate this test looks for is a
 * second persisted record, not a second in-memory value.
 */
const { ProjectStore } = await import('../../../src/store/project-store.ts')
const { resolveRequest } = await import('../../../src/domains/requests/request-service.ts')

const NOW = new Date('2026-12-01T10:00:00.000Z')
const MASTER = 'session-master'
const TOPIC = 'session-topic'
const topic = makeTopicFixture({ topicId: TOPIC, title: 'Inbox properties' })
const seedProject = makeSeedProject({ clock: () => NOW })
const seedRequest = makeSeedRequest({ now: NOW, topic: () => topic() })

test('resolving a request twice changes it once and appends one activity row', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [topic()], { master: MASTER })
    await seedRequest(repoPath, store, {
      requestId: 'req-idempotent',
      kind: 'user-review',
      payload: { purpose: 'review the idempotent replay' },
    })
    const document = await store.readIndexDocument()
    const resolve = () => resolveRequest({
      store,
      repoPath,
      document,
      sessionId: MASTER,
      requestId: 'req-idempotent',
      action: 'pass',
      now: NOW,
    })
    const first = await resolve()
    assert.equal(first.changed, true)
    assert.equal(first.record.status, 'passed')
    const afterFirst = (await store.readActivity(200)).events.length
    const replay = await resolve()
    const afterReplay = (await store.readActivity(200)).events.length
    assert.equal(afterReplay, afterFirst, 'a replay must not append a second activity row')
    assert.equal(replay.changed, false, 'a same-action replay must report changed=false')
    assert.equal(replay.prompted, false)
    assert.equal(replay.record.status, 'passed')
    assert.match(String(replay.record.resolutionMessage), /已通过评审/)
  }, 'cowork-property-inbox-')
})

test('a different action on a resolved request is refused, not applied twice', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [topic()], { master: MASTER })
    await seedRequest(repoPath, store, {
      requestId: 'req-conflict',
      kind: 'user-review',
      payload: { purpose: 'review the conflict' },
    })
    const document = await store.readIndexDocument()
    const base = { store, repoPath, document, sessionId: MASTER, requestId: 'req-conflict', now: NOW }
    await resolveRequest({ ...base, action: 'pass' })
    await assert.rejects(
      () => resolveRequest({ ...base, action: 'return', comment: 'please change it' }),
      (error) => error?.code === 'inbox/request-resolved',
    )
    const records = await store.readActivity(200)
    assert.equal(records.events.filter((event) => event.type === 'request-resolved').length, 1, 'only the first resolution is recorded')
  }, 'cowork-property-inbox-')
})

test('the real project store is the one under test', async () => {
  await withRepo(async (repoPath) => {
    const store = await seedProject(repoPath, [topic()], { master: MASTER })
    assert.ok(store instanceof ProjectStore)
    assert.equal((await store.readIndexDocument()).masterSessionId, MASTER)
  }, 'cowork-property-inbox-')
})
