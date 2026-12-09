/**
 * Tool guard for the execution-point rules the V0.5 K6 step adds.
 *
 * One adapter owns four refusals, in the order the model should read them:
 *
 * 1. **repeat**: the same tool call with the same canonical arguments was
 *    already denied in this session, so it is denied again with the earlier
 *    reason (PC9);
 * 2. **wait**: a `sleep` command or a shell loop that sleeps is refused, with
 *    `cowork_wait` and a background `gh run watch` named as the alternatives
 *    (PC6);
 * 3. **direct rerun**: a direct `gh run rerun` is refused and points at
 *    `npm run gates -- heavy:rerun <id>` (PC5);
 * 4. **supervised session**: a `【执行】` session, or a delegated AgentTeam
 *    member, may not merge, force-push, rewrite a published ref, delete a
 *    branch, remove paths outside its working directory, touch credentials or
 *    the machine's service config, connect to the host inspector, run the
 *    orchestrator, or write the approval ledger. Those actions belong to the
 *    dispatcher or the user; the rule is a text scan, not a sandbox.
 * 5. **read-only member**: a session that the host itself marks as a subagent
 *    and whose visible tool set has no `write`/`edit` may not write files,
 *    commit, or push (PC15). The signal is the public session header
 *    (`origin`/`delegationDepth`) plus the public `tools.schemas(scope)` view;
 *    it never reads `.agent-teams` state.
 *
 * The guard fails open. A host without the schema view, a header that cannot be
 * read, or a throwing inspection logs and allows the call: a missing signal must
 * not brick every command. The limits of the signal are recorded in the PR and
 * the subsystem page.
 */
import {
  BASH_TOOL_NAME,
  WRITE_TOOL_NAMES,
  bashCommandOf,
  directRerunDenial,
  directRerunOfCommand,
  isDelegatedSessionHeader,
  readOnlyDenial,
  repeatedDenial,
  supervisedDenial,
  supervisedFindingOf,
  waitDenial,
  waitFindingOfCommand,
  writeFindingOfCommand,
} from '../domains/context/execution-policy.js'
import type { DeniedRequestStore } from '../domains/context/denied-requests.js'
import { readSessionContext } from './session-context.js'
import type { SessionProjectionsPort } from './session-context.js'

/** The slice of one session header the guard reads; all fields are public host facts. */
export interface ExecutionGuardHeader {
  readonly origin?: 'subagent'
  readonly delegationDepth?: number
  readonly parentSession?: string
  /** The session's working directory, used for the outside-worktree removal rule. */
  readonly cwd?: string
}

/** The slice of one DSH session the guard reads. */
export interface ExecutionGuardSession {
  readonly id: string
  readonly header?: ExecutionGuardHeader
}

/** The slice of one DSH agent the guard reads. */
export interface ExecutionGuardAgent {
  readonly id?: string
  readonly session?: ExecutionGuardSession
  readonly ctx?: unknown
}

/** One pending tool call, shaped like the host's `ToolExecution`. */
export interface ExecutionGuardExecution {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: ExecutionGuardAgent
}

/** One visible tool definition; the guard reads only its name. */
export interface VisibleTool {
  readonly name: string
}

/** Injected state and optional host facts. */
export interface ExecutionGuardDeps {
  /** Refusals the session already saw, shared with the pre-execute observer. */
  readonly denied: DeniedRequestStore
  /** The host's public `tools.schemas(scope)` view; absent means "cannot tell". */
  readonly schemas?: (agent: ExecutionGuardAgent) => readonly VisibleTool[]
  /** When false, an identical already-denied request is evaluated again. Defaults to true. */
  readonly duplicateDenials?: boolean
  /** When false, sleeps and polling loops pass. Defaults to true. */
  readonly waitGuard?: boolean
  /** When false, direct `gh run rerun` passes. Defaults to true. */
  readonly rerunGuard?: boolean
  /** When false, a read-only member may write. Defaults to true. */
  readonly readOnlyMembers?: boolean
  /** When false, a supervised session's hard refusals pass. Defaults to true. */
  readonly supervisedSessions?: boolean
  /** The host's session-projection snapshot; absent means "cannot read a title". */
  readonly projections?: SessionProjectionsPort
  log?(message: string): void
}

/** One `tools/pre-execute` decision, as far as the observer reads it. */
export interface PreExecuteDecision {
  readonly kind: string
  readonly reason?: string
}

/** The `next()` continuation of one pre-execute listener. */
export type PreExecuteNext = () => Promise<PreExecuteDecision>

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The session id one execution belongs to, when it has one. */
function sessionIdOf(execution: { readonly agent?: ExecutionGuardAgent }): string | undefined {
  const agent = execution.agent
  if (agent?.session !== undefined && agent.session.id !== '') return agent.session.id
  return agent?.id === undefined || agent.id === '' ? undefined : agent.id
}

/**
 * Whether the host marks this session as a delegated member.
 *
 * Both fields are part of the public `SessionHeader`; the domain helper owns the
 * decision so the approval tool reads the same facts the same way.
 */
function isDelegatedSession(session: ExecutionGuardSession): boolean {
  return isDelegatedSessionHeader(session.header)
}

/**
 * Whether the visible tool set marks this member as read-only.
 *
 * A member whose surface hides both `write` and `edit` cannot change files with
 * the host's file tools; that is the public projection of the AgentTeams
 * `readonly` / `verify-only` / `no-write` policies. The guard still checks the
 * shell because `verify-only` keeps `bash` visible.
 *
 * `undefined` means the host offered no schema view and the guard cannot tell;
 * the caller allows the call and the PR records the gap.
 */
function isReadOnlyMember(execution: ExecutionGuardExecution, deps: ExecutionGuardDeps): boolean | undefined {
  const agent = execution.agent
  const session = agent?.session
  if (agent === undefined || session === undefined) return false
  if (!isDelegatedSession(session)) return false
  if (deps.schemas === undefined) return undefined
  let visible: readonly VisibleTool[]
  try {
    visible = deps.schemas(agent)
  } catch (error) {
    deps.log?.(`cowork: read-only member check could not read the tool schemas: ${describeError(error)}`)
    return undefined
  }
  const names = new Set(visible.map((tool) => tool.name))
  return !WRITE_TOOL_NAMES.some((name) => names.has(name))
}

/** Record one refusal in the session's repeat memory and return it. */
function recordRefusal(
  execution: ExecutionGuardExecution,
  deps: ExecutionGuardDeps,
  reason: string,
): string {
  const sessionId = sessionIdOf(execution)
  if (sessionId !== undefined) deps.denied.record(sessionId, execution.name, execution.arguments, reason)
  return reason
}

/** The repeat refusal for one call, when the session already had it denied. */
function repeatRefusal(
  execution: ExecutionGuardExecution,
  deps: ExecutionGuardDeps,
): string | undefined {
  if (deps.duplicateDenials === false) return undefined
  const sessionId = sessionIdOf(execution)
  if (sessionId === undefined) return undefined
  const previous = deps.denied.find(sessionId, execution.name, execution.arguments)
  return previous === undefined ? undefined : repeatedDenial(previous.toolName, previous.reason)
}

/** The wait refusal for one shell command, if it contains a refused wait. */
function waitRefusal(command: string, deps: ExecutionGuardDeps): string | undefined {
  if (deps.waitGuard === false) return undefined
  const finding = waitFindingOfCommand(command)
  return finding === null ? undefined : waitDenial(finding)
}

/** The direct-rerun refusal for one shell command, if it bypasses the counter. */
function rerunRefusal(command: string, deps: ExecutionGuardDeps): string | undefined {
  if (deps.rerunGuard === false) return undefined
  return directRerunOfCommand(command) ? directRerunDenial() : undefined
}

/** The stateless refusal for one bash call; `command` is null for other tools. */
function commandRefusal(
  execution: ExecutionGuardExecution,
  command: string | null,
  deps: ExecutionGuardDeps,
): string | undefined {
  if (execution.name !== BASH_TOOL_NAME || command === null) return undefined
  return waitRefusal(command, deps) ?? rerunRefusal(command, deps)
}

/**
 * The hard refusal for a supervised session, if this call is one of them.
 *
 * The title marker is read from the host's `title` projection and the member
 * fact from the public header; a host without the projection reads no marker and
 * the session stays unsupervised (fail open). The session's `cwd` bounds the
 * recursive-removal rule.
 */
function supervisedRefusal(
  execution: ExecutionGuardExecution,
  deps: ExecutionGuardDeps,
): string | undefined {
  if (deps.supervisedSessions === false) return undefined
  const session = execution.agent?.session
  if (session === undefined) return undefined
  const reading = readSessionContext(deps.projections, session, deps)
  const subject = {
    dispatcherExecution: reading.dispatcherExecution,
    delegatedMember: isDelegatedSession(session),
  }
  if (!subject.dispatcherExecution && !subject.delegatedMember) return undefined
  const finding = supervisedFindingOf(execution.name, execution.arguments, subject, session.header?.cwd)
  return finding === null ? undefined : supervisedDenial(finding)
}

/** The read-only member refusal for one call, if the public signal marks it. */
function memberRefusal(
  execution: ExecutionGuardExecution,
  command: string | null,
  deps: ExecutionGuardDeps,
): string | undefined {
  if (deps.readOnlyMembers === false) return undefined
  if (isReadOnlyMember(execution, deps) !== true) return undefined
  if (WRITE_TOOL_NAMES.includes(execution.name)) return readOnlyDenial('file-write')
  if (execution.name !== BASH_TOOL_NAME || command === null) return undefined
  const write = writeFindingOfCommand(command)
  return write === null ? undefined : readOnlyDenial(write)
}

/** Build the synchronous `tools.guard` adapter. */
export function createExecutionGuard(
  deps: ExecutionGuardDeps,
): (execution: ExecutionGuardExecution) => string | undefined {
  return (execution) => {
    try {
      const repeat = repeatRefusal(execution, deps)
      if (repeat !== undefined) return repeat
      const command = bashCommandOf(execution.name, execution.arguments)
      const commandReason = commandRefusal(execution, command, deps)
      if (commandReason !== undefined) return recordRefusal(execution, deps, commandReason)
      const supervisedReason = supervisedRefusal(execution, deps)
      if (supervisedReason !== undefined) return recordRefusal(execution, deps, supervisedReason)
      const memberReason = memberRefusal(execution, command, deps)
      if (memberReason !== undefined) return recordRefusal(execution, deps, memberReason)
      return undefined
    } catch (error) {
      // A throwing guard becomes a failed tool call in the host pipeline; an
      // unreadable signal must never make every command impossible.
      deps.log?.(`cowork: execution guard failed: ${describeError(error)}`)
      return undefined
    }
  }
}

/**
 * Build the `tools/pre-execute` observer that records every downstream denial.
 *
 * The guard drops the last observation run itself can offer; a denied call from
 * another pre-execute listener (an approval, a workspace gate) never reaches
 * the guard, so one prepended listener wraps the whole waterfall and records
 * those refusals for the repeat rule. The observer never changes the decision
 * and contains its own failures.
 */
export function createDeniedRecorder(
  deps: { readonly denied: DeniedRequestStore; log?(message: string): void },
): (execution: ExecutionGuardExecution, next: PreExecuteNext) => Promise<PreExecuteDecision> {
  return async (execution, next) => {
    const decision = await next()
    try {
      if (decision.kind === 'deny' && typeof decision.reason === 'string') {
        const sessionId = sessionIdOf(execution)
        if (sessionId !== undefined) deps.denied.record(sessionId, execution.name, execution.arguments, decision.reason)
      }
    } catch (error) {
      deps.log?.(`cowork: denied-call recorder failed: ${describeError(error)}`)
    }
    return decision
  }
}
