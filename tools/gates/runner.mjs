/**
 * Schedule one gate mode, record it in the run ledger, and report the verdict.
 *
 * The scheduler reads a graph (see `tools/gates/graph.mjs`), validates it before
 * the first process starts, and runs gates in declaration order subject to four
 * limits: the global `--max`, the per-resource caps in `RESOURCES`, the
 * requirement that an `exclusive` gate runs alone, and the machine-wide heavy
 * lock shared with `scripts/dev/heavy-lock.mjs`. `needs` gates must pass first
 * and propagate a skip when an upstream fails or is skipped; `after` gates only
 * order, and never propagate failure.
 *
 * Every gate runs in its own process group so fail-fast can terminate the whole
 * group, including grandchildren. Gates that hold the `host` resource or are
 * `exclusive` take the machine lock through `scripts/dev/heavy-lock.mjs`; when
 * the caller already inherited `DSH_HEAVY_LOCK_HELD=1` the run does not take it
 * again, and the ledger records how long the lock queue cost.
 *
 * The ledger is `.dsh-cowork/gates/<runId>.json`; PLAN-V0.4 §4.2 owns its
 * fields. A record run also keeps intermediate recorder inputs under
 * `.dsh-cowork/gates/<runId>/`, and the gate that declares
 * `prepare: 'record-lanes'` (the `compose` gate) makes the runner derive, from
 * the completed gate records, the build/unit/budget lanes no channel script
 * writes. This module never calls `process.exit`; `tools/gates/cli.mjs` maps the
 * verdict to an exit code.
 *
 * In `record` mode the runner also reuses a passing channel result from an
 * ancestor HEAD when its reuse key still matches (PLAN-V0.4 §7 E6): the same
 * gate id, input content digest, build artifact digest, and DSH/Node/model
 * versions. `tools/gates/record-lanes.mjs` owns the key and the candidate
 * rules; the runner owns when the decision is made, records `state: 'reused'`
 * with `reusedFrom: { runId, headSha }`, and copies the lane into the current
 * run. `budget` and the other `reuse: 'never'` gates always run. A clean `pr`
 * or `heavy` run records the same keys without reusing, so a later `record`
 * on that HEAD takes their passing lanes instead of running them again.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectChangeScope } from '../../scripts/review/change-scope.mjs'
import { collectGateArtifact } from '../../scripts/review/gate-artifact.mjs'
import { buildArtifactSha256 } from '../../scripts/evidence/lane-result.mjs'
import { patternMatches } from '../doc-gate-engine.mjs'
import { journeyList } from '../invariant-journeys.mjs'
import { REACH } from '../invariant-rules.mjs'
import { defaultFailFast } from './graph.mjs'
import {
  budgetReportPath,
  createReuseContext,
  deriveRecordLanes,
  findReusedGate,
  repositoryFiles,
  reuseKeyOf,
  reuseVersions,
  writeReusedLane,
} from './record-lanes.mjs'

/** Ledger format version; bump on an incompatible field change. */
const FORMAT_VERSION = 1
const DEFAULT_MAX_GATES = 6
const DEFAULT_LOCK_WAIT_SECONDS = 3600
const KILL_GRACE_MS = 500
/** States a gate never leaves. */
const TERMINAL = new Set(['passed', 'failed', 'skipped', 'not-selected', 'reused'])

/** States that satisfy a `needs` dependency: a reused result passed too. */
const PASSING = new Set(['passed', 'reused'])
const LEDGER_HOME = ['.dsh-cowork', 'gates']
const LOCK_SCRIPT = fileURLToPath(new URL('../../scripts/dev/heavy-lock.mjs', import.meta.url))
/**
 * The idle child the heavy-lock wrapper holds for the run: it prints one line
 * when the lock is acquired and exits when the runner closes its stdin, which
 * releases the lock even if this process dies.
 */
const LOCK_HOLD_SCRIPT = "process.stdout.write('LOCKED\\n');process.stdin.resume();process.stdin.on('end',() => process.exit(0))"

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
const nowIso = () => new Date().toISOString()

/**
 * The default global concurrency: the smaller of the CPU count and 6, and never
 * below one.
 *
 * @returns {number} Max parallel gates.
 */
export function defaultMaxGates() {
  return Math.max(1, Math.min(cpus().length, DEFAULT_MAX_GATES))
}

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
  const problems = []
  if (!nonEmptyString(gate.id)) problems.push(`${label} needs a non-empty id`)
  if (!nonEmptyString(gate.label)) problems.push(`${label} needs a non-empty label`)
  if (!nonEmptyString(gate.command)) problems.push(`${label} needs a non-empty command`)
  if (!isStringArray(gate.args)) problems.push(`${label} args must be an array of strings`)
  if (!isObject(gate.env) || !Object.values(gate.env).every((value) => typeof value === 'string')) {
    problems.push(`${label} env must map variable names to strings`)
  }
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
  if (gate.resource !== null && !(typeof gate.resource === 'string' && Object.hasOwn(ctx.resources, gate.resource))) {
    problems.push(`${label} references unknown resource ${JSON.stringify(gate.resource)}`)
  }
  if (typeof gate.exclusive !== 'boolean') problems.push(`${label} exclusive must be a boolean`)
  if (!isStringArray(gate.reach) || !gate.reach.every((value) => REACH.includes(value))) {
    problems.push(`${label} reach must list values from ${REACH.join('|')}`)
  }
  if (!isStringArray(gate.inputs)) problems.push(`${label} inputs must be an array of globs`)
  else for (const pattern of gate.inputs) {
    if (pattern.trim() === '' || pattern.startsWith('/') || pattern.includes('\\') || pattern.split('/').includes('..')) {
      problems.push(`${label} input ${JSON.stringify(pattern)} must be a repo-relative POSIX glob`)
    }
  }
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
  if (!Number.isSafeInteger(gate.shards) || gate.shards < 0) problems.push(`${label} shards must be a non-negative integer`)
  if (typeof gate.allowFailure !== 'boolean') problems.push(`${label} allowFailure must be a boolean`)
  if (typeof gate.testGate !== 'boolean') problems.push(`${label} testGate must be a boolean`)
  if (!Number.isSafeInteger(gate.retries) || gate.retries < 0) problems.push(`${label} retries must be a non-negative integer`)
  if (gate.retryReason !== null && !nonEmptyString(gate.retryReason)) {
    problems.push(`${label} retryReason must be a non-empty string or null`)
  }
  if (gate.retries > 0) {
    if (gate.testGate === true) problems.push(`${label} is a test gate and must not set retries`)
    if (!nonEmptyString(gate.retryReason)) problems.push(`${label} sets retries without a retryReason`)
  }
  if (gate.releaseLane !== null && !ctx.releaseLanes.includes(gate.releaseLane)) {
    problems.push(`${label} releaseLane ${JSON.stringify(gate.releaseLane)} is not declared in releaseLanes`)
  }
  if (gate.prepare != null && gate.prepare !== 'record-lanes') {
    problems.push(`${label} prepare must be null or "record-lanes"`)
  }
  return problems
}

/**
 * Reject a graph the scheduler cannot run, before any process starts.
 *
 * The same function runs in `npm run check:self-test` against four synthetic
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
  const problems = []
  if (!Array.isArray(graph.gates) || gates.length === 0) problems.push('gates must be a non-empty array')
  if (!isObject(graph.modes) || Object.keys(modes).length === 0) problems.push('modes must declare at least one aggregate')
  if (!isObject(graph.resources)) problems.push('resources must map names to limits')
  const ids = new Set()
  for (const [index, gate] of gates.entries()) {
    if (!isObject(gate) || !nonEmptyString(gate.id)) continue
    if (ids.has(gate.id)) problems.push(`duplicate gate id "${gate.id}"`)
    ids.add(gate.id)
  }
  for (const [index, gate] of gates.entries()) problems.push(...gateProblems(gate, index, { ids, resources, releaseLanes }))
  for (const [name, limit] of Object.entries(resources)) {
    if (!Number.isSafeInteger(limit) || limit < 1) problems.push(`resource "${name}" must have a positive integer limit`)
  }
  for (const [mode, list] of Object.entries(modes)) {
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`mode "${mode}" must name at least one gate`)
      continue
    }
    for (const id of list) if (!ids.has(id)) problems.push(`mode "${mode}" references unknown gate "${id}"`)
    if (new Set(list).size !== list.length) problems.push(`mode "${mode}" lists a gate twice`)
  }
  const edges = new Map([...ids].map((id) => [id, new Set()]))
  for (const gate of gates) {
    if (!isObject(gate) || !ids.has(gate.id)) continue
    const upstream = [...(isStringArray(gate.needs) ? gate.needs : []), ...(isStringArray(gate.after) ? gate.after : [])]
    for (const ref of upstream) if (ids.has(ref) && ref !== gate.id) edges.get(gate.id).add(ref)
  }
  const cycle = findCycle(edges)
  if (cycle !== null) problems.push(`dependency cycle: ${cycle.join(' -> ')}`)
  if (problems.length > 0) throw new Error(`invalid gate graph: ${problems.join('; ')}`)
  return graph
}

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

/**
 * Choose the gates one mode runs.
 *
 * @param {object} graph Validated gate graph.
 * @param {string} mode Aggregate name.
 * @param {{affected?: {reach: Set<string>, paths: string[]} | null, skip?: string[]}} [options] Selection inputs.
 * @returns {{mode: string, gates: object[], notSelected: string[], skippedByUser: string[], layers: string[][]}} Selection.
 * @throws {Error} When the mode is unknown or `--skip` names a gate outside it.
 */
export function selectGates(graph, mode, options = {}) {
  const modeGateIds = graph.modes[mode]
  if (!Array.isArray(modeGateIds)) throw new Error(`unknown gate mode "${mode}"`)
  const byId = new Map(graph.gates.map((gate) => [gate.id, gate]))
  const skip = options.skip ?? []
  for (const id of skip) {
    if (!byId.has(id)) throw new Error(`--skip names unknown gate "${id}"`)
    if (!modeGateIds.includes(id)) throw new Error(`--skip names gate "${id}", which mode "${mode}" does not run`)
  }
  const skipSet = new Set(skip)
  const affected = options.affected ?? null
  const selected = []
  const notSelected = []
  const skippedByUser = []
  for (const id of modeGateIds) {
    if (skipSet.has(id)) skippedByUser.push(id)
    else if (affected !== null && !affectedSelects(byId.get(id), affected)) notSelected.push(id)
    else selected.push(byId.get(id))
  }
  return { mode, gates: selected, notSelected, skippedByUser, layers: layersOf(selected) }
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
export function affectedFromPaths({ cwd = process.cwd(), paths }) {
  const journeys = journeyList(readJson(cwd, 'tests/acceptance/journeys.json'))
  const catalog = readJson(cwd, 'tests/acceptance/invariants.json')
  const invariants = Array.isArray(catalog?.invariants) ? catalog.invariants : []
  const reachByInvariant = new Map(invariants.map((invariant) => [invariant.id, invariant.reach ?? []]))
  const matched = []
  const reach = new Set()
  for (const journey of journeys) {
    if (!isStringArray(journey.paths)) continue
    if (!journey.paths.some((pattern) => paths.some((path) => patternMatches(pattern, path)))) continue
    matched.push(journey.id)
    for (const id of journey.invariants ?? []) {
      for (const value of reachByInvariant.get(id) ?? []) reach.add(value)
    }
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

/**
 * Read every ledger in one directory, skipping files that are not valid JSON.
 *
 * A truncated ledger is not evidence; the run that owns it rewrites it, and a
 * later `report` must not fail because of it.
 *
 * @param {string} ledgerDir Absolute ledger directory.
 * @returns {object[]} Parsed ledgers, oldest file name first.
 */
export function readLedgers(ledgerDir) {
  let names
  try {
    names = readdirSync(ledgerDir).filter((name) => name.endsWith('.json')).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const ledgers = []
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(join(ledgerDir, name), 'utf8'))
      if (isObject(parsed)) ledgers.push(parsed)
    } catch {
      // A half-written ledger is skipped; the run that owns it rewrites it.
    }
  }
  return ledgers
}

/**
 * The artifact identity shared with `npm run gate-artifact` and `change-scope`:
 * the same HEAD, base, binary diff SHA-256, and porcelain lines.
 *
 * @param {string} cwd Repository root.
 * @param {string} base Verified base ref.
 * @returns {{headSha: string, baseSha: string, diffSha256: string, porcelain: string[]}} Identity.
 */
function collectIdentity(cwd, base) {
  const artifact = collectGateArtifact(['--base', base], cwd)
  return {
    headSha: artifact.resolved.headSha,
    baseSha: artifact.resolved.baseSha,
    diffSha256: artifact.diff.sha256,
    porcelain: artifact.porcelain,
  }
}

/**
 * Create the ledger id for one run: a sortable UTC stamp plus a short suffix.
 *
 * @param {Date} [now] Clock, for tests.
 * @returns {string} Run id.
 */
export function createRunId(now = new Date()) {
  const stamp = now.toISOString().replaceAll(':', '-').replace('.', '-')
  return `${stamp}-${randomUUID().slice(0, 8)}`
}

/**
 * The scheduler's progress invariant: a round with pending gates but nothing
 * running and no lock acquisition in flight can never finish.
 *
 * Exported so the guard test can prove the assertion rejects that round; the
 * scheduler calls it on every pass, and a validated acyclic graph never trips it.
 *
 * @param {{pendingCount: number, runningCount: number, acquiring: boolean}} round Scheduler round.
 * @returns {void}
 * @throws {Error} When the round cannot make progress.
 */
export function assertSchedulingProgress(round) {
  if (round.pendingCount > 0 && round.runningCount === 0 && !round.acquiring) {
    throw new Error(`gate scheduler cannot make progress: ${String(round.pendingCount)} gate(s) pending, nothing running`)
  }
}

/**
 * Whether a gate must hold the machine-wide heavy lock.
 *
 * The `host` resource and every `exclusive` gate take it; a `live` gate's own
 * command already wraps `scripts/dev/heavy-lock.mjs`.
 *
 * @param {object} gate Gate declaration.
 * @returns {boolean} True when the runner takes the lock for this gate.
 */
function needsMachineLock(gate) {
  return gate.resource === 'host' || gate.exclusive
}

/**
 * Take the machine-wide heavy lock through `scripts/dev/heavy-lock.mjs` and keep
 * it until the returned release is called.
 *
 * @param {{cwd: string, env: object, waitSeconds: number}} options Lock options.
 * @returns {Promise<{queueMs: number, release: () => Promise<void>}>} Held lock and its queue time.
 */
function acquireMachineLock({ cwd, env, waitSeconds }) {
  const lockEnv = { ...env }
  delete lockEnv.DSH_HEAVY_LOCK_HELD
  return new Promise((resolveLock, rejectLock) => {
    const queuedAt = Date.now()
    const child = spawn(process.execPath, [LOCK_SCRIPT, '--wait', String(waitSeconds), '--', process.execPath, '-e', LOCK_HOLD_SCRIPT], {
      cwd,
      env: lockEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = ''
    let stderr = ''
    let settled = false
    child.stdout.on('data', (chunk) => {
      output += chunk.toString()
      if (settled || !output.includes('LOCKED\n')) return
      settled = true
      resolveLock({
        queueMs: Date.now() - queuedAt,
        release: async () => {
          child.stdin.end()
          if (child.exitCode === null && child.signalCode === null) {
            await new Promise((resolveExit) => child.once('exit', resolveExit))
          }
        },
      })
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    const failLock = (error) => {
      if (settled) return
      settled = true
      rejectLock(error)
    }
    child.once('error', failLock)
    child.once('exit', (code) => failLock(new Error(stderr.trim() || `heavy-lock exited with ${String(code)}`)))
  })
}

/**
 * Send one signal to a whole process group, forgiving an already-empty group.
 *
 * @param {number} pid Process group leader pid.
 * @param {string} signal Signal name.
 * @returns {void}
 */
function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
  }
}

/**
 * Schedule and run one mode.
 *
 * @param {object} options Run options.
 * @param {object} options.graph Gate graph.
 * @param {string} options.mode Aggregate name.
 * @param {string} [options.cwd] Repository root.
 * @param {string} [options.base] Verified base ref (default `HEAD`).
 * @param {number} [options.max] Global concurrency (default `min(cpu, 6)`).
 * @param {boolean} [options.failFast] Stop after the first blocking failure.
 * @param {{reach: Set<string>, paths: string[]} | null} [options.affected] Affected scope.
 * @param {string[]} [options.skip] Gate ids the user skipped.
 * @param {string[]} [options.argv] Invocation recorded in the ledger.
 * @param {string} [options.runId] Run id (default: generated).
 * @param {object} [options.env] Environment for gate processes (default: `process.env`).
 * @param {string} [options.ledgerDir] Ledger directory (default: `<cwd>/.dsh-cowork/gates`).
 * @param {number} [options.lockWaitSeconds] Lock wait bound.
 * @param {number} [options.killGraceMs] Time between SIGTERM and SIGKILL.
 * @param {import('node:child_process').StdioOptions} [options.stdio] Gate stdio.
 * @param {string|null} [options.commandsFile] JSONL file receiving `{name, exitCode}`
 *   rows in aggregate order after each run (the heavy workflow's publisher input).
 * @param {boolean} [options.reuse] Reuse passing channel results; defaults to on
 *   for `record` and off for every other aggregate. A clean `pr`/`heavy` run
 *   still records reuse keys unless reuse is explicitly disabled, so its
 *   passing lanes can serve a later `record` on the same HEAD.
 * @param {{nodeVersion: string, dshVersion: string|null, modelVersion: string|null}} [options.versions]
 *   Toolchain versions for the reuse key; defaults to `process.version`,
 *   `dsh --version`, and the live model environment.
 * @param {(line: string) => void} [options.log] Progress sink.
 * @returns {Promise<{ledger: object, ledgerPath: string, exitCode: number}>} Ledger and verdict.
 */
export async function runGates(options) {
  const graph = options.graph
  validateGraph(graph)
  const mode = options.mode
  const modeGateIds = graph.modes[mode]
  if (!Array.isArray(modeGateIds)) throw new Error(`unknown gate mode "${mode}"`)
  const max = options.max ?? defaultMaxGates()
  if (!Number.isSafeInteger(max) || max < 1) throw new Error(`--max must be a positive integer, got ${String(max)}`)
  const cwd = options.cwd ?? process.cwd()
  const base = options.base ?? 'HEAD'
  const failFast = options.failFast ?? defaultFailFast(mode)
  const env = options.env ?? process.env
  const log = options.log ?? (() => {})
  const stdio = options.stdio ?? 'inherit'
  const runId = options.runId ?? createRunId()
  const ledgerDir = options.ledgerDir ?? join(cwd, ...LEDGER_HOME)
  const lockWaitSeconds = options.lockWaitSeconds ?? DEFAULT_LOCK_WAIT_SECONDS
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS
  const selection = selectGates(graph, mode, { affected: options.affected ?? null, skip: options.skip ?? [] })
  const identity = collectIdentity(cwd, base)
  const startedMs = Date.now()
  const startedAt = new Date(startedMs).toISOString()
  // Reuse is a record-mode decision: only that aggregate assembles evidence
  // from the lanes it produces, and only it may claim an unchanged channel.
  // `pr` and `heavy` still record the keys of the channels they run, so a
  // later `record` on the same HEAD reuses their passing results instead of
  // running the same channel twice. A dirty tree records nothing: its lanes
  // are not measured on a tree a later run could claim.
  const clean = identity.porcelain.length === 0
  const reuseEnabled = options.reuse ?? mode === 'record'
  const keysRequested = options.reuse ?? (mode === 'record' || mode === 'pr' || mode === 'heavy')
  const reuseContext = keysRequested && clean && selection.gates.some((gate) => gate.reuse === 'inputs')
    ? createReuseContext({
        cwd,
        headSha: identity.headSha,
        clean,
        artifactSha256: buildArtifactSha256(cwd),
        versions: options.versions ?? reuseVersions({ env }),
        ledgers: readLedgers(ledgerDir),
        graph,
      })
    : null
  if (reuseContext !== null) reuseContext.fileList = repositoryFiles(cwd)
  /** Reuse keys computed for this run, cached so a rerun decision is not rehashed. */
  const reuseKeys = new Map()
  const selectedIds = new Set(selection.gates.map((gate) => gate.id))
  const skippedByUser = new Set(selection.skippedByUser)
  /** Gates the run owns at all: a user-skipped gate still propagates to `needs`. */
  const participates = (id) => selectedIds.has(id) || skippedByUser.has(id)
  const records = new Map(modeGateIds.map((id) => [id, {
    id,
    state: 'pending',
    exitCode: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    queueMs: null,
    skipReason: null,
    reusedFrom: null,
    command: null,
    reuseKey: null,
    artifactSha256: null,
    attempts: 0,
  }]))
  const readyAt = new Map()
  /** Completed gates' command records; the record-lanes preparation reads them. */
  const gateCommands = new Map()
  /** Gates whose in-process preparation already ran. */
  const prepared = new Set()
  const pending = [...selection.gates]
  const running = new Map()
  // An inherited lock means an outer heavy command already owns the machine;
  // taking it again would deadlock, so gates run directly and inherit the flag.
  const lock = { held: env.DSH_HEAVY_LOCK_HELD === '1', acquiring: null, release: null, error: null, queueMs: 0 }
  let stopReason = null

  // A record run keeps its intermediate recorder inputs under the run id; the
  // budget gate writes its --json report there and the lane preparation reads it.
  const recordRunDirectory = mode === 'record' ? join(ledgerDir, runId) : null
  if (recordRunDirectory !== null) mkdirSync(recordRunDirectory, { recursive: true })

  // `--commands-file` is the heavy workflow's publisher input: one
  // `{name, exitCode}` row per gate that actually ran, in aggregate order.
  // Rewriting the whole file on every completion keeps a retried gate to one
  // row, which the publisher rejects as a duplicate otherwise.
  const commandsPath = options.commandsFile == null ? null : resolve(cwd, options.commandsFile)
  const commandResults = new Map()
  const writeCommandResults = () => {
    if (commandsPath === null) return
    mkdirSync(dirname(commandsPath), { recursive: true })
    const rows = modeGateIds
      .filter((id) => commandResults.has(id))
      .map((id) => JSON.stringify({ name: id, exitCode: commandResults.get(id) }))
    writeFileSync(commandsPath, rows.length === 0 ? '' : `${rows.join('\n')}\n`)
  }
  if (commandsPath !== null) writeCommandResults()

  for (const id of selection.notSelected) records.get(id).state = 'not-selected'
  for (const id of skippedByUser) {
    Object.assign(records.get(id), { state: 'skipped', skipReason: 'user skip', finishedAt: nowIso() })
    log(`SKIP ${id} (user skip)`)
  }

  const needsSatisfied = (gate) => gate.needs.every((id) => !participates(id) || PASSING.has(records.get(id).state))
  const needsBlocker = (gate) => {
    for (const id of gate.needs) {
      if (!participates(id)) continue
      const upstream = records.get(id)
      if (PASSING.has(upstream.state)) continue
      return TERMINAL.has(upstream.state) ? upstream : null
    }
    return null
  }
  const afterSettled = (gate) => gate.after.every((id) => !participates(id) || TERMINAL.has(records.get(id).state))
  const resourceFree = (gate) => {
    if (gate.resource === null) return true
    let used = 0
    for (const entry of running.values()) if (entry.gate.resource === gate.resource) used += 1
    return used < graph.resources[gate.resource]
  }
  const hasRunningExclusive = () => [...running.values()].some((entry) => entry.gate.exclusive)
  const settle = (gate, state, reason) => {
    Object.assign(records.get(gate.id), { state, skipReason: reason, finishedAt: nowIso() })
    pending.splice(pending.indexOf(gate), 1)
    log(`${state === 'skipped' ? 'SKIP' : 'FAIL'} ${gate.id} (${reason})`)
  }
  const requestLock = () => {
    if (lock.held || lock.acquiring !== null || lock.error !== null) return
    lock.acquiring = acquireMachineLock({ cwd, env, waitSeconds: lockWaitSeconds }).then(
      (held) => {
        lock.held = true
        lock.release = held.release
        lock.queueMs += held.queueMs
        lock.acquiring = null
        log(`LOCK acquired after ${String(held.queueMs)}ms`)
      },
      (error) => {
        lock.error = error.message
        lock.acquiring = null
      },
    ).then(() => undefined)
  }
  /**
   * The reuse key of one gate for this run, cached until the build artifact
   * changes. Null when the run does not reuse results.
   */
  const reuseKeyFor = (gate) => {
    if (reuseContext === null) return null
    const cached = reuseKeys.get(gate.id)
    if (cached !== undefined) return cached
    const artifactDependent = reuseContext.artifactDependent.has(gate.id)
    const key = reuseKeyOf({
      gate,
      cwd,
      artifactSha256: artifactDependent ? reuseContext.artifactSha256 : null,
      versions: reuseContext.versions,
      digestCache: reuseContext.digestCache,
      files: reuseContext.fileList,
    })
    reuseKeys.set(gate.id, key)
    return key
  }
  /**
   * Reuse one gate's result from an ancestor run, or return false and let the
   * gate run. The copied lane lands in this run's lane directory before the
   * ledger records the decision, so a lane-write failure reruns the gate.
   */
  const tryReuseGate = (gate) => {
    if (!reuseEnabled || reuseContext === null || gate.reuse !== 'inputs') return false
    const decision = findReusedGate({ gate, context: reuseContext, key: reuseKeyFor(gate) })
    if (!decision.reused) return false
    const finishedAt = nowIso()
    const artifactDependent = reuseContext.artifactDependent.has(gate.id)
    let lane = null
    try {
      lane = writeReusedLane({
        cwd,
        runId,
        gateId: gate.id,
        reusedFrom: decision.reusedFrom,
        key: decision.key,
        lane: decision.lane,
        headSha: identity.headSha,
        diffSha256: identity.diffSha256,
      })
    } catch (error) {
      log(`WARN reuse ${gate.id} failed (${error.message}); rerunning`)
      return false
    }
    const record = records.get(gate.id)
    Object.assign(record, {
      state: 'reused',
      exitCode: 0,
      startedAt: finishedAt,
      finishedAt,
      durationMs: 0,
      queueMs: 0,
      reusedFrom: decision.reusedFrom,
      command: decision.command,
      reuseKey: decision.key.key,
      artifactSha256: artifactDependent ? reuseContext.artifactSha256 : null,
    })
    pending.splice(pending.indexOf(gate), 1)
    gateCommands.set(gate.id, { id: gate.id, ...decision.command, reusedFrom: decision.reusedFrom })
    commandResults.set(gate.id, 0)
    writeCommandResults()
    log(`REUSE ${gate.id} (${decision.reusedFrom.runId} at ${decision.reusedFrom.headSha.slice(0, 8)})${lane === null ? '' : ` lane ${lane.gateId}`}`)
    return true
  }
  const startGate = (gate) => {
    const record = records.get(gate.id)
    record.attempts += 1
    record.startedAt ??= nowIso()
    const startedAtMs = Date.now()
    const readyAtMs = readyAt.get(gate.id)
    record.queueMs = readyAtMs === undefined ? 0 : startedAtMs - readyAtMs
    const args = gate.args.map((arg) => arg.replaceAll('{base}', base).replaceAll('{runId}', runId))
    const commandLine = [...Object.entries(gate.env).map(([name, value]) => `${name}=${value}`), gate.command, ...args].join(' ')
    const childEnv = { ...env, ...gate.env, DSH_GATE_RUN: runId }
    if (lock.held) childEnv.DSH_HEAVY_LOCK_HELD = '1'
    if (reuseContext !== null && gate.reuse === 'inputs') {
      record.reuseKey = reuseKeyFor(gate)?.key ?? null
      record.artifactSha256 = reuseContext.artifactDependent.has(gate.id) ? reuseContext.artifactSha256 : null
    }
    const child = spawn(gate.command, args, { cwd, env: childEnv, detached: true, stdio })
    const entry = { gate, child, startedAtMs, commandLine, interrupted: false, result: undefined }
    entry.settled = new Promise((resolveExit) => {
      child.once('exit', (code, signal) => {
        if (entry.result !== undefined) return
        entry.result = { code: code ?? 1, signal }
        resolveExit()
      })
      child.once('error', (error) => {
        if (entry.result !== undefined) return
        entry.result = { code: 1, error: error.message }
        resolveExit()
      })
    })
    running.set(gate.id, entry)
    pending.splice(pending.indexOf(gate), 1)
    log(`START ${gate.id}`)
  }
  const killForFailFast = async (failedEntry) => {
    const entries = [...running.values(), failedEntry].filter((entry) => entry.child.pid !== undefined)
    for (const entry of entries) {
      killGroup(entry.child.pid, 'SIGTERM')
      if (entry.child.exitCode === null && entry.child.signalCode === null) entry.interrupted = true
    }
    await delay(killGraceMs)
    for (const entry of entries) {
      if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue
      killGroup(entry.child.pid, 'SIGKILL')
    }
  }
  const complete = (entry) => {
    running.delete(entry.gate.id)
    const record = records.get(entry.gate.id)
    record.exitCode = entry.result.code
    record.finishedAt = nowIso()
    record.durationMs = Date.now() - entry.startedAtMs
    record.command = {
      command: entry.commandLine,
      exitCode: entry.result.code,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
    }
    gateCommands.set(entry.gate.id, {
      id: entry.gate.id,
      command: entry.commandLine,
      exitCode: entry.result.code,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
    })
    // The measurement build's artifact is the input of every later lane's
    // reuse key: record its digest and re-key the build itself with it.
    if (entry.result.code === 0 && entry.gate.id === 'build' && reuseContext !== null) {
      reuseContext.artifactSha256 = buildArtifactSha256(cwd)
      reuseKeys.delete('build')
      record.reuseKey = reuseKeyFor(entry.gate)?.key ?? null
      record.artifactSha256 = reuseContext.artifactSha256
    }
    if (!entry.interrupted) {
      commandResults.set(entry.gate.id, entry.result.code)
      writeCommandResults()
    }
    if (entry.interrupted) {
      record.state = 'skipped'
      record.skipReason = 'fail-fast'
      log(`SKIP ${entry.gate.id} (fail-fast)`)
      return
    }
    if (entry.result.code === 0) {
      record.state = 'passed'
      log(`PASS ${entry.gate.id} ${String(record.durationMs)}ms`)
      return
    }
    if (record.attempts <= entry.gate.retries) {
      Object.assign(record, { startedAt: null, finishedAt: null, durationMs: null, exitCode: null })
      pending.push(entry.gate)
      log(`RETRY ${entry.gate.id} (attempt ${String(record.attempts)})`)
      return
    }
    record.state = 'failed'
    if (entry.result.error !== undefined) record.skipReason = entry.result.error
    log(`FAIL ${entry.gate.id} exit=${String(entry.result.code)}`)
    if (!entry.gate.allowFailure && failFast) {
      stopReason = 'fail-fast'
      void killForFailFast(entry)
    }
  }

  try {
    while (pending.length > 0 || running.size > 0) {
      for (const entry of [...running.values()]) if (entry.result !== undefined) complete(entry)
      for (const gate of [...pending]) {
        if (stopReason !== null) {
          settle(gate, 'skipped', 'fail-fast')
          continue
        }
        const blocker = needsBlocker(gate)
        if (blocker !== null) settle(gate, 'skipped', `needs ${blocker.id} ${blocker.state}`)
        else if (lock.error !== null && needsMachineLock(gate)) settle(gate, 'failed', `machine lock unavailable: ${lock.error}`)
      }
      for (const gate of [...pending]) {
        if (gate.prepare == null || prepared.has(gate.id) || !needsSatisfied(gate) || !afterSettled(gate)) continue
        prepared.add(gate.id)
        try {
          const preparedLanes = deriveRecordLanes({ cwd, runId, commands: gateCommands, budgetReport: budgetReportPath(runId) })
          log(`PREPARED ${gate.id} (${gate.prepare}: ${String(preparedLanes.lanes.length)} lanes)`)
        } catch (error) {
          settle(gate, 'failed', `prepare ${gate.prepare}: ${error.message}`)
        }
      }
      for (const gate of pending) if (!readyAt.has(gate.id) && needsSatisfied(gate) && afterSettled(gate)) readyAt.set(gate.id, Date.now())
      // Reuse is an instant decision, not a running gate: resolve it before
      // the concurrency caps so it never waits for a host slot or the lock.
      if (reuseContext !== null) {
        for (const gate of [...pending]) {
          if (stopReason !== null) continue
          if (!needsSatisfied(gate) || !afterSettled(gate)) continue
          tryReuseGate(gate)
        }
      }
      for (const gate of [...pending]) {
        if (running.size >= max) break
        if (!needsSatisfied(gate) || !afterSettled(gate)) continue
        if (gate.exclusive && running.size > 0) continue
        if (hasRunningExclusive()) continue
        if (!resourceFree(gate)) continue
        if (needsMachineLock(gate) && !lock.held) {
          requestLock()
          continue
        }
        startGate(gate)
      }
      assertSchedulingProgress({ pendingCount: pending.length, runningCount: running.size, acquiring: lock.acquiring !== null })
      const waits = [...running.values()].map((entry) => entry.settled)
      if (lock.acquiring !== null) waits.push(lock.acquiring)
      if (waits.length > 0) await Promise.race(waits)
    }
  } finally {
    if (lock.release !== null) await lock.release()
  }

  const finishedMs = Date.now()
  const ledgerGates = modeGateIds.map((id) => {
    const record = records.get(id)
    return {
      id,
      state: record.state,
      exitCode: record.exitCode,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      durationMs: record.durationMs,
      queueMs: record.queueMs,
      skipReason: record.skipReason,
      reusedFrom: record.reusedFrom,
      command: record.command,
      reuseKey: record.reuseKey,
      artifactSha256: record.artifactSha256,
      attempts: record.attempts,
    }
  })
  const byId = new Map(graph.gates.map((gate) => [gate.id, gate]))
  const blocking = (gate) => !byId.get(gate.id).allowFailure
  const failed = ledgerGates.filter((gate) => gate.state === 'failed')
  const skipped = ledgerGates.filter((gate) => gate.state === 'skipped')
  const notSelected = ledgerGates.filter((gate) => gate.state === 'not-selected')
  const failedBlocking = failed.filter(blocking)
  const skippedBlocking = skipped.filter((gate) => blocking(gate) && gate.skipReason !== 'user skip')
  const userSkippedBlocking = skipped.filter((gate) => blocking(gate) && gate.skipReason === 'user skip')
  const verdict = failedBlocking.length + skippedBlocking.length > 0
    ? 'failed'
    : (userSkippedBlocking.length > 0 ? 'incomplete' : 'passed')
  const durations = new Map(ledgerGates.filter((gate) => gate.durationMs !== null).map((gate) => [gate.id, gate.durationMs]))
  const ledger = {
    formatVersion: FORMAT_VERSION,
    runId,
    mode,
    argv: options.argv ?? [],
    failFast,
    identity,
    gates: ledgerGates,
    summary: {
      verdict,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      totalMs: finishedMs - startedMs,
      queueMs: lock.queueMs,
      criticalPath: criticalPathOf(selection.gates, durations),
      resources: resourceBusyMs(graph, selection.gates, durations),
      passed: ledgerGates.filter((gate) => gate.state === 'passed').map((gate) => gate.id),
      reused: ledgerGates.filter((gate) => gate.state === 'reused').map((gate) => gate.id),
      failed: failed.map((gate) => gate.id),
      skipped: skipped.map((gate) => gate.id),
      notSelected: notSelected.map((gate) => gate.id),
    },
    duplicates: duplicatesOf(ledgerDir, identity, runId, ledgerGates),
  }
  mkdirSync(ledgerDir, { recursive: true })
  const ledgerPath = join(ledgerDir, `${runId}.json`)
  writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`)
  return { ledger, ledgerPath, exitCode: verdict === 'passed' ? 0 : 1 }
}

/**
 * The dependency chain with the largest summed measured duration.
 *
 * @param {object[]} gates Selected gates.
 * @param {Map<string, number>} durations Measured gate durations.
 * @returns {string[]} Gate ids along the critical path, empty when nothing ran.
 */
function criticalPathOf(gates, durations) {
  const byId = new Map(gates.map((gate) => [gate.id, gate]))
  const memo = new Map()
  const best = (id) => {
    if (memo.has(id)) return memo.get(id)
    const upstream = [...byId.get(id).needs, ...byId.get(id).after].filter((ref) => byId.has(ref) && durations.has(ref))
    let tail = { ids: [], ms: 0 }
    for (const ref of upstream) {
      const candidate = best(ref)
      if (candidate.ms > tail.ms) tail = candidate
    }
    const path = { ids: [...tail.ids, id], ms: tail.ms + durations.get(id) }
    memo.set(id, path)
    return path
  }
  let longest = { ids: [], ms: 0 }
  for (const gate of gates) {
    const candidate = best(gate.id)
    if (candidate.ms > longest.ms) longest = candidate
  }
  return longest.ids
}

/**
 * Measured busy time per shared resource.
 *
 * @param {object} graph Gate graph.
 * @param {object[]} gates Selected gates.
 * @param {Map<string, number>} durations Measured gate durations.
 * @returns {Record<string, number>} Milliseconds per resource name.
 */
function resourceBusyMs(graph, gates, durations) {
  const busy = {}
  for (const name of Object.keys(graph.resources)) {
    busy[name] = gates
      .filter((gate) => gate.resource === name && durations.has(gate.id))
      .reduce((total, gate) => total + durations.get(gate.id), 0)
  }
  return busy
}

/**
 * Gates this run passed that an earlier run of the same identity already passed.
 *
 * Reported only; a duplicate is a signal that a run was repeated, not a failure.
 *
 * @param {string} ledgerDir Ledger directory.
 * @param {object} identity Current artifact identity.
 * @param {string} runId Current run id.
 * @param {object[]} gates Current ledger gates.
 * @returns {Array<{id: string, runId: string}>} Previously passing gates.
 */
function duplicatesOf(ledgerDir, identity, runId, gates) {
  const duplicates = []
  const seen = new Set()
  for (const previous of readLedgers(ledgerDir)) {
    if (previous.runId === runId) continue
    if (previous.identity?.headSha !== identity.headSha) continue
    if (previous.identity?.diffSha256 !== identity.diffSha256) continue
    for (const gate of previous.gates ?? []) {
      if (gate.state !== 'passed' || seen.has(gate.id)) continue
      if (!gates.some((current) => current.id === gate.id && current.state === 'passed')) continue
      seen.add(gate.id)
      duplicates.push({ id: gate.id, runId: previous.runId })
    }
  }
  return duplicates
}
