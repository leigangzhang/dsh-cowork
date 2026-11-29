/**
 * Menu surface: a `role="menu"` panel and its items.
 *
 * The owner keeps the trigger and the open state; this file owns the surface
 * contract — role, Escape to close, focus-visible items, and the checked marker
 * for a single-choice menu. It carries no product state and imports no host
 * service.
 */
import type { KeyboardEvent, MouseEvent, ReactElement, ReactNode } from 'react'

/** Props of {@link Menu}. */
export interface MenuProps {
  readonly open: boolean
  /** Accessible name of the menu surface. */
  readonly label: string
  readonly onClose: () => void
  readonly children: ReactNode
  /** Extra class; the surface class `cwk-menu` is always applied. */
  readonly className?: string
  readonly testId?: string
}

/** Props of {@link MenuItem}. */
export interface MenuItemProps {
  readonly children: ReactNode
  readonly onSelect: () => void
  /** Single-choice marker; the item is still a menuitem, not a radio. */
  readonly checked?: boolean
  readonly disabled?: boolean
  readonly testId?: string
}

/** Escape closes the surface; the owner restores focus to its trigger. */
function closeOnEscape(event: KeyboardEvent<HTMLDivElement>, onClose: () => void): void {
  if (event.key !== 'Escape') return
  event.stopPropagation()
  onClose()
}

/**
 * Render the menu surface, or nothing while it is closed.
 * @param props - open state, accessible name, close callback and items.
 * @returns the menu element or `null`.
 */
export function Menu({ open, label, onClose, children, className, testId }: MenuProps): ReactElement | null {
  if (!open) return null
  const classes = className === undefined ? 'cwk-menu' : `cwk-menu ${className}`
  return (
    <div
      className={classes}
      role="menu"
      aria-label={label}
      data-testid={testId}
      onKeyDown={(event) => { closeOnEscape(event, onClose) }}
    >
      {children}
    </div>
  )
}

/**
 * Render one menu item.
 * @param props - label content, selection callback and state.
 * @returns the menuitem button.
 */
export function MenuItem({ children, onSelect, checked, disabled = false, testId }: MenuItemProps): ReactElement {
  return (
    <button
      type="button"
      role="menuitem"
      className="cwk-menu-item"
      data-testid={testId}
      aria-checked={checked}
      disabled={disabled}
      onClick={(event: MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation()
        onSelect()
      }}
    >
      {children}
    </button>
  )
}
