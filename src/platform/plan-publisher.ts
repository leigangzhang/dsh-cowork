/**
 * Panel publisher for the plan layer (PLAN-V0.7 L7).
 *
 * The publisher is only the in-process hub and SSE frame formatter: L10 owns
 * the HTTP route. A subscriber is one panel connection for one project, so a
 * publish reaches only that project's listeners. Listener failures are logged
 * and never prevent the remaining listeners from receiving the frame.
 *
 * Frames use the protocol event name (`cowork.plan.events`); a domain event
 * frame carries its `seq` as the SSE `id` so a reconnect can resume from it.
 */
import {
  PANEL_STREAM_NAME,
  type PanelStreamEvent,
  type ProjectId,
} from '../protocol/index.js'
import type { PanelPublisher } from '../domains/plan/ports.js'

/** One panel connection's event sink. */
export type PanelListener = (event: PanelStreamEvent) => void

/** The publisher the runtime exposes; L10's SSE route subscribes per project. */
export interface PlanPanelPublisher extends PanelPublisher {
  /** Subscribe one project's panel connection; the returned disposer is idempotent. */
  subscribe(projectId: ProjectId, listener: PanelListener): () => void
}

/** Format one protocol event as an SSE frame with the fixed event name. */
export function formatPanelSseFrame(event: PanelStreamEvent): string {
  const id = event.type === 'event' ? `id: ${String(event.event.seq)}\n` : ''
  return `event: ${PANEL_STREAM_NAME}\n${id}data: ${JSON.stringify(event)}\n\n`
}

export interface PlanPanelPublisherOptions {
  readonly log?: (message: string) => void
}

/** Build the project-partitioned publisher hub. */
export function createPlanPanelPublisher(options: PlanPanelPublisherOptions = {}): PlanPanelPublisher {
  const log = options.log ?? (() => {})
  const listeners = new Map<ProjectId, Set<PanelListener>>()

  return {
    publish(projectId, event) {
      const projectListeners = listeners.get(projectId)
      if (projectListeners === undefined) return
      for (const listener of [...projectListeners]) {
        try {
          listener(event)
        } catch (error) {
          log(`plan panel listener failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    },

    subscribe(projectId, listener) {
      let projectListeners = listeners.get(projectId)
      if (projectListeners === undefined) {
        projectListeners = new Set()
        listeners.set(projectId, projectListeners)
      }
      projectListeners.add(listener)
      let active = true
      return () => {
        if (!active) return
        active = false
        const current = listeners.get(projectId)
        if (current === undefined) return
        current.delete(listener)
        if (current.size === 0) listeners.delete(projectId)
      }
    },
  }
}
