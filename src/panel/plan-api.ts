/**
 * Plan, memory, notification and stream routes for the V0.7 panel (L10).
 *
 * `PanelRoutes` is the frozen route table; this module maps each route onto the
 * L4/L5 domain commands and the L7 runtime over the shared context built by
 * `plan-api-context.ts`. Every request passes the same-origin fence, the host
 * authenticated-connection check and the project membership check before any
 * state is read; the router owns the error envelope and status mapping.
 *
 * The document/studio/attachment routes live in `document-api.ts` and join the
 * same table. The one prefix handler owns all routes because the protocol
 * paths carry `:params` and the host's exact-Fetch registry cannot express
 * them.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  PROTOCOL_VERSION,
  type InboxItemId,
  type IsoTime,
  type PlanId,
  type PolicyCheck,
  type RunParams,
} from '../protocol/index.js'
import {
  InterjectionError,
  PatchCommandError,
  createPatchCommands,
  effectiveRunParams,
  notificationsView,
  planTimeline,
  projectRunParamsDefaults,
  runtimeView,
} from '../domains/plan/index.js'
import {
  EMPTY_DOCUMENTS,
  activityEntries,
  generatedDocList,
  generatedDocView,
  projectDocuments,
  projectMemoryView,
} from '../domains/document/index.js'
import type { PlanRuntime } from '../platform/plan-runtime.js'
import { documentRoutes } from './document-api.js'
import {
  createPlanPanelApiContext,
  type PlanPanelApiContext,
  type PlanPanelApiOptions,
  type PlanRequestGate,
  type PlanRouteHandler,
  type PlanRouteSpec,
} from './plan-api-context.js'
import { handlePlanEvents } from './plan-sse.js'
import { ACTIVITY_DEFAULT_LIMIT, ACTIVITY_MAX_LIMIT } from './api-contract.js'
import { PLAN_PANEL_PREFIX } from './plan-contract.js'
import type { PlanSessionListing } from './plan-auth.js'
import {
  PlanApiError,
  assertPlanSameOrigin,
  isRecord,
  matchRoutePattern,
  optionalNonNegativeInteger,
  optionalPositiveInteger,
  readPlanJsonBody,
  requestUrl,
  requireBodySession,
  requireBodyString,
  requireQuery,
  sendJson,
  sendPlanError,
} from './plan-route-kit.js'

/** Upper bound for the notification list query. */
const NOTIFICATIONS_MAX_LIMIT = 200

/** Whether a body field is a finite non-negative integer. */
function requireNonNegativeInteger(body: Record<string, unknown>, name: string): number {
  const value = body[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PlanApiError('request/invalid-body', `字段 ${name} 必须是非负整数`)
  }
  return value
}

/** Require an optional string body field; absent is `undefined`, any other type is rejected. */
function optionalBodyString(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new PlanApiError('request/invalid-body', `字段 ${name} 必须是字符串`)
  return value
}

/** Require a nullable string body field that must be present. */
function nullableBodyString(body: Record<string, unknown>, name: string): string | null {
  if (!(name in body)) throw new PlanApiError('request/invalid-body', `缺少字段 ${name}`)
  const value = body[name]
  if (value === null) return null
  if (typeof value !== 'string') throw new PlanApiError('request/invalid-body', `字段 ${name} 必须是字符串或 null`)
  return value
}

/** Require the `runParams` patch object of a run-params write. */
function requireRunParamsPatch(body: Record<string, unknown>): Partial<RunParams> {
  const value = body.runParams
  if (!isRecord(value)) throw new PlanApiError('request/invalid-body', '缺少字段 runParams')
  return value as Partial<RunParams>
}

/** Read one optional ISO time query parameter. */
function optionalIsoQuery(url: URL, name: string): IsoTime | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') return undefined
  if (Number.isNaN(Date.parse(raw))) {
    throw new PlanApiError('request/invalid-query', `${name} 必须是合法的时间`)
  }
  return raw
}

/** Read and authenticate the session of a GET route. */
async function sessionOfQuery(url: URL, context: PlanPanelApiContext): Promise<string> {
  const sessionId = requireQuery(url, 'sessionId', 'request/session-required')
  await context.auth.assertMember(sessionId)
  return sessionId
}

/** Parse a JSON body and authenticate its session. */
async function bodySessionOf(
  request: IncomingMessage,
  context: PlanPanelApiContext,
): Promise<Record<string, unknown>> {
  const payload = await readPlanJsonBody(request)
  await context.auth.assertMember(requireBodySession(payload))
  return payload
}

/** `GET /snapshot`: the first-screen projection plus the effective run params. */
async function handleSnapshot(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const projection = await context.runtime.store.snapshot()
  const plans = [...projection.plans.values()]
  const effectivePlan = [...plans].sort((left, right) => (
    Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.planId.localeCompare(right.planId)
  ))[0]
  const defaults = projectRunParamsDefaults(projection.projectRunParams)
  sendJson(response, 200, {
    protocolVersion: PROTOCOL_VERSION,
    projectId: context.projectId,
    seq: projection.seq,
    plans,
    features: [...projection.features.values()],
    tasks: [...projection.tasks.values()],
    assignments: [...projection.assignments.values()],
    inbox: [...projection.inbox.values()],
    runParams: effectivePlan === undefined ? defaults : effectiveRunParams(defaults, effectivePlan).params,
    patchProposals: [...projection.proposals.values()].sort(
      (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt),
    ),
    suspensions: projection.suspensions,
    projectRunParams: projection.projectRunParams,
  })
}

/** `GET /plans/:planId`: one plan and its features and tasks. */
async function handlePlan(
  _request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const planId = params.planId ?? ''
  const projection = await context.runtime.store.snapshot()
  const plan = projection.plans.get(planId)
  if (plan === undefined) throw new PlanApiError('unknown_plan', `计划不存在：${planId}`)
  sendJson(response, 200, {
    plan,
    features: [...projection.features.values()].filter((feature) => feature.planId === planId),
    tasks: [...projection.tasks.values()].filter((task) => task.planId === planId),
  })
}

/** `GET /activity`: the activity stream, newest first, with optional cursor and limit. */
async function handleActivity(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const before = optionalNonNegativeInteger(url, 'before')
  const limit = optionalPositiveInteger(url, 'limit', ACTIVITY_MAX_LIMIT) ?? ACTIVITY_DEFAULT_LIMIT
  const [events, projection] = await Promise.all([
    context.runtime.ports.events.read(),
    context.runtime.store.snapshot(),
  ])
  const entries = activityEntries(events, {
    plans: projection,
    documents: projectDocuments(EMPTY_DOCUMENTS, events),
  })
  const filtered = before === undefined ? entries : entries.filter((entry) => entry.seq < before)
  sendJson(response, 200, { entries: filtered.slice(0, limit) })
}

/** `POST /inbox/:itemId/resolve`: apply the chosen action, resolving a patch proposal when asked. */
async function handleResolveInbox(
  request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await bodySessionOf(request, context)
  const itemId = params.itemId ?? ''
  const actionId = requireBodyString(payload, 'actionId')
  const note = optionalBodyString(payload, 'note')
  if (actionId === 'apply_patch' || actionId === 'reject_patch') {
    await resolvePatchInbox(context, itemId, actionId, note ?? '')
  } else {
    await context.runtime.resolveInbox({
      itemId: itemId as InboxItemId,
      actionId,
      ...(note === undefined ? {} : { note }),
    })
  }
  sendJson(response, 200, { ok: true })
}

/** Resolve the proposal behind one replan inbox item (L4 patch commands). */
async function resolvePatchInbox(
  context: PlanPanelApiContext,
  itemId: string,
  actionId: 'apply_patch' | 'reject_patch',
  note: string,
): Promise<void> {
  const projection = await context.runtime.store.snapshot()
  const item = projection.inbox.get(itemId)
  if (item === undefined) throw new PlanApiError('unknown_item', `收件箱条目不存在：${itemId}`)
  if (item.resolvedAt !== null) throw new PlanApiError('already_resolved', `收件箱条目已关闭：${itemId}`)
  const proposal = [...projection.proposals.values()].find((candidate) => candidate.inboxItemId === itemId)
  if (proposal === undefined) throw new PlanApiError('unknown_action', `条目 ${itemId} 没有待处理的补丁提案`)
  const commands = createPatchCommands({
    projectId: context.projectId,
    ports: context.runtime.ports,
    pathExists: (path) => existsSync(join(context.repoPath, path)),
    newProposalId: () => `proposal-${context.newId()}`,
    newInboxItemId: () => `inbox-${context.newId()}`,
  })
  try {
    await commands.resolveProposal(proposal.proposalId, actionId === 'apply_patch' ? 'apply' : 'reject', note)
  } catch (error) {
    if (error instanceof PatchCommandError) {
      throw new PlanApiError(
        error.code === 'unknown_proposal' ? 'unknown_item' : 'already_resolved',
        error.message,
      )
    }
    throw error
  }
}

/** `POST /run-params/defaults`: replace the project-level defaults. */
async function handleRunParamDefaults(
  request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await bodySessionOf(request, context)
  const runParams = requireRunParamsPatch(payload)
  const result = await context.runParams.setProjectDefaults(runParams)
  sendJson(response, 200, { ok: result.ok, issues: result.issues })
}

/** `POST /plans/:planId/run-params`: set one plan's overrides. */
async function handlePlanRunParams(
  request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await bodySessionOf(request, context)
  const runParams = requireRunParamsPatch(payload)
  const planId = params.planId ?? ''
  const result = await context.runParams.setRunParams(planId, runParams)
  // The frozen response type names `{ok, rev}`; the domain also returns the
  // validation `issues` the panel must show under the offending rows, and its
  // `rev` is null when the patch is rejected. Both are passed through as-is.
  sendJson(response, 200, { ok: result.ok, rev: result.rev, issues: result.issues })
}

/** `GET /runtime`: the topic/session runtime view. */
async function handleRuntime(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const [projection, topics, sessions, events] = await Promise.all([
    context.runtime.store.snapshot(),
    context.runtime.topics.list(),
    context.runtime.ports.sessions.listSessions(),
    context.runtime.ports.events.read(),
  ])
  sendJson(response, 200, runtimeView({
    now: context.runtime.ports.clock.now(),
    projection,
    topics,
    sessions,
    events,
  }))
}

/** `GET /plans/:planId/timeline`: spans, rotations, token buckets and lanes. */
async function handleTimeline(
  _request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const planId = params.planId ?? ''
  const from = optionalIsoQuery(url, 'from')
  const to = optionalIsoQuery(url, 'to')
  const bucketMinutes = optionalPositiveInteger(url, 'bucketMinutes')
  const [projection, events] = await Promise.all([
    context.runtime.store.snapshot(),
    context.runtime.ports.events.read(),
  ])
  const plan = projection.plans.get(planId)
  if (plan === undefined) throw new PlanApiError('unknown_plan', `计划不存在：${planId}`)
  const window = {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(bucketMinutes === undefined ? {} : { bucketMinutes }),
  }
  sendJson(response, 200, planTimeline({
    now: context.runtime.ports.clock.now(),
    plan,
    features: [...projection.features.values()],
    tasks: [...projection.tasks.values()],
    assignments: [...projection.assignments.values()],
    events,
    ...(from === undefined && to === undefined && bucketMinutes === undefined ? {} : { window }),
  }))
}

/** `POST /plans/:planId/deadline`: set or clear the deadline. */
async function handleDeadline(
  request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await bodySessionOf(request, context)
  const deadline = nullableBodyString(payload, 'deadline')
  const result = await context.deadline.setDeadline(params.planId ?? '', deadline)
  sendJson(response, 200, result)
}

/** `GET /memory`: project memory view. */
async function handleMemory(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const [projection, events] = await Promise.all([
    context.runtime.store.snapshot(),
    context.runtime.ports.events.read(),
  ])
  sendJson(response, 200, projectMemoryView({
    now: context.runtime.ports.clock.now(),
    projection,
    events,
  }))
}

/** Parse an optional policy check body field. */
function optionalPolicyCheck(value: unknown): PolicyCheck | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.kind !== 'string') {
    throw new PlanApiError('request/invalid-body', '字段 check 必须是规则检查对象')
  }
  return value as unknown as PolicyCheck
}

/** Parse an optional string array body field. */
function optionalStringArray(value: unknown, name: string): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new PlanApiError('request/invalid-body', `字段 ${name} 必须是字符串数组`)
  }
  return value as readonly string[]
}

/** `POST /memory/policies`: add one policy (panel source). */
async function handleAddPolicy(
  request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await bodySessionOf(request, context)
  const text = requireBodyString(payload, 'text')
  const check = optionalPolicyCheck(payload.check)
  const enforcedBy = payload.enforcedBy === undefined
    ? undefined
    : payload.enforcedBy === null ? null : optionalBodyString(payload, 'enforcedBy')
  const planId = payload.planId === undefined ? undefined : requireBodyString(payload, 'planId')
  const result = await context.memory.addPolicy({
    text,
    ...(planId === undefined ? {} : { planId: planId as PlanId }),
    ...(enforcedBy === undefined ? {} : { enforcedBy }),
    ...(check === undefined ? {} : { check }),
  })
  sendJson(response, 200, result)
}

/** `POST /memory/policies/:policyId/remove`. */
async function handleRemovePolicy(
  request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await bodySessionOf(request, context)
  const result = await context.memory.removePolicy(params.policyId ?? '')
  sendJson(response, 200, { ok: result.ok })
}

/** `POST /memory/conventions`: add one project convention. */
async function handleAddConvention(
  request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await bodySessionOf(request, context)
  const text = requireBodyString(payload, 'text')
  const paths = optionalStringArray(payload.paths, 'paths')
  const topicId = payload.topicId === undefined
    ? undefined
    : payload.topicId === null ? null : requireBodyString(payload, 'topicId')
  const result = await context.memory.addConvention({
    text,
    ...(paths === undefined ? {} : { paths }),
    ...(topicId === undefined ? {} : { topicId }),
  })
  sendJson(response, 200, result)
}

/** `POST /memory/conventions/:conventionId/remove`. */
async function handleRemoveConvention(
  request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await bodySessionOf(request, context)
  const result = await context.memory.removeConvention(params.conventionId ?? '')
  sendJson(response, 200, { ok: result.ok })
}

/** `GET /notifications`: the notification stream, newest first. */
async function handleNotifications(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const limit = optionalPositiveInteger(url, 'limit', NOTIFICATIONS_MAX_LIMIT)
  const [events, projection, topics] = await Promise.all([
    context.runtime.ports.events.read(),
    context.runtime.store.snapshot(),
    context.runtime.topics.list(),
  ])
  sendJson(response, 200, notificationsView({
    events,
    projection,
    topics,
    ...(limit === undefined ? {} : { limit }),
  }))
}

/** `POST /notifications/read`: mark notifications up to one seq as read. */
async function handleNotificationsRead(
  request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  const payload = await bodySessionOf(request, context)
  const upToSeq = requireNonNegativeInteger(payload, 'upToSeq')
  const result = await context.notifications.markRead(upToSeq)
  sendJson(response, 200, result)
}

/** `GET /generated-docs`: generated read-only document summaries. */
async function handleGeneratedDocs(
  _request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const planId = url.searchParams.get('planId')
  const taskId = url.searchParams.get('taskId')
  const kind = url.searchParams.get('kind')
  const [projection, events] = await Promise.all([
    context.runtime.store.snapshot(),
    context.runtime.ports.events.read(),
  ])
  const docs = generatedDocList({
    projection: {
      plans: projection.plans,
      features: projection.features,
      tasks: projection.tasks,
      proposals: projection.proposals,
    },
    events,
  }).filter((doc) => (
    (planId === null || planId === '' || doc.planId === planId)
    && (taskId === null || taskId === '' || doc.taskId === taskId)
    && (kind === null || kind === '' || doc.kind === kind)
  ))
  sendJson(response, 200, { docs })
}

/** `GET /generated-docs/:docId`: one generated document's full body. */
async function handleGeneratedDoc(
  _request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await sessionOfQuery(url, context)
  const docId = params.docId ?? ''
  const [projection, events] = await Promise.all([
    context.runtime.store.snapshot(),
    context.runtime.ports.events.read(),
  ])
  const view = generatedDocView(docId, {
    projection: {
      plans: projection.plans,
      features: projection.features,
      tasks: projection.tasks,
      proposals: projection.proposals,
    },
    events,
  })
  if (view === null) throw new PlanApiError('doc_not_found', `文档不存在：${docId}`)
  sendJson(response, 200, view)
}

/** `POST /interjections/:interjectionId/revoke`: revoke a still-revocable interjection. */
async function handleRevokeInterjection(
  request: IncomingMessage,
  response: ServerResponse,
  params: Readonly<Record<string, string>>,
  _url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await bodySessionOf(request, context)
  try {
    await context.interjections.revoke(params.interjectionId ?? '')
  } catch (error) {
    if (error instanceof InterjectionError
      && (error.code === 'unknown' || error.code === 'already_revoked' || error.code === 'not_revocable')) {
      throw new PlanApiError(error.code, error.message)
    }
    throw error
  }
  sendJson(response, 200, { ok: true })
}

/** `GET /events`: the project event stream. */
async function handleEvents(
  request: IncomingMessage,
  response: ServerResponse,
  _params: Readonly<Record<string, string>>,
  url: URL,
  context: PlanPanelApiContext,
): Promise<void> {
  await handlePlanEvents(request, response, url, context)
}

/** Build one bound route entry around a context. */
function routeOf(
  method: 'GET' | 'POST',
  pattern: string,
  context: PlanPanelApiContext,
  handler: PlanRouteHandler,
): PlanRouteSpec {
  return {
    method,
    pattern,
    handler: (request, response, params, url) => handler(request, response, params, url, context),
  }
}

/** Every plan/document route, in registration order. */
function planPanelRoutes(context: PlanPanelApiContext): PlanRouteSpec[] {
  return [
    routeOf('GET', '/snapshot', context, handleSnapshot),
    routeOf('GET', '/plans/:planId', context, handlePlan),
    routeOf('GET', '/activity', context, handleActivity),
    routeOf('POST', '/inbox/:itemId/resolve', context, handleResolveInbox),
    routeOf('POST', '/run-params/defaults', context, handleRunParamDefaults),
    routeOf('POST', '/plans/:planId/run-params', context, handlePlanRunParams),
    routeOf('GET', '/runtime', context, handleRuntime),
    routeOf('GET', '/plans/:planId/timeline', context, handleTimeline),
    routeOf('POST', '/plans/:planId/deadline', context, handleDeadline),
    routeOf('GET', '/memory', context, handleMemory),
    routeOf('POST', '/memory/policies', context, handleAddPolicy),
    routeOf('POST', '/memory/policies/:policyId/remove', context, handleRemovePolicy),
    routeOf('POST', '/memory/conventions', context, handleAddConvention),
    routeOf('POST', '/memory/conventions/:conventionId/remove', context, handleRemoveConvention),
    routeOf('GET', '/notifications', context, handleNotifications),
    routeOf('POST', '/notifications/read', context, handleNotificationsRead),
    routeOf('GET', '/generated-docs', context, handleGeneratedDocs),
    routeOf('GET', '/generated-docs/:docId', context, handleGeneratedDoc),
    routeOf('POST', '/interjections/:interjectionId/revoke', context, handleRevokeInterjection),
    routeOf('GET', '/events', context, handleEvents),
    ...documentRoutes(),
  ]
}

/**
 * The host-authenticated request check; absent host admission fails closed.
 * DSH 0.4 routes by default through `webServer`'s required admission and pass
 * the admitted peer as the handler's trailing argument; older hosts expose
 * `connection.requestRejection` instead.
 */
function hostRejection(request: IncomingMessage, context: PlanPanelApiContext, peer?: unknown): PlanApiError | null {
  if (context.requestRejection !== undefined) {
    const rejection = context.requestRejection(request)
    if (rejection === undefined) return null
    return rejection === 401
      ? new PlanApiError('request/unauthenticated', '请求未认证')
      : new PlanApiError('request/forbidden', `宿主拒绝了请求（${String(rejection)}）`)
  }
  if (peer !== undefined && peer !== null) return null
  return new PlanApiError('request/unauthenticated', '宿主连接服务未提供认证检查')
}

/** Dispatch one request through the same-origin fence, host auth and route table. */
async function dispatch(
  request: IncomingMessage,
  response: ServerResponse,
  context: PlanPanelApiContext,
  routes: readonly PlanRouteSpec[],
  peer?: unknown,
): Promise<void> {
  try {
    assertPlanSameOrigin(request)
    const rejection = hostRejection(request, context, peer)
    if (rejection !== null) throw rejection
    const url = requestUrl(request)
    const pathname = url.pathname
    if (!pathname.startsWith(`${PLAN_PANEL_PREFIX}/`)) {
      throw new PlanApiError('request/not-found', `路由不存在：${pathname}`)
    }
    const relative = pathname.slice(PLAN_PANEL_PREFIX.length)
    const method = (request.method ?? '').toUpperCase()
    let pathMatched = false
    for (const route of routes) {
      const params = matchRoutePattern(route.pattern, relative)
      if (params === null) continue
      pathMatched = true
      if (route.method !== method) continue
      await route.handler(request, response, params, url, context)
      return
    }
    if (pathMatched) {
      throw new PlanApiError('request/method-not-allowed', `路由 ${relative} 不支持方法 ${method}`)
    }
    throw new PlanApiError('request/not-found', `路由不存在：${relative}`)
  } catch (error) {
    sendPlanErrorSafely(response, error, context)
  }
}

/** Log unexpected failures and let the shared envelope own the response. */
function sendPlanErrorSafely(response: ServerResponse, error: unknown, context: PlanPanelApiContext): void {
  if (!(error instanceof PlanApiError)) {
    context.log(`plan panel: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
  sendPlanError(response, error)
}

/** The host webserver registration shape this module needs. */
interface PlanPanelRouteHost {
  register(route: {
    readonly kind: 'prefix'
    readonly path: string
    readonly handler: (request: IncomingMessage, response: ServerResponse, peer?: unknown) => void | Promise<void>
  }): () => void
}

/** Create the Node request handler over one assembled panel context. */
export function createPlanPanelHandler(
  options: PlanPanelApiOptions,
): (request: IncomingMessage, response: ServerResponse, peer?: unknown) => Promise<void> {
  const context = createPlanPanelApiContext(options)
  const routes = planPanelRoutes(context)
  return (request, response, peer) => dispatch(request, response, context, routes, peer)
}

/** Register the single `/api/cowork` prefix route on the host webserver. */
export function registerPlanPanelApi(
  webServer: PlanPanelRouteHost,
  options: PlanPanelApiOptions,
): () => void {
  const handler = createPlanPanelHandler(options)
  return webServer.register({ kind: 'prefix', path: PLAN_PANEL_PREFIX, handler })
}

/** The host context slice the panel wiring reads (Cordis-shaped, structural). */
export interface PlanPanelWiringContext {
  get?: (name: string) => unknown
  effect: (callback: () => unknown, label: string) => unknown
  webServer?: PlanPanelRouteHost
  logger?: { warn?: (message: string) => void }
  sessionController?: { list(): Promise<unknown> }
}

/**
 * Wire the plan panel routes onto the host webserver when the plan runtime
 * service is present. The caller invokes this only while `Config.superAgent`
 * is on; the service itself is provided by `mountPlanRuntime`. The returned
 * registration rides the fiber effect so unloading leaves no route behind.
 */
export function wirePlanPanel(host: unknown, providedRuntime?: PlanRuntime): void {
  const ctx = host as PlanPanelWiringContext
  ctx.effect(() => {
    const get = ctx.get
    const runtime = providedRuntime ?? (typeof get === 'function' ? get.call(ctx, 'coworkPlanRuntime') as PlanRuntime | undefined : undefined)
    if (runtime === undefined) return () => {}
    const webServer = ctx.webServer
    if (webServer === undefined || typeof webServer.register !== 'function') {
      ctx.logger?.warn?.('[dsh-cowork] host exposes no webServer; plan panel routes not mounted')
      return () => {}
    }
    const connection = typeof get === 'function' ? get.call(ctx, 'connection') as PlanRequestGate | undefined : undefined
    const sessions = ctx.sessionController
    return registerPlanPanelApi(webServer, {
      runtime,
      listSessions: () => {
        if (sessions === undefined) return Promise.resolve({ items: [] })
        return sessions.list() as Promise<PlanSessionListing>
      },
      ...(connection === undefined ? {} : { connection }),
      log: (message) => ctx.logger?.warn?.(`[dsh-cowork] ${message}`),
    })
  }, 'dsh-cowork: plan panel routes')
}
