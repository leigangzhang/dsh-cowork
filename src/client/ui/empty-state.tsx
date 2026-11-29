/**
 * Empty and error states: one line of explanation plus, when the recovery is a
 * single action, one button.
 *
 * The caller supplies the classes its stylesheet owns (`cwi-empty`,
 * `cwi-error`, …) and the recovery action, so a migrated state renders the same
 * markup as before.
 */
import type { ReactElement, ReactNode } from 'react'
import { Button } from './button.tsx'

/** Props of {@link EmptyState}. */
export interface EmptyStateProps {
  /** The class the owning stylesheet styles. */
  readonly className?: string
  readonly testId?: string
  /** `alert` for a failure, `status` for an empty projection. */
  readonly role?: 'status' | 'alert'
  readonly children: ReactNode
  /** Extra `data-*` markers the owning stylesheet or a test already reads. */
  readonly data?: Readonly<Record<string, string | undefined>>
  /** Label of the single recovery action, when the state has one. */
  readonly actionLabel?: string
  /** Class of the recovery button. */
  readonly actionClassName?: string
  readonly actionTestId?: string
  readonly actionDisabled?: boolean
  readonly onAction?: () => void
}

/**
 * Render one empty or error state.
 * @param props - message, role, and the optional recovery action.
 * @returns the state element.
 */
export function EmptyState({
  className,
  testId,
  role,
  children,
  data,
  actionLabel,
  actionClassName,
  actionTestId,
  actionDisabled,
  onAction,
}: EmptyStateProps): ReactElement {
  return (
    <div className={className} data-testid={testId} role={role} {...data}>
      {children}
      {actionLabel === undefined
        ? null
        : (
            <div>
              <Button className={actionClassName} testId={actionTestId} disabled={actionDisabled} onClick={onAction}>
                {actionLabel}
              </Button>
            </div>
          )}
    </div>
  )
}
