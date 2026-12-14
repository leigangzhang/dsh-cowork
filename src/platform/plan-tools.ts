/**
 * Plan-layer tool bridge (V0.7 L8).
 *
 * The five tools are thin adapters over the L4-L7 domain commands. This module
 * owns the one place that builds those commands from a mounted {@link PlanRuntime}
 * (store, event ports, ids, and the topic/branch registries), plus the master's
 * `cowork_message` command, which has no other home: it validates the task's
 * live assignment, records the down-link message, delivers it through the
 * session port, and withdraws queued messages before a cancel.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  COWORK_MESSAGE_KINDS,
  MESSAGE_BODY_MAX_CHARS,
  VERBATIM_USER_MARK,
  type CoworkDocumentParams,
  type CoworkDocumentResult,
  type CoworkMessageParams,
  type CoworkMessageResult,
  type CoworkPlanParams,
  type CoworkPlanResult,
  type CoworkPlanSubmitParams,
  type CoworkPlanSubmitResult,
  type CoworkTaskReportParams,
  type CoworkTaskReportResult,
  type Document,
  type Message,
  type MessageId,
  type SessionId,
  type ToolCaller,
  type TopicId,
} from '../protocol/index.js'
import { classifyMessage } from '../domains/plan/bus.js'
import { createInterjections } from '../domains/plan/interjection.js'
import { createPlanProposals } from '../domains/plan/plan-propose.js'
import { handlePlanSubmit, createPatchCommands } from '../domains/plan/plan-submit.js'
import { handleCoworkPlan } from '../domains/plan/plan-tool.js'
import { projectRunParamsDefaults } from '../domains/plan/run-params.js'
import { createDecisions } from '../domains/document/decision.js'
import { createDocumentCommands, EMPTY_DOCUMENTS, projectDocuments } from '../domains/document/document.js'
import { handleDocumentTool } from '../domains/document/document-tool.js'
import type { Projection } from '../domains/plan/plan-projection.js'
import type { PlanRuntime } from './plan-runtime.js'
import { ERROR_CODES, PLAN_TOOL_ERROR_CODES, failure, type JsonValue, type ToolFailure } from './tool-model.js'
import { planToolCaller, readAccessCaller } from './tool-access.js'
import { isFailure, mapError, toJson } from './tool-runtime.js'

/** A plan-layer tool failure with a stable wire code. */
export class PlanToolError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'PlanToolError'
    this.code = code
  }
}

/** The ids one bridge uses; injectable so tests can keep output deterministic. */
export interface PlanToolOptions {
  readonly newId?: () => string
}

/** The plan-layer commands the five tools call. */
export interface PlanToolRuntime {
  plan(caller: ToolCaller, params: CoworkPlanParams): Promise<CoworkPlanResult>
  planSubmit(caller: ToolCaller, params: CoworkPlanSubmitParams): Promise<CoworkPlanSubmitResult>
  taskReport(caller: ToolCaller, params: CoworkTaskReportParams): Promise<CoworkTaskReportResult>
  message(caller: ToolCaller, params: CoworkMessageParams): Promise<CoworkMessageResult>
  document(caller: ToolCaller, params: CoworkDocumentParams): Promise<CoworkDocumentResult>
  /** The topic bound to one session, from explicit mappings only. */
  topicIdForSession(sessionId: string): Promise<TopicId | null>
}

function planToolFailure(error: unknown): ToolFailure {
  if (error instanceof PlanToolError) return failure(error.code, error.message)
  return mapError(error)
}

function messageBody(params: CoworkMessageParams): string {
  if (!(COWORK_MESSAGE_KINDS as readonly string[]).includes(params.kind)) {
    throw new PlanToolError(PLAN_TOOL_ERROR_CODES.invalidArgs, `unknown message kind: ${String(params.kind)}`)
  }
  const body = params.verbatimUserQuote === true ? `${VERBATIM_USER_MARK}${params.body}` : params.body
  if (body.length > MESSAGE_BODY_MAX_CHARS) {
    throw new PlanToolError(PLAN_TOOL_ERROR_CODES.invalidArgs, `message body exceeds ${MESSAGE_BODY_MAX_CHARS} characters`)
  }
  return body
}

async function runWithCaller(
  exec: unknown,
  topicId: ToolCaller['topicId'],
  run: (caller: ToolCaller) => Promise<unknown>,
  mapFailure: (error: unknown) => ToolFailure,
): Promise<JsonValue> {
  try {
    const caller = planToolCaller(exec, topicId)
    if (isFailure(caller)) return toJson(caller)
    return toJson(await run(caller))
  } catch (error) {
    return toJson(mapFailure(error))
  }
}

/**
 * Run one plan-layer tool body after resolving the protocol caller.
 *
 * @param exec Host tool execution envelope.
 * @param topicId Topic bound to the calling session, or `null` for non-topic tools.
 * @param run Tool body receiving the resolved caller.
 * @param mapFailure Error mapping; defaults to `PlanToolError` plus runtime errors.
 * @returns The rendered result or a stable failure envelope.
 */
export function runPlanTool(
  exec: unknown,
  topicId: ToolCaller['topicId'],
  run: (caller: ToolCaller) => Promise<unknown>,
  mapFailure: (error: unknown) => ToolFailure = planToolFailure,
): Promise<JsonValue> {
  return runWithCaller(exec, topicId, run, mapFailure)
}

/**
 * Run one topic-scoped plan-layer tool body after resolving its caller.
 *
 * @param toolName Tool name used in the role failure message.
 * @param exec Host tool execution envelope.
 * @param runtime Mounted plan runtime providing the session-to-topic lookup.
 * @param run Tool body receiving the resolved caller.
 * @param mapFailure Error mapping; defaults to the shared runtime error mapper.
 * @returns The rendered result or a stable failure envelope.
 */
export async function runTopicTool(
  toolName: string,
  exec: unknown,
  runtime: PlanToolRuntime,
  run: (caller: ToolCaller) => Promise<unknown>,
  mapFailure: (error: unknown) => ToolFailure = mapError,
): Promise<JsonValue> {
  try {
    const access = readAccessCaller(exec)
    if (access === null) {
      return toJson(failure(ERROR_CODES.agentUnavailable, 'no caller identity on exec.agent; refusing to guess the topic'))
    }
    if (access.role !== 'topic') {
      return toJson(failure(ERROR_CODES.roleForbidden, `${toolName} is restricted to a topic session; session ${access.sessionId} is not one`))
    }
    const topicId = await runtime.topicIdForSession(access.sessionId)
    return await runWithCaller(exec, topicId, run, mapFailure)
  } catch (error) {
    return toJson(mapFailure(error))
  }
}

/** Find the live assignment session for one task, or `null`. */
export function assignmentSessionForTask(snapshot: Projection, taskId: string): SessionId | null {
  for (const assignment of snapshot.assignments.values()) {
    if (assignment.taskId === taskId && assignment.state !== 'released' && assignment.sessionId !== null) {
      return assignment.sessionId
    }
  }
  return null
}

/**
 * Resolve the topic session that owns a document's task.
 *
 * @param runtime Mounted plan runtime.
 * @param item Document being asked about.
 * @returns The live topic session, or `null` when the document has no live task.
 */
export async function resolveDocumentSession(runtime: PlanRuntime, item: Document): Promise<SessionId | null> {
  if (item.taskId === null) return null
  const snapshot = await runtime.store.snapshot()
  return assignmentSessionForTask(snapshot, item.taskId)
}

/**
 * Wrap one mounted plan runtime as the five tool commands.
 *
 * @param runtime Mounted plan runtime (L7).
 * @param options Optional id generator.
 * @returns The tool-facing command set.
 */
export function createPlanToolRuntime(runtime: PlanRuntime, options: PlanToolOptions = {}): PlanToolRuntime {
  const newId = options.newId ?? (() => randomUUID())
  const delivered = new Map<MessageId, { readonly sessionId: SessionId; readonly hostMessageId: string; readonly mode: 'queue' | 'steer' }>()

  const appendEvents = async (events: Parameters<PlanRuntime['ports']['events']['append']>[0]): Promise<void> => {
    if (events.length === 0) return
    const written = await runtime.ports.events.append(events)
    for (const event of written) runtime.ports.publisher.publish(runtime.projectId, { type: 'event', event })
  }

  const topicIdForSession = async (sessionId: string): Promise<TopicId | null> => {
    const snapshot = await runtime.store.snapshot()
    let found: TopicId | null = null
    for (const assignment of snapshot.assignments.values()) {
      if (assignment.sessionId === sessionId && assignment.topicId !== null) found = assignment.topicId
    }
    if (found !== null) return found
    const profiles = await runtime.topics.list()
    return profiles.find((profile) => profile.sessionId === sessionId)?.topicId ?? null
  }

  const plan = async (caller: ToolCaller, params: CoworkPlanParams): Promise<CoworkPlanResult> => {
    const snapshot = await runtime.store.snapshot()
    const decisions = createDecisions({
      projectId: runtime.projectId,
      ports: runtime.ports,
      store: runtime.store,
      newDecisionId: newId,
      newDocumentId: newId,
      utcOffsetMinutes: projectRunParamsDefaults(snapshot.projectRunParams).utcOffsetMinutes,
    })
    const proposals = createPlanProposals({
      projectId: runtime.projectId,
      ports: runtime.ports,
      store: runtime.store,
      newPlanId: newId,
      newInboxItemId: newId,
    })
    const interjections = createInterjections({
      projectId: runtime.projectId,
      ports: runtime.ports,
      store: runtime.store,
      newInterjectionId: newId,
      newPolicyId: newId,
    })
    return handleCoworkPlan(runtime.store, caller, params, { proposals, interjections, decisions })
  }

  const planSubmit = (caller: ToolCaller, params: CoworkPlanSubmitParams): Promise<CoworkPlanSubmitResult> => {
    const proposals = createPlanProposals({
      projectId: runtime.projectId,
      ports: runtime.ports,
      store: runtime.store,
      newPlanId: newId,
      newInboxItemId: newId,
    })
    const commands = createPatchCommands({
      projectId: runtime.projectId,
      ports: runtime.ports,
      pathExists: (path) => existsSync(join(runtime.repoPath, path)),
      newProposalId: newId,
      newInboxItemId: newId,
    })
    return handlePlanSubmit(caller, params, commands, proposals)
  }

  const taskReport = (caller: ToolCaller, params: CoworkTaskReportParams): Promise<CoworkTaskReportResult> => {
    if (caller.role !== 'topic' || caller.topicId === null) {
      return Promise.reject(new PlanToolError(
        PLAN_TOOL_ERROR_CODES.taskNotAssigned,
        `cowork_task_report needs the topic bound to this session; session ${caller.sessionId} has none`,
      ))
    }
    return runtime.report({ topicId: caller.topicId, sessionId: caller.sessionId }, params)
  }

  const liveMessageTarget = async (taskId: string) => {
    const snapshot = await runtime.store.snapshot()
    const task = snapshot.tasks.get(taskId)
    if (task === undefined) {
      throw new PlanToolError(PLAN_TOOL_ERROR_CODES.taskNotFound, `任务不存在：${taskId}`)
    }
    const assignment = [...snapshot.assignments.values()].find(
      (candidate) => candidate.taskId === task.taskId
        && candidate.state !== 'released'
        && candidate.sessionId !== null
        && candidate.topicId !== null,
    )
    if (assignment === undefined || assignment.sessionId === null || assignment.topicId === null) {
      throw new PlanToolError(PLAN_TOOL_ERROR_CODES.noLiveSession, `任务 ${task.taskId} 没有在跑的主题会话`)
    }
    return {
      task,
      plan: snapshot.plans.get(task.planId),
      sessionId: assignment.sessionId,
      topicId: assignment.topicId,
    }
  }

  const withdrawQueuedMessages = async (sessionId: SessionId, at: string): Promise<number> => {
    let retracted = 0
    for (const [priorId, prior] of [...delivered]) {
      if (prior.sessionId !== sessionId || prior.mode !== 'queue') continue
      const withdrawn = await runtime.ports.sessions.retract({
        sessionId: prior.sessionId,
        hostMessageId: prior.hostMessageId,
      }).catch(() => false)
      if (!withdrawn) continue
      retracted += 1
      delivered.delete(priorId)
      await appendEvents([{
        at,
        projectId: runtime.projectId,
        type: 'message.retracted',
        actor: 'master',
        payload: { msgId: priorId, sessionId: prior.sessionId },
      }])
    }
    return retracted
  }

  const deliverMessage = async (
    sessionId: SessionId,
    msgId: MessageId,
    body: string,
    mode: 'queue' | 'steer',
    at: string,
    retracted: number,
  ): Promise<CoworkMessageResult> => {
    try {
      const hostMessageId = await runtime.ports.sessions.prompt({ sessionId, text: body, mode })
      delivered.set(msgId, { sessionId, hostMessageId, mode })
      await appendEvents([{
        at,
        projectId: runtime.projectId,
        type: 'message.delivered',
        actor: 'master',
        payload: { msgId, sessionId, mode },
      }])
      return { ok: true, msgId, delivery: retracted > 0 ? 'retracted' : mode }
    } catch {
      return { ok: false, msgId, delivery: 'failed' }
    }
  }

  const message = async (caller: ToolCaller, params: CoworkMessageParams): Promise<CoworkMessageResult> => {
    if (caller.role !== 'master') {
      throw new PlanToolError(PLAN_TOOL_ERROR_CODES.invalidArgs, 'cowork_message is a master command')
    }
    const body = messageBody(params)
    const target = await liveMessageTarget(params.taskId)
    const now = runtime.ports.clock.now()
    const msgId = newId()
    const envelope: Message = {
      msgId,
      from: { role: 'master' },
      to: { role: 'topic', topicId: target.topicId, sessionId: target.sessionId },
      kind: params.kind,
      taskId: target.task.taskId,
      planRev: target.plan?.rev ?? null,
      priority: params.priority ?? 'normal',
      needsReply: false,
      body,
      refs: [],
      dedupeKey: null,
      createdAt: now,
    }
    const classified = classifyMessage(envelope, {
      autonomy: target.plan?.autonomy ?? 'manual',
      highRiskMerge: false,
      crossTopicConflict: false,
    })
    const mode = classified.kind === 'deliver' ? classified.mode : 'queue'
    await appendEvents([{
      at: now,
      projectId: runtime.projectId,
      type: 'message.posted',
      actor: 'master',
      payload: { message: envelope },
    }])
    const retracted = params.kind === 'cancel' ? await withdrawQueuedMessages(target.sessionId, now) : 0
    return deliverMessage(target.sessionId, msgId, body, mode, now, retracted)
  }

  const document = async (caller: ToolCaller, params: CoworkDocumentParams): Promise<CoworkDocumentResult> => {
    const commands = createDocumentCommands({
      projectId: runtime.projectId,
      ports: runtime.ports,
      newThreadId: newId,
      newCommentId: newId,
      newSuggestionId: newId,
      resolveSession: resolveDocumentSession.bind(undefined, runtime),
    })
    const events = await runtime.ports.events.read()
    const documents = projectDocuments(EMPTY_DOCUMENTS, events)
    const plans = await runtime.store.snapshot()
    return handleDocumentTool(caller, params, {
      commands,
      documents: () => Promise.resolve(documents),
      plans: () => Promise.resolve(plans),
    })
  }

  return { plan, planSubmit, taskReport, message, document, topicIdForSession }
}
