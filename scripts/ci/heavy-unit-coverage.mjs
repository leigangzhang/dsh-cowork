#!/usr/bin/env node
/**
 * Decide whether the heavy job may reuse the same run's unit coverage artifact.
 *
 * Both jobs test the same merge commit. `heavy-contract.mjs check-unit` proves
 * that the downloaded unit ledger records the same head, base, diff, clean
 * worktree, and a passing `unit-coverage` gate as this job's pre-run artifact.
 * When it does, the coverage files are copied into the workspace and the
 * publisher records the CI source; otherwise the workflow runs the unit lane
 * locally and the publisher records that fallback reason.
 *
 * Usage: node scripts/ci/heavy-unit-coverage.mjs --unit-dir <dir> --artifact <json>
 *   [--github-output]
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkCiUnitArtifact } from './heavy-contract.mjs'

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

/** Find the unit-mode ledger the unit job published, or null when none exists. */
export function findUnitLedger(unitDir) {
  const directory = join(unitDir, '.dsh-cowork', 'gates')
  let names
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return null
  }
  if (names.length === 0) return null
  for (let index = names.length - 1; index >= 0; index -= 1) {
    const path = join(directory, names[index])
    try {
      if (JSON.parse(readFileSync(path, 'utf8')).mode === 'unit') return path
    } catch {
      // A half-written ledger is not reusable; keep looking at older files.
    }
  }
  return null
}

function copyCoverage(unitDir, workspace) {
  const copied = []
  for (const rel of COVERAGE_FILES) {
    const source = join(unitDir, rel)
    if (!existsSync(source)) continue
    const destination = join(workspace, rel)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(source, destination)
    copied.push(rel)
  }
  return copied
}

/**
 * Evaluate and apply the unit-coverage reuse decision.
 *
 * @param {{unitDir: string, artifactPath: string, workspace?: string,
 *   env?: Record<string, string | undefined>, runId?: string}} input Decision inputs.
 * @returns {{reuse: boolean, reason: string, copied: string[]}} Decision and copied files.
 */
export function reuseUnitCoverage({ unitDir, artifactPath, workspace = process.cwd(), env = process.env, runId }) {
  const ledgerPath = findUnitLedger(unitDir)
  const decision = ledgerPath === null
    ? { reuse: false, reason: 'the unit job published no unit ledger' }
    : checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir })
  const reason = decision.reason.replaceAll(/\s+/gu, ' ').trim()
  const copied = decision.reuse ? copyCoverage(unitDir, workspace) : []
  const githubEnv = requiredEnv(env, 'GITHUB_ENV')
  let lines
  let currentRunId = null
  if (decision.reuse) {
    currentRunId = runId ?? env.GITHUB_RUN_ID ?? ''
    if (!RUN_ID.test(currentRunId)) throw new Error('GITHUB_RUN_ID is not a run id')
    lines = [
      'HEAVY_UNIT_COVERAGE_SOURCE=ci-run',
      `HEAVY_UNIT_COVERAGE_RUN_ID=${currentRunId}`,
      `HEAVY_UNIT_COVERAGE_REASON=${reason}`,
    ]
  } else {
    lines = [
      'HEAVY_UNIT_COVERAGE_SOURCE=local',
      `HEAVY_UNIT_COVERAGE_REASON=${reason}`,
    ]
  }
  appendFileSync(githubEnv, `${lines.join('\n')}\n`)
  if (!decision.reuse) {
    process.stdout.write(`::warning::unit coverage cannot be reused: ${reason}; running the unit lane locally\n`)
  } else {
    process.stdout.write(`reused unit coverage from run ${currentRunId}: ${copied.join(', ')}\n`)
  }
  return { reuse: decision.reuse, reason, copied }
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
  if (values['unit-dir'] === undefined || values['unit-dir'].trim() === '') {
    throw new Error('missing required --unit-dir <dir>')
  }
  if (values.artifact === undefined || values.artifact.trim() === '') {
    throw new Error('missing required --artifact <json>')
  }
  return { unitDir: values['unit-dir'], artifactPath: values.artifact, githubOutput: values['github-output'] }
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
