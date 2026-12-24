/**
 * The recon-finding disposition contract.
 *
 * Recon records under `docs/plan/<version>/handoff/` state every finding in a table
 * whose first column is `H<n>` or `L<n>`. Each finding must have exactly one
 * home: an invariant `sources` entry in `tests/acceptance/invariants.json`, or a
 * row in `tests/acceptance/dispositions.json` with a reason. The reverse also
 * holds: a finding cited by an invariant or a disposition must exist in a
 * recon table, and a cited KI must exist in `docs/KNOWN_ISSUES.md`.
 *
 * The module is pure: callers supply the parsed files, so `npm run check:repo-rules`, the
 * guard tests, and `--self-test` judge the same rules.
 */

import { OWNER, addProblems, isNonEmptyString, isObject, rule, ruleProblems } from './invariant-rules.mjs'

/** A reconnaissance finding id: `H1` or `L14`. */
export const RECON_FINDING_ID = /^[HL]\d+$/u

/** A known-issue id: `KI-1`. */
export const KI_ID = /^KI-\d+$/u

/**
 * A deferred owner step, in the same `v0.<minor>/<step>` form as an invariant
 * owner. The retired `R2`–`R13` labels no longer name a step that will run.
 */
export const DEFERRED_STEP_ID = OWNER

/** The dispositions file format version. */
export const DISPOSITIONS_FORMAT_VERSION = 1

/** The allowed disposition kinds. */
export const DISPOSITION_KINDS = ['known-issue', 'deferred', 'no-defect', 'host-boundary']

/**
 * Findings in one recon document's table rows.
 *
 * @param {{ path: string, text: string }} document Recon record.
 * @returns {Array<{ id: string, path: string }>} Findings in file order.
 */
export function findingsOf(document) {
  const findings = []
  for (const line of document.text.split('\n')) {
    const match = /^\|\s*([HL]\d+)\s*\|/u.exec(line)
    if (match !== null) findings.push({ id: match[1], path: document.path })
  }
  return findings
}

/**
 * Every finding across the recon records, with duplicate ids reported.
 *
 * @param {Array<{ path: string, text: string }>} documents Recon records.
 * @returns {{ findings: Map<string, string>, problems: string[] }} Findings by id and duplicate problems.
 */
export function reconFindings(documents) {
  const findings = new Map()
  const problems = []
  for (const document of documents) {
    for (const finding of findingsOf(document)) {
      const previous = findings.get(finding.id)
      if (previous !== undefined) {
        problems.push(`${finding.id}: duplicated in ${previous} and ${finding.path}`)
        continue
      }
      findings.set(finding.id, finding.path)
    }
  }
  return { findings, problems }
}

/**
 * The known-issue ids a `KNOWN_ISSUES.md` document declares.
 *
 * @param {string} text KNOWN_ISSUES text.
 * @returns {Set<string>} Declared ids.
 */
export function knownIssueIds(text) {
  const ids = new Set()
  for (const match of text.matchAll(/^\|\s*(KI-\d+)\s*\|/gmu)) ids.add(match[1])
  return ids
}

/**
 * The findings each invariant names in `sources`.
 *
 * @param {object} catalog Parsed invariants catalog.
 * @returns {Map<string, string[]>} Finding id to invariant ids.
 */
export function sourceFindings(catalog) {
  const byFinding = new Map()
  for (const invariant of catalog?.invariants ?? []) {
    for (const source of invariant?.sources ?? []) {
      if (!RECON_FINDING_ID.test(String(source))) continue
      const owners = byFinding.get(String(source)) ?? []
      owners.push(String(invariant.id))
      byFinding.set(String(source), owners)
    }
  }
  return byFinding
}

/**
 * Problems in one disposition's shape and its ref target.
 *
 * @param {object} row Disposition row.
 * @param {Set<string>} issues Declared KI ids.
 * @returns {string[]} Violations.
 */
function dispositionRowProblems(row, issues) {
  const label = `dispositions: ${String(row?.finding)}`
  const problems = ruleProblems(label, [
    rule(typeof row === 'object' && row !== null && !Array.isArray(row), 'row must be an object'),
    rule(RECON_FINDING_ID.test(String(row?.finding)), 'finding must be H<n> or L<n>'),
    rule(DISPOSITION_KINDS.includes(row?.kind), `kind must be one of ${DISPOSITION_KINDS.join(', ')}`),
    rule(isNonEmptyString(row?.reason), 'reason is required'),
  ])
  if (!DISPOSITION_KINDS.includes(row?.kind)) return problems
  addProblems(problems, dispositionRefProblems(row, issues, label))
  return problems
}

/**
 * Problems in the `ref` field a disposition kind requires.
 *
 * @param {object} row Disposition row.
 * @param {Set<string>} issues Declared KI ids.
 * @param {string} label Row label.
 * @returns {string[]} Violations.
 */
function dispositionRefProblems(row, issues, label) {
  if (row.kind === 'known-issue') {
    return ruleProblems(label, [
      rule(KI_ID.test(String(row.ref)), 'a known-issue disposition must reference KI-<n>'),
      rule(!KI_ID.test(String(row.ref)) || issues.has(String(row.ref)), `KI ${String(row.ref)} is not in docs/KNOWN_ISSUES.md`),
    ])
  }
  if (row.kind === 'deferred') {
    return ruleProblems(label, [
      rule(DEFERRED_STEP_ID.test(String(row.ref)), 'a deferred disposition must reference the owning v0.<minor>/<step>'),
    ])
  }
  return row.ref === undefined || row.ref === null
    ? []
    : [`${label}: a ${row.kind} disposition must not carry a ref`]
}

/**
 * Problems in the dispositions document shape.
 *
 * @param {unknown} dispositions Parsed `tests/acceptance/dispositions.json`.
 * @returns {string[]} Violations.
 */
function dispositionsShapeProblems(dispositions) {
  if (!isObject(dispositions)) return ['dispositions: the file must be a JSON object']
  return ruleProblems('dispositions', [
    rule(dispositions.formatVersion === DISPOSITIONS_FORMAT_VERSION, `formatVersion must be ${DISPOSITIONS_FORMAT_VERSION}`),
    rule(Array.isArray(dispositions.dispositions), 'dispositions must be an array'),
  ])
}

/**
 * Problems in the dispositions document against the recon findings.
 *
 * @param {unknown} dispositions Parsed dispositions document.
 * @param {Map<string, string>} findings Recon findings by id.
 * @param {Set<string>} issues Declared KI ids.
 * @param {Map<string, string[]>} sourced Findings cited by invariant sources.
 * @returns {string[]} Violations.
 */
function dispositionProblems(dispositions, findings, issues, sourced) {
  const shape = dispositionsShapeProblems(dispositions)
  if (shape.length > 0) return shape
  const problems = []
  const seen = new Set()
  for (const row of dispositions.dispositions) {
    addProblems(problems, dispositionRowProblems(row, issues))
    const finding = String(row?.finding)
    if (seen.has(finding)) problems.push(`${finding}: more than one disposition row`)
    seen.add(finding)
    if (!findings.has(finding)) problems.push(`${finding}: disposition names a finding that is not in docs/plan/*/handoff/*_RECON.md`)
    if (sourced.has(finding)) problems.push(`${finding}: mapped twice (invariant sources and dispositions); keep one home`)
  }
  return problems
}

/**
 * Problems in the invariant sources that cite recon findings or known issues.
 *
 * @param {object} catalog Parsed invariants catalog.
 * @param {Map<string, string>} findings Recon findings by id.
 * @param {Set<string>} issues Declared KI ids.
 * @returns {string[]} Violations.
 */
function findingSourceProblems(invariant, findings) {
  return (invariant?.sources ?? [])
    .map(String)
    .filter((id) => RECON_FINDING_ID.test(id) && !findings.has(id))
    .map((id) => `${String(invariant.id)}: source ${id} is not a finding in docs/plan/*/handoff/*_RECON.md`)
}

function kiSourceProblems(invariant, issues) {
  return (invariant?.sources ?? [])
    .map(String)
    .filter((id) => KI_ID.test(id) && !issues.has(id))
    .map((id) => `${String(invariant.id)}: source ${id} is not in docs/KNOWN_ISSUES.md`)
}

function sourceReferenceProblems(catalog, findings, issues) {
  return (catalog?.invariants ?? [])
    .flatMap((invariant) => [...findingSourceProblems(invariant, findings), ...kiSourceProblems(invariant, issues)])
}

/**
 * Problems in the finding coverage: every recon finding has exactly one home.
 *
 * @param {Map<string, string>} findings Recon findings by id.
 * @param {Map<string, string[]>} sourced Findings cited by invariant sources.
 * @param {Set<string>} dispositioned Findings with a disposition row.
 * @returns {string[]} Violations.
 */
function coverageProblems(findings, sourced, dispositioned) {
  return [...findings.keys()]
    .filter((finding) => !sourced.has(finding) && !dispositioned.has(finding))
    .map((finding) => `${finding}: recon finding is neither an invariant source nor a disposition`)
}

/**
 * Every violation in the recon-finding disposition contract.
 *
 * @param {object} input
 * @param {Array<{ path: string, text: string }>} input.reconDocs Recon records under `docs/plan/<version>/handoff/`.
 * @param {string} input.knownIssuesText `docs/KNOWN_ISSUES.md` text.
 * @param {unknown} input.dispositions Parsed `tests/acceptance/dispositions.json`, or null when absent.
 * @param {object} input.catalog Parsed invariants catalog.
 * @returns {string[]} One message per violation.
 */
export function reconDispositionProblems({ reconDocs, knownIssuesText, dispositions, catalog }) {
  const parsed = reconFindings(reconDocs)
  const issues = knownIssueIds(knownIssuesText)
  const sourced = sourceFindings(catalog)
  const problems = [...parsed.problems, ...sourceReferenceProblems(catalog, parsed.findings, issues)]
  if (parsed.findings.size === 0) problems.push('recon guard: docs/plan/*/handoff/*_RECON.md declares no H/L findings')
  if (dispositions === null) {
    problems.push('dispositions: tests/acceptance/dispositions.json is missing or unreadable')
    return problems
  }
  addProblems(problems, dispositionProblems(dispositions, parsed.findings, issues, sourced))
  const dispositioned = new Set(
    (Array.isArray(dispositions?.dispositions) ? dispositions.dispositions : [])
      .map((row) => String(row?.finding))
      .filter((finding) => RECON_FINDING_ID.test(finding)),
  )
  addProblems(problems, coverageProblems(parsed.findings, sourced, dispositioned))
  return problems
}

// ---------------------------------------------------------------------------
// self-test: one green synthetic fixture and one negative control per rule
// ---------------------------------------------------------------------------

/** A recon table with one authoritative and one dispositioned finding. */
const SELF_TEST_RECON_TEXT = [
  '| id | 类别 | 现象 |',
  '|---|---|---|',
  '| H1 | 缺陷 | a defect |',
  '| L1 | 体验 | an experience gap |',
  '',
].join('\n')

/** A synthetic green contract for the self-test. */
function selfTestFixture() {
  return {
    reconDocs: [{ path: 'docs/plan/SELF_RECON.md', text: SELF_TEST_RECON_TEXT }],
    knownIssuesText: '| id | 问题 |\n|---|---|\n| KI-1 | issue |\n',
    catalog: {
      invariants: [
        { id: 'INV-A-1', sources: ['H1'] },
        { id: 'INV-A-2', sources: ['docs/plan/v0.1/PLAN.md'] },
      ],
    },
    dispositions: {
      formatVersion: DISPOSITIONS_FORMAT_VERSION,
      dispositions: [{ finding: 'L1', kind: 'no-defect', reason: 'the observed behaviour is the designed one' }],
    },
  }
}

/**
 * One negative control per rule, each mutating the synthetic fixture.
 *
 * @returns {Array<{ name: string, mutate: (input: object) => void, pattern: RegExp }>} Cases.
 */
export function reconSelfTestCases() {
  const disposition = (input) => input.dispositions.dispositions
  return [
    { name: 'unmapped finding', mutate: (input) => { input.reconDocs[0].text += '| H2 | 缺陷 | new |\n' }, pattern: /H2: recon finding is neither/u },
    { name: 'mapped twice', mutate: (input) => disposition(input).push({ finding: 'H1', kind: 'no-defect', reason: 'r' }), pattern: /H1: mapped twice/u },
    { name: 'unknown disposition finding', mutate: (input) => disposition(input).push({ finding: 'H9', kind: 'no-defect', reason: 'r' }), pattern: /H9: disposition names a finding/u },
    { name: 'duplicate disposition', mutate: (input) => disposition(input).push({ finding: 'L1', kind: 'no-defect', reason: 'r' }), pattern: /L1: more than one disposition row/u },
    { name: 'dangling finding source', mutate: (input) => input.catalog.invariants[1].sources.push('L7'), pattern: /INV-A-2: source L7 is not a finding/u },
    { name: 'dangling ki source', mutate: (input) => input.catalog.invariants[1].sources.push('KI-9'), pattern: /KI-9 is not in docs\/KNOWN_ISSUES/u },
    { name: 'missing ki disposition target', mutate: (input) => { disposition(input)[0] = { finding: 'L1', kind: 'known-issue', ref: 'KI-9', reason: 'r' } }, pattern: /KI KI-9 is not in/u },
    { name: 'deferred with a retired R step', mutate: (input) => { disposition(input)[0] = { finding: 'L1', kind: 'deferred', ref: 'R99', reason: 'r' } }, pattern: /deferred disposition must reference/u },
    { name: 'deferred with a malformed step', mutate: (input) => { disposition(input)[0] = { finding: 'L1', kind: 'deferred', ref: 'v0.6', reason: 'r' } }, pattern: /deferred disposition must reference/u },
    { name: 'reasonless disposition', mutate: (input) => { disposition(input)[0].reason = '' }, pattern: /L1: reason is required/u },
    { name: 'unknown kind', mutate: (input) => { disposition(input)[0].kind = 'later' }, pattern: /kind must be one of/u },
    { name: 'extra ref on no-defect', mutate: (input) => { disposition(input)[0].ref = 'v0.6/T3' }, pattern: /must not carry a ref/u },
    { name: 'duplicate recon finding', mutate: (input) => { input.reconDocs.push({ path: 'docs/plan/OTHER_RECON.md', text: '| L1 | x |\n' }) }, pattern: /L1: duplicated/u },
    { name: 'no recon findings', mutate: (input) => { input.reconDocs[0].text = '| id | x |\n|---|---|\n' }, pattern: /declares no H\/L findings/u },
    { name: 'missing dispositions file', mutate: (input) => { input.dispositions = null }, pattern: /dispositions.json is missing/u },
    { name: 'wrong dispositions format', mutate: (input) => { input.dispositions.formatVersion = 2 }, pattern: /formatVersion must be 1/u },
  ]
}

/**
 * Names of self-test cases that did not go red.
 *
 * @returns {string[]} Failing negative-control names.
 */
export function reconSelfTestFailures() {
  const failures = []
  for (const testCase of reconSelfTestCases()) {
    const input = selfTestFixture()
    testCase.mutate(input)
    const problems = reconDispositionProblems(input)
    if (!problems.some((problem) => testCase.pattern.test(problem))) failures.push(testCase.name)
  }
  const green = reconDispositionProblems(selfTestFixture())
  if (green.length > 0) failures.push(`the synthetic contract is not green: ${green.join('; ')}`)
  return failures
}
