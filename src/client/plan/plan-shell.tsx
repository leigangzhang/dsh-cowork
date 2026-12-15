/**
 * V0.7 panel shell with the five panel-level tabs (计划 / 主题 / 工作项 /
 * 项目记忆 / 活动). The plan tab is the default; a module-level `rememberedTab`
 * keeps the last tab across host remounts and visited tabs stay mounted
 * (hidden) so switching never drops loaded state.
 */
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactElement } from 'react'
import type { PanelSnapshot } from '../../protocol/index.ts'
import { DocumentPanel } from '../document/document-panel.tsx'
import { Button } from '../ui/button.tsx'
import {
  planDocumentSnapshot,
  planNavigationSnapshot,
  subscribePlanDocument,
  subscribePlanNavigation,
  type PlanDocumentRequest,
  type PlanNavigationRequest,
} from './host-actions.ts'
import { PlanPanel } from './plan-panel.tsx'
import { TopicsPanel } from './topic-panel.tsx'
import { MemoryPanel } from './memory-panel.tsx'
import { ActivityPanel } from './activity-panel.tsx'

/** Panel-level tab ids. */
export type PanelTabId = 'plan' | 'topics' | 'documents' | 'memory' | 'activity'

const PANEL_TABS = [
  { id: 'plan', label: '计划' },
  { id: 'topics', label: '主题' },
  { id: 'documents', label: '工作项' },
  { id: 'memory', label: '项目记忆' },
  { id: 'activity', label: '活动' },
] as const

type PanelTab = (typeof PANEL_TABS)[number]

/** Host remounts remember the last tab here. */
let rememberedTab: PanelTabId = 'plan'

/** The last navigation request a mounted shell consumed, so a remount does not replay it. */
let consumedNavigationNonce = 0

/** The last document request a mounted shell consumed, so a remount does not replay it. */
let consumedDocumentNonce = 0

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
  readonly documentRequest: PlanDocumentRequest | null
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

/** The pending document request if it is new and names a document; else null. */
function pendingDocumentRequest(request: PlanDocumentRequest): PlanDocumentRequest | null {
  if (request.nonce <= consumedDocumentNonce) return null
  if (request.documentId === '') return null
  return request
}

/** Consume the document-request store once: switch to 工作项 and hand the request down. */
function useDocumentRequest(showTab: (id: PanelTabId) => void): PlanDocumentRequest | null {
  const [documentRequest, setDocumentRequest] = useState<PlanDocumentRequest | null>(null)
  const pending = useSyncExternalStore(subscribePlanDocument, planDocumentSnapshot)
  useEffect(() => {
    const request = pendingDocumentRequest(pending)
    if (request === null) return
    consumedDocumentNonce = request.nonce
    showTab('documents')
    setDocumentRequest(request)
  }, [pending, showTab])
  return documentRequest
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
  const documentRequest = useDocumentRequest(showTab)
  useEffect(() => {
    if (navigation.nonce <= consumedNavigationNonce) return
    consumedNavigationNonce = navigation.nonce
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
    documentRequest,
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
          <TabPage key={tab.id} tab={tab} page={pageProps} />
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

interface TabPageProps {
  readonly tab: PanelTab
  readonly page: ShellPageProps
}

function TabPage({ tab, page }: TabPageProps): ReactElement {
  const Page = PANEL_PAGES[tab.id]
  return (
    <div
      className="cwl-panel-tabpage"
      id={`cwl-panel-${tab.id}`}
      role="tabpanel"
      data-testid={`panel-body-${tab.id}`}
      hidden={page.active !== tab.id}
    >
      <Page page={page} />
    </div>
  )
}

interface PageProps {
  readonly page: ShellPageProps
}

function PlanTabPage({ page }: PageProps): ReactElement {
  return (
    <PlanPanel
      sessionId={page.sessionId}
      initialSnapshot={page.initialSnapshot}
      focusTaskId={page.focusTask.taskId}
      focusNonce={page.focusTask.nonce}
      runParamsOpen={page.runParamsOpen}
      onRunParamsOpen={page.onOpenRunParams}
      onRunParamsHandled={page.onRunParamsOpenHandled}
    />
  )
}

function TopicsTabPage({ page }: PageProps): ReactElement {
  return (
    <TopicsPanel
      sessionId={page.sessionId}
      emptyText="还没有主题。"
      focusInbox={page.focusInbox}
      onSelectTask={page.onSelectTask}
    />
  )
}

function MemoryTabPage({ page }: PageProps): ReactElement {
  return (
    <MemoryPanel
      sessionId={page.sessionId}
      emptyText="项目记忆为空。"
      onOpenRunParams={page.onOpenRunParams}
    />
  )
}

function ActivityTabPage({ page }: PageProps): ReactElement {
  return <ActivityPanel sessionId={page.sessionId} emptyText="还没有活动。" />
}

function DocumentsTabPage({ page }: PageProps): ReactElement {
  return (
    <DocumentPanel
      sessionId={page.sessionId}
      tasks={page.initialSnapshot.tasks}
      utcOffsetMinutes={page.initialSnapshot.runParams.utcOffsetMinutes}
      openRequest={page.documentRequest}
    />
  )
}

const PANEL_PAGES: Readonly<Record<PanelTabId, (props: PageProps) => ReactElement>> = {
  plan: PlanTabPage,
  topics: TopicsTabPage,
  documents: DocumentsTabPage,
  memory: MemoryTabPage,
  activity: ActivityTabPage,
}
