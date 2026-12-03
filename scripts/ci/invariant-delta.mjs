#!/usr/bin/env node
/**
 * Compare the affected invariants against a base commit for the PR gate.
 *
 * The catalog at the merge base is the reviewed promise. A pull request may
 * improve an invariant, add one, or record a new reproduction; it may not
 * silently lose a passing check, drop an evidence reference without touching
 * the module that names it, regress `holds`, or remove an invariant. Invariants
 * unaffected by the diff keep their existing red rows as report-only, so a
 * pre-existing violated promise does not block an ordinary pull request.
 *
 * It is read-only: `git show` reads the base catalog, the working tree supplies
 * the head catalog and journeys, and nothing is written unless `--json` asks.
 *
 * Usage:
 *   node scripts/ci/invariant-delta.mjs --base <ref> [--head <ref>] [--root <path>] [--json <path>]
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { patternMatches } from '../../tools/doc-gate-engine.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = resolve(here, '../..')
const CATALOG_PATH = 'tests/acceptance/invariants.json'
const JOURNEYS_PATH = 'tests/acceptance/journeys.json'
const DELTA_FORMAT_VERSION = 1

/** Run git in one repository and fail with a path-bearing message. */
function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${String(result.stderr).trim()}`)
  return result.stdout
}

/** The files a base..head range changes. */
export function changedPaths({ root, base, head }) {
  return git(root, ['diff', '--name-only', '--no-renames', '-z', `${base}..${head}`])
    .split('\0')
    .filter((path) => path !== '')
}

/** One repository file at a git revision. */
function fileAt(root, ref, path) {
  return git(root, ['show', `${ref}:${path}`])
}

/** The scenario-to-module map for manifest-owned lanes, empty when absent. */
function readLaneModules(root) {
  try {
    const manifest = JSON.parse(readFileSync(resolve(root, 'tests/browser/manifest.json'), 'utf8'))
    return { browser: new Map((manifest.scenarios ?? []).map((scenario) => [scenario.id, scenario.module])) }
  } catch {
    return { browser: new Map() }
  }
}

/** The evidence file an exact reference names, or null for a lane-qualified reference. */
export function evidenceFileOf(ref) {
  if (/^(?:e2e|browser|live|budget|transcript):/u.test(String(ref))) return null
  const hash = String(ref).indexOf('#')
  return hash < 0 ? String(ref) : String(ref).slice(0, hash)
}

/** The evidence files one invariant cites across checks and reproductions. */
function evidenceFilesOf(invariant) {
  const refs = [...(invariant.checks ?? []), ...(invariant.reproductions ?? [])]
    .flatMap((row) => row.evidence ?? [])
  return new Set(refs.map((ref) => evidenceFileOf(ref)).filter((file) => file !== null))
}

/** The journey globs one invariant promises through. */
function journeyGlobsOf(invariant, journeys) {
  const byId = new Map((journeys?.journeys ?? []).map((journey) => [journey.id, journey]))
  return (invariant.journeys ?? [])
    .flatMap((id) => byId.get(id)?.paths ?? [])
}

/** How each lane-qualified reference resolves to its owning module. */
const LANE_OWNER = {
  e2e: (scenario) => `tests/e2e/scenarios/${scenario}.mjs`,
  live: (scenario) => `tests/e2e/scenarios/${scenario}.mjs`,
  browser: (scenario, modules) => modules.browser?.get(scenario) ?? null,
  transcript: () => 'tests/acceptance/transcripts/suites.mjs',
  budget: () => 'scripts/evidence/budget.mjs',
}

/** The module that owns one lane-qualified reference, or null when unknown. */
function laneOwner(ref, modules) {
  const prefix = String(ref).slice(0, String(ref).indexOf(':'))
  const scenario = String(ref).slice(String(ref).indexOf(':') + 1, String(ref).indexOf('#'))
  const resolveOwner = LANE_OWNER[prefix]
  return resolveOwner === undefined ? null : resolveOwner(scenario, modules)
}

/**
 * Whether a changed lane makes an evidence-reference move legitimate: a moved
 * reference must be accompanied by a change to the module that names it, not
 * to an arbitrary file in the same directory.
 *
 * @param {string} ref Evidence reference.
 * @param {string[]} changed Changed repository paths.
 * @param {{ browser?: Map<string, string> }} [modules] Scenario-to-module maps for manifest-owned lanes.
 * @returns {boolean} True when the owning module changed.
 */
export function laneChanged(ref, changed, modules = {}) {
  const owner = evidenceFileOf(ref) ?? laneOwner(ref, modules)
  return owner !== null && changed.includes(owner)
}

/** The record-level reasons an invariant is in scope for this diff. */
function recordReasons(previous, invariant) {
  if (previous === undefined) return ['invariant added in the catalog']
  return JSON.stringify(previous) === JSON.stringify(invariant) ? [] : ['invariant record changed']
}

/** The changed paths that touch one invariant's journeys or evidence files. */
function pathReasons(invariant, headJourneys, changed) {
  const globs = journeyGlobsOf(invariant, headJourneys)
  const files = evidenceFilesOf(invariant)
  const reasons = []
  for (const path of changed) {
    if (globs.some((glob) => patternMatches(glob, path))) reasons.push(`journey path ${path}`)
    else if (files.has(path)) reasons.push(`evidence ${path}`)
  }
  return reasons
}

/**
 * The invariants a pull request affects, with the reason each one is in scope.
 *
 * @param {{ baseCatalog: object, headCatalog: object, headJourneys: object, changed: string[] }} input Parsed catalogs.
 * @returns {Map<string, string[]>} Affected invariant ids mapped to reasons.
 */
export function affectedInvariants({ baseCatalog, headCatalog, headJourneys, changed }) {
  const base = new Map((baseCatalog?.invariants ?? []).map((invariant) => [invariant.id, invariant]))
  const affected = new Map()
  for (const invariant of headCatalog?.invariants ?? []) {
    const reasons = [...recordReasons(base.get(invariant.id), invariant), ...pathReasons(invariant, headJourneys, changed)]
    if (reasons.length > 0) affected.set(String(invariant.id), reasons)
  }
  return affected
}

/**
 * The blocking regressions in one base..head diff.
 *
 * @param {{ baseCatalog: object, headCatalog: object, headJourneys: object, changed: string[], laneModules?: object }} input Parsed catalogs.
 * @returns {{ affected: Map<string, string[]>, problems: string[], reportOnly: Array<{ id: string, severity: string, status: string }> }} Delta decision.
 */
export function deltaProblems({ baseCatalog, headCatalog, headJourneys, changed, laneModules = {} }) {
  const base = new Map((baseCatalog?.invariants ?? []).map((invariant) => [invariant.id, invariant]))
  const head = new Map((headCatalog?.invariants ?? []).map((invariant) => [invariant.id, invariant]))
  const affected = affectedInvariants({ baseCatalog, headCatalog, headJourneys, changed })
  const problems = []
  for (const [id, previous] of base) {
    const next = head.get(id)
    if (next === undefined) {
      problems.push(`${id}: invariant removed from the catalog`)
      continue
    }
    if (!affected.has(id)) continue
    problems.push(...checkRegressions(id, previous, next, changed, laneModules))
    if (previous.status === 'holds' && next.status !== 'holds') {
      problems.push(`${id}: status regressed from holds to ${String(next.status)}`)
    }
  }
  const reportOnly = [...head.values()]
    .filter((invariant) => !affected.has(invariant.id) && invariant.status !== 'holds')
    .map((invariant) => ({ id: String(invariant.id), severity: String(invariant.severity), status: String(invariant.status) }))
  return { affected, problems, reportOnly }
}

/**
 * Regressions in one affected invariant's passing checks.
 *
 * @param {string} id Invariant id.
 * @param {object} previous Base invariant.
 * @param {object} next Head invariant.
 * @param {string[]} changed Changed paths.
 * @param {object} laneModules Manifest-owned lane modules.
 * @returns {string[]} Problems.
 */
function checkRegressions(id, previous, next, changed, laneModules) {
  const problems = []
  const basePassing = (previous.checks ?? []).filter((check) => check.state === 'passing')
  for (const check of basePassing) {
    const current = (next.checks ?? []).find((candidate) => candidate.id === check.id)
    if (current === undefined) {
      problems.push(`${id}/${String(check.id)}: passing check removed`)
      continue
    }
    if (current.state !== 'passing') {
      problems.push(`${id}/${String(check.id)}: passing check became ${String(current.state)}`)
      continue
    }
    const lost = (check.evidence ?? []).filter((ref) => !(current.evidence ?? []).includes(ref))
    const unexplained = lost.filter((ref) => !laneChanged(ref, changed, laneModules))
    if (unexplained.length > 0) {
      problems.push(`${id}/${String(check.id)}: evidence dropped without changing the owning lane: ${unexplained.join(', ')}`)
    }
  }
  return problems
}

/** Print the affected rows, blockers, and report-only reds. */
function printDelta(result) {
  console.log(`AFFECTED invariants (${String(result.affected.size)})`)
  for (const [id, reasons] of result.affected) console.log(`  - ${id}: ${reasons.join('; ')}`)
  if (result.reportOnly.length > 0) {
    console.log(`REPORT-ONLY unchanged red (${String(result.reportOnly.length)})`)
    for (const row of result.reportOnly) console.log(`  - ${row.id} [${row.severity}] ${row.status}`)
  }
}

/** CLI entry point. */
function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      root: { type: 'string', default: DEFAULT_ROOT },
      json: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: node scripts/ci/invariant-delta.mjs --base <ref> [--head <ref>] [--root <path>] [--json <path>]')
    return 0
  }
  if (values.base === undefined) throw new Error('--base is required; pass the merge base with the protected branch')
  const root = resolve(values.root)
  const base = git(root, ['rev-parse', `${values.base}^{commit}`]).trim()
  const head = git(root, ['rev-parse', `${values.head}^{commit}`]).trim()
  const changed = base === head ? [] : changedPaths({ root, base, head })
  const baseCatalog = JSON.parse(fileAt(root, base, CATALOG_PATH))
  const headCatalog = JSON.parse(readFileSync(resolve(root, CATALOG_PATH), 'utf8'))
  const headJourneys = JSON.parse(readFileSync(resolve(root, JOURNEYS_PATH), 'utf8'))
  const laneModules = readLaneModules(root)
  const result = deltaProblems({ baseCatalog, headCatalog, headJourneys, changed, laneModules })
  printDelta(result)
  if (values.json !== undefined) {
    const target = resolve(values.json)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify({
      formatVersion: DELTA_FORMAT_VERSION,
      base,
      head,
      changed,
      affected: [...result.affected].map(([id, reasons]) => ({ id, reasons })),
      reportOnly: result.reportOnly,
      problems: result.problems,
    }, null, 2)}\n`, 'utf8')
  }
  if (result.problems.length > 0) {
    console.error(`FAIL invariant-delta: ${String(result.problems.length)} regression(s)`)
    for (const problem of result.problems) console.error(`  - ${problem}`)
    return 1
  }
  console.log(`PASS invariant-delta: ${String(result.affected.size)} affected invariant(s), no loss of passing evidence`)
  return 0
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`FAIL invariant-delta: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
