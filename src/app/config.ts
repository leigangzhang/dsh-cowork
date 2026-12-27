/**
 * Plugin configuration: the schema, the one defaults table, and the normalizer.
 *
 * {@link CONFIG_DEFAULTS} is the only place a default value is written. The
 * schemastery schema and {@link normalizeConfig} both read it, so a changed
 * default cannot leave the schema and a hand-built partial config disagreeing.
 * `apply` consumes only the normalized view.
 */
import z from '@deepseek-ai/schemastery'
import { DEFAULT_ISOLATION_PROVIDER, DEFAULT_REVIEWER_RECLAIM } from '../platform/tool-runtime.js'
import { DEFAULT_IDLE_AFTER_MS, DEFAULT_RESOLVE_AFTER_MS } from '../domains/topic/topic.js'
import { DEFAULT_MERGE_LOCK_WAIT_MS } from '../domains/isolation/checkout.js'

/** The third routing layer's knobs (PLAN-V0.2 §5.10, M9.1). */
export interface RoutingConfig {
  /** Whether the model fallback may run at all. */
  enabled: boolean
  /** Model provider id; empty means "unset". */
  provider: string
  /** Model id; empty means "unset". */
  model: string
  /** Reasoning effort; empty means "unset". */
  effort: string
  /** Model-call timeout in milliseconds. */
  timeoutMs: number
  /** Model output cap in tokens. */
  maxTokens: number
}

/** Work-item isolation settings (PLAN-V0.2 §4.5); M10 implements `clone`. */
export interface IsolationConfig {
  /** Provider that creates an isolated work item; unknown values fail the tool. */
  provider: string
}

/** Cross-process merge lock settings (PLAN-V0.6 §7 T2). */
export interface MergeConfig {
  /**
   * How long a merge waits for another merge of the same repository before it
   * returns `checkout/merge-busy`. A holder whose process exited is taken over,
   * so this bound only covers a live holder (a long merge, another host, or a
   * reused pid).
   */
  lockWaitMs: number
}

/** Reviewer lifecycle settings (PLAN-V0.2 §5.4); M10 supports one value. */
export interface ReviewerConfig {
  /** When the reviewer session is reclaimed after a verdict. */
  reclaim: string
}

/**
 * Context-pressure caps every session runs against (PLAN-V0.5 K5).
 *
 * `.agents/skills/dispatcher-sessions/SKILL.md` owns what the lines mean; this table owns the numbers
 * the hook reads, so a deployment can move them without a code change. Two
 * pairs exist because a dispatcher-mode execution session rotates later than
 * every other session; the title marker selects the second pair.
 */
export interface ContextConfig {
  /** Tokens at which the session should write its handoff and continue fresh. */
  handoffTokens: number
  /** Tokens at which `git push`, `gh pr create`, and review dispatch are refused. */
  stopTokens: number
  /** Handoff line for a dispatcher-mode execution session; others keep `handoffTokens`. */
  executionHandoffTokens: number
  /** Stop line for a dispatcher-mode execution session; others keep `stopTokens`. */
  executionStopTokens: number
}

/**
 * Wait bounds and cadence for `cowork_wait` (PLAN-V0.5 K6).
 *
 * A wait is always bounded: `defaultTimeoutMs` is used when the caller omits
 * `timeoutMs`, `maxTimeoutMs` clamps it, `intervalMs` is the in-process probe
 * cadence, and `commandTimeoutMs` bounds one `gh` call inside a probe.
 */
export interface WaitConfig {
  defaultTimeoutMs: number
  maxTimeoutMs: number
  intervalMs: number
  commandTimeoutMs: number
}

/** Execution-point guard switches and wait bounds (PLAN-V0.5 K6). */
export interface ExecutionConfig {
  /** Enable the sleep/polling and direct-rerun refusals. */
  guard: boolean
  /** Reject an identical request the same session already had denied (PC9). */
  duplicateDenials: boolean
  /** Enforce the no-write rule for a delegated read-only member (PC15). */
  readOnlyMembers: boolean
  /** `cowork_wait` bounds; every wait is capped by these numbers. */
  wait: WaitConfig
}

/** Plugin configuration; every field has a working default. */
export interface Config {
  /** Repository the plugin writes under; defaults to this plugin's package root. */
  repoPath: string
  /** Upper bound for one prompt's turn and for any bounded wait. */
  promptTimeoutMs: number
  /**
   * Retained for profile compatibility: M0's probe store is retired, so no
   * current surface reads this key. The schema still accepts it.
   */
  storeRelativePath: string
  /**
   * Retained for profile compatibility: M0's probe worktree is retired, so no
   * current surface reads this key. The schema still accepts it.
   */
  worktreeRelativePath: string
  /**
   * Register the loopback health route used by host smoke and readiness. Off
   * by default: an installed profile keeps only the business tools, presets,
   * and panel API.
   */
  enableDevRoutes: boolean
  /**
   * Register the V0.7 plan runtime (host adapters, watchdog tick and the
   * `coworkPlanRuntime` service). Off by default: with the switch off the
   * plan layer registers no tool, timer, listener or route.
   */
  superAgent: boolean
  /** Silence after which a topic displays as idle (24h). */
  idleAfterMs: number
  /**
   * Deprecated and ignored: the lifecycle never resolves a topic on its own any
   * more (archiving is a user action). Kept so an existing profile still loads.
   */
  resolveAfterMs: number
  /** Third-layer model fallback (PLAN §5.10). */
  routing: RoutingConfig
  /** Isolation used for work items (PLAN §4.5). */
  isolation: IsolationConfig
  /** Reviewer lifecycle (PLAN §5.4). */
  reviewer: ReviewerConfig
  /** Cross-process merge lock bounds (PLAN-V0.6 §7 T2). */
  merge: MergeConfig
  /** Context-pressure caps every session runs against (PLAN-V0.5 K5). */
  context: ContextConfig
  /** Execution-point guard switches and wait bounds (PLAN-V0.5 K6). */
  execution: ExecutionConfig
}

/**
 * Every omitted configuration field's default.
 *
 * Frozen at each level: the schema and the normalizer read these same objects,
 * so an accidental write would otherwise become a later call's default.
 */
export const CONFIG_DEFAULTS: Readonly<Config> = Object.freeze({
  repoPath: '',
  promptTimeoutMs: 120_000,
  storeRelativePath: '.dsh-cowork/probe/store.json',
  worktreeRelativePath: '.dsh-cowork/worktrees/probe',
  enableDevRoutes: false,
  superAgent: false,
  idleAfterMs: DEFAULT_IDLE_AFTER_MS,
  resolveAfterMs: DEFAULT_RESOLVE_AFTER_MS,
  routing: Object.freeze({
    enabled: true,
    provider: '',
    model: '',
    effort: '',
    timeoutMs: 2_000,
    maxTokens: 256,
  }),
  isolation: Object.freeze({ provider: DEFAULT_ISOLATION_PROVIDER }),
  reviewer: Object.freeze({ reclaim: DEFAULT_REVIEWER_RECLAIM }),
  merge: Object.freeze({ lockWaitMs: DEFAULT_MERGE_LOCK_WAIT_MS }),
  context: Object.freeze({
    handoffTokens: 300_000,
    stopTokens: 400_000,
    executionHandoffTokens: 450_000,
    executionStopTokens: 500_000,
  }),
  execution: Object.freeze({
    guard: true,
    duplicateDenials: true,
    readOnlyMembers: true,
    wait: Object.freeze({
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 900_000,
      intervalMs: 2_000,
      commandTimeoutMs: 30_000,
    }),
  }),
})

const defaults = CONFIG_DEFAULTS

/** The validated plugin configuration, derived from {@link CONFIG_DEFAULTS}. */
export const Config: z<Config> = z.object({
  repoPath: z.string().default(defaults.repoPath),
  promptTimeoutMs: z.number().min(30_000).max(600_000).default(defaults.promptTimeoutMs),
  storeRelativePath: z.string().default(defaults.storeRelativePath),
  worktreeRelativePath: z.string().default(defaults.worktreeRelativePath),
  enableDevRoutes: z.boolean().default(defaults.enableDevRoutes),
  superAgent: z.boolean().default(defaults.superAgent),
  idleAfterMs: z.number().min(0).default(defaults.idleAfterMs),
  resolveAfterMs: z.number().min(0).default(defaults.resolveAfterMs),
  routing: z.object({
    enabled: z.boolean().default(defaults.routing.enabled),
    provider: z.string().default(defaults.routing.provider),
    model: z.string().default(defaults.routing.model),
    effort: z.string().default(defaults.routing.effort),
    timeoutMs: z.number().min(1).default(defaults.routing.timeoutMs),
    maxTokens: z.number().min(1).default(defaults.routing.maxTokens),
  }),
  isolation: z.object({
    provider: z.string().default(defaults.isolation.provider),
  }),
  reviewer: z.object({
    reclaim: z.string().default(defaults.reviewer.reclaim),
  }),
  merge: z.object({
    lockWaitMs: z.number().min(1).default(defaults.merge.lockWaitMs),
  }),
  context: z.object({
    handoffTokens: z.number().min(1).default(defaults.context.handoffTokens),
    stopTokens: z.number().min(1).default(defaults.context.stopTokens),
    executionHandoffTokens: z.number().min(1).default(defaults.context.executionHandoffTokens),
    executionStopTokens: z.number().min(1).default(defaults.context.executionStopTokens),
  }),
  execution: z.object({
    guard: z.boolean().default(defaults.execution.guard),
    duplicateDenials: z.boolean().default(defaults.execution.duplicateDenials),
    readOnlyMembers: z.boolean().default(defaults.execution.readOnlyMembers),
    wait: z.object({
      defaultTimeoutMs: z.number().min(1_000).default(defaults.execution.wait.defaultTimeoutMs),
      maxTimeoutMs: z.number().min(1_000).default(defaults.execution.wait.maxTimeoutMs),
      intervalMs: z.number().min(100).default(defaults.execution.wait.intervalMs),
      commandTimeoutMs: z.number().min(1_000).default(defaults.execution.wait.commandTimeoutMs),
    }),
  }),
})

/**
 * Refuse a cap pair whose stop line is not above its handoff line.
 *
 * A stop line at or below the handoff line would either never warn or refuse
 * before the handoff, so the configuration is refused instead of picking a
 * winner at runtime.
 */
function assertContextCapPair(handoffKey: string, stopKey: string, handoffTokens: number, stopTokens: number): void {
  if (
    !Number.isFinite(handoffTokens)
    || !Number.isFinite(stopTokens)
    || handoffTokens <= 0
    || stopTokens <= handoffTokens
  ) {
    throw new Error(
      `cowork: context.${stopKey} (${String(stopTokens)}) must be greater than `
        + `context.${handoffKey} (${String(handoffTokens)}), both positive`,
    )
  }
}

/**
 * The context caps, defaulted and validated as one contract.
 *
 * The default pair and the dispatcher-mode execution pair are separate: only
 * the session whose title carries the `【执行】` marker selects the second one.
 * Each pair stays one function so the rule has one home.
 */
function normalizeContextConfig(context: Partial<ContextConfig> | null | undefined): ContextConfig {
  const handoffTokens = context?.handoffTokens ?? defaults.context.handoffTokens
  const stopTokens = context?.stopTokens ?? defaults.context.stopTokens
  const executionHandoffTokens = context?.executionHandoffTokens ?? defaults.context.executionHandoffTokens
  const executionStopTokens = context?.executionStopTokens ?? defaults.context.executionStopTokens
  assertContextCapPair('handoffTokens', 'stopTokens', handoffTokens, stopTokens)
  assertContextCapPair('executionHandoffTokens', 'executionStopTokens', executionHandoffTokens, executionStopTokens)
  return { handoffTokens, stopTokens, executionHandoffTokens, executionStopTokens }
}

/** Fill one wait block from the single defaults table. */
function waitConfigOf(
  wait: Partial<WaitConfig> | null | undefined,
): WaitConfig {
  return {
    defaultTimeoutMs: wait?.defaultTimeoutMs ?? defaults.execution.wait.defaultTimeoutMs,
    maxTimeoutMs: wait?.maxTimeoutMs ?? defaults.execution.wait.maxTimeoutMs,
    intervalMs: wait?.intervalMs ?? defaults.execution.wait.intervalMs,
    commandTimeoutMs: wait?.commandTimeoutMs ?? defaults.execution.wait.commandTimeoutMs,
  }
}

/**
 * Refuse a wait window that cannot be satisfied.
 *
 * A maximum below the default would make the documented default unreachable,
 * and a zero-length interval would turn the wait into a busy loop; both are
 * configuration errors, refused at startup instead of picked apart at runtime.
 */
function assertWaitWindow(wait: WaitConfig): void {
  if (!Number.isFinite(wait.maxTimeoutMs) || wait.maxTimeoutMs < wait.defaultTimeoutMs || wait.defaultTimeoutMs < 1_000) {
    throw new Error(
      `cowork: execution.wait.maxTimeoutMs (${String(wait.maxTimeoutMs)}) must be at least `
        + `execution.wait.defaultTimeoutMs (${String(wait.defaultTimeoutMs)}), both at least 1000`,
    )
  }
  if (!Number.isFinite(wait.intervalMs) || wait.intervalMs < 100) {
    throw new Error(`cowork: execution.wait.intervalMs (${String(wait.intervalMs)}) must be at least 100`)
  }
  if (!Number.isFinite(wait.commandTimeoutMs) || wait.commandTimeoutMs < 1_000) {
    throw new Error(`cowork: execution.wait.commandTimeoutMs (${String(wait.commandTimeoutMs)}) must be at least 1000`)
  }
}

/** The execution settings, defaulted and validated as one contract. */
function normalizeExecutionConfig(
  execution: (Partial<ExecutionConfig> & { wait?: Partial<WaitConfig> | null }) | null | undefined,
): ExecutionConfig {
  const wait = waitConfigOf(execution?.wait)
  assertWaitWindow(wait)
  return {
    guard: execution?.guard ?? defaults.execution.guard,
    duplicateDenials: execution?.duplicateDenials ?? defaults.execution.duplicateDenials,
    readOnlyMembers: execution?.readOnlyMembers ?? defaults.execution.readOnlyMembers,
    wait,
  }
}

/** Fill one merge block from the single defaults table. */
function normalizeMergeConfig(merge: Partial<MergeConfig> | null | undefined): MergeConfig {
  return { lockWaitMs: merge?.lockWaitMs ?? defaults.merge.lockWaitMs }
}

/** The top-level scalar settings, filled from the single defaults table. */
function normalizeScalarConfig(
  config: Partial<Config>,
): Pick<Config, 'repoPath' | 'promptTimeoutMs' | 'storeRelativePath' | 'worktreeRelativePath'
  | 'enableDevRoutes' | 'superAgent' | 'idleAfterMs' | 'resolveAfterMs'> {
  return {
    repoPath: config.repoPath ?? defaults.repoPath,
    promptTimeoutMs: config.promptTimeoutMs ?? defaults.promptTimeoutMs,
    storeRelativePath: config.storeRelativePath ?? defaults.storeRelativePath,
    worktreeRelativePath: config.worktreeRelativePath ?? defaults.worktreeRelativePath,
    enableDevRoutes: config.enableDevRoutes ?? defaults.enableDevRoutes,
    superAgent: config.superAgent ?? defaults.superAgent,
    idleAfterMs: config.idleAfterMs ?? defaults.idleAfterMs,
    resolveAfterMs: config.resolveAfterMs ?? defaults.resolveAfterMs,
  }
}

/**
 * Fill every omitted configuration field from {@link CONFIG_DEFAULTS}.
 *
 * The host feeds `apply` a schema-validated `Config`, but tests and future
 * embedders construct one by hand; routing must not crash because one nested
 * object is missing. Every fallback is read from the same table the schema uses.
 */
export function normalizeConfig(
  config: Partial<Config> & {
    routing?: Partial<RoutingConfig> | null
    isolation?: Partial<IsolationConfig> | null
    reviewer?: Partial<ReviewerConfig> | null
    merge?: Partial<MergeConfig> | null
    context?: Partial<ContextConfig> | null
    execution?: (Partial<ExecutionConfig> & { wait?: Partial<WaitConfig> | null }) | null
  },
): Config {
  return {
    ...normalizeScalarConfig(config),
    routing: {
      enabled: config.routing?.enabled ?? defaults.routing.enabled,
      provider: config.routing?.provider ?? defaults.routing.provider,
      model: config.routing?.model ?? defaults.routing.model,
      effort: config.routing?.effort ?? defaults.routing.effort,
      timeoutMs: config.routing?.timeoutMs ?? defaults.routing.timeoutMs,
      maxTokens: config.routing?.maxTokens ?? defaults.routing.maxTokens,
    },
    isolation: {
      provider: config.isolation?.provider ?? defaults.isolation.provider,
    },
    reviewer: {
      reclaim: config.reviewer?.reclaim ?? defaults.reviewer.reclaim,
    },
    merge: normalizeMergeConfig(config.merge),
    context: normalizeContextConfig(config.context),
    execution: normalizeExecutionConfig(config.execution),
  }
}
