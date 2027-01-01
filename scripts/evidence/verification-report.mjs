#!/usr/bin/env node
/** Verify the committed evidence against the current release build and Git history. */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { GRAPH } from '../../tools/gates/modes.mjs'
import { releaseEvidenceProblems, reuseFreshnessProblems } from '../../tools/invariant-evidence.mjs'
import { artifactIdentity, verifyBuildRecord } from '../lib/build-record.mjs'
import { catalogSha256 } from '../lib/catalog.mjs'
import { EVIDENCE_PATH, packArtifact } from './evidence-compose.mjs'
import { gitDiffSha256, gitHeadSha } from '../lib/identity.mjs'
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const REPORT_COMMAND = 'npm run evidence:record'

/**
 * Read one repository JSON file.
 *
 * @param {string} rel Repo-relative path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

/**
 * Git facts for the freshness check.
 *
 * @param {string} recordedHead The report's headSha.
 * @returns {{ headSha: string, headAncestor: boolean, changedPathsSinceHead: string[] }} HEAD facts.
 */
function headFacts(recordedHead) {
  const head = gitHeadSha(root)
  if (recordedHead === head) return { headSha: head, headAncestor: true, changedPathsSinceHead: [] }
  const ancestor = spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', recordedHead, head])
  const changed = spawnSync('git', ['-C', root, 'diff', '--name-only', `${recordedHead}..${head}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return {
    headSha: head,
    headAncestor: ancestor.status === 0,
    changedPathsSinceHead: changed.status === 0 ? changed.stdout.split('\n').filter(Boolean) : [],
  }
}

/** Upper bound for one git read while checking reuse freshness. */
const MAX_GIT_BUFFER = 64 * 1024 * 1024

/**
 * Whether a reused HEAD is the current HEAD or one of its ancestors.
 *
 * @param {string} priorHead Reused HEAD.
 * @param {string} head Current HEAD.
 * @returns {boolean} True when the reused result is from this history.
 */
function headIsAncestor(priorHead, head) {
  if (priorHead === head) return true
  return spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', priorHead, head]).status === 0
}

/**
 * The paths changed between a reused HEAD and the current HEAD, or null when
 * git cannot answer.
 *
 * @param {string} priorHead Reused HEAD.
 * @param {string} head Current HEAD.
 * @returns {string[]|null} Paths, or null.
 */
function changedPathsSince(priorHead, head) {
  if (priorHead === head) return []
  const changed = spawnSync('git', ['-C', root, 'diff', '--name-only', '--no-renames', `${priorHead}..${head}`], {
    encoding: 'utf8',
    maxBuffer: MAX_GIT_BUFFER,
  })
  return changed.status === 0 ? changed.stdout.split('\n').filter(Boolean) : null
}

/**
 * The reuse-freshness violations of a report against the live history.
 *
 * @param {object} report Parsed release evidence.
 * @param {string} head Current HEAD.
 * @returns {string[]} Violations.
 */
function reuseProblems(report, head) {
  return reuseFreshnessProblems({
    report,
    gateInputs: new Map(GRAPH.gates.map((gate) => [gate.id, gate.inputs])),
    headSha: head,
    isAncestor: (priorHead) => headIsAncestor(priorHead, head),
    changedPathsBetween: (priorHead) => changedPathsSince(priorHead, head),
  })
}

/**
 * Read the committed report, or null when it is absent or unreadable.
 *
 * @returns {any} Parsed report, or null.
 */
function readCommittedReport() {
  try {
    return readJson(EVIDENCE_PATH)
  } catch {
    return null
  }
}

/**
 * The structure and freshness violations of the committed report.
 *
 * @param {any} report Parsed release evidence.
 * @param {any} catalog Invariant catalog.
 * @param {string} packageVersion Current package version.
 * @param {{ headSha: string, headAncestor: boolean, changedPathsSinceHead: string[] }} facts HEAD facts.
 * @returns {Promise<string[]>} Violations.
 */
async function committedReportProblems(report, catalog, packageVersion, facts) {
  if (report.formatVersion !== 2) return ['release.json: full verification requires formatVersion 2']
  const build = verifyBuildRecord(root, 'release')
  const packed = packArtifact(root, { packageRoot: build.packageRoot })
  if (packed.artifactSha256 !== build.record.tarballSha256) throw new Error('release tarball mismatch')
  const problems = releaseEvidenceProblems({
    report,
    catalog,
    packageVersion,
    mode: 'full',
    ...facts,
    catalogSha256: await catalogSha256(join(root, 'tests/e2e')),
    currentDiffSha256: gitDiffSha256(root),
    currentArtifactSha256: packed.artifactSha256,
    currentBuildArtifact: artifactIdentity(build.record),
  })
  // The reuse check is an increment on the V0.3 contract: it only adds
  // findings, and only once the report itself is structurally sound.
  if (problems.length === 0) problems.push(...reuseProblems(report, facts.headSha))
  return problems
}

/** Verify mode: apply the structure and freshness contract to the committed report. */
async function verify() {
  const catalog = readJson('tests/acceptance/invariants.json')
  const packageVersion = readJson('package.json').version
  const report = readCommittedReport()
  if (report === null) throw new Error(`${EVIDENCE_PATH} is missing; run \`${REPORT_COMMAND}\` from a clean tested worktree`)
  const facts = headFacts(String(report.headSha))
  const problems = await committedReportProblems(report, catalog, packageVersion, facts)
  if (problems.length > 0) throw new Error(`${String(problems.length)} release evidence violation(s):\n${problems.join('\n')}`)
  console.log(`PASS verify:evidence: ${EVIDENCE_PATH} is current at ${facts.headSha}`)
  console.log(`  ${String(report.checks.length)} passing checks, ${String(report.reproductions.length)} reproductions, summary ${JSON.stringify(report.summary.invariants)}`)
}

async function main() {
  const { values } = parseArgs({
    options: {
      record: { type: 'boolean', default: false },
      verify: { type: 'boolean', default: false },
      out: { type: 'string', default: EVIDENCE_PATH },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  await dispatch(values)
}

/**
 * Dispatch the record and verify modes.
 *
 * @param {{ help: boolean, record: boolean, verify: boolean, out: string }} values Parsed CLI values.
 * @returns {Promise<void>}
 */
async function dispatch(values) {
  if (usageRequested(values)) {
    console.log('usage: node scripts/evidence/verification-report.mjs --verify')
    return
  }
  assertModeCombination(values)
  if (values.verify) await verify()
  else throw new Error('run npm run evidence:record to capture evidence')
}

/**
 * Whether the invocation asked for usage rather than a mode.
 *
 * @param {{ help: boolean, record: boolean, verify: boolean }} values Parsed CLI values.
 * @returns {boolean} True when no mode was selected.
 */
function usageRequested(values) {
  return values.help || (!values.record && !values.verify)
}

/**
 * Reject mutually exclusive modes before any work runs.
 *
 * @param {{ record: boolean, verify: boolean, out: string }} values Parsed CLI values.
 * @returns {void}
 */
function assertModeCombination(values) {
  assertExclusiveModes(values)
  assertVerifyDestination(values)
}

/**
 * Reject `--record` together with `--verify`.
 *
 * @param {{ record: boolean, verify: boolean }} values Parsed CLI values.
 * @returns {void}
 */
function assertExclusiveModes(values) {
  if (values.record && values.verify) throw new Error('--record and --verify are separate modes')
}

/**
 * Reject `--out` together with `--verify`.
 *
 * @param {{ verify: boolean, out: string }} values Parsed CLI values.
 * @returns {void}
 */
function assertVerifyDestination(values) {
  if (values.verify && values.out !== EVIDENCE_PATH) throw new Error('--verify reads the committed release evidence; --out is record-only')
}

try {
  await main()
} catch (error) {
  console.error(`FAIL ${process.argv.includes('--verify') ? 'evidence:verify' : 'evidence:record'}: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
