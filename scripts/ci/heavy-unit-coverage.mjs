#!/usr/bin/env node
/**
 * Decide whether the heavy job may reuse the same run's unit coverage artifact.
 *
 * Both jobs test the same merge commit. `scripts/lib/heavy-contract.mjs check-unit` proves
 * that the downloaded unit ledger records the same head, base, diff, clean
 * worktree, and a passing `test-unit` gate as this job's pre-run artifact.
 * When it does, the coverage files are copied into the workspace and the
 * publisher records the CI source; otherwise the workflow runs the unit lane
 * locally and the publisher records that fallback reason.
 *
 * Usage: node scripts/ci/heavy-unit-coverage.mjs --unit-dir <dir> --artifact <json>
 *   [--github-output]
 */
import { appendFileSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { readUnitExport, importUnit, publishHandoff, readCoverage, exportCoverage } from '../../tools/gates/coverage-bundle.mjs'
import { ciUnitIdentityProblems } from '../lib/heavy-contract.mjs'
import { assertRunId, buildDirectory, readRegular } from '../lib/build-record.mjs'
import { sha256 } from '../lib/identity.mjs'
import { isDeepStrictEqual } from 'node:util'

const COVERAGE_FILES = Object.freeze([
  'coverage/unit.lcov',
  'coverage/unit.json',
  'coverage/istanbul/coverage-final.json',
])
const RUN_ID = /^[1-9][0-9]*$/u

function requiredEnv(env, name) {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}

function ledgerDirectory(unitDir) {
  return join(unitDir, '.dsh-cowork', 'gates')
}

function ledgerPaths(unitDir) {
  const directory = ledgerDirectory(unitDir)
  let names
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return []
  }
  return names.reverse().map((name) => join(directory, name))
}

function ledgerMode(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8')).mode
  } catch {
    return undefined
  }
}

function isUnitLedger(path) {
  return ledgerMode(path) === 'unit'
}

/** Find the unit-mode ledger the unit job published, or null when none exists. */
export function findUnitLedger(unitDir) {
  const found = ledgerPaths(unitDir).find(isUnitLedger)
  return found ?? null
}

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true })
  const content = readRegular(path, 64 * 1024 * 1024)
  return { path, stamp: [stat.dev, stat.ino, stat.size, stat.ctimeNs], digest: sha256(content), content }
}

function unitLedger(file) {
  const ledger = JSON.parse(file.content)
  if (basename(file.path) !== assertRunId(ledger.runId) + '.json') throw new Error('wrong CI unit ledger filename')
  return ledger.mode === 'unit'
}

function downloadSnapshot(unitDir, artifactPath) {
  const paths = ledgerPaths(unitDir)
  if (!paths.length) throw new Error('the unit job published no unit ledger')
  buildDirectory(unitDir, ['gates'])
  for (const directory of ['coverage', 'coverage/istanbul']) {
    if (!lstatSync(join(unitDir, directory)).isDirectory()) throw new Error('invalid CI coverage directory')
  }
  if (paths.length > 128) throw new Error('too many CI ledgers')
  const ledgers = paths.map(snapshot)
  const candidates = ledgers.filter(unitLedger)
  if (!candidates.length) throw new Error('the unit job published no unit ledger')
  if (candidates.length !== 1) throw new Error('ambiguous CI unit ledgers')
  const artifact = snapshot(artifactPath)
  const reports = COVERAGE_FILES.map(name => snapshot(join(unitDir, name)))
  return { paths, ledgers, selected: candidates[0], artifact, reports }
}

function confirmDownload(unitDir, download) {
  if (!isDeepStrictEqual(ledgerPaths(unitDir), download.paths)) throw new Error('CI ledger selection changed')
  for (const file of [...download.ledgers, download.artifact, ...download.reports]) {
    const current = snapshot(file.path)
    if (current.digest !== file.digest || !isDeepStrictEqual(current.stamp, file.stamp)) throw new Error('CI download changed')
  }
}

function reuseDecision(unitDir, artifactPath, githubRunId, workspace, handoff) {
  const download = downloadSnapshot(unitDir, artifactPath)
  const ledger = JSON.parse(download.selected.content)
  const artifact = JSON.parse(download.artifact.content)
  const problems = ciUnitIdentityProblems({ ledger, artifact, githubRunId })
  if (problems.length) throw new Error(problems[0])
  const files = Object.fromEntries(download.reports.map((file, index) => [COVERAGE_FILES[index].slice('coverage/'.length), file.content]))
  const exported = readUnitExport(unitDir, ledger, githubRunId, files)
  const ref = importUnit(workspace, exported)
  confirmDownload(unitDir, download)
  exportCoverage(workspace, readCoverage(workspace, ref))
  const proof = { ledger: download.selected.content, artifact: download.artifact.content }
  confirmDownload(unitDir, download)
  const digest = publishHandoff(workspace, handoff, githubRunId, ref, 'ci-run', proof)
  return { reuse: true, reason: 'CI unit coverage identity matches this merge commit', digest }
}

function normalizedReason(decision) {
  return decision.reason.replaceAll(/\s+/gu, ' ').trim()
}

function runIdOf(env, runId) {
  const value = runId ?? env.GITHUB_RUN_ID ?? ''
  if (!RUN_ID.test(value)) throw new Error('GITHUB_RUN_ID is not a run id')
  return value
}

function reuseEnvLines(reason, currentRunId) {
  return [
    'HEAVY_UNIT_COVERAGE_SOURCE=ci-run',
    `HEAVY_UNIT_COVERAGE_RUN_ID=${currentRunId}`,
    `HEAVY_UNIT_COVERAGE_REASON=${reason}`,
  ]
}

function localEnvLines(reason) {
  return [
    'HEAVY_UNIT_COVERAGE_SOURCE=local',
    `HEAVY_UNIT_COVERAGE_REASON=${reason}`,
  ]
}

function recordOutcome({ env, decision, reason, copied, runId }) {
  const githubEnv = requiredEnv(env, 'GITHUB_ENV')
  if (decision.reuse) {
    const currentRunId = runIdOf(env, runId)
    appendFileSync(githubEnv, `${reuseEnvLines(reason, currentRunId).join('\n')}\n`)
    process.stdout.write(`reused unit coverage from run ${currentRunId}: ${copied.join(', ')}\n`)
    return
  }
  appendFileSync(githubEnv, `${localEnvLines(reason).join('\n')}\n`)
  process.stdout.write(`::warning::unit coverage cannot be reused: ${reason}; running the unit lane locally\n`)
}

/**
 * Evaluate and apply the test-unit reuse decision.
 *
 * @param {{unitDir: string, artifactPath: string, workspace?: string,
 *   env?: Record<string, string | undefined>, runId?: string}} input Decision inputs.
 * @returns {{reuse: boolean, reason: string, copied: string[]}} Decision and copied files.
 */
export function reuseUnitCoverage({ unitDir, artifactPath, workspace = process.cwd(), env = process.env, runId }) {
  const githubRunId = runIdOf(env, runId)
  const handoff = randomUUID()
  let decision
  try {
    decision = reuseDecision(unitDir, artifactPath, githubRunId, workspace, handoff)
  } catch (error) {
    decision = { reuse: false, reason: error.message }
  }
  const reason = normalizedReason(decision)
  const copied = decision.reuse ? [...COVERAGE_FILES] : []
  appendFileSync(requiredEnv(env, 'GITHUB_ENV'), `DSH_COVERAGE_HANDOFF=${handoff}\n`)
  if (decision.reuse) appendFileSync(requiredEnv(env, 'GITHUB_ENV'), `DSH_COVERAGE_HANDOFF_SHA256=${decision.digest}\n`)
  recordOutcome({ env, decision, reason, copied, runId })
  return { reuse: decision.reuse, reason, copied }
}

function requiredOption(values, name, flag) {
  const value = values[name]
  if (value === undefined || value.trim() === '') throw new Error(`missing required ${flag}`)
  return value
}

function parseOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      'unit-dir': { type: 'string' },
      artifact: { type: 'string' },
      'github-output': { type: 'boolean', default: false },
    },
    strict: true,
  })
  return {
    unitDir: requiredOption(values, 'unit-dir', '--unit-dir <dir>'),
    artifactPath: requiredOption(values, 'artifact', '--artifact <json>'),
    githubOutput: values['github-output'],
  }
}

function main(argv, env = process.env) {
  const options = parseOptions(argv)
  const outcome = reuseUnitCoverage({ unitDir: options.unitDir, artifactPath: options.artifactPath, env })
  if (options.githubOutput) {
    const output = requiredEnv(env, 'GITHUB_OUTPUT')
    appendFileSync(output, `reuse=${String(outcome.reuse)}\nreason=${outcome.reason}\n`)
  }
  return outcome
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`heavy-unit-coverage: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
