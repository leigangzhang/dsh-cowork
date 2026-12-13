/**
 * run-params 变异补充：校验边界、空补丁、补发筛选与变更记录。
 * 规则见 src/domains/plan/run-params.ts 文件头第二、三、四、五节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { createRunParamsCommand, EMPTY_PROJECTION, runParamChanges, validateRunParams } = await import('../../../src/domains/plan/index.ts')
const { assignment, plan, task } = await import('../../fixtures/plan-builders.mjs')

const START = '2026-12-05T06:00:00.000Z'

function storeOf(snapshot) {
  return {
    snapshot: async () => snapshot,
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

function baseSnapshot(overrides = {}) {
  return {
    ...EMPTY_PROJECTION,
    plans: new Map([['P1', plan()]]),
    tasks: new Map([['T1', task('T1', 'F1')]]),
    ...overrides,
  }
}

test('validateRunParams：整数区间的上下端点都算合格', () => {
  assert.deepEqual(validateRunParams({ maxActiveTopics: 1, utcOffsetMinutes: -720, watchdogTickSeconds: 10 }), [])
  assert.deepEqual(validateRunParams({ maxActiveTopics: 10, utcOffsetMinutes: 840, watchdogTickSeconds: 600 }), [])
})

test('validateRunParams：rotation.hardTokens 不合法时逐条报出', () => {
  assert.deepEqual(validateRunParams({ rotation: { softTokens: 1, hardTokens: 0 } }), [
    { field: 'rotation.hardTokens', code: 'out_of_range' },
  ])
})

test('setProjectDefaults：空补丁不写事件', async () => {
  const ports = createMemoryPorts(START)
  const command = createRunParamsCommand({ projectId: 'proj', ports, store: storeOf(baseSnapshot()) })
  const head = await ports.events.head()
  assert.deepEqual(await command.setProjectDefaults({}), { ok: true, rev: null, issues: [] })
  assert.equal(await ports.events.head(), head)
})

test('运行参数补发：跳过已释放、无会话、别的计划与已补发过的会话', async () => {
  const ports = createMemoryPorts(START)
  const prompted = []
  ports.sessions.prompt = async ({ sessionId }) => {
    prompted.push(sessionId)
    return 'M1'
  }
  const snapshot = baseSnapshot({
    plans: new Map([['P1', plan()]]),
    tasks: new Map([
      ['T1', task('T1', 'F1')],
      ['T2', task('T2', 'F1')],
      ['T3', task('T3', 'F1')],
      ['T4', task('T4', 'F1')],
      ['T9', task('T9', 'F1', { planId: 'P2' })],
    ]),
    assignments: new Map([
      ['A1', assignment('A1', 'T1', { sessionId: 'S1', state: 'released' })],
      ['A2', assignment('A2', 'T2', { sessionId: null })],
      ['A3', assignment('A3', 'T3', { sessionId: 'S3' })],
      ['A4', assignment('A4', 'T4', { sessionId: 'S4' })],
      ['A5', assignment('A5', 'T1', { sessionId: 'S4' })],
      ['A9', assignment('A9', 'T9', { sessionId: 'S9' })],
    ]),
  })
  const command = createRunParamsCommand({ projectId: 'proj', ports, store: storeOf(snapshot) })
  await command.setProjectDefaults({ autonomy: 'auto-low' })
  assert.deepEqual(prompted, ['S3', 'S4'])
})

test('runParamChanges：plan.created 记下计划覆盖，之后的变更只算真的变了的字段', () => {
  const created = plan({ runParams: { autonomy: 'auto-low' } })
  const changes = runParamChanges([
    {
      seq: 1, at: '2026-12-05T06:00:00.000Z', projectId: 'proj', type: 'plan.created', actor: 'planner',
      payload: { plan: created, features: [], tasks: [] },
    },
    {
      seq: 2, at: '2026-12-05T07:00:00.000Z', projectId: 'proj', type: 'plan.run_params_changed', actor: 'user',
      payload: { planId: 'P1', rev: 2, runParams: { autonomy: 'auto-low', maxActiveTopics: 2 } },
    },
  ])
  assert.deepEqual(changes, [
    { at: '2026-12-05T07:00:00.000Z', scope: 'plan', planId: 'P1', rev: 2, fields: ['maxActiveTopics'] },
  ])
})

test('runParamChanges：没有 plan.created 时按默认值算变更，不崩', () => {
  const changes = runParamChanges([
    {
      seq: 1, at: '2026-12-05T07:00:00.000Z', projectId: 'proj', type: 'plan.run_params_changed', actor: 'user',
      payload: { planId: 'P1', rev: 2, runParams: { maxActiveTopics: 2 } },
    },
  ])
  assert.deepEqual(changes, [
    { at: '2026-12-05T07:00:00.000Z', scope: 'plan', planId: 'P1', rev: 2, fields: ['maxActiveTopics'] },
  ])
})

test('runParamChanges：没有字段变化的记录不出条目', () => {
  const changes = runParamChanges([
    {
      seq: 1, at: '2026-12-05T06:00:00.000Z', projectId: 'proj', type: 'project.run_params_changed', actor: 'user',
      payload: { runParams: DEFAULT_RUN_PARAMS },
    },
  ])
  assert.deepEqual(changes, [])
})

test('runParamChanges：项目默认的变更与计划覆盖互不影响', () => {
  const changes = runParamChanges([
    {
      seq: 1, at: '2026-12-05T06:00:00.000Z', projectId: 'proj', type: 'project.run_params_changed', actor: 'user',
      payload: { runParams: { ...DEFAULT_RUN_PARAMS, autonomy: 'auto-low' } },
    },
  ])
  assert.deepEqual(changes, [
    { at: '2026-12-05T06:00:00.000Z', scope: 'project', planId: null, rev: null, fields: ['autonomy'] },
  ])
})
