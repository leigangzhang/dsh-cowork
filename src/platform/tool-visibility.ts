/**
 * Per-role model-visible tool trimming (V0.7 L8, INV-COST-1).
 *
 * The host exposes `agent.ctx.tools.restrict({ allow, deny })`, scoped to one
 * agent and disposed with it. On every `agent/created` event this module reads
 * the agent's visible tools (`tools.schemas(agent)` on older hosts,
 * `tools.getAll(agent)` on DSH 0.4+) and denies the ones its cowork role must
 * not see:
 *
 * - master: `dev_*` tools (environment-changing tooling is never cowork work)
 *   and the plan-layer tools whose `TOOL_ACCESS` admits no master;
 * - topic: the plan-layer tools whose `TOOL_ACCESS` admits no topic;
 * - reviewer: `cowork_checkout_merge`, `cowork_route`, `cowork_review_request`
 *   (the transcript claim's forbidden surface) and every plan-layer tool.
 *
 * A host without the scoped restrict and schema-reading API, or a restriction
 * the host refuses, is logged and left uninstalled: the plugin keeps its
 * previous behavior instead of failing startup or silently pretending it
 * trimmed.
 */
import { TOOL_ACCESS, TOOL_NAMES } from '../protocol/index.js'
import {
  MASTER_PRESET_ID,
  REVIEWER_PRESET_ID,
  TOPIC_PRESET_ID,
} from './presets.js'

/** Tools a reviewer must never see (transcript claim `presets#role-tool-isolation`). */
export const REVIEWER_FORBIDDEN_TOOLS = Object.freeze([
  'cowork_checkout_merge',
  'cowork_route',
  'cowork_review_request',
] as const)

/** Prefix of environment-changing developer tools a master must not see. */
export const DEV_TOOL_PREFIX = 'dev_'

/** The three cowork roles that receive a restriction. */
export type CoworkRole = 'master' | 'topic' | 'reviewer'

/** Preset id of each restricted role. */
export const ROLE_PRESETS: Readonly<Record<CoworkRole, string>> = Object.freeze({
  master: MASTER_PRESET_ID,
  topic: TOPIC_PRESET_ID,
  reviewer: REVIEWER_PRESET_ID,
})

/** The cowork role of one agent preset, or `null` for every other preset. */
export function coworkRoleOfPreset(preset: string | undefined): CoworkRole | null {
  if (preset === MASTER_PRESET_ID) return 'master'
  if (preset === TOPIC_PRESET_ID) return 'topic'
  if (preset === REVIEWER_PRESET_ID) return 'reviewer'
  return null
}

const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set(TOOL_NAMES)

/** Whether a plan-layer tool denies this role in `TOOL_ACCESS`. */
function planToolDeniedForRole(role: CoworkRole, name: string): boolean {
  if (!PLAN_TOOL_NAMES.has(name)) return false
  if (role === 'reviewer') return true
  const access = TOOL_ACCESS[name as keyof typeof TOOL_ACCESS]
  return !access.roles.includes(role)
}

/**
 * The tool names to deny for one role, restricted to tools currently visible.
 *
 * @param role Cowork role.
 * @param visibleNames Every tool name the agent currently sees.
 * @returns Names to pass to `tools.restrict({ deny })`.
 */
export function deniedToolsForRole(role: CoworkRole, visibleNames: readonly string[]): string[] {
  const denied = new Set<string>()
  for (const name of visibleNames) {
    if (role === 'master' && name.startsWith(DEV_TOOL_PREFIX)) denied.add(name)
    if (role === 'reviewer' && (REVIEWER_FORBIDDEN_TOOLS as readonly string[]).includes(name)) denied.add(name)
    if (planToolDeniedForRole(role, name)) denied.add(name)
  }
  return [...denied]
}

/**
 * The visible tool set one role keeps, as a pure projection over names.
 *
 * @param role Cowork role.
 * @param visibleNames Every tool name currently visible.
 * @returns Names the role may keep seeing.
 */
export function visibleToolsForRole(role: CoworkRole, visibleNames: readonly string[]): string[] {
  const denied = new Set(deniedToolsForRole(role, visibleNames))
  return visibleNames.filter((name) => !denied.has(name))
}

/** The structural slice of a scoped tools service this module needs. */
export interface ScopedToolsService {
  restrict?(filter: { readonly deny?: readonly string[]; readonly allow?: readonly string[] }): (() => void) | void
  schemas?(scope?: unknown): readonly { readonly name?: unknown }[]
  getAll?(scope?: unknown): readonly { readonly name?: unknown }[]
}

/** The slice of a host agent this module reads. */
export interface ToolVisibilityAgent {
  readonly id: string
  readonly session?: { readonly header?: { readonly agentPreset?: unknown } }
  readonly ctx?: { readonly tools?: ScopedToolsService }
}

/** The agent registry slice this module subscribes to. */
export interface ToolVisibilityHost {
  onAgentCreated(listener: (payload: { agent: ToolVisibilityAgent; source?: string }) => void): () => void
  listAgents(): readonly ToolVisibilityAgent[]
}

/** Injected edge for a host whose global tool registry answers schemas. */
export interface ToolVisibilityOptions {
  /** Fallback schema reader when the agent scope exposes none. */
  schemas?(agent: ToolVisibilityAgent): readonly { readonly name?: unknown }[] | undefined
  /** Fallback tool-list reader for DSH 0.4+ when the agent scope exposes none. */
  getAll?(agent: ToolVisibilityAgent): readonly { readonly name?: unknown }[] | undefined
  log?(message: string): void
}

/** Lifecycle handle; `dispose` releases the listener and every installed restriction. */
export interface ToolVisibilityRegistration {
  dispose(): void
  restricted(): readonly string[]
  skipped(): readonly string[]
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toolNamesOf(rows: readonly { readonly name?: unknown }[]): string[] {
  return rows.flatMap((row) => (typeof row?.name === 'string' && row.name !== '' ? [row.name] : []))
}

interface RestrictableTools extends ScopedToolsService {
  restrict(filter: { readonly deny?: readonly string[]; readonly allow?: readonly string[] }): (() => void) | void
}

type VisibleToolsRead =
  | { readonly ok: true; readonly tools: RestrictableTools; readonly names: string[] }
  | { readonly ok: false; readonly skip: string }

type VisibleToolReader = (agent: ToolVisibilityAgent) => readonly { readonly name?: unknown }[] | undefined

function visibleToolReader(agent: ToolVisibilityAgent, options: ToolVisibilityOptions): VisibleToolReader | undefined {
  const tools = agent.ctx?.tools
  if (typeof tools?.schemas === 'function') return tools.schemas.bind(tools)
  if (typeof tools?.getAll === 'function') return tools.getAll.bind(tools)
  return options.schemas ?? options.getAll
}

function readVisibleTools(agent: ToolVisibilityAgent, options: ToolVisibilityOptions): VisibleToolsRead {
  const tools = agent.ctx?.tools
  const read = visibleToolReader(agent, options)
  if (tools === undefined || typeof tools.restrict !== 'function' || read === undefined) {
    return { ok: false, skip: 'was not installed: the host exposes no scoped tools.schemas/getAll/restrict' }
  }
  try {
    return { ok: true, tools: tools as RestrictableTools, names: toolNamesOf(read(agent) ?? []) }
  } catch (error) {
    return { ok: false, skip: `could not read the visible tools: ${describeError(error)}` }
  }
}

function roleOfAgent(agent: ToolVisibilityAgent): CoworkRole | null {
  const rawPreset = agent.session?.header?.agentPreset
  return coworkRoleOfPreset(typeof rawPreset === 'string' ? rawPreset : undefined)
}

/**
 * Install the per-role restrictions on current and future agents.
 *
 * @param host Agent registry (list + created listener).
 * @param options Optional fallback schema reader and log sink.
 * @returns Handle exposing the installed and skipped agent ids.
 */
export function registerToolVisibility(
  host: ToolVisibilityHost,
  options: ToolVisibilityOptions = {},
): ToolVisibilityRegistration {
  const log = options.log ?? (() => {})
  const disposers = new Map<string, () => void>()
  const handled = new Set<string>()
  const restrictedIds: string[] = []
  const skippedIds: string[] = []
  let disposed = false

  const install = (agent: ToolVisibilityAgent): void => {
    if (disposed || handled.has(agent.id)) return
    handled.add(agent.id)
    const role = roleOfAgent(agent)
    if (role === null) return
    const read = readVisibleTools(agent, options)
    if (!read.ok) {
      skippedIds.push(agent.id)
      log(`cowork tool visibility for ${agent.id} (${role}) ${read.skip}`)
      return
    }
    const denied = deniedToolsForRole(role, read.names)
    if (denied.length === 0) return
    try {
      const dispose = read.tools.restrict({ deny: denied })
      if (typeof dispose === 'function') disposers.set(agent.id, dispose)
      restrictedIds.push(agent.id)
    } catch (error) {
      skippedIds.push(agent.id)
      log(`cowork tool visibility for ${agent.id} (${role}) was refused by the host: ${describeError(error)}`)
    }
  }

  const off = host.onAgentCreated((payload) => {
    try {
      install(payload.agent)
    } catch (error) {
      log(`cowork tool visibility failed for an agent: ${describeError(error)}`)
    }
  })
  for (const agent of host.listAgents()) install(agent)

  return {
    dispose() {
      if (disposed) return
      disposed = true
      off()
      for (const [agentId, dispose] of disposers) {
        try {
          dispose()
        } catch (error) {
          log(`cowork tool visibility disposer for ${agentId} failed: ${describeError(error)}`)
        }
      }
      disposers.clear()
    },
    restricted() {
      return [...restrictedIds]
    },
    skipped() {
      return [...skippedIds]
    },
  }
}

/** The Cordis-like host context slice used to own the visibility effect. */
export interface ToolVisibilityContext {
  readonly tools?: {
    schemas?(scope?: unknown): readonly { readonly name?: unknown }[]
    getAll?(scope?: unknown): readonly { readonly name?: unknown }[]
  }
  readonly logger?: { warn?(message: string): void }
  effect(callback: () => () => void, label: string): unknown
}

/** The structural input accepted by {@link installRoleToolVisibility}. */
interface RoleVisibilityHost {
  readonly tools?: ToolVisibilityContext['tools']
  readonly logger?: ToolVisibilityContext['logger']
  effect(callback: () => () => void, label: string): unknown
}

/**
 * Wire the visibility registration into one plugin fiber.
 *
 * @param ctx Host context that owns the effect.
 * @param host Agent registry the plugin exposes to prompt sections.
 */
export function installRoleToolVisibility(ctx: unknown, host: unknown): void {
  const scope = ctx as RoleVisibilityHost
  const schemas = scope.tools?.schemas
  const getAll = scope.tools?.getAll
  scope.effect(() => {
    const registration = registerToolVisibility(host as ToolVisibilityHost, {
      ...(typeof schemas === 'function'
        ? { schemas: (agent: ToolVisibilityAgent) => schemas.call(scope.tools, agent) }
        : {}),
      ...(typeof getAll === 'function'
        ? { getAll: (agent: ToolVisibilityAgent) => getAll.call(scope.tools, agent) }
        : {}),
      log: (message) => scope.logger?.warn?.(`cowork: ${message}`),
    })
    return () => registration.dispose()
  }, 'dsh-cowork: role tool visibility')
}
