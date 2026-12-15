/**
 * Run-params form model: draft conversion, patch diffing, issue copy, locks and
 * override dots.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  AUTONOMY_HINT,
  AUTONOMY_SEGMENT,
  MODEL_CHOICES,
  PEAK_DEFAULT,
  dialogPlanModel,
  draftFrom,
  concurrencyControls,
  issueFor,
  issueText,
  hasAnyOverride,
  noRunParamWrite,
  overriddenFields,
  panelStatusModel,
  paramsFrom,
  resolveRunParamWriters,
  scopeTabsModel,
  selectClassName,
  selectOptions,
  subagentRowState,
  patchBetween,
  saveButtonModel,
  scopeTabModel,
  trimNumber,
} = await import('../../../src/client/plan/run-params-model.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/defaults.ts')

function planOf(overrides = {}) {
  return {
    planId: 'P1',
    rev: 3,
    runParams: {},
    policies: [],
    ...overrides,
  }
}

test('issue labels and lookup', () => {
  assert.equal(issueText({ field: 'deadlines.heartbeatMinutes', code: 'out_of_range' }), '心跳间隔上限超出允许范围')
  assert.equal(issueText({ field: 'rotation', code: 'invalid' }), '轮换线不是有效值')
  assert.equal(issueText({ field: 'mystery', code: 'invalid' }), 'mystery不是有效值')
  assert.equal(issueFor([], ['x']), null)
  assert.deepEqual(issueFor([{ field: 'rotation.softTokens', code: 'invalid' }], ['rotation.softTokens']), {
    testId: 'run-params-error-rotation-softTokens',
    text: '上下文轮换不是有效值',
  })
  assert.deepEqual(issueFor([{ field: 'rotation.softTokens', code: 'out_of_range' }], ['rotation.softTokens']), {
    testId: 'run-params-error-rotation-softTokens',
    text: '上下文轮换超出允许范围',
  })
  assert.deepEqual(issueFor([{ field: 'rotation.softTokens', code: 'out_of_range' }], ['rotation']), {
    testId: 'run-params-error-rotation-softTokens',
    text: '上下文轮换超出允许范围',
  })
  assert.equal(issueFor([{ field: 'rotationX.softTokens', code: 'out_of_range' }], ['rotation']), null)
  assert.deepEqual(issueFor([{ field: 'blackoutWindows[0]', code: 'invalid' }], ['blackoutWindows']), {
    testId: 'run-params-error-blackoutWindows',
    text: '高峰时段不是有效值',
  })
  assert.deepEqual(issueFor([{ field: 'models.planner', code: 'invalid' }], ['models', 'subagentModel', 'router']), {
    testId: 'run-params-error-models-planner',
    text: '规划器模型不是有效值',
  })
  assert.deepEqual(issueFor([{ field: 'router.effort', code: 'invalid' }], ['models', 'subagentModel', 'router']), {
    testId: 'run-params-error-router-effort',
    text: '路由兜底档位不是有效值',
  })
})

test('labels, choices and hints', () => {
  assert.deepEqual(MODEL_CHOICES[0], { value: 'default', label: '跟随 profile 默认' })
  assert.equal(AUTONOMY_SEGMENT.manual, '手动')
  assert.match(AUTONOMY_HINT['auto-low'], /低风险自动批准/)
  assert.equal(PEAK_DEFAULT, '09:00–12:00')
  assert.equal(trimNumber(12.345), '12.35')
})

test('draftFrom handles missing budgets and blackout windows', () => {
  const base = { ...DEFAULT_RUN_PARAMS, blackoutWindows: [{ from: '09:00', to: '12:00' }] }
  const draft = draftFrom(base)
  assert.equal(draft.peakOn, true)
  assert.equal(draft.peak, '09:00–12:00')
  assert.equal(draft.tokens, '')
  assert.equal(draft.wallHours, '')
  assert.equal(draft.soft, '350')
  const withoutBudget = draftFrom({ ...base, blackoutWindows: [], budgets: { ...base.budgets, tokens: 120_000, wallClockMinutes: 90 } })
  assert.equal(withoutBudget.peakOn, false)
  assert.equal(withoutBudget.peak, PEAK_DEFAULT)
  assert.equal(withoutBudget.tokens, '12')
  assert.equal(withoutBudget.wallHours, '1.5')
})

test('paramsFrom rebuilds the full params and patchBetween returns changed keys', () => {
  const draft = draftFrom(DEFAULT_RUN_PARAMS)
  const next = paramsFrom(
    {
      ...draft,
      maxActiveTopics: 4,
      peakOn: true,
      peak: '10:00-11:30',
      tokens: '12',
      wallHours: '2',
      maxReplans: '4',
      dispatch: '6',
      heartbeat: '16',
      grace: '11',
      tick: '90',
      soft: '300',
      hard: '',
    },
    DEFAULT_RUN_PARAMS,
  )
  assert.equal(next.maxActiveTopics, 4)
  assert.deepEqual(next.blackoutWindows, [{ from: '10:00', to: '11:30' }])
  assert.equal(next.budgets.tokens, 120_000)
  assert.equal(next.budgets.wallClockMinutes, 120)
  assert.equal(next.budgets.maxReplans, 4)
  assert.equal(next.watchdogTickSeconds, 90)
  assert.equal(next.rotation.softTokens, 300_000)
  assert.ok(Number.isNaN(next.rotation.hardTokens))
  const empty = paramsFrom({ ...draft, peakOn: false, tokens: '', wallHours: '', soft: '350', hard: '500' }, DEFAULT_RUN_PARAMS)
  assert.deepEqual(empty.blackoutWindows, [])
  assert.equal(empty.budgets.tokens, null)
  assert.equal(empty.budgets.wallClockMinutes, null)
  assert.equal(empty.rotation.hardTokens, 500_000)

  const patch = patchBetween(DEFAULT_RUN_PARAMS, next)
  assert.deepEqual(Object.keys(patch).sort(), ['blackoutWindows', 'budgets', 'deadlines', 'maxActiveTopics', 'rotation', 'watchdogTickSeconds'])
  assert.deepEqual(patchBetween(DEFAULT_RUN_PARAMS, DEFAULT_RUN_PARAMS), {})
})

test('dialog model computes effective params, the subagent lock and initial drafts', () => {
  const defaults = { ...DEFAULT_RUN_PARAMS, maxActiveTopics: 5 }
  const plan = planOf({
    runParams: { maxActiveTopics: 2 },
    policies: [
      { policyId: 'p1', text: '其他', enforcedBy: null, createdAt: '2026-12-05T00:00:00.000Z' },
      { policyId: 'r2', text: '子代理', enforcedBy: 'subagentModel', createdAt: '2026-12-05T00:00:00.000Z' },
    ],
  })
  const model = dialogPlanModel(plan, defaults)
  assert.equal(model.effective.maxActiveTopics, 2)
  assert.equal(model.lock?.policyId, 'r2')
  assert.equal(model.initialDrafts.project.maxActiveTopics, 5)
  assert.equal(model.initialDrafts.plan.maxActiveTopics, 2)
  const noLock = dialogPlanModel(planOf(), defaults)
  assert.equal(noLock.lock, null)
})

test('override fields only apply to the plan scope', () => {
  const defaults = DEFAULT_RUN_PARAMS
  const next = { ...DEFAULT_RUN_PARAMS, maxActiveTopics: 9 }
  assert.deepEqual([...overriddenFields(defaults, next, 'plan')], ['maxActiveTopics'])
  assert.equal(overriddenFields(defaults, next, 'project').size, 0)
})

test('scope tabs and save labels', () => {
  const tabs = scopeTabModel(planOf())
  assert.equal(tabs.project, '项目默认')
  assert.equal(tabs.plan, '计划 v3 覆盖')
  assert.deepEqual(tabs.autonomySegments, ['manual', 'auto-low', 'auto'])
  assert.deepEqual(tabs.routerEfforts.map((entry) => entry.value), ['low', 'medium', 'high'])
  assert.deepEqual(saveButtonModel(), { cancel: '取消', save: '保存' })
})

test('panel status model reports project, run state and concurrency', () => {
  const snapshot = { projectId: 'proj-1', projectRunParams: { maxActiveTopics: 5 } }
  const runtime = { health: { normal: 2 } }
  const plan = planOf({ status: 'active', runParams: { maxActiveTopics: 2 } })
  assert.deepEqual(panelStatusModel(snapshot, runtime, plan), { projectId: 'proj-1', concurrencyText: '运行中 · 2/2 并发' })
  assert.equal(panelStatusModel(snapshot, null, planOf({ status: 'paused' })).concurrencyText, '已暂停 · 0/5 并发')
  assert.equal(panelStatusModel(snapshot, runtime, null).concurrencyText, '运行中 · 2/5 并发')
})

test('select, stepper and lock helpers', () => {
  const options = [{ value: 'default', label: '跟随 profile 默认' }]
  assert.deepEqual(selectOptions(options, 'default'), options)
  assert.deepEqual(selectOptions(options, 'custom'), [...options, { value: 'custom', label: 'custom' }])
  assert.equal(selectClassName(true, false), 'cwl-rp-select')
  assert.equal(selectClassName(false, true), 'cwl-rp-select cwl-rp-select-tiny')
  assert.equal(selectClassName(false, false), 'cwl-rp-select cwl-rp-select-narrow')
  const draft = draftFrom(DEFAULT_RUN_PARAMS)
  assert.deepEqual(concurrencyControls({ ...draft, maxActiveTopics: 1, peakOn: false }), {
    cannotDecrement: true,
    cannotIncrement: false,
    peakDisabled: true,
  })
  assert.deepEqual(concurrencyControls({ ...draft, maxActiveTopics: 10, peakOn: true }), {
    cannotDecrement: false,
    cannotIncrement: true,
    peakDisabled: false,
  })
  const lock = { policyId: 'r2', text: 't', enforcedBy: 'subagentModel', createdAt: '2026-12-05T00:00:00.000Z' }
  assert.deepEqual(subagentRowState(lock), {
    hint: '由项目记忆的规则锁定，修改请改规则',
    showLock: true,
    ruleLabel: '规则 r2',
    disabled: true,
    showDot: false,
  })
  assert.deepEqual(subagentRowState(null), {
    hint: '未被规则锁定，可直接改',
    showLock: false,
    ruleLabel: '',
    disabled: false,
    showDot: true,
  })
  assert.deepEqual(scopeTabsModel(planOf({ rev: 2 }), true), [
    { id: 'project', label: '项目默认', disabled: false },
    { id: 'plan', label: '计划 v2 覆盖', disabled: false },
  ])
  assert.equal(scopeTabsModel(planOf({ rev: 2 }), false)[0].disabled, true)
})

test('the fallback writer resolves an empty result', async () => {
  assert.deepEqual(await noRunParamWrite(), { ok: true, rev: null, issues: [] })
})

test('override set checks and writer resolution', () => {
  assert.equal(hasAnyOverride(new Set(['router.model']), ['router.model', 'router.effort']), true)
  assert.equal(hasAnyOverride(new Set(), ['router.model']), false)
  const custom = async () => ({ ok: true, rev: 1, issues: [] })
  const resolved = resolveRunParamWriters(custom)
  assert.equal(resolved.writer, custom)
  assert.equal(resolved.canSaveDefaults, true)
  const fallback = resolveRunParamWriters(undefined)
  assert.equal(fallback.canSaveDefaults, false)
  assert.equal(fallback.writer, noRunParamWrite)
})
