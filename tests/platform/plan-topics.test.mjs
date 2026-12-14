import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { createMemoryPorts } = await import('../../tests/fixtures/plan-memory.mjs')
const { createPlanStore } = await import('../../src/domains/plan/index.ts')
const { createPlanTopicDirectory, createPlanTaskBranches } = await import('../../src/platform/plan-topics.ts')
const { NOW, assignment, feature, plan, task } = await import('../../tests/fixtures/plan-builders.mjs')

function setup() {
  const ports = createMemoryPorts(NOW)
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
  const sessionRows = []
  const sessions = { listSessions: async () => sessionRows }
  let nextTopic = 0
  const directory = createPlanTopicDirectory({
    kv: ports.kv,
    repoPath: '/repo',
    store,
    sessions,
    newTopicId: () => `topic-${++nextTopic}`,
  })
  return { ports, store, sessionRows, sessions, directory }
}

async function seedPlan(ports, overrides = {}) {
  const F = feature('F1', { topicId: overrides.topicId ?? null })
  const T = task('T1', 'F1', { status: overrides.status ?? 'in_review' })
  const A = assignment('A1', 'T1', { state: 'running', lockedPaths: ['src/a.ts'] })
  const released = assignment('A2', 'T1', { state: 'released', lockedPaths: ['src/old.ts'] })
  await ports.events.append([
    {
      at: NOW,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: { plan: plan({ planId: 'P1' }), features: [F], tasks: [T] },
    },
    { at: NOW, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: A } },
    { at: NOW, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: released } },
  ])
}

test('the topic directory persists create and session binding in the plan kv store', async () => {
  const { ports, store, directory } = setup()
  assert.deepEqual(await directory.list(), [])
  const topicId = await directory.create({ title: 'Topic A', scope: 'Owns invoices', ownedPaths: ['src/invoice.ts'] })
  assert.equal(topicId, 'topic-1')
  assert.deepEqual(await directory.list(), [{
    topicId: 'topic-1',
    title: 'Topic A',
    scope: 'Owns invoices',
    ownedPaths: ['src/invoice.ts'],
    aliases: [],
    sessionId: null,
    archived: false,
  }])
  await directory.bindSession('topic-1', 'S-topic-1')
  assert.equal((await directory.list())[0].sessionId, 'S-topic-1')
  await assert.rejects(() => directory.bindSession('topic-missing', 'S1'), /unknown plan topic/)

  const reopened = createPlanTopicDirectory({
    kv: ports.kv,
    repoPath: '/repo',
    store: store,
    sessions: { listSessions: async () => [] },
  })
  const listed = await reopened.list()
  assert.equal(listed[0].sessionId, 'S-topic-1')
})

test('the topic directory scores structured matches with the frozen weights', async () => {
  const { ports, directory } = setup()
  await ports.kv.set('plan.topics', {
    'topic-b': {
      topicId: 'topic-b',
      title: 'Invoice export',
      scope: 'Billing pipeline',
      ownedPaths: ['src/billing/'],
      aliases: ['billing'],
      sessionId: null,
      archived: false,
    },
    'topic-a': {
      topicId: 'topic-a',
      title: 'Unrelated',
      scope: 'Unrelated',
      ownedPaths: [],
      aliases: [],
      sessionId: null,
      archived: false,
    },
    'topic-c': {
      topicId: 'topic-c',
      title: 'Invoice export',
      scope: 'Billing pipeline',
      ownedPaths: ['src/billing/'],
      aliases: ['billing'],
      sessionId: null,
      archived: false,
    },
    'topic-archived': {
      topicId: 'topic-archived',
      title: 'Invoice export',
      scope: 'Billing pipeline',
      ownedPaths: ['src/billing/'],
      aliases: [],
      sessionId: null,
      archived: true,
    },
    'topic-empty-alias': {
      topicId: 'topic-empty-alias',
      title: 'Invoice export',
      scope: 'Billing pipeline',
      ownedPaths: [''],
      aliases: [''],
      sessionId: null,
      archived: false,
    },
  })
  const F = feature('F1', { title: 'Invoice export', ownedScope: ['src/billing/invoice.ts'] })
  const T = task('T1', 'F1', { title: 'Add CSV', contract: { objective: 'Billing pipeline work', inScope: ['src/billing/invoice.ts'] } })
  const scored = await directory.score(T, F)
  assert.deepEqual(scored.map((row) => [row.topicId, row.score]), [
    ['topic-b', 14],
    ['topic-c', 14],
    ['topic-empty-alias', 8],
  ])
})

test('the topic directory runtime reads sessions and in-flight paths from the snapshot', async () => {
  const { ports, directory, sessionRows } = setup()
  const topicId = await directory.create({ title: 'Topic A', scope: 's', ownedPaths: [] })
  await directory.bindSession(topicId, 'S1')
  const second = await directory.create({ title: 'Topic B', scope: 's', ownedPaths: [] })
  await seedPlan(ports, { topicId })
  sessionRows.push({
    sessionId: 'S1',
    running: true,
    contextTokens: 120,
    contextWindow: 1000,
    archived: false,
    lastEventAt: null,
    totalTokens: null,
    queuedMessageIds: [],
    pendingApprovalSince: null,
  })
  const rows = await directory.runtime()
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], {
    topicId,
    running: true,
    pendingReview: true,
    contextTokens: 120,
    contextWindow: 1000,
    inFlightPaths: ['src/a.ts'],
  })
  assert.deepEqual(rows[1], {
    topicId: second,
    running: false,
    pendingReview: false,
    contextTokens: null,
    contextWindow: null,
    inFlightPaths: [],
  })
})

test('the task branch registry records the topic clone and serializes concurrent writes', async () => {
  const ports = createMemoryPorts(NOW)
  const branches = createPlanTaskBranches({ kv: ports.kv, repoPath: '/repo' })
  assert.equal(await branches.get('T1'), undefined)
  await branches.record('T1', 'topic-1')
  assert.deepEqual(await branches.get('T1'), {
    topicId: 'topic-1',
    path: '/repo/.dsh-cowork/topics/topic-1',
    branch: 'cowork/topic-topic-1',
  })
  await Promise.all([
    branches.record('T2', 'topic-2'),
    branches.record('T3', 'topic-3'),
  ])
  assert.equal((await branches.get('T2')).branch, 'cowork/topic-topic-2')
  assert.equal((await branches.get('T3')).branch, 'cowork/topic-topic-3')
  const reopened = createPlanTaskBranches({ kv: ports.kv, repoPath: '/repo' })
  assert.equal((await reopened.get('T1')).topicId, 'topic-1')
})
