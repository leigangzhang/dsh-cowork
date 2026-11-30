/**
 * Menu surface: a `role="menu"` panel and its items.
 *
 * The owner keeps the trigger and the open state; this file owns the surface
 * contract — role, Escape to close (focus return belongs to the owner's
 * `onClose`), focus-visible items, and the checked marker for a single-choice
 * menu. It carries no product state and imports no host service.
 *
 * A menu placed in viewport coordinates (the card menu, which must not be
 * clipped by the sidebar scroller) passes `style` and keeps its own
 * `position: fixed` rule in the owning stylesheet; the visible surface (border,
 * fill, radius, shadow) always comes from `.cwk-menu`.
 */
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactElement, ReactNode, Ref } from 'react'

/** Props of {@link Menu}. */
export interface MenuProps {
  readonly open: boolean
  /** Accessible name of the menu surface. */
  readonly label: string
  /** Close callback; the owner restores focus to its trigger here. */
  readonly onClose: () => void
  readonly children: ReactNode
  /** Extra class; the surface class `cwk-menu` is always applied. */
  readonly className?: string
  readonly testId?: string
  /** Id the trigger's `aria-controls` points at while the menu is open. */
  readonly id?: string
  /** Coordinates for a menu the owner places itself. */
  readonly style?: CSSProperties
  /** Extra `data-*` markers the owning stylesheet or a test already reads. */
  readonly data?: Readonly<Record<string, string | undefined>>
  /** Keys the owner owns: Tab closes, arrows and Home/End move between items. */
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  /** Handle for the owner's outside-pointer check and first-item focus. */
  readonly menuRef?: Ref<HTMLDivElement>
}

/** Props of {@link MenuItem}. */
export interface MenuItemProps {
  readonly children: ReactNode
  readonly onSelect: () => void
  /** Single-choice marker; the item is still a menuitem, not a radio. */
  readonly checked?: boolean
  readonly disabled?: boolean
  readonly testId?: string
  /** Extra class for the owning stylesheet (`cw-card-menu-item`). */
  readonly className?: string
  /** Extra `data-*` markers the owning stylesheet or a test already reads. */
  readonly data?: Readonly<Record<string, string | undefined>>
}

/**
 * Escape closes the surface; the owner's `onClose` restores focus. Stopping the
 * event keeps a host-level Escape handler from acting on the same press.
 */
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
export function Menu({
  open,
  label,
  onClose,
  children,
  className,
  testId,
  id,
  style,
  data,
  onKeyDown,
  menuRef,
}: MenuProps): ReactElement | null {
  if (!open) return null
  const classes = className === undefined ? 'cwk-menu' : `cwk-menu ${className}`
  return (
    <div
      ref={menuRef}
      id={id}
      className={classes}
      role="menu"
      aria-label={label}
      data-testid={testId}
      style={style}
      {...data}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        closeOnEscape(event, onClose)
      }}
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
export function MenuItem({
  children,
  onSelect,
  checked,
  disabled = false,
  testId,
  className,
  data,
}: MenuItemProps): ReactElement {
  const classes = className === undefined ? 'cwk-menu-item' : `cwk-menu-item ${className}`
  return (
    <button
      type="button"
      role="menuitem"
      className={classes}
      data-testid={testId}
      aria-checked={checked}
      disabled={disabled}
      {...data}
      onClick={(event: MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation()
        onSelect()
      }}
    >
      {children}
    </button>
  )
}
