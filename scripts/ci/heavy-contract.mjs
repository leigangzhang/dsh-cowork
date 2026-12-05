/**
 * Shared identity between the heavy publisher and the derived gate.
 *
 * Keep the context names here: the publisher writes them and the gate reads
 * them, so a rename must update both sides in the same change. The command table
 * is derived from `tools/gates/graph.mjs` instead of copied: `MODES.heavy` owns
 * which gates the aggregate runs, `GATES` owns each gate's command, and the
 * runner writes the same gate ids into the heavy `{name, exitCode}` JSONL.
 *
 * `node scripts/ci/heavy-contract.mjs check-unit --ledger <path> --artifact
 * <path> [--unit-dir <dir>] [--github-output]` decides whether the heavy job may
 * reuse the CI unit lane: every ledger identity field must equal this job's
 * pre-run artifact identity, the worktree must be clean, and the coverage files
 * must exist. A mismatch prints `reuse=false` plus a reason the workflow records
 * before falling back to a local `unit-coverage` run.
 */

import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { GATES, MODES } from '../../tools/gates/graph.mjs'

/** Commit-status context the derived gate reads. Never add it to a ruleset. */
export const HEAVY_GATE_CONTEXT = 'heavy-gate'

/** Non-required display check carrying the structured heavy result summary. */
export const HEAVY_DISPLAY_CHECK = 'heavy-gate-result'

/** Gate ids the heavy aggregate runs, in aggregate order. */
export const HEAVY_GATE_IDS = Object.freeze([...MODES.heavy])

/**
 * Render one gate's command the way the ledger records it, with `{base}` and
 * `{runId}` left as placeholders for a human-readable contract row.
 *
 * @param {object} gate Gate declaration.
 * @returns {string} Command line.
 */
function commandOf(gate) {
  const args = gate.args.map((arg) => arg.replaceAll('{base}', '<base>').replaceAll('{runId}', '<runId>'))
  return [...Object.entries(gate.env).map(([name, value]) => `${name}=${value}`), gate.command, ...args].join(' ')
}

const GATES_BY_ID = new Map(GATES.map((gate) => [gate.id, gate]))

/** One row per command the heavy workflow must record. */
export const HEAVY_COMMANDS = Object.freeze(HEAVY_GATE_IDS.map((id) => {
  const gate = GATES_BY_ID.get(id)
  if (gate === undefined) throw new Error(`heavy contract: aggregate heavy names unknown gate "${id}"`)
  return Object.freeze({ name: id, command: commandOf(gate), blocking: gate.allowFailure !== true })
}))

const COMMIT_SHA = /^[0-9a-f]{40}$/u
const SHA256 = /^[0-9a-f]{64}$/u
const UNIT_GATE = 'unit-coverage'

/** Read one JSON file, returning a failure reason instead of throwing. */
function readJson(path) {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { error: `${path} is not readable JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function isNonEmptyFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile() && statSync(path).size > 0
  } catch {
    return false
  }
}

/** Whether a parsed value is a plain JSON object. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The head-SHA identity problem, or null when it matches. */
function headProblem(identity, expected) {
  if (!COMMIT_SHA.test(String(identity.headSha ?? ''))) return 'CI unit ledger headSha is not a full commit SHA'
  return identity.headSha === expected ? null : `CI unit head ${identity.headSha} does not match this job's head ${String(expected)}`
}

/** The base-SHA identity problem, or null when it matches. */
function baseProblem(identity, expected) {
  if (!COMMIT_SHA.test(String(identity.baseSha ?? ''))) return 'CI unit ledger baseSha is not a full commit SHA'
  return identity.baseSha === expected ? null : `CI unit base ${identity.baseSha} does not match this job's base ${String(expected)}`
}

/** The diff-SHA identity problem, or null when it matches. */
function diffProblem(identity, expected) {
  if (!SHA256.test(String(identity.diffSha256 ?? ''))) return 'CI unit ledger diffSha256 is not a SHA-256'
  return identity.diffSha256 === expected ? null : 'CI unit diff SHA-256 does not match this job\'s diff'
}

/** The recorded-worktree problem, or null when the ledger recorded a clean tree. */
function worktreeProblem(identity) {
  return Array.isArray(identity.porcelain) && identity.porcelain.length === 0
    ? null
    : 'CI unit ledger recorded a dirty worktree'
}

/**
 * The identity problems between a CI unit ledger and this job's artifact.
 *
 * @param {any} identity Ledger identity.
 * @param {any} artifact This job's pre-run gate artifact.
 * @returns {string[]} Blocking identity problems.
 */
function identityProblems(identity, artifact) {
  const problems = [
    headProblem(identity, artifact.resolved?.headSha),
    baseProblem(identity, artifact.resolved?.baseSha),
    diffProblem(identity, artifact.diff?.sha256),
    worktreeProblem(identity),
  ]
  return problems.filter((problem) => problem !== null)
}

/**
 * The `unit-coverage` gate problem, or null when the ledger recorded it passed.
 *
 * @param {any} ledger CI unit ledger.
 * @returns {string|null} Blocking gate problem.
 */
function unitGateProblem(ledger) {
  const unit = Array.isArray(ledger.gates) ? ledger.gates.find((gate) => gate?.id === UNIT_GATE) : undefined
  return unit?.state === 'passed' ? null : `CI unit ledger records ${UNIT_GATE} as ${String(unit?.state)}`
}

/**
 * Problems with the downloaded coverage files.
 *
 * @param {string} unitDir Directory holding `coverage/unit.*`.
 * @returns {string[]} Blocking file problems.
 */
function unitCoverageProblems(unitDir) {
  const problems = []
  for (const rel of ['coverage/unit.lcov', 'coverage/unit.json']) {
    if (!isNonEmptyFile(resolve(unitDir, rel))) problems.push(`downloaded ${rel} is missing or empty`)
  }
  return problems
}

/**
 * Why the CI unit coverage artifact cannot be reused by this heavy job.
 *
 * The ledger was written by the `ci-unit` aggregate in the CI run that triggered
 * this heavy run; the pre-run artifact is the identity captured on this job's
 * checkout. Equal head/base/diff plus a clean recorded worktree proves the unit
 * lane measured the tree this job is about to gate.
 *
 * @param {{ledger: object, artifact: object, unitDir?: string}} input Downloaded ledger,
 *   this job's pre-run gate artifact, and the directory holding `coverage/unit.*`.
 * @returns {string[]} Blocking reasons; an empty list allows reuse.
 */
export function ciUnitIdentityProblems({ ledger, artifact, unitDir }) {
  if (!isRecord(ledger)) return ['CI unit ledger is not a JSON object']
  if (!isRecord(artifact)) return ['this job has no pre-run gate artifact to compare against']
  const problems = []
  if (ledger.mode !== 'ci-unit') problems.push(`CI unit ledger mode is ${String(ledger.mode)}, not ci-unit`)
  if (!isRecord(ledger.identity)) return [...problems, 'CI unit ledger carries no identity']
  problems.push(...identityProblems(ledger.identity, artifact))
  const gateProblem = unitGateProblem(ledger)
  if (gateProblem !== null) problems.push(gateProblem)
  if (unitDir !== undefined) problems.push(...unitCoverageProblems(unitDir))
  return problems
}

/**
 * Build the reusable-unit decision for the heavy workflow.
 *
 * @param {{ledgerPath: string, artifactPath: string, unitDir?: string}} input Input paths.
 * @returns {{reuse: boolean, reason: string}} Decision and a single-line reason.
 */
export function checkCiUnitArtifact({ ledgerPath, artifactPath, unitDir }) {
  const ledger = readJson(ledgerPath)
  if (ledger.error !== undefined) return { reuse: false, reason: ledger.error }
  const artifact = readJson(artifactPath)
  if (artifact.error !== undefined) return { reuse: false, reason: artifact.error }
  const problems = ciUnitIdentityProblems({ ledger: ledger.value, artifact: artifact.value, unitDir })
  if (problems.length > 0) return { reuse: false, reason: problems[0] }
  return { reuse: true, reason: 'CI unit coverage identity matches this heavy job' }
}

/**
 * The heavy reuse CLI. It always exits zero for a rejected artifact: the caller's
 * fallback is a local unit run, not a failed workflow step.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {number} Exit code.
 */
function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ledger: { type: 'string' },
      artifact: { type: 'string' },
      'unit-dir': { type: 'string' },
      'github-output': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: node scripts/ci/heavy-contract.mjs check-unit --ledger <json> --artifact <json> [--unit-dir <dir>] [--github-output]')
    return 0
  }
  if (positionals.length !== 1 || positionals[0] !== 'check-unit') {
    console.error(`heavy contract: unknown command ${JSON.stringify(positionals.join(' '))}; expected check-unit`)
    return 2
  }
  if (values.ledger === undefined || values.artifact === undefined) {
    console.error('heavy contract: check-unit needs --ledger and --artifact')
    return 2
  }
  const decision = checkCiUnitArtifact({
    ledgerPath: values.ledger,
    artifactPath: values.artifact,
    unitDir: values['unit-dir'],
  })
  const reason = decision.reason.replaceAll(/\s+/gu, ' ').trim()
  console.log(`reuse=${String(decision.reuse)}`)
  console.log(`reason=${reason}`)
  if (values['github-output']) {
    const output = process.env.GITHUB_OUTPUT
    if (output === undefined || output === '') {
      console.error('heavy contract: --github-output needs GITHUB_OUTPUT')
      return 2
    }
    appendFileSync(output, `reuse=${String(decision.reuse)}\nreason=${reason}\n`)
  }
  return 0
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
