/**
 * Project-memory tab: loads snapshot, memory, studio decisions and activity,
 * writes new rules through the panel route and jumps to the plan page's
 * run-params dialog. Decision documents open through the pending document seam
 * until the L12a viewer lands.
 */
import { useState, type ReactElement } from 'react'
import { panelErrorText } from '../error-text.ts'
import { useClientServices } from '../contracts.ts'
import { Button } from '../ui/button.tsx'
import { usePlanResource } from './resource.tsx'
import { addMemoryPolicy, loadMemoryPanelData } from './plan-data.ts'
import { openDocument } from './host-actions.ts'
import { memoryChanges, memoryDecisions, openSourceSession, type MemoryDecision } from './memory-model.ts'
import { topicPanelUtcOffset } from './topic-model.ts'
import { ProjectMemory } from './project-memory.tsx'

export interface MemoryPanelProps {
  readonly sessionId: string
  readonly emptyText: string
  readonly onOpenRunParams: () => void
}

/** Render the project-memory tab body. */
export function MemoryPanel({ sessionId, emptyText, onOpenRunParams }: MemoryPanelProps): ReactElement {
  const services = useClientServices()
  const resource = usePlanResource(loadMemoryPanelData, sessionId)
  const [feedback, setFeedback] = useState<string | null>(null)
  const onOpenMasterSession = (sourceSessionId: string): void => {
    setFeedback(openSourceSession(services.uiWorkspace, sourceSessionId))
  }
  const onAddRule = async (text: string): Promise<boolean> => {
    const result = await addMemoryPolicy(sessionId, text)
    if (result.ok) resource.reload()
    return result.ok
  }
  const onOpenDecision = (decision: MemoryDecision): void => {
    if (decision.documentId !== null) openDocument(decision.documentId, decision.title)
  }

  if (resource.state.phase === 'error') {
    return (
      <section className="cwk-root cwl-panel" data-testid="memory-panel" aria-label="项目记忆">
        <div className="cwl-plan-empty" role="alert" data-testid="memory-error">
          项目记忆加载失败：{panelErrorText(resource.state.error)}
          <Button className="cwl-btn" testId="memory-retry" onClick={resource.reload}>重试</Button>
        </div>
      </section>
    )
  }
  if (resource.state.phase === 'loading') {
    return (
      <section className="cwk-root cwl-panel" data-testid="memory-panel" aria-label="项目记忆">
        <p className="cwl-plan-empty" role="status" data-testid="memory-loading">正在加载项目记忆…</p>
      </section>
    )
  }
  const data = resource.state.value
  return (
    <section className="cwk-root cwl-panel" data-testid="memory-panel" aria-label="项目记忆">
      <ProjectMemory
        plans={data.snapshot.plans}
        memory={data.memory}
        emptyText={emptyText}
        decisions={memoryDecisions(data.studio)}
        changes={memoryChanges(data.activity)}
        utcOffsetMinutes={topicPanelUtcOffset(data.snapshot)}
        onOpenDecision={onOpenDecision}
        onAddRule={onAddRule}
        onOpenRunParams={onOpenRunParams}
        onOpenMasterSession={onOpenMasterSession}
        feedback={feedback}
      />
    </section>
  )
}
