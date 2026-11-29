/**
 * Card: the list-item container shared by the work-item list and the comment
 * rail.
 *
 * The element tag follows the interaction, not the look: a card whose whole
 * surface opens something is a `button`, a read-only projection is an
 * `article`, and a layout-only container is a `div`. The caller keeps the class
 * its stylesheet owns, so a migrated card renders the same class list as before.
 */
import type { KeyboardEvent, MouseEvent, ReactElement, ReactNode } from 'react'

/** How the card behaves: whole-surface button, article, or plain container. */
export type CardSurface = 'button' | 'article' | 'div'

/** Props of {@link Card}. */
export interface CardProps {
  readonly children: ReactNode
  readonly as?: CardSurface
  /** The class the owning stylesheet styles. */
  readonly className?: string
  readonly testId?: string
  readonly title?: string
  readonly disabled?: boolean
  /** Extra `data-*` markers the owning stylesheet or a test already reads. */
  readonly data?: Readonly<Record<string, string | undefined>>
  readonly onClick?: (event: MouseEvent<HTMLElement>) => void
  /** Focus order, when the card itself is the interactive surface. */
  readonly tabIndex?: number
  readonly onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void
}

/**
 * Render one card in the surface its interaction requires.
 * @param props - content, surface kind, class and interaction state.
 * @returns the card element.
 */
export function Card({
  children,
  as = 'div',
  className,
  testId,
  title,
  disabled,
  data,
  onClick,
  tabIndex,
  onKeyDown,
}: CardProps): ReactElement {
  if (as === 'button') {
    return (
      <button
        type="button"
        className={className}
        data-testid={testId}
        title={title}
        disabled={disabled}
        {...data}
        onClick={onClick as ((event: MouseEvent<HTMLButtonElement>) => void) | undefined}
      >
        {children}
      </button>
    )
  }
  if (as === 'article') {
    return (
      <article
        className={className}
        data-testid={testId}
        title={title}
        aria-disabled={disabled}
        tabIndex={tabIndex}
        onKeyDown={onKeyDown}
        {...data}
        onClick={onClick}
      >
        {children}
      </article>
    )
  }
  return (
    <div className={className} data-testid={testId} title={title} {...data} onClick={onClick}>
      {children}
    </div>
  )
}
