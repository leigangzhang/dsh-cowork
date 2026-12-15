/**
 * 文档查看器的标签头：返回、标题/路径/面包屑、模式分段、「批注 N」开关与「确认」。
 */
import type { ReactElement } from 'react'
import type { DocumentView } from '../../protocol/index.ts'
import { Button } from '../ui/button.tsx'
import {
  DOCUMENT_MODES,
  confirmBlocked,
  crumbRest,
  threadCountLabel,
  type DocumentMode,
  type DocumentTabCounts,
  type DocumentTabFlags,
  type DocumentTabSettings,
  type DocumentTabState,
  type DocumentTaskRef,
} from './document-tab-model.ts'

/** 标签头左侧的返回按钮：编辑态与阅读/源码共用一个图标样式。 */
export function BackButton({ onBack, testId }: {
  readonly onBack: (() => void) | null
  readonly testId?: string
}): ReactElement {
  return (
    <button
      type="button"
      className="cwl-wi-back"
      aria-label="返回工作项列表"
      disabled={onBack === null}
      title={onBack === null ? '当前为独立视图' : '返回工作项列表'}
      data-testid={testId}
      onClick={onBack ?? undefined}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M15 6l-6 6 6 6" />
      </svg>
    </button>
  )
}

interface EditHeadProps {
  readonly view: DocumentView
  readonly onBack: (() => void) | null
  readonly topicName: string | null
  readonly topicActive: boolean
}

/** 编辑态的标签头左半：返回、标题、路径、主题正在修改徽标。 */
function EditHead(props: EditHeadProps): ReactElement {
  return (
    <div className="cwl-wi-edit-head-left" data-testid="document-crumb">
      <BackButton onBack={props.onBack} />
      <h1 className="cwl-wi-edit-title">{props.view.item.title}</h1>
      <span className="cwl-document-path" data-testid="document-path">{props.view.item.path}</span>
      {props.topicName !== null && props.topicActive ? (
        <span className="cwl-wi-edit-badge">
          <span className="cwl-wi-edit-badge-dot" aria-hidden="true" />
          {props.topicName} 正在修改
        </span>
      ) : null}
    </div>
  )
}

/** 阅读/源码的面包屑；本仓库在右侧栏「工作项」标签内打开，所以有返回按钮。 */
function ReadCrumb({ view, task, onBack }: {
  readonly view: DocumentView
  readonly task: DocumentTaskRef | null
  readonly onBack: (() => void) | null
}): ReactElement {
  const crumb = (
    <p className="cwl-document-crumb" data-testid="document-crumb">
      <span className="cwl-document-path" data-testid="document-path">{view.item.path}</span>{' '}
      <span className="cwl-document-crumb-rest">
        {'· 工作项'}
        {crumbRest(task, view.item.title)}
      </span>
    </p>
  )
  if (onBack === null) return crumb
  return (
    <div className="cwl-wi-edit-head-left">
      <BackButton onBack={onBack} testId="document-back" />
      {crumb}
    </div>
  )
}

interface ModeTabsProps {
  readonly mode: DocumentMode
  readonly onMode: (mode: DocumentMode) => void
}

function ModeTabs(props: ModeTabsProps): ReactElement {
  return (
    <div className="cwl-document-modes" role="tablist" aria-label="文档视图">
      {DOCUMENT_MODES.map((entry) => (
        <Button
          key={entry.id}
          role="tab"
          variant="ghost"
          className="cwl-btn cwl-document-mode"
          testId={`document-mode-${entry.id}`}
          ariaSelected={props.mode === entry.id}
          onClick={() => props.onMode(entry.id)}
        >
          {entry.label}
        </Button>
      ))}
    </div>
  )
}

function ThreadCountButton({ state, flags, label }: {
  readonly state: DocumentTabState
  readonly flags: DocumentTabFlags
  readonly label: string
}): ReactElement {
  const pressed = flags.drawerMode ? state.drawerOpen : state.showThreads
  const onClick = (): void => {
    if (flags.drawerMode) {
      state.onToggleDrawer()
      return
    }
    state.onToggleThreads()
  }
  return (
    <Button
      variant="secondary"
      className="cwl-btn cwl-document-threads"
      testId="document-thread-count"
      ariaPressed={pressed}
      onClick={onClick}
    >
      {label}
    </Button>
  )
}

function ConfirmButton({ settings, state, counts }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
  readonly counts: DocumentTabCounts
}): ReactElement {
  return (
    <Button
      variant="primary"
      className="cwl-btn cwl-document-confirm"
      testId="document-confirm"
      disabled={confirmBlocked(settings.actions, counts, state.confirming)}
      onClick={state.onConfirm}
    >
      {counts.confirmed ? '已确认' : '确认'}
    </Button>
  )
}

function HeaderTools({ settings, state, counts, flags }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
  readonly counts: DocumentTabCounts
  readonly flags: DocumentTabFlags
}): ReactElement {
  return (
    <div className="cwl-document-tools">
      {state.mode === 'read' ? <span className="cwl-document-outline-slot" ref={state.setOutlineSlot} /> : null}
      <ModeTabs mode={state.mode} onMode={state.onMode} />
      <ThreadCountButton state={state} flags={flags} label={threadCountLabel(counts)} />
      <ConfirmButton settings={settings} state={state} counts={counts} />
    </div>
  )
}

/** 标签头：阅读/编辑 crumb、模式分段、「批注 N」开关、确认按钮。 */
export function DocumentHeader({ settings, state, counts, flags }: {
  readonly settings: DocumentTabSettings
  readonly state: DocumentTabState
  readonly counts: DocumentTabCounts
  readonly flags: DocumentTabFlags
}): ReactElement {
  const className = flags.editDoc ? 'cwl-document-head cwl-document-head-edit' : 'cwl-document-head'
  return (
    <header className={className}>
      {flags.editDoc ? (
        <EditHead view={settings.view} onBack={settings.onBack} topicName={settings.topicName} topicActive={settings.topicActive} />
      ) : (
        <ReadCrumb view={settings.view} task={settings.task} onBack={settings.onBack} />
      )}
      <HeaderTools settings={settings} state={state} counts={counts} flags={flags} />
    </header>
  )
}
