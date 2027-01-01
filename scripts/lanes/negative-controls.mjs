#!/usr/bin/env node
/**
 * The negative-control runner.
 *
 * Every `passing` check in `tests/acceptance/invariants.json` declares how to
 * make it fail. This module executes each control and requires the documented
 * failure fragment:
 *
 * - `mutation`: the meta-test at `tests/acceptance/negative/<id>.test.mjs`
 *   copies the tree, injects the documented mutation, and fails when the
 *   check's own evidence test stays green. The meta-test is the command, so a
 *   broken mutation makes it non-zero.
 * - `fault`: `scripts/lanes/e2e.mjs --fault <id>` injects the registered
 *   boundary fault; the lane exits non-zero and prints an `EXPECTED-FAILURE`
 *   line naming the check. The marker is required, because a control that
 *   failed at a different check proves nothing about this one.
 *
 * `--shard <i>/<n>` (1-based) selects one stable slice of the sorted control
 * ids: the shards are disjoint and their union is every control, and each shard
 * keeps the catalog order. A successful run writes its own rows to
 * `.dsh-cowork/lanes/<runId>/negative.json`; the recorder runs every control in
 * one process, so its lane file carries the whole set.
 *
 * Usage:
 *   node scripts/lanes/negative-controls.mjs [--check <id>]... [--shard <i>/<n>] [--list] [--json <path>]
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { BUDGET_FAULTS } from './budget.mjs'
import { consumerBuild } from '../build/build-artifact.mjs'
import { commandRecord, hashInputs, resolveRunId, publishLaneResult } from '../lib/lane-result.mjs'
import { FAULTS } from '../lib/faults.mjs'
import { BROWSER_FAULTS } from '../../tests/browser/faults.mjs'
import { TRANSCRIPT_FAULTS } from '../../tests/acceptance/transcripts/faults.mjs'
import { ACCEPTANCE_ROOT, run, writeJsonFile } from '../../tests/acceptance/support/cli.mjs'

/**
 * Read one repository JSON file.
 *
 * @param {string} rel Repo-relative path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(rel) {
  return JSON.parse(readFileSync(join(ACCEPTANCE_ROOT, rel), 'utf8'))
}

/**
 * Every passing check with its invariant and negative control.
 *
 * @returns {Array<{ invariant: string, check: object }>} Passing checks.
 */
export function passingChecks() {
  return readJson('tests/acceptance/invariants.json').invariants
    .flatMap((invariant) => invariant.checks
      .filter((check) => check.state === 'passing')
      .map((check) => ({ invariant: invariant.id, check })))
}

/**
 * The negative-control CLI: the shared acceptance flags plus `--shard`.
 *
 * The parser stays local so the shared acceptance CLI surface is unchanged;
 * only this runner accepts the extra option.
 *
 * @returns {{ check?: string[], list: boolean, json?: string, shard?: string, help: boolean }} Parsed values.
 */
function parseNegativeArgs() {
  const { values } = parseArgs({
    options: {
      check: { type: 'string', multiple: true },
      list: { type: 'boolean', default: false },
      json: { type: 'string' },
      shard: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  return values
}

/**
 * Parse `--shard <i>/<n>` (1-based), or null when the option is absent.
 *
 * @param {string|undefined} value Option value.
 * @returns {{index: number, count: number}|null} Shard selector.
 * @throws {Error} when the value is not `<i>/<n>` inside the declared range.
 */
export function parseShard(value) {
  if (value === undefined) return null
  const match = /^(\d+)\/(\d+)$/u.exec(String(value))
  if (match === null) throw new Error(`--shard must be <index>/<count>, for example 1/3; got ${JSON.stringify(value)}`)
  const index = Number(match[1])
  const count = Number(match[2])
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || count < 1 || index < 1 || index > count) {
    throw new Error(`--shard must name shard 1..count; got ${JSON.stringify(value)}`)
  }
  return { index, count }
}

/**
 * One stable slice of the controls: sorted ids are assigned round-robin to the
 * shards, and the selected rows keep their catalog order.
 *
 * @param {Array<{ check: object }>} rows Every selected control.
 * @param {{index: number, count: number}|null} shard Shard selector, or null for all.
 * @returns {Array<{ check: object }>} Shard rows.
 */
export function shardControls(rows, shard) {
  if (shard === null) return rows
  const ordinal = new Map([...rows.map((row) => row.check.id)].sort().map((id, index) => [id, index]))
  return rows.filter((row) => ordinal.get(row.check.id) % shard.count === shard.index - 1)
}

/**
 * Execute one unit mutation control.
 *
 * @param {{ invariant: string, check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function unitControl(row) {
  const checkId = row.check.id
  const expectedFailure = row.check.negativeControl.expectedFailure
  const path = `tests/acceptance/negative/${checkId}.test.mjs`
  const { exitCode, output } = run('node', ['--test', path])
  const marker = `NEGATIVE-CONTROL ${checkId}:`
  const matched = exitCode === 0 && output.includes(marker) && output.includes(expectedFailure)
  return {
    id: checkId,
    lane: row.check.lane,
    passed: matched,
    expectedFailure,
    evidence: matched
      ? `${path} exited 0 and printed the fragment`
      : `exit=${String(exitCode)}; expected ${JSON.stringify(expectedFailure)} after ${marker}; output tail: ${output.slice(-1500)}`,
  }
}

/**
 * Execute one keyless E2E fault control.
 *
 * @param {{ invariant: string, check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function faultControl(row) {
  if (row.check.lane === 'transcript') return transcriptFaultControl(row)
  if (row.check.lane === 'browser') return browserFaultControl(row)
  return e2eFaultControl(row)
}

/**
 * Execute one keyless E2E fault control.
 *
 * @param {{ invariant: string, check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function e2eFaultControl(row) {
  const checkId = row.check.id
  const faultId = row.check.negativeControl.fault
  const fault = FAULTS.get(faultId)
  if (fault === undefined) throw new Error(`${checkId}: fault ${faultId} is not registered`)
  const expectedFailure = row.check.negativeControl.expectedFailure
  const { exitCode, output } = run('node', ['scripts/lanes/e2e.mjs', '--fault', faultId])
  const marker = `EXPECTED-FAILURE ${fault.scenario}:`
  const markerLine = output.split('\n').find((line) => line.startsWith(marker)) ?? ''
  const matched = faultMatched(exitCode, markerLine, expectedFailure)
  return {
    id: checkId,
    lane: row.check.lane,
    passed: matched,
    expectedFailure,
    evidence: matched
      ? `${markerLine.trim()} (exit ${String(exitCode)})`
      : `exit=${String(exitCode)}; expected a non-zero run with ${JSON.stringify(marker)} and ${JSON.stringify(expectedFailure)}; output tail: ${output.slice(-1500)}`,
  }
}

/**
 * Execute one browser fault control.
 *
 * The faulted Chromium run must exit non-zero and print
 * `EXPECTED-FAILURE <scenario>:` naming the check the fault breaks; a run that
 * failed at another check proves nothing about this one.
 *
 * @param {{ invariant: string, check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function browserFaultControl(row) {
  const checkId = row.check.id
  const faultId = row.check.negativeControl.fault
  const fault = BROWSER_FAULTS.get(faultId)
  if (fault === undefined) throw new Error(`${checkId}: browser fault ${faultId} is not registered`)
  const expectedFailure = row.check.negativeControl.expectedFailure
  const { exitCode, output } = run('node', ['scripts/lanes/browser-panel.mjs', '--fault', faultId], { timeoutMs: 900_000 })
  const marker = `EXPECTED-FAILURE ${fault.scenario}:`
  const markerLine = output.split('\n').find((line) => line.startsWith(marker)) ?? ''
  const matched = faultMatched(exitCode, markerLine, expectedFailure)
  return {
    id: checkId,
    lane: row.check.lane,
    passed: matched,
    expectedFailure,
    evidence: matched
      ? `${markerLine.trim()} (exit ${String(exitCode)})`
      : `exit=${String(exitCode)}; expected a non-zero run with ${JSON.stringify(marker)} and ${JSON.stringify(expectedFailure)}; output tail: ${output.slice(-1500)}`,
  }
}

/**
 * Execute one transcript capture fault control.
 *
 * The faulted capture must exit non-zero and print the named claim's failure,
 * exactly like the E2E fault marker; a run that failed for another claim proves
 * nothing about this check.
 *
 * @param {{ invariant: string, check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function transcriptFaultControl(row) {
  const checkId = row.check.id
  const faultId = row.check.negativeControl.fault
  const fault = TRANSCRIPT_FAULTS.get(faultId)
  if (fault === undefined) throw new Error(`${checkId}: transcript fault ${faultId} is not registered`)
  const expectedFailure = row.check.negativeControl.expectedFailure
  const { exitCode, output } = run('node', ['scripts/lanes/transcripts.mjs', '--fault', faultId])
  const marker = `EXPECTED-FAILURE ${fault.suite}#${fault.claim}:`
  const markerLine = output.split('\n').find((line) => line.startsWith(marker)) ?? ''
  const matched = faultMatched(exitCode, markerLine, expectedFailure)
  return {
    id: checkId,
    lane: row.check.lane,
    passed: matched,
    expectedFailure,
    evidence: matched
      ? `${markerLine.trim()} (exit ${String(exitCode)})`
      : `exit=${String(exitCode)}; expected a non-zero run with ${JSON.stringify(marker)} and ${JSON.stringify(expectedFailure)}; output tail: ${output.slice(-1500)}`,
  }
}

/**
 * Execute one budget-fixture control: the budget lane runs the same metric with
 * a controlled over-budget acquisition and must exit non-zero, naming the
 * metric the check asserts.
 *
 * @param {{ invariant: string, check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function budgetFixtureControl(row) {
  const checkId = row.check.id
  const faultId = row.check.negativeControl.fault
  const fault = BUDGET_FAULTS.get(faultId)
  if (fault === undefined) throw new Error(`${checkId}: budget fault ${faultId} is not registered in scripts/lanes/budget.mjs`)
  const expectedFailure = row.check.negativeControl.expectedFailure
  const { exitCode, output } = run('node', ['scripts/lanes/budget.mjs', '--fault', faultId], { timeoutMs: 900_000 })
  const marker = `EXPECTED-FAILURE ${fault.metric}:`
  const markerLine = output.split('\n').find((line) => line.startsWith(marker)) ?? ''
  const matched = faultMatched(exitCode, markerLine, expectedFailure)
  return {
    id: checkId,
    lane: row.check.lane,
    passed: matched,
    expectedFailure,
    evidence: matched
      ? `${markerLine.trim()} (exit ${String(exitCode)})`
      : `exit=${String(exitCode)}; expected a non-zero run with ${JSON.stringify(marker)} and ${JSON.stringify(expectedFailure)}; output tail: ${output.slice(-1500)}`,
  }
}

/**
 * Whether a faulted lane run is a valid expected failure.
 *
 * @param {number | null} status Child exit status.
 * @param {string} markerLine The `EXPECTED-FAILURE` line, or an empty string.
 * @param {string} expectedFailure Declared failure fragment.
 * @returns {boolean} True when the run failed and named the fragment.
 */
function faultMatched(status, markerLine, expectedFailure) {
  return status !== 0 && markerLine.includes(expectedFailure)
}

/**
 * Execute one control by its declared kind.
 *
 * @param {{ invariant: string, check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
/** Control runners by declared kind. */
const CONTROL_RUNNERS = {
  mutation: unitControl,
  fault: faultControl,
  'budget-fixture': budgetFixtureControl,
}

/**
 * A declared control whose lane has no runner yet.
 *
 * @param {{ check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function unsupportedControl(row) {
  return {
    id: row.check.id,
    lane: String(row.check.lane),
    passed: false,
    expectedFailure: String(row.check.negativeControl?.expectedFailure),
    evidence: `unknown negative-control kind ${String(row.check.negativeControl?.kind)}`,
  }
}

/**
 * Execute one control by its declared kind.
 *
 * @param {{ check: object }} row Passing check row.
 * @returns {{ id: string, lane: string, passed: boolean, expectedFailure: string, evidence: string }} Control result.
 */
function runControl(row) {
  const runner = CONTROL_RUNNERS[row.check.negativeControl?.kind]
  return runner === undefined ? unsupportedControl(row) : runner(row)
}

/**
 * The controls one invocation selected.
 *
 * @param {Array<{ check: object }>} all Every passing check.
 * @param {string[]} requested Explicit ids.
 * @returns {Array<{ check: object }>} Selected rows.
 */
function selectedControls(all, requested) {
  if (requested.length === 0) return all
  const selected = all.filter((row) => requested.includes(row.check.id))
  if (selected.length === requested.length) return selected
  const known = new Set(selected.map((row) => row.check.id))
  throw new Error(`unknown passing check id(s): ${requested.filter((id) => !known.has(id)).join(', ')}`)
}

/**
 * Write this run's rows to the lane result file.
 *
 * @param {object[]} results Control results.
 * @param {{index: number, count: number}|null} shard Shard selector the rows came from.
 * @returns {void}
 */
function writeLane(build, results, shard) {
  return publishLaneResult({
    cwd: ACCEPTANCE_ROOT,
    gateId: 'test-negative-controls',
    runId: resolveRunId(),
    command: commandRecord({ cwd: ACCEPTANCE_ROOT }),
    results: { controls: results, shard },
    inputsSha256: hashInputs(ACCEPTANCE_ROOT, ['package.json', 'tests/acceptance/invariants.json']),
  }, build)
}

/**
 * Print every control result, write the optional JSON summary and the lane
 * result, and fail when any control did not reproduce its declared failure.
 *
 * @param {object[]} results Control results.
 * @param {string | undefined} jsonPath Optional JSON destination.
 * @param {{index: number, count: number}|null} shard Shard selector the rows came from.
 * @returns {void}
 */
async function reportControls(build, results, jsonPath, shard) {
  for (const result of results) {
    console.log(`${result.passed ? 'PASS' : 'FAIL'} negative-control ${result.id}: ${result.evidence}`)
  }
  writeControlJson(jsonPath, results)
  const failed = results.filter((result) => !result.passed)
  if (failed.length > 0) {
    throw new Error(`${String(failed.length)} of ${String(results.length)} negative control(s) failed: ${failed.map((result) => result.id).join(', ')}`)
  }
  await writeLane(build, results, shard)
  console.log(`PASS verify:negative: ${String(results.length)} controls`)
}

/**
 * Write the control results when `--json` asked for them.
 *
 * @param {string | undefined} jsonPath Destination path, or undefined.
 * @param {object[]} results Control results.
 * @returns {void}
 */
function writeControlJson(jsonPath, results) {
  if (jsonPath === undefined) return
  writeJsonFile(jsonPath, {
    formatVersion: 1,
    command: 'npm run test:negative-controls',
    generatedAt: new Date().toISOString(),
    result: results.every((result) => result.passed) ? 'pass' : 'fail',
    controls: results,
  })
}

/**
 * List every passing check and its declared control kind.
 *
 * @param {Array<{ check: object }>} rows Passing check rows.
 * @returns {void}
 */
function listControls(rows) {
  for (const row of rows) {
    console.log(`${row.check.negativeControl?.kind ?? 'none'} ${row.check.id} (${row.invariant})`)
  }
}

async function main() {
  const values = parseNegativeArgs()
  if (values.help) {
    console.log('usage: node scripts/lanes/negative-controls.mjs [--check <id>]... [--shard <i>/<n>] [--list] [--json <path>]')
    return
  }
  const shard = parseShard(values.shard)
  const requested = values.check ?? []
  if (shard !== null && requested.length > 0) throw new Error('--shard and --check select different control sets; use one')
  const all = passingChecks()
  if (values.list) {
    listControls(all)
    return
  }
  const selected = shardControls(selectedControls(all, requested), shard)
  if (selected.length === 0) throw new Error(`--shard ${String(values.shard)} selected no controls`)
  const build = await consumerBuild(ACCEPTANCE_ROOT)
  process.env.DSH_BUILD_GENERATION = build.record.generation
  await reportControls(build, selected.map(runControl), values.json, shard)
}

/** Whether this module is the process entry point. */
function isMain() {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
}

if (isMain()) {
  try {
    await main()
  } catch (error) {
    console.error(`FAIL verify:negative: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
