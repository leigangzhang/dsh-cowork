/**
 * Gate selection: affected scope derivation and the `--affected`/`--skip`
 * bucket selection used by the scheduler and CLI.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectChangeScope } from '../../scripts/review/change-scope.mjs'
import { patternMatches } from '../doc-gate-engine.mjs'
import { journeyList } from '../invariant-journeys.mjs'
import { isStringArray } from './graph-validation.mjs'

/**
 * Whether `--affected` keeps one gate.
 *
 * A gate with no `reach` is static and always applies; otherwise the changed
 * paths must touch one of the gate's invariant reaches or match one of its
 * `inputs` globs.
 *
 * @param {object} gate Gate declaration.
 * @param {{reach: Set<string>, paths: string[]}} affected Affected scope.
 * @returns {boolean} True when the gate is selected.
 */
function affectedSelects(gate, affected) {
  if (gate.reach.length === 0) return true
  if (gate.reach.some((reach) => affected.reach.has(reach))) return true
  return gate.inputs.some((pattern) => affected.paths.some((path) => patternMatches(pattern, path)))
}

/**
 * Group selected gates into scheduler layers for `--dry-run`.
 *
 * @param {object[]} gates Selected gates.
 * @returns {string[][]} Gate ids by depth: a gate sits below its `needs`/`after`.
 */
function layersOf(gates) {
  const byId = new Map(gates.map((gate) => [gate.id, gate]))
  const depth = new Map()
  const depthOf = (id) => {
    if (depth.has(id)) return depth.get(id)
    const upstream = [...byId.get(id).needs, ...byId.get(id).after].filter((ref) => byId.has(ref))
    const value = upstream.length === 0 ? 0 : Math.max(...upstream.map((ref) => depthOf(ref) + 1))
    depth.set(id, value)
    return value
  }
  const layers = []
  for (const gate of gates) {
    const index = depthOf(gate.id)
    layers[index] = [...(layers[index] ?? []), gate.id]
  }
  return layers
}

function includeBuilds(mode, buckets, byId) {
  if (mode === 'run' && buckets.selected.includes('evidence-compose')) throw new Error('evidence-compose needs a record run')
  for (const id of buckets.selected) {
    for (const dependency of byId.get(id).needs) includeProducer(buckets, dependency)
  }
}

function includeProducer(buckets, dependency) {
  if (!['build', 'release-build'].includes(dependency) || !buckets.notSelected.includes(dependency)) return
  buckets.notSelected.splice(buckets.notSelected.indexOf(dependency), 1)
  buckets.selected.push(dependency)
}

/**
 * Choose the gates one mode runs.
 *
 * @param {object} graph Validated gate graph.
 * @param {string} mode Aggregate name.
 * @param {{affected?: {reach: Set<string>, paths: string[]} | null, skip?: string[]}} [options] Selection inputs.
 * @returns {{mode: string, gates: object[], notSelected: string[], skippedByUser: string[], layers: string[][]}} Selection.
 * @throws {Error} When the mode is unknown or `--skip` names a gate outside it.
 */
function validateSkipIds(skip, byId, modeGateIds, mode) {
  for (const id of skip) {
    if (!byId.has(id)) throw new Error(`--skip names unknown gate "${id}"`)
    if (!modeGateIds.includes(id)) throw new Error(`--skip names gate "${id}", which mode "${mode}" does not run`)
  }
}

function selectionBucket(id, { skipSet, affected, byId }) {
  if (skipSet.has(id)) return 'skippedByUser'
  if (affected !== null && !affectedSelects(byId.get(id), affected)) return 'notSelected'
  return 'selected'
}

export function selectGates(graph, mode, options = {}) {
  const modeGateIds = graph.modes[mode]
  if (!Array.isArray(modeGateIds)) throw new Error(`unknown gate mode "${mode}"`)
  const byId = new Map(graph.gates.map((gate) => [gate.id, gate]))
  const skip = options.skip ?? []
  validateSkipIds(skip, byId, modeGateIds, mode)
  const conditions = { skipSet: new Set(skip), affected: options.affected ?? null, byId }
  const buckets = { selected: [], notSelected: [], skippedByUser: [] }
  for (const id of modeGateIds) buckets[selectionBucket(id, conditions)].push(id)
  includeBuilds(mode, buckets, byId)
  const selected = modeGateIds.filter((id) => buckets.selected.includes(id)).map((id) => byId.get(id))
  return { mode, gates: selected, notSelected: buckets.notSelected, skippedByUser: buckets.skippedByUser, layers: layersOf(selected) }
}

/**
 * Read one repository JSON file, naming the path in the error.
 *
 * @param {string} cwd Repository root.
 * @param {string} rel Repo-relative path.
 * @returns {any} Parsed JSON.
 */
function readJson(cwd, rel) {
  try {
    return JSON.parse(readFileSync(join(cwd, rel), 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${rel}: ${error.message}`)
  }
}

/**
 * Derive the affected scope from changed paths (PLAN-V0.4 §4.6).
 *
 * Reuses the journey catalog shape owned by `tools/invariant-journeys.mjs` and
 * the reach values owned by `tools/invariant-rules.mjs`; it adds no rules of its
 * own beyond joining them through the changed paths.
 *
 * @param {{cwd?: string, paths: string[]}} options Changed paths and repository root.
 * @returns {{paths: string[], journeys: string[], reach: Set<string>}} Affected scope.
 */
function readReachByInvariant(cwd) {
  const catalog = readJson(cwd, 'tests/acceptance/invariants.json')
  const invariants = Array.isArray(catalog?.invariants) ? catalog.invariants : []
  return new Map(invariants.map((invariant) => [invariant.id, invariant.reach ?? []]))
}

function journeyTouches(journey, paths) {
  if (!isStringArray(journey.paths)) return false
  return journey.paths.some((pattern) => paths.some((path) => patternMatches(pattern, path)))
}

function addJourneyReach(reach, journey, reachByInvariant) {
  for (const id of journey.invariants ?? []) {
    for (const value of reachByInvariant.get(id) ?? []) reach.add(value)
  }
}

export function affectedFromPaths({ cwd = process.cwd(), paths }) {
  const journeys = journeyList(readJson(cwd, 'tests/acceptance/journeys.json'))
  const reachByInvariant = readReachByInvariant(cwd)
  const matched = []
  const reach = new Set()
  for (const journey of journeys) {
    if (!journeyTouches(journey, paths)) continue
    matched.push(journey.id)
    addJourneyReach(reach, journey, reachByInvariant)
  }
  return { paths: [...paths], journeys: matched, reach }
}

/**
 * Derive the affected scope from the committed, staged, unstaged, and untracked
 * paths between `base` and HEAD.
 *
 * @param {{cwd?: string, base?: string}} [options] Repository root and verified base ref.
 * @returns {{paths: string[], journeys: string[], reach: Set<string>}} Affected scope.
 */
export function affectedFromChange({ cwd = process.cwd(), base = 'HEAD' } = {}) {
  const scope = collectChangeScope(['--base', base], cwd)
  const paths = [...new Set(Object.values(scope.paths).flat())].sort()
  return affectedFromPaths({ cwd, paths })
}
