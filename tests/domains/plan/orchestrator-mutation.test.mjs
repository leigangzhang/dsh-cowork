/**
 * orchestrator 变异补充：投递失败的文案、评审目标状态、未释放指派、主题名与 deferMerge。
 * 规则见 src/domains/plan/orchestrator.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createOrchestrator, createPlanStore, EMPTY_PROJECTION, IllegalTransitionError } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { assignment, contract, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')

const START = '2026-12-05T06:00:00.000Z'

function fd(featureId, extra = {}) {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: ['src/'], ...extra }
}

function td(taskId       , featureId       )            {
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'], reviewPolicy: 'independent' })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: c }
}

const DRAFT            = { goal: 'g', features: [fd('F1')], tasks: [td('T1', 'F1')] }

function makeWorld(deferMerge = false) {
  const ports = createMemoryPorts(START)
  let p = 0
  let a = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `plan-${++p}` })
  const topics = new FakeTopicDirectory()
  const orch = createOrchestrator({
    projectId: 'proj',
    ports,
    store,
    topics,
    masterSessionId: 'S-master',
    params: {
      maxActiveTopics: 3,
      blackoutWindows: [],
      utcOffsetMinutes: 480,
      deadlines: DEFAULT_RUN_PARAMS.deadlines,
      rotation: DEFAULT_RUN_PARAMS.rotation,
      safetyMarginTokens: 20_000,
    },
    newAssignmentId: () => `A${++a}`,
    newMsgId: () => 'M1',
    newInboxItemId: () => 'I1',
    deferMerge,
  })
  return { ports, store, topics, orch }
}

test('编排器：投递抛出非 Error 时把值原样写进退回说明', async () => {
  const w = makeWorld()
  await w.store.importPlan({ draft: DRAFT, sourceRef: 'x' })
  const planId = 'plan-1'
  await w.store.setPlanStatus(planId, 'approved', 'approved')
  await w.store.setPlanStatus(planId, 'active', 'started')
  w.ports.sessions.createTopicSession = async () => {
    throw '字符串故障'
  }
  const report = await w.orch.runRound()
  assert.deepEqual(report.failed, [{ taskId: 'T1', assignmentId: 'A1', error: '字符串故障' }])
})

function snapshotStore(overrides                                 )            {
  return {
    snapshot: async () => ({ ...EMPTY_PROJECTION, ...overrides }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

function reviewWorld(overrides                                 , topics = new FakeTopicDirectory(), deferMerge = false) {
  const ports = createMemoryPorts(START)
  const orch = createOrchestrator({
    projectId: 'proj',
    ports,
    store: snapshotStore(overrides),
    topics,
    masterSessionId: 'S-master',
    params: {
      maxActiveTopics: 3, blackoutWindows: [], utcOffsetMinutes: 480,
      deadlines: DEFAULT_RUN_PARAMS.deadlines, rotation: DEFAULT_RUN_PARAMS.rotation, safetyMarginTokens: 20_000,
    },
    newAssignmentId: () => 'A1',
    newMsgId: () => 'M1',
    newInboxItemId: () => 'I1',
    deferMerge,
  })
  return { ports, topics, orch }
}

const REVIEW_TASK = task('T1', 'F1', { status: 'in_review' })

test('编排器：任务不存在时按结论选择目标状态', async () => {
  const { orch } = reviewWorld({})
  await assert.rejects(orch.recordReview('T9', 'pass', ''), (error        ) =>
    error instanceof IllegalTransitionError && error.to === 'merge_ready')
  await assert.rejects(orch.recordReview('T9', 'needs_revision', ''), (error        ) =>
    error instanceof IllegalTransitionError && error.to === 'running')
})

test('编排器：只认本任务未释放的指派', async () => {
  const { orch } = reviewWorld({
    tasks: new Map([['T1', REVIEW_TASK]]),
    assignments: new Map([
      ['A1', assignment('A1', 'T1', { state: 'released', sessionId: 'S1' })],
      ['A2', assignment('A2', 'T2', { state: 'running', sessionId: 'S2' })],
    ]),
  })
  await assert.rejects(orch.recordReview('T1', 'pass', ''), /没有未释放的指派/)
})

test('编排器：评审记录里的主题名找不到时为 null，不拿别的主题顶替', async () => {
  const topics = new FakeTopicDirectory()
  topics.topics.set('Y', {
    topicId: 'Y', title: '别的主题', scope: '', ownedPaths: [], aliases: [], sessionId: null, archived: false,
  })
  const { ports, orch } = reviewWorld({
    plans: new Map([['P1', plan()]]),
    tasks: new Map([['T1', REVIEW_TASK]]),
    assignments: new Map([['A1', assignment('A1', 'T1', { state: 'running', sessionId: 'S1' })]]),
  }, topics)
  await orch.recordReview('T1', 'pass', '')
  const recorded = (await ports.events.read()).find((event) => event.type === 'review.recorded')
  assert.ok(recorded?.type === 'review.recorded')
  assert.equal(recorded.payload.topicName, null)
})

const REVIEW_STATE = {
  plans: new Map([['P1', plan()]]),
  tasks: new Map([['T1', REVIEW_TASK]]),
  assignments: new Map([['A1', assignment('A1', 'T1', { state: 'running', sessionId: 'S1' })]]),
}

test('编排器：deferMerge 时只到 merge_ready，不写 done 与释放', async () => {
  const { ports, orch } = reviewWorld(REVIEW_STATE, new FakeTopicDirectory(), true)
  await orch.recordReview('T1', 'pass', '')
  const written = await ports.events.read()
  assert.deepEqual(written.map((event) => event.type), ['review.recorded', 'task.status_changed'])
  assert.equal(written[1]?.type === 'task.status_changed' ? written[1].payload.to : '', 'merge_ready')
})

test('编排器：评审通过不给主题会话投退回意见', async () => {
  const { ports, orch } = reviewWorld(REVIEW_STATE)
  await orch.recordReview('T1', 'pass', '')
  assert.deepEqual(ports.sessions.masterWakes, [])
  const prompted = ports.sessions.sessions.get('S1')?.inbox ?? []
  assert.deepEqual(prompted, [])
})
