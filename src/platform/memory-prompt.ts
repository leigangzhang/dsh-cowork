/**
 * Per-agent system-prompt sections: the project memory block (`cowork:memory`,
 * master and topic) and the master's authoritative project snapshot
 * (`cowork:status`, R12).
 *
 * The module owns no host or filesystem code: `registerMemoryPrompt` takes
 * structural ports (`MemoryPromptHost` / `MemoryPromptDeps`), so filtering,
 * caching and lifecycle stay unit-testable without a running DSH host. The
 * plugin wires the real agent registry and project store in src/index.ts.
 *
 * Why `text` is a function: DSH re-evaluates it on every prompt assembly, which
 * is what makes memory written *after* the agent was created show up without
 * re-registering the section. The digest cache keeps the produced text stable
 * (and the assembly byte-identical) while the rendered memory has not changed.
 * The status section uses the same per-agent registration and cache; only its
 * name, order, preset filter, and render port differ.
 */

/** Section id shared by every cowork agent preset; one section per agent. */
export const COWORK_MEMORY_SECTION = 'cowork:memory'

/** Sorted late: project memory is context, not an override of the base prompt. */
export const COWORK_MEMORY_ORDER = 900

/**
 * Only cowork business agents get project memory; other presets must stay
 * untouched. `cowork-master` and `cowork-topic` are the current presets. The
 * reviewer is deliberately absent: it judges evidence and must not inherit the
 * project's own memory framing.
 */
export const COWORK_MEMORY_PRESETS: readonly string[] = ['cowork-master', 'cowork-topic']

/** Structural mirror of the host's system-prompt section descriptor. */
export interface MemoryPromptSectionInput {
  name: string
  order: number
  text: string | ((context: unknown) => string)
  interpolate?: boolean
}

/**
 * The slice of a DSH agent this module needs. `id` is the identity used for
 * dedupe; `ctx.systemPrompt.section` registers into that agent's scope only,
 * so the section never leaks into another agent's assembly.
 */
export interface MemoryPromptAgent {
  readonly id: string
  readonly session: { readonly header: { readonly cwd?: string; readonly agentPreset?: string } }
  readonly ctx: { readonly systemPrompt: { section(section: MemoryPromptSectionInput): () => void } }
}

/** Agent registry port. The disposer returned by `onAgentCreated` is tracked. */
export interface MemoryPromptHost {
  onAgentCreated(listener: (payload: { agent: MemoryPromptAgent; source?: string }) => void): () => void
  listAgents(): readonly MemoryPromptAgent[]
}

/** One rendered memory block plus the digest that identifies its content. */
export interface MemoryRender {
  text: string
  digest: string
}

/**
 * Injected IO. `resolveProjectRoot` decides whether a cwd belongs to an
 * initialized cowork project; `null` means "not ours, do not inject".
 */
export interface MemoryPromptDeps {
  resolveProjectRoot(cwd: string): string | null
  renderMemory(repoPath: string): MemoryRender | null
  log?(message: string): void
}

/** Handle returned by `registerMemoryPrompt`; every getter is a copy. */
export interface MemoryPromptRegistration {
  dispose(): void
  registered(): readonly string[]
  /** Number of distinct agents whose registration was rejected; never per event. */
  duplicateSkipped(): number
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What distinguishes one cowork prompt section from another. */
interface SectionSpec {
  name: string
  order: number
  presets: readonly string[]
  /** Word used in log lines: `memory` or `status`. */
  label: string
}

/** The IO one section needs; `render` is the memory or status port. */
interface SectionDeps {
  resolveProjectRoot(cwd: string): string | null
  render(repoPath: string): MemoryRender | null
  log?(message: string): void
}

/**
 * Register one section for every current and future agent of `spec.presets`.
 *
 * Order matters: the listener is attached before `listAgents()` is drained, so
 * an agent created between the two calls cannot be missed.
 *
 * Failures are contained per agent: a section name collision (for example a
 * second plugin instance, or a hot reload that left the old section in place)
 * is counted, logged, and does not stop the remaining agents.
 */
function registerSection(
  host: MemoryPromptHost,
  spec: SectionSpec,
  deps: SectionDeps,
): MemoryPromptRegistration {
  const registeredIds: string[] = []
  const sectionDisposers: Array<() => void> = []
  /** Agents we already attempted, so a repeated event cannot register twice. */
  const attempted = new Set<string>()
  /**
   * Agent ids whose registration threw. A set, not a counter: the host can
   * replay the same agent (list + create event, restore after hot reload), and
   * `duplicateSkipped()` must report the number of *agents* that collided, not
   * the number of failed attempts.
   */
  const duplicateAgents = new Set<string>()
  let disposed = false
  let unsubscribe: (() => void) | null = null

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    if (unsubscribe !== null) {
      const off = unsubscribe
      unsubscribe = null
      off()
    }
    // Explicit release: a section disposer left uncalled survives the plugin
    // unload and keeps the old provider alive inside a live agent.
    for (const releaseSection of sectionDisposers.splice(0)) {
      try {
        releaseSection()
      } catch (error) {
        deps.log?.(`cowork: ${spec.label} section disposer failed: ${describeError(error)}`)
      }
    }
    registeredIds.length = 0
    attempted.clear()
    duplicateAgents.clear()
  }

  const tryRegister = (agent: MemoryPromptAgent | undefined): void => {
    if (disposed || agent === undefined || agent === null) return
    if (typeof agent.id !== 'string' || agent.id.length === 0) return
    if (attempted.has(agent.id)) return

    const header = agent.session?.header
    const preset = header?.agentPreset
    if (typeof preset !== 'string' || !spec.presets.includes(preset)) return

    const cwd = header?.cwd
    if (typeof cwd !== 'string' || cwd.trim().length === 0) return

    let repoPath: string | null
    try {
      repoPath = deps.resolveProjectRoot(cwd)
    } catch (error) {
      deps.log?.(`cowork: project lookup failed for agent ${agent.id}: ${describeError(error)}`)
      return
    }
    if (repoPath === null) return
    const projectRoot = repoPath

    // Cache is per agent: two agents on different projects must never share a
    // rendered block, and one agent's digest must not mask another's change.
    let cachedDigest: string | null = null
    let cachedText = ''
    const provider = (_context: unknown): string => {
      if (disposed) return ''
      const render = deps.render(projectRoot)
      if (render === null) {
        // No block right now (project index gone, memory file unreadable, or
        // every entry filtered out). Drop the cache: keeping it would let a
        // later render whose digest happens to equal the stale one return the
        // old text after the memory had already disappeared.
        cachedDigest = null
        cachedText = ''
        return ''
      }
      if (cachedDigest === render.digest) return cachedText
      cachedDigest = render.digest
      cachedText = render.text
      return cachedText
    }

    attempted.add(agent.id)
    try {
      const releaseSection = agent.ctx.systemPrompt.section({
        name: spec.name,
        order: spec.order,
        interpolate: false,
        text: provider,
      })
      if (typeof releaseSection !== 'function') {
        throw new Error(`${spec.name}: section() returned no disposer`)
      }
      sectionDisposers.push(releaseSection)
      registeredIds.push(agent.id)
    } catch (error) {
      duplicateAgents.add(agent.id)
      deps.log?.(`cowork: ${spec.label} section registration failed for agent ${agent.id}: ${describeError(error)}`)
    }
  }

  unsubscribe = host.onAgentCreated((payload) => {
    tryRegister(payload?.agent)
  })

  // Hot reload / late plugin mount: agents may already exist before we attach.
  for (const agent of host.listAgents()) tryRegister(agent)

  return {
    dispose,
    registered: () => registeredIds.slice(),
    duplicateSkipped: () => duplicateAgents.size,
  }
}

/**
 * Register the memory section for every current and future cowork agent of
 * {@link COWORK_MEMORY_PRESETS}.
 *
 * @param host Agent registry port.
 * @param deps Project lookup, memory render, and log ports.
 * @returns The registration handle.
 */
export function registerMemoryPrompt(
  host: MemoryPromptHost,
  deps: MemoryPromptDeps,
): MemoryPromptRegistration {
  return registerSection(
    host,
    { name: COWORK_MEMORY_SECTION, order: COWORK_MEMORY_ORDER, presets: COWORK_MEMORY_PRESETS, label: 'memory' },
    {
      resolveProjectRoot: (cwd) => deps.resolveProjectRoot(cwd),
      render: (repoPath) => deps.renderMemory(repoPath),
      log: deps.log,
    },
  )
}

/** Section id of the master's project snapshot. */
export const COWORK_STATUS_SECTION = 'cowork:status'

/** After project memory: the snapshot is the latest fact, read last. */
export const COWORK_STATUS_ORDER = 910

/** Only the master states project counts; topics read `cowork_project_status`. */
const COWORK_STATUS_PRESETS: readonly string[] = ['cowork-master']

/** Upper bound of the rendered snapshot, in code points. */
export const STATUS_MAX_CHARS = 1500

/** Most titles one status line lists before `+N more`. */
const STATUS_TITLES_PER_LINE = 10

/** Most code points of one activity summary in the snapshot. */
const STATUS_ACTIVITY_MAX_CHARS = 160

/** Most code points of the reason an unavailable snapshot quotes. */
const STATUS_ERROR_MAX_CHARS = 300

/** Topic statuses in display order. */
const STATUS_ORDER = ['active', 'idle', 'resolved'] as const

/** Everything the master's status section states, read from the project files. */
export interface StatusSnapshot {
  readonly topics: readonly { readonly title: string; readonly status: string; readonly blocked: boolean }[]
  /** Request records that are not terminal yet. */
  readonly pendingRequests: number
  /** Work items whose topic passed review and that are neither merged nor abandoned. */
  readonly acceptedUnmerged: readonly { readonly title: string; readonly branch: string }[]
  /** The newest activity events, oldest first; the caller bounds the count. */
  readonly recentActivity: readonly { readonly time: string; readonly summary: string }[]
}

/** Cut text to at most `limit` code points, marking the cut with `…`. */
function clipText(text: string, limit: number): string {
  const points = Array.from(text)
  return points.length <= limit ? text : `${points.slice(0, limit - 1).join('')}…`
}

/** One `- <status>: "a", "b" [blocked]` line, bounded to ten titles. */
function topicLine(status: string, topics: StatusSnapshot['topics']): string {
  const titles = topics.map((topic) => `"${topic.title}"${topic.blocked ? ' [blocked]' : ''}`)
  const shown = titles.slice(0, STATUS_TITLES_PER_LINE)
  const more = titles.length - shown.length
  return `- ${status}: ${shown.join(', ')}${more > 0 ? `, +${more} more` : ''}`
}

/** The text lines of one readable snapshot. */
function statusLines(snapshot: StatusSnapshot): string[] {
  const byStatus = STATUS_ORDER.map((status) => [status, snapshot.topics.filter((topic) => topic.status === status)] as const)
  const blocked = snapshot.topics.filter((topic) => topic.blocked).length
  const lines = [
    'Cowork project status (authoritative: state topic counts and statuses only from this section).',
    `Topics: ${byStatus.map(([status, topics]) => `${topics.length} ${status}`).join(', ')}; ${blocked} blocked.`,
    ...byStatus.filter(([, topics]) => topics.length > 0).map(([status, topics]) => topicLine(status, topics)),
    `Pending inbox requests: ${snapshot.pendingRequests}.`,
    snapshot.acceptedUnmerged.length === 0
      ? 'Accepted but not merged: none.'
      : `Accepted but not merged: ${snapshot.acceptedUnmerged.map((item) => `"${item.title}" (${item.branch})`).join(', ')}.`,
  ]
  if (snapshot.recentActivity.length === 0) return [...lines, 'Recent activity (oldest first): none.']
  return [
    ...lines,
    'Recent activity (oldest first):',
    ...snapshot.recentActivity.map((event) => `- ${event.time} ${clipText(event.summary, STATUS_ACTIVITY_MAX_CHARS)}`),
  ]
}

/**
 * Render the master's status section text. Deterministic: the same snapshot
 * gives the same bytes, so an unchanged project keeps the prompt cache hit
 * (the caller digests the text for {@link MemoryRender}). `{ error }` renders an explicit "unavailable" line that tells the
 * master not to state counts, instead of an empty section it could fill in.
 *
 * @param snapshot The project snapshot, or the reason it could not be read.
 * @returns The bounded section text.
 */
export function renderStatusSnapshot(snapshot: StatusSnapshot | { readonly error: string }): string {
  return 'error' in snapshot
    ? `Cowork project status is unavailable (${clipText(snapshot.error, STATUS_ERROR_MAX_CHARS)}). Do not state topic counts or statuses; call cowork_project_status instead.`
    : clipText(statusLines(snapshot).join('\n'), STATUS_MAX_CHARS)
}

/** Injected IO of the status section; `renderStatus` reads the project synchronously. */
export interface StatusPromptDeps {
  resolveProjectRoot(cwd: string): string | null
  renderStatus(repoPath: string): MemoryRender | null
  log?(message: string): void
}

/**
 * Register the `cowork:status` section for every current and future master
 * agent. The provider re-renders the snapshot on every prompt assembly.
 *
 * @param host Agent registry port.
 * @param deps Project lookup, status render, and log ports.
 * @returns The registration handle.
 */
export function registerStatusPrompt(host: MemoryPromptHost, deps: StatusPromptDeps): MemoryPromptRegistration {
  return registerSection(
    host,
    { name: COWORK_STATUS_SECTION, order: COWORK_STATUS_ORDER, presets: COWORK_STATUS_PRESETS, label: 'status' },
    {
      resolveProjectRoot: (cwd) => deps.resolveProjectRoot(cwd),
      render: (repoPath) => deps.renderStatus(repoPath),
      log: deps.log,
    },
  )
}
