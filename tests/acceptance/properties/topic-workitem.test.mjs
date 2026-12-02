import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTopicFixture, withRepo } from '../../support/inbox-fixtures.mjs'

/**
 * Topic and work-item state models.
 *
 * The topic lifecycle is a pure module, so the legal transitions can be
 * enumerated exactly: active/idle/resolved, the marker flags that suppress
 * idleness, and resolve/reopen idempotence. Work-item status is the other half:
 * which statuses count as in flight, which may be merged, and which the
 * vocabulary declares without any public producer.
 *
 * The two reproductions pin current wrong behaviour: no tool abandons a work
 * item (L5), and a pass verdict leaves the work item reviewing while the topic
 * can still be archived with it unmerged (L6).
 */
const topicModule = await import('../../../src/domains/topic/topic.ts')
const workItemModule = await import('../../../src/domains/isolation/work-item.ts')
const { archiveTopic } = await import('../../../src/platform/tool-runtime.ts')
const { ProjectStore } = await import('../../../src/store/project-store.ts')
const { WORK_ITEM_STATUSES } = await import('../../../src/store/schema.ts')

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const NOW = new Date('2026-12-01T12:00:00.000Z')
const NOW_MS = NOW.getTime()
const HOUR_MS = 3_600_000
const IDLE_AFTER_MS = 24 * HOUR_MS
const CONTEXT = { nowMs: NOW_MS, idleAfterMs: IDLE_AFTER_MS }
const topic = makeTopicFixture({ scope: 'state-model' })

/** A topic last active `silentMs` before NOW. */
function topicSilent(topicId, silentMs, overrides = {}) {
  return topic({
    topicId,
    title: topicId,
    lastActiveAt: new Date(NOW_MS - silentMs).toISOString(),
    updatedAt: new Date(NOW_MS - silentMs).toISOString(),
    ...overrides,
  })
}

/** One work item record in the given status. */
function workItem(status, overrides = {}) {
  const stamp = '2026-12-01T00:00:00.000Z'
  return {
    workItemId: 'wi-1',
    topicId: 'session-topic',
    path: '/repo/.dsh-cowork/workitems/wi-1',
    branch: 'cowork/wi-1',
    baseCommit: 'a'.repeat(40),
    headCommit: 'b'.repeat(40),
    status,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  }
}

/** Every source file below `src/`. */
function sourceFiles(rel = 'src') {
  const files = []
  for (const entry of readdirSync(join(repoRoot, rel), { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`
    if (entry.isDirectory()) files.push(...sourceFiles(child))
    else if (entry.isFile() && extname(child) === '.ts') files.push(child)
  }
  return files
}

test('the topic lifecycle enumerates only the legal transitions', () => {
  assert.equal(topicModule.evaluateTopicLifecycle(topicSilent('session-fresh', HOUR_MS), CONTEXT).kind, 'none', 'a fresh active topic must stay active')
  assert.equal(topicModule.evaluateTopicLifecycle(topicSilent('session-silent', IDLE_AFTER_MS + 1), CONTEXT).kind, 'idle', 'a silently past-threshold active topic must fall idle')
  assert.equal(topicModule.evaluateTopicLifecycle(topicSilent('session-boundary', IDLE_AFTER_MS), CONTEXT).kind, 'none', 'exactly at the threshold is not idle')
  const markedIdle = topicSilent('session-idle-marked', IDLE_AFTER_MS + 1, { status: 'idle', awaitingReview: true })
  const revived = topicModule.evaluateTopicLifecycle(markedIdle, CONTEXT)
  assert.equal(revived.kind, 'active', 'a marked idle topic must return active')
  assert.equal(topicModule.evaluateTopicLifecycle(topicSilent('session-resolved', IDLE_AFTER_MS * 10, { status: 'resolved' }), CONTEXT).kind, 'none', 'a resolved topic must never fall idle')

  const active = topicSilent('session-active', HOUR_MS)
  const idle = topicModule.evaluateTopicLifecycle(topicSilent('session-to-idle', IDLE_AFTER_MS + 1), CONTEXT).topic
  assert.equal(idle?.status, 'idle')
  assert.equal(topicModule.noteTopicActivity(idle, NOW_MS).status, 'active', 'activity revives an idle topic')
  assert.equal(topicModule.noteTopicActivity(active, NOW_MS).status, 'active')

  const blocked = topicModule.blockTopic(active, 'review', NOW_MS)
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.status, 'active')
  assert.equal(topicModule.evaluateTopicLifecycle({ ...blocked, lastActiveAt: new Date(0).toISOString() }, CONTEXT).kind, 'none', 'a blocked topic never falls idle')
  assert.equal(topicModule.unblockTopic(blocked, NOW_MS).blocked, false)

  const archived = topicModule.archiveTopicRecord(active, NOW_MS)
  assert.equal(archived.status, 'resolved')
  assert.equal(archived.resolvedAt, NOW.toISOString())
  assert.equal(archived.resolvedBy, 'user')
  assert.strictEqual(topicModule.archiveTopicRecord(archived, NOW_MS), archived, 're-archiving is idempotent')
  assert.strictEqual(topicModule.archiveTopicRecord(archived, NOW_MS, 'master'), archived, 'a resolved topic is not re-archived by another actor')
  assert.strictEqual(topicModule.blockTopic(archived, 'merge', NOW_MS), archived, 'a resolved topic is not blockable')

  const reopened = topicModule.reopenResolvedTopic(archived, NOW_MS)
  assert.equal(reopened?.status, 'active')
  assert.equal(reopened?.resolvedAt, null)
  assert.equal(reopened?.resolvedBy, null)
  assert.equal(topicModule.reopenResolvedTopic(active, NOW_MS), null, 'a non-resolved topic has no reopen transition')
})

test('work-item status consistency follows the declared vocabulary', () => {
  assert.deepEqual([...WORK_ITEM_STATUSES], ['active', 'reviewing', 'merged', 'abandoned'])
  const active = workItemModule.buildWorkItemRecord({
    workItemId: 'wi-1',
    topicId: 'session-topic',
    path: '/repo/.dsh-cowork/workitems/wi-1',
    branch: 'cowork/wi-1',
    baseCommit: 'a'.repeat(40),
  }, NOW)
  assert.equal(active.status, 'active')
  const reviewing = workItemModule.markWorkItem(active, { status: 'reviewing' }, NOW)
  assert.equal(reviewing.status, 'reviewing')
  assert.equal(reviewing.headCommit, active.headCommit, 'a status-only patch keeps the commit fields')
  const document = { workItems: [active, reviewing, workItem('merged', { workItemId: 'wi-2' })] }
  assert.equal(workItemModule.activeWorkItemCount(document, 'session-topic'), 2, 'a reviewing work item still counts as in flight')
  assert.equal(workItemModule.isMergeableWorkItemStatus('reviewing'), true)
  assert.equal(workItemModule.isMergeableWorkItemStatus('active'), false)
  assert.equal(workItemModule.isMergeableWorkItemStatus('merged'), false)
  assert.throws(() => workItemModule.markWorkItem(active, { status: 'abandoned-by-hand' }, NOW), TypeError, 'an invented status is refused')
})

test('no public producer sets a work item to abandoned', () => {
  const writers = sourceFiles().filter((file) => {
    const text = readFileSync(join(repoRoot, file), 'utf8')
    return /status:\s*'abandoned'|status\s*=\s*'abandoned'/.test(text)
  })
  assert.deepEqual(writers, [], 'no public producer sets a work item to abandoned (L5); only the vocabulary accepts it')
  assert.ok(WORK_ITEM_STATUSES.includes('abandoned'), 'the vocabulary keeps abandoned readable for old documents')
  assert.ok(sourceFiles().some((file) => readFileSync(join(repoRoot, file), 'utf8').includes("'abandoned'")))
})

test('a review pass leaves the work item reviewing and the topic still archives', async () => {
  await withRepo(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    const reviewed = topic({ topicId: 'session reviewed', title: 'Reviewed topic', reviewStatus: 'pass', awaitingReview: false })
    const inFlight = workItem('reviewing')
    await store.mutateIndexDocument((document) => ({
      ...document,
      topics: [{ ...reviewed, cwd: repoPath }],
      workItems: [inFlight],
    }))

    const outcome = await archiveTopic(store, reviewed.topicId, { now: NOW, repoPath, by: 'user' })
    assert.equal(outcome.changed, true, 'a topic with an unmerged work item still archives')
    const archived = (await store.readIndexDocument()).topics.find((entry) => entry.topicId === reviewed.topicId)
    assert.equal(archived?.status, 'resolved')
    const after = (await store.readIndexDocument()).workItems.find((entry) => entry.workItemId === 'wi-1')
    assert.equal(after?.status, 'reviewing', 'a reviewed pass left the work item reviewing; acceptance does not advance it to merged (L6)')
  }, 'cowork-property-topic-')
})
