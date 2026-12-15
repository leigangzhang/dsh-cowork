/**
 * The Cowork tab body switch: with `Config.superAgent` on, the plan panel routes
 * answer the snapshot probe and the tab renders the V0.7 plan page; with the
 * switch off (route unmounted) the legacy Cowork panel stays exactly as it was.
 */
import { useEffect, useState, type ReactElement } from 'react'
import type { PanelSnapshot } from '../../protocol/index.ts'
import type { TabBodyProps } from '../contracts.ts'
import { CoworkPanel } from '../panel.tsx'
import { PlanShell } from './plan-shell.tsx'
import { fetchPlanSnapshot } from './plan-data.ts'

/** Registerable body: legacy panel until the plan panel snapshot route answers. */
export function CoworkPanelSwitch({ sessionId }: TabBodyProps): ReactElement {
  const [snapshot, setSnapshot] = useState<PanelSnapshot | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setSnapshot(null)
    void fetchPlanSnapshot(sessionId, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setSnapshot(next)
      },
      () => {
        // Switch off or route absent: keep the legacy panel.
      },
    )
    return () => controller.abort()
  }, [sessionId])
  if (snapshot !== null) return <PlanShell sessionId={sessionId} initialSnapshot={snapshot} />
  return <CoworkPanel sessionId={sessionId} />
}
