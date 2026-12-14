/**
 * DAG patch overlay data: nodes added/changed/removed and dependency edges
 * before/after the proposal.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { feature, task } = await import('../../fixtures/plan-builders.mjs')
const { patchOverlay } = await import('../../../src/client/plan/patch-preview.ts')

const FEATURES = [feature('A'), feature('B', { dependsOn: ['A'] })]
const TASKS = [
  task('T1', 'A', { status: 'done' }),
  task('T2', 'A', { dependsOn: ['T1'] }),
  task('T3', 'B', { status: 'pending', readySince: null }),
  task('T9', 'A', { status: 'cancelled' }),
]

function proposal(fields = {}) {
  return {
    proposalId: 'PP1',
    planId: 'P1',
    patch: { planId: 'P1', baseRev: 1, reason: '拆分 T2', ops: [] },
    features: [],
    tasks: [],
    cancelledTaskIds: [],
    approvalReasons: ['manual'],
    issues: [],
    inboxItemId: 'I1',
    status: 'open',
    createdAt: '2026-12-05T06:00:00.000Z',
    resolvedAt: null,
    ...fields,
  }
}

test('patchOverlay splits a task: added, removed and edge before/after', () => {
  const overlay = patchOverlay(
    FEATURES,
    TASKS,
    proposal({
      tasks: [
        task('T2a', 'A', { status: 'pending', dependsOn: ['T1'] }),
        task('T2b', 'A', { status: 'pending', dependsOn: ['T2a'] }),
      ],
      cancelledTaskIds: ['T2'],
    }),
  )
  assert.deepEqual(overlay.tasks.map((entry) => entry.taskId), ['T1', 'T2', 'T3', 'T9', 'T2a', 'T2b'])
  assert.deepEqual([...overlay.nodes], [['T2', 'removed'], ['T2a', 'added'], ['T2b', 'added']])
  assert.deepEqual(overlay.counts, { added: 2, changed: 0, removed: 1 })
  assert.deepEqual(
    overlay.edges.map((edge) => [edge.from, edge.to, edge.via, edge.diff]),
    [
      ['T2b', 'T3', 'feature', 'added'],
      ['T1', 'T2a', 'task', 'added'],
      ['T2a', 'T2b', 'task', 'added'],
      ['T1', 'T2', 'task', 'removed'],
      ['T2', 'T3', 'feature', 'removed'],
    ],
  )
})

test('patchOverlay marks changed dependencies and append a new Feature', () => {
  const overlay = patchOverlay(
    FEATURES,
    TASKS,
    proposal({
      features: [feature('C'), feature('A')],
      tasks: [task('T3', 'B', { status: 'pending', dependsOn: ['T1'] }), task('T4', 'C', { status: 'pending' })],
    }),
  )
  assert.deepEqual(overlay.features.map((entry) => entry.featureId), ['A', 'B', 'C'])
  assert.deepEqual([...overlay.nodes], [['T3', 'changed'], ['T4', 'added']])
  assert.deepEqual(
    overlay.edges.map((edge) => [edge.from, edge.to, edge.diff]),
    [
      ['T1', 'T2', 'kept'],
      ['T1', 'T3', 'added'],
      ['T2', 'T3', 'kept'],
    ],
  )
})

test('patchOverlay with no ops keeps the original tasks and counts zeros', () => {
  const overlay = patchOverlay(FEATURES, TASKS, proposal())
  assert.deepEqual(overlay.tasks, TASKS)
  assert.deepEqual([...overlay.nodes], [])
  assert.deepEqual(overlay.counts, { added: 0, changed: 0, removed: 0 })
})
