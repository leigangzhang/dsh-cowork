/**
 * 运行参数（P2）：项目默认 / 本计划覆盖。面板「运行参数」与 `POST /plans/:planId/run-params` 的后端。
 * 规则以 tests/domains/plan/run-params.test.mjs 为准。
 *
 * 一、effectiveRunParams(defaults, plan)（纯函数）：params = { ...defaults, ...plan.runParams }（浅合并，嵌套对象整体替换；
 *    plan.runParams 里值为 undefined 的键不算覆盖）；overridden = RUN_PARAM_KEYS 里被覆盖的键，按 RUN_PARAM_KEYS 顺序。
 *
 * 二、validateRunParams(patch)（纯函数）：按 RUN_PARAM_KEYS 顺序检查 patch 里出现的键，嵌套字段按下面列出的顺序，
 *    每个不合格的字段一条 { field, code }（field 是点路径，数组下标写成 `[i]`）。整数 = Number.isInteger。
 *    键序（1.6.0）：maxActiveTopics、featureBindsTopic、blackoutWindows、utcOffsetMinutes、models、subagentModel、router、
 *    autonomy、lowRiskSelfMerge、budgets、watchdogTickSeconds、deadlines、rotation。
 *    - maxActiveTopics：整数 1–10，否则 out_of_range。
 *    - blackoutWindows：每一项 from、to 都匹配 `HH:MM`（00:00–23:59）且 from ≠ to，否则 `blackoutWindows[i]` invalid。
 *    - utcOffsetMinutes：整数 −720–840，否则 out_of_range。
 *    - models：master、planner、topic、reviewer 依次，去首尾空白后为空 → `models.<role>` invalid。
 *    - subagentModel（1.6.0）：去首尾空白后为空 → invalid。
 *    - router（1.6.0）：model 去首尾空白后为空 → `router.model` invalid；effort 不在 ROUTER_EFFORTS → `router.effort` invalid。
 *    - autonomy：不在 AUTONOMY_LEVELS → invalid。
 *    - featureBindsTopic、lowRiskSelfMerge（1.6.0）：不是 boolean → invalid。
 *    - budgets：maxReplans、maxStallsPerTask、maxResetsPerTask 依次，整数 ≥ 0，否则 out_of_range；
 *      tokens、wallClockMinutes 依次，null 或整数 ≥ 1，否则 out_of_range。
 *    - watchdogTickSeconds：整数 10–600，否则 out_of_range。
 *    - deadlines：dispatchToStartMinutes、heartbeatMinutes、reportGraceMinutes 依次，整数 1–1440，否则 out_of_range。
 *    - rotation：softTokens、hardTokens 依次，整数 ≥ 1，否则 out_of_range；两者都合格但 softTokens ≥ hardTokens → `rotation` invalid。
 *
 * 三、createRunParamsCommand(deps).setRunParams(planId, patch)：
 *    计划不存在 → 抛 PlanCommandError('unknown_plan')，不写事件。
 *    issues = validateRunParams(patch)；非空 → 返回 { ok: false, rev: null, issues }，不写事件。
 *    patch 没有任何键（或全是 undefined）→ 返回 { ok: true, rev: 当前 rev, issues: [] }，不写事件。
 *    否则追加一条 plan.run_params_changed { planId, rev: 当前 rev + 1, runParams: { ...plan.runParams, ...patch 里非 undefined 的键 } }
 *    （actor 'user'，at = clock.now()，projectId = deps.projectId），推送，返回 { ok: true, rev: 新 rev, issues: [] }。
 *
 * 四、项目级默认（P7，1.5.0；补 P2「项目级可改的默认」）：
 *    projectRunParamsDefaults(overrides) = { ...DEFAULT_RUN_PARAMS, ...overrides 里非 undefined 的键 }（浅合并）。
 *    视图与快照的「默认」都用它：effectiveRunParams(projectRunParamsDefaults(projection.projectRunParams), plan)。
 *    setProjectDefaults(patch)：issues = validateRunParams(patch)，非空 → { ok: false, rev: null, issues }，不写事件；
 *    patch 没有任何键 → { ok: true, rev: null, issues: [] }，不写事件；否则追加 project.run_params_changed
 *    { runParams: { ...当前 projectRunParams, ...patch 里非 undefined 的键 } }（actor 'user'），推送，{ ok: true, rev: null, issues: [] }。
 *    存在事件日志里（不是 KvStore），面板经 SSE 同步；P2 记的 KvStore 方案作废（面板拿不到变化通知）。
 *
 * 五、变更与补发（P7，1.6.0，运行参数设计稿 docs/design/p7/run-params.png）：
 *    changedRunParamFields(before, after)（纯函数）：两份完整 RunParams 的叶子字段差异，按 RUN_PARAM_FIELDS 顺序给字段路径。
 *    RUN_PARAM_FIELDS：maxActiveTopics、featureBindsTopic、blackoutWindows（整体比较）、utcOffsetMinutes、models.<ROLES 顺序>、
 *    subagentModel、router.model、router.effort、autonomy、lowRiskSelfMerge、budgets.<tokens、wallClockMinutes、maxReplans、
 *    maxStallsPerTask、maxResetsPerTask>、watchdogTickSeconds、deadlines.<dispatchToStartMinutes、heartbeatMinutes、
 *    reportGraceMinutes>、rotation.<softTokens、hardTokens>。RUN_PARAM_FIELD_NAMES 给每个字段的中文名。
 *    命令写事件之后补发：setRunParams 补发给本计划、setProjectDefaults 补发给全部计划里在跑的任务——assignment 未 released、
 *    sessionId 非 null，且有效值（effectiveRunParams）真的变了的字段非空；每个会话一次
 *    sessions.prompt({ sessionId, mode: 'queue', text: `【运行参数】<taskId>：<字段名用「、」连接> 已改，从下一回合起按新值执行。` })；
 *    投递失败只记注入的 log（未注入时静默），不回滚事件（新派发的任务读到的就是新值）。
 *    runParamChanges(events)（纯函数）：项目记忆里的「变更记录」。按事件顺序重放 plan.created / plan.run_params_changed /
 *    project.run_params_changed：前者记下计划覆盖；后两者各给一条 { at, scope: 'project' | 'plan', planId, rev, fields }
 *    （fields = 改之前与改之后完整参数的 changedRunParamFields；项目默认的完整参数 = projectRunParamsDefaults，
 *    计划的完整参数 = DEFAULT_RUN_PARAMS 浅合并计划覆盖），fields 为空的不出条目；新的在前。
 */
import {
  AUTONOMY_LEVELS,
  DEFAULT_RUN_PARAMS,
  ROLES,
  ROUTER_EFFORTS,
  type Assignment,
  type DomainEvent,
  type NewDomainEvent,
  type Plan,
  type PlanId,
  type ProjectId,
  type RunParams,
} from '../../protocol/index.js'
import type { Ports } from './ports.js'
import { PlanCommandError } from './errors.js'
import type { PlanStore } from './plan-store.js'

export const RUN_PARAM_KEYS = [
  'maxActiveTopics',
  'featureBindsTopic',
  'blackoutWindows',
  'utcOffsetMinutes',
  'models',
  'subagentModel',
  'router',
  'autonomy',
  'lowRiskSelfMerge',
  'budgets',
  'watchdogTickSeconds',
  'deadlines',
  'rotation',
] as const satisfies readonly (keyof RunParams)[]
export type RunParamKey = (typeof RUN_PARAM_KEYS)[number]

export interface EffectiveRunParams {
  readonly params: RunParams
  readonly overridden: readonly RunParamKey[]
}

export function effectiveRunParams(defaults: RunParams, plan: Plan): EffectiveRunParams {
  const overrides: Partial<RunParams> = {}
  const overridden: RunParamKey[] = []
  for (const key of RUN_PARAM_KEYS) {
    const value = plan.runParams[key]
    if (value === undefined) continue
    Object.assign(overrides, { [key]: value })
    overridden.push(key)
  }
  return { params: { ...defaults, ...overrides }, overridden }
}

export interface RunParamIssue {
  readonly field: string
  readonly code: 'out_of_range' | 'invalid'
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

function isIntegerInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

type RunParamValidator = (patch: Partial<RunParams>) => readonly RunParamIssue[]

function rangeIssues(field: string, value: unknown, min: number, max: number): readonly RunParamIssue[] {
  return isIntegerInRange(value, min, max) ? [] : [{ field, code: 'out_of_range' }]
}

function booleanIssues(field: 'featureBindsTopic' | 'lowRiskSelfMerge', value: unknown): readonly RunParamIssue[] {
  return typeof value === 'boolean' ? [] : [{ field, code: 'invalid' }]
}

function blackoutWindowIssues(patch: Partial<RunParams>): readonly RunParamIssue[] {
  const issues: RunParamIssue[] = []
  const windows = patch.blackoutWindows ?? []
  windows.forEach((window, index) => {
    const valid = typeof window.from === 'string'
      && typeof window.to === 'string'
      && HHMM.test(window.from)
      && HHMM.test(window.to)
      && window.from !== window.to
    if (!valid) issues.push({ field: `blackoutWindows[${index}]`, code: 'invalid' })
  })
  return issues
}

function invalidModelIdIssues(field: string, value: unknown): RunParamIssue[] {
  if (typeof value === 'string' && value.trim() !== '') return []
  return [{ field, code: 'invalid' }]
}

function modelIssues(patch: Partial<RunParams>): readonly RunParamIssue[] {
  const issues: RunParamIssue[] = []
  for (const role of ROLES) {
    issues.push(...invalidModelIdIssues(`models.${role}`, patch.models?.[role]))
  }
  return issues
}

function routerIssues(patch: Partial<RunParams>): readonly RunParamIssue[] {
  const router = patch.router
  if (router === undefined) return []
  const issues = invalidModelIdIssues('router.model', router.model)
  if (!(ROUTER_EFFORTS as readonly string[]).includes(router.effort)) {
    issues.push({ field: 'router.effort', code: 'invalid' })
  }
  return issues
}

function autonomyIssues(patch: Partial<RunParams>): readonly RunParamIssue[] {
  if ((AUTONOMY_LEVELS as readonly string[]).includes(patch.autonomy ?? '')) return []
  return [{ field: 'autonomy', code: 'invalid' }]
}

function budgetIssues(patch: Partial<RunParams>): readonly RunParamIssue[] {
  const budgets = patch.budgets
  if (budgets === undefined) return []
  const issues: RunParamIssue[] = []
  if (!isNonNegativeInteger(budgets.maxReplans)) issues.push({ field: 'budgets.maxReplans', code: 'out_of_range' })
  if (!isNonNegativeInteger(budgets.maxStallsPerTask)) {
    issues.push({ field: 'budgets.maxStallsPerTask', code: 'out_of_range' })
  }
  if (!isNonNegativeInteger(budgets.maxResetsPerTask)) {
    issues.push({ field: 'budgets.maxResetsPerTask', code: 'out_of_range' })
  }
  if (budgets.tokens !== null && !isPositiveInteger(budgets.tokens)) {
    issues.push({ field: 'budgets.tokens', code: 'out_of_range' })
  }
  if (budgets.wallClockMinutes !== null && !isPositiveInteger(budgets.wallClockMinutes)) {
    issues.push({ field: 'budgets.wallClockMinutes', code: 'out_of_range' })
  }
  return issues
}

function deadlineIssues(patch: Partial<RunParams>): readonly RunParamIssue[] {
  const deadlines = patch.deadlines
  if (deadlines === undefined) return []
  const issues: RunParamIssue[] = []
  if (!isIntegerInRange(deadlines.dispatchToStartMinutes, 1, 1440)) {
    issues.push({ field: 'deadlines.dispatchToStartMinutes', code: 'out_of_range' })
  }
  if (!isIntegerInRange(deadlines.heartbeatMinutes, 1, 1440)) {
    issues.push({ field: 'deadlines.heartbeatMinutes', code: 'out_of_range' })
  }
  if (!isIntegerInRange(deadlines.reportGraceMinutes, 1, 1440)) {
    issues.push({ field: 'deadlines.reportGraceMinutes', code: 'out_of_range' })
  }
  return issues
}

function rotationIssues(patch: Partial<RunParams>): readonly RunParamIssue[] {
  const rotation = patch.rotation
  if (rotation === undefined) return []
  const softOk = isPositiveInteger(rotation.softTokens)
  const hardOk = isPositiveInteger(rotation.hardTokens)
  const issues: RunParamIssue[] = []
  if (!softOk) issues.push({ field: 'rotation.softTokens', code: 'out_of_range' })
  if (!hardOk) issues.push({ field: 'rotation.hardTokens', code: 'out_of_range' })
  if (softOk && hardOk && rotation.softTokens >= rotation.hardTokens) {
    issues.push({ field: 'rotation', code: 'invalid' })
  }
  return issues
}

/** 每个键的校验；执行顺序由 validateRunParams 按 RUN_PARAM_KEYS 决定。 */
const RUN_PARAM_VALIDATORS: Readonly<Record<RunParamKey, RunParamValidator>> = {
  maxActiveTopics: (patch) => rangeIssues('maxActiveTopics', patch.maxActiveTopics, 1, 10),
  featureBindsTopic: (patch) => booleanIssues('featureBindsTopic', patch.featureBindsTopic),
  blackoutWindows: blackoutWindowIssues,
  utcOffsetMinutes: (patch) => rangeIssues('utcOffsetMinutes', patch.utcOffsetMinutes, -720, 840),
  models: modelIssues,
  subagentModel: (patch) => invalidModelIdIssues('subagentModel', patch.subagentModel),
  router: routerIssues,
  autonomy: autonomyIssues,
  lowRiskSelfMerge: (patch) => booleanIssues('lowRiskSelfMerge', patch.lowRiskSelfMerge),
  budgets: budgetIssues,
  watchdogTickSeconds: (patch) => rangeIssues('watchdogTickSeconds', patch.watchdogTickSeconds, 10, 600),
  deadlines: deadlineIssues,
  rotation: rotationIssues,
}

export function validateRunParams(patch: Partial<RunParams>): readonly RunParamIssue[] {
  const issues: RunParamIssue[] = []
  for (const key of RUN_PARAM_KEYS) {
    if (patch[key] === undefined) continue
    issues.push(...RUN_PARAM_VALIDATORS[key](patch))
  }
  return issues
}

export interface RunParamsDeps {
  readonly projectId: ProjectId
  readonly ports: Ports
  readonly store: PlanStore
  /** 失败日志由宿主注入；核心不直接使用 console。 */
  readonly log?: (message: string) => void
}

export interface SetRunParamsResult {
  readonly ok: boolean
  readonly rev: number | null
  readonly issues: readonly RunParamIssue[]
}

export interface RunParamsCommand {
  setRunParams(planId: PlanId, patch: Partial<RunParams>): Promise<SetRunParamsResult>
  /** P7：项目级默认（第四条）。 */
  setProjectDefaults(patch: Partial<RunParams>): Promise<SetRunParamsResult>
}

function definedKeys(patch: Partial<RunParams>): Partial<RunParams> | null {
  const defined: Partial<RunParams> = {}
  let changed = false
  for (const key of RUN_PARAM_KEYS) {
    const value = patch[key]
    if (value === undefined) continue
    Object.assign(defined, { [key]: value })
    changed = true
  }
  return changed ? defined : null
}

export function projectRunParamsDefaults(overrides: Partial<RunParams>): RunParams {
  const defined = definedKeys(overrides)
  return defined === null ? DEFAULT_RUN_PARAMS : { ...DEFAULT_RUN_PARAMS, ...defined }
}

export function createRunParamsCommand(deps: RunParamsDeps): RunParamsCommand {
  const { projectId, ports, store } = deps

  return {
    setRunParams: async (planId, patch) => {
      const snapshot = await store.snapshot()
      const plan = snapshot.plans.get(planId)
      if (plan === undefined) throw new PlanCommandError('unknown_plan', `计划不存在：${planId}`)

      const issues = validateRunParams(patch)
      if (issues.length > 0) return { ok: false, rev: null, issues }

      const defined: Partial<RunParams> = {}
      let changed = false
      for (const key of RUN_PARAM_KEYS) {
        const value = patch[key]
        if (value === undefined) continue
        Object.assign(defined, { [key]: value })
        changed = true
      }
      if (!changed) return { ok: true, rev: plan.rev, issues: [] }

      const rev = plan.rev + 1
      const event: NewDomainEvent = {
        at: ports.clock.now(),
        projectId,
        type: 'plan.run_params_changed',
        actor: 'user',
        payload: { planId, rev, runParams: { ...plan.runParams, ...defined } },
      }
      const written = await ports.events.append([event])
      for (const writtenEvent of written) ports.publisher.publish(projectId, { type: 'event', event: writtenEvent })
      const defaults = projectRunParamsDefaults(snapshot.projectRunParams)
      const before = effectiveRunParams(defaults, plan).params
      const after = effectiveRunParams(defaults, { ...plan, runParams: { ...plan.runParams, ...defined } }).params
      await notifyRunning(snapshot, [plan.planId], () => changedRunParamFields(before, after))
      return { ok: true, rev, issues: [] }
    },

    setProjectDefaults: async (patch) => {
      const issues = validateRunParams(patch)
      if (issues.length > 0) return { ok: false, rev: null, issues }
      const defined = definedKeys(patch)
      if (defined === null) return { ok: true, rev: null, issues: [] }
      const snapshot = await store.snapshot()
      const current = snapshot.projectRunParams
      const written = await ports.events.append([{
        at: ports.clock.now(),
        projectId,
        type: 'project.run_params_changed',
        actor: 'user',
        payload: { runParams: { ...current, ...defined } },
      }])
      for (const writtenEvent of written) ports.publisher.publish(projectId, { type: 'event', event: writtenEvent })
      const beforeDefaults = projectRunParamsDefaults(current)
      const afterDefaults = projectRunParamsDefaults({ ...current, ...defined })
      await notifyRunning(snapshot, [...snapshot.plans.keys()], (planId) => {
        const plan = snapshot.plans.get(planId)
        if (plan === undefined) return []
        return changedRunParamFields(effectiveRunParams(beforeDefaults, plan).params, effectiveRunParams(afterDefaults, plan).params)
      })
      return { ok: true, rev: null, issues: [] }
    },
  }

  async function notifyRunning(
    snapshot: Awaited<ReturnType<PlanStore['snapshot']>>,
    planIds: readonly PlanId[],
    fieldsFor: (planId: PlanId) => readonly RunParamField[],
  ): Promise<void> {
    const sent = new Set<string>()
    for (const planId of planIds) {
      const fields = fieldsFor(planId)
      if (fields.length === 0) continue
      const names = fields.map((field) => RUN_PARAM_FIELD_NAMES[field]).join('、')
      for (const assignment of snapshot.assignments.values()) {
        await notifyAssignment(snapshot, assignment, planId, names, sent)
      }
    }
  }

  /** 一个 assignment 至多发一条补发；失败只记注入的 log，不回滚事件。 */
  async function notifyAssignment(
    snapshot: Awaited<ReturnType<PlanStore['snapshot']>>,
    assignment: Assignment,
    planId: PlanId,
    names: string,
    sent: Set<string>,
  ): Promise<void> {
    if (assignment.state === 'released' || assignment.sessionId === null || sent.has(assignment.sessionId)) return
    if (snapshot.tasks.get(assignment.taskId)?.planId !== planId) return
    sent.add(assignment.sessionId)
    try {
      await ports.sessions.prompt({
        sessionId: assignment.sessionId,
        mode: 'queue',
        text: `【运行参数】${assignment.taskId}：${names} 已改，从下一回合起按新值执行。`,
      })
    } catch (error) {
      deps.log?.(`运行参数补发失败 ${assignment.sessionId}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

const RUN_PARAM_FIELDS = [
  'maxActiveTopics',
  'featureBindsTopic',
  'blackoutWindows',
  'utcOffsetMinutes',
  ...ROLES.map((role) => `models.${role}` as const),
  'subagentModel',
  'router.model',
  'router.effort',
  'autonomy',
  'lowRiskSelfMerge',
  'budgets.tokens',
  'budgets.wallClockMinutes',
  'budgets.maxReplans',
  'budgets.maxStallsPerTask',
  'budgets.maxResetsPerTask',
  'watchdogTickSeconds',
  'deadlines.dispatchToStartMinutes',
  'deadlines.heartbeatMinutes',
  'deadlines.reportGraceMinutes',
  'rotation.softTokens',
  'rotation.hardTokens',
] as const
export type RunParamField = (typeof RUN_PARAM_FIELDS)[number]

export const RUN_PARAM_FIELD_NAMES: Readonly<Record<RunParamField, string>> = {
  maxActiveTopics: '最大并行主题',
  featureBindsTopic: '一个 Feature 绑定一个主题',
  blackoutWindows: '高峰时段',
  utcOffsetMinutes: '时区',
  'models.master': 'master 模型',
  'models.planner': '规划器模型',
  'models.topic': '主题会话模型',
  'models.reviewer': 'reviewer 模型',
  subagentModel: '子代理模型',
  'router.model': '路由兜底模型',
  'router.effort': '路由兜底档位',
  autonomy: '计划与补丁的批准',
  lowRiskSelfMerge: '低敏感合并由主题自行完成',
  'budgets.tokens': 'token 预算',
  'budgets.wallClockMinutes': '墙钟预算',
  'budgets.maxReplans': '重规划上限',
  'budgets.maxStallsPerTask': '单任务停滞上限',
  'budgets.maxResetsPerTask': '单任务重置上限',
  watchdogTickSeconds: '看门狗 tick',
  'deadlines.dispatchToStartMinutes': '投递到开工',
  'deadlines.heartbeatMinutes': '心跳间隔上限',
  'deadlines.reportGraceMinutes': '上报宽限',
  'rotation.softTokens': '上下文轮换',
  'rotation.hardTokens': '强制轮换',
}

function runParamFieldValue(params: RunParams, field: RunParamField): unknown {
  const [head, tail] = field.split('.') as [keyof RunParams, string | undefined]
  const value: unknown = params[head]
  if (tail === undefined) return value
  return (value as Readonly<Record<string, unknown>>)[tail]
}

export function changedRunParamFields(before: RunParams, after: RunParams): readonly RunParamField[] {
  return RUN_PARAM_FIELDS.filter(
    (field) => JSON.stringify(runParamFieldValue(before, field)) !== JSON.stringify(runParamFieldValue(after, field)),
  )
}

export interface RunParamChange {
  readonly at: string
  readonly scope: 'project' | 'plan'
  readonly planId: PlanId | null
  readonly rev: number | null
  readonly fields: readonly RunParamField[]
}

export function runParamChanges(events: readonly DomainEvent[]): readonly RunParamChange[] {
  let project: Partial<RunParams> = {}
  const plans = new Map<PlanId, Partial<RunParams>>()
  const changes: RunParamChange[] = []
  const full = (overrides: Partial<RunParams>): RunParams => projectRunParamsDefaults(overrides)
  for (const event of events) {
    if (event.type === 'plan.created') {
      plans.set(event.payload.plan.planId, event.payload.plan.runParams)
    } else if (event.type === 'plan.run_params_changed') {
      const before = plans.get(event.payload.planId) ?? {}
      plans.set(event.payload.planId, event.payload.runParams)
      const fields = changedRunParamFields(full(before), full(event.payload.runParams))
      if (fields.length > 0) {
        changes.push({ at: event.at, scope: 'plan', planId: event.payload.planId, rev: event.payload.rev, fields })
      }
    } else if (event.type === 'project.run_params_changed') {
      const before = project
      project = event.payload.runParams
      const fields = changedRunParamFields(full(before), full(project))
      if (fields.length > 0) changes.push({ at: event.at, scope: 'project', planId: null, rev: null, fields })
    }
  }
  return changes.reverse()
}
