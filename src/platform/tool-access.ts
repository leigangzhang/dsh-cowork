/**
 * Caller admission for every `cowork_*` tool entrance (V0.7 L8, R3 / INV-COST-1).
 *
 * The identity comes from the public host execution header only:
 * `exec.agent.session.header` carries `origin`, `delegationDepth`, and
 * `agentPreset`. A subagent (`origin: 'subagent'` or `delegationDepth >= 1`) may
 * call only `cowork_plan_submit`; every other tool fails closed with
 * `role/forbidden`. Unknown identities fail closed with `exec/agent-unavailable`.
 *
 * The five plan-layer tools additionally check the frozen `TOOL_ACCESS` table
 * (role and maximum delegation depth). Existing tools keep their own project
 * role checks; this module only adds the subagent boundary they were missing.
 */
import { TOOL_ACCESS, TOOL_NAMES, type ToolCaller } from '../protocol/index.js'
import { ERROR_CODES, failure } from './tool-model.js'
import type { ToolFailure } from './tool-model.js'
import { MASTER_PRESET_ID, TOPIC_PRESET_ID } from './presets.js'

/** One caller identity read from the host execution envelope. */
export interface AccessCaller {
  readonly sessionId: string
  /** `master`, `topic`, or `subagent`; `null` when the header names no cowork role. */
  readonly role: ToolCaller['role'] | null
  readonly delegationDepth: number
  readonly isSubagent: boolean
  readonly agentPreset?: string
  readonly cwd?: string
}

const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set(TOOL_NAMES)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function readDepth(header: Record<string, unknown>): { readonly isSubagent: boolean; readonly delegationDepth: number } {
  const rawDepth = header.delegationDepth
  const depth = typeof rawDepth === 'number' && Number.isFinite(rawDepth) && rawDepth > 0 ? Math.floor(rawDepth) : 0
  const isSubagent = header.origin === 'subagent' || depth >= 1
  return { isSubagent, delegationDepth: isSubagent ? Math.max(1, depth) : 0 }
}

function readRole(isSubagent: boolean, agentPreset: string | undefined): ToolCaller['role'] | null {
  if (isSubagent) return 'subagent'
  if (agentPreset === MASTER_PRESET_ID) return 'master'
  if (agentPreset === TOPIC_PRESET_ID) return 'topic'
  return null
}

/**
 * Read the caller identity from `exec.agent` and its public session header.
 *
 * @param exec The host tool execution envelope.
 * @returns The identity, or `null` when the envelope has no usable session.
 */
export function readAccessCaller(exec: unknown): AccessCaller | null {
  if (!isRecord(exec)) return null
  const agent = isRecord(exec.agent) ? exec.agent : null
  const session = agent !== null && isRecord(agent.session) ? agent.session : null
  const header = session !== null && isRecord(session.header) ? session.header : null
  if (agent === null || session === null || header === null) return null
  const sessionId = nonEmptyString(agent.id) ?? nonEmptyString(session.id)
  if (sessionId === null) return null
  const agentPreset = nonEmptyString(header.agentPreset) ?? undefined
  const { isSubagent, delegationDepth } = readDepth(header)
  const cwd = header.cwd
  return {
    sessionId,
    role: readRole(isSubagent, agentPreset),
    delegationDepth,
    isSubagent,
    ...(agentPreset === undefined ? {} : { agentPreset }),
    ...(typeof cwd === 'string' && cwd.trim() !== '' ? { cwd } : {}),
  }
}

/** Whether one tool name is one of the five plan-layer tools. */
export function isPlanTool(name: string): boolean {
  return PLAN_TOOL_NAMES.has(name)
}

/**
 * The admission failure for one tool call, or `null` when the caller may pass.
 *
 * @param name Tool name being called.
 * @param exec Host tool execution envelope.
 * @returns A stable failure envelope, or `null`.
 */
export function admissionFailure(name: string, exec: unknown): ToolFailure | null {
  const caller = readAccessCaller(exec)
  if (caller === null) {
    return failure(
      ERROR_CODES.agentUnavailable,
      'no caller identity on exec.agent (needs exec.agent.id or exec.agent.session.id and session.header); refusing to guess the role',
    )
  }
  if (!isPlanTool(name)) {
    if (!caller.isSubagent) return null
    return failure(
      ERROR_CODES.roleForbidden,
      `a delegated subagent may call only cowork_plan_submit; ${name} is not allowed`,
      { tool: name, delegationDepth: caller.delegationDepth, sessionId: caller.sessionId },
    )
  }
  if (caller.role === null) {
    return failure(
      ERROR_CODES.roleForbidden,
      `${name} requires a cowork master, topic, or planner identity; session ${caller.sessionId} is not one`,
      { tool: name, sessionId: caller.sessionId },
    )
  }
  const access = TOOL_ACCESS[name as keyof typeof TOOL_ACCESS]
  if (!access.roles.includes(caller.role) || caller.delegationDepth > access.maxDepth) {
    return failure(
      ERROR_CODES.roleForbidden,
      `${name} is restricted to role ${access.roles.join(' or ')} at delegationDepth <= ${access.maxDepth}; session ${caller.sessionId} is ${caller.role} at depth ${caller.delegationDepth}`,
      { tool: name, role: caller.role, delegationDepth: caller.delegationDepth, sessionId: caller.sessionId },
    )
  }
  return null
}

/**
 * Build the protocol caller for a plan-layer tool from the host execution.
 *
 * @param exec Host tool execution envelope.
 * @param topicId The topic bound to the calling session, when one exists.
 * @returns The caller, or a stable failure envelope.
 */
export function planToolCaller(exec: unknown, topicId: ToolCaller['topicId']): ToolCaller | ToolFailure {
  const caller = readAccessCaller(exec)
  if (caller === null) {
    return failure(ERROR_CODES.agentUnavailable, 'no caller identity on exec.agent; refusing to guess the role')
  }
  if (caller.role === null) {
    return failure(
      ERROR_CODES.roleForbidden,
      `session ${caller.sessionId} has no cowork role in its session header`,
      { sessionId: caller.sessionId },
    )
  }
  return {
    role: caller.role,
    sessionId: caller.sessionId,
    delegationDepth: caller.delegationDepth,
    topicId,
  }
}
