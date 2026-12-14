/**
 * Plan-layer tools (V0.7 L8): `cowork_plan` (master) and
 * `cowork_plan_submit` (planner subagent).
 *
 * The parameter and result types come from `src/protocol/tools.ts`; this module
 * only validates the action-specific argument shape and forwards to the plan
 * runtime bridge. The runtime's domain handlers own every rule.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  AUTONOMY_LEVELS,
  DECISION_CLASSES,
  INTERJECTION_KINDS,
  PLAN_APPROVAL_MODES,
  type CoworkPlanParams,
  type CoworkPlanSubmitParams,
  type PlanDraft,
  type PlanPatch,
} from '../protocol/index.js'
import type { PlanToolRuntime } from '../platform/plan-tools.js'
import { PlanToolError, runPlanTool } from '../platform/plan-tools.js'
import { PLAN_TOOL_ERROR_CODES } from '../platform/tool-model.js'
import { renderJson } from '../platform/tool-runtime.js'

const PLAN_ACTIONS = [
  'propose',
  'import',
  'policy',
  'replan',
  'interject',
  'decision_propose',
  'decision_resolve',
  'approve',
  'pause',
  'resume',
  'cancel',
  'status',
] as const

type FieldKind = 'string' | 'record' | 'list' | 'integer'

function invalid(message: string): never {
  throw new PlanToolError(PLAN_TOOL_ERROR_CODES.invalidArgs, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchesKind(kind: FieldKind, value: unknown): boolean {
  if (kind === 'string') return typeof value === 'string' && value.trim() !== ''
  if (kind === 'record') return isRecord(value)
  if (kind === 'list') return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/**
 * Read one argument and require the shape its action needs.
 *
 * @param args Raw tool arguments.
 * @param key Argument name.
 * @param kind Expected shape.
 * @param optional Whether an absent value is accepted.
 * @returns The checked value, or `undefined` when optional and absent.
 */
function field(args: Record<string, unknown>, key: string, kind: FieldKind, optional = false): unknown {
  const value = args[key]
  if (value === undefined || value === null) {
    if (optional) return undefined
    invalid(`${key} is required for action ${String(args.action)}`)
  }
  if (!matchesKind(kind, value)) invalid(`${key} has the wrong shape for action ${String(args.action)}`)
  return value
}

function text(args: Record<string, unknown>, key: string, optional = false): string | undefined {
  return field(args, key, 'string', optional) as string | undefined
}

function record(args: Record<string, unknown>, key: string, optional = false): Record<string, unknown> | undefined {
  return field(args, key, 'record', optional) as Record<string, unknown> | undefined
}

function list(args: Record<string, unknown>, key: string, optional = false): string[] | undefined {
  return field(args, key, 'list', optional) as string[] | undefined
}

function integer(args: Record<string, unknown>, key: string): number {
  return field(args, key, 'integer') as number
}

function enumText<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  message: string,
): T {
  const value = text(args, key) as string
  if (!(allowed as readonly string[]).includes(value)) invalid(message)
  return value as T
}

function optionalEnumText<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  message: string,
): T | undefined {
  const value = text(args, key, true)
  if (value !== undefined && !(allowed as readonly string[]).includes(value)) invalid(message)
  return value as T | undefined
}

function parsePropose(args: Record<string, unknown>): CoworkPlanParams {
  const autonomy = optionalEnumText(args, 'autonomy', AUTONOMY_LEVELS, 'autonomy is not a protocol level')
  const approval = optionalEnumText(args, 'approval', PLAN_APPROVAL_MODES, 'approval is not a protocol mode')
  return {
    action: 'propose',
    goal: text(args, 'goal') as string,
    ...(autonomy === undefined ? {} : { autonomy }),
    ...(approval === undefined ? {} : { approval }),
  }
}

function parsePolicy(args: Record<string, unknown>): CoworkPlanParams {
  const add = record(args, 'add', true)
  if (add !== undefined && typeof add.text !== 'string') invalid('policy add needs a text string')
  const planId = text(args, 'planId') as string
  const removePolicyId = text(args, 'removePolicyId', true)
  return {
    action: 'policy',
    planId,
    ...(add === undefined ? {} : { add: add as { text: string; enforcedBy?: string } }),
    ...(removePolicyId === undefined ? {} : { removePolicyId }),
  }
}

function parseReplan(args: Record<string, unknown>): CoworkPlanParams {
  const taskIds = list(args, 'taskIds', true)
  return {
    action: 'replan',
    planId: text(args, 'planId') as string,
    reason: text(args, 'reason') as string,
    ...(taskIds === undefined ? {} : { taskIds }),
  }
}

function parseInterject(args: Record<string, unknown>): CoworkPlanParams {
  const kind = enumText(args, 'kind', INTERJECTION_KINDS, 'kind is not an interjection kind')
  const taskId = text(args, 'taskId', true)
  return {
    action: 'interject',
    planId: text(args, 'planId') as string,
    kind,
    text: text(args, 'text') as string,
    ...(taskId === undefined ? {} : { taskId }),
  }
}

function parseDecisionPropose(args: Record<string, unknown>): CoworkPlanParams {
  const decisionClass = enumText(args, 'class', DECISION_CLASSES, 'class is not a decision class')
  const planId = text(args, 'planId', true)
  const taskId = text(args, 'taskId', true)
  const supersedes = text(args, 'supersedes', true)
  return {
    action: 'decision_propose',
    title: text(args, 'title') as string,
    class: decisionClass,
    body: text(args, 'body') as string,
    ...(planId === undefined ? {} : { planId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(supersedes === undefined ? {} : { supersedes }),
  }
}

function parseDecisionResolve(args: Record<string, unknown>): CoworkPlanParams {
  const status = enumText(args, 'status', ['implemented', 'rejected'] as const, 'status must be implemented or rejected')
  return {
    action: 'decision_resolve',
    decisionId: text(args, 'decisionId') as string,
    status,
    body: text(args, 'body') as string,
  }
}

function parseStatus(args: Record<string, unknown>): CoworkPlanParams {
  const planId = text(args, 'planId', true)
  return planId === undefined ? { action: 'status' } : { action: 'status', planId }
}

/** Build the protocol params for one validated `cowork_plan` action. */
export function parsePlanParams(args: Record<string, unknown>): CoworkPlanParams {
  const action = text(args, 'action')
  switch (action) {
    case 'propose':
      return parsePropose(args)
    case 'import':
      return {
        action: 'import',
        draft: record(args, 'draft') as unknown as PlanDraft,
        sourceRef: text(args, 'sourceRef') as string,
      }
    case 'policy':
      return parsePolicy(args)
    case 'replan':
      return parseReplan(args)
    case 'interject':
      return parseInterject(args)
    case 'decision_propose':
      return parseDecisionPropose(args)
    case 'decision_resolve':
      return parseDecisionResolve(args)
    case 'approve':
      return {
        action: 'approve',
        planId: text(args, 'planId') as string,
        rev: integer(args, 'rev'),
      }
    case 'pause':
      return { action: 'pause', planId: text(args, 'planId') as string, reason: text(args, 'reason') as string }
    case 'resume':
      return { action: 'resume', planId: text(args, 'planId') as string }
    case 'cancel':
      return { action: 'cancel', planId: text(args, 'planId') as string, reason: text(args, 'reason') as string }
    case 'status':
      return parseStatus(args)
    default:
      return invalid(`unknown cowork_plan action: ${String(action)}`)
  }
}

/** Build the protocol params for one validated `cowork_plan_submit` call. */
export function parseSubmitParams(args: Record<string, unknown>): CoworkPlanSubmitParams {
  const kind = text(args, 'kind')
  if (kind === 'plan') {
    return {
      kind: 'plan',
      planId: text(args, 'planId') as string,
      draft: record(args, 'draft') as unknown as PlanDraft,
    }
  }
  if (kind === 'patch') {
    return { kind: 'patch', patch: record(args, 'patch') as unknown as PlanPatch }
  }
  return invalid(`unknown cowork_plan_submit kind: ${String(kind)}`)
}

/** Register `cowork_plan` and `cowork_plan_submit`. */
export function registerPlanTools(ctx: unknown, runtime: PlanToolRuntime): Array<() => void> {
  const host = ctx as { tools: { register(definition: ToolDefinition): () => void } }
  const disposers: Array<() => void> = []

  disposers.push(host.tools.register(defineTool({
    name: 'cowork_plan',
    description:
      'Plan-layer commands for the master: propose, import, replan, interject, decision_propose, decision_resolve, policy, approve, pause, resume, cancel, and status. Results return ids, versions, issues, and a short summary, never the whole plan. Master only.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...PLAN_ACTIONS],
        description: 'The plan command to run.',
      },
      goal: { type: 'string', description: 'Goal of a new plan (propose).' },
      autonomy: { type: 'string', enum: [...AUTONOMY_LEVELS], description: 'Autonomy level (propose).' },
      approval: { type: 'string', enum: [...PLAN_APPROVAL_MODES], description: 'Approval mode (propose).' },
      draft: { type: 'json', description: 'PlanDraft for import.' },
      sourceRef: { type: 'string', description: 'Where the imported draft came from.' },
      planId: { type: 'string', description: 'Target plan id.' },
      add: { type: 'json', description: 'Policy to add: { text, enforcedBy? }.' },
      removePolicyId: { type: 'string', description: 'Policy id to remove.' },
      reason: { type: 'string', description: 'Reason recorded with replan, pause, or cancel.' },
      taskIds: { type: 'array', items: { type: 'string' }, description: 'Tasks a replan brief should focus on.' },
      kind: { type: 'string', enum: [...INTERJECTION_KINDS], description: 'Interjection class.' },
      text: { type: 'string', description: 'Interjection text.' },
      taskId: { type: 'string', description: 'Task the command refers to.' },
      title: { type: 'string', description: 'Decision record title.' },
      class: { type: 'string', enum: [...DECISION_CLASSES], description: 'Decision record class.' },
      body: { type: 'string', description: 'Decision record body.' },
      supersedes: { type: 'string', description: 'Decision record this one supersedes.' },
      decisionId: { type: 'string', description: 'Decision record to resolve.' },
      status: { type: 'string', enum: ['implemented', 'rejected'], description: 'Decision resolution status.' },
      rev: { type: 'integer', description: 'Plan revision to approve.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: (args, exec) => runPlanTool(exec, null, async (caller) => {
      const params = parsePlanParams(args as Record<string, unknown>)
      return runtime.plan(caller, params)
    }),
  })))

  disposers.push(host.tools.register(defineTool({
    name: 'cowork_plan_submit',
    description:
      'Submit a whole plan draft or a plan patch to the plugin for validation and storage; the planner subagent calls this once per brief. Planner subagent only.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: ['plan', 'patch'],
        description: 'Whether this is a whole plan draft or an incremental patch.',
      },
      planId: { type: 'string', description: 'Reserved plan id (kind plan).' },
      draft: { type: 'json', description: 'PlanDraft (kind plan).' },
      patch: { type: 'json', description: 'PlanPatch (kind patch).' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: (args, exec) => runPlanTool(exec, null, async (caller) => {
      const params = parseSubmitParams(args as Record<string, unknown>)
      return runtime.planSubmit(caller, params)
    }),
  })))

  return disposers
}
