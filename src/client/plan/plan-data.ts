/**
 * Wire reads and the local projection the plan page renders from.
 *
 * The browser half only talks to the frozen `PanelRoutes` prefix
 * (`/api/cowork`): the snapshot gives the projection, the runtime route gives
 * the live topic/health view, and the timeline route gives the gantt intervals.
 * Every response is validated as untrusted JSON before it reaches a view.
 */
import {
  DEFAULT_RUN_PARAMS,
  type ActivityEntry,
  type NotificationEntry,
  type NotificationsView,
  type PanelSnapshot,
  type Plan,
  type PlanId,
  type PlanTimeline,
  type ProjectMemoryView,
  type RunParams,
  type RuntimeView,
  type StudioEntry,
} from '../../protocol/index.ts'
import type { RunParamIssue, SetRunParamsResult } from '../../domains/plan/run-params.ts'
import { PLAN_PANEL_PREFIX } from '../../panel/plan-contract.ts'
import { PanelApiError, panelApiPath } from '../api.ts'
import type { PlanViewProjection } from './plan-view-data.ts'

/** One read path under the plan panel prefix. */
function planUrl(path: string, query: Readonly<Record<string, string>> = {}): string {
  return panelApiPath(`${PLAN_PANEL_PREFIX}${path}`, query)
}

/** A response body that is not the JSON object the route promised. */
function invalidBody(path: string): PanelApiError {
  return new PanelApiError('internal', `计划接口返回了无法识别的内容：${path}`, path)
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is an array of records. */
function isRecordArray(value: unknown): value is readonly Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isRecord)
}

/** Read one JSON response and preserve the contract error envelope. */
async function readJson(response: Response, path: string): Promise<Record<string, unknown>> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw invalidBody(path)
  }
  if (!response.ok) {
    const record = isRecord(body) ? body : {}
    const error = isRecord(record.error) ? record.error : {}
    const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'unknown'
    const message = typeof error.message === 'string' ? error.message : `请求失败（${String(response.status)}）`
    throw new PanelApiError(code, message, path)
  }
  if (!isRecord(body)) throw invalidBody(path)
  return body
}

/** The GET request for one path, preserving the caller's abort signal. */
function getJson(path: string, signal: AbortSignal, query: Readonly<Record<string, string>> = {}): Promise<Response> {
  return fetch(planUrl(path, query), {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  })
}

/** Read `GET /snapshot` for one session. */
export async function fetchPlanSnapshot(sessionId: string, signal: AbortSignal): Promise<PanelSnapshot> {
  const path = `${PLAN_PANEL_PREFIX}/snapshot`
  const body = await readJson(await getJson('/snapshot', signal, { sessionId }), path)
  if (!isRecordArray(body.plans) || !isRecordArray(body.features) || !isRecordArray(body.tasks)
    || !isRecordArray(body.assignments) || !isRecordArray(body.inbox)
    || !isRecordArray(body.patchProposals) || !Array.isArray(body.suspensions)
    || !isRecord(body.projectRunParams) || typeof body.seq !== 'number') {
    throw invalidBody(path)
  }
  return body as unknown as PanelSnapshot
}

/** Read `GET /runtime` for one session. */
export async function fetchPlanRuntime(sessionId: string, signal: AbortSignal): Promise<RuntimeView> {
  const path = `${PLAN_PANEL_PREFIX}/runtime`
  const body = await readJson(await getJson('/runtime', signal, { sessionId }), path)
  if (!isRecordArray(body.topics) || !isRecord(body.health) || typeof body.seq !== 'number') {
    throw invalidBody(path)
  }
  return body as unknown as RuntimeView
}

/** Read `GET /memory` for one session. */
export async function fetchPlanMemory(sessionId: string, signal: AbortSignal): Promise<ProjectMemoryView> {
  const path = `${PLAN_PANEL_PREFIX}/memory`
  const body = await readJson(await getJson('/memory', signal, { sessionId }), path)
  if (!isRecordArray(body.rules) || !isRecordArray(body.runParamRules)
    || !isRecordArray(body.conventions) || !isRecordArray(body.planSummaries)) {
    throw invalidBody(path)
  }
  return body as unknown as ProjectMemoryView
}

/** Read `GET /notifications` for one session. */
export async function fetchPlanNotifications(sessionId: string, signal: AbortSignal): Promise<NotificationsView> {
  const path = `${PLAN_PANEL_PREFIX}/notifications`
  const body = await readJson(await getJson('/notifications', signal, { sessionId, limit: '200' }), path)
  if (!isRecordArray(body.entries) || typeof body.unread !== 'number' || typeof body.readUpToSeq !== 'number') {
    throw invalidBody(path)
  }
  return body as unknown as NotificationsView
}

/** Read `GET /activity` for one session (the panel-wide upper limit). */
export async function fetchPlanActivity(sessionId: string, signal: AbortSignal): Promise<readonly ActivityEntry[]> {
  const path = `${PLAN_PANEL_PREFIX}/activity`
  const body = await readJson(await getJson('/activity', signal, { sessionId, limit: '200' }), path)
  if (!isRecordArray(body.entries)) throw invalidBody(path)
  return body.entries as unknown as readonly ActivityEntry[]
}

/** Read `GET /studio` for one session; the memory page reads its decision entries. */
export async function fetchPlanStudio(sessionId: string, signal: AbortSignal): Promise<readonly StudioEntry[]> {
  const path = `${PLAN_PANEL_PREFIX}/studio`
  const body = await readJson(await getJson('/studio', signal, { sessionId }), path)
  if (!isRecordArray(body.entries)) throw invalidBody(path)
  return body.entries as unknown as readonly StudioEntry[]
}

/** Read `GET /plans/:planId/timeline` for one plan. */
export async function fetchPlanTimeline(sessionId: string, planId: PlanId, signal: AbortSignal): Promise<PlanTimeline> {
  const path = `${PLAN_PANEL_PREFIX}/plans/${encodeURIComponent(planId)}/timeline`
  const body = await readJson(
    await getJson(`/plans/${encodeURIComponent(planId)}/timeline`, signal, { sessionId }),
    path,
  )
  if (!Array.isArray(body.spans) || !Array.isArray(body.tokenBuckets) || !Array.isArray(body.lanes)) {
    throw invalidBody(path)
  }
  return body as unknown as PlanTimeline
}

/** One same-origin JSON write under the plan panel prefix. */
async function postPlan(path: string, body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const response = await fetch(`${PLAN_PANEL_PREFIX}${path}`, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return readJson(response, `${PLAN_PANEL_PREFIX}${path}`)
}

/** Read the validation issues a run-params write may return. */
function issuesOf(body: Readonly<Record<string, unknown>>): readonly RunParamIssue[] {
  if (!Array.isArray(body.issues)) return []
  return body.issues.filter(isRecord).map((issue) => ({
    field: typeof issue.field === 'string' ? issue.field : '',
    code: issue.code === 'out_of_range' ? 'out_of_range' : 'invalid',
  }))
}

/** Resolve one inbox item through its action id (patch preview approve / reject). */
export async function resolvePlanInbox(
  sessionId: string,
  itemId: string,
  actionId: string,
  note = '',
): Promise<void> {
  await postPlan(`/inbox/${encodeURIComponent(itemId)}/resolve`, { sessionId, actionId, note })
}

/** Write the project-level run-param defaults. */
export async function saveProjectRunDefaults(
  sessionId: string,
  runParams: Partial<RunParams>,
): Promise<SetRunParamsResult> {
  const body = await postPlan('/run-params/defaults', { sessionId, runParams })
  if (typeof body.ok !== 'boolean') throw invalidBody(`${PLAN_PANEL_PREFIX}/run-params/defaults`)
  return { ok: body.ok, rev: null, issues: issuesOf(body) }
}

/** Write one plan's run-param overrides. */
export async function savePlanRunParams(
  sessionId: string,
  planId: PlanId,
  runParams: Partial<RunParams>,
): Promise<SetRunParamsResult> {
  const path = `/plans/${encodeURIComponent(planId)}/run-params`
  const body = await postPlan(path, { sessionId, runParams })
  if (typeof body.ok !== 'boolean') throw invalidBody(`${PLAN_PANEL_PREFIX}${path}`)
  const rev = typeof body.rev === 'number' ? body.rev : null
  return { ok: body.ok, rev, issues: issuesOf(body) }
}

/** Add one rule to project memory (source: panel). */
export async function addMemoryPolicy(
  sessionId: string,
  text: string,
): Promise<{ readonly ok: boolean; readonly policyId: string | null; readonly rev: number | null }> {
  const body = await postPlan('/memory/policies', { sessionId, text })
  if (typeof body.ok !== 'boolean') throw invalidBody(`${PLAN_PANEL_PREFIX}/memory/policies`)
  const policyId = typeof body.policyId === 'string' ? body.policyId : null
  const rev = typeof body.rev === 'number' ? body.rev : null
  return { ok: body.ok, policyId, rev }
}

/** Revoke one still-revocable interjection from the activity stream. */
export async function revokePlanInterjection(sessionId: string, interjectionId: string): Promise<void> {
  await postPlan(`/interjections/${encodeURIComponent(interjectionId)}/revoke`, { sessionId })
}

/** Everything the topics tab reads in one mount or reload. */
export interface TopicPanelData {
  readonly snapshot: PanelSnapshot
  readonly runtime: RuntimeView
  readonly notifications: readonly NotificationEntry[]
}

/** Load the topics tab data: snapshot, runtime and notifications together. */
export async function loadTopicPanelData(sessionId: string, signal: AbortSignal): Promise<TopicPanelData> {
  const [snapshot, runtime, notifications] = await Promise.all([
    fetchPlanSnapshot(sessionId, signal),
    fetchPlanRuntime(sessionId, signal),
    fetchPlanNotifications(sessionId, signal),
  ])
  return { snapshot, runtime, notifications: notifications.entries }
}

/** Everything the project-memory tab reads in one mount or reload. */
export interface MemoryPanelData {
  readonly snapshot: PanelSnapshot
  readonly memory: ProjectMemoryView
  readonly studio: readonly StudioEntry[]
  readonly activity: readonly ActivityEntry[]
}

/** Load the project-memory tab data: snapshot, memory, studio decisions and run-param activity. */
export async function loadMemoryPanelData(sessionId: string, signal: AbortSignal): Promise<MemoryPanelData> {
  const [snapshot, memory, studio, activity] = await Promise.all([
    fetchPlanSnapshot(sessionId, signal),
    fetchPlanMemory(sessionId, signal),
    fetchPlanStudio(sessionId, signal),
    fetchPlanActivity(sessionId, signal),
  ])
  return { snapshot, memory, studio, activity }
}

/** The plan shown by default: earliest created, then plan id. */
export function selectPlan(snapshot: PanelSnapshot): Plan | null {
  const plans = [...snapshot.plans].sort(
    (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.planId.localeCompare(right.planId),
  )
  return plans[0] ?? null
}

/** Build the projection slices the views read from one snapshot. */
export function buildPlanProjection(snapshot: PanelSnapshot): PlanViewProjection {
  return {
    plans: new Map(snapshot.plans.map((plan) => [plan.planId, plan])),
    features: new Map(snapshot.features.map((feature) => [feature.featureId, feature])),
    tasks: new Map(snapshot.tasks.map((task) => [task.taskId, task])),
    assignments: new Map(snapshot.assignments.map((assignment) => [assignment.assignmentId, assignment])),
    inbox: new Map(snapshot.inbox.map((item) => [item.itemId, item])),
    proposals: new Map(snapshot.patchProposals.map((proposal) => [proposal.proposalId, proposal])),
    suspensions: snapshot.suspensions,
  }
}

/** Project run-param defaults from the snapshot's override map. */
export function projectDefaultsOf(snapshot: PanelSnapshot): RunParams {
  return { ...DEFAULT_RUN_PARAMS, ...snapshot.projectRunParams }
}

/** The unresolved inbox count for the observe bar's health tile. */
export function pendingInboxCountOf(snapshot: PanelSnapshot): number {
  return snapshot.inbox.filter((item) => item.resolvedAt === null).length
}
