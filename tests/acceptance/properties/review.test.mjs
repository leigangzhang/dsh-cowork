import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Review state properties.
 *
 * A review request moves through exactly four states: pending, pass,
 * needs_revision, reject. The projection onto the topic (reviewStatus,
 * awaitingReview, blocked), the master's inbox kind, and the work-item status
 * are derived by the pure review module, so every verdict can be enumerated.
 * The second half exercises the real verdict tool: a second verdict for the
 * same request is refused and the first one keeps its projection.
 */
const { registerReviewTools } = await import('../../../src/tools/review.ts')
const { ProjectStore } = await import('../../../src/store/project-store.ts')
const { failure, readCaller } = await import('../../../src/platform/tool-model.ts')
const {
  buildReviewRequestRecord,
  deriveReviewOutcome,
  reviewRequestFileName,
  serializeReviewRequestRecord,
  validateReviewRequestInput,
} = await import('../../../src/domains/review/review-request.ts')
const { makeTopicFixture, withRepo } = await import('../../support/inbox-fixtures.mjs')

const NOW = new Date('2026-11-08T01:00:00.000Z')
const CLOCK = () => NOW
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const REVIEWER = 'session-reviewer'
const REQUEST_ID = 'req-1'
const TOPIC_ID = 'session-topic'

/** A tool registry that keeps every definition the assembly registers. */
function fakeHost() {
  const registry = new Map()
  return {
    registry,
    tools: {
      register(definition) {
        registry.set(definition.name, definition)
        return () => registry.delete(definition.name)
      },
    },
  }
}

/** The structured execution identity one tool call receives. */
function fakeExec(sessionId, cwd) {
  return { agent: { id: sessionId, session: { header: { cwd } } } }
}

/** A session slice that records prompts and archives, and never runs git. */
function fakeSlice() {
  const calls = []
  return {
    calls,
    async createReviewSession() {
      throw new Error('a verdict must never create a session')
    },
    async promptSession(sessionId, text) {
      calls.push({ type: 'prompt', sessionId, text })
      return { accepted: true, requestId: 'prompt-1' }
    },
    async archiveSession(sessionId) {
      calls.push({ type: 'archive', sessionId })
    },
  }
}

/** Register the review tools against a real store and fake ports. */
function setup(repoPath) {
  const store = new ProjectStore({ repoPath, clock: CLOCK })
  const slice = fakeSlice()
  const host = fakeHost()
  registerReviewTools(host, {
    callerOf(exec) {
      return readCaller(exec) ?? failure('exec/agent-unavailable', 'no caller identity')
    },
    openProject: async () => ({ repoPath, store, slice, index: await store.readIndex() }),
    mapError(error) {
      return failure('tool/internal', error instanceof Error ? error.message : String(error))
    },
    toJson(value) {
      return JSON.parse(JSON.stringify(value))
    },
    renderJson() {
      return []
    },
    nowOf: () => NOW,
    threadView: (thread) => thread,
    isFailure: (value) => typeof value === 'object' && value !== null && value.ok === false,
    git: async (args) => {
      throw new Error(`verdict must not run git: ${args.join(' ')}`)
    },
  })
  return { store, slice, host, verdict: host.registry.get('cowork_review_verdict') }
}

/** A canonical v2 topic awaiting the review. */
const topicFixture = makeTopicFixture({
  topicId: TOPIC_ID,
  title: 'wire the review',
  status: 'active',
  awaitingReview: true,
  reviewStatus: 'pending',
  reviewerSessionId: REVIEWER,
  latestReviewRequestId: REQUEST_ID,
})

/** A canonical v2 work item under review. */
function workItemFixture(repoPath) {
  const stamp = '2026-11-08T00:00:00.000Z'
  return {
    workItemId: 'wi-1',
    topicId: TOPIC_ID,
    path: join(repoPath, '.dsh-cowork', 'workitems', 'wi-1'),
    branch: 'cowork/wi-1',
    baseCommit: BASE,
    headCommit: HEAD,
    status: 'reviewing',
    createdAt: stamp,
    updatedAt: stamp,
  }
}

/** Seed one project and the pending request file a reviewer was briefed with. */
async function seed(store, repoPath) {
  await store.initIndex('session-master')
  const workItem = workItemFixture(repoPath)
  await store.mutateIndexDocument((document) => ({
    ...document,
    topics: [{ ...topicFixture(), cwd: repoPath }],
    workItems: [workItem],
  }))
  const scope = {
    topicId: TOPIC_ID,
    workItemId: 'wi-1',
    repoPath,
    workItemPath: workItem.path,
    branch: 'cowork/wi-1',
    changedPaths: ['src/one.ts'],
  }
  const validated = validateReviewRequestInput({
    purpose: 'review the change',
    baseCommit: BASE,
    headCommit: HEAD,
    path: workItem.path,
    verification: [{ command: 'node --test tests/review-request.test.mjs', exitCode: 0, evidence: 'ok' }],
  }, scope)
  assert.equal(validated.ok, true, JSON.stringify(validated.ok ? {} : validated.errors))
  const record = buildReviewRequestRecord(validated.value, { requestId: REQUEST_ID, reviewerSessionId: REVIEWER, requestedAt: NOW })
  const directory = join(repoPath, '.dsh-cowork', 'reviews')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, reviewRequestFileName(TOPIC_ID, REQUEST_ID)), serializeReviewRequestRecord(record))
  return { record }
}

/** The request file as the tool wrote it. */
async function storedRequest(repoPath) {
  const text = await readFile(join(repoPath, '.dsh-cowork', 'reviews', reviewRequestFileName(TOPIC_ID, REQUEST_ID)), 'utf8')
  return JSON.parse(text)
}

test('every verdict has one declared projection', () => {
  const needsRevision = deriveReviewOutcome('needs_revision', 'wi-1')
  assert.equal(needsRevision.reviewStatus, 'needs_revision')
  assert.equal(needsRevision.blocked, false)
  assert.equal(needsRevision.awaitingReview, false)
  assert.equal(needsRevision.deliverToTopic, true)
  assert.equal(needsRevision.inboxKind, null, 'needs_revision goes back to the topic and does not wake the master')

  const rejected = deriveReviewOutcome('reject', 'wi-1')
  assert.equal(rejected.reviewStatus, 'reject', 'the reject verdict must block the topic and wake the master')
  assert.equal(rejected.blocked, true)
  assert.equal(rejected.inboxKind, 'review-reject')
  assert.equal(rejected.mergeNeeded, false)

  const passed = deriveReviewOutcome('pass', 'wi-1')
  assert.equal(passed.reviewStatus, 'pass')
  assert.equal(passed.blocked, false)
  assert.equal(passed.mergeNeeded, true)
  assert.equal(passed.inboxKind, 'merge-needed', 'a pass with a work item wakes the master to merge')
  const sharedTree = deriveReviewOutcome('pass', null)
  assert.equal(sharedTree.mergeNeeded, false)
  assert.equal(sharedTree.inboxKind, null, 'a shared-tree pass needs no merge and does not wake the master')
})

test('a second verdict is refused and leaves the first projection in place', async () => {
  await withRepo(async (repoPath) => {
    const { store, verdict } = setup(repoPath)
    await seed(store, repoPath)
    const first = await verdict.execute(
      { requestId: REQUEST_ID, verdict: 'pass', summary: 'the change holds up' },
      fakeExec(REVIEWER, repoPath),
    )
    assert.equal(first.ok, true, JSON.stringify(first))
    const second = await verdict.execute(
      { requestId: REQUEST_ID, verdict: 'needs_revision', summary: 'a later thought', findings: [{ id: 'F1', severity: 'high', problem: 'p', requiredFix: 'f' }] },
      fakeExec(REVIEWER, repoPath),
    )
    assert.equal(second.ok, false, 'a second verdict must be refused, not applied on top of the first')
    assert.equal(second.error.code, 'review/already-reviewed')
    const stored = await storedRequest(repoPath)
    assert.equal(stored.status, 'pass', 'the first verdict stays the recorded one')
    const index = await store.readIndexDocument()
    const reviewed = index.topics.find((entry) => entry.topicId === TOPIC_ID)
    assert.equal(reviewed?.reviewStatus, 'pass')
    assert.equal(reviewed?.awaitingReview, false)
    assert.equal(index.workItems.find((entry) => entry.workItemId === 'wi-1')?.status, 'reviewing')
  })
})
