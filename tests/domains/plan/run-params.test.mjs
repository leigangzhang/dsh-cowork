/**
 * 运行参数：effectiveRunParams、validateRunParams 的表格用例 + setRunParams 的集成用例（内存端口 + 真实 PlanStore）。
 * 规则正文见 src/domains/plan/run-params.ts 的文件头。期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { PlanCommandError, createPlanStore, changedRunParamFields, createRunParamsCommand, effectiveRunParams, runParamChanges, validateRunParams } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { assignment, contract, plan } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('run-params')

// --- effectiveRunParams ------------------------------------------------------

test('运行参数：没有覆盖时就是项目默认', opts, () => {
  assert.deepEqual(effectiveRunParams(DEFAULT_RUN_PARAMS, plan()), { params: DEFAULT_RUN_PARAMS, overridden: [] })
})

test('运行参数：计划覆盖浅合并，overridden 按固定键序', opts, () => {
  const deadlines = { dispatchToStartMinutes: 3, heartbeatMinutes: 20, reportGraceMinutes: 5 }
  const r = effectiveRunParams(DEFAULT_RUN_PARAMS, plan({ runParams: { deadlines, maxActiveTopics: 1 } }))
  assert.deepEqual(r.params, { ...DEFAULT_RUN_PARAMS, maxActiveTopics: 1, deadlines })
  assert.deepEqual(r.overridden, ['maxActiveTopics', 'deadlines'])
})

test('运行参数：值为 undefined 的键不算覆盖', opts, () => {
  const r = effectiveRunParams(DEFAULT_RUN_PARAMS, plan({ runParams: { autonomy: undefined } }))
  assert.deepEqual(r, { params: DEFAULT_RUN_PARAMS, overridden: [] })
})

// --- validateRunParams -------------------------------------------------------

const VALIDATE = [
  { name: '空补丁合格', patch: {}, expect: [] },
  { name: '完整的默认值合格', patch: DEFAULT_RUN_PARAMS, expect: [] },
  { name: '并发 0 越界', patch: { maxActiveTopics: 0 }, expect: [{ field: 'maxActiveTopics', code: 'out_of_range' }] },
  { name: '并发 11 越界', patch: { maxActiveTopics: 11 }, expect: [{ field: 'maxActiveTopics', code: 'out_of_range' }] },
  { name: '并发不是整数', patch: { maxActiveTopics: 2.5 }, expect: [{ field: 'maxActiveTopics', code: 'out_of_range' }] },
  {
    name: '时段格式不对、起止相同',
    patch: {
      blackoutWindows: [
        { from: '09:00', to: '11:30' },
        { from: '9:00', to: '11:00' },
        { from: '24:00', to: '01:00' },
        { from: '12:00', to: '12:00' },
      ],
    },
    expect: [
      { field: 'blackoutWindows[1]', code: 'invalid' },
      { field: 'blackoutWindows[2]', code: 'invalid' },
      { field: 'blackoutWindows[3]', code: 'invalid' },
    ],
  },
  { name: '时区偏移越界', patch: { utcOffsetMinutes: 900 }, expect: [{ field: 'utcOffsetMinutes', code: 'out_of_range' }] },
  {
    name: '模型 id 为空',
    patch: { models: { master: 'deepseek', planner: ' ', topic: '', reviewer: 'x' } },
    expect: [
      { field: 'models.planner', code: 'invalid' },
      { field: 'models.topic', code: 'invalid' },
    ],
  },
  { name: '自治档不认识', patch: { autonomy: 'yolo' }, expect: [{ field: 'autonomy', code: 'invalid' }] },
  {
    name: '预算：次数 ≥ 0，token 与墙钟为 null 或 ≥ 1',
    patch: { budgets: { maxReplans: -1, maxStallsPerTask: 0, maxResetsPerTask: 1.5, tokens: 0, wallClockMinutes: null } },
    expect: [
      { field: 'budgets.maxReplans', code: 'out_of_range' },
      { field: 'budgets.maxResetsPerTask', code: 'out_of_range' },
      { field: 'budgets.tokens', code: 'out_of_range' },
    ],
  },
  { name: '看门狗 tick 太短', patch: { watchdogTickSeconds: 5 }, expect: [{ field: 'watchdogTickSeconds', code: 'out_of_range' }] },
  {
    name: '看门狗时限 1–1440 分钟',
    patch: { deadlines: { dispatchToStartMinutes: 0, heartbeatMinutes: 15, reportGraceMinutes: 2000 } },
    expect: [
      { field: 'deadlines.dispatchToStartMinutes', code: 'out_of_range' },
      { field: 'deadlines.reportGraceMinutes', code: 'out_of_range' },
    ],
  },
  { name: '轮换线：软线必须低于强制线', patch: { rotation: { softTokens: 500_000, hardTokens: 500_000 } }, expect: [{ field: 'rotation', code: 'invalid' }] },
  {
    name: '轮换线：字段越界时不再比较先后',
    patch: { rotation: { softTokens: 0, hardTokens: 100 } },
    expect: [{ field: 'rotation.softTokens', code: 'out_of_range' }],
  },
  {
    name: '1.6.0 新字段：开关不是 boolean、模型为空、档位不认识',
    patch: {
      featureBindsTopic: 'yes',
      subagentModel: ' ',
      router: { model: '', effort: 'max' },
      lowRiskSelfMerge: 1,
    },
    expect: [
      { field: 'featureBindsTopic', code: 'invalid' },
      { field: 'subagentModel', code: 'invalid' },
      { field: 'router.model', code: 'invalid' },
      { field: 'router.effort', code: 'invalid' },
      { field: 'lowRiskSelfMerge', code: 'invalid' },
    ],
  },
  {
    name: '1.6.0 新字段：合格值',
    patch: { featureBindsTopic: false, subagentModel: 'deepseek-flash', router: { model: 'deepseek-flash', effort: 'high' }, lowRiskSelfMerge: true },
    expect: [],
  },
  {
    name: '多个问题按键序',
    patch: { rotation: { softTokens: 2, hardTokens: 1 }, maxActiveTopics: 0, autonomy: 'x' },
    expect: [
      { field: 'maxActiveTopics', code: 'out_of_range' },
      { field: 'autonomy', code: 'invalid' },
      { field: 'rotation', code: 'invalid' },
    ],
  },
]

for (const c of VALIDATE) {
  test(`运行参数校验：${c.name}`, opts, () => {
    assert.deepEqual(validateRunParams(c.patch), c.expect)
  })
}

// --- setRunParams ------------------------------------------------------------

async function world() {
  const ports = createMemoryPorts('2026-12-05T06:00:00.000Z')
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'plan-1' })
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'] })
  const draft            = {
    goal: '运行参数',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: c }],
  }
  assert.equal((await store.importPlan({ draft, sourceRef: 'x' })).planId, 'plan-1')
  ports.clock.set('2026-12-05T07:00:00.000Z')
  return { ports, store, cmd: createRunParamsCommand({ projectId: 'proj', ports, store }) }
}

test('运行参数命令：计划不存在 → unknown_plan，不写事件', opts, async () => {
  const w = await world()
  const head = await w.ports.events.head()
  await assert.rejects(w.cmd.setRunParams('nope', { maxActiveTopics: 2 }), (e        ) => e instanceof PlanCommandError && e.code === 'unknown_plan')
  assert.equal(await w.ports.events.head(), head)
})

test('运行参数命令：不合格 → 返回问题，不写事件', opts, async () => {
  const w = await world()
  const head = await w.ports.events.head()
  assert.deepEqual(await w.cmd.setRunParams('plan-1', { maxActiveTopics: 0 }), {
    ok: false,
    rev: null,
    issues: [{ field: 'maxActiveTopics', code: 'out_of_range' }],
  })
  assert.equal(await w.ports.events.head(), head)
})

test('运行参数命令：空补丁不写事件，返回当前 rev', opts, async () => {
  const w = await world()
  const head = await w.ports.events.head()
  assert.deepEqual(await w.cmd.setRunParams('plan-1', {}), { ok: true, rev: 1, issues: [] })
  assert.equal(await w.ports.events.head(), head)
})

test('运行参数命令：合格 → 写事件、推送，快照里 rev + 1 并合并覆盖', opts, async () => {
  const w = await world()
  const head = await w.ports.events.head()
  const published = w.ports.publisher.published.length
  assert.deepEqual(await w.cmd.setRunParams('plan-1', { maxActiveTopics: 1 }), { ok: true, rev: 2, issues: [] })
  assert.deepEqual(await w.cmd.setRunParams('plan-1', { autonomy: 'auto-low' }), { ok: true, rev: 3, issues: [] })
  const events = await w.ports.events.read(head)
  assert.deepEqual(
    events.map((e) => [e.type, e.actor, e.at, e.type === 'plan.run_params_changed' ? e.payload : null]),
    [
      ['plan.run_params_changed', 'user', '2026-12-05T07:00:00.000Z', { planId: 'plan-1', rev: 2, runParams: { maxActiveTopics: 1 } }],
      ['plan.run_params_changed', 'user', '2026-12-05T07:00:00.000Z', { planId: 'plan-1', rev: 3, runParams: { maxActiveTopics: 1, autonomy: 'auto-low' } }],
    ],
 )
  assert.equal(w.ports.publisher.published.length, published + 2)
  const p = (await w.store.snapshot()).plans.get('plan-1')
  assert.equal(p?.rev, 3)
  assert.deepEqual(p?.runParams, { maxActiveTopics: 1, autonomy: 'auto-low' })
  assert.equal(p?.updatedAt, '2026-12-05T07:00:00.000Z')
})

// --- 1.6.0：变更与补发 --------------------------------------------------------

test('运行参数（1.6.0）：changedRunParamFields 按字段表顺序给叶子字段', opts, () => {
  const after            = {
    ...DEFAULT_RUN_PARAMS,
    rotation: { softTokens: 300_000, hardTokens: 500_000 },
    models: { ...DEFAULT_RUN_PARAMS.models, topic: 'deepseek-pro' },
    featureBindsTopic: false,
    blackoutWindows: [{ from: '09:00', to: '12:00' }],
  }
  assert.deepEqual(changedRunParamFields(DEFAULT_RUN_PARAMS, after), [
    'featureBindsTopic',
    'blackoutWindows',
    'models.topic',
    'rotation.softTokens',
  ])
  assert.deepEqual(changedRunParamFields(DEFAULT_RUN_PARAMS, DEFAULT_RUN_PARAMS), [])
})

test('运行参数（1.6.0）：计划覆盖里的 autonomy 同步到计划本身', opts, async () => {
  const w = await world()
  await w.cmd.setRunParams('plan-1', { autonomy: 'auto' })
  assert.equal((await w.store.snapshot()).plans.get('plan-1')?.autonomy, 'auto')
})

test('运行参数（1.6.0）：保存后补发给在跑任务，只列真的变了的字段；没变不补发', opts, async () => {
  const w = await world()
  const sessionId = await w.ports.sessions.createTopicSession({ topicId: 'topic-1', title: 'x', seed: 'seed' })
  await w.ports.events.append([{
    at: '2026-12-05T07:00:00.000Z',
    projectId: 'proj',
    type: 'assignment.reserved',
    actor: 'plugin',
    payload: { assignment: assignment('A1', 'T1', { sessionId }) },
  }])
  const inbox = () => w.ports.sessions.sessions.get(sessionId)?.inbox.slice(1) ?? []
  await w.cmd.setRunParams('plan-1', { deadlines: { ...DEFAULT_RUN_PARAMS.deadlines, heartbeatMinutes: 20 }, maxActiveTopics: 3 })
  assert.deepEqual(inbox().map((m) => [m.mode, m.text]), [['queue', '【运行参数】T1：心跳间隔上限 已改，从下一回合起按新值执行。']])
  await w.cmd.setProjectDefaults({ autonomy: 'auto-low', deadlines: { ...DEFAULT_RUN_PARAMS.deadlines, heartbeatMinutes: 30 } })
  assert.equal(inbox().at(-1)?.text, '【运行参数】T1：计划与补丁的批准 已改，从下一回合起按新值执行。')
  await w.cmd.setProjectDefaults({ deadlines: { ...DEFAULT_RUN_PARAMS.deadlines, heartbeatMinutes: 40 } })
  assert.equal(inbox().length, 2)
})

test('运行参数（1.6.0）：runParamChanges 给项目记忆的变更记录，新的在前', opts, async () => {
  const w = await world()
  await w.cmd.setProjectDefaults({ autonomy: 'auto-low' })
  w.ports.clock.set('2026-12-05T08:00:00.000Z')
  await w.cmd.setRunParams('plan-1', { maxActiveTopics: 2, autonomy: 'manual' })
  await w.cmd.setRunParams('plan-1', { maxActiveTopics: 2 })
  assert.deepEqual(runParamChanges(await w.ports.events.read()), [
    { at: '2026-12-05T08:00:00.000Z', scope: 'plan', planId: 'plan-1', rev: 2, fields: ['maxActiveTopics'] },
    { at: '2026-12-05T07:00:00.000Z', scope: 'project', planId: null, rev: null, fields: ['autonomy'] },
  ])
})
