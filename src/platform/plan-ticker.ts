/**
 * Host clock and ticker adapters for the plan layer (PLAN-V0.7 L7).
 *
 * The watchdog's periodic tick uses the host's `ctx.interval`; a plan timer
 * that needs a master decision uses the host `schedule` service (installed
 * 0.2.1 shape: `create(sessionId, { title, prompt, at })` and
 * `delete({ sessionId, id })`). Nothing here is persisted: interval callbacks
 * are process-local and the last tick time lives in the plan `KvStore` (the
 * runtime owns that key), so a restart begins with a wake-grace tick.
 */
import type { Clock, Ticker } from '../domains/plan/ports.js'

/** Delay below which a periodic tick would turn into a busy loop. */
const MIN_INTERVAL_SECONDS = 1
/** Title the host schedule row shows for a master wake. */
const MASTER_WAKE_TITLE = 'dsh-cowork 计划唤醒'

/** The host's disposable interval registration. */
export type HostInterval = (callback: () => void, delayMs: number) => () => void

/** One stored host schedule row, reduced to the identity the port returns. */
export interface HostScheduleRecord {
  readonly id: string
}

/** The installed host schedule service slice used for master wakes. */
export interface HostScheduleService {
  create(
    sessionId: string,
    request: { readonly title: string; readonly prompt: string; readonly at: string },
  ): Promise<HostScheduleRecord>
  delete(request: { readonly sessionId: string; readonly id: string }): Promise<unknown>
}

/** Everything the ticker adapter reads from the host. */
export interface PlanTickerDeps {
  /** The host's interval registration with a synchronous callback. */
  readonly interval: HostInterval
  /** The host schedule service; a host without it refuses wake scheduling. */
  readonly schedule?: HostScheduleService
  /** The master session a scheduled wake targets. */
  readonly resolveMasterSessionId: () => Promise<string | null>
  readonly log?: (message: string) => void
}

/** A system clock: the only production implementation of the Clock port. */
export function createSystemClock(): Clock {
  return {
    now: () => new Date().toISOString(),
  }
}

/** An error message for one failure without trusting its shape. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the plan Ticker over host intervals and the host schedule service.
 *
 * `every` wraps an async callback so a pending tick does not overlap the next
 * interval firing; a failing tick is logged instead of turning into an
 * unhandled rejection. Wake schedules remember the master session they were
 * created for so cancelling after a master change still addresses the row.
 */
export function createHostTicker(deps: PlanTickerDeps): Ticker {
  const log = deps.log ?? (() => {})
  const schedule = deps.schedule
  const wakeSessions = new Map<string, string>()

  const requireSchedule = (): HostScheduleService => {
    if (schedule === undefined) throw new Error('the host exposes no schedule service; cannot schedule a master wake')
    return schedule
  }

  const requireMaster = async (): Promise<string> => {
    const master = await deps.resolveMasterSessionId()
    if (master === null || master === '') throw new Error('no master session is bound; cannot schedule a master wake')
    return master
  }

  return {
    every(seconds, callback) {
      if (!Number.isFinite(seconds) || seconds < MIN_INTERVAL_SECONDS) {
        throw new Error(`the watchdog tick interval must be at least ${MIN_INTERVAL_SECONDS} second(s); got ${String(seconds)}`)
      }
      let running = false
      return deps.interval(() => {
        if (running) {
          log('plan tick skipped: the previous tick is still running')
          return
        }
        running = true
        Promise.resolve()
          .then(callback)
          .catch((error: unknown) => log(`plan tick failed: ${messageOf(error)}`))
          .finally(() => {
            running = false
          })
      }, Math.round(seconds * 1000))
    },

    async scheduleMasterWake(at, prompt) {
      const service = requireSchedule()
      const master = await requireMaster()
      const record = await service.create(master, { title: MASTER_WAKE_TITLE, prompt, at })
      if (typeof record?.id !== 'string' || record.id === '') {
        throw new Error('the host schedule service returned no schedule id')
      }
      wakeSessions.set(record.id, master)
      return record.id
    },

    async cancelMasterWake(scheduleId) {
      const service = requireSchedule()
      const master = wakeSessions.get(scheduleId) ?? await requireMaster()
      await service.delete({ sessionId: master, id: scheduleId })
      wakeSessions.delete(scheduleId)
    },
  }
}
