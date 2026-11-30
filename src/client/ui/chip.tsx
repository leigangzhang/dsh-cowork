/**
 * Chip / badge: a read-only status marker. It is never clickable, so it is a
 * `span`; a selectable control is a button owned by the call site.
 *
 * `data-*` passthrough keeps the existing tone markers (`data-tone`,
 * `data-status`) on the element the stylesheet already matches.
 */
import type { ReactElement, ReactNode } from 'react'

/** Semantic tone of the marker; the stylesheet decides the colour role. */
export type ChipTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'model'

/** Props of {@link Chip}. */
export interface ChipProps {
  readonly children: ReactNode
  readonly tone?: ChipTone | string
  /** The class the owning stylesheet styles. */
  readonly className?: string
  readonly testId?: string
  readonly title?: string
  /** Extra `data-*` markers the owning stylesheet or a test already reads. */
  readonly data?: Readonly<Record<string, string | undefined>>
}

/** The read-only status marker; `Badge` is its older name. */
export function Chip({ children, tone, className, testId, title, data }: ChipProps): ReactElement {
  return (
    <span className={className} data-testid={testId} data-tone={tone} title={title} {...data}>
      {children}
    </span>
  )
}

/** Alias kept for call sites that read the marker as a badge. */
export const Badge = Chip
