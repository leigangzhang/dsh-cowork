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
import { planViewData } from './plan-view-data.ts'
import { PlanObserveBar } from './plan-observe-bar.tsx'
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

export interface PlanPanelProps {
  readonly sessionId: string
  /** The snapshot the switch already read while feature-detecting the routes. */
  readonly initialSnapshot: PanelSnapshot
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
export function PlanPanel({ sessionId, initialSnapshot }: PlanPanelProps): ReactElement {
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

  return (
    <section className="cwk-root cwl-panel" data-testid="plan-panel" aria-label="计划">
      <div className="cwl-plan-layout" data-testid="plan-layout">
        <div className="cwl-plan-layout-main">
          <PlanViews
            data={view}
            onResolveInbox={resolveInbox}
            onFocusInbox={(itemId) => openCoworkPanel('topics', itemId)}
          />
          <PlanObserveBar
            data={view}
            projectDefaults={projectDefaultsOf(state.snapshot)}
            pendingInboxCount={pendingInboxCountOf(state.snapshot)}
            runtime={state.runtime}
          />
          {actionError === null ? null : (
            <p className="cwl-plan-empty" role="alert" data-testid="plan-action-error">{actionError}</p>
          )}
        </div>
      </div>
    </section>
  )
}
