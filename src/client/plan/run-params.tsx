/**
 * Run-params dialog (migrated from the lab `run-params.tsx`): project defaults
 * and per-plan overrides, validation issues under their rows, subagent-model
 * lock from project-memory rules, and blue dots for overridden keys.
 */
import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import {
  DEFAULT_RUN_PARAMS,
  type Autonomy,
  type Plan,
  type Policy,
  type RouterEffort,
  type RunParams,
} from '../../protocol/index.ts'
import type { RunParamField, RunParamIssue, SetRunParamsResult } from '../../domains/plan/run-params.ts'
import { Button } from '../ui/button.tsx'
import { Input } from '../ui/field.tsx'
import { IconButton } from '../ui/icon-button.tsx'
import { panelErrorText } from '../error-text.ts'
import { Maybe } from './plan-ui.tsx'
import {
  AUTONOMY_HINT,
  AUTONOMY_SEGMENT,
  MODEL_CHOICES,
  concurrencyControls,
  dialogPlanModel,
  hasAnyOverride,
  issueFor,
  overriddenFields,
  paramsFrom,
  patchBetween,
  resolveRunParamWriters,
  scopeTabModel,
  scopeTabsModel,
  selectClassName,
  selectOptions,
  subagentRowState,
  type Draft,
  type RunParamScope,
} from './run-params-model.ts'
import { ensureRunParamsStyles } from './run-params-styles.ts'

ensureRunParamsStyles()

/** Props of {@link RunParamsSettings}. */
export interface RunParamsSettingsProps {
  readonly plan: Plan
  readonly onSave: (patch: Partial<RunParams>) => Promise<SetRunParamsResult>
  readonly defaults?: RunParams
  readonly onSaveDefaults?: (patch: Partial<RunParams>) => Promise<SetRunParamsResult>
  /** Bumped by the header icon or project memory to open the dialog. */
  readonly openRequest: number
  readonly onOpenRequestHandled: () => void
}

/** Mount the run-params dialog on demand. */
export function RunParamsSettings({
  plan,
  onSave,
  defaults = DEFAULT_RUN_PARAMS,
  onSaveDefaults,
  openRequest,
  onOpenRequestHandled,
}: RunParamsSettingsProps): ReactElement | null {
  const [editing, setEditing] = useState(false)
  const close = useCallback(() => setEditing(false), [])
  const writers = resolveRunParamWriters(onSaveDefaults)
  useEffect(() => {
    if (openRequest <= 0) return
    setEditing(true)
    onOpenRequestHandled()
  }, [openRequest, onOpenRequestHandled])
  if (!editing) return null
  return (
    <RunParamsDialog
      plan={plan}
      defaults={defaults}
      onSave={onSave}
      onSaveDefaults={writers.writer}
      canSaveDefaults={writers.canSaveDefaults}
      onClose={close}
    />
  )
}

interface RunParamsDialogProps {
  readonly plan: Plan
  readonly defaults: RunParams
  readonly onSave: (patch: Partial<RunParams>) => Promise<SetRunParamsResult>
  readonly onSaveDefaults: (patch: Partial<RunParams>) => Promise<SetRunParamsResult>
  readonly canSaveDefaults: boolean
  readonly onClose: () => void
}

function RunParamsDialog({
  plan,
  defaults,
  onSave,
  onSaveDefaults,
  canSaveDefaults,
  onClose,
}: RunParamsDialogProps): ReactElement {
  const model = dialogPlanModel(plan, defaults)
  const [scope, setScope] = useState<RunParamScope>('plan')
  const [drafts, setDrafts] = useState(model.initialDrafts)
  const [issues, setIssues] = useState<readonly RunParamIssue[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    dialogRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const draft = drafts[scope]
  const base = scope === 'project' ? defaults : model.effective
  const next = paramsFrom(draft, base)
  const set = useCallback((patch: Partial<Draft>): void => {
    setDrafts((state) => ({ ...state, [scope]: { ...state[scope], ...patch } }))
  }, [scope])
  const overridden = overriddenFields(defaults, next, scope)
  const dot = (field: RunParamField): ReactElement | null => <Dot field={field} on={overridden.has(field)} />
  const tabs = scopeTabsModel(plan, canSaveDefaults)
  const routerOverridden = hasAnyOverride(overridden, ['router.model', 'router.effort'])
  const rotationOverridden = hasAnyOverride(overridden, ['rotation.softTokens', 'rotation.hardTokens'])
  const scopeModel = scopeTabModel(plan)

  const handleScope = (value: RunParamScope): void => {
    setScope(value)
    setIssues([])
  }

  const save = async (): Promise<void> => {
    setSaveError(null)
    const command = scope === 'project' ? onSaveDefaults : onSave
    try {
      const result = await command(patchBetween(base, next))
      if (result.ok) {
        onClose()
        return
      }
      setIssues(result.issues)
    } catch (reason) {
      setSaveError(panelErrorText(reason))
    }
  }

  const section: SectionProps = { draft, set, dot, issues }
  return (
    <div className="cwl-rp-scrim" data-testid="run-params-scrim">
      <div
        className="cwl-rp-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="运行参数"
        tabIndex={-1}
        ref={dialogRef}
        data-testid="run-params-dialog"
      >
        <div className="cwl-rp-head">
          <h2 className="cwl-rp-heading">运行参数</h2>
          <IconButton className="cwl-icon-btn cwl-rp-close" label="关闭" testId="run-params-close" onClick={onClose}>
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </IconButton>
        </div>
        <div className="cwl-rp-scope">
          <div className="cwl-rp-seg" role="tablist" aria-label="作用范围">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={scope === tab.id}
                className="cwl-rp-seg-btn"
                data-testid={`run-params-scope-${tab.id}`}
                disabled={tab.disabled}
                onClick={() => handleScope(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <span className="cwl-rp-scope-hint">覆盖项标蓝点；未改的沿用项目默认</span>
        </div>
        <div className="cwl-rp-body">
          <ConcurrencySection {...section} />
          <ModelsSection {...section} lock={model.lock} routerOverridden={routerOverridden} routerEfforts={scopeModel.routerEfforts} />
          <AutonomySection {...section} autonomySegments={scopeModel.autonomySegments} />
          <BudgetSection {...section} />
          <WatchdogSection {...section} rotationOverridden={rotationOverridden} />
        </div>
        <RunParamsFoot saveError={saveError} onClose={onClose} onSave={() => void save()} />
      </div>
    </div>
  )
}

interface SectionProps {
  readonly draft: Draft
  readonly set: (patch: Partial<Draft>) => void
  readonly dot: (field: RunParamField) => ReactElement | null
  readonly issues: readonly RunParamIssue[]
}

function Dot({ field, on }: { readonly field: string; readonly on: boolean }): ReactElement | null {
  if (!on) return null
  return <span className="cwl-rp-dot" data-testid={`run-params-dot-${field}`} aria-label="本计划覆盖" />
}

function DotIf({ dot, on }: { readonly dot: ReactElement | null; readonly on: boolean }): ReactElement | null {
  if (!on) return null
  return <>{dot}</>
}

function FieldError({ issues, fields }: {
  readonly issues: readonly RunParamIssue[]
  readonly fields: readonly string[]
}): ReactElement | null {
  const problem = issueFor(issues, fields)
  if (problem === null) return null
  return <p className="cwl-params-error" data-testid={problem.testId}>{problem.text}</p>
}

function Row({
  title,
  hint = null,
  dot = null,
  extra = null,
  children,
  testId,
}: {
  readonly title: string
  readonly hint?: string | null
  readonly dot?: ReactElement | null
  readonly extra?: ReactElement | null
  readonly children: ReactNode
  readonly testId: string
}): ReactElement {
  return (
    <div className="cwl-rp-row" data-testid={testId}>
      <div className="cwl-rp-text">
        <span className="cwl-rp-title">
          {title}
          <Maybe when={extra !== null}>{extra}</Maybe>
          <Maybe when={dot !== null}>{dot}</Maybe>
        </span>
        <Maybe when={hint !== null}>
          <span className="cwl-rp-hint">{hint}</span>
        </Maybe>
      </div>
      <div className="cwl-rp-control">{children}</div>
    </div>
  )
}

function Switch({ checked, label, testId, onChange }: {
  readonly checked: boolean
  readonly label: string
  readonly testId: string
  readonly onChange: (checked: boolean) => void
}): ReactElement {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="cwl-rp-switch"
      data-testid={testId}
      onClick={() => onChange(!checked)}
    >
      <span className="cwl-rp-knob" />
    </button>
  )
}

function Select<T extends string>({ value, options, label, testId, disabled = false, onChange, wide = true, tiny = false }: {
  readonly value: T
  readonly options: readonly { readonly value: T; readonly label: string }[]
  readonly label: string
  readonly testId: string
  readonly disabled?: boolean
  readonly wide?: boolean
  readonly tiny?: boolean
  readonly onChange: (value: T) => void
}): ReactElement {
  const all = selectOptions(options, value)
  return (
    <select
      className={selectClassName(wide, tiny)}
      aria-label={label}
      data-testid={testId}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value as T)}
    >
      {all.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  )
}

function NumberBox({ value, label, unit, testId, onValue }: {
  readonly value: string
  readonly label: string
  readonly unit: string
  readonly testId: string
  readonly onValue: (value: string) => void
}): ReactElement {
  return (
    <>
      <Input className="cwl-rp-number" label={label} testId={testId} value={value} onValue={onValue} />
      <span className="cwl-rp-unit">{unit}</span>
    </>
  )
}

function ConcurrencySection({ draft, set, dot, issues }: SectionProps): ReactElement {
  const controls = concurrencyControls(draft)
  return (
    <section className="cwl-rp-section" aria-label="并发与时段">
      <h3 className="cwl-rp-section-h">并发与时段</h3>
      <Row title="最大并行主题" hint="调度器的并发槽位；写集合相交的任务仍会串行" dot={dot('maxActiveTopics')} testId="run-params-row-edit-maxActiveTopics">
        <div className="cwl-rp-stepper">
          <IconButton className="cwl-icon-btn cwl-rp-step" label="减少" testId="run-params-maxActiveTopics-minus" disabled={controls.cannotDecrement} onClick={() => set({ maxActiveTopics: draft.maxActiveTopics - 1 })}>−</IconButton>
          <span className="cwl-rp-step-value" data-testid="run-params-maxActiveTopics">{draft.maxActiveTopics}</span>
          <IconButton className="cwl-icon-btn cwl-rp-step" label="增加" testId="run-params-maxActiveTopics-plus" disabled={controls.cannotIncrement} onClick={() => set({ maxActiveTopics: draft.maxActiveTopics + 1 })}>+</IconButton>
        </div>
      </Row>
      <FieldError issues={issues} fields={['maxActiveTopics']} />
      <Row title="一个 Feature 绑定一个主题" hint="Feature 内任务在同一会话里串行，复用上下文" dot={dot('featureBindsTopic')} testId="run-params-row-edit-featureBindsTopic">
        <Switch checked={draft.featureBindsTopic} label="一个 Feature 绑定一个主题" testId="run-params-featureBindsTopic" onChange={(value) => set({ featureBindsTopic: value })} />
      </Row>
      <Row title="高峰时段不开新会话" hint="已开工的会话不受影响" dot={dot('blackoutWindows')} testId="run-params-row-edit-blackoutWindows">
        <Input className="cwl-rp-time" label="高峰时段" testId="run-params-blackoutWindows" value={draft.peak} disabled={controls.peakDisabled} onValue={(value) => set({ peak: value })} />
        <Switch checked={draft.peakOn} label="高峰时段不开新会话" testId="run-params-peak" onChange={(value) => set({ peakOn: value })} />
      </Row>
      <FieldError issues={issues} fields={['blackoutWindows']} />
    </section>
  )
}

function RuleBadge({ show, label }: { readonly show: boolean; readonly label: string }): ReactElement | null {
  if (!show) return null
  return <span className="cwl-rp-rule" data-testid="run-params-lock">{label}</span>
}

function ModelsSection({ draft, set, dot, issues, lock, routerOverridden, routerEfforts }: SectionProps & {
  readonly lock: Policy | null
  readonly routerOverridden: boolean
  readonly routerEfforts: readonly { readonly value: RouterEffort; readonly label: string }[]
}): ReactElement {
  const subagent = subagentRowState(lock)
  const modelSelect = (role: 'planner' | 'topic' | 'reviewer'): ReactElement => (
    <Select value={draft[role]} options={MODEL_CHOICES} label={`${role} 模型`} testId={`run-params-models.${role}`} onChange={(value) => set({ [role]: value })} />
  )
  return (
    <section className="cwl-rp-section" aria-label="模型">
      <h3 className="cwl-rp-section-h">模型</h3>
      <Row title="规划器（master 的子代理）" hint="出计划和补丁；只读工具" dot={dot('models.planner')} testId="run-params-row-edit-planner">{modelSelect('planner')}</Row>
      <Row title="主题会话" hint="新建或轮换的会话生效" dot={dot('models.topic')} testId="run-params-row-edit-topic">{modelSelect('topic')}</Row>
      <Row
        title="子代理（reviewer 除外）"
        hint={subagent.hint}
        extra={<RuleBadge show={subagent.showLock} label={subagent.ruleLabel} />}
        dot={<DotIf dot={dot('subagentModel')} on={subagent.showDot} />}
        testId="run-params-row-edit-subagentModel"
      >
        <Select value={draft.subagentModel} options={MODEL_CHOICES} label="子代理模型" testId="run-params-subagentModel" disabled={subagent.disabled} onChange={(value) => set({ subagentModel: value })} />
      </Row>
      <Row title="reviewer" hint="独立评审，全新上下文" dot={dot('models.reviewer')} testId="run-params-row-edit-reviewer">{modelSelect('reviewer')}</Row>
      <Row title="路由兜底判断" hint="打分不确定时的一次短调用" dot={<DotIf dot={<Dot field="router" on />} on={routerOverridden} />} testId="run-params-row-edit-router">
        <Select value={draft.routerModel} options={MODEL_CHOICES} label="路由兜底模型" testId="run-params-router.model" wide={false} onChange={(value) => set({ routerModel: value })} />
        <Select
          value={draft.routerEffort}
          options={routerEfforts}
          label="路由兜底档位"
          testId="run-params-router.effort"
          wide={false}
          tiny
          onChange={(value) => set({ routerEffort: value })}
        />
      </Row>
      <FieldError issues={issues} fields={['models', 'subagentModel', 'router']} />
    </section>
  )
}

function AutonomySection({ draft, set, dot, autonomySegments }: SectionProps & {
  readonly autonomySegments: readonly Autonomy[]
}): ReactElement {
  return (
    <section className="cwl-rp-section" aria-label="自治与合并">
      <h3 className="cwl-rp-section-h">自治与合并</h3>
      <Row title="计划与补丁的批准" hint={AUTONOMY_HINT[draft.autonomy]} dot={dot('autonomy')} testId="run-params-row-edit-autonomy">
        <div className="cwl-rp-seg cwl-rp-seg-small" role="radiogroup" aria-label="计划与补丁的批准">
          {autonomySegments.map((level) => (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={draft.autonomy === level}
              className="cwl-rp-seg-btn"
              data-testid={`run-params-autonomy-${level}`}
              onClick={() => set({ autonomy: level })}
            >
              {AUTONOMY_SEGMENT[level]}
            </button>
          ))}
        </div>
      </Row>
      <Row title="低敏感合并由主题自行完成" hint="需在写集合内、门禁全绿、当前 head 评审通过" dot={dot('lowRiskSelfMerge')} testId="run-params-row-edit-lowRiskSelfMerge">
        <Switch checked={draft.lowRiskSelfMerge} label="低敏感合并由主题自行完成" testId="run-params-lowRiskSelfMerge" onChange={(value) => set({ lowRiskSelfMerge: value })} />
      </Row>
    </section>
  )
}

function BudgetSection({ draft, set, dot, issues }: SectionProps): ReactElement {
  return (
    <section className="cwl-rp-section" aria-label="预算">
      <h3 className="cwl-rp-section-h">预算</h3>
      <Row title="token 预算" dot={dot('budgets.tokens')} testId="run-params-row-edit-tokens">
        <NumberBox value={draft.tokens} label="token 预算（万）" unit="万" testId="run-params-budgets.tokens" onValue={(value) => set({ tokens: value })} />
      </Row>
      <FieldError issues={issues} fields={['budgets.tokens']} />
      <Row title="墙钟预算" dot={dot('budgets.wallClockMinutes')} testId="run-params-row-edit-wallClock">
        <NumberBox value={draft.wallHours} label="墙钟预算（小时）" unit="小时" testId="run-params-budgets.wallClockMinutes" onValue={(value) => set({ wallHours: value })} />
      </Row>
      <FieldError issues={issues} fields={['budgets.wallClockMinutes']} />
      <Row title="重规划上限" hint="超出后停止自动处置，交给你" dot={dot('budgets.maxReplans')} testId="run-params-row-edit-maxReplans">
        <NumberBox value={draft.maxReplans} label="重规划上限（次）" unit="次" testId="run-params-budgets.maxReplans" onValue={(value) => set({ maxReplans: value })} />
      </Row>
      <FieldError issues={issues} fields={['budgets.maxReplans']} />
    </section>
  )
}

function WatchdogSection({ draft, set, dot, issues, rotationOverridden }: SectionProps & {
  readonly rotationOverridden: boolean
}): ReactElement {
  return (
    <section className="cwl-rp-section" aria-label="看门狗与上下文">
      <h3 className="cwl-rp-section-h">看门狗与上下文</h3>
      <Row title="投递到开工" dot={dot('deadlines.dispatchToStartMinutes')} testId="run-params-row-edit-dispatch">
        <NumberBox value={draft.dispatch} label="投递到开工（分钟）" unit="分钟" testId="run-params-deadlines.dispatchToStartMinutes" onValue={(value) => set({ dispatch: value })} />
      </Row>
      <FieldError issues={issues} fields={['deadlines.dispatchToStartMinutes']} />
      <Row title="心跳间隔上限" hint="审批挂起期间暂停计时" dot={dot('deadlines.heartbeatMinutes')} testId="run-params-row-edit-heartbeat">
        <NumberBox value={draft.heartbeat} label="心跳间隔上限（分钟）" unit="分钟" testId="run-params-deadlines.heartbeatMinutes" onValue={(value) => set({ heartbeat: value })} />
      </Row>
      <FieldError issues={issues} fields={['deadlines.heartbeatMinutes']} />
      <Row title="上报宽限" hint="空闲后未上报，先自动询问一次" dot={dot('deadlines.reportGraceMinutes')} testId="run-params-row-edit-grace">
        <NumberBox value={draft.grace} label="上报宽限（分钟）" unit="分钟" testId="run-params-deadlines.reportGraceMinutes" onValue={(value) => set({ grace: value })} />
      </Row>
      <FieldError issues={issues} fields={['deadlines.reportGraceMinutes']} />
      <Row title="上下文轮换 / 强制轮换" dot={<DotIf dot={<Dot field="rotation" on />} on={rotationOverridden} />} testId="run-params-row-edit-rotation">
        <Input className="cwl-rp-number" label="上下文轮换（k）" testId="run-params-rotation.softTokens" value={draft.soft} onValue={(value) => set({ soft: value })} />
        <NumberBox value={draft.hard} label="强制轮换（k）" unit="k" testId="run-params-rotation.hardTokens" onValue={(value) => set({ hard: value })} />
      </Row>
      <FieldError issues={issues} fields={['rotation.softTokens', 'rotation.hardTokens', 'rotation']} />
      <Row title="看门狗 tick" hint="看门狗多久巡检一次" dot={dot('watchdogTickSeconds')} testId="run-params-row-edit-tick">
        <NumberBox value={draft.tick} label="看门狗 tick（秒）" unit="秒" testId="run-params-watchdogTickSeconds" onValue={(value) => set({ tick: value })} />
      </Row>
      <FieldError issues={issues} fields={['watchdogTickSeconds']} />
    </section>
  )
}

function RunParamsFoot({ saveError, onClose, onSave }: {
  readonly saveError: string | null
  readonly onClose: () => void
  readonly onSave: () => void
}): ReactElement {
  return (
    <div className="cwl-rp-foot">
      <p className="cwl-rp-foot-note">保存后写入事件日志 .dsh-cowork/events.jsonl；只有项目默认的变更会在项目记忆留一条变更记录，计划覆盖不产生变更记录。新派发的任务生效，在跑任务只补发变更。</p>
      <Maybe when={saveError !== null}>
        <p className="cwl-params-error" role="alert">{saveError}</p>
      </Maybe>
      <Button className="cwl-btn cwl-rp-cancel" variant="secondary" testId="run-params-cancel" onClick={onClose}>取消</Button>
      <Button className="cwl-btn cwl-rp-save" variant="primary" testId="run-params-save" onClick={onSave}>保存</Button>
    </div>
  )
}
