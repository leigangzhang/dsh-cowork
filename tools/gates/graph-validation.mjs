/**
 * Gate-graph declaration validation for `tools/gates/scheduler.mjs`.
 *
 * `validateGraph` rejects a graph the scheduler cannot run before the first
 * process starts. The same validator runs in `npm run check:rules-self-test` against
 * synthetic counterexamples, and the gate-graph guard asserts the error text.
 * The field validators under `gateProblems` keep every message and check order
 * stable, so a rejected graph names each problem it finds.
 */

import { REACH } from '../invariant-rules.mjs'
import {
  HEAVY_JOB_RESERVE_MS,
  GATE_SUMMARY_KINDS,
  HEAVY_JOB_TIMEOUT_MS,
  HOST_ROLES,
  NIGHTLY_JOB_RESERVE_MS,
  NIGHTLY_JOB_TIMEOUT_MS,
} from './graph.mjs'
import { cleanupGraceMs } from './process.mjs'

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''

/**
 * The dependency cycle in a gate graph, if any.
 *
 * @param {Map<string, Set<string>>} edges Gate id to the ids it depends on.
 * @returns {string[] | null} The cycle as ids, with the first id repeated last.
 */
function findCycle(edges) {
  const state = new Map()
  const stack = []
  const visit = (id) => {
    state.set(id, 1)
    stack.push(id)
    for (const next of edges.get(id) ?? []) {
      if (state.get(next) === 1) return [...stack.slice(stack.indexOf(next)), next]
      if (state.get(next) !== 2) {
        const cycle = visit(next)
        if (cycle !== null) return cycle
      }
    }
    stack.pop()
    state.set(id, 2)
    return null
  }
  for (const id of edges.keys()) {
    if (state.get(id) === 2) continue
    const cycle = visit(id)
    if (cycle !== null) return cycle
  }
  return null
}

/**
 * Problems in one gate declaration.
 *
 * @param {object} gate Declared gate.
 * @param {number} index Declaration index, for unnamed gates.
 * @param {{ids: Set<string>, resources: object, releaseLanes: string[]}} ctx Validated siblings.
 * @returns {string[]} Violations.
 */
function gateProblems(gate, index, ctx) {
  if (!isObject(gate)) return [`gates[${index}] must be an object`]
  const label = nonEmptyString(gate.id) ? `gate "${gate.id}"` : `gates[${index}]`
  return [
    ...gateShapeProblems(gate, label),
    ...gateDependencyProblems(gate, label, ctx),
    ...gateResourceProblem(gate, label, ctx),
    ...gateExclusiveProblem(gate, label),
    ...gateReachProblem(gate, label),
    ...gateInputProblems(gate, label),
    ...gateReuseProblems(gate, label),
    ...gateRequiresBuildProblem(gate, label),
    ...gateShardsProblem(gate, label),
    ...gateBooleanAndRetryProblems(gate, label),
    ...gateReleaseLaneProblem(gate, label, ctx),
    ...gatePrepareProblem(gate, label),
    ...gateRolesProblem(gate, label),
    ...gateHostRoleProblem(gate, label),
    ...gateBaseProblem(gate, label),
    ...gateTimeoutProblem(gate, label),
    ...gateCleanupBudgetProblem(gate, label),
    ...gateSummaryProblem(gate, label),
  ]
}

/** The id/label/command/args/env shape problems, in declaration order. */
function gateShapeProblems(gate, label) {
  const problems = []
  if (!nonEmptyString(gate.id)) problems.push(`${label} needs a non-empty id`)
  if (!nonEmptyString(gate.label)) problems.push(`${label} needs a non-empty label`)
  if (!nonEmptyString(gate.command)) problems.push(`${label} needs a non-empty command`)
  if (!isStringArray(gate.args)) problems.push(`${label} args must be an array of strings`)
  if (!isObject(gate.env) || !Object.values(gate.env).every((value) => typeof value === 'string')) {
    problems.push(`${label} env must map variable names to strings`)
  }
  return problems
}

/** The `needs`/`after` reference problems, in field order. */
function gateDependencyProblems(gate, label, ctx) {
  const problems = []
  for (const field of ['needs', 'after']) {
    if (!isStringArray(gate[field])) {
      problems.push(`${label} ${field} must be an array of gate ids`)
      continue
    }
    for (const ref of gate[field]) {
      if (ref === gate.id) problems.push(`${label} lists itself in ${field}`)
      else if (!ctx.ids.has(ref)) problems.push(`${label} ${field} references unknown gate "${ref}"`)
    }
  }
  return problems
}

/** The unknown-resource problem, when the gate declares one. */
function gateResourceProblem(gate, label, ctx) {
  if (gate.resource !== null && !(typeof gate.resource === 'string' && Object.hasOwn(ctx.resources, gate.resource))) {
    return [`${label} references unknown resource ${JSON.stringify(gate.resource)}`]
  }
  return []
}

/** The `exclusive` type problem, when it is not a boolean. */
function gateExclusiveProblem(gate, label) {
  return typeof gate.exclusive === 'boolean' ? [] : [`${label} exclusive must be a boolean`]
}

/** The `reach` problem, when it is not a list of known reaches. */
function gateReachProblem(gate, label) {
  if (!isStringArray(gate.reach) || !gate.reach.every((value) => REACH.includes(value))) {
    return [`${label} reach must list values from ${REACH.join('|')}`]
  }
  return []
}

/** The `inputs` problems: the field shape, then each glob's bounds. */
function gateInputProblems(gate, label) {
  if (!isStringArray(gate.inputs)) return [`${label} inputs must be an array of globs`]
  const problems = []
  for (const pattern of gate.inputs) {
    if (pattern.trim() === '' || pattern.startsWith('/') || pattern.includes('\\') || pattern.split('/').includes('..')) {
      problems.push(`${label} input ${JSON.stringify(pattern)} must be a repo-relative POSIX glob`)
    }
  }
  return problems
}

/** The reuse problems: the policy, then its input and exclusive rules. */
function gateReuseProblems(gate, label) {
  const problems = []
  const reuse = gate.reuse === undefined ? 'never' : gate.reuse
  if (reuse !== 'never' && reuse !== 'inputs') problems.push(`${label} reuse must be "never" or "inputs"`)
  if (reuse === 'inputs') {
    if (!isStringArray(gate.inputs) || gate.inputs.length === 0) {
      problems.push(`${label} is reusable but declares no inputs; list its input globs or set reuse to "never"`)
    }
    if (gate.exclusive === true) {
      problems.push(`${label} is exclusive and must not be reusable; an exclusive gate measures the current machine`)
    }
  }
  return problems
}

/** The `requiresBuild` type problem, when it is not a boolean. */
function gateRequiresBuildProblem(gate, label) {
  return typeof gate.requiresBuild === 'boolean' ? [] : [`${label} requiresBuild must be a boolean`]
}

/** The `shards` problem, when it is not a non-negative integer. */
function gateShardsProblem(gate, label) {
  if (!Number.isSafeInteger(gate.shards) || gate.shards < 0) return [`${label} shards must be a non-negative integer`]
  return []
}

/** The boolean and retry problems, in declaration order. */
function gateBooleanAndRetryProblems(gate, label) {
  const problems = []
  if (typeof gate.allowFailure !== 'boolean') problems.push(`${label} allowFailure must be a boolean`)
  if (typeof gate.testGate !== 'boolean') problems.push(`${label} testGate must be a boolean`)
  if (!Number.isSafeInteger(gate.retries) || gate.retries < 0) problems.push(`${label} retries must be a non-negative integer`)
  if (gate.retryReason !== null && !nonEmptyString(gate.retryReason)) {
    problems.push(`${label} retryReason must be a non-empty string or null`)
  }
  problems.push(...retryConfigProblems(gate, label))
  return problems
}

/** The retry-rule problems, only when the gate declares a positive retry count. */
function retryConfigProblems(gate, label) {
  if (!(gate.retries > 0)) return []
  const problems = []
  if (gate.testGate === true) problems.push(`${label} is a test gate and must not set retries`)
  if (!nonEmptyString(gate.retryReason)) problems.push(`${label} sets retries without a retryReason`)
  return problems
}

/** The `releaseLane` problem, when its lane is not declared. */
function gateReleaseLaneProblem(gate, label, ctx) {
  if (gate.releaseLane !== null && !ctx.releaseLanes.includes(gate.releaseLane)) {
    return [`${label} releaseLane ${JSON.stringify(gate.releaseLane)} is not declared in releaseLanes`]
  }
  return []
}

/** The `prepare` problem, when it names an unknown preparation. */
function gatePrepareProblem(gate, label) {
  if (gate.prepare != null && gate.prepare !== 'record-lanes') {
    return [`${label} prepare must be null or "record-lanes"`]
  }
  return []
}

/**
 * The `roles` declaration problems: an expanded host gate lists the roles it
 * came from, and each instance's `hostRole` must be one of them.
 */
function gateRolesProblem(gate, label) {
  if (gate.roles == null) return []
  if (!isStringArray(gate.roles)) return [`${label} roles must be an array of host roles`]
  return [...gateRoleNameProblems(gate.roles, label), ...gateRoleMembershipProblems(gate, label)]
}

/** Duplicate and unknown role names in one `roles` list. */
function gateRoleNameProblems(roles, label) {
  const problems = []
  if (new Set(roles).size !== roles.length) problems.push(`${label} roles must not repeat a role`)
  for (const role of roles) {
    if (!HOST_ROLES.includes(role)) problems.push(`${label} roles must use ${HOST_ROLES.join('|')}`)
  }
  return problems
}

/** Whether one expanded instance's `hostRole` matches its declared roles. */
function gateRoleMembershipProblems(gate, label) {
  if (gate.roles.length === 0) return []
  if (gate.hostRole == null) return [`${label} roles require an expanded hostRole`]
  return gate.roles.includes(gate.hostRole) ? [] : [`${label} hostRole ${gate.hostRole} must be listed in roles`]
}

/**
 * The `hostRole` problems (PLAN-V0.4 §7 E10).
 *
 * A host gate must name a known role, must hold the `host` resource so its
 * concurrency is capped, and must export that role as `DSH_HOST_ROLE`; the
 * lane's own evidence is only trustworthy when the declaration and the
 * environment cannot disagree.
 */
function gateHostRoleProblem(gate, label) {
  if (gate.hostRole == null) return []
  const problems = []
  if (!HOST_ROLES.includes(gate.hostRole)) {
    problems.push(`${label} hostRole must be ${HOST_ROLES.join('|')} or null`)
    return problems
  }
  if (gate.resource !== 'host') problems.push(`${label} declares hostRole but not the host resource`)
  if (gate.env?.DSH_HOST_ROLE !== gate.hostRole) {
    problems.push(`${label} hostRole ${gate.hostRole} must be exported as DSH_HOST_ROLE in env`)
  }
  return problems
}

/** The allowed base requirement values (docs/checks.md rule 4). */
const GATE_BASES = Object.freeze(['required', 'identity-only', 'none'])

/** The `base` requirement problem, when the gate omits or misspells it. */
function gateBaseProblem(gate, label) {
  if (GATE_BASES.includes(gate.base)) return []
  return [`${label} base must be "required", "identity-only", or "none"`]
}

/** The `timeoutMs` problem, when a gate declares an invalid bound. */
function gateTimeoutProblem(gate, label) {
  const timeoutMs = gate.timeoutMs ?? null
  if (timeoutMs === null) return []
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    return [`${label} timeoutMs must be a positive integer or null`]
  }
  return []
}

/** The `summary` fragment-kind problem, when a gate omits or misspells it. */
function gateSummaryProblem(gate, label) {
  if (GATE_SUMMARY_KINDS.includes(gate.summary)) return []
  return [`${label} summary must be one of ${GATE_SUMMARY_KINDS.join('|')}`]
}

/** The `cleanupBudgetMs` problem, when a gate omits or misspells its cleanup bound. */
function gateCleanupBudgetProblem(gate, label) {
  if (Number.isSafeInteger(gate.cleanupBudgetMs) && gate.cleanupBudgetMs > 0) return []
  return [`${label} cleanupBudgetMs must be a positive integer`]
}

/** The job time limits that own a scheduled mode, keyed by mode name. */
const JOB_TIME_LIMITS_MS = Object.freeze({
  heavy: HEAVY_JOB_TIMEOUT_MS - HEAVY_JOB_RESERVE_MS,
  nightly: NIGHTLY_JOB_TIMEOUT_MS - NIGHTLY_JOB_RESERVE_MS,
})

/** Whether a value is a declared positive millisecond bound. */
function isPositiveMilliseconds(value) {
  return Number.isSafeInteger(value) && value > 0
}

/** The time-budget problems of one gate in one bounded job mode. */
function gateTimeProblems(mode, limit, gate) {
  if (!isPositiveMilliseconds(gate.timeoutMs)) {
    return [`mode "${mode}" gate "${gate.id}" needs timeoutMs to fit its job time limit`]
  }
  if (!isPositiveMilliseconds(gate.cleanupBudgetMs)) return []
  const grace = cleanupGraceMs(gate)
  if (gate.timeoutMs + grace < limit) return []
  return [`mode "${mode}" gate "${gate.id}" timeoutMs ${String(gate.timeoutMs)} plus cleanup ${String(grace)} must stay below the ${String(limit)}ms job limit`]
}

/** Time-budget problems for every declared gate in one bounded job mode. */
function modeTimeProblems(mode, limit, list, byId, ids) {
  return list
    .filter((id) => ids.has(id))
    .flatMap((id) => gateTimeProblems(mode, limit, byId.get(id)))
}

/** Node clamps an oversized timer to one millisecond. */
function recordTimeProblems(modes, byId) {
  if (!Array.isArray(modes.record)) return []
  const maxTimerMs = 2 ** 31 - 1
  return modes.record.filter(id => {
    const gate = byId.get(id)
    return gate && (!isPositiveMilliseconds(gate.timeoutMs) || gate.timeoutMs > maxTimerMs)
  }).map(id => `mode "record" gate "${id}" needs timeoutMs between 1 and ${maxTimerMs}`)
}

/** CI budgets include cleanup grace. Record also needs a finite local deadline. */
function gateTimeBudgetProblems(gates, modes, ids) {
  const byId = declaredGates(gates)
  const jobs = Object.entries(JOB_TIME_LIMITS_MS)
    .filter(([mode]) => Array.isArray(modes[mode]))
    .flatMap(([mode, limit]) => modeTimeProblems(mode, limit, modes[mode], byId, ids))
  return [...jobs, ...recordTimeProblems(modes, byId)]
}

/**
 * Reject a graph the scheduler cannot run, before any process starts.
 *
 * The same function runs in `npm run check:rules-self-test` against four synthetic
 * counterexamples (a misspelled dependency, a cycle, an unknown resource, and a
 * test gate with retries), so a graph that fails here fails there too.
 *
 * @param {object} graph Gate graph: `gates`, `modes`, `resources`, `releaseLanes`.
 * @returns {object} The same graph, unchanged.
 * @throws {Error} Listing every problem found, including the cycle path.
 */
export function validateGraph(graph) {
  if (!isObject(graph)) throw new Error('invalid gate graph: expected an object with gates, modes, resources')
  const gates = Array.isArray(graph.gates) ? graph.gates : []
  const modes = isObject(graph.modes) ? graph.modes : {}
  const resources = isObject(graph.resources) ? graph.resources : {}
  const releaseLanes = isStringArray(graph.releaseLanes) ? graph.releaseLanes : []
  const ids = gateIds(gates)
  const problems = [
    ...graphShapeProblems(graph, gates, modes, resources),
    ...duplicateIdProblems(gates),
    ...gateDeclarationProblems(gates, ids, resources, releaseLanes),
    ...gateTimeBudgetProblems(gates, modes, ids),
    ...resourceLimitProblems(resources),
    ...modeDeclarationProblems(modes, ids),
    ...buildDependencyProblems(gates, modes, ids),
    ...cycleProblems(gates, ids),
  ]
  if (problems.length > 0) throw new Error(`invalid gate graph: ${problems.join('; ')}`)
  return graph
}

/** The declared gate ids, counting only object gates with a non-empty id. */
function gateIds(gates) {
  const ids = new Set()
  for (const gate of gates) {
    if (isObject(gate) && nonEmptyString(gate.id)) ids.add(gate.id)
  }
  return ids
}

/** The graph-level shape problems: empty gates, empty modes, bad resources. */
function graphShapeProblems(graph, gates, modes, resources) {
  const problems = []
  if (!Array.isArray(graph.gates) || gates.length === 0) problems.push('gates must be a non-empty array')
  if (!isObject(graph.modes) || Object.keys(modes).length === 0) problems.push('modes must declare at least one aggregate')
  if (!isObject(graph.resources)) problems.push('resources must map names to limits')
  return problems
}

/** Duplicate gate ids, in gate order. */
function duplicateIdProblems(gates) {
  const seen = new Set()
  const problems = []
  for (const gate of gates) {
    if (!isObject(gate) || !nonEmptyString(gate.id)) continue
    if (seen.has(gate.id)) problems.push(`duplicate gate id "${gate.id}"`)
    seen.add(gate.id)
  }
  return problems
}

/** Every gate's declaration problems, in gate order. */
function gateDeclarationProblems(gates, ids, resources, releaseLanes) {
  const problems = []
  for (const [index, gate] of gates.entries()) {
    problems.push(...gateProblems(gate, index, { ids, resources, releaseLanes }))
  }
  return problems
}

/** The resource-limit problems: every resource must be a positive integer. */
function resourceLimitProblems(resources) {
  const problems = []
  for (const [name, limit] of Object.entries(resources)) {
    if (!Number.isSafeInteger(limit) || limit < 1) problems.push(`resource "${name}" must have a positive integer limit`)
  }
  return problems
}

/** The mode problems: each aggregate must name known gates without a duplicate. */
function modeDeclarationProblems(modes, ids) {
  const problems = []
  for (const [mode, list] of Object.entries(modes)) {
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`mode "${mode}" must name at least one gate`)
      continue
    }
    for (const id of list) if (!ids.has(id)) problems.push(`mode "${mode}" references unknown gate "${id}"`)
    if (new Set(list).size !== list.length) problems.push(`mode "${mode}" lists a gate twice`)
  }
  return problems
}

/**
 * Build-artifact ordering problems.
 *
 * A gate declaring `requiresBuild` reads `lib/` (directly or through a packed
 * tarball), so it needs a `needs`/`after` path to `build`. The full graph must
 * carry that path, and every mode that schedules `build` must keep it inside
 * the mode: the runner treats an upstream outside the mode as already
 * satisfied, so a path through an unscheduled gate does not order the two.
 */
function buildDependencyProblems(gates, modes, ids) {
  const byId = declaredGates(gates)
  const problems = graphBuildProblems(byId, ids)
  for (const [mode, list] of Object.entries(modes)) {
    problems.push(...modeBuildProblems(mode, list, byId, ids))
  }
  return problems
}

/** Declared gates by id, keeping the first declaration of a duplicate. */
function declaredGates(gates) {
  const byId = new Map()
  for (const gate of gates) {
    if (isObject(gate) && nonEmptyString(gate.id) && !byId.has(gate.id)) byId.set(gate.id, gate)
  }
  return byId
}

/** Full-graph build-artifact problems, in declaration order. */
function graphBuildProblems(byId, ids) {
  const problems = []
  for (const gate of byId.values()) {
    if (!isBuildConsumer(gate, gate.id)) continue
    if (!reachesBuild(gate, byId, ids)) {
      problems.push(`gate "${gate.id}" requires the build artifact but has no needs/after path to "build"`)
    }
  }
  return problems
}

/** One mode's build-artifact problems, skipping modes that do not schedule `build`. */
function modeBuildProblems(mode, list, byId, ids) {
  if (!Array.isArray(list)) return []
  const inMode = new Set(list)
  if (!inMode.has('build') || !ids.has('build')) return []
  const problems = []
  for (const id of list) {
    const gate = byId.get(id)
    if (!isBuildConsumer(gate, id)) continue
    if (!reachesBuild(gate, byId, inMode)) {
      problems.push(`mode "${mode}" schedules gate "${id}" which requires the build artifact without a needs/after path to "build" in the mode`)
    }
  }
  return problems
}

/** Whether a declared gate reads the built artifact and is not `build` itself. */
function isBuildConsumer(gate, id) {
  return gate !== undefined && gate.requiresBuild === true && id !== 'build'
}

/**
 * Whether one gate reaches `build` through `needs`/`after` within `scope`.
 *
 * @param {object} gate Starting gate.
 * @param {Map<string, object>} byId Declared gates by id.
 * @param {Set<string>} scope Gate ids the walk may traverse.
 * @returns {boolean} True when `build` is reachable.
 */
function reachesBuild(gate, byId, scope) {
  const seen = new Set()
  const pending = upstreamRefsOf(gate)
  while (pending.length > 0) {
    const ref = pending.pop()
    if (ref === 'build') return byId.has('build')
    if (seen.has(ref) || !byId.has(ref) || !scope.has(ref)) continue
    seen.add(ref)
    pending.push(...upstreamRefsOf(byId.get(ref)))
  }
  return false
}

/** The dependency-cycle problem, when the graph has one. */
function cycleProblems(gates, ids) {
  const cycle = findCycle(dependencyEdges(gates, ids))
  return cycle === null ? [] : [`dependency cycle: ${cycle.join(' -> ')}`]
}

/** The dependency edges: each gate id to the ids it depends on. */
function dependencyEdges(gates, ids) {
  const edges = new Map([...ids].map((id) => [id, new Set()]))
  for (const gate of gates) {
    if (!isObject(gate) || !ids.has(gate.id)) continue
    for (const ref of upstreamRefsOf(gate)) if (ids.has(ref) && ref !== gate.id) edges.get(gate.id).add(ref)
  }
  return edges
}

/** The upstream dependency refs of one gate (its `needs` plus `after`). */
function upstreamRefsOf(gate) {
  return [...(isStringArray(gate.needs) ? gate.needs : []), ...(isStringArray(gate.after) ? gate.after : [])]
}
