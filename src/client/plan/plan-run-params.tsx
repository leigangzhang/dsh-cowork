/**
 * Plan tab wiring for the run-params dialog: saves plan overrides and project
 * defaults through the panel routes and reloads the plan snapshot after a write.
 */
import { useCallback, type ReactElement } from 'react'
import type { Plan, RunParams } from '../../protocol/index.ts'
import { savePlanRunParams, saveProjectRunDefaults } from './plan-data.ts'
import { RunParamsSettings } from './run-params.tsx'

export interface PlanRunParamsProps {
  readonly sessionId: string
  readonly plan: Plan
  readonly defaults: RunParams
  readonly openRequest: number
  readonly onOpenRequestHandled: () => void
  readonly onSaved: () => void
}

/** Mount the run-params dialog for one plan and its project defaults. */
export function PlanRunParams({
  sessionId,
  plan,
  defaults,
  openRequest,
  onOpenRequestHandled,
  onSaved,
}: PlanRunParamsProps): ReactElement {
  const onSave = useCallback((patch: Partial<RunParams>) => (
    savePlanRunParams(sessionId, plan.planId, patch).then((result) => {
      if (result.ok) onSaved()
      return result
    })
  ), [sessionId, plan.planId, onSaved])
  const onSaveDefaults = useCallback((patch: Partial<RunParams>) => (
    saveProjectRunDefaults(sessionId, patch).then((result) => {
      if (result.ok) onSaved()
      return result
    })
  ), [sessionId, onSaved])
  return (
    <RunParamsSettings
      plan={plan}
      defaults={defaults}
      onSave={onSave}
      onSaveDefaults={onSaveDefaults}
      openRequest={openRequest}
      onOpenRequestHandled={onOpenRequestHandled}
    />
  )
}
