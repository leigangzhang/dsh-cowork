/**
 * Activity tab: loads GET /activity and renders the stream, with a retryable
 * error state. The stream reloads after a successful revoke.
 */
import type { ReactElement } from 'react'
import { panelErrorText } from '../error-text.ts'
import { Button } from '../ui/button.tsx'
import { usePlanResource } from './resource.tsx'
import { fetchPlanActivity } from './plan-data.ts'
import { ActivityStream } from './activity-stream.tsx'

export interface ActivityPanelProps {
  readonly sessionId: string
  readonly emptyText: string
}

/** Render the activity tab body. */
export function ActivityPanel({ sessionId, emptyText }: ActivityPanelProps): ReactElement {
  const resource = usePlanResource(fetchPlanActivity, sessionId)
  if (resource.state.phase === 'error') {
    return (
      <section className="cwk-root cwl-panel" data-testid="activity-panel" aria-label="活动">
        <div className="cwl-plan-empty" role="alert" data-testid="activity-error">
          活动加载失败：{panelErrorText(resource.state.error)}
          <Button className="cwl-btn" testId="activity-retry" onClick={resource.reload}>重试</Button>
        </div>
      </section>
    )
  }
  if (resource.state.phase === 'loading') {
    return (
      <section className="cwk-root cwl-panel" data-testid="activity-panel" aria-label="活动">
        <p className="cwl-plan-empty" role="status" data-testid="activity-loading">正在加载活动…</p>
      </section>
    )
  }
  return (
    <section className="cwk-root cwl-panel" data-testid="activity-panel" aria-label="活动">
      <ActivityStream
        entries={resource.state.value}
        emptyText={emptyText}
        sessionId={sessionId}
        onRefresh={resource.reload}
      />
    </section>
  )
}
