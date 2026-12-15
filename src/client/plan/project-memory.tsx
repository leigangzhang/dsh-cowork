/**
 * Project-memory page (migrated from the lab `project-memory.tsx`): category
 * navigation with counts, rule cards (enforced state, delivery, violations),
 * decisions from `/studio`, plan summaries, conventions, activity-derived
 * run-param changes and the add-rule dialog.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type {
  Convention,
  Plan,
  PlanSummary,
  ProjectMemoryView,
} from '../../protocol/index.ts'
import { Button } from '../ui/button.tsx'
import { Chip } from '../ui/chip.tsx'
import { EmptyState } from '../ui/empty-state.tsx'
import { panelErrorText } from '../error-text.ts'
import { Maybe } from './plan-ui.tsx'
import {
  MEMORY_CATEGORIES,
  addRuleFailureText,
  addRuleValidation,
  latestPoliciesRev,
  memoryCounts,
  memoryIsEmpty,
  orderedRules,
  planSummaryLine,
  ruleCardModel,
  runParamRuleModel,
  type MemoryCategoryId,
  type MemoryChange,
  type MemoryDecision,
  type RuleCardModel,
} from './memory-model.ts'
import { ensureProjectMemoryStyles } from './memory-styles.ts'

ensureProjectMemoryStyles()

export interface ProjectMemoryProps {
  readonly plans: readonly Plan[]
  readonly memory: ProjectMemoryView
  readonly emptyText: string
  readonly decisions: readonly MemoryDecision[]
  readonly changes: readonly MemoryChange[]
  readonly utcOffsetMinutes: number
  readonly onOpenDecision: (decision: MemoryDecision) => void
  readonly onAddRule: (text: string) => Promise<boolean>
  readonly onOpenRunParams: () => void
  readonly onOpenMasterSession?: (sourceSessionId: string) => void
  readonly feedback?: string | null
}

/** Render the project-memory page. */
export function ProjectMemory({
  plans,
  memory,
  emptyText,
  decisions,
  changes,
  utcOffsetMinutes,
  onOpenDecision,
  onAddRule,
  onOpenRunParams,
  onOpenMasterSession,
  feedback = null,
}: ProjectMemoryProps): ReactElement {
  const counts = memoryCounts(memory, decisions.length, changes.length)
  const latestRev = latestPoliciesRev(plans)
  const [active, setActive] = useState<MemoryCategoryId>('rules')
  const [addingRule, setAddingRule] = useState(false)
  const mainRef = useRef<HTMLDivElement>(null)

  if (memoryIsEmpty(memory, decisions.length, changes.length)) {
    return (
      <EmptyState className="cwl-empty" role="status" testId="panel-empty">
        {emptyText}
      </EmptyState>
    )
  }

  const jumpTo = (id: MemoryCategoryId): void => {
    setActive(id)
    const main = mainRef.current
    if (main === null) return
    const section = main.querySelector<HTMLElement>(`[data-memory-section="${id}"]`)
    if (section === null) return
    main.scrollTo({
      top: main.scrollTop + section.getBoundingClientRect().top - main.getBoundingClientRect().top,
      behavior: 'auto',
    })
  }

  const submitRule = async (text: string): Promise<boolean> => {
    const ok = await onAddRule(text)
    if (ok) setAddingRule(false)
    return ok
  }

  return (
    <section className="cwl-mem" data-testid="project-memory" aria-label="项目记忆">
      <nav className="cwl-mem-nav" data-testid="project-memory-nav" aria-label="项目记忆分类">
        <div className="cwl-mem-nav-list">
          {MEMORY_CATEGORIES.map((category) => (
            <Button
              key={category.id}
              variant="ghost"
              className="cwl-btn cwl-mem-nav-item"
              testId={`project-memory-nav-${category.id}`}
              ariaPressed={active === category.id}
              onClick={() => jumpTo(category.id)}
            >
              <span>{category.label}</span>
              <span className="cwl-mem-nav-count" data-testid={`project-memory-count-${category.id}`}>
                {counts[category.id]}
              </span>
            </Button>
          ))}
        </div>
        <p className="cwl-mem-note">这里存长期有效的信息。主会话、新建和轮换的会话都从这里读取，不靠聊天记录传话。</p>
      </nav>

      <div className="cwl-mem-main" ref={mainRef} data-testid="project-memory-main">
        <Maybe when={feedback !== null}>
          <p className="cwl-mem-feedback" role="status" data-testid="memory-feedback">{feedback}</p>
        </Maybe>
        <RulesSection
          memory={memory}
          plans={plans}
          latestPoliciesRev={latestRev}
          utcOffsetMinutes={utcOffsetMinutes}
          onOpenRunParams={onOpenRunParams}
          onOpenMasterSession={onOpenMasterSession}
          onStartAdd={() => setAddingRule(true)}
        />
        <DecisionsSection decisions={decisions} onOpenDecision={onOpenDecision} />
        <PlanSummarySection summaries={memory.planSummaries} utcOffsetMinutes={utcOffsetMinutes} />
        <ConventionsSection conventions={memory.conventions} />
        <ChangesSection changes={changes} />
      </div>

      <Maybe when={addingRule}>
        <AddRuleDialog onCancel={() => setAddingRule(false)} onSubmit={submitRule} />
      </Maybe>
    </section>
  )
}

interface RulesSectionProps {
  readonly memory: ProjectMemoryView
  readonly plans: readonly Plan[]
  readonly latestPoliciesRev: number
  readonly utcOffsetMinutes: number
  readonly onOpenRunParams: () => void
  readonly onOpenMasterSession?: (sourceSessionId: string) => void
  readonly onStartAdd: () => void
}

function RulesSection(props: RulesSectionProps): ReactElement {
  const planById = new Map(props.plans.map((plan) => [plan.planId, plan]))
  const ordered = orderedRules(props.memory.rules)
  const hasRules = ordered.length + props.memory.runParamRules.length > 0
  return (
    <section
      className="cwl-mem-section"
      data-memory-section="rules"
      data-testid="project-memory-section-rules"
      aria-labelledby="cwl-mem-rules"
    >
      <header className="cwl-mem-section-head">
        <h2 className="cwl-mem-h" id="cwl-mem-rules">规则</h2>
        <Chip className="cwl-chip" testId="project-memory-policies-rev">policies r{props.latestPoliciesRev}</Chip>
        <Button className="cwl-btn cwl-mem-add" testId="project-memory-add" onClick={props.onStartAdd}>
          新增规则
        </Button>
      </header>
      <Maybe when={!hasRules}>
        <p className="cwl-mem-empty">还没有规则。</p>
      </Maybe>
      <Maybe when={hasRules}>
        <ul className="cwl-mem-cards" data-testid="project-memory-rules">
          {ordered.map(({ rule, ordinal }) => (
            <RuleCard
              key={rule.policy.policyId}
              card={ruleCardModel(rule, ordinal, planById.get(rule.planId), props.utcOffsetMinutes)}
              onOpenMasterSession={props.onOpenMasterSession}
            />
          ))}
          {props.memory.runParamRules.map((rule, index) => (
            <RunParamRuleCard
              key={`${rule.field}-${rule.planId ?? 'project'}-${index}`}
              model={runParamRuleModel(rule, index)}
              onOpenRunParams={props.onOpenRunParams}
            />
          ))}
        </ul>
      </Maybe>
    </section>
  )
}

function RuleCard({ card, onOpenMasterSession }: {
  readonly card: RuleCardModel
  readonly onOpenMasterSession?: (sourceSessionId: string) => void
}): ReactElement {
  return (
    <li className="cwl-card cwl-mem-card" data-enforced={card.enforcedAttr} data-testid={card.cardTestId}>
      <div className="cwl-mem-card-head">
        <p className="cwl-mem-card-title">{card.title}</p>
        <Chip className="cwl-chip" tone={card.stateTone} testId={card.stateTestId}>
          {card.stateLabel}
        </Chip>
      </div>
      <div className="cwl-mem-card-meta" data-testid={card.metaTestId} title={card.metaTitle}>
        <span>{card.sourceText}</span>
        <Maybe when={card.hasDelivery}>
          <span>{card.deliveryText}</span>
        </Maybe>
        <Maybe when={card.hasViolations}>
          <span>{card.violationsText}</span>
        </Maybe>
        <Maybe when={card.showQuoteLink && onOpenMasterSession !== undefined}>
          <Button
            variant="ghost"
            className="cwl-btn cwl-memory-link"
            testId={card.quoteTestId}
            onClick={() => {
              if (card.sourceSessionId !== null) onOpenMasterSession?.(card.sourceSessionId)
            }}
          >
            在主会话中查看
          </Button>
        </Maybe>
      </div>
    </li>
  )
}

function RunParamRuleCard({ model, onOpenRunParams }: {
  readonly model: ReturnType<typeof runParamRuleModel>
  readonly onOpenRunParams: () => void
}): ReactElement {
  return (
    <li className="cwl-card cwl-mem-card" data-testid={model.testId}>
      <div className="cwl-mem-card-head">
        <p className="cwl-mem-card-title" title={model.fullTitle}>{model.title}</p>
        <Chip className="cwl-chip" tone="ok">已强制</Chip>
      </div>
      <div className="cwl-mem-card-meta">
        <span>{model.sourceText}</span>
        <span>调度器硬约束</span>
        <Button
          variant="ghost"
          className="cwl-btn cwl-memory-link"
          testId={model.openTestId}
          onClick={onOpenRunParams}
        >
          打开运行参数
        </Button>
      </div>
    </li>
  )
}

function DecisionsSection({ decisions, onOpenDecision }: {
  readonly decisions: readonly MemoryDecision[]
  readonly onOpenDecision: (decision: MemoryDecision) => void
}): ReactElement {
  const hasDecisions = decisions.length > 0
  return (
    <section
      className="cwl-mem-section"
      data-memory-section="decisions"
      data-testid="project-memory-section-decisions"
      aria-labelledby="cwl-mem-decisions"
    >
      <header className="cwl-mem-section-head">
        <h2 className="cwl-mem-h" id="cwl-mem-decisions">
          决策
          <span className="cwl-mem-section-note"> · 影响多个主题的取舍，经评审合并</span>
        </h2>
      </header>
      <Maybe when={!hasDecisions}>
        <p className="cwl-mem-empty">还没有决策。</p>
      </Maybe>
      <Maybe when={hasDecisions}>
        <ul className="cwl-mem-cards" data-testid="project-memory-decisions">
          {decisions.map((decision) => (
            <li
              className="cwl-card cwl-mem-card cwl-memory-item"
              data-testid={decision.testId}
              key={decision.decisionId}
            >
              <p className="cwl-mem-card-title">{decision.title}</p>
              <div className="cwl-mem-card-meta">
                <span>{decision.metaLine}</span>
                <Button
                  variant="ghost"
                  className="cwl-btn cwl-memory-link"
                  testId={decision.openTestId}
                  onClick={() => onOpenDecision(decision)}
                >
                  决策记录（工作项）
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </Maybe>
    </section>
  )
}

function PlanSummarySection({ summaries, utcOffsetMinutes }: {
  readonly summaries: readonly PlanSummary[]
  readonly utcOffsetMinutes: number
}): ReactElement {
  const hasSummaries = summaries.length > 0
  return (
    <section
      className="cwl-mem-section"
      data-memory-section="plan-summary"
      data-testid="project-memory-section-plan-summary"
    >
      <header className="cwl-mem-section-head">
        <h2 className="cwl-mem-h">计划摘要</h2>
      </header>
      <Maybe when={!hasSummaries}>
        <p className="cwl-mem-placeholder">
          计划结束时由插件写入：目标、实际耗时与 token、重规划次数、遗留问题。完整报告进 Artifact Studio。
        </p>
      </Maybe>
      <Maybe when={hasSummaries}>
        <ul className="cwl-mem-cards" data-testid="project-memory-plan-summaries">
          {summaries.map((summary) => (
            <PlanSummaryCard key={summary.planId} summary={summary} utcOffsetMinutes={utcOffsetMinutes} />
          ))}
        </ul>
      </Maybe>
    </section>
  )
}

function PlanSummaryCard({ summary, utcOffsetMinutes }: {
  readonly summary: PlanSummary
  readonly utcOffsetMinutes: number
}): ReactElement {
  const line = planSummaryLine(summary, utcOffsetMinutes)
  const leftover = summary.openInboxItemIds.length > 0
    ? `遗留 ${summary.openInboxItemIds.length} 项收件箱`
    : null
  return (
    <li className="cwl-card cwl-mem-card" data-testid={`project-memory-plan-summary-${summary.planId}`}>
      <p className="cwl-mem-card-title">{summary.goal}</p>
      <div className="cwl-mem-card-meta">
        <span>{line}</span>
        <Maybe when={leftover !== null}>
          <span>{leftover}</span>
        </Maybe>
      </div>
    </li>
  )
}

function ConventionsSection({ conventions }: {
  readonly conventions: readonly Convention[]
}): ReactElement {
  const hasConventions = conventions.length > 0
  return (
    <section
      className="cwl-mem-section"
      data-memory-section="conventions"
      data-testid="project-memory-section-conventions"
      aria-labelledby="cwl-mem-conventions"
    >
      <header className="cwl-mem-section-head">
        <h2 className="cwl-mem-h" id="cwl-mem-conventions">约定与所有权</h2>
      </header>
      <Maybe when={!hasConventions}>
        <p className="cwl-mem-empty" data-testid="project-memory-conventions">还没有约定。</p>
      </Maybe>
      <Maybe when={hasConventions}>
        <ul className="cwl-mem-cards" data-testid="project-memory-conventions">
          {conventions.map((convention) => (
            <li className="cwl-card cwl-mem-card" data-testid={`project-memory-convention-${convention.conventionId}`} key={convention.conventionId}>
              <p className="cwl-mem-card-title">{convention.text}</p>
              <Maybe when={convention.paths.length > 0}>
                <div className="cwl-mem-card-meta">
                  <span>{convention.paths.join('、')}</span>
                </div>
              </Maybe>
            </li>
          ))}
        </ul>
      </Maybe>
    </section>
  )
}

function ChangesSection({ changes }: { readonly changes: readonly MemoryChange[] }): ReactElement {
  const hasChanges = changes.length > 0
  return (
    <section
      className="cwl-mem-section"
      data-memory-section="changes"
      data-testid="project-memory-section-changes"
      aria-labelledby="cwl-mem-changes"
    >
      <header className="cwl-mem-section-head">
        <h2 className="cwl-mem-h" id="cwl-mem-changes">
          变更记录
          <span className="cwl-mem-section-note"> · 仅项目默认的运行参数变更</span>
        </h2>
      </header>
      <Maybe when={!hasChanges}>
        <p className="cwl-mem-empty">还没有变更。</p>
      </Maybe>
      <Maybe when={hasChanges}>
        <ul className="cwl-mem-cards" data-testid="project-memory-run-params">
          {changes.map((change) => (
            <li className="cwl-card cwl-mem-card" data-testid={change.testId} key={change.key}>
              <p className="cwl-mem-card-title">{change.title}</p>
              <div className="cwl-mem-card-meta">
                <Chip className="cwl-chip" tone={change.chipTone}>{change.scope}</Chip>
                <span>{change.label}</span>
                <span>{change.atText}</span>
              </div>
            </li>
          ))}
        </ul>
      </Maybe>
    </section>
  )
}

function RuleDialogError({ error }: { readonly error: string | null }): ReactElement | null {
  if (error === null) return null
  return <p className="cwl-mem-dialog-error" role="alert">{error}</p>
}

function AddRuleDialog({ onCancel, onSubmit }: {
  readonly onCancel: () => void
  readonly onSubmit: (text: string) => Promise<boolean>
}): ReactElement {
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [onCancel])

  const submit = (): void => {
    const problem = addRuleValidation(text)
    if (problem !== null) {
      setError(problem)
      return
    }
    setSaving(true)
    void onSubmit(text).then(
      (ok) => {
        setSaving(false)
        if (!ok) setError(addRuleFailureText())
      },
      (reason: unknown) => {
        setSaving(false)
        setError(panelErrorText(reason))
      },
    )
  }

  const saveLabel = saving ? '保存中…' : '保存'
  return (
    <div className="cwl-mem-dialog-layer">
      <div className="cwl-mem-dialog" role="dialog" aria-modal="true" aria-label="新增规则" data-testid="project-memory-add-dialog">
        <h2 className="cwl-mem-dialog-title">新增规则</h2>
        <label className="cwl-mem-dialog-field">
          <span>规则</span>
          <textarea
            ref={inputRef}
            rows={4}
            className="cwl-mem-dialog-input"
            data-testid="project-memory-add-input"
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setError(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
            }}
          />
        </label>
        <RuleDialogError error={error} />
        <div className="cwl-mem-dialog-actions">
          <Button className="cwl-btn" testId="project-memory-add-cancel" onClick={onCancel}>取消</Button>
          <Button className="cwl-btn cwl-btn-primary" testId="project-memory-add-submit" disabled={saving} onClick={submit}>
            {saveLabel}
          </Button>
        </div>
      </div>
    </div>
  )
}
