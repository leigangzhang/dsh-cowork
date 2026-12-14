/**
 * Pure run-params form model: draft conversion, patch diffing, issue copy and
 * lock/override helpers. The dialog component only renders and dispatches.
 */
import {
  AUTONOMY_LEVELS,
  MODEL_PROFILE_DEFAULT,
  ROUTER_EFFORTS,
  type Autonomy,
  type Plan,
  type Policy,
  type RouterEffort,
  type RunParams,
  type RuntimeView,
  type TimeWindow,
} from '../../protocol/index.ts'
import {
  RUN_PARAM_FIELD_NAMES,
  RUN_PARAM_KEYS,
  changedRunParamFields,
  effectiveRunParams,
  projectRunParamsDefaults,
  type RunParamIssue,
  type SetRunParamsResult,
} from '../../domains/plan/run-params.ts'

/** Form scope: project defaults or this plan's overrides. */
export type RunParamScope = 'project' | 'plan'

/** The editable draft shape. */
export interface Draft {
  readonly maxActiveTopics: number
  readonly featureBindsTopic: boolean
  readonly peakOn: boolean
  readonly peak: string
  readonly planner: string
  readonly topic: string
  readonly reviewer: string
  readonly subagentModel: string
  readonly routerModel: string
  readonly routerEffort: RouterEffort
  readonly autonomy: Autonomy
  readonly lowRiskSelfMerge: boolean
  readonly tokens: string
  readonly wallHours: string
  readonly maxReplans: string
  readonly dispatch: string
  readonly heartbeat: string
  readonly grace: string
  readonly tick: string
  readonly soft: string
  readonly hard: string
}

/** Field labels for error lines; `rotation` is the compound parent key. */
const FIELD_LABEL: Readonly<Record<string, string>> = { ...RUN_PARAM_FIELD_NAMES, rotation: '轮换线' }

/** Model select options; the current value is appended when absent. */
export const MODEL_CHOICES: readonly { readonly value: string; readonly label: string }[] = [
  { value: MODEL_PROFILE_DEFAULT, label: '跟随 profile 默认' },
  { value: 'deepseek-pro', label: 'deepseek-pro' },
  { value: 'deepseek-flash', label: 'deepseek-flash' },
]

/** Autonomy segmented control labels. */
export const AUTONOMY_SEGMENT: Readonly<Record<Autonomy, string>> = { manual: '手动', 'auto-low': 'auto-low', auto: '全自动' }

/** Autonomy row hints. */
export const AUTONOMY_HINT: Readonly<Record<Autonomy, string>> = {
  manual: '手动：计划与补丁都进收件箱等你批准',
  'auto-low': 'auto-low：低风险自动批准，改关键路径或高敏感路径仍进收件箱',
  auto: '全自动：计划与补丁直接生效；没有 token 预算时仍进收件箱',
}

/** Default blackout window text. */
export const PEAK_DEFAULT = '09:00–12:00'

/** Human copy for one validation issue. */
export function issueText(issue: RunParamIssue): string {
  const label = FIELD_LABEL[issue.field.replace(/\[\d+\]$/, '')] ?? issue.field
  return issue.code === 'out_of_range' ? `${label}超出允许范围` : `${label}不是有效值`
}

/** Test id fragment for an issue field. */
function issueTestId(field: string): string {
  return `run-params-error-${field.replace(/\[\d+\]/, '').replaceAll('.', '-')}`
}

/** Whether one validated field path belongs under a row's field names. */
function issueMatches(candidate: string, field: string): boolean {
  return candidate === field || candidate.startsWith(`${field}.`) || candidate.startsWith(`${field}[`)
}

/** Find the issue matching one of the fields, rendered under its row. */
export function issueFor(
  issues: readonly RunParamIssue[],
  fields: readonly string[],
): { readonly testId: string; readonly text: string } | null {
  const issue = issues.find((candidate) => fields.some((field) => issueMatches(candidate.field, field)))
  if (issue === undefined) return null
  return { testId: issueTestId(issue.field), text: issueText(issue) }
}

/** Round to at most two decimals for inputs. */
export function trimNumber(value: number): string {
  return String(Math.round(value * 100) / 100)
}

/** Build a draft from one effective run-params value. */
export function draftFrom(params: RunParams): Draft {
  const first = params.blackoutWindows[0]
  return {
    maxActiveTopics: params.maxActiveTopics,
    featureBindsTopic: params.featureBindsTopic,
    peakOn: first !== undefined,
    peak: first === undefined ? PEAK_DEFAULT : `${first.from}–${first.to}`,
    planner: params.models.planner,
    topic: params.models.topic,
    reviewer: params.models.reviewer,
    subagentModel: params.subagentModel,
    routerModel: params.router.model,
    routerEffort: params.router.effort,
    autonomy: params.autonomy,
    lowRiskSelfMerge: params.lowRiskSelfMerge,
    tokens: params.budgets.tokens === null ? '' : trimNumber(params.budgets.tokens / 10_000),
    wallHours: params.budgets.wallClockMinutes === null ? '' : trimNumber(params.budgets.wallClockMinutes / 60),
    maxReplans: String(params.budgets.maxReplans),
    dispatch: String(params.deadlines.dispatchToStartMinutes),
    heartbeat: String(params.deadlines.heartbeatMinutes),
    grace: String(params.deadlines.reportGraceMinutes),
    tick: String(params.watchdogTickSeconds),
    soft: trimNumber(params.rotation.softTokens / 1000),
    hard: trimNumber(params.rotation.hardTokens / 1000),
  }
}

/** Empty string means null; otherwise scale (a bad number stays NaN for validation). */
function scaled(text: string, factor: number): number | null {
  if (text.trim() === '') return null
  return Math.round(Number(text) * factor)
}

/** Parse the peak window text into the protocol's window shape. */
function parsePeak(text: string): TimeWindow {
  const [from = '', to = ''] = text.split(/[–—~-]/).map((part) => part.trim())
  return { from, to }
}

/** Rebuild full run params from a draft on top of a base. */
export function paramsFrom(draft: Draft, base: RunParams): RunParams {
  return {
    ...base,
    maxActiveTopics: draft.maxActiveTopics,
    featureBindsTopic: draft.featureBindsTopic,
    blackoutWindows: draft.peakOn ? [parsePeak(draft.peak), ...base.blackoutWindows.slice(1)] : [],
    models: { ...base.models, planner: draft.planner, topic: draft.topic, reviewer: draft.reviewer },
    subagentModel: draft.subagentModel,
    router: { model: draft.routerModel, effort: draft.routerEffort },
    autonomy: draft.autonomy,
    lowRiskSelfMerge: draft.lowRiskSelfMerge,
    budgets: {
      ...base.budgets,
      tokens: scaled(draft.tokens, 10_000),
      wallClockMinutes: scaled(draft.wallHours, 60),
      maxReplans: Number(draft.maxReplans),
    },
    watchdogTickSeconds: Number(draft.tick),
    deadlines: {
      dispatchToStartMinutes: Number(draft.dispatch),
      heartbeatMinutes: Number(draft.heartbeat),
      reportGraceMinutes: Number(draft.grace),
    },
    rotation: {
      softTokens: scaled(draft.soft, 1000) ?? Number.NaN,
      hardTokens: scaled(draft.hard, 1000) ?? Number.NaN,
    },
  }
}

/** Only the top-level keys that changed. */
export function patchBetween(before: RunParams, after: RunParams): Partial<RunParams> {
  const patch: Partial<RunParams> = {}
  for (const key of RUN_PARAM_KEYS) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) Object.assign(patch, { [key]: after[key] })
  }
  return patch
}

/** Effective params and lock state used by the dialog. */
export function dialogPlanModel(plan: Plan, defaults: RunParams): {
  readonly effective: RunParams
  readonly lock: Policy | null
  readonly initialDrafts: Readonly<Record<RunParamScope, Draft>>
} {
  const effective = effectiveRunParams(defaults, plan).params
  const lock = plan.policies.find((policy) => policy.enforcedBy === 'subagentModel') ?? null
  return {
    effective,
    lock,
    initialDrafts: { project: draftFrom(defaults), plan: draftFrom(effective) },
  }
}

/** Fields that differ from the project defaults, for the blue override dots. */
export function overriddenFields(defaults: RunParams, next: RunParams, scope: RunParamScope): ReadonlySet<string> {
  return new Set<string>(scope === 'plan' ? changedRunParamFields(defaults, next) : [])
}

/** Labels of the two scope tabs. */
export function scopeTabModel(plan: Plan): {
  readonly project: string
  readonly plan: string
  readonly autonomySegments: readonly Autonomy[]
  readonly routerEfforts: readonly { readonly value: RouterEffort; readonly label: string }[]
} {
  return {
    project: '项目默认',
    plan: `计划 v${plan.rev} 覆盖`,
    autonomySegments: AUTONOMY_LEVELS,
    routerEfforts: ROUTER_EFFORTS.map((effort) => ({ value: effort, label: effort })),
  }
}

/** Button labels of the pending actions, kept together for tests. */
export function saveButtonModel(): { readonly cancel: string; readonly save: string } {
  return { cancel: '取消', save: '保存' }
}

/** Header status fields of the plan page (Cowork · project · run state). */
export function panelStatusModel(
  snapshot: { readonly projectId: string; readonly projectRunParams: Partial<RunParams> },
  runtime: RuntimeView | null,
  plan: Plan | null,
): { readonly projectId: string; readonly concurrencyText: string } {
  const defaults = projectRunParamsDefaults(snapshot.projectRunParams)
  const maxActive = plan === null
    ? defaults.maxActiveTopics
    : effectiveRunParams(defaults, plan).params.maxActiveTopics
  const inFlight = runtime?.health.normal ?? 0
  const runState = plan?.status === 'paused' ? '已暂停' : '运行中'
  return { projectId: snapshot.projectId, concurrencyText: `${runState} · ${inFlight}/${maxActive} 并发` }
}

/** Select options with the current value appended when it is not listed. */
export function selectOptions<T extends string>(
  options: readonly { readonly value: T; readonly label: string }[],
  value: T,
): readonly { readonly value: T; readonly label: string }[] {
  return options.some((option) => option.value === value) ? options : [...options, { value, label: value }]
}

/** Class of one select control; the router effort uses the tiny variant. */
export function selectClassName(wide: boolean, tiny: boolean): string {
  if (wide) return 'cwl-rp-select'
  return `cwl-rp-select cwl-rp-select-${tiny ? 'tiny' : 'narrow'}`
}

/** Stepper and peak-input states for the concurrency section. */
export function concurrencyControls(draft: Draft): {
  readonly cannotDecrement: boolean
  readonly cannotIncrement: boolean
  readonly peakDisabled: boolean
} {
  return {
    cannotDecrement: draft.maxActiveTopics <= 1,
    cannotIncrement: draft.maxActiveTopics >= 10,
    peakDisabled: !draft.peakOn,
  }
}

/** Subagent-model row state when a rule locks the key. */
export function subagentRowState(lock: Policy | null): {
  readonly hint: string
  readonly showLock: boolean
  readonly ruleLabel: string
  readonly disabled: boolean
  readonly showDot: boolean
} {
  return {
    hint: lock === null ? '未被规则锁定，可直接改' : '由项目记忆的规则锁定，修改请改规则',
    showLock: lock !== null,
    ruleLabel: lock === null ? '' : `规则 ${lock.policyId}`,
    disabled: lock !== null,
    showDot: lock === null,
  }
}

/** Scope tab models; project defaults are disabled when no writer is supplied. */
export function scopeTabsModel(
  plan: Plan,
  canSaveDefaults: boolean,
): readonly { readonly id: RunParamScope; readonly label: string; readonly disabled: boolean }[] {
  return [
    { id: 'project', label: '项目默认', disabled: !canSaveDefaults },
    { id: 'plan', label: `计划 v${plan.rev} 覆盖`, disabled: false },
  ]
}

/** No-op writer used when a caller mounts the dialog without project-default editing. */
export async function noRunParamWrite(): Promise<{ readonly ok: boolean; readonly rev: number | null; readonly issues: readonly RunParamIssue[] }> {
  return { ok: true, rev: null, issues: [] }
}

/** Whether any of the fields is in the override set. */
export function hasAnyOverride(overridden: ReadonlySet<string>, fields: readonly string[]): boolean {
  return fields.some((field) => overridden.has(field))
}

/** Resolve the project-defaults writer and whether the project scope can save. */
export function resolveRunParamWriters(
  writer: ((patch: Partial<RunParams>) => Promise<SetRunParamsResult>) | undefined,
): {
  readonly writer: (patch: Partial<RunParams>) => Promise<SetRunParamsResult>
  readonly canSaveDefaults: boolean
} {
  if (writer === undefined) return { writer: noRunParamWrite, canSaveDefaults: false }
  return { writer, canSaveDefaults: true }
}
