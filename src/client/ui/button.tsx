/**
 * Shared button: one place that decides `type`, disabled and test hooks.
 *
 * It deliberately adds no class of its own. Every call site keeps the class the
 * stylesheet already owns (`cwi-secondary`, `cw-tab`, …), so the visible class
 * contract stays identical while the behaviour lives here once.
 */
import type { MouseEvent, ReactElement, ReactNode, Ref } from 'react'

/** Visual weight, expressed as a data attribute for future styling. */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost'

/** Props of {@link Button}. */
export interface ButtonProps {
  readonly children: ReactNode
  readonly variant?: ButtonVariant
  /** The class the owning stylesheet styles; never guessed from `variant`. */
  readonly className?: string
  readonly testId?: string
  readonly title?: string
  readonly disabled?: boolean
  readonly type?: 'button' | 'submit'
  /** Accessible name, when the visible content is not one. */
  readonly ariaLabel?: string
  /** Expansion state for a control that opens a region or a menu. */
  readonly ariaExpanded?: boolean
  /** Pressed state for a toggle control. */
  readonly ariaPressed?: boolean
  /**
   * Widget role for a button that is not a plain button: the panel tab strip is
   * a `tablist`, so its buttons are `tab`s. Caller-owned, because a plain
   * button must not announce one.
   */
  readonly role?: 'tab'
  /** Selection state of a `tab`; omitted for every other role. */
  readonly ariaSelected?: boolean
  /** Id of the region a `tab` controls. */
  readonly ariaControls?: string
  /** Popup kind for a trigger that opens a menu (`menu` on the card ⋯ button). */
  readonly ariaHaspopup?: 'menu'
  /**
   * Handle for a caller that has to place or refocus the button: the card menu
   * trigger is both the fixed-position anchor and the Escape focus target.
   */
  readonly buttonRef?: Ref<HTMLButtonElement>
  /** Extra `data-*` markers the owning stylesheet or a test already reads. */
  readonly data?: Readonly<Record<string, string | undefined>>
  readonly onClick?: (event: MouseEvent<HTMLButtonElement>) => void
}

/**
 * Render a button with the shared defaults.
 * @param props - label content, visual class, state and the click handler.
 * @returns the button element.
 */
export function Button({
  children,
  variant = 'secondary',
  className,
  testId,
  title,
  disabled = false,
  type = 'button',
  ariaLabel,
  ariaExpanded,
  ariaPressed,
  role,
  ariaSelected,
  ariaControls,
  ariaHaspopup,
  buttonRef,
  data,
  onClick,
}: ButtonProps): ReactElement {
  return (
    <button
      ref={buttonRef}
      type={type}
      role={role}
      className={className}
      data-testid={testId}
      data-variant={variant}
      aria-label={ariaLabel}
      aria-selected={ariaSelected}
      aria-expanded={ariaExpanded}
      aria-pressed={ariaPressed}
      aria-haspopup={ariaHaspopup}
      aria-controls={ariaControls}
      title={title}
      disabled={disabled}
      {...data}
      onClick={onClick}
    >
      {children}
    </button>
  )
}
