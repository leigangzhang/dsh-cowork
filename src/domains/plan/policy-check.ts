/**
 * 规则检查（P8，协议 1.8.0，模块 policy-check）：带 check 的计划规则按会话的工具调用记录判定违反，写 policy_violation 信号，
 * 项目记忆的「违反 N 次」由它计数（project-memory.ts：watchdog.signal.policyId）。规则以 tests/domains/plan/policy-check.test.mjs 为准。
 *
 * 一、policyViolations({ plans, tasks, assignments, toolCalls })：纯函数。
 *  - 只看 status 为 active 或 paused 的计划里带 check 的 policy（计划按输入顺序，policy 按数组顺序）。
 *  - 每条 policy，对本计划任务的在途 assignment（state ≠ released、sessionId 非 null，按输入顺序），取 toolCalls.get(sessionId)
 *    （没有为空）里 at ≥ assignment.dispatchedAt 的调用（dispatchedAt 为 null 时全取），按 at 升序（同时刻保持输入顺序）逐条判定：
 *    - forbid_path：writtenPaths 里第一个落在 check.paths 内的路径（pathWithin）→ evidence `写了 <path>`；
 *    - forbid_command：command 非 null 且包含 pattern → evidence `命令含「<pattern>」`；
 *    - require_before：command 非 null 且包含 trigger，并且在它之前（同一组调用里更早的）没有 command 包含 required 且
 *      exitCode = 0 的调用 → evidence `「<trigger>」之前没有成功的「<required>」`。
 *    每条命中的调用给一条 { policyId, planId, taskId, assignmentId, sessionId, at: call.at, evidence,
 *    key: `policy:<policyId>:<sessionId>:<call.at>` }。
 *  - 输出顺序：policy 顺序 → assignment 顺序 → 调用顺序。
 *
 * 二、createPolicyChecker({ projectId, ports, store }).check() → 新写入的条数：
 *  1. snapshot = store.snapshot()；在途 assignment 的 sessionId 去重，各调 sessions.recentToolCalls(sessionId, 50)。
 *  2. violations = policyViolations(...)；去掉 key 已出现在历史 watchdog.signal（kind policy_violation）里的。
 *  3. 每条：append watchdog.signal { kind: 'policy_violation', taskId, assignmentId, evidence, key, action: 'hint', sessionId,
 *     dryRun: false, inboxItemId: null, policyId }（actor 'watchdog'，at = clock.now()）并推送；再
 *     sessions.prompt({ sessionId, mode: 'steer', text: `【规则提醒】<policy.text>：<evidence>` })，抛错吞掉。
 *  宿主在每个看门狗 tick 调一次（和 reconcile、createSessionObserver 并列）。
 */
import type { SessionToolCall, Ports } from './ports.js'
import type {
  Assignment,
  IsoTime,
  NewDomainEvent,
  Plan,
  PlanId,
  ProjectId,
  SessionId,
  Task,
  TaskId,
  Policy,
} from '../../protocol/index.js'
import { pathWithin } from './paths.js'
import type { PlanStore } from './plan-store.js'

export interface PolicyViolation {
  readonly policyId: string
  readonly planId: PlanId
  readonly taskId: TaskId
  readonly assignmentId: string
  readonly sessionId: SessionId
  readonly at: IsoTime
  readonly evidence: string
  readonly key: string
}

export interface PolicyViolationsInput {
  readonly plans: readonly Plan[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly toolCalls: ReadonlyMap<SessionId, readonly SessionToolCall[]>
}

const CHECKABLE_PLAN_STATUSES: readonly Plan['status'][] = ['active', 'paused']
const TOOL_CALL_WINDOW = 50

function policyEvidence(
  check: NonNullable<Policy['check']>,
  calls: readonly SessionToolCall[],
): { readonly at: IsoTime; readonly evidence: string }[] {
  const hits: { readonly at: IsoTime; readonly evidence: string }[] = []
  let requiredSatisfied = false
  for (const call of calls) {
    const evidence = callEvidence(check, call, requiredSatisfied)
    if (evidence !== null) hits.push({ at: call.at, evidence })
    if (satisfiesRequired(check, call)) requiredSatisfied = true
  }
  return hits
}

function callEvidence(
  check: NonNullable<Policy['check']>,
  call: SessionToolCall,
  requiredSatisfied: boolean,
): string | null {
  if (check.kind === 'forbid_path') {
    const written = call.writtenPaths.find((path) => pathWithin(path, check.paths))
    return written === undefined ? null : `写了 ${written}`
  }
  if (check.kind === 'forbid_command') {
    if (call.command !== null && call.command.includes(check.pattern)) {
      return `命令含「${check.pattern}」`
    }
    return null
  }
  if (call.command !== null && call.command.includes(check.trigger) && !requiredSatisfied) {
    return `「${check.trigger}」之前没有成功的「${check.required}」`
  }
  return null
}

function satisfiesRequired(check: NonNullable<Policy['check']>, call: SessionToolCall): boolean {
  return check.kind === 'require_before'
    && call.command !== null
    && call.command.includes(check.required)
    && call.exitCode === 0
}

export function policyViolations(input: PolicyViolationsInput): readonly PolicyViolation[] {
  const violations: PolicyViolation[] = []
  for (const plan of input.plans) {
    if (!CHECKABLE_PLAN_STATUSES.includes(plan.status)) continue
    const taskIds = planTaskIds(input.tasks, plan.planId)
    const assignments = activeAssignments(input.assignments, taskIds)
    for (const policy of plan.policies) {
      const check = policy.check
      if (check === undefined) continue
      for (const violation of policyViolationsOf(plan, policy, check, assignments, input.toolCalls)) {
        violations.push(violation)
      }
    }
  }
  return violations
}

function planTaskIds(tasks: readonly Task[], planId: PlanId): Set<TaskId> {
  return new Set(tasks.filter((task) => task.planId === planId).map((task) => task.taskId))
}

function isInFlight(assignment: Assignment): assignment is Assignment & { readonly sessionId: SessionId } {
  return assignment.state !== 'released' && assignment.sessionId !== null
}

function activeAssignments(
  assignments: readonly Assignment[],
  taskIds: ReadonlySet<TaskId>,
): readonly Assignment[] {
  return assignments.filter((assignment) => taskIds.has(assignment.taskId) && isInFlight(assignment))
}

function policyViolationsOf(
  plan: Plan,
  policy: Policy,
  check: NonNullable<Policy['check']>,
  assignments: readonly Assignment[],
  toolCalls: ReadonlyMap<SessionId, readonly SessionToolCall[]>,
): PolicyViolation[] {
  const violations: PolicyViolation[] = []
  for (const assignment of assignments) {
    const sessionId = assignment.sessionId
    if (sessionId === null) continue
    const calls = callsSinceDispatch(toolCalls, sessionId, assignment.dispatchedAt)
    for (const hit of policyEvidence(check, calls)) {
      violations.push({
        policyId: policy.policyId,
        planId: plan.planId,
        taskId: assignment.taskId,
        assignmentId: assignment.assignmentId,
        sessionId,
        at: hit.at,
        evidence: hit.evidence,
        key: `policy:${policy.policyId}:${sessionId}:${hit.at}`,
      })
    }
  }
  return violations
}

function callsSinceDispatch(
  toolCalls: ReadonlyMap<SessionId, readonly SessionToolCall[]>,
  sessionId: SessionId,
  dispatchedAt: IsoTime | null,
): SessionToolCall[] {
  const dispatchedAtMs = dispatchedAt === null ? null : Date.parse(dispatchedAt)
  return [...(toolCalls.get(sessionId) ?? [])]
    .filter((call) => dispatchedAtMs === null || Date.parse(call.at) >= dispatchedAtMs)
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
}

export interface PolicyChecker {
  check(): Promise<number>
}

export function createPolicyChecker(deps: { readonly projectId: ProjectId; readonly ports: Ports; readonly store: PlanStore }): PolicyChecker {
  return {
    check: async () => {
      const snapshot = await deps.store.snapshot()
      const plans = [...snapshot.plans.values()]
      const tasks = [...snapshot.tasks.values()]
      const assignments = [...snapshot.assignments.values()]

      const toolCalls = await collectRecentToolCalls(deps.ports, assignments)
      const violations = policyViolations({ plans, tasks, assignments, toolCalls })
      const seenKeys = await readSeenViolationKeys(deps.ports)
      const fresh = violations.filter((violation) => !seenKeys.has(violation.key))
      if (fresh.length === 0) return 0

      return writePolicyViolations(deps.ports, deps.projectId, fresh, collectPolicyTexts(plans))
    },
  }
}

async function collectRecentToolCalls(
  ports: Ports,
  assignments: readonly Assignment[],
): Promise<Map<SessionId, readonly SessionToolCall[]>> {
  const sessionIds = new Set<SessionId>()
  for (const assignment of assignments) {
    if (isInFlight(assignment)) sessionIds.add(assignment.sessionId)
  }
  const toolCalls = new Map<SessionId, readonly SessionToolCall[]>()
  for (const sessionId of sessionIds) {
    toolCalls.set(sessionId, await ports.sessions.recentToolCalls(sessionId, TOOL_CALL_WINDOW))
  }
  return toolCalls
}

async function readSeenViolationKeys(ports: Ports): Promise<Set<string>> {
  const events = await ports.events.read()
  const seenKeys = new Set<string>()
  for (const event of events) {
    if (event.type === 'watchdog.signal' && event.payload.kind === 'policy_violation') {
      seenKeys.add(event.payload.key)
    }
  }
  return seenKeys
}

function collectPolicyTexts(plans: readonly Plan[]): Map<string, string> {
  const policyTexts = new Map<string, string>()
  for (const plan of plans) {
    for (const policy of plan.policies) policyTexts.set(`${plan.planId}:${policy.policyId}`, policy.text)
  }
  return policyTexts
}

async function writePolicyViolations(
  ports: Ports,
  projectId: ProjectId,
  violations: readonly PolicyViolation[],
  policyTexts: ReadonlyMap<string, string>,
): Promise<number> {
  const at = ports.clock.now()
  let written = 0
  for (const violation of violations) {
    const signal: NewDomainEvent = {
      at,
      projectId,
      type: 'watchdog.signal',
      actor: 'watchdog',
      payload: {
        kind: 'policy_violation',
        taskId: violation.taskId,
        assignmentId: violation.assignmentId,
        evidence: violation.evidence,
        key: violation.key,
        action: 'hint',
        sessionId: violation.sessionId,
        dryRun: false,
        inboxItemId: null,
        policyId: violation.policyId,
      },
    }
    const appended = await ports.events.append([signal])
    for (const event of appended) ports.publisher.publish(projectId, { type: 'event', event })
    written += appended.length
    await remindPolicy(ports, violation, policyTexts)
  }
  return written
}

async function remindPolicy(
  ports: Ports,
  violation: PolicyViolation,
  policyTexts: ReadonlyMap<string, string>,
): Promise<void> {
  const policyText = policyTexts.get(`${violation.planId}:${violation.policyId}`) ?? violation.policyId
  try {
    await ports.sessions.prompt({
      sessionId: violation.sessionId,
      mode: 'steer',
      text: `【规则提醒】${policyText}：${violation.evidence}`,
    })
  } catch {
    // 规则要求提醒失败不影响信号写入（会话可能已经断开）。
  }
}
