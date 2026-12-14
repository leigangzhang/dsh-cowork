/**
 * Topics tab: loads snapshot, runtime and notifications, resolves inbox items
 * through the panel route and opens topic sessions through the optional host
 * navigation service (with Chinese feedback when it is unavailable).
 */
import { useState, type ReactElement } from 'react'
import { useClientServices } from '../contracts.ts'
import { errorMessage } from '../api.ts'
import { panelErrorText } from '../error-text.ts'
import { Button } from '../ui/button.tsx'
import { Maybe } from './plan-ui.tsx'
import { usePlanResource } from './resource.tsx'
import { loadTopicPanelData, resolvePlanInbox } from './plan-data.ts'
import { LiveTopicList } from './topic-list.tsx'

export interface TopicsPanelProps {
  readonly sessionId: string
  readonly emptyText: string
  readonly focusInbox: { readonly itemId: string; readonly nonce: number } | null
  readonly onSelectTask: (taskId: string) => void
}

function hasOpenSession(
  workspace: ReturnType<typeof useClientServices>['uiWorkspace'],
): workspace is NonNullable<ReturnType<typeof useClientServices>['uiWorkspace']> {
  return workspace !== undefined && typeof workspace.openSession === 'function'
}

function unavailableSessionMessage(): string {
  return '当前宿主没有提供会话导航服务，无法打开主题。'
}

function sessionFailureMessage(reason: unknown): string {
  const text = errorMessage(reason).trim()
  return text === '' ? '打开主题失败' : `打开主题失败（${text}）`
}

/** Render the topics tab body. */
export function TopicsPanel({ sessionId, emptyText, focusInbox, onSelectTask }: TopicsPanelProps): ReactElement {
  const services = useClientServices()
  const resource = usePlanResource(loadTopicPanelData, sessionId)
  const [feedback, setFeedback] = useState<string | null>(null)
  const openSession = (targetSessionId: string, title: string): void => {
    const workspace = services.uiWorkspace
    if (!hasOpenSession(workspace)) {
      setFeedback(unavailableSessionMessage())
      return
    }
    try {
      workspace.openSession(targetSessionId)
      setFeedback(`已切换到主题「${title}」`)
    } catch (reason) {
      setFeedback(sessionFailureMessage(reason))
    }
  }
  const resolveInbox = async (itemId: string, actionId: string, note: string): Promise<void> => {
    await resolvePlanInbox(sessionId, itemId, actionId, note)
    resource.reload()
  }

  if (resource.state.phase === 'error') {
    return (
      <section className="cwk-root cwl-panel" data-testid="topics-panel" aria-label="主题">
        <div className="cwl-plan-empty" role="alert" data-testid="topics-error">
          主题加载失败：{panelErrorText(resource.state.error)}
          <Button className="cwl-btn" testId="topics-retry" onClick={resource.reload}>重试</Button>
        </div>
      </section>
    )
  }
  if (resource.state.phase === 'loading') {
    return (
      <section className="cwk-root cwl-panel" data-testid="topics-panel" aria-label="主题">
        <p className="cwl-plan-empty" role="status" data-testid="topics-loading">正在加载主题…</p>
      </section>
    )
  }
  const data = resource.state.value
  return (
    <section className="cwk-root cwl-panel" data-testid="topics-panel" aria-label="主题">
      <Maybe when={feedback !== null}>
        <p className="cwl-topics-feedback" role="status" data-testid="topics-feedback">{feedback}</p>
      </Maybe>
      <LiveTopicList
        snapshot={data.snapshot}
        runtime={data.runtime}
        notifications={data.notifications}
        now={new Date().toISOString()}
        emptyText={emptyText}
        onSelectTask={onSelectTask}
        onOpenSession={openSession}
        onResolveInbox={resolveInbox}
        focusInbox={focusInbox}
      />
    </section>
  )
}
