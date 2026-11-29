/**
 * The work-item viewer's header: title/type/status, file facts, and the action
 * row (confirm, edit, open in app, export, close, overflow).
 *
 * The header owns only presentation and the overflow menu's open state; every
 * action is a callback owned by the viewer container, which holds the request
 * context and the save/draft state. The host conversation header above already
 * shows the current session, so this header draws no second breadcrumb.
 */
import { useEffect, useId, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import {
  ARTIFACT_STATUS_LABELS,
  type ArtifactFileResponse,
  type ArtifactRecordV1,
} from '../../panel/artifact-contract.js'
import {
  fileSummary,
  formatRelativeTime,
  revisionSummary,
  typeLabel,
  type ActiveDispatchBadge,
} from './model.ts'
import { Button } from '../ui/button.tsx'
import { Menu, MenuItem } from '../ui/menu.tsx'

/** Props of the viewer header. */
export interface ViewerHeaderProps {
  readonly record: ArtifactRecordV1
  readonly file: ArtifactFileResponse | null
  readonly activity: ActiveDispatchBadge | null
  readonly now: Date
  readonly editing: boolean
  readonly confirming: boolean
  readonly opening: boolean
  /** Cross-session preview: edit and confirm stay visible but disabled. */
  readonly readOnly: boolean
  readonly onReturn: () => void
  readonly onConfirm: () => void
  readonly onToggleEditing: () => void
  readonly onOpen: () => void
  readonly onExport: () => void
  readonly onRefresh: () => void
  readonly onCopyPath: () => void
}

/** The reason a disabled edit control carries, for both title and aria. */
const READ_ONLY_REASON = '跨会话只读：切到所属会话后才能操作。'

/**
 * Render the viewer header.
 * @param props - record/file facts, action state, and action callbacks.
 * @returns the header with the overflow menu it owns.
 */
// Title/action rows plus the overflow menu. The conditional actions are the
// header's state matrix; the browser lane owns the interactions.
// fallow-ignore-next-line complexity
export function ViewerHeader({
  record,
  file,
  activity,
  now,
  editing,
  confirming,
  opening,
  readOnly,
  onReturn,
  onConfirm,
  onToggleEditing,
  onOpen,
  onExport,
  onRefresh,
  onCopyPath,
}: ViewerHeaderProps): ReactElement {
  const [menuOpen, setMenuOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuId = useId()

  const closeMenu = (restoreFocus: boolean): void => {
    setMenuOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }

  // A pointer outside the trigger + surface closes the menu; Escape closes it
  // from anywhere, because the trigger (not only the surface) can own the focus.
  // The shared menu stops its own Escape from reaching this listener.
  useEffect(() => {
    if (!menuOpen) return
    const close = (event: PointerEvent): void => {
      if (wrapRef.current !== null && event.target instanceof Node && wrapRef.current.contains(event.target)) return
      setMenuOpen(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      closeMenu(true)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', escape)
    }
  }, [menuOpen])

  // The first item takes focus once the surface is painted, matching the panel
  // menu; Escape and the arrow keys then belong to the surface.
  useEffect(() => {
    if (!menuOpen) return
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [menuOpen])

  const runMenu = (action: () => void): void => {
    setMenuOpen(false)
    action()
    triggerRef.current?.focus()
  }

  return (
    <header className="cwi-viewer-header">
      <div className="cwi-header-bar">
        <button
          type="button"
          className="cwi-back"
          data-testid="cwi-back"
          onClick={onReturn}
          title="关闭工作项，回到会话"
        >
          <span className="cwi-back-icon" aria-hidden="true">←</span>
          返回会话
        </button>
      </div>
      <div className="cwi-title-row">
        <h1 className="cwi-title" data-testid="cwi-title">{record.title}</h1>
        <span className="cwi-chip cwi-type-chip">{typeLabel(record.type)}</span>
        <span className="cwi-status" data-testid="cwi-status" data-status={record.status}>
          {ARTIFACT_STATUS_LABELS[record.status]}
        </span>
        <span className="cwi-title-spacer" />
        {record.status === 'confirmed' ? null : (
          <button
            type="button"
            className="cwi-primary"
            data-testid="cwi-confirm"
            disabled={confirming || readOnly}
            title={readOnly ? READ_ONLY_REASON : undefined}
            onClick={onConfirm}
          >
            {confirming ? '确认中…' : '确认完成'}
          </button>
        )}
        {file === null ? null : (
          <button
            type="button"
            className="cwi-secondary"
            data-testid="cwi-edit"
            disabled={readOnly}
            title={readOnly ? READ_ONLY_REASON : undefined}
            onClick={onToggleEditing}
          >
            {editing ? '退出编辑' : '编辑'}
          </button>
        )}
        <button
          type="button"
          className="cwi-secondary"
          data-testid="cwi-open"
          disabled={file === null || opening}
          title={file === null ? '文件不可用' : '在本地应用中打开'}
          onClick={onOpen}
        >
          {opening ? '打开中…' : '在应用中打开'}
        </button>
        <button
          type="button"
          className="cwi-secondary"
          data-testid="cwi-export"
          disabled={file === null}
          title={file === null ? '文件不可用' : '导出当前文件'}
          onClick={onExport}
        >
          导出
        </button>
        <div className="cwi-more-wrap" ref={wrapRef}>
          <Button
            buttonRef={triggerRef}
            className="cwi-secondary cwi-more-button"
            testId="cwi-more"
            ariaLabel="更多操作"
            ariaHaspopup="menu"
            ariaExpanded={menuOpen}
            ariaControls={menuOpen ? menuId : undefined}
            onClick={() => { setMenuOpen(value => !value) }}
          >
            ⋯
          </Button>
          <Menu
            open={menuOpen}
            id={menuId}
            menuRef={menuRef}
            className="cwi-menu"
            testId="cwi-menu"
            label="更多操作"
            onClose={() => { closeMenu(true) }}
          >
            <MenuItem
              className="cwi-menu-item"
              testId="cwi-menu-copy"
              onSelect={() => { runMenu(onCopyPath) }}
            >
              复制路径
            </MenuItem>
            <MenuItem
              className="cwi-menu-item"
              testId="cwi-menu-refresh"
              onSelect={() => { runMenu(onRefresh) }}
            >
              刷新
            </MenuItem>
          </Menu>
        </div>
      </div>
      <div className="cwi-sub">
        <span className="cwi-path" data-testid="cwi-primary-path">
          {file === null ? record.primaryPath : fileSummary({ ...record.files[0], size: file.size })}
        </span>
        <span className="cwi-dot" aria-hidden="true" />
        <span className="cwi-sub-fact">{revisionSummary(record.revision, record.commentCount, record.attachmentCount)}</span>
        <span className="cwi-dot" aria-hidden="true" />
        <span className="cwi-sub-fact">更新 {formatRelativeTime(record.updatedAt, now)}</span>
        {activity === null ? null : (
          <span className="cwi-live" data-tone={activity.tone} data-testid="cwi-activity">
            <span className="cwi-live-dot" aria-hidden="true" />
            {activity.label}
          </span>
        )}
      </div>
    </header>
  )
}
