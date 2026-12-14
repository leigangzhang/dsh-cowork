/**
 * V0.7 panel shell with the four panel-level tabs (计划 / 主题 / 项目记忆 /
 * 活动). The plan tab is the default; a module-level `rememberedTab` keeps the
 * last tab across host remounts and visited tabs stay mounted (hidden) so
 * switching never drops loaded state. The tab list is the append point for the
 * later 工作项 tab (L12a).
 */
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactElement } from 'react'
import type { PanelSnapshot } from '../../protocol/index.ts'
import { Button } from '../ui/button.tsx'
import {
  planNavigationSnapshot,
  subscribePlanNavigation,
  type PlanNavigationRequest,
} from './host-actions.ts'
import { PlanPanel } from './plan-panel.tsx'
import { TopicsPanel } from './topic-panel.tsx'
import { MemoryPanel } from './memory-panel.tsx'
import { ActivityPanel } from './activity-panel.tsx'

/** Panel-level tab ids; the document tab joins here in L12a. */
export type PanelTabId = 'plan' | 'topics' | 'memory' | 'activity'

const PANEL_TABS = [
  { id: 'plan', label: '计划' },
  { id: 'topics', label: '主题' },
  { id: 'memory', label: '项目记忆' },
  { id: 'activity', label: '活动' },
] as const

type PanelTab = (typeof PANEL_TABS)[number]

/** Host remounts remember the last tab here. */
let rememberedTab: PanelTabId = 'plan'

interface FocusTask {
  readonly taskId: string
  readonly nonce: number
}

interface FocusInbox {
  readonly itemId: string
  readonly nonce: number
}

interface ShellPageProps {
  readonly sessionId: string
  readonly initialSnapshot: PanelSnapshot
  readonly active: PanelTabId
  readonly focusTask: FocusTask
  readonly focusInbox: FocusInbox | null
  readonly runParamsOpen: number
  readonly onSelectTask: (taskId: string) => void
  readonly onOpenRunParams: () => void
  readonly onRunParamsOpenHandled: () => void
}

export interface PlanShellProps {
  readonly sessionId: string
  readonly initialSnapshot: PanelSnapshot
}

function panelTabOf(tab: string): PanelTabId | null {
  const found = PANEL_TABS.find((entry) => entry.id === tab)
  return found === undefined ? null : found.id
}

function navigationTarget(request: PlanNavigationRequest): PanelTabId | null {
  if (request.nonce === 0) return null
  if (request.focusInboxItemId !== null) return 'topics'
  return panelTabOf(request.tab)
}

function withVisited(visited: ReadonlySet<PanelTabId>, id: PanelTabId): ReadonlySet<PanelTabId> {
  if (visited.has(id)) return visited
  return new Set([...visited, id])
}

function nextFocusInbox(previous: FocusInbox | null, itemId: string | null): FocusInbox | null {
  if (itemId === null) return previous
  return { itemId, nonce: (previous?.nonce ?? 0) + 1 }
}

/** Render the V0.7 panel shell. */
export function PlanShell({ sessionId, initialSnapshot }: PlanShellProps): ReactElement {
  const [active, setActive] = useState<PanelTabId>(rememberedTab)
  const [visited, setVisited] = useState<ReadonlySet<PanelTabId>>(() => new Set([rememberedTab]))
  const [focusTask, setFocusTask] = useState<FocusTask>({ taskId: '', nonce: 0 })
  const [focusInbox, setFocusInbox] = useState<FocusInbox | null>(null)
  const [runParamsOpen, setRunParamsOpen] = useState(0)
  const navigation = useSyncExternalStore(subscribePlanNavigation, planNavigationSnapshot)

  const showTab = useCallback((id: PanelTabId): void => {
    rememberedTab = id
    setActive(id)
    setVisited((previous) => withVisited(previous, id))
  }, [])

  useEffect(() => {
    const target = navigationTarget(navigation)
    if (target === null) return
    showTab(target)
    setFocusInbox((previous) => nextFocusInbox(previous, navigation.focusInboxItemId))
  }, [navigation, showTab])

  const focusPlanTask = useCallback((taskId: string): void => {
    showTab('plan')
    setFocusTask((previous) => ({ taskId, nonce: previous.nonce + 1 }))
  }, [showTab])

  const openRunParams = useCallback((): void => {
    showTab('plan')
    setRunParamsOpen((value) => value + 1)
  }, [showTab])

  const closeRunParams = useCallback((): void => {
    setRunParamsOpen(0)
  }, [])

  const pageProps: ShellPageProps = {
    sessionId,
    initialSnapshot,
    active,
    focusTask,
    focusInbox,
    runParamsOpen,
    onSelectTask: focusPlanTask,
    onOpenRunParams: openRunParams,
    onRunParamsOpenHandled: closeRunParams,
  }
  const visibleTabs = PANEL_TABS.filter((tab) => visited.has(tab.id))
  return (
    <section className="cwk-root cwl-panel" data-testid="cowork-panel" aria-label="Cowork">
      <PanelTabs active={active} onSelect={showTab} />
      <div className="cwl-panel-body">
        {visibleTabs.map((tab) => (
          <TabPage key={tab.id} tab={tab} {...pageProps} />
        ))}
      </div>
    </section>
  )
}

function PanelTabs({ active, onSelect }: {
  readonly active: PanelTabId
  readonly onSelect: (id: PanelTabId) => void
}): ReactElement {
  return (
    <div className="cwl-panel-tabs" role="tablist" aria-label="Cowork 视图">
      {PANEL_TABS.map((tab) => (
        <Button
          key={tab.id}
          role="tab"
          className="cwl-panel-tab"
          variant="ghost"
          testId={`panel-tab-${tab.id}`}
          ariaSelected={tab.id === active}
          ariaControls={`cwl-panel-${tab.id}`}
          onClick={() => onSelect(tab.id)}
        >
          {tab.label}
        </Button>
      ))}
    </div>
  )
}

function TabPage({ tab, ...props }: { readonly tab: PanelTab } & ShellPageProps): ReactElement {
  const Page = PANEL_PAGES[tab.id]
  return (
    <div
      className="cwl-panel-tabpage"
      id={`cwl-panel-${tab.id}`}
      role="tabpanel"
      data-testid={`panel-body-${tab.id}`}
      hidden={props.active !== tab.id}
    >
      <Page {...props} />
    </div>
  )
}

function PlanTabPage(props: ShellPageProps): ReactElement {
  return (
    <PlanPanel
      sessionId={props.sessionId}
      initialSnapshot={props.initialSnapshot}
      focusTaskId={props.focusTask.taskId}
      focusNonce={props.focusTask.nonce}
      runParamsOpen={props.runParamsOpen}
      onRunParamsOpen={props.onOpenRunParams}
      onRunParamsHandled={props.onRunParamsOpenHandled}
    />
  )
}

function TopicsTabPage(props: ShellPageProps): ReactElement {
  return (
    <TopicsPanel
      sessionId={props.sessionId}
      emptyText="还没有主题。"
      focusInbox={props.focusInbox}
      onSelectTask={props.onSelectTask}
    />
  )
}

function MemoryTabPage(props: ShellPageProps): ReactElement {
  return (
    <MemoryPanel
      sessionId={props.sessionId}
      emptyText="项目记忆为空。"
      onOpenRunParams={props.onOpenRunParams}
    />
  )
}

function ActivityTabPage(props: ShellPageProps): ReactElement {
  return <ActivityPanel sessionId={props.sessionId} emptyText="还没有活动。" />
}

const PANEL_PAGES: Readonly<Record<PanelTabId, (props: ShellPageProps) => ReactElement>> = {
  plan: PlanTabPage,
  topics: TopicsTabPage,
  memory: MemoryTabPage,
  activity: ActivityTabPage,
}
