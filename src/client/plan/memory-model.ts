/**
 * Pure view models for the project-memory tab: rule cards, decisions from the
 * studio route, plan summaries, conventions and the activity-derived change log.
 */
import type {
  ActivityEntry,
  IsoTime,
  Plan,
  PlanSummary,
  PolicyCheck,
  ProjectMemoryView,
  RuleView,
  RunParamRule,
  StudioEntry,
} from '../../protocol/index.ts'
import { RUN_PARAM_FIELD_NAMES } from '../../domains/plan/run-params.ts'
import { errorMessage } from '../api.ts'
import type { UiWorkspaceService } from '../contracts.ts'
import { formatClock } from './plan-view-data.ts'

/** Left navigation categories in the design order. */
export const MEMORY_CATEGORIES = [
  { id: 'rules', label: '规则' },
  { id: 'decisions', label: '决策' },
  { id: 'conventions', label: '约定与所有权' },
  { id: 'plan-summary', label: '计划摘要' },
  { id: 'changes', label: '变更记录' },
] as const

/** One memory category id. */
export type MemoryCategoryId = (typeof MEMORY_CATEGORIES)[number]['id']

/** Counts shown beside the categories. */
export function memoryCounts(
  memory: ProjectMemoryView,
  decisionCount: number,
  changeCount: number,
): Readonly<Record<MemoryCategoryId, number>> {
  return {
    rules: memory.rules.length + memory.runParamRules.length,
    decisions: decisionCount,
    conventions: memory.conventions.length,
    'plan-summary': memory.planSummaries.length,
    changes: changeCount,
  }
}

/** Empty only when every rendered section has nothing to show. */
export function memoryIsEmpty(memory: ProjectMemoryView, decisionCount: number, changeCount: number): boolean {
  return memory.rules.length === 0
    && memory.runParamRules.length === 0
    && memory.conventions.length === 0
    && memory.planSummaries.length === 0
    && decisionCount === 0
    && changeCount === 0
}

/** Feedback copy for opening a rule's source session through the host service. */
export function openSourceSession(workspace: UiWorkspaceService | undefined, sessionId: string): string {
  if (workspace === undefined || typeof workspace.openSession !== 'function') {
    return '当前宿主没有提供会话导航服务，无法打开引用来源会话。'
  }
  try {
    workspace.openSession(sessionId)
    return '已切换到引用来源会话。'
  } catch (reason) {
    const text = errorMessage(reason).trim()
    return text === '' ? '打开引用来源会话失败' : `打开引用来源会话失败（${text}）`
  }
}

/** Highest policiesRev across plans. */
export function latestPoliciesRev(plans: readonly Plan[]): number {
  return plans.reduce((max, plan) => Math.max(max, plan.policiesRev), 0)
}

/** Format the fields of one policy's enforcedBy key. */
export function enforcedByLabel(key: string): string {
  const label = (RUN_PARAM_FIELD_NAMES as Readonly<Record<string, string>>)[key]
  return label === undefined ? key : `${label}配置`
}

/** One-line explanation of a mechanical check. */
export function checkLabel(check: PolicyCheck | undefined): string | null {
  if (check === undefined) return null
  if (check.kind === 'require_before') return '合并许可检查项之一'
  if (check.kind === 'forbid_path') return `禁止改 ${check.paths.length} 个路径`
  return '禁止匹配的命令'
}

/** UTC timestamp used in rule hover text. */
export function formatUtc(at: IsoTime): string {
  return `${at.slice(0, 16).replace('T', ' ')} UTC`
}

/** Blackout rule title without the timezone suffix (it stays in the title attribute). */
export function splitBlackoutRule(text: string): string {
  const at = text.lastIndexOf('（UTC')
  return at < 0 ? text : text.slice(0, at)
}

/** Rule provenance line. */
export function ruleSourceText(
  rule: RuleView,
  ordinal: number,
  plan: Plan | undefined,
  utcOffsetMinutes: number,
): string {
  if (rule.source.kind === 'user') {
    return `r${ordinal} · 来自你 · 主会话 ${formatClock(rule.policy.createdAt, utcOffsetMinutes)}`
  }
  if (rule.source.kind === 'panel') return `r${ordinal} · 来自你在项目记忆`
  return `r${ordinal} · 来自计划 v${rule.rev > 0 ? rule.rev : plan?.rev ?? 1}`
}

/** Hover text with creation time, enforcement, delivery, check and quote. */
export function ruleMetaTitle(
  rule: RuleView,
  enforced: boolean,
  check: string | null,
  showDelivery: boolean,
): string {
  return [
    `创建于 ${formatUtc(rule.policy.createdAt)}`,
    enforced ? `强制方式：${enforcedByLabel(rule.policy.enforcedBy ?? '')}` : null,
    showDelivery ? `送达 ${rule.delivered}/${rule.inFlight} 个在跑会话` : null,
    check,
    rule.source.kind === 'user' && rule.source.quote !== null ? `原话：「${rule.source.quote}」` : null,
  ].filter((line) => line !== null).join('\n')
}

/** Rules newest first while their ordinals stay in insertion order. */
export function orderedRules(rules: readonly RuleView[]): readonly { readonly rule: RuleView; readonly ordinal: number }[] {
  return rules.map((rule, index) => ({ rule, ordinal: index + 1 })).reverse()
}

/** View fields of one rule card. */
export interface RuleCardModel {
  readonly policyId: string
  readonly title: string
  readonly enforced: boolean
  readonly enforcedAttr: 'true' | undefined
  readonly stateLabel: string
  readonly stateTone: 'ok' | 'neutral'
  readonly sourceText: string
  readonly metaTitle: string
  readonly deliveryText: string | null
  readonly hasDelivery: boolean
  readonly violationsText: string | null
  readonly hasViolations: boolean
  readonly sourceSessionId: string | null
  readonly showQuoteLink: boolean
  readonly quoteTestId: string
  readonly metaTestId: string
  readonly stateTestId: string
  readonly cardTestId: string
}

/** Project one rule card from its view, ordinal and plan. */
export function ruleCardModel(
  rule: RuleView,
  ordinal: number,
  plan: Plan | undefined,
  utcOffsetMinutes: number,
): RuleCardModel {
  const enforced = rule.policy.enforcedBy !== null && rule.policy.enforcedBy.trim() !== ''
  const check = checkLabel(rule.policy.check)
  const showDelivery = rule.rev > 1 && rule.inFlight > 0
  const deliveryText = showDelivery && rule.delivered < rule.inFlight ? `送达 ${rule.delivered}/${rule.inFlight}` : null
  const violationsText = enforced || rule.violations > 0 ? `违反 ${rule.violations} 次` : null
  const sourceSessionId = rule.source.kind === 'user' ? rule.source.sessionId : null
  return {
    policyId: rule.policy.policyId,
    title: rule.policy.text,
    enforced,
    enforcedAttr: enforced ? 'true' : undefined,
    stateLabel: enforced ? '已强制' : '写在任务契约',
    stateTone: enforced ? 'ok' : 'neutral',
    sourceText: ruleSourceText(rule, ordinal, plan, utcOffsetMinutes),
    metaTitle: ruleMetaTitle(rule, enforced, check, showDelivery),
    deliveryText,
    hasDelivery: deliveryText !== null,
    violationsText,
    hasViolations: violationsText !== null,
    sourceSessionId,
    showQuoteLink: rule.source.kind === 'user' && rule.source.quote !== null && sourceSessionId !== null,
    quoteTestId: `project-memory-policy-quote-${rule.policy.policyId}`,
    metaTestId: `project-memory-policy-meta-${rule.policy.policyId}`,
    stateTestId: `project-memory-policy-state-${rule.policy.policyId}`,
    cardTestId: `project-memory-policy-${rule.policy.policyId}`,
  }
}

/** View fields of one run-param rule card. */
export function runParamRuleModel(rule: RunParamRule, index: number): {
  readonly title: string
  readonly sourceText: string
  readonly fullTitle: string
  readonly testId: string
  readonly openTestId: string
} {
  return {
    title: splitBlackoutRule(rule.text),
    sourceText: rule.planId === null ? '来自运行参数' : '来自本计划的运行参数',
    fullTitle: rule.text,
    testId: `project-memory-runparam-rule-${index}`,
    openTestId: `project-memory-runparam-open-${index}`,
  }
}

/** One decision row derived from a `/studio` decision entry. */
export interface MemoryDecision {
  readonly decisionId: string
  readonly title: string
  readonly classLabel: string
  readonly statusLine: string
  readonly metaLine: string
  readonly at: IsoTime
  readonly documentId: string | null
  readonly testId: string
  readonly openTestId: string
}

/** Studio decision entries as the memory page renders them. */
export function memoryDecisions(studio: readonly StudioEntry[]): readonly MemoryDecision[] {
  return studio
    .filter((entry) => entry.category === 'decision')
    .map((entry) => ({
      decisionId: entry.entryId.startsWith('decision:') ? entry.entryId.slice('decision:'.length) : entry.entryId,
      title: entry.title,
      classLabel: entry.subtype,
      statusLine: entry.subtitle,
      metaLine: `${entry.subtitle} · ${entry.subtype}`,
      at: entry.at,
      documentId: entry.target.kind === 'document' ? entry.target.documentId : null,
      testId: `project-memory-decision-${entry.entryId.startsWith('decision:') ? entry.entryId.slice('decision:'.length) : entry.entryId}`,
      openTestId: `project-memory-decision-open-${entry.entryId.startsWith('decision:') ? entry.entryId.slice('decision:'.length) : entry.entryId}`,
    }))
}

/** Plan summary meta line. */
export function planSummaryLine(summary: PlanSummary, utcOffsetMinutes: number): string {
  const status = summary.status === 'done' ? '已完成' : '已取消'
  return [
    status,
    `完成于 ${formatClock(summary.finishedAt, utcOffsetMinutes)}`,
    summary.activeMinutes === null ? null : `活跃 ${summary.activeMinutes} 分钟`,
    `${Math.round(summary.tokensUsed / 1000)}k token`,
    `重规划 ${summary.replans} 次`,
    `完成 ${summary.tasksDone} / 取消 ${summary.tasksCancelled}`,
  ].filter((part) => part !== null).join(' · ')
}

/** One change row derived from the activity stream (no dedicated route exists). */
export interface MemoryChange {
  readonly key: string
  readonly title: string
  readonly label: string
  readonly scope: '项目默认'
  readonly chipTone: 'neutral'
  readonly atText: string
  readonly testId: string
}

/** Activity label of project-default changes; plan overrides produce no memory row. */
const PROJECT_DEFAULT_CHANGE_LABEL = '运行参数 · 项目默认'

/** Project-memory change rows come only from project-default run-param activity entries. */
export function memoryChanges(activity: readonly ActivityEntry[]): readonly MemoryChange[] {
  return activity
    .filter((entry) => entry.label === PROJECT_DEFAULT_CHANGE_LABEL)
    .map((entry, index) => ({
      key: String(entry.seq),
      title: entry.text,
      label: entry.label,
      scope: '项目默认',
      chipTone: 'neutral',
      atText: formatUtc(entry.at),
      testId: `project-memory-run-params-${index}`,
    }))
}

/** Plan summaries are newest first; `planSummaries` from the route keeps its order. */
export function memorySummaryCounts(memory: ProjectMemoryView): number {
  return memory.ownership.length
}

/** Failure copy when the add-rule write returns ok = false. */
export function addRuleFailureText(): string {
  return '没有可写入的未结束计划。'
}

/** Local rule validation before a write. */
export function addRuleValidation(text: string): string | null {
  return text.trim() === '' ? '规则不能为空。' : null
}

/** Whether the add-rule action is offered. */
export function hasAddRule(handler: unknown): boolean {
  return typeof handler === 'function'
}
