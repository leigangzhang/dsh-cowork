/**
 * Plan-layer runtime assembly (PLAN-V0.7 L7).
 *
 * `createPlanRuntime` wires the L4 domain commands over the six ports plus the
 * topic directory, branch registry and merge host; `createHostPlanRuntime`
 * builds those ports from the installed host services. The runtime is only
 * constructed when `Config.superAgent` is on: the switch in `src/app/apply.ts`
 * owns its lifetime, and nothing here registers a tool, route or timer outside
 * a started instance (the watchdog interval lives in `start`).
 *
 * The runtime exposes the commands the later tool and panel steps call; the
 * keyless E2E scenarios drive them through a test-only loopback plugin that
 * reads the `coworkPlanRuntime` service this assembly provides. The watchdog
 * tick reads its last tick from the plan `KvStore` (no host storage domain
 * dependency) so a restart starts with the documented wake-grace tick.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  Assignment,
  DomainEvent,
  Feature,
  InboxItem,
  IsoTime,
  Plan,
  PlanDraft,
  PlanId,
  PlanIssue,
  ProjectId,
  Task,
  TaskId,
  CoworkTaskReportParams,
  CoworkTaskReportResult,
  RuntimeView,
} from '../protocol/index.js'
import type {
  MergeHost,
  ObservedSession,
  Ports,
  TopicDirectory,
} from '../domains/plan/ports.js'
import type { Clock, EventLog, KvStore, Ticker } from '../domains/plan/ports.js'
import type { PlanStore } from '../domains/plan/plan-store.js'
import { createPlanStore } from '../domains/plan/plan-store.js'
import { createOrchestrator, type Orchestrator, type RoundReport } from '../domains/plan/orchestrator.js'
import { createMergeFlow, type MergeOutcome } from '../domains/plan/merge-flow.js'
import { createInboxResolver, type InboxResolveInput } from '../domains/plan/inbox-resolve.js'
import { createReconciler, watchdogTickMode, type ReconcileReport } from '../domains/plan/reconcile.js'
import { createSessionObserver } from '../domains/plan/plan-timeline.js'
import { createSessionInspector } from '../domains/plan/session-inspect.js'
import { createPolicyChecker } from '../domains/plan/policy-check.js'
import { runtimeView, runtimeChanged } from '../domains/plan/runtime-view.js'
import { projectRunParamsDefaults } from '../domains/plan/run-params.js'
import { buildMergeRequest } from './plan-merge-host.js'
import { createPlanMergeHost } from './plan-merge-host.js'
import { createPlanPanelPublisher, type PlanPanelPublisher } from './plan-publisher.js'
import {
  createPlanSessionHost,
  type HostAgents,
  type HostSessionController,
  type HostSessionEvent,
  type HostSessionQuery,
  type HostWorkspaceRegistry,
  type PlanSessionHostDeps,
} from './plan-session-host.js'
import {
  createHostTicker,
  createSystemClock,
  type HostInterval,
  type HostScheduleService,
} from './plan-ticker.js'
import { PlanEventLog } from '../store/plan-events.js'
import { PlanKvStore } from '../store/plan-kv.js'
import { ProjectStore } from '../store/project-store.js'
import {
  createPlanTaskBranches,
  createPlanTopicDirectory,
  type PlanTaskBranches,
} from './plan-topics.js'

/** Safety margin the frozen router used for context rotation. */
const SAFETY_MARGIN_TOKENS = 20_000
/** Service name the later steps and the test probe resolve on the host context. */
export const PLAN_RUNTIME_SERVICE = 'coworkPlanRuntime'
/** Kv key holding the last watchdog tick time. */
const LAST_TICK_KEY = 'plan.lastTickAt'

/** Ports the runtime needs, with the concrete publisher the panel route subscribes to. */
export type PlanRuntimePorts = Ports & { readonly publisher: PlanPanelPublisher }

/** Options of the pure runtime assembly. */
export interface PlanRuntimeOptions {
  readonly projectId: ProjectId
  readonly repoPath: string
  readonly ports: PlanRuntimePorts
  /** Store built over the same ports; the host assembly supplies the path check. */
  readonly store: PlanStore
  readonly topics: TopicDirectory
  readonly mergeHost: MergeHost
  readonly branches: PlanTaskBranches
  readonly resolveMasterSessionId: () => Promise<string | null>
  readonly newId?: () => string
  readonly requiredGates?: readonly string[]
  readonly log?: (message: string) => void
  /** Start the host session event fold with the runtime; the returned function releases it. */
  readonly attachSessionEvents?: () => () => void
}

/** Options of one watchdog tick; `now` is the deterministic seam for tests and E2E. */
export interface PlanTickOptions {
  readonly dryRun?: boolean
  readonly now?: IsoTime
}

/** What one watchdog tick did. */
export interface PlanTickReport {
  readonly dryRun: boolean
  readonly resumed: boolean
  readonly findings: ReconcileReport['findings']
  readonly observed: number
  readonly inspected: number
  readonly policyViolations: number
  readonly runtime: RuntimeView
}

/** The serializable plan state the probe and later reads inspect. */
export interface PlanRuntimeView {
  readonly plans: readonly Plan[]
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly inbox: readonly InboxItem[]
  readonly events: readonly DomainEvent[]
}

/** The plan runtime the tool and panel steps use. */
export interface PlanRuntime {
  readonly projectId: ProjectId
  readonly repoPath: string
  readonly store: PlanStore
  readonly ports: PlanRuntimePorts
  readonly topics: TopicDirectory
  readonly mergeHost: MergeHost
  readonly publisher: PlanPanelPublisher
  readonly branches: PlanTaskBranches
  importPlan(input: { readonly draft: PlanDraft; readonly sourceRef?: string }): Promise<{
    readonly planId: PlanId | null
    readonly issues: readonly PlanIssue[]
  }>
  approvePlan(planId: PlanId): Promise<void>
  runRound(): Promise<RoundReport>
  report(caller: { readonly topicId: string; readonly sessionId: string }, report: CoworkTaskReportParams): Promise<CoworkTaskReportResult>
  recordReview(taskId: TaskId, verdict: 'pass' | 'needs_revision', note: string): Promise<void>
  merge(taskId: TaskId): Promise<MergeOutcome>
  resolveInbox(input: InboxResolveInput): Promise<{ readonly ok: true }>
  tick(options?: PlanTickOptions): Promise<PlanTickReport>
  view(): Promise<PlanRuntimeView>
  listSessions(): Promise<readonly ObservedSession[]>
  start(): Promise<() => void>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The orchestrator dependency parameters derived from the project defaults. */
function dispatchParamsOf(projectParams: ProjectRunParamsSource): {
  maxActiveTopics: number
  blackoutWindows: ReturnType<typeof projectRunParamsDefaults>['blackoutWindows']
  utcOffsetMinutes: number
  deadlines: ReturnType<typeof projectRunParamsDefaults>['deadlines']
  rotation: ReturnType<typeof projectRunParamsDefaults>['rotation']
  safetyMarginTokens: number
} {
  const defaults = projectRunParamsDefaults(projectParams)
  return {
    maxActiveTopics: defaults.maxActiveTopics,
    blackoutWindows: defaults.blackoutWindows,
    utcOffsetMinutes: defaults.utcOffsetMinutes,
    deadlines: defaults.deadlines,
    rotation: defaults.rotation,
    safetyMarginTokens: SAFETY_MARGIN_TOKENS,
  }
}

type ProjectRunParamsSource = Parameters<typeof projectRunParamsDefaults>[0]

/** Build the plan runtime over the supplied ports and adapters. */
export function createPlanRuntime(options: PlanRuntimeOptions): PlanRuntime {
  const { projectId, repoPath, ports, store, topics, mergeHost, branches } = options
  const log = options.log ?? (() => {})
  const newId = options.newId ?? (() => randomUUID())
  const requiredGates = options.requiredGates ?? []
  const reservedTasks = new Map<string, TaskId>()
  let previousRuntime: RuntimeView | null = null
  let startPromise: Promise<() => void> | null = null

  const applyEvent = (event: DomainEvent): Promise<void> | null => {
    if (event.type === 'assignment.reserved') {
      reservedTasks.set(event.payload.assignment.assignmentId, event.payload.assignment.taskId)
      return null
    }
    if (event.type !== 'assignment.dispatched') return null
    const taskId = reservedTasks.get(event.payload.assignmentId)
    if (taskId === undefined) return null
    return branches.record(taskId, event.payload.topicId)
  }

  const onEvent = (event: DomainEvent): void => {
    const pending = applyEvent(event)
    if (pending !== null) {
      void pending.catch((error: unknown) => log(`could not record the branch for a dispatched task: ${messageOf(error)}`))
    }
  }

  const replayBranches = async (): Promise<void> => {
    for (const event of await ports.events.read()) {
      const pending = applyEvent(event)
      if (pending !== null) await pending
    }
  }

  const orchestratorFor = (master: string | null, projectParams: ProjectRunParamsSource): Orchestrator =>
    createOrchestrator({
      projectId,
      ports,
      store,
      topics,
      masterSessionId: master ?? '',
      params: dispatchParamsOf(projectParams),
      newAssignmentId: () => newId(),
      newMsgId: () => newId(),
      newInboxItemId: () => newId(),
      deferMerge: true,
    })

  const refreshRuntimeView = async (
    now: IsoTime,
    tickPorts: Ports,
  ): Promise<RuntimeView> => {
    const snapshot = await store.snapshot()
    const view = runtimeView({
      now,
      projection: snapshot,
      topics: await topics.list(),
      sessions: await tickPorts.sessions.listSessions(),
      events: await tickPorts.events.read(),
    })
    if (runtimeChanged(previousRuntime, view)) {
      previousRuntime = view
      tickPorts.publisher.publish(projectId, { type: 'runtime', runtime: view })
    }
    return view
  }

  const runtime: PlanRuntime = {
    projectId,
    repoPath,
    store,
    ports,
    topics,
    mergeHost,
    publisher: ports.publisher,
    branches,

    async importPlan(input) {
      return store.importPlan({ draft: input.draft, sourceRef: input.sourceRef ?? 'plan-runtime' })
    },

    async approvePlan(planId) {
      const snapshot = await store.snapshot()
      const plan = snapshot.plans.get(planId)
      if (plan === undefined) throw new Error(`unknown plan: ${planId}`)
      if (plan.status !== 'draft' && plan.status !== 'approved') {
        throw new Error(`plan ${planId} is ${plan.status}; only a draft or approved plan can be approved`)
      }
      if (plan.status === 'draft') await store.setPlanStatus(planId, 'approved', 'approved')
      await store.setPlanStatus(planId, 'active', 'started')
    },

    async runRound() {
      const master = await options.resolveMasterSessionId()
      if (master === null || master === '') throw new Error('no master session is bound; cannot dispatch plan work')
      const snapshot = await store.snapshot()
      const report = await orchestratorFor(master, snapshot.projectRunParams).runRound()
      await replayBranches()
      return report
    },

    async report(caller, report) {
      const master = await options.resolveMasterSessionId()
      const snapshot = await store.snapshot()
      return orchestratorFor(master, snapshot.projectRunParams).taskReport(caller, report)
    },

    async recordReview(taskId, verdict, note) {
      const master = await options.resolveMasterSessionId()
      const snapshot = await store.snapshot()
      await orchestratorFor(master, snapshot.projectRunParams).recordReview(taskId, verdict, note)
    },

    async merge(taskId) {
      await replayBranches()
      const [snapshot, events] = await Promise.all([store.snapshot(), ports.events.read()])
      const built = buildMergeRequest({ taskId, events, projection: snapshot, requiredGates })
      if (!built.ok) return { status: 'refused', reason: built.refused }
      const flow = createMergeFlow({
        projectId,
        ports,
        store,
        mergeHost,
        newInboxItemId: () => newId(),
      })
      return flow.merge(built.request)
    },

    async resolveInbox(input) {
      return createInboxResolver({ projectId, ports, store }).resolve(input)
    },

    async tick(tickOptions = {}) {
      const now = tickOptions.now ?? ports.clock.now()
      const snapshot = await store.snapshot()
      const tickSeconds = projectRunParamsDefaults(snapshot.projectRunParams).watchdogTickSeconds
      const lastTickAt = (await ports.kv.get<IsoTime>(LAST_TICK_KEY)) ?? null
      const mode = watchdogTickMode({
        lastTickAt,
        now,
        tickSeconds,
        dryRun: tickOptions.dryRun === true,
      })
      const tickPorts: Ports = tickOptions.now === undefined
        ? ports
        : { ...ports, clock: { now: () => now } }
      const reconciler = createReconciler({
        projectId,
        ports: tickPorts,
        store,
        newInboxItemId: () => newId(),
      })
      const reconcileReport = await reconciler.reconcile({
        dryRun: mode.dryRun,
        resumedFrom: mode.resumed ? lastTickAt : null,
      })
      const observed = await createSessionObserver({ projectId, ports: tickPorts }).observe()
      const inspected = await createSessionInspector({
        projectId,
        ports: tickPorts,
        store,
        newInboxItemId: () => newId(),
      }).inspect({ dryRun: mode.dryRun })
      const policyViolations = await createPolicyChecker({
        projectId,
        ports: tickPorts,
        store,
      }).check()
      const runtimeViewNow = await refreshRuntimeView(now, tickPorts)
      await ports.kv.set(LAST_TICK_KEY, now)
      return {
        dryRun: mode.dryRun,
        resumed: mode.resumed,
        findings: reconcileReport.findings,
        observed,
        inspected,
        policyViolations,
        runtime: runtimeViewNow,
      }
    },

    async view() {
      const snapshot = await store.snapshot()
      return {
        plans: [...snapshot.plans.values()],
        features: [...snapshot.features.values()],
        tasks: [...snapshot.tasks.values()],
        assignments: [...snapshot.assignments.values()],
        inbox: [...snapshot.inbox.values()],
        events: await ports.events.read(),
      }
    },

    listSessions() {
      return ports.sessions.listSessions()
    },

    start() {
      if (startPromise !== null) return startPromise
      startPromise = (async () => {
        await replayBranches()
        const detachEvents = ports.events.subscribe(onEvent)
        const detachSessions = options.attachSessionEvents?.() ?? null
        const snapshot = await store.snapshot()
        const tickSeconds = projectRunParamsDefaults(snapshot.projectRunParams).watchdogTickSeconds
        const stopTicker = ports.ticker.every(tickSeconds, async () => { await runtime.tick() })
        let stopped = false
        return () => {
          if (stopped) return
          stopped = true
          stopTicker()
          detachEvents()
          if (detachSessions !== null) detachSessions()
        }
      })()
      return startPromise
    },
  }

  return runtime
}

/** Everything the host assembly reads from the installed DSH services. */
export interface HostPlanRuntimeDeps {
  readonly repoPath: string
  readonly projectId: ProjectId
  readonly sessionController: HostSessionController
  readonly workspaceRegistry: HostWorkspaceRegistry
  readonly sessionQuery?: HostSessionQuery
  readonly agents?: HostAgents
  readonly schedule?: HostScheduleService
  readonly interval: HostInterval
  readonly onSessionEvent: PlanSessionHostDeps['onSessionEvent']
  readonly resolveMasterSessionId: () => Promise<string | null>
  readonly newId?: () => string
  readonly requiredGates?: readonly string[]
  readonly log?: (message: string) => void
}

/** Build the plan runtime from the installed host services. */
export function createHostPlanRuntime(deps: HostPlanRuntimeDeps): PlanRuntime {
  const clock: Clock = createSystemClock()
  const events: EventLog = new PlanEventLog({ repoPath: deps.repoPath })
  const kv: KvStore = new PlanKvStore({ repoPath: deps.repoPath })
  const publisher = createPlanPanelPublisher({ ...(deps.log === undefined ? {} : { log: deps.log }) })
  let masterId: string | null = null
  const resolveMaster = async (): Promise<string | null> => {
    masterId = await deps.resolveMasterSessionId()
    return masterId
  }
  const sessions = createPlanSessionHost({
    repoPath: deps.repoPath,
    sessionController: deps.sessionController,
    workspaceRegistry: deps.workspaceRegistry,
    ...(deps.sessionQuery === undefined ? {} : { sessionQuery: deps.sessionQuery }),
    ...(deps.agents === undefined ? {} : { agents: deps.agents }),
    masterSessionId: () => masterId,
    onSessionEvent: deps.onSessionEvent,
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  const ticker: Ticker = createHostTicker({
    interval: deps.interval,
    ...(deps.schedule === undefined ? {} : { schedule: deps.schedule }),
    resolveMasterSessionId: resolveMaster,
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  const ports: PlanRuntimePorts = { clock, events, sessions, ticker, kv, publisher }
  const newId = deps.newId ?? (() => randomUUID())
  const store = createPlanStore(deps.projectId, ports, {
    pathExists: (path) => existsSync(join(deps.repoPath, path)),
    newPlanId: () => newId(),
  })
  const topics = createPlanTopicDirectory({
    kv,
    repoPath: deps.repoPath,
    store,
    sessions,
    newTopicId: () => `topic-${newId()}`,
  })
  const branches = createPlanTaskBranches({ kv, repoPath: deps.repoPath })
  const mergeHost = createPlanMergeHost({
    repoPath: deps.repoPath,
    store,
    events,
    branches,
    ...(deps.requiredGates === undefined ? {} : { requiredGates: deps.requiredGates }),
  })
  return createPlanRuntime({
    projectId: deps.projectId,
    repoPath: deps.repoPath,
    ports,
    store,
    topics,
    mergeHost,
    branches,
    resolveMasterSessionId: resolveMaster,
    ...(deps.newId === undefined ? {} : { newId: deps.newId }),
    ...(deps.requiredGates === undefined ? {} : { requiredGates: deps.requiredGates }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
    attachSessionEvents: () => sessions.attach(),
  })
}

/**
 * Resolve the master session from the old project index until L14 migrates it.
 *
 * The plan layer does not own a master record yet; the project index is the
 * only place the host's master session id lives. A missing or unreadable index
 * is treated as "no master bound" and logged, never as a startup failure.
 */
export function createProjectMasterResolver(deps: {
  readonly repoPath: string
  readonly log?: (message: string) => void
}): () => Promise<string | null> {
  const log = deps.log ?? (() => {})
  return async () => {
    try {
      const store = new ProjectStore({ repoPath: deps.repoPath, clock: () => new Date() })
      const index = await store.readIndexDocument()
      return index.masterSessionId
    } catch (error) {
      log(`plan runtime could not read the project index for the master session: ${messageOf(error)}`)
      return null
    }
  }
}

/** The host context slice the plugin entry hands over when mounting the plan runtime. */
export interface RuntimeHostContext {
  readonly on: (name: 'session/event', handler: (session: { readonly id: string }, event: HostSessionEvent) => void) => () => void
  readonly provide?: (name: string, value: unknown) => (() => void) | undefined
  readonly effect: (callback: () => Promise<() => void>, label: string) => unknown
  readonly interval?: HostInterval
  readonly get?: (name: string) => unknown
}

/** Everything the plugin entry passes to mount the plan runtime behind its switch. */
export interface MountPlanRuntimeOptions {
  readonly enabled: boolean
  readonly repoPath: string
  readonly sessionController: unknown
  readonly workspaceRegistry: unknown
  readonly agents?: unknown
  readonly log: (message: string) => void
}

/** Read one optional host service without making it a required injection. */
function hostServiceOf<T>(ctx: RuntimeHostContext, name: string): T | undefined {
  if (typeof ctx.get !== 'function') return undefined
  return ctx.get(name) as T | undefined
}

/**
 * Resolve the host interval registration without injecting the timer service.
 *
 * The host mixes `interval` onto contexts from its timer service, so reading
 * `ctx.interval` directly throws unless the plugin declares that service in
 * its inject list. DSH 0.4 names the service `std:timer`; DSH 0.2 exposes
 * `timer`. Reading the service through `ctx.get` keeps the timer optional: a
 * host without it still loads the plugin and the switch warns instead of
 * failing startup. A context that exposes the mixed-in function directly (the
 * guard's fake host) is still accepted.
 */
function hostIntervalOf(ctx: RuntimeHostContext): HostInterval | undefined {
  for (const serviceName of ['std:timer', 'timer']) {
    const timer = hostServiceOf<{ interval?: HostInterval }>(ctx, serviceName)
    if (timer !== undefined && typeof timer.interval === 'function') {
      const interval = timer.interval.bind(timer)
      return (callback, delayMs) => interval(callback, delayMs)
    }
  }
  try {
    const interval = ctx.interval
    return typeof interval === 'function' ? interval.bind(ctx) : undefined
  } catch {
    return undefined
  }
}

/**
 * Mount the plan runtime from the plugin entry when `Config.superAgent` is on.
 *
 * The switch is checked here so the off path registers nothing at all: no
 * service, listener, interval, tool or route. With the switch on, the runtime
 * service and its session-event fold and watchdog interval are all owned by
 * the one effect the host context supplies, so unloading the plugin releases them.
 */
export function mountPlanRuntime(ctx: RuntimeHostContext, options: MountPlanRuntimeOptions): PlanRuntime | null {
  if (!options.enabled) return null
  const interval = hostIntervalOf(ctx)
  if (interval === undefined) {
    options.log('superAgent is on but the host exposes no interval timer; plan runtime not mounted')
    return null
  }
  let mounted: PlanRuntime | null = null
  ctx.effect(() => {
    const projectId = `plan-${createHash('sha256').update(options.repoPath).digest('hex').slice(0, 12)}`
    const sessionQuery = hostServiceOf<NonNullable<HostPlanRuntimeDeps['sessionQuery']>>(ctx, 'sessionQuery')
    const schedule = hostServiceOf<NonNullable<HostPlanRuntimeDeps['schedule']>>(ctx, 'schedule')
    const runtime = createHostPlanRuntime({
      repoPath: options.repoPath,
      projectId,
      sessionController: options.sessionController as HostPlanRuntimeDeps['sessionController'],
      workspaceRegistry: options.workspaceRegistry as HostPlanRuntimeDeps['workspaceRegistry'],
      ...(sessionQuery === undefined ? {} : { sessionQuery }),
      ...(options.agents === undefined ? {} : { agents: options.agents as HostPlanRuntimeDeps['agents'] }),
      ...(schedule === undefined ? {} : { schedule }),
      interval,
      onSessionEvent: (listener) => ctx.on('session/event', listener),
      resolveMasterSessionId: createProjectMasterResolver({ repoPath: options.repoPath, log: options.log }),
      requiredGates: [],
      log: options.log,
    })
    mounted = runtime
    const disposeService = typeof ctx.provide === 'function'
      ? ctx.provide(PLAN_RUNTIME_SERVICE, runtime)
      : undefined
    return runtime.start().then((stop) => async () => {
      stop()
      if (typeof disposeService === 'function') await disposeService()
    })
  }, 'dsh-cowork: plan runtime')
  return mounted
}
