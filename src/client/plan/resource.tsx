/**
 * Shared async resource hook for the plan tabs: loads on mount and on reload,
 * aborts stale requests and surfaces failures for a retryable error state.
 */
import { useCallback, useEffect, useState } from 'react'

/** Loading state of one panel resource. */
export type ResourceState<T> =
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly value: T }
  | { readonly phase: 'error'; readonly error: unknown }

/** Hook result: current state and a stable reload trigger. */
export interface PlanResource<T> {
  readonly state: ResourceState<T>
  readonly reload: () => void
}

/** Run one loader for the session, keeping the previous value visible while reloading. */
export function usePlanResource<T>(
  load: (sessionId: string, signal: AbortSignal) => Promise<T>,
  sessionId: string,
): PlanResource<T> {
  const [state, setState] = useState<ResourceState<T>>({ phase: 'loading' })
  const [token, setToken] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const report = (next: ResourceState<T>): void => {
      if (!controller.signal.aborted) setState(next)
    }
    void load(sessionId, controller.signal).then(
      (value) => { report({ phase: 'ready', value }) },
      (error: unknown) => { report({ phase: 'error', error }) },
    )
    return () => { controller.abort() }
  }, [load, sessionId, token])
  const reload = useCallback(() => { setToken((value) => value + 1) }, [])
  return { state, reload }
}
