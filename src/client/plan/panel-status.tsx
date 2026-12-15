/**
 * The plan tab's header strip: Cowork title, project id, run state and the
 * run-params settings entry (mirrors the lab PanelStatus).
 */
import type { ReactElement } from 'react'

export interface PanelStatusProps {
  readonly projectId: string
  readonly concurrencyText: string
  readonly onOpenRunParams: () => void
}

/** Render the panel status strip. */
export function PanelStatus({ projectId, concurrencyText, onOpenRunParams }: PanelStatusProps): ReactElement {
  return (
    <div className="cwl-panel-status" data-testid="panel-status">
      <h2 className="cwl-panel-heading">Cowork</h2>
      <span className="cwl-panel-project">{projectId}</span>
      <span className="cwl-panel-run" data-testid="panel-run-state">
        <span className="cwl-panel-run-dot" aria-hidden="true" />
        {concurrencyText}
      </span>
      <button
        type="button"
        className="cwl-panel-icon"
        data-testid="panel-run-params"
        aria-label="运行参数"
        title="运行参数"
        onClick={onOpenRunParams}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="10" cy="17" r="2" />
        </svg>
      </button>
    </div>
  )
}
