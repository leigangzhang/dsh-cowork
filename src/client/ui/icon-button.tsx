/**
 * Icon-only button: the accessible name is a required prop, not an option.
 *
 * A caller cannot render an unlabelled glyph: `label` feeds both `aria-label`
 * and the tooltip, and the visible child stays a glyph.
 */
import type { MouseEvent, ReactElement, ReactNode } from 'react'
import { Tooltip } from './tooltip.tsx'

/** Props of {@link IconButton}. */
export interface IconButtonProps {
  /** Accessible name; also the tooltip text. */
  readonly label: string
  readonly children: ReactNode
  /** The class the owning stylesheet styles. */
  readonly className?: string
  readonly testId?: string
  readonly disabled?: boolean
  /** Extra hint that replaces the label as the hover text (for example, a reason). */
  readonly title?: string
  readonly onClick?: (event: MouseEvent<HTMLButtonElement>) => void
}

/**
 * Render an icon-only button with a required accessible name.
 * @param props - accessible name, glyph, state and the click handler.
 * @returns the button element.
 */
export function IconButton({
  label,
  children,
  className,
  testId,
  disabled = false,
  title,
  onClick,
}: IconButtonProps): ReactElement {
  return (
    <button
      type="button"
      className={className}
      data-testid={testId}
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
    >
      <Tooltip label={title ?? label}>{children}</Tooltip>
    </button>
  )
}
