import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Reconnaissance findings must flow back into a maintainable home.
 *
 * Every findings-table row (`| H1 | … |`, `| L12 | … |`) in
 * `docs/handoff/*_RECON.md` must be named either by an invariant's `sources`
 * in `tests/acceptance/invariants.json` or by a line in
 * `docs/KNOWN_ISSUES.md`. The guard reads the findings off each record's table,
 * resolves both homes, and proves each half of the rule with a synthetic
 * counterexample. The rule is the fifth delivery stage of the framework
 * proposal
 * (`.agents/notes/proposed/testing/2026-11-30-invariant-first-verification.md`,
 * acceptance A4).
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

const HANDOFF_DIR = 'docs/handoff'
const CATALOG_PATH = 'tests/acceptance/invariants.json'
const KNOWN_ISSUES_PATH = 'docs/KNOWN_ISSUES.md'

/** A finding id the catalog's `sources` already use, e.g. `H1` or `L12`. */
const FINDING_ID = /^[A-Z]\d+$/
/** The first cell of a findings-table row, e.g. `| H10 | 边界 | …`. */
const FINDING_ROW = /^\|\s*([A-Z]\d+)\s*\|/

/** Repo-relative paths of the reconnaissance records, in a stable order. */
function reconRecords() {
  return readdirSync(resolve(root, HANDOFF_DIR))
    .filter((name) => name.endsWith('_RECON.md'))
    .sort()
    .map((name) => `${HANDOFF_DIR}/${name}`)
}

/**
 * Finding ids declared by one reconnaissance record.
 *
 * Only table rows whose first cell is an id count; the same id mentioned in
 * prose or in another table is a reference, not a declaration.
 *
 * @param {string} text Record source.
 * @returns {string[]} Declared finding ids.
 */
function findingIdsIn(text) {
  const ids = []
  for (const line of text.split('\n')) {
    const match = FINDING_ROW.exec(line)
    if (match) ids.push(match[1])
  }
  return ids
}

/**
 * Finding ids named by invariant `sources` across the catalog.
 *
 * @param {object} catalog Parsed `tests/acceptance/invariants.json`.
 * @returns {Set<string>} Registered finding ids.
 */
function catalogFindings(catalog) {
  const ids = new Set()
  for (const invariant of catalog.invariants ?? []) {
    for (const source of invariant.sources ?? []) {
      if (typeof source === 'string' && FINDING_ID.test(source)) ids.add(source)
    }
  }
  return ids
}

/**
 * Whether the known-issues list names `id` as a standalone finding.
 *
 * A range such as `L0–L2` names its endpoints as a span, not each finding, and
 * must not register `L2`; the lookbehind rejects a preceding word character or
 * range dash, and the lookahead rejects a longer id such as `L1` in `L12`.
 *
 * @param {string} text Known-issues source.
 * @param {string} id Finding id.
 * @returns {boolean} True when the list names that finding.
 */
function knownIssuesNames(text, id) {
  return new RegExp(`(?<![A-Za-z0-9–-])${id}(?![0-9])`).test(text)
}

/**
 * Findings that neither home registers.
 *
 * @param {Record<string, string>} recon Repo-relative record path to source.
 * @param {object} catalog Parsed `tests/acceptance/invariants.json`.
 * @param {string} knownIssues `docs/KNOWN_ISSUES.md` source.
 * @returns {string[]} One message per unregistered finding; empty when green.
 */
function feedbackProblems(recon, catalog, knownIssues) {
  const sources = catalogFindings(catalog)
  const problems = []
  for (const [path, text] of Object.entries(recon)) {
    for (const id of findingIdsIn(text)) {
      if (!sources.has(id) && !knownIssuesNames(knownIssues, id)) {
        problems.push(`${path}: finding ${id} is not in ${CATALOG_PATH} sources or ${KNOWN_ISSUES_PATH}`)
      }
    }
  }
  return problems
}

/** The live repository inputs the guard protects. */
function liveInputs() {
  const recon = Object.fromEntries(reconRecords().map((path) => [path, readFileSync(resolve(root, path), 'utf8')]))
  return {
    recon,
    catalog: JSON.parse(readFileSync(resolve(root, CATALOG_PATH), 'utf8')),
    knownIssues: readFileSync(resolve(root, KNOWN_ISSUES_PATH), 'utf8'),
  }
}

test('every reconnaissance finding is registered in the invariant catalog or the known-issues list', () => {
  const { recon, catalog, knownIssues } = liveInputs()
  assert.deepEqual(feedbackProblems(recon, catalog, knownIssues), [])
})

// ---------------------------------------------------------------------------
// synthetic counterexamples: each half of the rule must go red
// ---------------------------------------------------------------------------

const RECON = {
  'docs/handoff/DEMO_RECON.md': '| id | category |\n|---|---|\n| H1 | 缺陷 |\n| L2 | 正常 |\n',
}
const CATALOG = { invariants: [{ sources: ['H1'] }] }
const KNOWN_ISSUES_TEXT = '| KI-1 | demo | L2 |'
const RED = 'docs/handoff/DEMO_RECON.md: finding '

test('the synthetic record is green when its findings are registered', () => {
  assert.deepEqual(feedbackProblems(RECON, CATALOG, KNOWN_ISSUES_TEXT), [])
})

test('a finding missing from both homes is red', () => {
  const problems = feedbackProblems(RECON, { invariants: [] }, '')
  assert.ok(problems.includes(`${RED}H1 is not in ${CATALOG_PATH} sources or ${KNOWN_ISSUES_PATH}`), JSON.stringify(problems))
  assert.ok(problems.includes(`${RED}L2 is not in ${CATALOG_PATH} sources or ${KNOWN_ISSUES_PATH}`), JSON.stringify(problems))
})

test('the invariant sources are one registration home', () => {
  const problems = feedbackProblems(RECON, CATALOG, '')
  assert.deepEqual(problems, [`${RED}L2 is not in ${CATALOG_PATH} sources or ${KNOWN_ISSUES_PATH}`])
})

test('the known-issues list is the other registration home', () => {
  const problems = feedbackProblems(RECON, { invariants: [] }, KNOWN_ISSUES_TEXT)
  assert.deepEqual(problems, [`${RED}H1 is not in ${CATALOG_PATH} sources or ${KNOWN_ISSUES_PATH}`])
})

test('only findings-table rows declare findings', () => {
  const recon = { 'docs/handoff/PROSE_RECON.md': 'H1 is discussed in prose.\n\n| id | category |\n|---|---|\n' }
  assert.deepEqual(feedbackProblems(recon, { invariants: [] }, ''), [])
})

test('a range in the known-issues list does not register its inner findings', () => {
  const problems = feedbackProblems(RECON, { invariants: [{ sources: ['H1'] }] }, '| KI-1 | covers L0–L2 |')
  assert.deepEqual(problems, [`${RED}L2 is not in ${CATALOG_PATH} sources or ${KNOWN_ISSUES_PATH}`])
})
