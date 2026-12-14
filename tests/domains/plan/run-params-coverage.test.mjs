/**
 * run-params 行覆盖：预算 / 截止时间的逐字段校验，以及补发失败不回滚事件、只记 console.warn。
 * 规则见 src/domains/plan/run-params.ts 文件头第二、五节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { createRunParamsCommand, EMPTY_PROJECTION, validateRunParams } = await import('../../../src/domains/plan/index.ts')
const { assignment, plan, task } = await import('../../fixtures/plan-builders.mjs')

const START = '2026-12-05T06:00:00.000Z'

test('validateRunParams：budgets.maxStallsPerTask / wallClockMinutes 与 deadlines.heartbeatMinutes 越界逐条报出', () => {
  assert.deepEqual(
    validateRunParams({
      budgets: { ...DEFAULT_RUN_PARAMS.budgets, maxStallsPerTask: -1, wallClockMinutes: 0 },
    }).map((issue) => [issue.field, issue.code]),
    [
      ['budgets.maxStallsPerTask', 'out_of_range'],
      ['budgets.wallClockMinutes', 'out_of_range'],
    ],
 )

  assert.deepEqual(
    validateRunParams({
      deadlines: { ...DEFAULT_RUN_PARAMS.deadlines, heartbeatMinutes: 0 },
    }).map((issue) => [issue.field, issue.code]),
    [['deadlines.heartbeatMinutes', 'out_of_range']],
 )
})

function snapshotStore(current) {
  return {
    snapshot: async () => ({
      ...EMPTY_PROJECTION,
      plans: new Map([[current.planId, current]]),
      tasks: new Map([['T1', task('T1', 'F')]]),
      assignments: new Map([['X1', assignment('X1', 'T1', { sessionId: 'S1', state: 'running' })]]),
    }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

test('setRunParams：补发运行参数失败只记注入的 log，事件照写、命令仍成功', async () => {
  const ports = createMemoryPorts(START)
  ports.sessions.prompt = async () => {
    throw new Error('会话已断开')
  }
  const store = snapshotStore(plan({ rev: 1 }))
  const warnings = []
  const command = createRunParamsCommand({
    projectId: 'proj',
    ports,
    store,
    log: (message) => warnings.push([message]),
  })

  const result = await command.setRunParams('P1', { maxActiveTopics: 5 })

  assert.deepEqual(result, { ok: true, rev: 2, issues: [] })
  assert.deepEqual((await ports.events.read()).map((event) => event.type), ['plan.run_params_changed'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]?.[0] ?? '', /^运行参数补发失败 S1：会话已断开$/)
})
