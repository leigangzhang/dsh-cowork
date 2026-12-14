/**
 * Shared state and domain commands behind the V0.7 plan/document routes.
 *
 * The panel layer owns HTTP only: every mutation runs through the L4/L5 domain
 * commands over the L6 file-backed event log and the L7 publisher/runtime. The
 * context is created once per mounted route set; its disposer is owned by the
 * plugin fiber that registered the routes.
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Document, ProjectId, SessionId } from '../protocol/index.js'
import type { PlanRuntime } from '../platform/plan-runtime.js'
import {
  createDeadlineCommand,
  createInboxResolver,
  createInterjections,
  createNotificationCommands,
  createRunParamsCommand,
  type InboxResolver,
  type Interjections,
} from '../domains/plan/index.js'
import {
  createDocumentCommands,
  createExportCommand,
  createMemoryCommands,
  createStudioCommands,
  type DocumentCommands,
  type ExportCommand,
  type MemoryCommands,
  type StudioCommands,
} from '../domains/document/index.js'
import { PlanAttachmentStore } from '../store/plan-attachments.js'
import { createPlanMemberAuth, type PlanMemberAuth, type PlanSessionListing } from './plan-auth.js'
import { PANEL_HEARTBEAT_SECONDS } from '../protocol/index.js'
import type { RouteParams } from './plan-route-kit.js'

/** How many missed events one SSE reconnect may replay before asking for a new snapshot. */
export const PLAN_SSE_REPLAY_LIMIT = 200

/** Host-auth rejection probe the real connection service exposes (applied to Node requests). */
export interface PlanRequestGate {
  requestRejection?(request: IncomingMessage): number | undefined
}

/** Everything the plugin entry hands to the panel route assembly. */
export interface PlanPanelApiOptions {
  readonly runtime: PlanRuntime
  /** Host session listing used only to locate the caller's project. */
  readonly listSessions: () => Promise<PlanSessionListing>
  /** Host connection service; its `requestRejection` authenticates every request. */
  readonly connection?: PlanRequestGate
  readonly log?: (message: string) => void
  readonly newId?: () => string
  readonly heartbeatMs?: number
  readonly replayLimit?: number
  readonly listSessionsTimeoutMs?: number
  readonly attachments?: PlanAttachmentStore
  /** Deterministic heartbeat scheduler for tests; defaults to one unref'd interval per connection. */
  readonly scheduleHeartbeat?: (callback: () => void, ms: number) => () => void
}

/** The live context every route handler reads. */
export interface PlanPanelApiContext {
  readonly runtime: PlanRuntime
  readonly repoPath: string
  readonly projectId: ProjectId
  readonly auth: PlanMemberAuth
  readonly attachments: PlanAttachmentStore
  readonly requestRejection?: (request: IncomingMessage) => number | undefined
  readonly newId: () => string
  readonly log: (message: string) => void
  readonly heartbeatMs: number
  readonly replayLimit: number
  readonly scheduleHeartbeat: (callback: () => void, ms: number) => () => void
  readonly studio: StudioCommands
  readonly exporter: ExportCommand
  readonly memory: MemoryCommands
  readonly runParams: ReturnType<typeof createRunParamsCommand>
  readonly notifications: ReturnType<typeof createNotificationCommands>
  readonly interjections: Interjections
  readonly inbox: InboxResolver
  readonly deadline: ReturnType<typeof createDeadlineCommand>
  /** The topic session that should receive "let the topic change this document". */
  readonly resolveDocumentSession: (item: Document) => Promise<SessionId | null>
  /** Build a document command set; `newCommentId` lets a route pre-allocate the comment id for attachments. */
  readonly createDocuments: (newCommentId?: () => string) => DocumentCommands
}

/** Pick the newest assignment session for a document's task (live assignments first). */
async function resolveDocumentSessionOf(
  runtime: PlanRuntime,
  item: Document,
): Promise<SessionId | null> {
  const projection = await runtime.store.snapshot()
  const candidates = [...projection.assignments.values()].filter(
    (assignment) => assignment.taskId === item.taskId && assignment.sessionId !== null,
  )
  const live = candidates.filter((assignment) => assignment.state !== 'released')
  const pool = live.length > 0 ? live : candidates
  pool.sort((left, right) => {
    const leftAt = Date.parse(left.dispatchedAt ?? left.reservedAt)
    const rightAt = Date.parse(right.dispatchedAt ?? right.reservedAt)
    return leftAt - rightAt || left.assignmentId.localeCompare(right.assignmentId)
  })
  return pool.at(-1)?.sessionId ?? null
}

/** Build the shared context once when the routes are mounted. */
export function createPlanPanelApiContext(options: PlanPanelApiOptions): PlanPanelApiContext {
  const runtime = options.runtime
  const newId = options.newId ?? (() => randomUUID())
  const log = options.log ?? (() => {})
  const requestRejection = options.connection?.requestRejection?.bind(options.connection)
  const heartbeatMs = options.heartbeatMs ?? PANEL_HEARTBEAT_SECONDS * 1000
  const scheduleHeartbeat = options.scheduleHeartbeat ?? ((callback: () => void, ms: number): (() => void) => {
    const timer = setInterval(callback, ms)
    timer.unref?.()
    return () => clearInterval(timer)
  })
  const repoPath = runtime.repoPath
  const auth = createPlanMemberAuth({
    repoPath,
    listSessions: options.listSessions,
    ...(options.listSessionsTimeoutMs === undefined ? {} : { listSessionsTimeoutMs: options.listSessionsTimeoutMs }),
  })
  const attachments = options.attachments ?? new PlanAttachmentStore({
    repoPath,
    clock: () => new Date(runtime.ports.clock.now()),
  })
  const resolveDocumentSession = (item: Document): Promise<SessionId | null> =>
    resolveDocumentSessionOf(runtime, item)
  const documentIds = {
    newThreadId: () => `thread-${newId()}`,
    newCommentId: () => `comment-${newId()}`,
    newSuggestionId: () => `suggestion-${newId()}`,
    resolveSession: resolveDocumentSession,
  }
  const createDocuments = (newCommentId?: () => string): DocumentCommands => createDocumentCommands({
    projectId: runtime.projectId,
    ports: runtime.ports,
    ...documentIds,
    ...(newCommentId === undefined ? {} : { newCommentId }),
  })
  const inbox = createInboxResolver({ projectId: runtime.projectId, ports: runtime.ports, store: runtime.store })
  return {
    runtime,
    repoPath,
    projectId: runtime.projectId,
    auth,
    attachments,
    ...(requestRejection === undefined ? {} : { requestRejection }),
    newId,
    log,
    heartbeatMs,
    replayLimit: options.replayLimit ?? PLAN_SSE_REPLAY_LIMIT,
    scheduleHeartbeat,
    studio: createStudioCommands({ projectId: runtime.projectId, ports: runtime.ports, newAssetId: () => `asset-${newId()}` }),
    exporter: createExportCommand({ projectId: runtime.projectId, ports: runtime.ports, newAssetId: () => `asset-${newId()}` }),
    memory: createMemoryCommands({
      projectId: runtime.projectId,
      ports: runtime.ports,
      store: runtime.store,
      newPolicyId: () => `policy-${newId()}`,
      newConventionId: () => `convention-${newId()}`,
    }),
    runParams: createRunParamsCommand({ projectId: runtime.projectId, ports: runtime.ports, store: runtime.store, log }),
    notifications: createNotificationCommands({ projectId: runtime.projectId, ports: runtime.ports }),
    interjections: createInterjections({
      projectId: runtime.projectId,
      ports: runtime.ports,
      store: runtime.store,
      newInterjectionId: () => `interjection-${newId()}`,
      newPolicyId: () => `policy-${newId()}`,
    }),
    inbox,
    deadline: createDeadlineCommand({ projectId: runtime.projectId, ports: runtime.ports, store: runtime.store }),
    resolveDocumentSession,
    createDocuments,
  }
}


/** One route handler after path matching; the router owns the error envelope. */
export type PlanRouteHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  params: RouteParams,
  url: URL,
  context: PlanPanelApiContext,
) => Promise<void> | void

/** One route pattern in the V0.7 panel table. */
export interface PlanRouteSpec {
  readonly method: 'GET' | 'POST'
  readonly pattern: string
  readonly handler: PlanRouteHandler
}
