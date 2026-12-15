/**
 * Tiny shared rendering helpers for the V0.7 plan panels.
 */
import type { ReactElement, ReactNode } from 'react'

/** Render children only when `when` is true, keeping caller JSX branch-free. */
export function Maybe({ when, children }: { readonly when: boolean; readonly children: ReactNode }): ReactElement | null {
  if (!when) return null
  return <>{children}</>
}
