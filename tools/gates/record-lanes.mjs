#!/usr/bin/env node
/**
 * Derive the record-mode lanes that the gate scripts do not write themselves.
 *
 * `npm run gates -- record` runs each channel once; three lanes the release
 * evidence requires have no lane-writing script of their own:
 *
 * - `build`: composed from the measurement `build` gate and the `release-build`
 *   gate command records. The scheduler prepares its `compose` gate in-process
 *   with its completed gate records, so this module reads the two builds instead
 *   of re-running one.
 * - `unit`: derived from the `unit-coverage` lane's measured `results.testFiles`
 *   map, so no cited test runs twice. The command rows name the `node --test`
 *   entry point each file was measured through, carrying the coverage gate's
 *   window; the lane also records the coverage command as `results.derivedFrom`.
 * - `budget`: built from the `budget` gate's `--json` report, because
 *   `budget.mjs` writes a report but no lane.
 *
 * Every derived lane takes the `unit-coverage` lane's identity: that lane was
 * written after the measurement build and before `release-build` replaced
 * `lib/`, which is the artifact the other lanes measured. After writing, the
 * module refuses to pass unless every lane `evidence-compose` requires (its
 * `REQUIRED_LANES`, plus a transcript lane when the catalog needs one) exists
 * for the run.
 *
 * The scheduler runs `deriveRecordLanes` in-process before the `compose` gate
 * (the graph marks that gate with `prepare: 'record-lanes'`). The CLI exists for
 * re-deriving lanes out of process; it reads the same records from
 * `DSH_GATE_COMMANDS`:
 *
 *   node tools/gates/record-lanes.mjs --run <runId> [--budget-report <path>]
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { REQUIRED_LANES, requiredLanes } from '../../scripts/evidence/evidence-compose.mjs'
import { hashInputs, readLaneResults, writeLaneResult } from '../../scripts/evidence/lane-result.mjs'

/** Lanes this module writes; every other required lane has its own writer. */
export const DERIVED_LANES = Object.freeze(['build', 'unit', 'budget'])

/**
 * Lane id to the record-mode gate whose script writes that lane. `transcripts`
 * is conditional: it appears only when the catalog cites a transcript check.
 */
export const LANE_GATES = Object.freeze({
  e2e: 'e2e',
  browser: 'browser',
  live: 'live',
  negative: 'negative',
  reproduction: 'reproduce',
  transcripts: 'transcripts',
})

/**
 * The `--json` destination the budget gate writes and this module reads.
 *
 * @param {string} runId Run id.
 * @returns {string} Repo-relative POSIX path.
 */
export function budgetReportPath(runId) {
  return join('.dsh-cowork', 'gates', runId, 'budget.raw.json')
}

/**
 * Read and validate the scheduler's completed-gate command records.
 *
 * @param {string|undefined} raw Serialized `DSH_GATE_COMMANDS`.
 * @returns {Map<string, object>} Command records by gate id.
 * @throws {Error} When the payload is absent or a record is incomplete.
 */
export function parseGateCommands(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('record lanes: DSH_GATE_COMMANDS is missing; run the graph through npm run gates -- record')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`record lanes: DSH_GATE_COMMANDS is not valid JSON: ${error.message}`)
  }
  if (!Array.isArray(parsed)) throw new Error('record lanes: DSH_GATE_COMMANDS must be a JSON array')
  const commands = new Map()
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || entry.id === '') {
      throw new Error('record lanes: every DSH_GATE_COMMANDS entry needs a gate id')
    }
    if (
      typeof entry.command !== 'string' || entry.command.trim() === ''
      || !Number.isInteger(entry.exitCode)
      || typeof entry.startedAt !== 'string' || typeof entry.finishedAt !== 'string'
    ) {
      throw new Error(`record lanes: gate "${entry.id}" has an incomplete command record`)
    }
    commands.set(entry.id, entry)
  }
  return commands
}

/**
 * One passing gate's command record, in the lane-result shape.
 *
 * @param {Map<string, object>} commands Command records by gate id.
 * @param {string} gateId Gate id.
 * @returns {{command: string, exitCode: number, startedAt: string, finishedAt: string}} Command record.
 * @throws {Error} When the gate is missing or did not pass.
 */
function passingCommand(commands, gateId) {
  const entry = commands.get(gateId)
  if (entry === undefined) throw new Error(`record lanes: gate "${gateId}" has no command record in DSH_GATE_COMMANDS`)
  if (entry.exitCode !== 0) throw new Error(`record lanes: gate "${gateId}" exited ${String(entry.exitCode)}; lanes are only derived from passing gates`)
  return { command: entry.command, exitCode: entry.exitCode, startedAt: entry.startedAt, finishedAt: entry.finishedAt }
}

/**
 * The measurement build's identity: the one every lane wrote before the release
 * build replaced `lib/`.
 *
 * @param {Map<string, object>} lanes Lane results by gate id.
 * @returns {object} Lane identity.
 * @throws {Error} When the coverage lane, the only always-present pre-release lane, is missing.
 */
export function measurementIdentity(lanes) {
  const source = lanes.get('unit-coverage')
  if (source === undefined) {
    throw new Error('record lanes: the unit-coverage lane is missing, so no measured identity exists for the derived lanes')
  }
  const identity = source.identity
  if (identity === null || typeof identity !== 'object' || identity.artifactSha256 === null) {
    throw new Error('record lanes: the unit-coverage lane recorded no built artifact; run the build gate first')
  }
  return identity
}

/**
 * Read one JSON file, naming the path and purpose in the error.
 *
 * @param {string} path Absolute path.
 * @param {string} label What the file is.
 * @returns {any} Parsed JSON.
 * @throws {Error} When the file is absent or not JSON.
 */
function readJsonFile(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`record lanes: cannot read the ${label} ${path}: ${error.message}`)
  }
}

/**
 * The lanes this repository's catalog requires from one run.
 *
 * @param {string} cwd Repository root.
 * @returns {string[]} Required lane ids, in compose's order.
 */
export function requiredRecordLanes(cwd) {
  const catalog = readJsonFile(resolve(cwd, 'tests/acceptance/invariants.json'), 'invariant catalog')
  return requiredLanes(catalog)
}

/**
 * Derive the `unit` lane from the coverage lane's measured statuses.
 *
 * @param {{cwd: string, runId: string, lanes: Map<string, object>, commands: Map<string, object>}} input Inputs.
 * @returns {object} Written lane result.
 */
export function deriveUnitLane({ cwd, runId, lanes, commands }) {
  const source = lanes.get('unit-coverage')
  if (source === undefined) throw new Error('record lanes: the unit-coverage lane is missing, so the unit lane cannot be derived')
  const testFiles = source.results?.testFiles
  if (testFiles === null || typeof testFiles !== 'object' || Array.isArray(testFiles) || Object.keys(testFiles).length === 0) {
    throw new Error('record lanes: the unit-coverage lane recorded no test statuses')
  }
  const coverage = passingCommand(commands, 'unit-coverage')
  const rows = Object.keys(testFiles).sort().map((file) => ({
    command: `node --test ${file}`,
    exitCode: 0,
    startedAt: coverage.startedAt,
    finishedAt: coverage.finishedAt,
  }))
  return writeLaneResult({
    cwd,
    gateId: 'unit',
    runId,
    identity: measurementIdentity(lanes),
    command: coverage,
    results: {
      tests: testFiles,
      commands: rows,
      derivedFrom: { lane: 'unit-coverage', command: coverage.command, note: 'per-file node --test entry point of the coverage run' },
    },
    inputsSha256: hashInputs(cwd, [join('.dsh-cowork', 'lanes', runId, 'unit-coverage.json')]),
  }).result
}

/**
 * Build the `budget` lane from the budget gate's `--json` report.
 *
 * @param {{cwd: string, runId: string, lanes: Map<string, object>, commands: Map<string, object>, budgetReport: string}} input Inputs.
 * @returns {object} Written lane result.
 */
export function deriveBudgetLane({ cwd, runId, lanes, commands, budgetReport }) {
  const budgets = readJsonFile(resolve(cwd, budgetReport), 'budget report')
  const gate = passingCommand(commands, 'budget')
  const command = {
    command: `node scripts/evidence/budget.mjs --json ${budgetReport}`,
    exitCode: 0,
    startedAt: gate.startedAt,
    finishedAt: gate.finishedAt,
  }
  return writeLaneResult({
    cwd,
    gateId: 'budget',
    runId,
    identity: measurementIdentity(lanes),
    command,
    results: { budgets, commands: [command] },
    inputsSha256: hashInputs(cwd, ['package.json', 'tests/acceptance/invariants.json']),
  }).result
}

/**
 * Build the `build` lane from the two build gate command records.
 *
 * @param {{cwd: string, runId: string, lanes: Map<string, object>, commands: Map<string, object>}} input Inputs.
 * @returns {object} Written lane result.
 */
export function deriveBuildLane({ cwd, runId, lanes, commands }) {
  const build = passingCommand(commands, 'build')
  const release = passingCommand(commands, 'release-build')
  return writeLaneResult({
    cwd,
    gateId: 'build',
    runId,
    identity: measurementIdentity(lanes),
    command: release,
    results: { commands: [build, release] },
    inputsSha256: hashInputs(cwd, ['package.json', 'package-lock.json']),
  }).result
}

/**
 * Refuse to continue unless every required lane exists for the run.
 *
 * @param {{cwd: string, runId: string, required: string[]}} input Inputs.
 * @returns {string[]} The required lane ids.
 * @throws {Error} When a required lane is missing.
 */
export function assertRequiredLanes({ cwd, runId, required }) {
  const lanes = readLaneResults({ cwd, runId })
  const missing = required.filter((gateId) => !lanes.has(gateId))
  if (missing.length > 0) {
    throw new Error(`record lanes: run ${runId} is missing required lane(s) under .dsh-cowork/lanes/${runId}: ${missing.join(', ')}`)
  }
  return required
}

/**
 * Derive every missing record lane and prove the run is composable.
 *
 * @param {object} input
 * @param {string} input.cwd Repository root.
 * @param {string} input.runId Run id.
 * @param {Map<string, object>} input.commands Completed gate command records by gate id.
 * @param {string} [input.budgetReport] Budget report path; defaults to the record graph's.
 * @param {string[]} [input.required] Required lanes; defaults to the catalog's.
 * @returns {{runId: string, lanes: string[], identity: object}} Derived run facts.
 */
export function deriveRecordLanes({ cwd, runId, commands, budgetReport = budgetReportPath(runId), required }) {
  const lanes = readLaneResults({ cwd, runId })
  const identity = measurementIdentity(lanes)
  deriveBuildLane({ cwd, runId, lanes, commands })
  deriveUnitLane({ cwd, runId, lanes, commands })
  deriveBudgetLane({ cwd, runId, lanes, commands, budgetReport })
  const needed = required ?? requiredRecordLanes(cwd)
  assertRequiredLanes({ cwd, runId, required: needed })
  return { runId, lanes: needed, identity }
}

/** Print usage. */
function usage() {
  console.log('usage: node tools/gates/record-lanes.mjs --run <runId> [--budget-report <path>]')
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      run: { type: 'string' },
      'budget-report': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    usage()
    return
  }
  if (values.run === undefined || values.run.trim() === '') throw new Error('missing required --run <runId>')
  const result = deriveRecordLanes({
    cwd: process.cwd(),
    runId: values.run,
    commands: parseGateCommands(process.env.DSH_GATE_COMMANDS),
    ...(values['budget-report'] === undefined ? {} : { budgetReport: values['budget-report'] }),
  })
  console.log(`PASS record-lanes: ${String(result.lanes.length)} required lanes for ${result.runId} (${REQUIRED_LANES.join(', ')})`)
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`FAIL record-lanes: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
