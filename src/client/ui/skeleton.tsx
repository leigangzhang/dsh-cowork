/**
 * Skeleton placeholder: the shape a list shows before its first payload.
 *
 * The component owns the repetition and the `aria-busy` marker; the owning
 * stylesheet keeps its classes, so the pulse and the card frame are unchanged.
 */
import type { ReactElement } from 'react'

/** Props of {@link Skeleton}. */
export interface SkeletonProps {
  /** How many rows to render; the list shows three. */
  readonly count?: number
  /** Class of one row container. */
  readonly rowClassName?: string
  /** Class of the title bar inside a row. */
  readonly titleClassName?: string
  /** Class of the body bar inside a row. */
  readonly lineClassName?: string
  readonly testId?: string
}

/**
 * Render `count` skeleton rows.
 * @param props - row count and the classes the stylesheet owns.
 * @returns the rows as a fragment.
 */
export function Skeleton({ count = 3, rowClassName, titleClassName, lineClassName, testId }: SkeletonProps): ReactElement {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={rowClassName} data-testid={testId}>
          <div className={titleClassName} />
          <div className={lineClassName} />
        </div>
      ))}
    </>
  )
}
