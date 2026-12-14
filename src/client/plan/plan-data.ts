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
  type PanelSnapshot,
  type Plan,
  type PlanId,
  type PlanTimeline,
  type RunParams,
  type RuntimeView,
} from '../../protocol/index.ts'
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

/** Resolve one inbox item through its action id (patch preview approve / reject). */
export async function resolvePlanInbox(
  sessionId: string,
  itemId: string,
  actionId: string,
  note = '',
): Promise<void> {
  const path = `${PLAN_PANEL_PREFIX}/inbox/${encodeURIComponent(itemId)}/resolve`
  const response = await fetch(`${PLAN_PANEL_PREFIX}/inbox/${encodeURIComponent(itemId)}/resolve`, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, actionId, note }),
  })
  await readJson(response, path)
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
