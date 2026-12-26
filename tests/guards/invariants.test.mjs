import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { invariantCatalogProblems } from '../../tools/invariant-catalog.mjs'
import { registersTest } from '../../tools/invariant-rules.mjs'
import { scenarioCheckLedger } from '../../scripts/lib/checks.mjs'
import { scenarioCheckLedger as browserCheckLedger } from '../browser/support/checks.mjs'
import { FAULTS } from '../../scripts/lib/faults.mjs'
import { BROWSER_FAULTS } from '../browser/faults.mjs'
import { BUDGET_FAULTS } from '../../scripts/lanes/budget.mjs'
import { TRANSCRIPT_FAULTS } from '../acceptance/transcripts/faults.mjs'
import { transcriptClaimCounts, transcriptClaimRegistry } from '../acceptance/transcripts/suites.mjs'
import {
  invariantSelfTestCases,
  syntheticInvariantContract,
} from '../../tools/invariant-catalog-selftest.mjs'

/**
 * The executable verification contract.
 *
 * The rules live in `tools/invariant-catalog.mjs`; this file proves them on the
 * real repository and runs every synthetic counterexample the rules declare, so
 * `npm test` and `npm run check:rules-self-test` exercise the same single home. The
 * contract itself is `tests/acceptance/invariants.json` plus
 * `tests/acceptance/journeys.json`; why it exists is PLAN-V0.3 and
 * `.agents/notes/implemented/testing/2026-12-01-verification-contract.md`.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const fileExists = (rel) => {
  try {
    return statSync(resolve(root, rel)).isFile()
  } catch {
    return false
  }
}

/**
 * List regular files below a directory as repo-relative POSIX paths.
 *
 * @param {string} rel Directory relative to the repository root.
 * @returns {string[]} Sorted repo-relative paths.
 */
function walk(rel) {
  const listed = []
  for (const entry of readdirSync(resolve(root, rel), { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`
    if (entry.isDirectory()) listed.push(...walk(child))
    else if (entry.isFile()) listed.push(child.split(sep).join('/'))
  }
  return listed.sort()
}

/**
 * Decision records that may reference invariants; templates are checked
 * separately by the same rule set.
 *
 * @returns {Array<{ path: string, text: string }>} Records under `.agents/notes/`.
 */
function noteRecords() {
  return ['proposed', 'implemented', 'rejected'].flatMap((lifecycle) => walk(`.agents/notes/${lifecycle}`)
    .filter((path) => path.endsWith('.md') && !path.endsWith('/TEMPLATE.md') && !path.endsWith('/AGENTS.md'))
    .map((path) => ({ path, text: read(path) })))
}

/** The real repository contract, assembled the same way the CLI assembles it. */
function repositoryInput() {
  const manifest = JSON.parse(read('tests/e2e/manifest.json'))
  const browserManifest = JSON.parse(read('tests/browser/manifest.json'))
  const browser = browserCheckLedger({ scenarios: browserManifest.scenarios, readText: read })
  let evidence = null
  try {
    evidence = JSON.parse(read('tests/acceptance/evidence/release.json'))
  } catch {
    // The evidence contract reports the missing file; this test still proves
    // the rest of the catalog rules.
  }
  return {
    catalog: JSON.parse(read('tests/acceptance/invariants.json')),
    journeys: JSON.parse(read('tests/acceptance/journeys.json')),
    environments: JSON.parse(read('tests/acceptance/environments.json')),
    manifest,
    scenarioChecks: scenarioCheckLedger({ scenarioIds: manifest.scenarios.map((scenario) => scenario.id), readText: read }).ledger,
    faults: FAULTS,
    browserManifest,
    browserChecks: browser.ledger,
    browserLedgerProblems: browser.problems,
    browserFaults: BROWSER_FAULTS,
    budgetFaults: BUDGET_FAULTS,
    transcriptClaims: transcriptClaimCounts(),
    transcriptFaults: TRANSCRIPT_FAULTS,
    evidence,
    notes: noteRecords(),
    templates: ['.agents/notes/proposed/TEMPLATE.md', '.agents/notes/implemented/TEMPLATE.md']
      .map((path) => ({ path, text: read(path) })),
    sourceFiles: walk('src'),
    fileExists,
    readText: read,
    rawTexts: [read('tests/acceptance/invariants.json'), read('tests/acceptance/journeys.json')],
  }
}

test('the repository verification contract is green', () => {
  assert.deepEqual([...transcriptClaimRegistry().problems, ...invariantCatalogProblems(repositoryInput())], [])
})

test('the unmutated synthetic contract is green', () => {
  assert.deepEqual(invariantCatalogProblems(syntheticInvariantContract()), [])
})

test('every contract rule rejects its synthetic counterexample', () => {
  const cases = invariantSelfTestCases()
  assert.ok(cases.length >= 60, `expected a negative control per rule, found ${cases.length}`)
  for (const testCase of cases) {
    const problems = invariantCatalogProblems(syntheticInvariantContract(testCase.mutate))
    if (testCase.accept === true) {
      assert.deepEqual(problems, [], `${testCase.name} was not accepted: ${JSON.stringify(problems)}`)
      continue
    }
    assert.ok(
      problems.some((problem) => testCase.pattern.test(problem)),
      `${testCase.name} did not go red: ${JSON.stringify(problems)}`,
    )
  }
})

test('an evidence reference must name a literal test registration', () => {
  assert.equal(registersTest("test('a works', () => {})\n", 'a works'), true)
  assert.equal(registersTest('test("a works", () => {})\n', 'a works'), true)
  assert.equal(registersTest("t.test('a works', () => {})\n", 'a works'), true)
  assert.equal(registersTest("test('a works twice', () => {})\n", 'a works'), false)
})
