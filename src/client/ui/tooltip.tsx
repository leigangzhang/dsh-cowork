/**
 * The tooltip anchor: the label a pointer or keyboard user needs, attached to
 * the element that owns it.
 *
 * The anchor is a plain inline wrapper so the host's focus order and the
 * surrounding flex rows do not change; the native `title` carries the text.
 */
import type { ReactElement, ReactNode } from 'react'

/** Props of {@link Tooltip}. */
export interface TooltipProps {
  /** Text a hover or focus should reveal; also the accessible description. */
  readonly label: string
  readonly children: ReactNode
}

/**
 * Render an anchor whose `title` reveals the label on hover and focus.
 * @param props - the label text and the element it describes.
 * @returns the inline anchor element.
 */
export function Tooltip({ label, children }: TooltipProps): ReactElement {
  return (
    <span className="cwk-tip" title={label}>
      {children}
    </span>
  )
}
