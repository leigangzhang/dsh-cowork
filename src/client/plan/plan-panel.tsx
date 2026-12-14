/**
 * The V0.7 plan page rendered from the plan panel routes.
 *
 * `GET /snapshot` is the projection; `/runtime` and `/plans/:planId/timeline`
 * enrich the observe bar and gantt. The views, observe bar and detail panes are
 * the lab plan components migrated under `src/client/plan/`.
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react'
import {
  type PanelSnapshot,
  type PlanTimeline,
  type RuntimeView,
} from '../../protocol/index.ts'
import { panelErrorText } from '../error-text.ts'
import { openCoworkPanel } from './host-actions.ts'
import { panelStatusModel } from './run-params-model.ts'
import { planViewData } from './plan-view-data.ts'
import { PanelStatus } from './panel-status.tsx'
import { PlanObserveBar } from './plan-observe-bar.tsx'
import { PlanRunParams } from './plan-run-params.tsx'
import { PlanViews } from './plan-views.tsx'
import {
  buildPlanProjection,
  fetchPlanRuntime,
  fetchPlanSnapshot,
  fetchPlanTimeline,
  pendingInboxCountOf,
  projectDefaultsOf,
  resolvePlanInbox,
  selectPlan,
} from './plan-data.ts'

type PanelPhase =
  | { readonly phase: 'error'; readonly error: unknown }
  | {
    readonly phase: 'ready'
    readonly snapshot: PanelSnapshot
    readonly runtime: RuntimeView | null
    readonly timeline: PlanTimeline | null
    readonly now: string
  }

const NOOP = (): void => {}

export interface PlanPanelProps {
  readonly sessionId: string
  /** The snapshot the switch already read while feature-detecting the routes. */
  readonly initialSnapshot: PanelSnapshot
  /** Task to select in the plan views when navigating from a topic row. */
  readonly focusTaskId?: string | null
  readonly focusNonce?: number
  /** Bumped by the header icon or project memory to open the run-params dialog. */
  readonly runParamsOpen?: number
  readonly onRunParamsOpen?: () => void
  readonly onRunParamsHandled?: () => void
}

/** Resolve runtime and timeline; both are optional enrichment for the projection. */
async function loadEnrichment(
  sessionId: string,
  snapshot: PanelSnapshot,
  signal: AbortSignal,
): Promise<{ readonly runtime: RuntimeView | null; readonly timeline: PlanTimeline | null }> {
  const plan = selectPlan(snapshot)
  const [runtime, timeline] = await Promise.all([
    fetchPlanRuntime(sessionId, signal).catch(() => null),
    plan === null ? Promise.resolve(null) : fetchPlanTimeline(sessionId, plan.planId, signal).catch(() => null),
  ])
  return { runtime, timeline }
}

/** The plan page for one session. */
export function PlanPanel({
  sessionId,
  initialSnapshot,
  focusTaskId = null,
  focusNonce = 0,
  runParamsOpen = 0,
  onRunParamsOpen = NOOP,
  onRunParamsHandled = NOOP,
}: PlanPanelProps): ReactElement {
  const [state, setState] = useState<PanelPhase>({
    phase: 'ready',
    snapshot: initialSnapshot,
    runtime: null,
    timeline: null,
    now: new Date().toISOString(),
  })
  const [reloadToken, setReloadToken] = useState(0)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const load = async (): Promise<void> => {
      try {
        const snapshot = await fetchPlanSnapshot(sessionId, controller.signal)
        const enrichment = await loadEnrichment(sessionId, snapshot, controller.signal)
        if (controller.signal.aborted) return
        setState({
          phase: 'ready',
          snapshot,
          runtime: enrichment.runtime,
          timeline: enrichment.timeline,
          now: new Date().toISOString(),
        })
      } catch (reason) {
        if (controller.signal.aborted) return
        setState({ phase: 'error', error: reason })
      }
    }
    if (reloadToken === 0) {
      const controller0 = new AbortController()
      void loadEnrichment(sessionId, initialSnapshot, controller0.signal).then((enrichment) => {
        if (controller0.signal.aborted) return
        setState({
          phase: 'ready',
          snapshot: initialSnapshot,
          runtime: enrichment.runtime,
          timeline: enrichment.timeline,
          now: new Date().toISOString(),
        })
      })
      return () => { controller0.abort() }
    }
    void load()
    return () => { controller.abort() }
  }, [sessionId, initialSnapshot, reloadToken])

  const reload = useCallback(() => {
    setActionError(null)
    setReloadToken((value) => value + 1)
  }, [])

  const resolveInbox = useCallback((itemId: string, actionId: string) => {
    setActionError(null)
    void resolvePlanInbox(sessionId, itemId, actionId).then(
      () => { setReloadToken((value) => value + 1) },
      (reason: unknown) => { setActionError(panelErrorText(reason)) },
    )
  }, [sessionId])

  const view = useMemo(() => {
    if (state.phase !== 'ready') return null
    const plan = selectPlan(state.snapshot)
    if (plan === null) return null
    const projection = buildPlanProjection(state.snapshot)
    return planViewData(
      projection,
      plan.planId,
      state.now,
      projection.suspensions,
      state.runtime,
      state.timeline,
    )
  }, [state])

  if (state.phase === 'error') {
    return (
      <section className="cwk-root cwl-panel" data-testid="plan-panel" aria-label="计划">
        <div className="cwl-plan-empty" role="alert" data-testid="plan-error">
          计划加载失败：{panelErrorText(state.error)}
          <button type="button" className="cwl-btn" data-testid="plan-retry" onClick={reload}>重试</button>
        </div>
      </section>
    )
  }

  if (view === null) {
    return (
      <section className="cwk-root cwl-panel" data-testid="plan-panel" aria-label="计划">
        <p className="cwl-plan-empty" role="status" data-testid="plan-empty">
          还没有计划。在主会话里描述目标，或导入一份外部计划。
        </p>
      </section>
    )
  }

  const defaults = projectDefaultsOf(state.snapshot)
  const status = panelStatusModel(state.snapshot, state.runtime, view.plan)
  return (
    <section className="cwk-root cwl-panel" data-testid="plan-panel" aria-label="计划">
      <PanelStatus projectId={status.projectId} concurrencyText={status.concurrencyText} onOpenRunParams={onRunParamsOpen} />
      <div className="cwl-plan-layout" data-testid="plan-layout">
        <div className="cwl-plan-layout-main">
          <PlanViews
            data={view}
            onResolveInbox={resolveInbox}
            focusTaskId={focusTaskId}
            focusNonce={focusNonce}
            onFocusInbox={(itemId) => openCoworkPanel('topics', itemId)}
          />
          <PlanObserveBar
            data={view}
            projectDefaults={defaults}
            pendingInboxCount={pendingInboxCountOf(state.snapshot)}
            runtime={state.runtime}
          />
          <PlanRunParams
            sessionId={sessionId}
            plan={view.plan}
            defaults={defaults}
            openRequest={runParamsOpen}
            onOpenRequestHandled={onRunParamsHandled}
            onSaved={reload}
          />
          {actionError === null ? null : (
            <p className="cwl-plan-empty" role="alert" data-testid="plan-action-error">{actionError}</p>
          )}
        </div>
      </div>
    </section>
  )
}
