#!/usr/bin/env node
/**
 * Executable verification-contract check.
 *
 * Reads the invariant catalog, the user-journey catalog, the environment
 * registry, the E2E manifest, decision records, and the product source tree,
 * then runs every rule in tools/invariant-catalog.mjs. `npm run check:repo-rules` runs this
 * after the document conventions; `npm run check:rules-self-test` runs `--self-test`,
 * which proves each rule rejects a synthetic counterexample.
 *
 * Usage:
 *   node tools/verify-invariants.mjs              check the repository contract
 *   node tools/verify-invariants.mjs --self-test  prove every contract rule can fail
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { invariantCatalogProblems } from './invariant-catalog.mjs'
import { BUDGET_FAULTS } from '../scripts/lanes/budget.mjs'
import { invariantSelfTestCases, invariantSelfTestFailures } from './invariant-catalog-selftest.mjs'
import { reconDispositionProblems, reconSelfTestCases, reconSelfTestFailures } from './recon-guard.mjs'
import {
  graphSelfTestCases,
  graphSelfTestFailures,
  mutationSwitchSelfTestCases,
  mutationSwitchSelfTestFailures,
} from './gates/self-test.mjs'
import { releaseGateSelfTestCases, releaseGateSelfTestFailures } from './release-gate.mjs'
import { scenarioCheckLedger } from '../scripts/lib/checks.mjs'
import { browserManifestProblems, scenarioCheckLedger as browserCheckLedger } from '../tests/browser/support/checks.mjs'
import { FAULTS } from '../scripts/lib/faults.mjs'
import { BROWSER_FAULTS } from '../tests/browser/faults.mjs'
import { TRANSCRIPT_FAULTS } from '../tests/acceptance/transcripts/faults.mjs'
import { transcriptClaimCounts, transcriptClaimRegistry } from '../tests/acceptance/transcripts/suites.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CATALOG = 'tests/acceptance/invariants.json'
const JOURNEYS = 'tests/acceptance/journeys.json'
const ENVIRONMENTS = 'tests/acceptance/environments.json'
const MANIFEST = 'tests/e2e/manifest.json'
const BROWSER_MANIFEST = 'tests/browser/manifest.json'
const EVIDENCE = 'tests/acceptance/evidence/release.json'
const DISPOSITIONS = 'tests/acceptance/dispositions.json'
const KNOWN_ISSUES = 'docs/KNOWN_ISSUES.md'
const NOTE_TEMPLATES = ['.agents/notes/proposed/TEMPLATE.md', '.agents/notes/implemented/TEMPLATE.md']

/** Read and parse one JSON file, throwing a path-bearing error. */
function readJson(rel) {
  return JSON.parse(readFileSync(resolve(root, rel), 'utf8'))
}

/** Read and parse one JSON file, returning null when it is absent. */
function readJsonOrNull(rel) {
  try {
    return readJson(rel)
  } catch {
    return null
  }
}

/** Read one text file relative to the repository root. */
function read(rel) {
  return readFileSync(resolve(root, rel), 'utf8')
}

/** Whether a repo-relative path is an existing regular file. */
function fileExists(rel) {
  try {
    return statSync(resolve(root, rel)).isFile()
  } catch {
    return false
  }
}

/**
 * Every decision record under `.agents/notes/`, excluding templates.
 *
 * @returns {Array<{ path: string, text: string }>} Records that may reference invariants.
 */
function noteRecords() {
  return ['proposed', 'implemented', 'rejected'].flatMap((lifecycle) => noteRecordsOf(lifecycle))
}

/**
 * Records inside one lifecycle directory, excluding its template.
 *
 * @param {string} lifecycle `proposed`, `implemented`, or `rejected`.
 * @returns {Array<{ path: string, text: string }>} Records that may reference invariants.
 */
function noteRecordsOf(lifecycle) {
  return walk(join(root, '.agents/notes', lifecycle))
    .filter((rel) => rel.endsWith('.md') && !rel.endsWith('/TEMPLATE.md') && !rel.endsWith('/AGENTS.md'))
    .map((rel) => ({ path: rel, text: read(rel) }))
}

/**
 * Recursively list regular files under `directory` as repo-relative POSIX paths.
 *
 * @param {string} directory Absolute directory.
 * @returns {string[]} Repo-relative paths, sorted.
 */
function walk(directory) {
  const listed = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) listed.push(...walk(absolute))
    else if (entry.isFile()) listed.push(absolute.slice(root.length + 1).split(sep).join('/'))
  }
  return listed.sort()
}

/**
 * Product source files: every regular file below `src/`.
 *
 * @returns {string[]} Repo-relative source paths.
 */
function productSourceFiles() {
  return walk(join(root, 'src'))
}

/**
 * The static check ledger of every manifest scenario.
 *
 * A scenario module is `tests/e2e/scenarios/<id>.mjs`; a dynamic check name is
 * a problem, not a silently missing entry.
 *
 * @param {object} manifest Parsed `tests/e2e/manifest.json`.
 * @returns {Map<string, { names: Map<string, number>, problems: string[] }>} Ledger by scenario id.
 */
function scenarioLedger(manifest) {
  const scenarioIds = (manifest.scenarios ?? []).map((scenario) => scenario.id)
  return scenarioCheckLedger({ scenarioIds, readText: read })
}

/**
 * The static check ledger of every browser manifest scenario.
 *
 * A browser scenario module path lives in the manifest; a dynamic check name is
 * a problem, not a silently missing entry.
 *
 * @param {object} manifest Parsed `tests/browser/manifest.json`.
 * @returns {{ ledger: Map<string, { names: Map<string, number>, problems: string[] }>, problems: string[] }} Ledger by scenario id.
 */
function browserLedger(manifest) {
  return browserCheckLedger({ scenarios: manifest.scenarios ?? [], readText: read })
}

/** The recorded release evidence, or null when the file is absent. */
function readEvidence() {
  try {
    return readJson(EVIDENCE)
  } catch {
    return null
  }
}

/** Run the repository contract check and return its problems. */
function contractProblems() {
  const manifest = readJson(MANIFEST)
  const ledger = scenarioLedger(manifest)
  const browserManifest = readJson(BROWSER_MANIFEST)
  const browser = browserLedger(browserManifest)
  const input = {
    catalog: readJson(CATALOG),
    journeys: readJson(JOURNEYS),
    environments: readJson(ENVIRONMENTS),
    manifest,
    notes: noteRecords(),
    templates: NOTE_TEMPLATES.map((path) => ({ path, text: read(path) })),
    sourceFiles: productSourceFiles(),
    fileExists,
    readText: read,
    scenarioChecks: ledger.ledger,
    scenarioLedgerProblems: ledger.problems,
    faults: FAULTS,
    browserManifest,
    browserChecks: browser.ledger,
    browserLedgerProblems: [...browser.problems, ...browserManifestProblems(browserManifest, browser.ledger)],
    browserFaults: BROWSER_FAULTS,
    budgetFaults: BUDGET_FAULTS,
    transcriptClaims: transcriptClaimCounts(),
    transcriptFaults: TRANSCRIPT_FAULTS,
    evidence: readEvidence(),
    rawTexts: [read(CATALOG), read(JOURNEYS)],
  }
  return [...transcriptClaimRegistry().problems, ...invariantCatalogProblems(input), ...reconProblems(input.catalog)]
}

/** Run the recon-finding disposition contract against the real corpus. */
function reconProblems(catalog) {
  const reconDocs = walk(join(root, 'docs/plan'))
    .filter((rel) => rel.includes('/handoff/') && rel.endsWith('_RECON.md'))
    .map((rel) => ({ path: rel, text: read(rel) }))
  return reconDispositionProblems({
    reconDocs,
    knownIssuesText: read(KNOWN_ISSUES),
    dispositions: readJsonOrNull(DISPOSITIONS),
    catalog,
  })
}

/** The self-test suites and their negative-control outcomes. */
function selfTestSuites() {
  const graphCases = graphSelfTestCases()
  const mutationSwitchCases = mutationSwitchSelfTestCases()
  const invariantCases = invariantSelfTestCases()
  const namedInvariantCases = invariantCases.filter((testCase) => testCase.named === true).map((testCase) => testCase.name)
  return [
    { label: 'invariant-rules', cases: invariantCases, failures: invariantSelfTestFailures(), detail: namedInvariantCases },
    { label: 'recon-dispositions', cases: reconSelfTestCases(), failures: reconSelfTestFailures() },
    { label: 'release-gate-rules', cases: releaseGateSelfTestCases(), failures: releaseGateSelfTestFailures() },
    { label: 'gate-graph', cases: graphCases, failures: graphSelfTestFailures(), detail: graphCases.map((testCase) => testCase.name) },
    { label: 'mutation-switch', cases: mutationSwitchCases, failures: mutationSwitchSelfTestFailures(), detail: mutationSwitchCases.map((testCase) => testCase.name) },
  ]
}

/** Print the failed negative controls of every suite that did not go red. */
function reportSelfTestFailures(suites) {
  for (const suite of suites.filter((entry) => entry.failures.length > 0)) {
    console.error(`FAIL ${suite.label}`)
    for (const name of suite.failures) console.error(`  negative control did not go red: ${name}`)
  }
}

/** Print the pass line of every suite that went red on its counterexamples. */
function reportSelfTestPasses(suites) {
  for (const suite of suites) {
    const detail = suite.detail === undefined ? '' : ` (${suite.detail.join('; ')})`
    console.log(`PASS ${suite.label}: ${String(suite.cases.length + 1)} synthetic counterexamples${detail}`)
  }
}

/** Prove every contract rule rejects its synthetic counterexample. */
function selfTestMode() {
  const suites = selfTestSuites()
  if (suites.every((suite) => suite.failures.length === 0)) {
    reportSelfTestPasses(suites)
    return
  }
  reportSelfTestFailures(suites)
  process.exit(1)
}

/** Check the repository contract. */
function contractMode() {
  const problems = contractProblems()
  if (problems.length === 0) {
    console.log('PASS invariant-catalog')
    console.log('verify-invariants: ok')
    return
  }
  console.log('FAIL invariant-catalog')
  for (const problem of problems) console.log(`  ${problem}`)
  console.error(`verify-invariants: ${problems.length} violation(s)`)
  process.exit(1)
}

/** Dispatch the CLI mode. */
function main() {
  const args = process.argv.slice(2)
  if (args.length > 0 && args[0] !== '--self-test') {
    console.error(`verify-invariants: unknown argument ${args[0]}`)
    console.error('usage: node tools/verify-invariants.mjs [--self-test]')
    process.exit(2)
  }
  if (args[0] === '--self-test') selfTestMode()
  else contractMode()
}

main()
